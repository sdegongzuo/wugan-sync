import { expect, test } from "vitest";
import { StateStore } from "../src/local/state-store";
import { toArrayBuffer } from "../src/local/vault-adapter";
import { Scheduler } from "../src/sync/scheduler";

test("toArrayBuffer reuses full buffer and copies offset subarray views", () => {
  const full = new Uint8Array([1, 2, 3, 4]);
  const fullBuf = toArrayBuffer(full);
  expect(fullBuf).toBe(full.buffer);

  const sub = full.subarray(1, 3);
  const subBuf = toArrayBuffer(sub);
  expect(subBuf).not.toBe(sub.buffer);
  expect(Array.from(new Uint8Array(subBuf))).toEqual([2, 3]);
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

    // While first now() is still active, p2 must not settle or call onSuccess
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
