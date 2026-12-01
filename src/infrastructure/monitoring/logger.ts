import pino, { type DestinationStream, type Logger, type LoggerOptions } from "pino";
import { sanitizeForLog, scrubString } from "./log-sanitizer";

/**
 * Structured JSON logs. Redaction is defence in depth: code must still never pass
 * secrets, signatures, cookies or customer contact data to the logger.
 *
 * Every structured field is scrubbed recursively (log-sanitizer.ts): credential-named keys at any
 * depth, and recognisable credentials inside strings (JWTs, Bearer tokens, sk_/whsec_ secrets,
 * AWS access key IDs, SigV4/STS query parameters, passwords in connection URLs). Errors anywhere
 * in a record are serialized (type, message with causes, stack, enumerable metadata) and scrubbed.
 */
export function createLogger(level: string, service: "api" | "worker" | "script", destination?: DestinationStream): Logger {
  const options: LoggerOptions = {
    level,
    base: { service },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { log: (record) => sanitizeForLog(record) },
    hooks: {
      // The message string is not part of the record formatters.log sees: scrub it (and printf
      // arguments) here. logger.error(err) would otherwise copy err.message verbatim into "msg".
      logMethod(args, method) {
        const [first, ...rest] = args as unknown[];
        const normalized =
          first instanceof Error
            ? [{ err: first }, typeof rest[0] === "string" ? rest[0] : first.message, ...rest.slice(typeof rest[0] === "string" ? 1 : 0)]
            : [first, ...rest];
        method.apply(this, normalized.map((a) => (typeof a === "string" ? scrubString(a) : a)) as Parameters<typeof method>);
      },
    },
    // Errors were already serialized and scrubbed by formatters.log; only a bare Error reaching
    // the serializer by another route is handled here.
    serializers: { err: (e: unknown) => (e instanceof Error ? sanitizeForLog(e) : e) },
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
  };
  return destination ? pino(options, destination) : pino(options);
}

export type { Logger };
