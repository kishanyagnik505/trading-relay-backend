export type ErrorCode =
  | "AUTH_REQUIRED"
  | "INVALID_REQUEST"
  | "BACKEND_NOT_CONFIGURED"
  | "BROKER_CREDENTIALS_MISSING"
  | "BROKER_TOKEN_INVALID"
  | "BROKER_TOKEN_EXPIRED"
  | "BROKER_UNREACHABLE"
  | "BROKER_RATE_LIMITED"
  | "BROKER_REJECTED"
  | "LIVE_TRADING_DISABLED"
  | "EMERGENCY_STOP_ACTIVE"
  | "DUPLICATE_ORDER"
  | "RISK_LIMIT_EXCEEDED"
  | "NOT_SUPPORTED"
  | "INTERNAL_ERROR";

export class BackendError extends Error {
  public readonly statusCode: number;
  public readonly code: ErrorCode;
  public readonly broker?: string;

  constructor(statusCode: number, code: ErrorCode, message: string, broker?: string) {
    super(message);
    this.name = "BackendError";
    this.statusCode = statusCode;
    this.code = code;
    this.broker = broker;
  }
}

export function extractSafeErrorMessage(payload: unknown, fallback: string): string {
  if (!payload || typeof payload !== "object") return fallback;
  const obj = payload as Record<string, unknown>;
  for (const key of ["errorMessage", "internalErrorMessage", "message", "error", "detail"]) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim().slice(0, 260);
    }
  }
  if (obj.error && typeof obj.error === "object") {
    const nested = obj.error as Record<string, unknown>;
    if (typeof nested.message === "string" && nested.message.trim().length > 0) {
      return nested.message.trim().slice(0, 260);
    }
  }
  return fallback;
}
