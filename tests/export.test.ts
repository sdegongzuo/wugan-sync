import { expect, test } from "vitest";
import { type Bytes, decode, utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { SyncEngine } from "../src/sync/engine";
import { createSnapshot } from "../src/sync/snapshot-manager";
import { connect } from "../src/sync/vault";
import {
  commitPreparedV1ToV2Upgrade,
  commitPreparedVaultV2,
  prepareV1ToV2UpgradeDraft,
  prepareVaultV2Draft,
} from "../src/sync/vault-v2";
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

test("repeated read-only exports retain both contents after concurrent case-variant renames", async () => {
  const remote = new FakeRemoteStore();
  const session = await connect(remote, "pw");
  const disk = (files: Map<string, string>) => ({
    list: () =>
      [...files].map(([path, text]) => ({
        path,
        size: text.length,
        mtimeMs: 1,
      })),
    async read(path: string) {
      const text = files.get(path);
      return text === undefined ? null : { data: utf8(text), mtimeMs: 1 };
    },
    async apply(
      op:
        | { kind: "put"; path: string }
        | { kind: "delete"; path: string }
        | { kind: "rename"; from: string; to: string },
      content?: Bytes
    ) {
      if (op.kind === "put") {
        if (!content) throw new Error("missing content");
        files.set(op.path, decode(content));
      } else if (op.kind === "delete") {
        files.delete(op.path);
      } else {
        const text = files.get(op.from);
        if (text === undefined) throw new Error("missing rename source");
        files.delete(op.from);
        files.set(op.to, text);
      }
    },
  });
  const filesA = new Map([
    ["甲.md", "甲"],
    ["乙.md", "乙"],
  ]);
  const filesB = new Map<string, string>();
  const stateA = await StateStore.open("export-case-a");
  const stateB = await StateStore.open("export-case-b");
  const a = await SyncEngine.open(remote, stateA, session, disk(filesA));
  const b = await SyncEngine.open(remote, stateB, session, disk(filesB));
  await a.push("甲.md", utf8("甲"), 1);
  await a.push("乙.md", utf8("乙"), 2);
  await b.pull();
  filesA.delete("甲.md");
  filesA.set("Shared.md", "甲");
  await a.change({ kind: "rename", from: "甲.md", to: "Shared.md" });
  filesB.delete("乙.md");
  filesB.set("shared.md", "乙");
  await b.change({ kind: "rename", from: "乙.md", to: "shared.md" });
  const writes: string[] = [];
  remote.before = (call) => {
    if (call.method === "put" || call.method === "delete")
      writes.push(call.key);
  };
  for (let i = 0; i < 3; i++) {
    const files = await restoreFiles(remote, "pw");
    expect(files.size).toBe(2);
    expect([...files.values()].map((file) => decode(file.data)).sort()).toEqual(
      ["乙", "甲"].sort()
    );
  }
  expect(writes).toEqual([]);
  stateA.close();
  stateB.close();
});

test("read-only export allows v1->v2 migrated vault.json anchor and rejects tampered or unmigrated coexistence", async () => {
  const remote = new FakeRemoteStore();
  remote.supportsPutIfMatch = true;
  const state = await StateStore.open(`export-v1-v2-${crypto.randomUUID()}`);
  try {
    const v1Session = await connect(remote, "pw-mig");
    const engine = await SyncEngine.open(remote, state, v1Session, {
      async apply() {},
    });
    await engine.push("legacy.md", utf8("升级前正文"), 1000);

    const { draft } = await prepareV1ToV2UpgradeDraft({
      remote,
      state,
      password: "pw-mig",
      updateMode: "if-match-object",
    });
    await commitPreparedV1ToV2Upgrade({
      remote,
      state,
      password: "pw-mig",
    });

    const writes: string[] = [];
    remote.before = (call) => {
      if (call.method === "put" || call.method === "delete")
        writes.push(call.key);
    };
    const exported = await restoreFiles(remote, "pw-mig", {
      secretKeyText: draft.secretKeyEncoded,
    });
    expect(decode(exported.get("legacy.md")?.data ?? utf8(""))).toBe(
      "升级前正文"
    );
    expect(writes).toEqual([]);

    remote.before = undefined;
    const origV1 = await remote.get("wugan/vault.json");
    if (!origV1) throw new Error("missing vault.json");
    const tampered = utf8(`${decode(new Uint8Array(origV1.body))} `);
    await remote.put("wugan/vault.json", tampered.buffer, "application/json", {
      ifMatch: origV1.etag,
    });
    await expect(
      restoreFiles(remote, "pw-mig", {
        secretKeyText: draft.secretKeyEncoded,
      })
    ).rejects.toThrow(/共存|篡改|v1/);
  } finally {
    state.close();
  }

  const mixed = new FakeRemoteStore();
  mixed.supportsPutIfMatch = true;
  const mixedState = await StateStore.open(
    `export-mixed-${crypto.randomUUID()}`
  );
  try {
    const { draft } = await prepareVaultV2Draft({
      state: mixedState,
      password: "pw-v2",
      updateMode: "if-match-object",
    });
    await commitPreparedVaultV2({
      remote: mixed,
      state: mixedState,
      password: "pw-v2",
    });
    await mixed.put(
      "wugan/vault.json",
      utf8('{"formatVersion":1}').buffer,
      "application/json"
    );
    await expect(
      restoreFiles(mixed, "pw-v2", {
        secretKeyText: draft.secretKeyEncoded,
      })
    ).rejects.toThrow(/vault\.json.*vault-v2\.json|共存|混用/);
  } finally {
    mixedState.close();
  }
}, 30_000);
