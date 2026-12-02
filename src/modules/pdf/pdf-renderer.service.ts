import { execFile, type ChildProcess } from "node:child_process";
import puppeteer, { type Browser, type BrowserContext, type Page } from "puppeteer";
import { metrics } from "../../infrastructure/monitoring/metrics";
import { BoundedSemaphore } from "../../shared/utils/semaphore";

export interface PdfRenderer {
  render(html: string): Promise<Buffer>;
  close(): Promise<void>;
}

/** Errors meaning the browser process or its DevTools connection is gone. */
export const isBrowserGone = (e: unknown) =>
  (e as Error)?.name === "TargetCloseError" ||
  /Target closed|Session closed|Connection closed|Protocol error.*closed|Browser (has )?disconnected/i.test(String((e as Error)?.message ?? ""));

export class PdfRenderTimeoutError extends Error {
  constructor(ms: number) {
    super(`PDF render exceeded ${ms} ms`);
    this.name = "PdfRenderTimeoutError";
  }
}

/**
 * The renderer already has its maximum number of renders in flight and waiting. Transient: the
 * PDF job fails this attempt and BullMQ retries it with backoff; the document is never dropped.
 */
export class PdfRendererBusyError extends Error {
  constructor(inFlight: number, queued: number) {
    super(`PDF renderer is busy (${inFlight} rendering, ${queued} waiting)`);
    this.name = "PdfRendererBusyError";
  }
}

/**
 * Kills a browser process and every process it started, then waits (bounded) for it to exit.
 * Windows: `taskkill /T /F` on the browser pid (async, never blocks the event loop).
 * POSIX: Puppeteer launches Chrome detached as a process-group leader, so the whole group is
 * signalled (`kill(-pid)`), which also reaps renderer/GPU/zygote helpers.
 */
export async function killProcessTree(proc: ChildProcess | null | undefined, waitMs: number): Promise<void> {
  if (!proc || proc.pid === undefined) return;
  const pid = proc.pid;
  const exited = proc.exitCode !== null || proc.signalCode !== null ? Promise.resolve() : new Promise<void>((resolve) => proc.once("exit", () => resolve()));
  if (process.platform === "win32") {
    await new Promise<void>((resolve) => execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => resolve()));
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        proc.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }
  }
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([exited, new Promise<void>((resolve) => (timer = setTimeout(resolve, waitMs)))]);
  clearTimeout(timer);
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms)))]).finally(() =>
    clearTimeout(timer),
  );
}

interface BrowserSlot {
  id: number;
  browser: Promise<Browser>;
  renders: number;
  active: number;
  retiring: boolean;
  closing: boolean;
  crashed: boolean;
  /** Set once termination has started; resolves when the process tree is gone (bounded). */
  terminated?: Promise<void>;
}

export interface PuppeteerRendererOptions {
  /** Relaunch Chrome after this many renders (bounds slow memory growth in long-lived browsers). */
  maxRendersPerBrowser?: number;
  /**
   * Renders in flight at once in this process (each holds one isolated context + page in Chrome).
   * Defaults to 2, the WORKER_PDF_CONCURRENCY default; the worker passes WORKER_PDF_CONCURRENCY.
   */
  maxConcurrentRenders?: number;
  /** Renders allowed to wait for a slot before render() fails fast with PdfRendererBusyError. */
  maxQueuedRenders?: number;
  /** Upper bound for closing/killing a browser and waiting for its processes to exit. */
  terminateWaitMs?: number;
}

/**
 * One shared headless Chrome per worker process, used with explicit ownership:
 *
 *  - concurrency: at most `maxConcurrentRenders` renders in flight, `maxQueuedRenders` waiting;
 *    beyond that render() rejects with PdfRendererBusyError (retried by BullMQ, never dropped);
 *  - isolation: every render gets its own incognito BrowserContext (own cookies, storage and
 *    cache), closed in `finally`; nothing from one customer's document survives into the next;
 *  - deadline: 2 x PDF_RENDER_TIMEOUT_MS covering context, page, setContent and pdf. On expiry
 *    (or a browser crash) the whole browser process tree is killed and awaited (bounded) before
 *    the render fails, and a relaunch waits for any browser still being torn down, so a dying
 *    Chrome never competes with its replacement for CPU and memory;
 *  - recycling: after `maxRendersPerBrowser` renders the browser retires once its in-flight
 *    renders finish; every browser (current, retiring, terminating) is tracked so close() reaps all;
 *  - Chrome's own SIGINT/SIGTERM/SIGHUP handlers are disabled: on a worker SIGTERM the in-flight
 *    renders must finish (BullMQ drains them) before close() runs. Puppeteer still kills Chrome
 *    if the Node process exits.
 * JavaScript and all network requests are disabled in the page.
 */
