import { expect, test, vi } from "vitest";
import { utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { checkAbort } from "../src/remote/store";
import { SyncEngine } from "../src/sync/engine";
import { createEnvelopeKeysOnly } from "./helpers/v2-fixture";

test.each([true, false])(
  "pull bounds commit fetches, mobile=%s",
  async (mobile) => {
    const remote = new FakeRemoteStore();
    const session = {
      keys: await createEnvelopeKeysOnly(),
      vaultId: crypto.randomUUID(),
    };
    const a = await StateStore.open(`fetch-a-${mobile}`);
    const b = await StateStore.open(`fetch-b-${mobile}`);
    const sender = await SyncEngine.open(remote, a, session, {
      async apply() {},
    });
    const applied: string[] = [];
    const receiver = await SyncEngine.open(
      remote,
      b,
      session,
      {
        async apply(op) {
          if (op.kind === "put") applied.push(op.path);
        },
      },
      mobile
    );
    for (let i = 0; i < 6; i++) await sender.push(`${i}.md`, utf8(`${i}`), i);
    const get = remote.get.bind(remote);
    let active = 0;
    let peak = 0;
    const calls = vi
      .spyOn(remote, "get")
      .mockImplementation(async (key, options) => {
        if (!key.includes("/commits/")) return get(key, options);
        peak = Math.max(peak, ++active);
        try {
          await new Promise((resolve) => setTimeout(resolve, 2));
          expect(options?.etag).toBeTruthy();
          return await get(key, options);
        } finally {
          active--;
        }
      });
    await receiver.pull();
    expect(peak).toBe(mobile ? 2 : 4);
    expect(
      calls.mock.calls.filter(([key]) => key.includes("/commits/"))
    ).toHaveLength(6);
    expect(applied).toEqual(Array.from({ length: 6 }, (_, i) => `${i}.md`));
    expect(active).toBe(0);
    a.close();
    b.close();
  }
);

test.each(["abort", "gap"] as const)(
  "pull preserves state on %s",
  async (mode) => {
    const remote = new FakeRemoteStore();
    const session = {
      keys: await createEnvelopeKeysOnly(),
      vaultId: crypto.randomUUID(),
    };
    const a = await StateStore.open(`fetch-fail-a-${mode}`);
    const b = await StateStore.open(`fetch-fail-b-${mode}`);
    const sender = await SyncEngine.open(remote, a, session, {
      async apply() {},
    });
    let applied = 0;
    const receiver = await SyncEngine.open(remote, b, session, {
      async apply() {
        applied++;
      },
    });
    for (let i = 0; i < 3; i++) await sender.push(`${i}.md`, utf8(`${i}`), i);
    const controller = new AbortController();
    const get = remote.get.bind(remote);
    let active = 0;
    vi.spyOn(remote, "get").mockImplementation(async (key, options) => {
      if (!key.includes("/commits/")) return get(key, options);
      active++;
      try {
        if (mode === "abort") controller.abort();
        await new Promise((resolve) => setTimeout(resolve, 2));
        checkAbort(options?.signal);
        return get(key, options);
      } finally {
        active--;
      }
    });
    if (mode === "gap") {
      const list = remote.list.bind(remote);
      vi.spyOn(remote, "list").mockImplementation(async (prefix, options) => {
        const rows = await list(prefix, options);
        return prefix.includes("/commits/") ? rows.slice(1) : rows;
      });
    }
    await expect(receiver.pull(controller.signal)).rejects.toThrow();
    expect(active).toBe(0);
    expect(applied).toBe(0);
    expect((await b.getSeen())?.[sender.deviceId]).toBeUndefined();
    a.close();
    b.close();
  }
);
