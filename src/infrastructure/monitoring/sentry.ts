import * as Sentry from "@sentry/node";

let enabled = false;

export function initSentry(dsn: string | undefined, environment: string, service: "api" | "worker"): void {
  if (!dsn) return;
  Sentry.init({
    dsn,
    environment,
    serverName: service,
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: { request: { deny: ["authorization", "cookie", "x-signature", "x-csrf-token"] }, response: false },
      httpBodies: [],
      urlQueryParams: false,
    },
    tracesSampleRate: 0,
    beforeSend(event) {
      // Never ship request bodies, cookies or auth headers to a third party.
      if (event.request) {
        delete event.request.data;
        delete event.request.cookies;
        if (event.request.headers) {
          for (const h of ["cookie", "authorization", "x-signature", "x-csrf-token"]) delete event.request.headers[h];
        }
      }
      return event;
    },
  });
  enabled = true;
}

export function captureError(err: unknown, context: Record<string, string | number | undefined> = {}): void {
  if (!enabled) return;
  Sentry.withScope((scope) => {
    for (const [k, v] of Object.entries(context)) if (v !== undefined) scope.setTag(k, String(v));
    Sentry.captureException(err);
  });
}

export async function flushSentry(timeoutMs = 2_000): Promise<void> {
  if (enabled) await Sentry.flush(timeoutMs);
}
