/**
 * PDF pipeline memory/latency harness (real headless Chrome).
 *
 *   node --expose-gc --import tsx scripts/memory/pdf-harness.ts --label baseline [--soak-min 30] [--levels 1,2,3,4,6,8]
 *
 * Pipeline per render (same steps as pdf.service renderAndStore): template HTML -> renderer.render
 * -> timestamp pinning -> SHA-256 -> S3DocumentStorage.putPdfOnce against an in-process fake S3
 * client that consumes and discards the body (no network, no AWS credentials).
 *
 * Writes docs/memory-remediation/data/pdf-<label>.json. Memory is reported separately for the
 * Node process and for its child processes (Chrome tree), plus combined.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { S3Client } from "@aws-sdk/client-s3";
import { metrics } from "../../src/infrastructure/monitoring/metrics";
import * as pdfService from "../../src/modules/pdf/pdf.service";
import { pinPdfTimestamps } from "../../src/modules/pdf/pdf-normalize";
import { PuppeteerPdfRenderer } from "../../src/modules/pdf/pdf-renderer.service";
import { renderDocumentHtml, type DocumentView } from "../../src/modules/pdf/templates/document.template";
import { S3DocumentStorage } from "../../src/modules/storage/s3.service";
import { sha256Hex } from "../../src/shared/security/hmac";
import { maxSizeInvoiceView } from "./fixtures";
import { envInfo, nodeMem, percentiles, Recorder, settle, treeMem, withTreePeak } from "./probe";

const arg = (name: string, def?: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const label = arg("label", "run")!;
const soakMin = Number(arg("soak-min", "0"));
const levels = (arg("levels", "1,2,3,4,6,8") ?? "").split(",").map(Number).filter(Boolean);
const only = arg("only");

/** Typical invoice: 3 lines, as most app invoices are. */
function typicalView(): DocumentView {
  const v = maxSizeInvoiceView();
  return {
    ...v,
    supplier: { ...v.supplier, legalName: "EFIQ Solutions Private Limited", tradeName: "EFIQ", addressLine1: "1 Anna Salai", addressLine2: null, city: "Chennai" },
    customer: {
      ...v.customer,
      name: "Asha Kumar",
      externalCustomerId: "cust_1",
      billingAddress: { ...v.customer.billingAddress, addressLine1: "12 Main Road", addressLine2: null, city: "Chennai", state: "Tamil Nadu", country: "India" },
    },
    branding: { integrationName: "EFIQ ATS", accentColor: "#0e9f6e" },
    lines: v.lines.slice(0, 3).map((l) => ({ ...l, name: "ATS Pro subscription", description: "December 2026" })),
  } as DocumentView;
}

const fakeS3 = {
  async send(cmd: { input: { Body?: Buffer } }) {
    // Consume the body like an HTTP client would, then drop it.
    void cmd.input.Body?.length;
    return {};
  },
} as unknown as S3Client;
const storage = new S3DocumentStorage(fakeS3, { bucket: "harness", sse: "AES256" });

let seq = 0;
type RenderAndStore = (deps: unknown, key: string, view: DocumentView, issuedAt: Date) => Promise<unknown>;
const exported = (pdfService as unknown as { renderAndStore?: RenderAndStore }).renderAndStore;

/** One document through the pipeline. Uses pdf.service's own function when it is exported. */
async function pipeline(renderer: PuppeteerPdfRenderer, view: DocumentView) {
  const key = `harness/${label}/${++seq}.pdf`;
  const issuedAt = new Date("2026-12-01T10:00:00Z");
  if (exported) return exported({ db: undefined, renderer, storage, appEnv: "harness" }, key, view, issuedAt);
  const html = renderDocumentHtml(view);
  const pdf = await renderer.render(html);
  const pinned = pinPdfTimestamps(pdf, issuedAt);
  return storage.putPdfOnce(key, pinned.pdf, sha256Hex(pinned.pdf), { sourceSha256: sha256Hex(html) });
}

