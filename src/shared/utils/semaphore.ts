/**
 * Counting semaphore with a BOUNDED FIFO wait queue.
 *
 * `acquire()` resolves to a release function once one of `max` slots is free. When `max` slots are
 * busy and `maxQueued` callers are already waiting, it rejects at once with the error from
 * `onFull()` instead of queueing more work: no unbounded promise accumulation. The release
 * function is idempotent, so calling it from several cleanup paths is safe.
 */
export class BoundedSemaphore {
  private active = 0;
  private readonly waiters: (() => void)[] = [];

  constructor(
    readonly max: number,
    readonly maxQueued: number,
    private readonly onFull: () => Error,
  ) {
    if (!Number.isInteger(max) || max < 1) throw new Error("BoundedSemaphore: max must be a positive integer");
    if (!Number.isInteger(maxQueued) || maxQueued < 0) throw new Error("BoundedSemaphore: maxQueued must be a non-negative integer");
  }

  get inFlight(): number {
    return this.active;
  }

  get queued(): number {
    return this.waiters.length;
  }

  async acquire(): Promise<() => void> {
    if (this.active < this.max) {
      this.active++;
      return this.releaser();
    }
    if (this.waiters.length >= this.maxQueued) throw this.onFull();
    // The slot is handed over directly by the releasing caller (active stays constant).
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    return this.releaser();
  }

  /** Runs `fn` while holding a slot. */
  async run<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) next();
      else this.active--;
    };
  }
}
