import { expect, test } from "vitest";
import { utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { SyncEngine } from "../src/sync/engine";
import { createSnapshot } from "../src/sync/snapshot-manager";
import { connect } from "../src/sync/vault";
import { exportPath, restoreFiles } from "../tools/export";

test("export rejects unsafe paths", () => {
  for (const path of [
    "../foo",
    "/absolute",
    "a:b",
    "NUL.md",
    "a./test",
    ".obsidian/config",
  ])
    expect(() => exportPath(path)).toThrow();
});
test("read-only export never initializes, replays snapshot, rename and removal", async () => {
  const r = new FakeRemoteStore();
  await expect(restoreFiles(r, "pw")).rejects.toThrow("Missing");
  expect(await r.list("")).toEqual([]);
  const state = await StateStore.open("export-test");
  const e = await SyncEngine.open(r, state, await connect(r, "pw"), {
    async apply() {},
  });
  await e.push("a.md", utf8("你好"), 1000);
  await e.push("b.md", utf8("gone"), 2000);
  await createSnapshot(e);
  await e.change({
    kind: "rename",
    from: "a.md",
    to: "目录/新.md",
    baseBlob: state.files.get("a.md")?.blob,
  });
  await e.change({
    kind: "delete",
    path: "b.md",
    baseBlob: state.files.get("b.md")?.blob,
  });
  r.before = (call) => {
    if (["put", "delete"].includes(call.method))
      throw new Error("Unexpected write");
  };
  await expect(restoreFiles(r, "bad")).rejects.toThrow("口令");
  const files = await restoreFiles(r, "pw");
  expect([...files.keys()]).toEqual(["目录/新.md"]);
  expect(files.get("目录/新.md")?.data).toEqual(utf8("你好"));
  state.close();
});