async function snapshot(tag: string) {
  await settle();
  const t = await treeMem();
  return { tag, node: nodeMem(), chrome: { processes: t.childCount, rssMb: t.childRssMb, privateMb: t.childPrivateMb }, combined: { rssMb: t.totalRssMb, privateMb: t.totalPrivateMb } };
}

async function timed<T>(fn: () => Promise<T>) {
  const t = performance.now();
  try {
    await fn();
    return { ms: performance.now() - t, ok: true };
  } catch (e) {
    return { ms: performance.now() - t, ok: false, err: (e as Error).name };
  }
}

async function pool(n: number, concurrency: number, job: (i: number) => Promise<unknown>) {
  let next = 0;
  const lat: number[] = [];
  let errors = 0;
  const workers = Array.from({ length: concurrency }, async () => {
    while (next < n) {
      const i = next++;
      const r = await timed(() => job(i));
      lat.push(r.ms);
      if (!r.ok) errors++;
    }
  });
  const t = performance.now();
  await Promise.all(workers);
  const wall = performance.now() - t;
  return { latencyMs: percentiles(lat), errors, wallMs: Math.round(wall), throughputPerSec: Math.round((n / wall) * 1000 * 100) / 100 };
}

/** Simulated crash: SIGKILL the renderer's CURRENT browser process (only that pid, like an OOM kill). */
async function killBrowser(renderer: PuppeteerPdfRenderer): Promise<number | undefined> {
  const slot = (renderer as unknown as { slot: { browser: Promise<import("puppeteer").Browser> } | null }).slot;
  const browser = slot ? await slot.browser.catch(() => undefined) : undefined;
  const pid = browser?.process()?.pid;
  if (pid === undefined) return undefined;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    return undefined; // already gone
  }
  return pid;
}

const out: Record<string, unknown> = { label, startedAt: new Date().toISOString(), env: envInfo(), exportedPipeline: !!exported };
function save() {
  const dir = join(__dirname, "..", "..", "docs", "memory-remediation", "data");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `pdf-${label}.json`);
  writeFileSync(file, JSON.stringify(out, null, 2));
  process.stdout.write(`wrote ${file}
`);
}

