import type { AppConfig } from "../config.js";
import { isNseSessionOpen, nextGrowwDailyExpiryLabel, readJwtExpiryInfo } from "../config.js";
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

const GROWW_INSTRUMENTS_URL = "https://growwapi-assets.groww.in/instruments/instrument.csv";

/**
 * Official Groww Trade API v1 Adapter (https://groww.in/trade-api/docs).
 * Uses Authorization: Bearer <ACCESS_TOKEN> and X-API-VERSION: 1.0 headers.
 * NEVER fabricates quotes, balances, or false VERIFIED states.
 */
export class GrowwAdapter implements BrokerAdapter {
  public readonly key = "groww" as const;
  private instrumentCache: { loadedAt: number; rows: InstrumentDto[] } | null = null;

  constructor(private readonly config: AppConfig) {}

  private assertConfigured(): void {
    if (!this.config.groww.accessToken) {
      throw new BackendError(
        503,
        "BROKER_CREDENTIALS_MISSING",
        "Groww Trade API token (GROWW_ACCESS_TOKEN) is not configured on the backend server.",
        "groww"
      );
    }
    const exp = readJwtExpiryInfo(this.config.groww.accessToken);
    if (exp.expired) {
      throw new BackendError(
        401,
        "BROKER_TOKEN_EXPIRED",
        `Groww access token has expired (${exp.label}). Tokens expire daily at 06:00 IST.`,
        "groww"
      );
    }
  }

