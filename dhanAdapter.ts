import type { AppConfig } from "../config.js";
import { isNseSessionOpen, readJwtExpiryInfo } from "../config.js";
import { BackendError, extractSafeErrorMessage } from "../errors.js";
import {
  brokerFetchJson,
  type BrokerAdapter,
  type CandleDto,
  type InstrumentDto,
  type OptionChainResponseDto,
  type OptionChainRowDto,
  type OrderModifyPayload,
  type OrderResultDto,
  type OrderSubmitPayload,
  type PositionDto,
  type QuoteDto
} from "./types.js";

const DHAN_SCRIP_MASTER_URL = "https://images.dhan.co/api-data/api-scrip-master.csv";

// Official DhanHQ v2 benchmark index security IDs (IDX_I segment)
const DHAN_INDEX_MAP: Array<{ symbol: string; securityId: number }> = [
  { symbol: "NIFTY50", securityId: 13 },
  { symbol: "BANKNIFTY", securityId: 25 },
  { symbol: "SENSEX", securityId: 51 },
  { symbol: "INDIAVIX", securityId: 21 }
];

// Minimal known NSE EQ security IDs for convenience lookups when scrip master isn't cached yet
const DHAN_EQ_FALLBACK_IDS: Record<string, string> = {
  RELIANCE: "2885",
  HDFCBANK: "1333",
  INFY: "1594",
  TCS: "11536",
  ICICIBANK: "4963",
  SBIN: "3045",
  AXISBANK: "5900",
  WIPRO: "3787"
};

/**
 * Official DhanHQ API v2 Adapter (https://dhanhq.co/docs/v2/).
 * NEVER returns mock prices, fabricated balances, or false VERIFIED states.
 */
export class DhanAdapter implements BrokerAdapter {
  public readonly key = "dhan" as const;
  private instrumentCache: { loadedAt: number; rows: InstrumentDto[] } | null = null;

  constructor(private readonly config: AppConfig) {}

  private assertConfigured(): void {
    if (!this.config.dhan.clientId || !this.config.dhan.accessToken) {
      throw new BackendError(
        503,
        "BROKER_CREDENTIALS_MISSING",
        "DhanHQ v2 credentials (DHAN_CLIENT_ID and DHAN_ACCESS_TOKEN) are not configured on the backend server.",
        "dhan"
      );
    }
    const exp = readJwtExpiryInfo(this.config.dhan.accessToken);
    if (exp.expired) {
      throw new BackendError(
        401,
        "BROKER_TOKEN_EXPIRED",
        `DhanHQ access token has expired (${exp.label}). Renew DHAN_ACCESS_TOKEN on the server.`,
        "dhan"
      );
    }
  }

  private headers(): Record<string, string> {
    return {
      "Content-Type": "application/json",
      Accept: "application/json",
      "client-id": this.config.dhan.clientId,
      "access-token": this.config.dhan.accessToken
    };
  }

  private async request(path: string, method: string, body?: unknown): Promise<unknown> {
    this.assertConfigured();
    const url = `${this.config.dhan.baseUrl}${path}`;
    let result: { status: number; data: unknown };
    try {
      result = await brokerFetchJson(
        url,
        {
          method,
          headers: this.headers(),
          body: body !== undefined ? JSON.stringify(body) : undefined
        },
        "DhanHQ v2"
      );
    } catch (err) {
      throw new BackendError(
        502,
        "BROKER_UNREACHABLE",
        err instanceof Error ? err.message : "Unable to reach DhanHQ API v2.",
        "dhan"
      );
    }

    if (result.status === 401 || result.status === 403) {
      const msg = extractSafeErrorMessage(
        result.data,
        "DhanHQ rejected authentication (invalid or expired access-token / client-id)."
      );
      throw new BackendError(401, "BROKER_TOKEN_INVALID", msg, "dhan");
    }
    if (result.status === 429) {
      throw new BackendError(
        429,
        "BROKER_RATE_LIMITED",
        extractSafeErrorMessage(result.data, "DhanHQ API rate limit exceeded. Retry shortly."),
        "dhan"
      );
    }
    if (result.status < 200 || result.status >= 300) {
      const msg = extractSafeErrorMessage(
        result.data,
        `DhanHQ API returned HTTP ${result.status}.`
      );
      throw new BackendError(502, "BROKER_REJECTED", msg, "dhan");
    }
    return result.data;
  }

