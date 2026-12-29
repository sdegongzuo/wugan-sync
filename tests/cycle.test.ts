import { expect, test } from "vitest";
import { utf8 } from "../src/crypto/bytes";
import { createVault } from "../src/crypto/keys";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { Cycle } from "../src/sync/cycle";
import { SyncEngine } from "../src/sync/engine";

test("initial scan, no-op cycle, offline retry, rename and deletion", async () => {
  const { keys, meta } = await createVault("pw");
  const remote = new FakeRemoteStore();
  const state = await StateStore.open("cycle");
  const files = new Map([["x.md", "one"]]);
  const disk = {
    list: () =>
      [...files].map(([path, text]) => ({
        path,
        size: text.length,
        mtimeMs: 1,
      })),
    async read(p: string) {
      const text = files.get(p);
      return text ? { data: utf8(text), mtimeMs: 1 } : null;
    },
    async apply() {
      throw new Error("unexpected");
    },
  };
  const engine = await SyncEngine.open(
    remote,
    state,
    { keys, vaultId: meta.vaultId },
    disk
  );
  const cycle = new Cycle(engine, disk);
  const run = () => cycle.run(new AbortController().signal);
  await run();
  remote.calls.length = 0;
  await run();
  expect(remote.calls.map((c) => c.key)).toEqual(["wugan/heads/"]);
  files.set("x.md", "two");
  cycle.notify("x.md");
  remote.before = () => {
    throw new Error("offline");
  };
  await expect(run()).rejects.toThrow("offline");
  remote.before = undefined;
  await run();
  files.delete("x.md");
  files.set("y.md", "two");
  cycle.notify("y.md", "x.md");
  await run();
  expect(state.files.has("x.md")).toBe(false);
  expect(state.files.has("y.md")).toBe(true);
  expect(await remote.list("wugan/blobs/")).toHaveLength(2);
  files.delete("y.md");
  cycle.notify("y.md");
  await run();
  expect(state.files.size).toBe(0);
  expect(await remote.list("wugan/commits/")).toHaveLength(4);
  state.close();
});