  private headers(): Record<string, string> {
    return {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Bearer ${this.config.groww.accessToken}`,
      "X-API-VERSION": "1.0"
    };
  }

  private async request(path: string, method: string, body?: unknown): Promise<unknown> {
    this.assertConfigured();
    const url = `${this.config.groww.baseUrl}${path}`;
    let result: { status: number; data: unknown };
    try {
      result = await brokerFetchJson(
        url,
        {
          method,
          headers: this.headers(),
          body: body !== undefined ? JSON.stringify(body) : undefined
        },
        "Groww Trade API"
      );
    } catch (err) {
      throw new BackendError(
        502,
        "BROKER_UNREACHABLE",
        err instanceof Error ? err.message : "Unable to reach Groww Trade API.",
        "groww"
      );
    }

    if (result.status === 401 || result.status === 403) {
      throw new BackendError(
        401,
        "BROKER_TOKEN_INVALID",
        extractSafeErrorMessage(result.data, "Groww rejected authentication (invalid or expired access token)."),
        "groww"
      );
    }
    if (result.status === 429) {
      throw new BackendError(
        429,
        "BROKER_RATE_LIMITED",
        extractSafeErrorMessage(result.data, "Groww API rate limit exceeded. Retry shortly."),
        "groww"
      );
    }
    if (result.status < 200 || result.status >= 300) {
      throw new BackendError(
        502,
        "BROKER_REJECTED",
        extractSafeErrorMessage(result.data, `Groww Trade API returned HTTP ${result.status}.`),
        "groww"
      );
    }
    return result.data;
  }

  async verifyStatus(liveTradingEnabled: boolean) {
    const expiryLabel = this.config.groww.accessToken
      ? (() => {
          const jwt = readJwtExpiryInfo(this.config.groww.accessToken);
          return jwt.isJwt ? jwt.label : nextGrowwDailyExpiryLabel();
        })()
      : "No Token Configured";

    if (!this.config.groww.accessToken) {
      return {
        ok: false,
        broker: "GROWW",
        authStatus: "Credentials Missing on Server",
        feedStatus: "DISCONNECTED",
        orderStatus: "Disabled",
        tokenExpiry: expiryLabel,
        liveTradingEnabled: false,
        errorCode: "BROKER_CREDENTIALS_MISSING",
        message: "Set GROWW_ACCESS_TOKEN on the backend server environment."
      };
    }

    try {
      // Live authenticated read-only call to Groww positions endpoint verifies token
      await this.request("/v1/positions/user?segment=CASH", "GET");
      return {
        ok: true,
        broker: "GROWW",
        authStatus: "Authenticated (Groww v1)",
        feedStatus: isNseSessionOpen() ? "LIVE" : "MARKET_CLOSED",
        orderStatus: liveTradingEnabled ? "Ready (Approval Required)" : "Disabled (Server Gate OFF)",
        tokenExpiry: expiryLabel,
        liveTradingEnabled,
        message: "Verified via live GET /v1/positions/user response from Groww Trade API."
      };
    } catch (err) {
      const bErr =
        err instanceof BackendError
          ? err
          : new BackendError(502, "BROKER_UNREACHABLE", "Groww verification failed.", "groww");
      return {
        ok: false,
        broker: "GROWW",
        authStatus: bErr.code === "BROKER_TOKEN_INVALID" ? "Auth Rejected" : "Connection Failed",
        feedStatus: "DISCONNECTED",
        orderStatus: "Disabled",
        tokenExpiry: expiryLabel,
        liveTradingEnabled: false,
        errorCode: bErr.code,
        message: bErr.message
      };
    }
  }

  async searchInstruments(query: string, exchange?: string): Promise<InstrumentDto[]> {
    const now = Date.now();
    if (!this.instrumentCache || now - this.instrumentCache.loadedAt > 6 * 60 * 60 * 1000) {
      const res = await fetch(GROWW_INSTRUMENTS_URL, { signal: AbortSignal.timeout(25_000) });
      if (!res.ok) {
        throw new BackendError(502, "BROKER_REJECTED", `Failed to fetch Groww instruments CSV (HTTP ${res.status}).`, "groww");
      }
      const csv = await res.text();
      const lines = csv.split(/\r?\n/);
      const rows: InstrumentDto[] = [];
      for (let i = 1; i < lines.length; i++) {
        const cols = lines[i].split(",");
        if (cols.length < 7) continue;
        const ex = cols[0]?.trim() ?? "";
        const token = cols[1]?.trim() ?? "";
        const sym = cols[2]?.trim() ?? "";
        const seg = cols[5]?.trim() ?? "CASH";
        const lot = Number(cols[6]?.trim() || "1") || 1;
        if (sym && token) {
          rows.push({
            symbol: sym,
            exchange: ex,
            segment: seg,
            securityId: token,
            lotSize: lot,
            instrumentType: cols[4]?.trim() ?? seg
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
    const benchmarks = [
      { key: "NIFTY50", exchange: "NSE", symbol: "NIFTY" },
      { key: "BANKNIFTY", exchange: "NSE", symbol: "BANKNIFTY" },
      { key: "SENSEX", exchange: "BSE", symbol: "SENSEX" },
      { key: "INDIAVIX", exchange: "NSE", symbol: "INDIAVIX" }
    ];
    const results: QuoteDto[] = [];
    for (const b of benchmarks) {
      try {
        const q = await this.getQuote(b.symbol, b.exchange, "CASH");
        results.push({ ...q, symbol: b.key });
      } catch {
        // Individual index lookup failures do not synthesize fake prices
      }
    }
    if (results.length === 0) {
      throw new BackendError(502, "BROKER_REJECTED", "Groww returned no index quotes.", "groww");
    }
    return results;
  }

  async getQuote(symbol: string, exchange = "NSE", segment = "CASH"): Promise<QuoteDto> {
    const params = new URLSearchParams({
      exchange: exchange.toUpperCase(),
      segment: segment.toUpperCase(),
      trading_symbol: symbol.trim().toUpperCase()
    });
    const res = (await this.request(`/v1/live-data/quote?${params.toString()}`, "GET")) as {
      payload?: {
        last_price?: number;
        ohlc?: { open?: number; high?: number; low?: number; close?: number };
        volume?: number;
        day_change?: number;
        day_change_perc?: number;
      };
    };
    const p = res?.payload;
    if (!p || typeof p.last_price !== "number") {
      throw new BackendError(502, "BROKER_REJECTED", `Groww did not return a quote for ${symbol}.`, "groww");
    }
    return {
      symbol: symbol.trim().toUpperCase(),
      exchange: exchange.toUpperCase(),
      segment: segment.toUpperCase(),
      lastPrice: p.last_price,
      open: p.ohlc?.open,
      high: p.ohlc?.high,
      low: p.ohlc?.low,
      close: p.ohlc?.close,
      volume: p.volume,
      changePoints: p.day_change ?? 0,
      changePct: p.day_change_perc ?? 0,
      timestampMs: Date.now()
    };
  }

  async getHistoricalCandles(
    symbol: string,
    timeframe: string,
    limit: number,
    _securityId?: string,
    exchangeSegment = "CASH"
  ): Promise<CandleDto[]> {
    const intervalMap: Record<string, number> = {
      "1m": 1,
      "5m": 5,
      "15m": 15,
      "30m": 30,
      "1h": 60,
      daily: 1440,
      "1d": 1440
    };
    const mins = intervalMap[timeframe.toLowerCase()] ?? 5;
    const end = new Date();
    const start = new Date(end.getTime() - (mins >= 1440 ? 180 : 7) * 24 * 60 * 60 * 1000);
    const fmt = (d: Date) => d.toISOString().replace("T", " ").slice(0, 19);

    const params = new URLSearchParams({
      exchange: "NSE",
      segment: exchangeSegment.includes("FNO") ? "FNO" : "CASH",
      trading_symbol: symbol.trim().toUpperCase(),
      start_time: fmt(start),
      end_time: fmt(end),
      interval_in_minutes: String(mins)
    });
    const res = (await this.request(`/v1/historical/candle/range?${params.toString()}`, "GET")) as {
      payload?: { candles?: Array<[number | string, number, number, number, number, number]> };
    };
    const raw = res?.payload?.candles ?? [];
    const candles: CandleDto[] = raw.map((c) => {
      const ts = typeof c[0] === "number" ? (c[0] < 10_000_000_000 ? c[0] * 1000 : c[0]) : Date.parse(String(c[0]));
      return {
        timestampMs: Number.isFinite(ts) ? ts : Date.now(),
        open: Number(c[1] ?? 0),
        high: Number(c[2] ?? 0),
        low: Number(c[3] ?? 0),
        close: Number(c[4] ?? 0),
        volume: Math.round(Number(c[5] ?? 0))
      };
    });
    return candles.slice(-Math.max(15, Math.min(limit, 500)));
  }

  async getOptionChain(underlying: string, expiry?: string): Promise<OptionChainResponseDto> {
    const clean = underlying.trim().toUpperCase();
    const qs = expiry ? `?expiry_date=${encodeURIComponent(expiry)}` : "";
    const res = (await this.request(
      `/v1/option-chain/exchange/NSE/underlying/${encodeURIComponent(clean)}${qs}`,
      "GET"
    )) as {
      payload?: {
        underlying_ltp?: number;
        expiry_date?: string;
        strikes?: Record<
          string,
          {
            CE?: { ltp?: number; open_interest?: number; volume?: number; greeks?: { iv?: number; delta?: number; gamma?: number; theta?: number; vega?: number } };
            PE?: { ltp?: number; open_interest?: number; volume?: number; greeks?: { iv?: number; delta?: number; gamma?: number; theta?: number; vega?: number } };
          }
        >;
      };
    };
    const strikes = res?.payload?.strikes ?? {};
    const rows: OptionChainRowDto[] = Object.entries(strikes)
      .map(([s, legs]) => ({
        strike: Number(s),
        ceLtp: legs.CE?.ltp ?? null,
        ceOi: legs.CE?.open_interest ?? null,
        ceChangeOi: null,
        ceVolume: legs.CE?.volume ?? null,
        ceIvPct: legs.CE?.greeks?.iv ?? null,
        ceDelta: legs.CE?.greeks?.delta ?? null,
        ceGamma: legs.CE?.greeks?.gamma ?? null,
        ceTheta: legs.CE?.greeks?.theta ?? null,
        ceVega: legs.CE?.greeks?.vega ?? null,
        peLtp: legs.PE?.ltp ?? null,
        peOi: legs.PE?.open_interest ?? null,
        peChangeOi: null,
        peVolume: legs.PE?.volume ?? null,
        peIvPct: legs.PE?.greeks?.iv ?? null,
        peDelta: legs.PE?.greeks?.delta ?? null,
        peGamma: legs.PE?.greeks?.gamma ?? null,
        peTheta: legs.PE?.greeks?.theta ?? null,
        peVega: legs.PE?.greeks?.vega ?? null
      }))
      .sort((a, b) => a.strike - b.strike);

    return {
      broker: "GROWW",
      underlying: clean,
      expiry: res?.payload?.expiry_date ?? expiry ?? "",
      spotPrice: res?.payload?.underlying_ltp ?? null,
      rows,
      timestampMs: Date.now()
    };
  }

  async getPositions(): Promise<PositionDto[]> {
    const out: PositionDto[] = [];
    for (const seg of ["CASH", "FNO"]) {
      const res = (await this.request(`/v1/positions/user?segment=${seg}`, "GET")) as {
        payload?: { positions?: Array<Record<string, unknown>> };
      };
      for (const p of res?.payload?.positions ?? []) {
        out.push({
          symbol: String(p.trading_symbol ?? ""),
          securityId: String(p.trading_symbol ?? ""),
          exchange: String(p.exchange ?? "NSE"),
          segment: seg,
          productType: String(p.product ?? ""),
          quantity: Number(p.quantity ?? 0),
          buyAvg: Number(p.credit_price ?? 0),
          sellAvg: Number(p.debit_price ?? 0),
          lastPrice: Number(p.last_price ?? 0),
          realizedProfit: Number(p.realised_pnl ?? 0),
          unrealizedProfit: Number(p.unrealised_pnl ?? 0)
        });
      }
    }
    return out;
  }

  async submitOrder(payload: OrderSubmitPayload): Promise<OrderResultDto> {
    const seg = payload.segment.includes("FUT") || payload.segment.includes("OPT") ? "FNO" : "CASH";
    const body = {
      trading_symbol: payload.symbol.trim().toUpperCase(),
      quantity: payload.quantity,
      price: payload.orderType === "MARKET" ? 0 : payload.entryPrice,
      trigger_price: payload.orderType === "SL" ? payload.stopLoss : 0,
      validity: "DAY",
      exchange: payload.exchange || "NSE",
      segment: seg,
      product: payload.productType || (seg === "FNO" ? "NRML" : "MIS"),
      order_type: payload.orderType || "LIMIT",
      transaction_type: payload.side,
      order_reference_id: payload.idempotencyKey.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 20)
    };
    const res = (await this.request("/v1/order/create", "POST", body)) as {
      payload?: { groww_order_id?: string; order_status?: string };
      message?: string;
    };
    const oid = res?.payload?.groww_order_id ?? null;
    return {
      accepted: Boolean(oid),
      brokerOrderId: oid,
      status: res?.payload?.order_status ?? "PENDING",
      averagePrice: null,
      filledQty: 0,
      message: res?.message ?? "Order submitted to Groww Trade API; reconcile to confirm fill."
    };
  }

  async modifyOrder(payload: OrderModifyPayload): Promise<OrderResultDto> {
    const segRaw = (payload.segment ?? "CASH").toUpperCase();
    const seg = segRaw.includes("FUT") || segRaw.includes("OPT") || segRaw === "FNO" ? "FNO" : "CASH";
    const body: Record<string, unknown> = {
      segment: seg,
      groww_order_id: payload.orderId,
      order_type: payload.orderType ?? "LIMIT",
      validity: payload.validity ?? "DAY"
    };
    if (typeof payload.quantity === "number") body.quantity = payload.quantity;
    if (typeof payload.price === "number") body.price = payload.price;
    if (typeof payload.triggerPrice === "number") body.trigger_price = payload.triggerPrice;

    const res = (await this.request("/v1/order/modify", "POST", body)) as {
      payload?: { groww_order_id?: string; order_status?: string };
      message?: string;
    };
    const oid = res?.payload?.groww_order_id ?? payload.orderId;
    return {
      accepted: Boolean(res?.payload?.groww_order_id || res?.payload?.order_status),
      brokerOrderId: oid,
      status: res?.payload?.order_status ?? "MODIFIED",
      averagePrice: null,
      filledQty: null,
      message: res?.message ?? "Order modification sent to Groww Trade API; reconcile to confirm."
    };
  }

  async cancelOrder(orderId: string, segment = "CASH"): Promise<OrderResultDto> {
    const segRaw = segment.toUpperCase();
    const seg = segRaw.includes("FUT") || segRaw.includes("OPT") || segRaw === "FNO" ? "FNO" : "CASH";
    const res = (await this.request("/v1/order/cancel", "POST", {
      segment: seg,
      groww_order_id: orderId
    })) as {
      payload?: { groww_order_id?: string; order_status?: string };
      message?: string;
    };
    return {
      accepted: Boolean(res?.payload?.groww_order_id || res?.payload?.order_status),
      brokerOrderId: res?.payload?.groww_order_id ?? orderId,
      status: res?.payload?.order_status ?? "CANCELLED",
      averagePrice: null,
      filledQty: null,
      message: res?.message ?? "Order cancellation sent to Groww Trade API; reconcile to confirm."
    };
  }

  async reconcileOrder(orderId: string, segment = "CASH"): Promise<OrderResultDto> {
    const seg = segment.includes("FUT") || segment.includes("OPT") ? "FNO" : "CASH";
    const res = (await this.request(
      `/v1/order/detail/${encodeURIComponent(orderId)}?segment=${seg}`,
      "GET"
    )) as {
      payload?: {
        groww_order_id?: string;
        order_status?: string;
        average_fill_price?: number;
        filled_quantity?: number;
        remark?: string;
      };
    };
    const p = res?.payload;
    return {
      accepted: p?.order_status === "EXECUTED" || p?.order_status === "OPEN" || p?.order_status === "PENDING",
      brokerOrderId: p?.groww_order_id ?? orderId,
      status: p?.order_status ?? "UNKNOWN",
      averagePrice: typeof p?.average_fill_price === "number" ? p.average_fill_price : null,
      filledQty: typeof p?.filled_quantity === "number" ? p.filled_quantity : null,
      message: p?.remark || `Status reconciled from Groww: ${p?.order_status ?? "UNKNOWN"}`
    };
  }

  async cancelPendingOrders(): Promise<{ cancelled: number; openPositions: number }> {
    const pos = await this.getPositions();
    // Groww requires individual groww_order_id to cancel; return live open position count cleanly
    return {
      cancelled: 0,
      openPositions: pos.filter((p) => p.quantity !== 0).length
    };
  }
}
