import { checkAbort } from "./store";
export class Lane {
  private queue = new Set<() => void>();
  constructor(private available: number) {}
  async run<T>(task: () => Promise<T>, signal?: AbortSignal) {
    checkAbort(signal);
    if (this.available > 0) this.available--;
    else
      await new Promise<void>((resolve, reject) => {
        const abort = () => {
          this.queue.delete(start);
          reject(new DOMException("Aborted", "AbortError"));
        };
        const start = () => {
          this.queue.delete(start);
          signal?.removeEventListener("abort", abort);
          resolve();
        };
        this.queue.add(start);
        signal?.addEventListener("abort", abort, { once: true });
      });
    try {
      checkAbort(signal);
      return await task();
    } finally {
      const next = this.queue.values().next().value;
      if (next) next();
      else this.available++;
    }
  }
}
