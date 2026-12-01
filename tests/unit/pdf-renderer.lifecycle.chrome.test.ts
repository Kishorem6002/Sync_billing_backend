import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import puppeteer, { type Browser } from "puppeteer";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { metrics } from "../../src/infrastructure/monitoring/metrics";
import { PdfRendererBusyError, PdfRenderTimeoutError, PuppeteerPdfRenderer } from "../../src/modules/pdf/pdf-renderer.service";

/**
 * Lifecycle guarantees of the renderer against REAL headless Chrome (skips when not installed):
 * context isolation, bounded concurrency, process-tree termination, and no leftover processes.
 */
let chrome = false;

/** All descendant pids of `root` (Windows: CIM; POSIX: ps). */
function descendants(root: number): number[] {
  let rows: { pid: number; ppid: number }[];
  if (process.platform === "win32") {
    const out = execFileSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId)\" }"], {
      encoding: "utf8",
      windowsHide: true,
    });
    rows = out
      .trim()
      .split(/\r?\n/)
      .map((l) => l.trim().split(/\s+/).map(Number))
      .map(([pid, ppid]) => ({ pid: pid!, ppid: ppid! }));
  } else {
    rows = execFileSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8" })
      .trim()
      .split("\n")
      .map((l) => l.trim().split(/\s+/).map(Number))
      .map(([pid, ppid]) => ({ pid: pid!, ppid: ppid! }));
  }
  const out: number[] = [];
  const walk = (p: number) => {
    for (const r of rows) if (r.ppid === p && !out.includes(r.pid)) (out.push(r.pid), walk(r.pid));
  };
  walk(root);
  return out;
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const browserOf = (r: PuppeteerPdfRenderer) => (r as unknown as { slot: { browser: Promise<Browser> } | null }).slot!.browser;

describe("PDF renderer lifecycle with real Chrome", () => {
  beforeAll(async () => {
    chrome = await Promise.resolve(puppeteer.executablePath())
      .then((p) => existsSync(p))
      .catch(() => false);
  });
  beforeEach((ctx) => {
    if (!chrome) ctx.skip();
  });
  const renderers: PuppeteerPdfRenderer[] = [];
  const make = (timeoutMs = 30_000, opts: ConstructorParameters<typeof PuppeteerPdfRenderer>[1] = {}) => {
    const r = new PuppeteerPdfRenderer(timeoutMs, opts);
    renderers.push(r);
    return r;
  };
  afterAll(async () => {
    await Promise.all(renderers.map((r) => r.close()));
  });

  it("every render uses its own BrowserContext, closed afterwards (no state survives between documents)", async () => {
    const r = make(30_000, { maxConcurrentRenders: 3 });
    await r.render("<p>warm</p>");
    const browser = await browserOf(r);
    const seen = new Set<unknown>();
    const onTarget = (t: { browserContext(): unknown }) => seen.add(t.browserContext());
    browser.on("targetcreated", onTarget);
    await Promise.all([r.render("<p>a</p>"), r.render("<p>b</p>"), r.render("<p>c</p>")]);
    browser.off("targetcreated", onTarget);
    expect(seen.size).toBe(3); // three distinct contexts
    expect(seen.has(browser.defaultBrowserContext())).toBe(false);
    expect(browser.browserContexts()).toHaveLength(1); // only the default context remains
    expect((await browser.pages()).filter((p) => p.url() !== "about:blank")).toHaveLength(0);
  }, 60_000);

  it("bounds renders in flight and waiting; excess fails fast with PdfRendererBusyError", async () => {
    const r = make(30_000, { maxConcurrentRenders: 1, maxQueuedRenders: 1 });
    const results = await Promise.allSettled([r.render("<p>1</p>"), r.render("<p>2</p>"), r.render("<p>3</p>"), r.render("<p>4</p>")]);
    expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(2);
    const rejected = results.filter((x): x is PromiseRejectedResult => x.status === "rejected");
    expect(rejected).toHaveLength(2);
    for (const x of rejected) expect(x.reason).toBeInstanceOf(PdfRendererBusyError);
    expect(r.stats).toMatchObject({ inFlight: 0, queued: 0 });
  }, 60_000);

  it("a timed-out render kills the whole Chrome process tree before failing, then recovers", async () => {
    metrics.reset();
    const r = make(1_000);
    await r.render("<p>warm</p>");
    const pid = (await browserOf(r)).process()!.pid!;
    const tree = [pid, ...descendants(pid)];
    expect(tree.length).toBeGreaterThan(1); // Chrome runs helper processes (renderer, GPU, utility…)
    const huge = `<html><body><table>${"<tr><td>row</td><td>value</td><td>more</td></tr>".repeat(300_000)}</table></body></html>`;
    await expect(r.render(huge)).rejects.toSatisfy((e: unknown) => e instanceof PdfRenderTimeoutError || /timed? ?out/i.test(String((e as Error).message)));
    // Termination is awaited inside render(): by now every process of that browser is gone.
    await new Promise((res) => setTimeout(res, 250));
    expect(tree.filter(alive)).toEqual([]);
    expect(r.stats.browsers).toBe(0);
    const ok = await r.render("<p>after</p>");
    expect(ok.subarray(0, 5).toString()).toBe("%PDF-");
    expect(r.stats.browsers).toBe(1);
  }, 60_000);

  it("a crashed browser's helpers are reaped and exactly one browser remains after recovery", async () => {
    metrics.reset();
    const r = make();
    await r.render("<p>one</p>");
    const b = await browserOf(r);
    const pid = b.process()!.pid!;
    const helpers = descendants(pid);
    process.kill(pid, "SIGKILL"); // main browser process only, like an OOM kill
    const first = await r.render("<p>two</p>").then(
      (x) => x,
      (e: Error) => e,
    );
    const pdf = first instanceof Buffer ? first : await r.render("<p>three</p>");
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    await new Promise((res) => setTimeout(res, 1_000));
    expect(helpers.filter(alive)).toEqual([]);
    expect(r.stats.browsers).toBe(1);
    expect(metrics.counter("pdf_browser_crashes_total")).toBe(1);
  }, 60_000);

  it("close() also reaps retiring browsers and leaves no Chrome process behind", async () => {
    const r = make(30_000, { maxRendersPerBrowser: 1, maxConcurrentRenders: 2 });
    // Each render retires its browser; several browsers exist briefly (current + retiring).
    const pids: number[] = [];
    const watch = (async () => {
      for (let i = 0; i < 40; i++) {
        const s = (r as unknown as { slots: Set<{ browser: Promise<Browser> }> }).slots;
        for (const slot of s) {
          const b = await slot.browser.catch(() => undefined);
          const pid = b?.process()?.pid;
          if (pid && !pids.includes(pid)) pids.push(pid, ...descendants(pid));
        }
        await new Promise((res) => setTimeout(res, 50));
      }
    })();
    await Promise.all([r.render("<p>1</p>"), r.render("<p>2</p>"), r.render("<p>3</p>"), r.render("<p>4</p>")].map((p) => p.catch(() => undefined)));
    await r.close();
    await watch;
    expect(pids.length).toBeGreaterThan(0);
    await new Promise((res) => setTimeout(res, 500));
    expect(pids.filter(alive)).toEqual([]);
    expect(r.stats.browsers).toBe(0);
    await expect(r.render("<p>x</p>")).rejects.toThrow(/closed/);
  }, 90_000);
});
