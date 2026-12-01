/**
 * Memory measurement probe shared by the memory harnesses (scripts/memory/*).
 *
 * Reports, separately:
 *  - Node: rss, heapUsed, heapTotal, external, arrayBuffers (process.memoryUsage), GC count and
 *    total pause per kind (PerformanceObserver "gc"), event-loop delay (1 ms resolution);
 *  - child processes of this Node process (headless Chrome and its helpers), per process and summed:
 *    working set and private bytes on Windows, RSS on Linux/macOS.
 *
 * Measurement only. Nothing here runs in the API or the worker.
 */
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { constants as perfConstants, monitorEventLoopDelay, PerformanceObserver } from "node:perf_hooks";

export const MB = 1024 * 1024;
const r1 = (n: number) => Math.round(n * 10) / 10;

export interface NodeMem {
  rssMb: number;
  heapUsedMb: number;
  heapTotalMb: number;
  externalMb: number;
  arrayBuffersMb: number;
}

export function nodeMem(): NodeMem {
  const m = process.memoryUsage();
  return { rssMb: r1(m.rss / MB), heapUsedMb: r1(m.heapUsed / MB), heapTotalMb: r1(m.heapTotal / MB), externalMb: r1(m.external / MB), arrayBuffersMb: r1(m.arrayBuffers / MB) };
}

export interface ProcInfo {
  pid: number;
  ppid: number;
  name: string;
  /** Resident / working set (shared pages counted in every process). */
  rssMb: number;
  /** Private committed bytes (Windows) — memory the process alone owns. Undefined elsewhere. */
  privateMb?: number;
}

function execText(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(cmd, args, { maxBuffer: 64 * MB, windowsHide: true }, (err, out) => (err ? reject(err) : resolve(out))),
  );
}

async function allProcesses(): Promise<ProcInfo[]> {
  if (process.platform === "win32") {
    const ps =
      "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize,PrivatePageCount | ConvertTo-Json -Compress";
    const out = await execText("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps]);
    const rows = JSON.parse(out) as { ProcessId: number; ParentProcessId: number; Name: string; WorkingSetSize: number; PrivatePageCount: number }[];
    return rows.map((p) => ({ pid: p.ProcessId, ppid: p.ParentProcessId, name: p.Name, rssMb: r1(Number(p.WorkingSetSize) / MB), privateMb: r1(Number(p.PrivatePageCount) / MB) }));
  }
  const out = await execText("ps", ["-eo", "pid=,ppid=,rss=,comm="]);
  return out
    .trim()
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .map(([pid, ppid, rss, ...name]) => ({ pid: Number(pid), ppid: Number(ppid), name: name.join(" "), rssMb: r1(Number(rss) / 1024) }));
}

export interface TreeMem {
  root: ProcInfo | undefined;
  children: ProcInfo[];
  childCount: number;
  childRssMb: number;
  childPrivateMb?: number;
  /** root + children */
  totalRssMb: number;
  totalPrivateMb?: number;
}

/** Memory of `rootPid` and every descendant process (e.g. Node + headless Chrome tree). */
export async function treeMem(rootPid = process.pid): Promise<TreeMem> {
  const procs = await allProcesses();
  const byParent = new Map<number, ProcInfo[]>();
  for (const p of procs) byParent.set(p.ppid, [...(byParent.get(p.ppid) ?? []), p]);
  const children: ProcInfo[] = [];
  const stack = [...(byParent.get(rootPid) ?? [])];
  while (stack.length) {
    const p = stack.pop()!;
    // The sampler's own powershell/ps child is not part of the workload.
    if (/^(powershell|ps|conhost)(\.exe)?$/i.test(p.name)) continue;
    children.push(p);
    stack.push(...(byParent.get(p.pid) ?? []));
  }
  const root = procs.find((p) => p.pid === rootPid);
  const sum = (xs: ProcInfo[], f: (p: ProcInfo) => number | undefined) => r1(xs.reduce((a, p) => a + (f(p) ?? 0), 0));
  const hasPrivate = process.platform === "win32";
  return {
    root,
    children,
    childCount: children.length,
    childRssMb: sum(children, (p) => p.rssMb),
    ...(hasPrivate && { childPrivateMb: sum(children, (p) => p.privateMb) }),
    totalRssMb: r1((root?.rssMb ?? 0) + sum(children, (p) => p.rssMb)),
    ...(hasPrivate && { totalPrivateMb: r1((root?.privateMb ?? 0) + sum(children, (p) => p.privateMb)) }),
  };
}

/** cgroup v2/v1 memory of the current container, when there is one (Linux only). */
export function cgroupMem(): { currentMb?: number; peakMb?: number; limitMb?: number; available: boolean } {
  if (process.platform !== "linux") return { available: false };
  const read = (p: string) => {
    try {
      return readFileSync(p, "utf8").trim();
    } catch {
      return undefined;
    }
  };
  const num = (v?: string) => (v && /^\d+$/.test(v) ? r1(Number(v) / MB) : undefined);
  const cur = read("/sys/fs/cgroup/memory.current") ?? read("/sys/fs/cgroup/memory/memory.usage_in_bytes");
  const peak = read("/sys/fs/cgroup/memory.peak") ?? read("/sys/fs/cgroup/memory/memory.max_usage_in_bytes");
  const lim = read("/sys/fs/cgroup/memory.max") ?? read("/sys/fs/cgroup/memory/memory.limit_in_bytes");
  return { available: cur !== undefined, currentMb: num(cur), peakMb: num(peak), limitMb: num(lim) };
}

const GC_KIND: Record<number, string> = {
  [perfConstants.NODE_PERFORMANCE_GC_MAJOR]: "major",
  [perfConstants.NODE_PERFORMANCE_GC_MINOR]: "minor",
  [perfConstants.NODE_PERFORMANCE_GC_INCREMENTAL]: "incremental",
  [perfConstants.NODE_PERFORMANCE_GC_WEAKCB]: "weakcb",
};

/** Counts GC events and pause time per kind, and event-loop delay, between start() and stop(). */
export class Recorder {
  private gc: Record<string, { count: number; ms: number }> = {};
  private obs = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
      const kind = GC_KIND[(e as unknown as { detail?: { kind?: number } }).detail?.kind ?? -1] ?? "other";
      const g = (this.gc[kind] ??= { count: 0, ms: 0 });
      g.count++;
      g.ms += e.duration;
    }
  });
  private loop = monitorEventLoopDelay({ resolution: 1 });
  private peak: NodeMem = nodeMem();
  private timer: NodeJS.Timeout | undefined;
  private startedAt = 0;
  private cpu0 = process.cpuUsage();

  start() {
    this.gc = {};
    this.obs.observe({ entryTypes: ["gc"] });
    this.loop.reset();
    this.loop.enable();
    this.peak = nodeMem();
    this.startedAt = performance.now();
    this.cpu0 = process.cpuUsage();
    this.timer = setInterval(() => {
      const m = nodeMem();
      for (const k of Object.keys(m) as (keyof NodeMem)[]) if (m[k] > this.peak[k]) this.peak[k] = m[k];
    }, 50);
    this.timer.unref();
    return this;
  }

  stop() {
    clearInterval(this.timer);
    this.obs.disconnect();
    this.loop.disable();
    const elapsedMs = performance.now() - this.startedAt;
    const cpu = process.cpuUsage(this.cpu0);
    const ms = (ns: number) => Math.round((ns / 1e6) * 100) / 100;
    const gc = Object.fromEntries(Object.entries(this.gc).map(([k, v]) => [k, { count: v.count, ms: Math.round(v.ms * 10) / 10 }]));
    return {
      elapsedMs: Math.round(elapsedMs),
      nodePeak: { ...this.peak },
      gc,
      gcTotal: { count: Object.values(this.gc).reduce((a, g) => a + g.count, 0), ms: Math.round(Object.values(this.gc).reduce((a, g) => a + g.ms, 0) * 10) / 10 },
      eventLoop: { p50Ms: ms(this.loop.percentile(50)), p95Ms: ms(this.loop.percentile(95)), p99Ms: ms(this.loop.percentile(99)), maxMs: ms(this.loop.max) },
      cpuPercent: Math.round(((cpu.user + cpu.system) / 1000 / elapsedMs) * 1000) / 10,
    };
  }
}