  async verifyStatus(liveTradingEnabled: boolean) {
    const exp = readJwtExpiryInfo(this.config.dhan.accessToken);
    if (!this.config.dhan.clientId || !this.config.dhan.accessToken) {
      return {
        ok: false,
        broker: "DHAN",
        authStatus: "Credentials Missing on Server",
        feedStatus: "DISCONNECTED",
        orderStatus: "Disabled",
        tokenExpiry: "No Token Configured",
        liveTradingEnabled: false,
        errorCode: "BROKER_CREDENTIALS_MISSING",
        message: "Set DHAN_CLIENT_ID and DHAN_ACCESS_TOKEN on the backend server environment."
      };
    }
    if (exp.expired) {
      return {
        ok: false,
        broker: "DHAN",
        authStatus: "Token Expired",
        feedStatus: "DISCONNECTED",
        orderStatus: "Disabled",
        tokenExpiry: exp.label,
        liveTradingEnabled: false,
        errorCode: "BROKER_TOKEN_EXPIRED",
        message: "DhanHQ access token is expired. Generate a fresh token and restart/update the backend."
      };
    }

    try {
      // Live authenticated read call to DhanHQ v2 /fundlimit confirms client-id + access-token
      await this.request("/fundlimit", "GET");
      const feedOpen = isNseSessionOpen();
      return {
        ok: true,
        broker: "DHAN",
        authStatus: "Authenticated (DhanHQ v2)",
        feedStatus: feedOpen ? "LIVE" : "MARKET_CLOSED",
        orderStatus: liveTradingEnabled ? "Ready (Approval Required)" : "Disabled (Server Gate OFF)",
        tokenExpiry: exp.label,
        liveTradingEnabled,
        message: "Verified via live GET /v2/fundlimit response from DhanHQ API."
      };
    } catch (err) {
      const bErr =
        err instanceof BackendError
          ? err
          : new BackendError(502, "BROKER_UNREACHABLE", "DhanHQ verification failed.", "dhan");
      return {
        ok: false,
        broker: "DHAN",
        authStatus: bErr.code === "BROKER_TOKEN_INVALID" ? "Auth Rejected" : "Connection Failed",
        feedStatus: "DISCONNECTED",
        orderStatus: "Disabled",
        tokenExpiry: exp.label,
        liveTradingEnabled: false,
        errorCode: bErr.code,
        message: bErr.message
      };
    }
  }

  async searchInstruments(query: string, exchange?: string): Promise<InstrumentDto[]> {
    const now = Date.now();
    if (!this.instrumentCache || now - this.instrumentCache.loadedAt > 6 * 60 * 60 * 1000) {
      const res = await fetch(DHAN_SCRIP_MASTER_URL, { signal: AbortSignal.timeout(25_000) });
      if (!res.ok) {
        throw new BackendError(502, "BROKER_REJECTED", `Failed to fetch Dhan scrip master CSV (HTTP ${res.status}).`, "dhan");
      }
      const csv = await res.text();
      const lines = csv.split(/\r?\n/);
      const rows: InstrumentDto[] = [];
      for (let i = 1; i < lines.length; i++) {
        const cols = lines[i].split(",");
        if (cols.length < 10) continue;
        const ex = cols[0]?.trim() ?? "";
        const seg = cols[1]?.trim() ?? "";
        const secId = cols[2]?.trim() ?? "";
        const sym = cols[5]?.trim() || cols[7]?.trim() || "";
        const lot = Number(cols[4]?.trim() || "1") || 1;
        const instType = cols[3]?.trim() ?? "";
        const expiry = cols[8]?.trim() || undefined;
        if (sym && secId) {
          rows.push({
            symbol: sym,
            exchange: ex,
            segment: seg,
            securityId: secId,
            lotSize: lot,
            instrumentType: instType,
            expiry
          });
        }
      }
      this.instrumentCache = { loadedAt: now, rows };
    }
    const q = query.trim().toUpperCase();
    const exFilter = exchange?.trim().toUpperCase();
    return this.instrumentCache.rows
      .filter((r) => (!q || r.symbol.toUpperCase().includes(q)) && (!exFilter || r.exchange.toUpperCase() === exFilter))
      .slice(0, 50);
  }