async function main() {
  const phases: unknown[] = [];
  out["phases"] = phases;
  const run = (name: string) => !only || only.split(",").includes(name);
  const typical = typicalView();
  const large = maxSizeInvoiceView();

  phases.push(await snapshot("idle-before-chrome"));
  const renderer = new PuppeteerPdfRenderer(30_000, { maxRendersPerBrowser: 500 });

  // Cold start: first render launches Chrome.
  const cold = await timed(() => pipeline(renderer, typical));
  phases.push({ ...(await snapshot("after-cold-render")), coldMs: Math.round(cold.ms) });

  if (run("sequential")) {
    const rec = new Recorder().start();
    const warm: number[] = [];
    const samples: unknown[] = [];
    for (let i = 0; i < 60; i++) {
      const r = await timed(() => pipeline(renderer, i % 10 === 9 ? large : typical));
      if (i % 10 !== 9) warm.push(r.ms);
      if (i % 20 === 19) samples.push(await snapshot(`sequential-${i + 1}`));
    }
    phases.push({ tag: "sequential-60", warmTypicalMs: percentiles(warm), samples, ...rec.stop() });
  }

  if (run("concurrent")) {
    const base = await snapshot("concurrent-baseline");
    const results: unknown[] = [];
    for (const c of levels) {
      const rec = new Recorder().start();
      const { result, peak } = await withTreePeak(() => pool(Math.max(6, c * 4), c, (i) => pipeline(renderer, i % 4 === 3 ? large : typical)), 400);
      const stats = rec.stop();
      results.push({
        concurrency: c,
        ...result,
        chromePeak: peak,
        nodePeak: stats.nodePeak,
        gcTotal: stats.gcTotal,
        eventLoop: stats.eventLoop,
        cpuPercent: stats.cpuPercent,
        chromePeakAboveIdlePrivateMb: peak.childPrivateMb !== undefined && (base.chrome.privateMb ?? 0) ? Math.round((peak.childPrivateMb - (base.chrome.privateMb ?? 0)) * 10) / 10 : undefined,
      });
      results.push(await snapshot(`after-concurrency-${c}`));
    }
    phases.push({ tag: "concurrent", base, results });
  }

  if (run("failures")) {
    // Deadline failures: a dedicated renderer with a 1 s timeout and an HTML document that cannot
    // render in time. Each failure is followed by a normal render that must succeed.
    metrics.reset();
    const fr = new PuppeteerPdfRenderer(1_000, { maxRendersPerBrowser: 500 });
    const huge = `<html><body><table>${"<tr><td>row</td><td>value</td><td>more</td></tr>".repeat(300_000)}</table></body></html>`;
    const cycles: unknown[] = [];
    const rec = new Recorder().start();
    for (let i = 0; i < 8; i++) {
      const fail = await timed(() => fr.render(huge));
      let recover = await timed(() => fr.render("<html><body>after timeout</body></html>"));
      let attempts = 1;
      while (!recover.ok && attempts < 3) {
        recover = await timed(() => fr.render("<html><body>after timeout</body></html>"));
        attempts++;
      }
      cycles.push({ failMs: Math.round(fail.ms), failErr: fail.err, recoverMs: Math.round(recover.ms), recovered: recover.ok, recoverAttempts: attempts });
    }
    const stats = rec.stop();
    await fr.close();
    await new Promise((r) => setTimeout(r, 2000));
    phases.push({ tag: "timeout-cycles", cycles, launches: metrics.counter("pdf_browser_launches_total"), timeouts: metrics.counter("pdf_render_timeouts_total"), ...stats, after: await snapshot("after-timeout-cycles-closed") });
  }

  if (run("crash")) {
    metrics.reset();
    const cycles: unknown[] = [];
    for (let i = 0; i < 5; i++) {
      await pipeline(renderer, typical);
      const killed = await killBrowser(renderer);
      const t = performance.now();
      let failed = 0;
      for (;;) {
        const r = await timed(() => pipeline(renderer, typical));
        if (r.ok) break;
        failed++;
        if (failed > 5) break;
      }
      cycles.push({ killedPid: killed, recoveryMs: Math.round(performance.now() - t), failedRendersBeforeRecovery: failed });
    }
    phases.push({ tag: "crash-cycles", cycles, crashes: metrics.counter("pdf_browser_crashes_total"), launches: metrics.counter("pdf_browser_launches_total"), after: await snapshot("after-crash-cycles") });
  }

  if (soakMin > 0 && run("soak")) {
    const until = Date.now() + soakMin * 60_000;
    const samples: unknown[] = [];
    let renders = 0;
    let errors = 0;
    const rec = new Recorder().start();
    let nextSample = Date.now();
    while (Date.now() < until) {
      const r = await pool(8, 2, (i) => pipeline(renderer, i % 8 === 7 ? large : typical));
      renders += 8;
      errors += r.errors;
      if (Date.now() >= nextSample) {
        const t = await treeMem();
        samples.push({ atS: Math.round((Date.now() - (until - soakMin * 60_000)) / 1000), renders, node: nodeMem(), chromeRssMb: t.childRssMb, chromePrivateMb: t.childPrivateMb, chromeProcesses: t.childCount });
        nextSample = Date.now() + 30_000;
      }
    }
    const stats = rec.stop();
    phases.push({ tag: "soak", minutes: soakMin, renders, errors, samples, ...stats, after: await snapshot("after-soak") });
  }

  await renderer.close();
  await new Promise((r) => setTimeout(r, 3000));
  const final = await snapshot("after-close");
  phases.push(final);
  out["leftoverChromeProcessesAfterClose"] = final.chrome.processes;
  out["finishedAt"] = new Date().toISOString();

  const dir = join(__dirname, "..", "..", "docs", "memory-remediation", "data");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `pdf-${label}.json`);
  writeFileSync(file, JSON.stringify(out, null, 2));
  process.stdout.write(`wrote ${file}\n`);
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
