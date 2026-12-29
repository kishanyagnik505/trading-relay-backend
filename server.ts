import http from "node:http";
import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import helmet from "helmet";
import { DhanAdapter } from "./brokers/dhanAdapter.js";
import { GrowwAdapter } from "./brokers/growwAdapter.js";
import { loadConfig, type AppConfig } from "./config.js";
import { BackendError } from "./errors.js";
import { createApiRouter } from "./routes/apiRouter.js";
import { redactSensitiveText } from "./security.js";
import { attachMarketWebSocketRelay } from "./wsRelay.js";

export function createApp(config: AppConfig) {
  const app = express();
  app.disable("x-powered-by");
  // Trust the first reverse proxy hop (Render.com, Cloud Run, Nginx) for accurate rate limiting
  app.set("trust proxy", 1);
  app.use(helmet());

  // Explicit CORS allowlist only — never wildcard '*' for authenticated trading endpoints
  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin) return callback(null, true); // Native mobile clients send no Origin
        if (config.allowedOrigins.includes(origin)) return callback(null, true);
        callback(new BackendError(403, "AUTH_REQUIRED", "CORS origin not permitted."));
      },
      credentials: false,
      allowedHeaders: ["Authorization", "Content-Type", "Accept"]
    })
  );

  app.use(express.json({ limit: "256kb" }));

  const limiter = rateLimit({
    windowMs: 60_000,
    max: 120,
    standardHeaders: true,
    legacyHeaders: false,
    message: { errorCode: "BROKER_RATE_LIMITED", message: "Too many requests. Slow down." }
  });
  app.use("/api/", limiter);

  // Public minimal liveness check for Render.com (leaks zero secrets or account details)
  app.get("/health", (_req: Request, res: Response) => {
    res.json({
      ok: true,
      status: "healthy",
      service: "market-signals-pro-ai-backend",
      uptimeSeconds: Math.round(process.uptime()),
      timestampMs: Date.now()
    });
  });

  const adapters = {
    dhan: new DhanAdapter(config),
    groww: new GrowwAdapter(config)
  };
  app.use("/api/v1", createApiRouter(config, adapters));

  // Structured error handler with sensitive text redaction
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof BackendError) {
      res.status(err.statusCode).json({
        ok: false,
        errorCode: err.code,
        broker: err.broker,
        message: redactSensitiveText(err.message)
      });
      return;
    }
    if (
      err instanceof SyntaxError &&
      "status" in err &&
      (err as { status?: number }).status === 400
    ) {
      res.status(400).json({
        ok: false,
        errorCode: "INVALID_REQUEST",
        message: "Malformed JSON request body."
      });
      return;
    }
    const message = err instanceof Error ? redactSensitiveText(err.message) : "Internal server error";
    console.error("[server] Unhandled error:", message);
    res.status(500).json({
      ok: false,
      errorCode: "INTERNAL_ERROR",
      message: config.nodeEnv === "production" ? "Internal server error." : message
    });
  });

  return app;
}

export function startServer(): http.Server {
  const config = loadConfig();
  const app = createApp(config);
  const server = http.createServer(app);
  attachMarketWebSocketRelay(server, config);

  server.listen(config.port, "0.0.0.0", () => {
    console.log(
      `[market-signals-pro-ai-backend] Listening on port ${config.port} (LIVE_TRADING_ENABLED=${config.liveTradingEnabled})`
    );
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  return server;
}

const isDirectRun =
  process.argv[1] &&
  (process.argv[1].endsWith("/dist/server.js") || process.argv[1].endsWith("\\dist\\server.js"));

if (isDirectRun) {
  startServer();
}
