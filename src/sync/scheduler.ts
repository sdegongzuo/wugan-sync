import { randomUUID } from "../crypto/bytes";
import type { StateStore } from "../local/state-store";
import { checkAbort } from "../remote/store";
import type { SyncProgress } from "./cycle";

export interface RunHooks {
  manual?: boolean;
  onProgress?: (progress: SyncProgress) => void;
  onSuccess?: (result: unknown) => void;
  onFailure?: (error: unknown) => void;
}
type Run = (
  signal: AbortSignal,
  onProgress: (progress: SyncProgress) => void
) => Promise<unknown>;
type LockRun = (signal: AbortSignal) => Promise<unknown>;
export async function withLock(
  appId: string,
  state: StateStore,
  controller: AbortController,
  run: LockRun
) {
  const { signal } = controller;
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (locks?.request) {
    return locks.request(
      `wugan-sync:${appId}`,
      { ifAvailable: true },
      async (lock) => {
        if (!lock) throw new Error("Vault busy");
        checkAbort(signal);
        await run(signal);
      }
    );
  }
  const owner = randomUUID();
  if (!(await state.lease(owner, 30000))) throw new Error("Vault busy");
  const timer = window.setInterval(() => {
    state.lease(owner, 30000, true).then(
      (ok) => {
        if (!ok) controller.abort();
      },
      () => controller.abort()
    );
  }, 10000);
  try {
    checkAbort(signal);
    await run(signal);
  } finally {
    window.clearInterval(timer);
    await state.lease(owner, 0).catch(() => undefined);
  }
}
const FOCUS_IDLE_COOLDOWN_MS = 10_000;

