import { monitorEventLoopDelay } from "node:perf_hooks";
import type { Logger } from "./logger";

/**
 * Minimal in-process metrics: counters, gauges and latency/size histograms, emitted as one
 * structured log line per interval (Railway log search / Sentry breadcrumbs can alert on it).
 *
 * Label values MUST be low-cardinality (queue names, outcomes, error classes, status classes).
 * Never pass invoice numbers, ids, API keys, customer data or URLs as labels.
 */
type Labels = Record<string, string>;

const keyOf = (name: string, labels?: Labels) => {
  if (!labels) return name;
  const parts = Object.keys(labels)
    .sort()
    .map((k) => `${k}=${labels[k]}`);
  return `${name}{${parts.join(",")}}`;
};

/** Bounded reservoir (Algorithm R) so a busy interval cannot grow memory without limit. */
class Histogram {
  private samples: number[] = [];
  count = 0;
  sum = 0;
  max = 0;
  constructor(private readonly cap = 5_000) {}
  observe(v: number) {
    this.count++;
    this.sum += v;
    if (v > this.max) this.max = v;
    if (this.samples.length < this.cap) this.samples.push(v);
    else {
      const j = Math.floor(Math.random() * this.count);
      if (j < this.cap) this.samples[j] = v;
    }
  }
  summary() {
    const s = [...this.samples].sort((a, b) => a - b);
    const q = (p: number) => (s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))]! : 0);
    const r = (n: number) => Math.round(n * 100) / 100;
    return { count: this.count, avg: this.count ? r(this.sum / this.count) : 0, p50: r(q(0.5)), p95: r(q(0.95)), p99: r(q(0.99)), max: r(this.max) };
  }
}

export class Metrics {
  private counters = new Map<string, number>();
  private gauges = new Map<string, number>();
  private histograms = new Map<string, Histogram>();

  inc(name: string, labels?: Labels, by = 1) {
    const k = keyOf(name, labels);
    this.counters.set(k, (this.counters.get(k) ?? 0) + by);
  }
  gauge(name: string, value: number, labels?: Labels) {
    this.gauges.set(keyOf(name, labels), value);
  }
  observe(name: string, value: number, labels?: Labels) {
    const k = keyOf(name, labels);
    let h = this.histograms.get(k);
    if (!h) this.histograms.set(k, (h = new Histogram()));
    h.observe(value);
  }
  /** Measures an async operation in milliseconds (recorded on success and failure). */
  async time<T>(name: string, fn: () => Promise<T>, labels?: Labels): Promise<T> {
    const t = performance.now();
    try {
      return await fn();
    } finally {
      this.observe(name, performance.now() - t, labels);
    }
  }
  counter(name: string, labels?: Labels) {
    return this.counters.get(keyOf(name, labels)) ?? 0;
  }
  /** Last value set for a gauge, or undefined if it was never set in this process. */
  gaugeValue(name: string, labels?: Labels) {
    return this.gauges.get(keyOf(name, labels));
  }
  /** Counters are cumulative; histograms cover the interval since the previous snapshot. */
  snapshot(resetHistograms = true) {
    const out = {
      counters: Object.fromEntries(this.counters),
      gauges: Object.fromEntries(this.gauges),
      histograms: Object.fromEntries([...this.histograms].map(([k, h]) => [k, h.summary()])),
    };
    if (resetHistograms) this.histograms.clear();
    return out;
  }
  reset() {
    this.counters.clear();
    this.gauges.clear();
    this.histograms.clear();
  }
}

/** Process-wide registry. */
export const metrics = new Metrics();

export interface MetricsReporter {
  stop(): Promise<void>;
}

/**
 * Samples process gauges (memory, CPU, event-loop lag) plus caller-provided gauges, then logs a
 * snapshot every `intervalMs`. Collection failures are logged, never thrown.
 */
export function startMetricsReporter(opts: { logger: Logger; intervalMs: number; collect?: () => Promise<void> }): MetricsReporter {
  if (opts.intervalMs <= 0) return { stop: async () => undefined };
  const loop = monitorEventLoopDelay({ resolution: 20 });
  loop.enable();
  let lastCpu = process.cpuUsage();
  let lastAt = performance.now();
  let running: Promise<void> = Promise.resolve();

  const tick = async () => {
    const mem = process.memoryUsage();
    metrics.gauge("process_rss_bytes", mem.rss);
    metrics.gauge("process_heap_used_bytes", mem.heapUsed);
    const cpu = process.cpuUsage(lastCpu);
    const elapsedMs = performance.now() - lastAt;
    metrics.gauge("process_cpu_percent", Math.round(((cpu.user + cpu.system) / 1000 / elapsedMs) * 1000) / 10);
    lastCpu = process.cpuUsage();
    lastAt = performance.now();
    metrics.gauge("event_loop_lag_p99_ms", Math.round(loop.percentile(99) / 1e4) / 100);
    metrics.gauge("event_loop_lag_max_ms", Math.round(loop.max / 1e4) / 100);
    loop.reset();
    try {
      await opts.collect?.();
    } catch (e) {
      opts.logger.warn({ err: (e as Error).message }, "metrics collection failed");
    }
    opts.logger.info({ metrics: metrics.snapshot() }, "metrics");
  };
  // At most one snapshot in flight: when collection (DB/Redis gauges) is slower than the interval,
  // the overdue tick is skipped instead of queued, so pending ticks cannot accumulate.
  let busy = false;
  const timer = setInterval(() => {
    if (busy) {
      metrics.inc("metrics_ticks_skipped_total");
      return;
    }
    busy = true;
    running = tick()
      .catch((e) => opts.logger.warn({ err: (e as Error).message }, "metrics snapshot failed"))
      .finally(() => {
        busy = false;
      });
  }, opts.intervalMs);
  timer.unref();
  return {
    async stop() {
      clearInterval(timer);
      loop.disable();
      await running;
    },
  };
}