export class PuppeteerPdfRenderer implements PdfRenderer {
  private slot: BrowserSlot | null = null;
  private readonly slots = new Set<BrowserSlot>();
  private readonly maxRenders: number;
  private readonly limiter: BoundedSemaphore;
  private readonly terminateWaitMs: number;
  private nextId = 0;
  private closed = false;

  constructor(
    private readonly timeoutMs: number,
    opts: PuppeteerRendererOptions = {},
  ) {
    this.maxRenders = opts.maxRendersPerBrowser ?? 500;
    const max = opts.maxConcurrentRenders ?? 2;
    this.limiter = new BoundedSemaphore(max, opts.maxQueuedRenders ?? max, () => new PdfRendererBusyError(this.limiter.inFlight, this.limiter.queued));
    this.terminateWaitMs = opts.terminateWaitMs ?? 5_000;
  }

  /** Live counts (for metrics and tests). */
  get stats() {
    return { browsers: this.slots.size, inFlight: this.limiter.inFlight, queued: this.limiter.queued };
  }

  private launch(): BrowserSlot {
    metrics.inc("pdf_browser_launches_total");
    const slot: BrowserSlot = {
      id: ++this.nextId,
      browser: Promise.resolve(null as unknown as Browser),
      renders: 0,
      active: 0,
      retiring: false,
      closing: false,
      crashed: false,
    };
    // Earlier browsers still being killed must be gone first (bounded by terminateWaitMs each).
    const dying = [...this.slots].map((s) => s.terminated).filter((p): p is Promise<void> => !!p);
    this.slots.add(slot);
    slot.browser = Promise.allSettled(dying).then(() =>
      puppeteer
        .launch({
          headless: true,
          timeout: Math.max(30_000, this.timeoutMs),
          protocolTimeout: this.timeoutMs * 2,
          handleSIGINT: false,
          handleSIGTERM: false,
          handleSIGHUP: false,
          args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--font-render-hinting=none"],
        })
        .then((b) => {
          b.on("disconnected", () => {
            // Graceful close also disconnects; only an unexpected disconnect is a crash.
            if (!slot.closing) {
              this.markCrashed(slot);
              void this.terminate(slot, "kill");
            }
          });
          return b;
        }),
    );
    slot.browser.catch(() => {
      this.slots.delete(slot);
      if (this.slot === slot) this.slot = null;
      this.gauge();
    });
    this.gauge();
    return slot;
  }

  private gauge() {
    metrics.gauge("pdf_browsers", this.slots.size);
  }

  private markCrashed(slot: BrowserSlot) {
    if (slot.closing || slot.crashed) return;
    slot.crashed = true;
    metrics.inc("pdf_browser_crashes_total");
  }

  /**
   * Ends a browser: "graceful" closes it (falling back to a tree kill), "kill" kills the process
   * tree at once. Idempotent; resolves once the processes have exited or terminateWaitMs passed.
   */
  private terminate(slot: BrowserSlot, mode: "graceful" | "kill"): Promise<void> {
    if (slot.terminated) return slot.terminated;
    slot.closing = true;
    if (this.slot === slot) this.slot = null;
    slot.terminated = (async () => {
      const b = await slot.browser.catch(() => null);
      if (b) {
        const proc = b.process();
        if (mode === "graceful") {
          const ok = await withTimeout(b.close(), this.terminateWaitMs).then(
            () => true,
            () => false,
          );
          if (!ok) await killProcessTree(proc, this.terminateWaitMs);
        } else {
          await killProcessTree(proc, this.terminateWaitMs);
          await b.disconnect().catch(() => undefined);
        }
      }
      this.slots.delete(slot);
      this.gauge();
    })();
    return slot.terminated;
  }

  /**
   * Drops the current browser if it has died. The "disconnected" event can arrive well after
   * the process is gone (observed on Windows), so liveness is checked before every reuse.
   */
  private async dropDeadBrowser() {
    const s = this.slot;
    if (!s) return;
    const b = await s.browser.catch(() => null);
    if (b && b.connected) return;
    if (b) this.markCrashed(s);
    await this.terminate(s, "kill");
  }

  private acquireSlot(): BrowserSlot {
    if (!this.slot || this.slot.retiring || this.slot.closing) this.slot = this.launch();
    const slot = this.slot;
    slot.renders++;
    slot.active++;
    if (slot.renders >= this.maxRenders) slot.retiring = true;
    return slot;
  }

  private releaseSlot(slot: BrowserSlot) {
    slot.active--;
    if (slot.retiring && slot.active === 0) void this.terminate(slot, "graceful");
  }