  async getIndexQuotes(): Promise<QuoteDto[]> {
    const ids = DHAN_INDEX_MAP.map((i) => i.securityId);
    const data = (await this.request("/marketfeed/ohlc", "POST", { IDX_I: ids })) as {
      data?: { IDX_I?: Record<string, { last_price?: number; ohlc?: { open?: number; high?: number; low?: number; close?: number } }> };
    };
    const bucket = data?.data?.IDX_I ?? {};
    const out: QuoteDto[] = [];
    for (const idx of DHAN_INDEX_MAP) {
      const entry = bucket[String(idx.securityId)];
      if (!entry || typeof entry.last_price !== "number") continue;
      const prevClose = entry.ohlc?.close ?? entry.last_price;
      const chgPts = entry.last_price - prevClose;
      const chgPct = prevClose > 0 ? (chgPts / prevClose) * 100 : 0;
      out.push({
        symbol: idx.symbol,
        exchange: "NSE",
        segment: "IDX_I",
        lastPrice: entry.last_price,
        open: entry.ohlc?.open,
        high: entry.ohlc?.high,
        low: entry.ohlc?.low,
        close: entry.ohlc?.close,
        changePoints: chgPts,
        changePct: chgPct,
        timestampMs: Date.now()
      });
    }
    if (out.length === 0) {
      throw new BackendError(502, "BROKER_REJECTED", "DhanHQ marketfeed returned no index quotes. Ensure Data API subscription is active.", "dhan");
    }
    return out;
  }

  async getQuote(symbol: string, exchange = "NSE", segment = "NSE_EQ"): Promise<QuoteDto> {
    const clean = symbol.trim().toUpperCase();
    const secId = DHAN_EQ_FALLBACK_IDS[clean];
    if (!secId) {
      const matches = await this.searchInstruments(clean, exchange);
      if (matches.length === 0) {
        throw new BackendError(404, "INVALID_REQUEST", `Symbol ${clean} not found in Dhan scrip master.`, "dhan");
      }
      return this.fetchSingleOhlc(clean, exchange, matches[0].segment || segment, matches[0].securityId);
    }
    return this.fetchSingleOhlc(clean, exchange, segment, secId);
  }

  private async fetchSingleOhlc(symbol: string, exchange: string, segment: string, secId: string): Promise<QuoteDto> {
    const data = (await this.request("/marketfeed/ohlc", "POST", {
      [segment]: [Number(secId)]
    })) as {
      data?: Record<string, Record<string, { last_price?: number; ohlc?: { open?: number; high?: number; low?: number; close?: number } }>>;
    };
    const entry = data?.data?.[segment]?.[secId];
    if (!entry || typeof entry.last_price !== "number") {
      throw new BackendError(502, "BROKER_REJECTED", `No live quote returned by DhanHQ for ${symbol}.`, "dhan");
    }
    const prevClose = entry.ohlc?.close ?? entry.last_price;
    const chgPts = entry.last_price - prevClose;
    const chgPct = prevClose > 0 ? (chgPts / prevClose) * 100 : 0;
    return {
      symbol,
      exchange,
      segment,
      lastPrice: entry.last_price,
      open: entry.ohlc?.open,
      high: entry.ohlc?.high,
      low: entry.ohlc?.low,
      close: entry.ohlc?.close,
      changePoints: chgPts,
      changePct: chgPct,
      timestampMs: Date.now()
    };
  }

