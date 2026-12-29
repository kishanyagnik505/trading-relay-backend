import type http from "node:http";
import WebSocket, { WebSocketServer } from "ws";
import type { AppConfig } from "./config.js";
import { isNseSessionOpen } from "./config.js";
import { redactSensitiveText, verifyBearerToken } from "./security.js";

// Official DhanHQ v2 index instruments to subscribe to
const DHAN_IDX_SUBSCRIPTION = {
  RequestCode: 15, // Ticker packet
  InstrumentCount: 4,
  InstrumentList: [
    { ExchangeSegment: "IDX_I", SecurityId: "13" }, // NIFTY 50
    { ExchangeSegment: "IDX_I", SecurityId: "25" }, // BANK NIFTY
    { ExchangeSegment: "IDX_I", SecurityId: "51" }, // SENSEX
    { ExchangeSegment: "IDX_I", SecurityId: "21" }  // INDIA VIX
  ]
};

const SEC_ID_TO_SYMBOL: Record<string, string> = {
  "13": "NIFTY50",
  "25": "BANKNIFTY",
  "51": "SENSEX",
  "21": "INDIAVIX"
};

/**
 * Authenticated WebSocket relay (/ws/ticks).
 * Connects upstream to DhanHQ v2 binary market feed ONLY when real credentials exist.
 * NEVER sends fake or synthetic price ticks.
 */
export function attachMarketWebSocketRelay(server: http.Server, config: AppConfig): void {
  const wss = new WebSocketServer({ server, path: "/ws/ticks" });
  const clients = new Set<WebSocket>();
  const prevCloseMap = new Map<string, number>();
  let upstream: WebSocket | null = null;
  let reconnectTimer: NodeJS.Timeout | null = null;

  function broadcast(payload: Record<string, unknown>): void {
    const encoded = JSON.stringify(payload);
    for (const client of clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(encoded);
      }
    }
  }

  function ensureUpstreamConnected(): void {
    if (upstream || !config.dhan.clientId || !config.dhan.accessToken) return;
    const url =
      `${config.dhan.feedWssUrl}?version=2` +
      `&token=${encodeURIComponent(config.dhan.accessToken)}` +
      `&clientId=${encodeURIComponent(config.dhan.clientId)}` +
      `&authType=2`;

    upstream = new WebSocket(url);

    upstream.on("open", () => {
      upstream?.send(JSON.stringify(DHAN_IDX_SUBSCRIPTION));
    });

    upstream.on("message", (raw: WebSocket.RawData) => {
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
      if (buf.length < 8) return;
      const responseCode = buf.readUInt8(0);
      const secId = String(buf.readInt32LE(4));
      const symbol = SEC_ID_TO_SYMBOL[secId];
      if (!symbol) return;

      // ResponseCode 6 = Previous Close packet
      if (responseCode === 6 && buf.length >= 12) {
        const prevClose = buf.readFloatLE(8);
        if (Number.isFinite(prevClose) && prevClose > 0) {
          prevCloseMap.set(symbol, prevClose);
        }
        return;
      }

      // ResponseCode 2 = Ticker packet (LTP at byte offset 8, float32 LE)
      if (responseCode === 2 && buf.length >= 12) {
        const ltp = buf.readFloatLE(8);
        if (!Number.isFinite(ltp) || ltp <= 0) return;
        const prev = prevCloseMap.get(symbol) ?? ltp;
        const chgPts = ltp - prev;
        const chgPct = prev > 0 ? (chgPts / prev) * 100 : 0;
        broadcast({
          symbol,
          lastPrice: Number(ltp.toFixed(2)),
          changePoints: Number(chgPts.toFixed(2)),
          changePct: Number(chgPct.toFixed(2)),
          status: isNseSessionOpen() ? "LIVE" : "MARKET_CLOSED",
          timestampMs: Date.now()
        });
      }
    });

    upstream.on("close", () => {
      upstream = null;
      broadcast({ type: "status", status: "DISCONNECTED", message: "Upstream Dhan market feed closed." });
      if (clients.size > 0 && !reconnectTimer) {
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          ensureUpstreamConnected();
        }, 5000);
      }
    });

    upstream.on("error", (err) => {
      console.error("[wsRelay] Dhan upstream error:", redactSensitiveText(err.message));
    });
  }

  wss.on("connection", (ws, req) => {
    const authHeader = req.headers.authorization;
    if (!config.appSessionToken || !verifyBearerToken(authHeader, config.appSessionToken)) {
      ws.close(1008, "Invalid or missing backend session token");
      return;
    }

    clients.add(ws);
    if (!config.dhan.clientId || !config.dhan.accessToken) {
      ws.send(
        JSON.stringify({
          type: "status",
          status: "DISCONNECTED",
          message: "DhanHQ credentials missing on backend; live WebSocket feed unavailable."
        })
      );
    } else {
      ensureUpstreamConnected();
    }

    ws.on("close", () => {
      clients.delete(ws);
      if (clients.size === 0 && upstream) {
        upstream.close();
        upstream = null;
      }
    });
  });
}