export class Scheduler {
  private controller?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private due = Infinity;
  private first?: number;
  private structural = false;
  private pending = false;
  private stopped = false;
  private hidden = false;
  private focused = true;
  private blurredSinceFocus = false;
  private last = -Infinity;
  private backoff = 0;
  private retryDelay = 0;
  private retryAttempt = 0;
  private retryTimer?: ReturnType<typeof setInterval>;
  private pausedByUser = false;
  private cleanup: (() => void)[] = [];
  private running?: Promise<void>;
  private taskQueue: Promise<void> = Promise.resolve();
  private replay = false;
  private sweepPending = false;
  private replayHooks?: RunHooks;
  private replayWaiters: Array<() => void> = [];
  onRetryState?: (
    info: { retryInSeconds: number; retryAttempt: number } | undefined
  ) => void;
  constructor(
    private appId: string,
    private state: StateStore,
    private run: Run,
    private failure: (e: unknown, hooks?: RunHooks) => boolean | undefined,
    private background = true,
    private mobile = false
  ) {}
  setBackground(enabled: boolean) {
    if (this.background === enabled) return;
    this.background = enabled;
    if (!this.pending && !this.running) {
      this.clear();
      this.idle();
    }
  }
  start() {
    const listen = (target: EventTarget, event: string, fn: () => void) => {
      target.addEventListener(event, fn);
      this.cleanup.push(() => target.removeEventListener(event, fn));
    };
    listen(document, "visibilitychange", () => this.visible(!document.hidden));
    listen(window, "pagehide", () => this.visible(false));
    listen(window, "pageshow", () => this.visible(true));
    listen(window, "blur", () => this.blur());
    listen(window, "focus", () => {
      if (!document.hidden) this.focus();
    });
    listen(window, "online", () => this.schedule(1000));
    this.focused =
      typeof document.hasFocus === "function" ? document.hasFocus() : true;
    this.visible(!document.hidden);
  }
  blur() {
    this.focused = false;
    this.blurredSinceFocus = true;
    if (this.stopped) return;
    if (this.pending && (!this.hidden || !this.mobile)) {
      this.flush();
      return;
    }
    this.clear();
    this.idle();
  }
  focus() {
    this.focused = true;
    this.backoff = 0;
    if (this.hidden) {
      this.visible(true);
      return;
    }
    const elapsed = Date.now() - this.last;
    // 1. Desktop focus without pending local edits respects a 10s idle cooldown to avoid Alt+Tab polling.
    if (this.pending) {
      this.blurredSinceFocus = false;
      this.schedule(0);
      return;
    }
    if (this.mobile) {
      if (this.blurredSinceFocus || elapsed >= 500) {
        this.blurredSinceFocus = false;
        this.schedule(0);
      } else this.idle();
      return;
    }
    if (elapsed >= FOCUS_IDLE_COOLDOWN_MS) {
      this.blurredSinceFocus = false;
      this.schedule(0);
    } else this.idle();
  }
  visible(show: boolean) {
    const wasHidden = this.hidden;
    this.hidden = !show;
    if (!show) {
      this.focused = false;
      this.blurredSinceFocus = true;
      if (this.mobile) {
        this.controller?.abort();
        this.clear();
      } else if (wasHidden) {
        return;
      } else if (this.pending) {
        this.flush();
      } else {
        this.clear();
      }
      return;
    }
    this.focused = true;
    this.backoff = 0;
    if (
      this.pending ||
      this.sweepPending ||
      this.blurredSinceFocus ||
      Date.now() - this.last >= 500
    ) {
      this.blurredSinceFocus = false;
      this.schedule(0);
    } else this.idle();
  }
  probe() {
    if (this.hidden || this.stopped || this.running) return;
    if (this.pending || Date.now() - this.last >= 2000) this.schedule(0);
  }
  private flush() {
    if (this.stopped) return;
    this.clear();
    void this.now();
  }
  private clear() {
    window.clearTimeout(this.timer);
    if (this.retryTimer !== undefined) {
      window.clearInterval(this.retryTimer);
      this.retryTimer = undefined;
    }
    this.due = Infinity;
  }
  private startRetryCountdown(delayMs: number) {
    if (this.retryTimer !== undefined) {
      window.clearInterval(this.retryTimer);
      this.retryTimer = undefined;
    }
    const deadline = Date.now() + delayMs;
    const emit = () => {
      const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      this.onRetryState?.(
        remaining > 0
          ? { retryInSeconds: remaining, retryAttempt: this.retryAttempt }
          : undefined
      );
      if (remaining <= 0 && this.retryTimer !== undefined) {
        window.clearInterval(this.retryTimer);
        this.retryTimer = undefined;
      }
    };
    emit();
    this.retryTimer = window.setInterval(emit, 1000);
  }
  pauseByUser() {
    this.pausedByUser = true;
    this.clear();
    this.onRetryState?.(undefined);
    this.controller?.abort();
  }
  resumeByUser(hooks?: RunHooks) {
    this.pausedByUser = false;
    this.retryAttempt = 0;
    this.retryDelay = 0;
    this.onRetryState?.(undefined);
    return this.now(hooks);
  }
  get isPausedByUser() {
    return this.pausedByUser;
  }
  edit(structural: boolean) {
    if (this.stopped) return;
    this.pending = true;
    this.backoff = 0;
    this.first ??= Date.now();
    if (this.hidden && !this.mobile) {
      if (this.retryDelay) return;
      this.clear();
      this.schedule(
        Math.max(0, Math.min(3000, this.first + 15000 - Date.now()))
      );
      return;
    }
    this.structural ||= structural;
    if (!this.structural) this.clear();
    this.schedule(
      structural
        ? 400
        : Math.max(0, Math.min(600, this.first + 10000 - Date.now()))
    );
  }
  private schedule(ms: number) {
    if (
      this.stopped ||
      this.pausedByUser ||
      (this.hidden && (this.mobile || (!this.pending && !this.sweepPending)))
    )
      return;
    const deadline = Date.now() + ms;
    if (this.due <= deadline) return;
    this.clear();
    this.due = deadline;
    this.timer = window.setTimeout(() => {
      this.clear();
      void this.now();
    }, ms);
  }
  private idle() {
    if (!this.background || this.hidden || this.stopped) return;
    this.schedule(this.focused ? 10000 : [60000, 180000, 600000][this.backoff]);
  }
  task<T>(
    fn: (signal: AbortSignal) => Promise<T>,
    externalSignal?: AbortSignal
  ): Promise<T> {
    if (this.stopped) return Promise.reject(new Error("同步已停止"));
    const execute = async (): Promise<T> => {
      while (this.running) await this.running.catch(() => undefined);
      checkAbort(externalSignal);
      if (this.stopped) throw new Error("同步已停止");
      if (!this.hidden) this.clear();
      const controller = new AbortController();
      const abort = () => controller.abort();
      externalSignal?.addEventListener("abort", abort, { once: true });
      this.controller = controller;
      let value!: T;
      let failure: unknown;
      let failed = false;
      const run = withLock(
        this.appId,
        this.state,
        controller,
        async (signal) => {
          checkAbort(signal);
          value = await fn(signal);
          checkAbort(externalSignal);
        }
      ).then(
        () => undefined,
        (error: unknown) => {
          failed = true;
          failure = error;
        }
      );
      this.running = run;
      try {
        await run;
      } finally {
        externalSignal?.removeEventListener("abort", abort);
        if (this.running === run) {
          this.running = undefined;
          this.controller = undefined;
        }
      }
      if (failed) throw failure;
      return value;
    };
    const queued = this.taskQueue.then(execute, execute);
    this.taskQueue = queued.then(
      () => undefined,
      () => undefined
    );
    return queued.finally(() => {
      if (this.stopped) {
        this.replay = false;
        this.replayHooks = undefined;
        this.finishReplayWaiters();
        return;
      }
      if (this.pending && !this.hidden) this.schedule(400);
      else this.idle();
      if (this.replay) void this.dispatchReplay();
    });
  }
  private finishReplayWaiters() {
    const waiters = this.replayWaiters;
    this.replayWaiters = [];
    for (const done of waiters) done();
  }
  private dispatchReplay(): Promise<void> {
    if (this.stopped) {
      this.replay = false;
      this.replayHooks = undefined;
      this.finishReplayWaiters();
      return Promise.resolve();
    }
    if (!this.replay) {
      this.finishReplayWaiters();
      return Promise.resolve();
    }
    this.replay = false;
    const next = this.replayHooks;
    this.replayHooks = undefined;
    const waiters = this.replayWaiters;
    this.replayWaiters = [];
    return this.now(next).finally(() => {
      for (const done of waiters) done();
    });
  }
  now(hooks?: RunHooks): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.pausedByUser && !hooks?.manual) return Promise.resolve();
    if (hooks?.manual) this.pausedByUser = false;
    if (this.hidden && (this.mobile || (!this.pending && !hooks?.manual)))
      return Promise.resolve();
    if (this.running) {
      this.replay = true;
      if (hooks) this.replayHooks = hooks;
      return new Promise<void>((resolve) => {
        this.replayWaiters.push(resolve);
      });
    }
    this.clear();
    this.onRetryState?.(undefined);
    const hadEdits = this.pending;
    const previousDelay = this.retryDelay;
    this.retryDelay = 0;
    this.pending = false;
    this.first = undefined;
    this.structural = false;
    this.last = Date.now();
    const controller = new AbortController();
    this.controller = controller;
    const run = withLock(this.appId, this.state, controller, (signal) =>
      this.run(signal, (progress) => hooks?.onProgress?.(progress))
    )
      .then((result) => {
        this.retryAttempt = 0;
        this.onRetryState?.(undefined);
        this.sweepPending =
          ((result as { sweepRemaining?: number } | undefined)
            ?.sweepRemaining ?? 0) > 0;
        hooks?.onSuccess?.(result);
      })
      .catch((error) => {
        this.sweepPending = false;
        if (!controller.signal.aborted) {
          hooks?.onFailure?.(error);
          const retry = this.failure(error, hooks);
          if (retry && !this.pausedByUser) {
            this.retryAttempt++;
            if (hadEdits && this.hidden && !this.mobile) {
              this.retryDelay = Math.min(600000, previousDelay * 2 || 60000);
              this.pending = true;
              this.clear();
              this.schedule(this.retryDelay);
              this.startRetryCountdown(this.retryDelay);
            } else if (!this.hidden) {
              this.retryDelay = Math.min(600000, previousDelay * 2 || 15000);
              this.clear();
              this.schedule(this.retryDelay);
              this.startRetryCountdown(this.retryDelay);
            }
          }
        }
      })
      .finally(() => {
        if (this.running === run) {
          this.running = undefined;
          this.controller = undefined;
        }
        if (this.replay) return this.dispatchReplay();
        if (!this.pending) {
          if (this.sweepPending && !(this.hidden && this.mobile)) {
            this.clear();
            this.schedule(this.hidden ? 0 : this.mobile ? 3000 : 1500);
          } else this.idle();
          if (!this.focused) this.backoff = Math.min(2, this.backoff + 1);
        }
      });
    this.running = run;
    return run;
  }
  stop() {
    this.stopped = true;
    this.replay = false;
    this.replayHooks = undefined;
    this.finishReplayWaiters();
    this.clear();
    this.controller?.abort();
    for (const remove of this.cleanup) remove();
    this.cleanup = [];
    return this.running ?? Promise.resolve();
  }
}