  async getHistoricalCandles(
    symbol: string,
    timeframe: string,
    limit: number,
    securityId?: string,
    exchangeSegment = "NSE_EQ"
  ): Promise<CandleDto[]> {
    const clean = symbol.trim().toUpperCase();
    const resolvedId = securityId || DHAN_EQ_FALLBACK_IDS[clean];
    if (!resolvedId) {
      throw new BackendError(
        400,
        "INVALID_REQUEST",
        `Unknown Dhan securityId for ${clean}. Query /api/v1/instruments first and supply securityId.`,
        "dhan"
      );
    }

    const toDate = new Date();
    const isDaily = timeframe.toLowerCase() === "daily" || timeframe.toLowerCase() === "1d";
    const fromDate = new Date(toDate.getTime() - (isDaily ? 180 : 10) * 24 * 60 * 60 * 1000);
    const fmt = (d: Date) => d.toISOString().slice(0, 10);

    const intervalMap: Record<string, string> = {
      "1m": "1",
      "5m": "5",
      "15m": "15",
      "30m": "25",
      "1h": "60"
    };
    const path = isDaily ? "/charts/historical" : "/charts/intraday";
    const payload: Record<string, unknown> = {
      securityId: resolvedId,
      exchangeSegment,
      instrument: exchangeSegment.includes("FNO") ? "FUTIDX" : "EQUITY",
      fromDate: fmt(fromDate),
      toDate: fmt(toDate),
      oi: false
    };
    if (!isDaily) {
      payload.interval = intervalMap[timeframe.toLowerCase()] ?? "5";
    }

    const raw = (await this.request(path, "POST", payload)) as {
      open?: number[];
      high?: number[];
      low?: number[];
      close?: number[];
      volume?: number[];
      timestamp?: number[];
    };

    const ts = raw.timestamp ?? [];
    const opens = raw.open ?? [];
    const highs = raw.high ?? [];
    const lows = raw.low ?? [];
    const closes = raw.close ?? [];
    const vols = raw.volume ?? [];
    const candles: CandleDto[] = [];
    for (let i = 0; i < ts.length; i++) {
      candles.push({
        timestampMs: ts[i] < 10_000_000_000 ? ts[i] * 1000 : ts[i],
        open: opens[i] ?? 0,
        high: highs[i] ?? 0,
        low: lows[i] ?? 0,
        close: closes[i] ?? 0,
        volume: Math.round(vols[i] ?? 0)
      });
    }
    return candles.slice(-Math.max(15, Math.min(limit, 500)));
  }

