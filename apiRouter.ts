import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import type { AppConfig } from "../config.js";
import { getMarketSessionStatus } from "../config.js";
import type { BrokerAdapter, BrokerKey } from "../brokers/types.js";
import { BackendError } from "../errors.js";
import { requireSessionAuth } from "../security.js";

const OrderSubmitSchema = z.object({
  idempotencyKey: z.string().min(6).max(64),
  broker: z.enum(["DHAN", "GROWW", "dhan", "groww"]),
  symbol: z.string().min(1).max(40),
  securityId: z.string().max(32).optional(),
  exchange: z.enum(["NSE", "BSE", "NSE_EQ", "NSE_FNO", "BSE_EQ"]).optional(),
  segment: z.string().min(2).max(32),
  side: z.enum(["BUY", "SELL"]),
  quantity: z.number().int().positive().max(100_000),
  entryPrice: z.number().positive(),
  stopLoss: z.number().positive(),
  target1: z.number().positive(),
  orderType: z.enum(["MARKET", "LIMIT", "SL"]).optional(),
  productType: z.string().max(24).optional(),
  exitMode: z.string().max(40).default("AUTO_SL_TP"),
  userApprovedAtMs: z.number().int().positive()
});

const OrderModifySchema = z.object({
  broker: z.enum(["DHAN", "GROWW", "dhan", "groww"]).default("dhan"),
  segment: z.string().max(32).optional(),
  orderType: z.enum(["MARKET", "LIMIT", "SL", "SL_M"]).optional(),
  quantity: z.number().int().positive().max(100_000).optional(),
  price: z.number().positive().optional(),
  triggerPrice: z.number().positive().optional(),
  validity: z.enum(["DAY", "IOC"]).optional(),
  disclosedQuantity: z.number().int().nonnegative().optional(),
  userApprovedAtMs: z.number().int().positive()
});

interface RuntimeSafetyState {
  emergencyStopActive: boolean;
  dailyOrdersSubmitted: number;
  dayKey: string;
  idempotencyCache: Map<string, { createdAt: number; result: unknown }>;
}

