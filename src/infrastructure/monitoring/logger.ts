import pino, { type Logger } from "pino";

/**
 * Structured JSON logs. Redaction is defence in depth: code must still never pass
 * secrets, signatures, cookies or customer contact data to the logger.
 */
export function createLogger(level: string, service: "api" | "worker" | "script"): Logger {
  return pino({
    level,
    base: { service },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [
        "req.headers.authorization",
        "req.headers.cookie",
        "req.headers['x-signature']",
        "req.headers['x-csrf-token']",
        "res.headers['set-cookie']",
        "*.password",
        "*.secret",
        "*.apiSecret",
        "*.webhookSecret",
        "*.email",
        "*.phone",
      ],
      censor: "[redacted]",
    },
  });
}

export type { Logger };