/** Polls the process tree while `fn` runs and keeps the peak child/total memory. */
export async function withTreePeak<T>(fn: () => Promise<T>, intervalMs = 750): Promise<{ result: T; peak: { childRssMb: number; childPrivateMb?: number; totalRssMb: number; totalPrivateMb?: number; maxChildren: number } }> {
  const peak = { childRssMb: 0, childPrivateMb: undefined as number | undefined, totalRssMb: 0, totalPrivateMb: undefined as number | undefined, maxChildren: 0 };
  let stop = false;
  const sampler = (async () => {
    while (!stop) {
      try {
        const t = await treeMem();
        peak.childRssMb = Math.max(peak.childRssMb, t.childRssMb);
        peak.totalRssMb = Math.max(peak.totalRssMb, t.totalRssMb);
        peak.maxChildren = Math.max(peak.maxChildren, t.childCount);
        if (t.childPrivateMb !== undefined) peak.childPrivateMb = Math.max(peak.childPrivateMb ?? 0, t.childPrivateMb);
        if (t.totalPrivateMb !== undefined) peak.totalPrivateMb = Math.max(peak.totalPrivateMb ?? 0, t.totalPrivateMb);
      } catch {
        /* sampling is best effort */
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  })();
  try {
    const result = await fn();
    return { result, peak };
  } finally {
    stop = true;
    await sampler;
  }
}

/** Forces full GCs (harness only; requires --expose-gc) so retained memory, not garbage, is measured. */
export async function settle(ms = 1500) {
  const gc = (globalThis as { gc?: () => void }).gc;
  for (let i = 0; i < 3; i++) {
    gc?.();
    await new Promise((r) => setTimeout(r, ms / 3));
  }
}

export function percentiles(xs: number[]) {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => (s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))]! : 0);
  const r = (n: number) => Math.round(n * 10) / 10;
  return { n: s.length, p50: r(q(0.5)), p95: r(q(0.95)), p99: r(q(0.99)), max: r(s.at(-1) ?? 0), mean: r(s.reduce((a, b) => a + b, 0) / (s.length || 1)) };
}

export function envInfo() {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const os = require("node:os") as typeof import("node:os");
  return {
    platform: `${process.platform} ${os.release()}`,
    cpu: os.cpus()[0]?.model,
    logicalCpus: os.cpus().length,
    totalRamMb: Math.round(os.totalmem() / MB),
    freeRamMbAtStart: Math.round(os.freemem() / MB),
    node: process.version,
    cgroup: cgroupMem(),
  };
}
