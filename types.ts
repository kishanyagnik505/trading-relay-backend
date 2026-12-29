export type BrokerKey = "dhan" | "groww";

export interface BrokerHealthDto {
  ok: boolean;
  broker: string;
  authStatus: string;
  feedStatus: string;
  orderStatus: string;
  tokenExpiry: string;
  liveTradingEnabled: boolean;
  message: string;
  errorCode?: string;
}

export interface InstrumentDto {
  symbol: string;
  exchange: string;
  segment: string;
  securityId: string;
  lotSize: number;
  instrumentType: string;
  expiry?: string;
}

export interface QuoteDto {
  symbol: string;
  exchange: string;
  segment: string;
  lastPrice: number;
  open?: number;
  high?: number;
  low?: number;
  close?: number;
  volume?: number;
  changePoints: number;
  changePct: number;
  timestampMs: number;
}

export interface CandleDto {
  timestampMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface OptionChainRowDto {
  strike: number;
  ceLtp: number | null;
  ceOi: number | null;
  ceChangeOi: number | null;
  ceVolume: number | null;
  ceIvPct: number | null;
  ceDelta: number | null;
  ceGamma: number | null;
  ceTheta: number | null;
  ceVega: number | null;
  peLtp: number | null;
  peOi: number | null;
  peChangeOi: number | null;
  peVolume: number | null;
  peIvPct: number | null;
  peDelta: number | null;
  peGamma: number | null;
  peTheta: number | null;
  peVega: number | null;
}

export interface OptionChainResponseDto {
  broker: string;
  underlying: string;
  expiry: string;
  spotPrice: number | null;
  rows: OptionChainRowDto[];
  timestampMs: number;
}

export interface PositionDto {
  symbol: string;
  securityId: string;
  exchange: string;
  segment: string;
  productType: string;
  quantity: number;
  buyAvg: number;
  sellAvg: number;
  lastPrice: number;
  realizedProfit: number;
  unrealizedProfit: number;
}

export interface OrderSubmitPayload {
  idempotencyKey: string;
  broker: string;
  symbol: string;
  securityId?: string;
  exchange?: string;
  segment: string;
  side: "BUY" | "SELL";
  quantity: number;
  entryPrice: number;
  stopLoss: number;
  target1: number;
  orderType?: "MARKET" | "LIMIT" | "SL";
  productType?: string;
  exitMode: string;
  userApprovedAtMs: number;
}

export interface OrderModifyPayload {
  broker: string;
  orderId: string;
  segment?: string;
  orderType?: "MARKET" | "LIMIT" | "SL" | "SL_M";
  quantity?: number;
  price?: number;
  triggerPrice?: number;
  validity?: "DAY" | "IOC";
  disclosedQuantity?: number;
}

export interface OrderResultDto {
  accepted: boolean;
  brokerOrderId: string | null;
  status: string;
  averagePrice: number | null;
  filledQty: number | null;
  message: string;
}

export interface EmergencyStopResultDto {
  stopped: boolean;
  cancelledPendingOrders: number;
  openPositionsCount: number;
  message: string;
}

export interface BrokerAdapter {
  readonly key: BrokerKey;
  verifyStatus(liveTradingEnabled: boolean): Promise<BrokerHealthDto>;
  searchInstruments(query: string, exchange?: string): Promise<InstrumentDto[]>;
  getIndexQuotes(): Promise<QuoteDto[]>;
  getQuote(symbol: string, exchange?: string, segment?: string): Promise<QuoteDto>;
  getHistoricalCandles(
    symbol: string,
    timeframe: string,
    limit: number,
    securityId?: string,
    exchangeSegment?: string
  ): Promise<CandleDto[]>;
  getOptionChain(underlying: string, expiry?: string): Promise<OptionChainResponseDto>;
  getPositions(): Promise<PositionDto[]>;
  submitOrder(payload: OrderSubmitPayload): Promise<OrderResultDto>;
  modifyOrder(payload: OrderModifyPayload): Promise<OrderResultDto>;
  cancelOrder(orderId: string, segment?: string): Promise<OrderResultDto>;
  reconcileOrder(orderId: string, segment?: string): Promise<OrderResultDto>;
  cancelPendingOrders(): Promise<{ cancelled: number; openPositions: number }>;
}

/**
 * Shared HTTP fetch wrapper with strict timeout and clean broker error mapping.
 */
export async function brokerFetchJson(
  url: string,
  init: RequestInit,
  broker: string,
  timeoutMs = 15_000
): Promise<{ status: number; data: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    const rawText = await res.text();
    let parsed: unknown = null;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = { raw: rawText.slice(0, 300) };
      }
    }
    return { status: res.status, data: parsed };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Network failure";
    const isAbort = err instanceof Error && err.name === "AbortError";
    throw new Error(
      isAbort
        ? `${broker} request timed out after ${timeoutMs}ms`
        : `${broker} unreachable: ${msg}`
    );
  } finally {
    clearTimeout(timer);
  }
}
