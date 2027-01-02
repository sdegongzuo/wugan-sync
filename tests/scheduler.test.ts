import { expect, test, vi } from "vitest";
import { StateStore } from "../src/local/state-store";
import { Scheduler, withLock } from "../src/sync/scheduler";

test("cancelled queued task never starts and leaves other tasks running", async () => {
  const state = await StateStore.open("cancel-queued");
  vi.stubGlobal("navigator", {
    locks: {
      request: async (
        _name: string,
        _options: unknown,
        fn: (lock: object) => Promise<void>
      ) => fn({}),
    },
  });
  const scheduler = new Scheduler(
    "cancel-queued",
    state,
    async () => {},
    () => false
  );
  let release!: () => void;
  let firstSignal: AbortSignal | undefined;
  let started = false;
  try {
    const first = scheduler.task(async (signal) => {
      firstSignal = signal;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    const controller = new AbortController();
    const second = scheduler.task(async () => {
      started = true;
    }, controller.signal);
    const rejected = expect(second).rejects.toMatchObject({
      name: "AbortError",
    });
    controller.abort();
    expect(firstSignal?.aborted).toBe(false);
    release();
    await first;
    await rejected;
    expect(started).toBe(false);
    await scheduler.task(async () => {});
  } finally {
    await scheduler.stop();
    vi.unstubAllGlobals();
    state.close();
  }
});

test("task cancellation propagates only to its own signal and removes listener", async () => {
  const state = await StateStore.open("cancel-active");
  vi.stubGlobal("navigator", {
    locks: {
      request: async (
        _name: string,
        _options: unknown,
        fn: (lock: object) => Promise<void>
      ) => fn({}),
    },
  });
  const scheduler = new Scheduler(
    "cancel-active",
    state,
    async () => {},
    () => false
  );
  const controller = new AbortController();
  const remove = vi.spyOn(controller.signal, "removeEventListener");
  let signal: AbortSignal | undefined;
  try {
    const task = scheduler.task(async (s) => {
      signal = s;
      await new Promise<void>((resolve) =>
        s.addEventListener("abort", () => resolve(), { once: true })
      );
    }, controller.signal);
    const rejected = expect(task).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(signal).toBeDefined());
    controller.abort();
    await rejected;
    expect(signal?.aborted).toBe(true);
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
  } finally {
    await scheduler.stop();
    vi.unstubAllGlobals();
    state.close();
  }
});

test("background preference preserves edits and resumes idle polling", async () => {
  const state = await StateStore.open("background-preference");
  vi.useFakeTimers();
  vi.stubGlobal("navigator", {});
  vi.spyOn(state, "lease").mockResolvedValue(true);
  const run = vi.fn(async () => {});
  const scheduler = new Scheduler(
    "background-preference",
    state,
    run,
    () => false
  );
  try {
    scheduler.edit(false);
    scheduler.setBackground(false);
    await vi.advanceTimersByTimeAsync(600);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10000);
    expect(run).toHaveBeenCalledTimes(1);
    scheduler.setBackground(true);
    await vi.advanceTimersByTimeAsync(10000);
    expect(run).toHaveBeenCalledTimes(2);
  } finally {
    await scheduler.stop();
    state.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

test("manual sync waits for one shared replay during a probe", async () => {
  const state = await StateStore.open("manual");
  vi.stubGlobal("navigator", {});
  const releases: Array<() => void> = [];
  const scheduler = new Scheduler(
    "manual",
    state,
    () => new Promise<void>((resolve) => releases.push(resolve)),
    (e) => {
      throw e;
    },
    false
  );
  try {
    const first = scheduler.now();
    const second = scheduler.now();
    const third = scheduler.now();
    await vi.waitFor(() => expect(releases.length).toBe(1));
    releases[0]();
    await vi.waitFor(() => expect(releases.length).toBe(2));
    releases[1]();
    await Promise.all([first, second, third]);
    expect(releases).toHaveLength(2);
  } finally {
    await scheduler.stop();
    vi.unstubAllGlobals();
    state.close();
  }
});

test("lease excludes other instances, expiry and stale release", async () => {
  const a = await StateStore.open("lease");
  const b = await StateStore.open("lease");
  expect(await a.lease("a", 30000)).toBe(true);
  expect(await b.lease("b", 30000)).toBe(false);
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31000);
  try {
    expect(await b.lease("b", 30000)).toBe(true);
    await a.lease("a", 0);
    expect(await a.lease("a", 30000, true)).toBe(false);
  } finally {
    clock.mockRestore();
    a.close();
  }
});

test("fast debounce, blur flush, desktop focus 10s cooldown, active 10s poll and mobile hidden abort", async () => {
  const state = await StateStore.open("scheduler");
  vi.useFakeTimers();
  vi.stubGlobal("navigator", {});
  const signals: AbortSignal[] = [];
  const scheduler = new Scheduler(
    "scheduler",
    state,
    async (s) => {
      signals.push(s);
    },
    (e) => {
      throw e;
    },
    true,
    false
  );
  vi.spyOn(state, "lease").mockResolvedValue(true);
  try {
    scheduler.edit(false);
    await vi.advanceTimersByTimeAsync(400);
    scheduler.edit(false);
    await vi.advanceTimersByTimeAsync(599);
    expect(signals).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(signals).toHaveLength(1);

    // 1. Active focused window polls every 10s.
    await vi.advanceTimersByTimeAsync(10000);
    expect(signals).toHaveLength(2);

    // 2. Blurring with pending edits flushes immediately without waiting for debounce.
    scheduler.edit(false);
    scheduler.blur();
    await vi.advanceTimersByTimeAsync(0);
    expect(signals).toHaveLength(3);

    // 3. Returning focus after blur without pending edits respects 10s desktop cooldown.
    scheduler.focus();
    await vi.advanceTimersByTimeAsync(0);
    expect(signals).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(10000);
    expect(signals).toHaveLength(4);

    // 4. File-open probe respects 2s cooldown.
    scheduler.probe();
    await vi.advanceTimersByTimeAsync(0);
    expect(signals).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(2000);
    scheduler.probe();
    await vi.advanceTimersByTimeAsync(0);
    expect(signals).toHaveLength(5);

    await scheduler.stop();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    state.close();
  }
});

test("mobile hidden aborts in-flight sync while desktop hidden keeps flushing", async () => {
  const state = await StateStore.open("scheduler-mobile");
  vi.useFakeTimers();
  vi.stubGlobal("navigator", {});
  vi.spyOn(state, "lease").mockResolvedValue(true);
  const mobileSignals: AbortSignal[] = [];
  const mobile = new Scheduler(
    "scheduler-mobile",
    state,
    async (s) => {
      mobileSignals.push(s);
      await new Promise<void>((r) => s.addEventListener("abort", () => r()));
    },
    (e) => {
      throw e;
    },
    true,
    true
  );
  try {
    mobile.edit(true);
    await vi.advanceTimersByTimeAsync(400);
    expect(mobileSignals).toHaveLength(1);
    mobile.visible(false);
    expect(mobileSignals[0].aborted).toBe(true);
    mobile.edit(true);
    await vi.advanceTimersByTimeAsync(20000);
    expect(mobileSignals).toHaveLength(1);
    await mobile.stop();
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    state.close();
  }
});

test("hidden desktop batches events, caps continuous writes and never polls", async () => {
  const state = await StateStore.open("hidden-edits");
  vi.useFakeTimers();
  vi.stubGlobal("navigator", {});
  vi.spyOn(state, "lease").mockResolvedValue(true);
  const run = vi.fn(async () => {});
  const scheduler = new Scheduler("hidden-edits", state, run, () => false);
  try {
    scheduler.visible(false);
    scheduler.edit(true);
    await vi.advanceTimersByTimeAsync(2000);
    scheduler.edit(false);
    await vi.advanceTimersByTimeAsync(2999);
    expect(run).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 15; i++) {
      scheduler.edit(i % 2 === 0);
      expect(run).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1200000);
    expect(run).toHaveBeenCalledTimes(2);
  } finally {
    await scheduler.stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    state.close();
  }
});

test("hidden retry backs off across edits and stops on success or permanent errors", async () => {
  const state = await StateStore.open("hidden-retry");
  vi.useFakeTimers();
  vi.stubGlobal("navigator", {});
  vi.spyOn(state, "lease").mockResolvedValue(true);
  const run = vi
    .fn(async () => {})
    .mockRejectedValueOnce("offline")
    .mockRejectedValueOnce("offline");
  const scheduler = new Scheduler(
    "hidden-retry",
    state,
    run,
    (e) => e === "offline",
    false
  );
  try {
    scheduler.visible(false);
    scheduler.edit(false);
    await vi.advanceTimersByTimeAsync(3000);
    scheduler.edit(true);
    for (const [i, delay] of [60000, 120000].entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(run).toHaveBeenCalledTimes(i + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(run).toHaveBeenCalledTimes(i + 2);
    }
    expect(vi.getTimerCount()).toBe(0);
    run.mockRejectedValueOnce("auth");
    scheduler.edit(false);
    await vi.advanceTimersByTimeAsync(3000);
    expect(run).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await scheduler.stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    state.close();
  }
});

test("lease release failure does not mask the run error", async () => {
  const state = await StateStore.open("lease-error");
  vi.stubGlobal("navigator", {});
  vi.spyOn(state, "lease")
    .mockResolvedValueOnce(true)
    .mockRejectedValueOnce(new Error("closed"));
  try {
    await expect(
      withLock("lease-error", state, new AbortController(), async () => {
        throw new Error("boom");
      })
    ).rejects.toThrow("boom");
  } finally {
    vi.unstubAllGlobals();
    state.close();
  }
});

test("Scheduler.now(manualHooks) during active now() waits for replay and fires onSuccess", async () => {
  const state = await StateStore.open(`sched-now-${crypto.randomUUID()}`);
  let runs = 0;
  let releaseFirst!: () => void;
  let firstStarted!: () => void;
  let replayFinished!: () => void;
  const firstStartPromise = new Promise<void>((r) => {
    firstStarted = r;
  });
  const firstGate = new Promise<void>((r) => {
    releaseFirst = r;
  });
  const replayDonePromise = new Promise<void>((r) => {
    replayFinished = r;
  });

  const scheduler = new Scheduler(
    `sched-now-${crypto.randomUUID()}`,
    state,
    async () => {
      runs++;
      if (runs === 1) {
        firstStarted();
        await firstGate;
      } else {
        replayFinished();
      }
    },
    () => {},
    false,
    false
  );

  try {
    const p1 = scheduler.now();
    await firstStartPromise;

    let p2Settled = false;
    let onSuccessCalls = 0;
    const p2 = scheduler
      .now({
        manual: true,
        onSuccess: () => {
          onSuccessCalls++;
        },
      })
      .then(() => {
        p2Settled = true;
      });

    await Promise.resolve();
    await Promise.resolve();
    expect(p2Settled).toBe(false);
    expect(onSuccessCalls).toBe(0);

    releaseFirst();
    await Promise.all([p1, replayDonePromise, p2]);
    expect(runs).toBe(2);
    expect(p2Settled).toBe(true);
    expect(onSuccessCalls).toBe(1);
  } finally {
    await scheduler.stop();
    state.close();
  }
});

test("scheduler.now(hooks) during active task or run waits until replay settles", async () => {
  const state = await StateStore.open(`audit-sched-${crypto.randomUUID()}`);
  let sched: Scheduler | undefined;
  try {
    let runCount = 0;
    let releaseTask!: () => void;
    let releaseReplay!: () => void;
    let markReplayEntered!: () => void;
    const replayEntered = new Promise<void>((r) => {
      markReplayEntered = r;
    });
    let markTaskEntered!: () => void;
    const taskEntered = new Promise<void>((r) => {
      markTaskEntered = r;
    });
    const scheduler = new Scheduler(
      `audit-sched-${crypto.randomUUID()}`,
      state,
      async () => {
        runCount++;
        markReplayEntered();
        await new Promise<void>((r) => {
          releaseReplay = r;
        });
        return { pushed: 1, pulled: 0 };
      },
      () => false
    );
    sched = scheduler;

    const taskPromise = scheduler.task(async () => {
      markTaskEntered();
      await new Promise<void>((r) => {
        releaseTask = r;
      });
    });
    await taskEntered;

    let manualSucceeded = false;
    let manualPromiseSettled = false;
    const manualPromise = scheduler
      .now({
        manual: true,
        onSuccess: () => {
          manualSucceeded = true;
        },
      })
      .then(() => {
        manualPromiseSettled = true;
      });

    // Finish background task; manual replay starts but hasn't finished yet
    releaseTask();
    await taskPromise;
    await replayEntered;
    expect(runCount).toBe(1);
    expect(manualSucceeded).toBe(false);
    expect(manualPromiseSettled).toBe(false);

    // Finish replay; only now should hooks fire and promise settle
    releaseReplay();
    await manualPromise;
    expect(manualSucceeded).toBe(true);
    expect(manualPromiseSettled).toBe(true);

    // Verify stop() resolves pending replay waiters cleanly
    let markSecondRun!: () => void;
    const secondRunEntered = new Promise<void>((r) => {
      markSecondRun = r;
    });
    const scheduler2 = new Scheduler(
      `audit-sched2-${crypto.randomUUID()}`,
      state,
      async (signal) => {
        markSecondRun();
        await new Promise<void>((r) => {
          signal.addEventListener("abort", () => r(), { once: true });
        });
      },
      () => false
    );
    const active = scheduler2.now();
    await secondRunEntered;
    const waiting = scheduler2.now({ manual: true });
    await scheduler2.stop();
    await Promise.all([active, waiting]);
  } finally {
    await sched?.stop();
    state.close();
  }
});
