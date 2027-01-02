import "fake-indexeddb/auto";
import { afterAll, describe, expect, test, vi } from "vitest";
import { StateStore } from "../src/local/state-store";
import type { FakeRemoteStore } from "../src/remote/fake-store";
import { RemoteError, requestRetryPolicy, retry } from "../src/remote/store";
import { Scheduler } from "../src/sync/scheduler";
import {
  clearV2ReadCache,
  keyWrapV2LogPath,
  readEffectiveV2,
  vaultV2GenesisPath,
} from "../src/sync/vault-v2";
import { createE2PairSnapshot } from "./helpers/epoch-harness";

const kdfMock = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../src/crypto/pbkdf2", async () => {
  const { createFastPbkdf2Mock } = await import("./helpers/fast-kdf");
  return createFastPbkdf2Mock(kdfMock);
});
afterAll(() => {
  expect(kdfMock.calls).toBeGreaterThan(0);
});

describe("Batch 1B 降本引擎与韧性守卫", () => {
  test("Scheduler: 桌面端无 pending 在 10s 冷却期内切焦不触发空轮询；有 pending 立即触发", () => {
    vi.useFakeTimers();
    try {
      const appId = `sched-cool-${crypto.randomUUID()}`;
      const scheduler = new Scheduler(
        appId,
        {} as StateStore,
        async () => undefined,
        () => undefined,
        true,
        false
      );
      const scheduleSpy = vi.spyOn(
        scheduler as unknown as { schedule: (ms: number) => void },
        "schedule"
      );
      const internal = scheduler as unknown as {
        last: number;
        pending: boolean;
        blurredSinceFocus: boolean;
      };
      internal.last = Date.now();
      internal.pending = false;
      internal.blurredSinceFocus = true;

      scheduler.focus();
      expect(scheduleSpy).not.toHaveBeenCalledWith(0);

      // Advance past 10s cooldown -> focus triggers immediate poll
      vi.setSystemTime(Date.now() + 10_500);
      scheduler.focus();
      expect(scheduleSpy).toHaveBeenCalledWith(0);

      // With pending edits, focus triggers immediately even inside cooldown
      scheduleSpy.mockClear();
      internal.last = Date.now();
      internal.pending = true;
      scheduler.focus();
      expect(scheduleSpy).toHaveBeenCalledWith(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("requestRetryPolicy: frozen-idempotent 仅在显式标记时允许 OSS 429/503 重试，普通 OSS 写保持 unsafe-write", async () => {
    expect(requestRetryPolicy("PUT", "wugan/commits/dev/1", true, false)).toBe(
      "unsafe-write"
    );
    expect(
      requestRetryPolicy(
        "PUT",
        "wugan/commits/dev/1",
        true,
        false,
        "frozen-idempotent"
      )
    ).toBe("frozen-idempotent");

    let attempts = 0;
    const out = await retry(
      async () => {
        attempts++;
        if (attempts === 1) {
          throw new RemoteError(503, "SlowDown", { "retry-after": "0" });
        }
        return "ok";
      },
      undefined,
      1,
      "frozen-idempotent"
    );
    expect(out).toBe("ok");
    expect(attempts).toBe(2);

    let unsafeAttempts = 0;
    await expect(
      retry(
        async () => {
          unsafeAttempts++;
          throw new RemoteError(503, "SlowDown");
        },
        undefined,
        1,
        "unsafe-write"
      )
    ).rejects.toThrow("503");
    expect(unsafeAttempts).toBe(1);
  });

  test("StateStore: readText / getBlameHist / putBlameStaged 节流消除热路径写放大与 cursor 扫描", async () => {
    const st = await StateStore.open(`idb-throttle-${crypto.randomUUID()}`);
    await st.cacheText("notes/a.md", "blob-1", "hello world");

    const touchSpy = vi.spyOn(
      st as unknown as { touch: (...args: unknown[]) => Promise<void> },
      "touch"
    );
    for (let i = 0; i < 10; i++) {
      expect(await st.readText("blob-1")).toBe("hello world");
    }
    expect(touchSpy).toHaveBeenCalledTimes(0);

    const sampleBlame = {
      v: 1 as const,
      devs: ["dev1"],
      origins: [[0, 1, 0, 0] as [number, number, number, 0]],
      lineCount: 1,
      runs: [1, 0],
    };
    await st.putBlameHist("e1", "dev1", 1, "notes/a.md", sampleBlame);
    const histBefore = await st.getBlameHist("e1", "dev1", 1, "notes/a.md");
    expect(histBefore).toBeDefined();
    for (let i = 0; i < 10; i++) {
      const h = await st.getBlameHist("e1", "dev1", 1, "notes/a.md");
      expect(h?.usedAtMs).toBe(histBefore?.usedAtMs);
    }

    for (let i = 0; i < 10; i++) {
      await st.putBlameStaged(`notes/s-${i}.md`, {
        plainSha256: `sha-${i}`,
        blame: sampleBlame,
        updatedAtMs: Date.now(),
      });
    }
    const stagedCount = (st as unknown as { blameStagedCount?: number })
      .blameStagedCount;
    expect(stagedCount).toBe(10);
    st.close();
  });

  test("readEffectiveV2: 稳态命中 vault-v2 内存缓存与 key-wrap-v2 强 ETag 304（0 B）；弱 ETag 回退全量读", async () => {
    const snap = await createE2PairSnapshot("pw-e2-cost");
    const pair = await snap.clone(`e2-cost-y-${crypto.randomUUID()}`);
    const remote = pair.v.remote as FakeRemoteStore & {
      getRange?: (...args: never[]) => Promise<unknown>;
    };
    const origGet = remote.get.bind(remote);
    let genesisGets = 0;
    let wrapFullGets = 0;
    let wrapRange304 = 0;
    remote.get = async (key, opts) => {
      if (key === vaultV2GenesisPath) genesisGets++;
      if (key === keyWrapV2LogPath) wrapFullGets++;
      const res = await origGet(key, opts);
      if (res && key === keyWrapV2LogPath) {
        return { ...res, etag: '"strong-wrap-etag-1"' };
      }
      return res;
    };
    remote.getRange = (async (
      key: string,
      startByte: number,
      opts?: { ifNoneMatch?: string }
    ) => {
      if (
        key === keyWrapV2LogPath &&
        opts?.ifNoneMatch === '"strong-wrap-etag-1"'
      ) {
        wrapRange304++;
        return {
          status: 304,
          bytes: new Uint8Array(0),
          etag: '"strong-wrap-etag-1"',
          rangeStart: startByte,
          rangeEnd: startByte - 1,
        };
      }
      return null;
    }) as never;

    clearV2ReadCache(remote);
    const first = await readEffectiveV2(remote, undefined, { useCache: true });
    expect(first).not.toBeNull();
    expect(genesisGets).toBe(1);
    expect(wrapFullGets).toBe(1);

    const second = await readEffectiveV2(remote, undefined, { useCache: true });
    expect(second?.effectiveWrapSha256).toBe(first?.effectiveWrapSha256);
    expect(genesisGets).toBe(1);
    expect(wrapFullGets).toBe(1);
    expect(wrapRange304).toBe(1);

    // Clear cache -> next read must re-fetch full objects
    clearV2ReadCache(remote);
    const third = await readEffectiveV2(remote, undefined, { useCache: true });
    expect(third?.effectiveWrapSha256).toBe(first?.effectiveWrapSha256);
    expect(genesisGets).toBe(2);
    expect(wrapFullGets).toBe(2);

    // Weak ETag must fail closed and never populate wrap cache
    const weakRemote = pair.v.remote;
    clearV2ReadCache(weakRemote);
    weakRemote.get = async (key, opts) => {
      const res = await origGet(key, opts);
      if (res && key === keyWrapV2LogPath) {
        return { ...res, etag: 'W/"weak-etag"' };
      }
      return res;
    };
    let weakRangeCalls = 0;
    weakRemote.getRange = (async () => {
      weakRangeCalls++;
      return null;
    }) as never;
    await readEffectiveV2(weakRemote, undefined, { useCache: true });
    await readEffectiveV2(weakRemote, undefined, { useCache: true });
    expect(weakRangeCalls).toBe(0);

    pair.x.st.close();
    pair.ySt.close();
  }, 30_000);
});
