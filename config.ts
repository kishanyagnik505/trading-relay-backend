import "dotenv/config";
import { z } from "zod";

const EnvSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  NODE_ENV: z.enum(["development", "test", "production"]).default("production"),
  ALLOWED_ORIGINS: z.string().default(""),
  APP_SESSION_TOKEN: z.string().default(""),
  LIVE_TRADING_ENABLED: z
    .string()
    .default("false")
    .transform((v) => v.toLowerCase() === "true"),
  MAX_ORDER_NOTIONAL_INR: z.coerce.number().positive().default(50000),
  MAX_DAILY_ORDERS: z.coerce.number().int().min(1).max(50).default(3),
  DHAN_BASE_URL: z.string().url().default("https://api.dhan.co/v2"),
  DHAN_FEED_WSS_URL: z.string().default("wss://api-feed.dhan.co"),
  DHAN_CLIENT_ID: z.string().default(""),
  DHAN_ACCESS_TOKEN: z.string().default(""),
  GROWW_BASE_URL: z.string().url().default("https://api.groww.in"),
  GROWW_ACCESS_TOKEN: z.string().default(""),
  GROWW_API_KEY: z.string().default(""),
  GROWW_TOTP_SECRET: z.string().default("")
});

export interface AppConfig {
  port: number;
  nodeEnv: "development" | "test" | "production";
  allowedOrigins: string[];
  appSessionToken: string;
  liveTradingEnabled: boolean;
  maxOrderNotionalInr: number;
  maxDailyOrders: number;
  dhan: {
    baseUrl: string;
    feedWssUrl: string;
    clientId: string;
    accessToken: string;
  };
  groww: {
    baseUrl: string;
    accessToken: string;
    apiKey: string;
    totpSecret: string;
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.parse(env);
  if (parsed.NODE_ENV === "production") {
    if (!parsed.DHAN_BASE_URL.startsWith("https://")) {
      throw new Error("DHAN_BASE_URL must use https:// in production.");
    }
    if (!parsed.GROWW_BASE_URL.startsWith("https://")) {
      throw new Error("GROWW_BASE_URL must use https:// in production.");
    }
    if (parsed.DHAN_FEED_WSS_URL && !parsed.DHAN_FEED_WSS_URL.startsWith("wss://")) {
      throw new Error("DHAN_FEED_WSS_URL must use wss:// in production.");
    }
  }
  return {
    port: parsed.PORT,
    nodeEnv: parsed.NODE_ENV,
    allowedOrigins: parsed.ALLOWED_ORIGINS.split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
    appSessionToken: parsed.APP_SESSION_TOKEN.trim(),
    liveTradingEnabled: parsed.LIVE_TRADING_ENABLED,
    maxOrderNotionalInr: parsed.MAX_ORDER_NOTIONAL_INR,
    maxDailyOrders: parsed.MAX_DAILY_ORDERS,
    dhan: {
      baseUrl: parsed.DHAN_BASE_URL.replace(/\/+$/, ""),
      feedWssUrl: parsed.DHAN_FEED_WSS_URL.trim(),
      clientId: parsed.DHAN_CLIENT_ID.trim(),
      accessToken: parsed.DHAN_ACCESS_TOKEN.trim()
    },
    groww: {
      baseUrl: parsed.GROWW_BASE_URL.replace(/\/+$/, ""),
      accessToken: parsed.GROWW_ACCESS_TOKEN.trim(),
      apiKey: parsed.GROWW_API_KEY.trim(),
      totpSecret: parsed.GROWW_TOTP_SECRET.trim()
    }
  };
}

/**
 * Decodes JWT payload exp claim WITHOUT trusting signature (broker API still validates signature).
 * Used strictly to display honest token expiry warnings.
 */
export function readJwtExpiryInfo(token: string): {
  isJwt: boolean;
  expiresAtMs: number | null;
  expired: boolean;
  label: string;
} {
  const parts = token.split(".");
  if (parts.length !== 3) {
    return {
      isJwt: false,
      expiresAtMs: null,
      expired: false,
      label: token.length > 0 ? "Opaque Token (verified via broker API)" : "No Token Configured"
    };
  }
  try {
    const payloadJson = Buffer.from(parts[1], "base64url").toString("utf8");
    const payload = JSON.parse(payloadJson) as { exp?: number };
    if (typeof payload.exp !== "number") {
      return { isJwt: true, expiresAtMs: null, expired: false, label: "No exp claim" };
    }
    const expiresAtMs = payload.exp * 1000;
    const now = Date.now();
    const expired = expiresAtMs <= now;
    const iso = new Date(expiresAtMs).toISOString().replace("T", " ").slice(0, 16) + " UTC";
    return {
      isJwt: true,
      expiresAtMs,
      expired,
      label: expired ? `EXPIRED (${iso})` : `Valid until ${iso}`
    };
  } catch {
    return { isJwt: false, expiresAtMs: null, expired: false, label: "Unparseable Token" };
  }
}

/**
 * Groww Trade API access tokens expire daily at 06:00 AM IST.
 */
export function nextGrowwDailyExpiryLabel(): string {
  const now = new Date();
  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  const istNow = new Date(now.getTime() + istOffsetMs);
  const next = new Date(istNow);
  next.setUTCHours(6, 0, 0, 0);
  if (istNow.getUTCHours() >= 6) {
    next.setUTCDate(next.getUTCDate() + 1);
  }
  const yyyy = next.getUTCFullYear();
  const mm = String(next.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(next.getUTCDate()).padStart(2, "0");
  return `Expires ${yyyy}-${mm}-${dd} 06:00 IST (daily rotation)`;
}

export function isNseSessionOpen(): boolean {
  const now = new Date();
  const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
  const day = ist.getUTCDay();
  if (day === 0 || day === 6) return false;
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  return mins >= 9 * 60 + 15 && mins <= 15 * 60 + 30;
}

export function getMarketSessionStatus(): {
  exchange: string;
  session: "OPEN" | "PRE_OPEN" | "CLOSED" | "WEEKEND";
  isOpen: boolean;
  istTime: string;
  regularHours: string;
  note: string;
} {
  const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  const day = ist.getUTCDay();
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const istTime = ist.toISOString().replace("T", " ").slice(0, 19) + " IST";

  let session: "OPEN" | "PRE_OPEN" | "CLOSED" | "WEEKEND" = "CLOSED";
  if (day === 0 || day === 6) {
    session = "WEEKEND";
  } else if (mins >= 9 * 60 && mins < 9 * 60 + 15) {
    session = "PRE_OPEN";
  } else if (mins >= 9 * 60 + 15 && mins <= 15 * 60 + 30) {
    session = "OPEN";
  }

  return {
    exchange: "NSE",
    session,
    isOpen: session === "OPEN",
    istTime,
    regularHours: "Mon-Fri 09:15-15:30 IST",
    note: "Schedule-based NSE session status. Verify live feed status via /api/v1/brokers/:broker/status."
  };
}
