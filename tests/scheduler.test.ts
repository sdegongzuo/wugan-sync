import { expect, test, vi } from "vitest";
import { StateStore } from "../src/local/state-store";
import { Scheduler } from "../src/sync/scheduler";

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
    b.close();
  }
});
test("debounce, focus cooldown, hidden cancellation and teardown", async () => {
  const state = await StateStore.open("scheduler");
  vi.useFakeTimers();
  vi.stubGlobal("navigator", {});
  const signals: AbortSignal[] = [];
  const scheduler = new Scheduler(
    "scheduler",
    state,
    async (s) => {
      signals.push(s);
      if (signals.length === 3)
        await new Promise<void>((r) => s.addEventListener("abort", () => r()));
    },
    (e) => {
      throw e;
    }
  );
  vi.spyOn(state, "lease").mockResolvedValue(true);
  try {
    scheduler.edit(false);
    await vi.advanceTimersByTimeAsync(800);
    scheduler.edit(false);
    await vi.advanceTimersByTimeAsync(1199);
    expect(signals).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(signals).toHaveLength(1);
    scheduler.visible(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(signals).toHaveLength(1);
    for (let i = 0; i < 15; i++) {
      scheduler.edit(false);
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(signals).toHaveLength(2);
    scheduler.edit(true);
    await vi.advanceTimersByTimeAsync(500);
    scheduler.visible(false);
    expect(signals[2].aborted).toBe(true);
    await scheduler.stop();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    state.close();
  }
});