function currentDayKey(): string {
  return new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function resolveBroker(raw: string | undefined, adapters: Record<BrokerKey, BrokerAdapter>): BrokerAdapter {
  const key = (raw || "dhan").trim().toLowerCase();
  if (key === "dhan") return adapters.dhan;
  if (key === "groww") return adapters.groww;
  throw new BackendError(400, "INVALID_REQUEST", `Unsupported broker '${raw}'. Use 'dhan' or 'groww'.`);
}

export function createApiRouter(
  config: AppConfig,
  adapters: Record<BrokerKey, BrokerAdapter>
): Router {
  const router = Router();
  const state: RuntimeSafetyState = {
    emergencyStopActive: false,
    dailyOrdersSubmitted: 0,
    dayKey: currentDayKey(),
    idempotencyCache: new Map()
  };

  function rollDayIfNeeded(): void {
    const today = currentDayKey();
    if (state.dayKey !== today) {
      state.dayKey = today;
      state.dailyOrdersSubmitted = 0;
    }
    // Prune idempotency cache entries older than 24h
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const [k, v] of state.idempotencyCache.entries()) {
      if (v.createdAt < cutoff) state.idempotencyCache.delete(k);
    }
  }

  // All /api/v1/* endpoints require verified session auth
  router.use(requireSessionAuth(config));

  router.get("/config/status", (_req: Request, res: Response) => {
    rollDayIfNeeded();
    res.json({
      configured: true,
      liveTradingEnabled: config.liveTradingEnabled,
      emergencyStopActive: state.emergencyStopActive,
      maxOrderNotionalInr: config.maxOrderNotionalInr,
      maxDailyOrders: config.maxDailyOrders,
      dailyOrdersSubmitted: state.dailyOrdersSubmitted,
      brokers: {
        dhanCredentialsPresent: Boolean(config.dhan.clientId && config.dhan.accessToken),
        growwCredentialsPresent: Boolean(config.groww.accessToken)
      }
    });
  });

  router.get("/brokers/:broker/status", async (req: Request, res: Response, next: NextFunction) => {
    try {
      const brokerParam = Array.isArray(req.params.broker) ? req.params.broker[0] : req.params.broker;
      const adapter = resolveBroker(brokerParam, adapters);
      const status = await adapter.verifyStatus(config.liveTradingEnabled && !state.emergencyStopActive);
      res.status(200).json(status);
    } catch (err) {
      next(err);
    }
  });

  router.get("/instruments", async (req: Request, res: Response, next: NextFunction) => {
    try {
      const adapter = resolveBroker(String(req.query.broker || "dhan"), adapters);
      const query = String(req.query.query || "").trim();
      const exchange = req.query.exchange ? String(req.query.exchange) : undefined;
      const items = await adapter.searchInstruments(query, exchange);
      res.json(items);
    } catch (err) {
      next(err);
    }
  });

  router.get("/market/status", (_req: Request, res: Response) => {
    res.json({
      ...getMarketSessionStatus(),
      liveTradingEnabled: config.liveTradingEnabled && !state.emergencyStopActive,
      emergencyStopActive: state.emergencyStopActive,
      brokers: {
        dhanConfigured: Boolean(config.dhan.clientId && config.dhan.accessToken),
        growwConfigured: Boolean(config.groww.accessToken)
      }
    });
  });

  router.get("/market/indices", async (req: Request, res: Response, next: NextFunction) => {
    try {
      const adapter = resolveBroker(String(req.query.broker || "dhan"), adapters);
      const quotes = await adapter.getIndexQuotes();
      res.json(quotes);
    } catch (err) {
      next(err);
    }
  });

  router.get("/market/quote", async (req: Request, res: Response, next: NextFunction) => {
    try {
      const symbol = String(req.query.symbol || "").trim();
      if (!symbol) {
        throw new BackendError(400, "INVALID_REQUEST", "Query parameter 'symbol' is required.");
      }
      const adapter = resolveBroker(String(req.query.broker || "dhan"), adapters);
      const quote = await adapter.getQuote(
        symbol,
        req.query.exchange ? String(req.query.exchange) : undefined,
        req.query.segment ? String(req.query.segment) : undefined
      );
      res.json(quote);
    } catch (err) {
      next(err);
    }
  });

  router.get("/market/candles", async (req: Request, res: Response, next: NextFunction) => {
    try {
      const symbol = String(req.query.symbol || "").trim();
      const timeframe = String(req.query.timeframe || "5m").trim();
      const limit = Number(req.query.limit || 120);
      if (!symbol) {
        throw new BackendError(400, "INVALID_REQUEST", "Query parameter 'symbol' is required.");
      }
      const adapter = resolveBroker(String(req.query.broker || "dhan"), adapters);
      const candles = await adapter.getHistoricalCandles(
        symbol,
        timeframe,
        Number.isFinite(limit) ? limit : 120,
        req.query.securityId ? String(req.query.securityId) : undefined,
        req.query.exchangeSegment ? String(req.query.exchangeSegment) : undefined
      );
      res.json(candles);
    } catch (err) {
      next(err);
    }
  });

  router.get("/market/option-chain", async (req: Request, res: Response, next: NextFunction) => {
    try {
      const underlying = String(req.query.underlying || "").trim();
      if (!underlying) {
        throw new BackendError(400, "INVALID_REQUEST", "Query parameter 'underlying' is required.");
      }
      const adapter = resolveBroker(String(req.query.broker || "dhan"), adapters);
      const expiry = req.query.expiry ? String(req.query.expiry) : undefined;
      const chain = await adapter.getOptionChain(underlying, expiry);
      res.json(chain);
    } catch (err) {
      next(err);
    }
  });

  router.get("/positions", async (req: Request, res: Response, next: NextFunction) => {
    try {
      const adapter = resolveBroker(String(req.query.broker || "dhan"), adapters);
      const positions = await adapter.getPositions();
      res.json(positions);
    } catch (err) {
      next(err);
    }
  });

  router.post("/orders/submit", async (req: Request, res: Response, next: NextFunction) => {
    try {
      rollDayIfNeeded();
      if (state.emergencyStopActive) {
        throw new BackendError(
          409,
          "EMERGENCY_STOP_ACTIVE",
          "Emergency STOP is active on the server. Reset kill switch before submitting new orders."
        );
      }
      if (!config.liveTradingEnabled) {
        throw new BackendError(
          403,
          "LIVE_TRADING_DISABLED",
          "LIVE_TRADING_ENABLED=false on the server. Live order submission is locked until verified and explicitly enabled."
        );
      }

      const parsed = OrderSubmitSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new BackendError(
          400,
          "INVALID_REQUEST",
          `Invalid order payload: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`
        );
      }
      const payload = parsed.data;

      // Enforce Stop Loss direction strictly on the server too
      if (payload.side === "BUY" && payload.stopLoss >= payload.entryPrice) {
        throw new BackendError(400, "INVALID_REQUEST", "BUY order Stop Loss must be strictly below entryPrice.");
      }
      if (payload.side === "SELL" && payload.stopLoss <= payload.entryPrice) {
        throw new BackendError(400, "INVALID_REQUEST", "SELL order Stop Loss must be strictly above entryPrice.");
      }

      // Check idempotency key to prevent duplicate execution
      const existing = state.idempotencyCache.get(payload.idempotencyKey);
      if (existing) {
        res.status(409).json({
          accepted: false,
          brokerOrderId: null,
          status: "DUPLICATE_BLOCKED",
          averagePrice: null,
          filledQty: null,
          message: "Duplicate order blocked by server idempotency protection.",
          errorCode: "DUPLICATE_ORDER"
        });
        return;
      }

      // Check server-side notional & daily trade count caps
      const notional = payload.entryPrice * payload.quantity;
      if (notional > config.maxOrderNotionalInr) {
        throw new BackendError(
          403,
          "RISK_LIMIT_EXCEEDED",
          `Order notional ₹${notional.toFixed(2)} exceeds server limit MAX_ORDER_NOTIONAL_INR=₹${config.maxOrderNotionalInr}.`
        );
      }
      if (state.dailyOrdersSubmitted >= config.maxDailyOrders) {
        throw new BackendError(
          403,
          "RISK_LIMIT_EXCEEDED",
          `Daily server order cap (${config.maxDailyOrders}) reached.`
        );
      }

      // Require recent explicit human approval timestamp (within 5 minutes)
      if (Math.abs(Date.now() - payload.userApprovedAtMs) > 5 * 60_000) {
        throw new BackendError(
          400,
          "INVALID_REQUEST",
          "User approval timestamp expired (>5 minutes). Re-approve the trade."
        );
      }

      const adapter = resolveBroker(payload.broker, adapters);
      const result = await adapter.submitOrder(payload);
      state.dailyOrdersSubmitted += 1;
      state.idempotencyCache.set(payload.idempotencyKey, { createdAt: Date.now(), result });
      res.status(result.accepted ? 200 : 502).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.put("/orders/:orderId", async (req: Request, res: Response, next: NextFunction) => {
    try {
      rollDayIfNeeded();
      if (state.emergencyStopActive) {
        throw new BackendError(
          409,
          "EMERGENCY_STOP_ACTIVE",
          "Emergency STOP is active on the server. Reset kill switch before modifying orders."
        );
      }
      if (!config.liveTradingEnabled) {
        throw new BackendError(
          403,
          "LIVE_TRADING_DISABLED",
          "LIVE_TRADING_ENABLED=false on the server. Order modification is locked until verified and explicitly enabled."
        );
      }
      const rawOrderId = Array.isArray(req.params.orderId) ? req.params.orderId[0] : req.params.orderId;
      const orderId = rawOrderId?.trim();
      if (!orderId) {
        throw new BackendError(400, "INVALID_REQUEST", "Order ID is required.");
      }
      const parsed = OrderModifySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new BackendError(
          400,
          "INVALID_REQUEST",
          `Invalid modify payload: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`
        );
      }
      const payload = parsed.data;
      if (Math.abs(Date.now() - payload.userApprovedAtMs) > 5 * 60_000) {
        throw new BackendError(
          400,
          "INVALID_REQUEST",
          "User approval timestamp expired (>5 minutes). Re-approve the modification."
        );
      }
      const adapter = resolveBroker(payload.broker, adapters);
      const result = await adapter.modifyOrder({
        broker: payload.broker,
        orderId,
        segment: payload.segment,
        orderType: payload.orderType,
        quantity: payload.quantity,
        price: payload.price,
        triggerPrice: payload.triggerPrice,
        validity: payload.validity,
        disclosedQuantity: payload.disclosedQuantity
      });
      res.status(result.accepted ? 200 : 502).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.delete("/orders/:orderId", async (req: Request, res: Response, next: NextFunction) => {
    try {
      const rawOrderId = Array.isArray(req.params.orderId) ? req.params.orderId[0] : req.params.orderId;
      const orderId = rawOrderId?.trim();
      if (!orderId) {
        throw new BackendError(400, "INVALID_REQUEST", "Order ID is required.");
      }
      // Cancelling a pending order reduces risk, so it is permitted even when emergency STOP is active.
      // Still strictly requires server-side LIVE_TRADING_ENABLED=true unless explicitly configured.
      if (!config.liveTradingEnabled && !state.emergencyStopActive) {
        throw new BackendError(
          403,
          "LIVE_TRADING_DISABLED",
          "LIVE_TRADING_ENABLED=false on the server. Enable live trading or activate emergency STOP to cancel live broker orders."
        );
      }
      const adapter = resolveBroker(String(req.query.broker || "dhan"), adapters);
      const segment = req.query.segment ? String(req.query.segment) : undefined;
      const result = await adapter.cancelOrder(orderId, segment);
      res.status(result.accepted ? 200 : 502).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post("/orders/:orderId/reconcile", async (req: Request, res: Response, next: NextFunction) => {
    try {
      const rawOrderId = Array.isArray(req.params.orderId) ? req.params.orderId[0] : req.params.orderId;
      const orderId = rawOrderId?.trim();
      if (!orderId) {
        throw new BackendError(400, "INVALID_REQUEST", "Order ID is required.");
      }
      const adapter = resolveBroker(
        String(req.query.broker || req.body?.broker || "dhan"),
        adapters
      );
      const segment = req.query.segment ? String(req.query.segment) : req.body?.segment;
      const status = await adapter.reconcileOrder(orderId, segment);
      res.json(status);
    } catch (err) {
      next(err);
    }
  });

  router.post("/risk/emergency-stop", async (_req: Request, res: Response, next: NextFunction) => {
    try {
      state.emergencyStopActive = true;
      let totalCancelled = 0;
      const notes: string[] = [];

      if (config.dhan.clientId && config.dhan.accessToken) {
        try {
          const r = await adapters.dhan.cancelPendingOrders();
          totalCancelled += r.cancelled;
          notes.push(`Dhan: cancelled ${r.cancelled} pending, ${r.openPositions} open position(s) remain.`);
        } catch (err) {
          notes.push(`Dhan cancel check failed: ${err instanceof Error ? err.message : "unknown"}`);
        }
      }
      if (config.groww.accessToken) {
        try {
          const r = await adapters.groww.cancelPendingOrders();
          totalCancelled += r.cancelled;
          notes.push(`Groww: ${r.openPositions} open position(s) remain.`);
        } catch (err) {
          notes.push(`Groww check failed: ${err instanceof Error ? err.message : "unknown"}`);
        }
      }

      res.json({
        stopped: true,
        cancelledPendingOrders: totalCancelled,
        message: notes.length > 0 ? notes.join(" ") : "Emergency STOP armed. All new orders blocked."
      });
    } catch (err) {
      next(err);
    }
  });

  router.post("/risk/reset-stop", (_req: Request, res: Response) => {
    state.emergencyStopActive = false;
    res.json({
      stopped: false,
      cancelledPendingOrders: 0,
      message: "Emergency STOP disarmed. Live orders still obey LIVE_TRADING_ENABLED and risk caps."
    });
  });

  return router;
}