  async render(html: string): Promise<Buffer> {
    if (this.closed) throw new Error("PDF renderer is closed");
    const waitStarted = performance.now();
    let release: () => void;
    try {
      release = await this.limiter.acquire();
    } catch (e) {
      if (e instanceof PdfRendererBusyError) metrics.inc("pdf_renders_rejected_total", { reason: "busy" });
      throw e;
    }
    metrics.observe("pdf_render_wait_ms", performance.now() - waitStarted);
    metrics.gauge("pdf_renders_in_flight", this.limiter.inFlight);
    metrics.inc("pdf_renders_started_total");
    let outcome: "ok" | "error" = "error";
    try {
      const pdf = await this.renderInBrowser(html);
      outcome = "ok";
      return pdf;
    } finally {
      metrics.inc("pdf_renders_completed_total", { outcome });
      release();
      metrics.gauge("pdf_renders_in_flight", this.limiter.inFlight);
    }
  }

  private async renderInBrowser(html: string): Promise<Buffer> {
    await this.dropDeadBrowser();
    const slot = this.acquireSlot();
    let browser: Browser;
    try {
      // Launch has its own bound (puppeteer `timeout`); the render deadline starts once Chrome is up.
      browser = await slot.browser;
    } catch (e) {
      this.releaseSlot(slot);
      throw e;
    }
    const started = performance.now();
    const owned: { context?: BrowserContext; page?: Page } = {};
    let timer: NodeJS.Timeout | undefined;
    const deadlineMs = this.timeoutMs * 2;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new PdfRenderTimeoutError(deadlineMs)), deadlineMs);
    });
    const work = (async () => {
      // Isolated per render: cookies, storage and cache never cross documents/customers.
      owned.context = await browser.createBrowserContext();
      const page = (owned.page = await owned.context.newPage());
      await page.setJavaScriptEnabled(false);
      await page.setRequestInterception(true);
      page.on("request", (req) => {
        if (req.url().startsWith("data:") || req.url() === "about:blank") void req.continue();
        else void req.abort();
      });
      await page.setContent(html, { waitUntil: "load", timeout: this.timeoutMs });
      const pdf = await page.pdf({
        format: "A4",
        printBackground: true,
        margin: { top: "14mm", bottom: "14mm", left: "12mm", right: "12mm" },
        timeout: this.timeoutMs,
      });
      // Puppeteer returns a freshly allocated Uint8Array that nothing else references: wrap it
      // as a Buffer view instead of copying it (Buffer.from(uint8array) copies every byte).
      return Buffer.from(pdf.buffer, pdf.byteOffset, pdf.byteLength);
    })();
    try {
      const pdf = await Promise.race([work, deadline]);
      metrics.observe("pdf_render_ms", performance.now() - started, { outcome: "ok" });
      return pdf;
    } catch (e) {
      metrics.observe("pdf_render_ms", performance.now() - started, { outcome: "error" });
      if (e instanceof PdfRenderTimeoutError) {
        metrics.inc("pdf_render_timeouts_total");
        // A wedged browser would block every later render: kill its whole process tree and wait
        // for it, so the failure is fully cleaned up before this job slot is released.
        work.catch(() => undefined);
        await this.terminate(slot, "kill");
      } else if (isBrowserGone(e)) {
        // The browser died (crash, OOM kill). Puppeteer may still report it as connected for a
        // while, so discard it now; this render fails transiently and the next one relaunches.
        this.markCrashed(slot);
        await this.terminate(slot, "kill");
      }
      throw e;
    } finally {
      clearTimeout(timer);
      // Closing the context closes its page. Only needed while the browser is alive; if it
      // cannot be closed in time the browser is treated as broken and killed (no leaked contexts).
      if (owned.context && !slot.closing) {
        await withTimeout(owned.context.close(), this.terminateWaitMs).catch(() => this.terminate(slot, "kill"));
      }
      owned.context = undefined;
      owned.page = undefined;
      this.releaseSlot(slot);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.slot = null;
    await Promise.allSettled([...this.slots].map((s) => this.terminate(s, "graceful")));
  }
}

/**
 * Fixed, valid one-page PDF for local load tests (PDF_RENDERER=stub). Output depends only on the
 * HTML hash so the write-once/hash-verification path behaves exactly as with real renders.
 * Env validation refuses it in production and staging.
 */
export class StubPdfRenderer implements PdfRenderer {
  async render(html: string): Promise<Buffer> {
    const { createHash } = await import("node:crypto");
    const tag = createHash("sha256").update(html).digest("hex");
    return Buffer.from(`%PDF-1.4\n% stub ${tag}\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n`, "latin1");
  }
  async close(): Promise<void> {}
}