  async getOptionChain(underlying: string, expiry?: string): Promise<OptionChainResponseDto> {
    const clean = underlying.trim().toUpperCase();
    const scripMap: Record<string, number> = { NIFTY: 13, NIFTY50: 13, BANKNIFTY: 25, FINNIFTY: 27 };
    const underlyingScrip = scripMap[clean];
    if (!underlyingScrip) {
      throw new BackendError(400, "INVALID_REQUEST", `Unsupported option chain underlying '${clean}'. Use NIFTY, BANKNIFTY, or FINNIFTY.`, "dhan");
    }

    let resolvedExpiry = expiry?.trim();
    if (!resolvedExpiry) {
      const expRes = (await this.request("/optionchain/expirylist", "POST", {
        UnderlyingScrip: underlyingScrip,
        UnderlyingSeg: "IDX_I"
      })) as { data?: string[] };
      resolvedExpiry = expRes?.data?.[0];
      if (!resolvedExpiry) {
        throw new BackendError(502, "BROKER_REJECTED", "DhanHQ did not return any option expiries.", "dhan");
      }
    }

    const res = (await this.request("/optionchain", "POST", {
      UnderlyingScrip: underlyingScrip,
      UnderlyingSeg: "IDX_I",
      Expiry: resolvedExpiry
    })) as {
      data?: {
        last_price?: number;
        oc?: Record<
          string,
          {
            ce?: { last_price?: number; oi?: number; previous_oi?: number; volume?: number; implied_volatility?: number; greeks?: { delta?: number; gamma?: number; theta?: number; vega?: number } };
            pe?: { last_price?: number; oi?: number; previous_oi?: number; volume?: number; implied_volatility?: number; greeks?: { delta?: number; gamma?: number; theta?: number; vega?: number } };
          }
        >;
      };
    };

    const oc = res?.data?.oc ?? {};
    const rows: OptionChainRowDto[] = Object.entries(oc)
      .map(([strikeStr, legs]) => ({
        strike: Number(strikeStr),
        ceLtp: legs.ce?.last_price ?? null,
        ceOi: legs.ce?.oi ?? null,
        ceChangeOi: legs.ce?.oi != null && legs.ce?.previous_oi != null ? legs.ce.oi - legs.ce.previous_oi : null,
        ceVolume: legs.ce?.volume ?? null,
        ceIvPct: legs.ce?.implied_volatility ?? null,
        ceDelta: legs.ce?.greeks?.delta ?? null,
        ceGamma: legs.ce?.greeks?.gamma ?? null,
        ceTheta: legs.ce?.greeks?.theta ?? null,
        ceVega: legs.ce?.greeks?.vega ?? null,
        peLtp: legs.pe?.last_price ?? null,
        peOi: legs.pe?.oi ?? null,
        peChangeOi: legs.pe?.oi != null && legs.pe?.previous_oi != null ? legs.pe.oi - legs.pe.previous_oi : null,
        peVolume: legs.pe?.volume ?? null,
        peIvPct: legs.pe?.implied_volatility ?? null,
        peDelta: legs.pe?.greeks?.delta ?? null,
        peGamma: legs.pe?.greeks?.gamma ?? null,
        peTheta: legs.pe?.greeks?.theta ?? null,
        peVega: legs.pe?.greeks?.vega ?? null
      }))
      .sort((a, b) => a.strike - b.strike);

    return {
      broker: "DHAN",
      underlying: clean,
      expiry: resolvedExpiry,
      spotPrice: res?.data?.last_price ?? null,
      rows,
      timestampMs: Date.now()
    };
  }

