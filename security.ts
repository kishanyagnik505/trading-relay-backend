import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import type { AppConfig } from "./config.js";
import { BackendError } from "./errors.js";

/**
 * Constant-time Bearer token check preventing timing side-channels.
 */
export function verifyBearerToken(providedHeader: string | undefined, expectedToken: string): boolean {
  if (!expectedToken || !providedHeader) return false;
  const match = providedHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  const supplied = Buffer.from(match[1].trim(), "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  if (supplied.length !== expected.length) return false;
  return crypto.timingSafeEqual(supplied, expected);
}

export function requireSessionAuth(config: AppConfig) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!config.appSessionToken) {
      next(
        new BackendError(
          503,
          "BACKEND_NOT_CONFIGURED",
          "Backend APP_SESSION_TOKEN is not configured on the server. Set it in backend environment variables."
        )
      );
      return;
    }
    if (!verifyBearerToken(req.headers.authorization, config.appSessionToken)) {
      next(
        new BackendError(
          401,
          "AUTH_REQUIRED",
          "Invalid or missing backend session token. Update the Short-Lived Session JWT in Broker Settings."
        )
      );
      return;
    }
    next();
  };
}

export function isValidOutboundHttpsUrl(rawUrl: string, allowedHosts: string[]): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    // Allow explicit loopback only in automated tests if passed in allowedHosts
    if (!allowedHosts.includes(host)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function redactLogObject(obj: Record<string, unknown>): Record<string, unknown> {
  const redacted: Record<string, unknown> = {};
  const sensitiveKeys = ["authorization", "access-token", "access_token", "client-id", "api_key", "secret", "totp", "password", "token"];
  for (const [k, v] of Object.entries(obj)) {
    if (sensitiveKeys.some((s) => k.toLowerCase().includes(s))) {
      redacted[k] = "[REDACTED]";
    } else {
      redacted[k] = v;
    }
  }
  return redacted;
}

/**
 * Scrubs Bearer tokens, query-string tokens, and common secret patterns before writing logs.
 */
export function redactSensitiveText(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/([?&](?:token|access_token|access-token|api_key|clientId|secret)=)[^&\s]+/gi, "$1[REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, "[REDACTED_JWT]");
}