  async getPositions(): Promise<PositionDto[]> {
    const raw = (await this.request("/positions", "GET")) as Array<Record<string, unknown>> | { data?: Array<Record<string, unknown>> };
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.data) ? raw.data : [];
    return list.map((p) => ({
      symbol: String(p.tradingSymbol ?? ""),
      securityId: String(p.securityId ?? ""),
      exchange: String(p.exchangeSegment ?? ""),
      segment: String(p.exchangeSegment ?? ""),
      productType: String(p.productType ?? ""),
      quantity: Number(p.netQty ?? 0),
      buyAvg: Number(p.buyAvg ?? 0),
      sellAvg: Number(p.sellAvg ?? 0),
      lastPrice: Number(p.costPrice ?? 0),
      realizedProfit: Number(p.realizedProfit ?? 0),
      unrealizedProfit: Number(p.unrealizedProfit ?? 0)
    }));
  }

  async submitOrder(payload: OrderSubmitPayload): Promise<OrderResultDto> {
    const cleanSym = payload.symbol.trim().toUpperCase();
    const secId = payload.securityId || DHAN_EQ_FALLBACK_IDS[cleanSym];
    if (!secId) {
      throw new BackendError(400, "INVALID_REQUEST", `Dhan securityId is required for ${cleanSym}.`, "dhan");
    }
    const seg = payload.segment.includes("FUT") || payload.segment.includes("OPT") ? "NSE_FNO" : "NSE_EQ";
    const body = {
      dhanClientId: this.config.dhan.clientId,
      correlationId: payload.idempotencyKey.slice(0, 30),
      transactionType: payload.side,
      exchangeSegment: payload.exchange || seg,
      productType: payload.productType || "INTRADAY",
      orderType: payload.orderType || "LIMIT",
      validity: "DAY",
      securityId: secId,
      quantity: payload.quantity,
      price: payload.orderType === "MARKET" ? 0 : payload.entryPrice,
      triggerPrice: payload.orderType === "SL" ? payload.stopLoss : 0,
      disclosedQuantity: 0
    };
    const res = (await this.request("/orders", "POST", body)) as {
      orderId?: string;
      orderStatus?: string;
      message?: string;
    };
    return {
      accepted: Boolean(res.orderId),
      brokerOrderId: res.orderId ?? null,
      status: res.orderStatus ?? "PENDING",
      averagePrice: null,
      filledQty: 0,
      message: res.message ?? "Order submitted to DhanHQ v2; reconcile to confirm fill."
    };
  }

  async modifyOrder(payload: OrderModifyPayload): Promise<OrderResultDto> {
    const orderTypeMap: Record<string, string> = {
      MARKET: "MARKET",
      LIMIT: "LIMIT",
      SL: "STOP_LOSS",
      SL_M: "STOP_LOSS_MARKET"
    };
    const body: Record<string, unknown> = {
      dhanClientId: this.config.dhan.clientId,
      orderId: payload.orderId,
      orderType: orderTypeMap[payload.orderType ?? "LIMIT"] ?? "LIMIT",
      validity: payload.validity ?? "DAY"
    };
    if (typeof payload.quantity === "number") body.quantity = payload.quantity;
    if (typeof payload.price === "number") body.price = payload.price;
    if (typeof payload.triggerPrice === "number") body.triggerPrice = payload.triggerPrice;
    if (typeof payload.disclosedQuantity === "number") body.disclosedQuantity = payload.disclosedQuantity;

    const res = (await this.request(`/orders/${encodeURIComponent(payload.orderId)}`, "PUT", body)) as {
      orderId?: string;
      orderStatus?: string;
      message?: string;
    };
    return {
      accepted: Boolean(res.orderId || res.orderStatus),
      brokerOrderId: res.orderId ?? payload.orderId,
      status: res.orderStatus ?? "MODIFIED",
      averagePrice: null,
      filledQty: null,
      message: res.message ?? "Order modification sent to DhanHQ v2; reconcile to confirm."
    };
  }

  async cancelOrder(orderId: string): Promise<OrderResultDto> {
    const res = (await this.request(`/orders/${encodeURIComponent(orderId)}`, "DELETE")) as {
      orderId?: string;
      orderStatus?: string;
      message?: string;
    };
    return {
      accepted: Boolean(res.orderId || res.orderStatus),
      brokerOrderId: res.orderId ?? orderId,
      status: res.orderStatus ?? "CANCELLED",
      averagePrice: null,
      filledQty: null,
      message: res.message ?? "Order cancellation sent to DhanHQ v2; reconcile to confirm."
    };
  }

  async reconcileOrder(orderId: string): Promise<OrderResultDto> {
    const res = (await this.request(`/orders/${encodeURIComponent(orderId)}`, "GET")) as {
      orderId?: string;
      orderStatus?: string;
      averageTradedPrice?: number;
      filledQty?: number;
      omsErrorDescription?: string;
    };
    return {
      accepted: res.orderStatus === "TRADED" || res.orderStatus === "PENDING" || res.orderStatus === "TRANSIT",
      brokerOrderId: res.orderId ?? orderId,
      status: res.orderStatus ?? "UNKNOWN",
      averagePrice: typeof res.averageTradedPrice === "number" ? res.averageTradedPrice : null,
      filledQty: typeof res.filledQty === "number" ? res.filledQty : null,
      message: res.omsErrorDescription || `Status reconciled from DhanHQ: ${res.orderStatus ?? "UNKNOWN"}`
    };
  }

  async cancelPendingOrders(): Promise<{ cancelled: number; openPositions: number }> {
    let cancelled = 0;
    const orders = (await this.request("/orders", "GET")) as Array<{ orderId?: string; orderStatus?: string }>;
    if (Array.isArray(orders)) {
      for (const o of orders) {
        if (o.orderId && (o.orderStatus === "PENDING" || o.orderStatus === "TRANSIT" || o.orderStatus === "PART_TRADED")) {
          await this.request(`/orders/${encodeURIComponent(o.orderId)}`, "DELETE");
          cancelled++;
        }
      }
    }
    const pos = await this.getPositions();
    const openPositions = pos.filter((p) => p.quantity !== 0).length;
    return { cancelled, openPositions };
  }
}
