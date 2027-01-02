import { expect, test } from "vitest";
import type { BlobRef, Commit, ConflictEntry, Op } from "../src/core/schema";
import { decode, sha256, utf8 } from "../src/crypto/bytes";
import type { Keys } from "../src/crypto/keys";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { loadConflict, supersededConflicts } from "../src/sync/conflicts";
import { type Disk, SyncEngine } from "../src/sync/engine";
import { foldCommits, orderCommits } from "../src/sync/fold";
import { blobKey } from "../src/sync/protocol";
import { createEnvelopeKeysOnly } from "./helpers/v2-fixture";

type Session = { keys: Keys; vaultId: string };
function diskOf(
  files: Map<string, string>,
  applied: string[] = []
): Disk & { files: Map<string, string> } {
  return {
    files,
    async read(path) {
      const text = files.get(path);
      return text === undefined ? null : { data: utf8(text), mtimeMs: 1 };
    },
    async apply(op, content) {
      applied.push(
        op.kind === "rename"
          ? `rename:${op.from}->${op.to}`
          : `${op.kind}:${op.path}`
      );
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
  };
}
async function device(
  remote: FakeRemoteStore,
  session: Session,
  files = new Map<string, string>(),
  applied: string[] = []
) {
  const state = await StateStore.open(crypto.randomUUID());
  const disk = diskOf(files, applied);
  const engine = await SyncEngine.open(remote, state, session, disk);
  return { state, disk, engine, files, applied };
}
async function pushHistory(remote: FakeRemoteStore, session: Session) {
  const a = await device(remote, session, new Map([["note.md", "v1"]]));
  await a.engine.push("note.md", utf8("v1"), 1);
  a.files.set("note.md", "v2");
  await a.engine.push("note.md", utf8("v2"), 2);
  a.files.set("temp.md", "temp");
  await a.engine.push("temp.md", utf8("temp"), 3);
  a.files.delete("temp.md");
  await a.engine.change({ kind: "delete", path: "temp.md" });
  a.files.delete("note.md");
  a.files.set("final.md", "v2");
  await a.engine.change({ kind: "rename", from: "note.md", to: "final.md" });
  a.files.set("final.md", "v3");
  await a.engine.push("final.md", utf8("v3"), 6);
  return a;
}

test("non-empty vault matching final content joins history without downloads or conflicts", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const a = await pushHistory(remote, session);
  const b = await device(remote, session, new Map([["final.md", "v3"]]));
  remote.calls.length = 0;
  const report = await b.engine.pull();
  expect(report.commits).toBe(6);
  expect(report.conflicts).toEqual([]);
  expect(report.merged).toEqual([]);
  expect(b.state.getConflicts()).toEqual([]);
  const blobGets = remote.calls.filter(
    (call) => call.method === "get" && call.key.startsWith("wugan/blobs/")
  );
  expect(blobGets).toEqual([]);
  expect([...b.files.entries()]).toEqual([["final.md", "v3"]]);
  expect([...b.state.files.keys()]).toEqual(["final.md"]);
  expect(b.state.files.get("final.md")?.blob.plainSha256).toBe(
    await sha256(utf8("v3"))
  );
  expect(await b.state.pending()).toEqual([]);
  expect((await b.state.getSeen())?.[a.engine.deviceId]).toBe(6);
  a.state.close();
  b.state.close();
});
test("fresh join replays folded history to final files and downloads only final blobs", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const a = await pushHistory(remote, session);
  const applied: string[] = [];
  const c = await device(remote, session, new Map(), applied);
  remote.calls.length = 0;
  const report = await c.engine.pull();
  expect(report.commits).toBe(6);
  expect(report.conflicts).toEqual([]);
  expect(c.state.getConflicts()).toEqual([]);
  expect([...c.files.entries()]).toEqual([["final.md", "v3"]]);
  expect([...c.state.files.keys()]).toEqual(["final.md"]);
  expect(applied.filter((entry) => entry.startsWith("put:"))).toEqual([
    "put:final.md",
  ]);
  expect(applied.some((entry) => entry.startsWith("rename:"))).toBe(false);
  const finalBlob = c.state.files.get("final.md")?.blob;
  if (finalBlob?.kind !== "single") throw new Error("Missing final blob");
  const blobGets = remote.calls
    .filter(
      (call) => call.method === "get" && call.key.startsWith("wugan/blobs/")
    )
    .map((call) => call.key);
  expect(blobGets).toEqual([blobKey(finalBlob.blobId)]);
  expect(await c.state.pending()).toEqual([]);
  expect((await c.state.getSeen())?.[a.engine.deviceId]).toBe(6);
  a.state.close();
  c.state.close();
});
test("incremental pull folds modify-rename-modify history against the synced baseline", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const a = await device(remote, session, new Map([["x.md", "old"]]));
  await a.engine.push("x.md", utf8("old"), 1);
  const b = await device(remote, session);
  await b.engine.pull();
  expect(b.files.get("x.md")).toBe("old");
  a.files.set("x.md", "mid");
  await a.engine.push("x.md", utf8("mid"), 2);
  a.files.delete("x.md");
  a.files.set("y.md", "mid");
  await a.engine.change({ kind: "rename", from: "x.md", to: "y.md" });
  a.files.set("y.md", "final");
  await a.engine.push("y.md", utf8("final"), 4);
  remote.calls.length = 0;
  const report = await b.engine.pull();
  expect(report.commits).toBe(3);
  expect(report.conflicts).toEqual([]);
  expect(b.state.getConflicts()).toEqual([]);
  expect([...b.files.entries()]).toEqual([["y.md", "final"]]);
  expect([...b.state.files.keys()]).toEqual(["y.md"]);
  expect(b.files.has("x.md")).toBe(false);
  const finalBlob = b.state.files.get("y.md")?.blob;
  if (finalBlob?.kind !== "single") throw new Error("Missing final blob");
  const blobGets = remote.calls
    .filter(
      (call) => call.method === "get" && call.key.startsWith("wugan/blobs/")
    )
    .map((call) => call.key);
  expect(blobGets).toEqual([blobKey(finalBlob.blobId)]);
  a.state.close();
  b.state.close();
});
test("uncommitted local edits merge against the baseline when remote history advances multiple commits", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const base = "one\ntwo\nthree\n";
  const a = await device(remote, session, new Map([["x.md", base]]));
  await a.engine.push("x.md", utf8(base), 1);
  const b = await device(remote, session);
  await b.engine.pull();
  b.files.set("x.md", `${base}local\n`);
  const mid = "ONE\ntwo\nthree\n";
  await a.engine.push("x.md", utf8(mid), 2);
  const final = "ONE\nTWO\nthree\n";
  await a.engine.push("x.md", utf8(final), 3);
  const report = await b.engine.pull();
  expect(report.merged).toEqual(["x.md"]);
  expect(report.conflicts).toEqual([]);
  expect(b.state.getConflicts()).toEqual([]);
  expect(b.files.get("x.md")).toBe("ONE\nTWO\nthree\nlocal\n");
  a.state.close();
  b.state.close();
});
test("stale local-held conflict is replaced when a newer commit covers its remote version", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const a = await device(remote, session, new Map([["x.md", "base"]]));
  await a.engine.push("x.md", utf8("base"), 1);
  const b = await device(remote, session);
  await b.engine.pull();
  expect(b.files.get("x.md")).toBe("base");
  b.files.set("x.md", "local");
  a.files.set("x.md", "remote1");
  await a.engine.push("x.md", utf8("remote1"), 2);
  const first = await b.engine.pull();
  expect(first.conflicts).toHaveLength(1);
  const old = b.state.getConflicts()[0];
  expect(old.mode).toBe("local-held");
  expect(old.other.deviceId).toBe(a.engine.deviceId);
  expect(old.other.seq).toBe(2);
  const c = await device(remote, session, new Map([["x.md", "remote1"]]));
  const cReport = await c.engine.pull();
  expect(cReport.conflicts).toEqual([]);
  expect(c.state.files.get("x.md")?.lastCommit).toMatchObject({
    deviceId: a.engine.deviceId,
    seq: 2,
  });
  await c.engine.push("x.md", utf8("remoteC"), 3);
  const second = await b.engine.pull();
  expect(second.commits).toBe(1);
  expect(second.conflicts).toHaveLength(1);
  expect(second.resolvedConflicts).toContain(old.id);
  const inbox = b.state.getConflicts();
  expect(inbox).toHaveLength(1);
  expect(inbox[0].id).not.toBe(old.id);
  expect(inbox[0].mode).toBe("local-held");
  expect(inbox[0].other.deviceId).toBe(c.engine.deviceId);
  expect(inbox[0].other.seq).toBe(1);
  expect([...b.files.entries()]).toEqual([["x.md", "local"]]);
  a.state.close();
  b.state.close();
  c.state.close();
});

test("put then delete on an untracked path cancels without touching disk or downloading", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const a = await device(remote, session, new Map([["temp.md", "temp"]]));
  await a.engine.push("temp.md", utf8("temp"), 1);
  a.files.delete("temp.md");
  await a.engine.change({ kind: "delete", path: "temp.md" });
  const applied: string[] = [];
  const b = await device(
    remote,
    session,
    new Map([["temp.md", "temp"]]),
    applied
  );
  remote.calls.length = 0;
  const report = await b.engine.pull();
  expect(report.commits).toBe(2);
  expect(report.conflicts).toEqual([]);
  expect(applied).toEqual([]);
  expect(b.files.get("temp.md")).toBe("temp");
  expect([...b.state.files.keys()]).toEqual([]);
  const blobGets = remote.calls.filter(
    (call) => call.method === "get" && call.key.startsWith("wugan/blobs/")
  );
  expect(blobGets).toEqual([]);
  a.state.close();
  b.state.close();
});
test("put followed by rename carries the modified content to the target", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const a = await device(remote, session, new Map([["a.md", "v1"]]));
  await a.engine.push("a.md", utf8("v1"), 1);
  const b = await device(remote, session);
  await b.engine.pull();
  a.files.set("a.md", "v2");
  await a.engine.push("a.md", utf8("v2"), 2);
  a.files.delete("a.md");
  a.files.set("b.md", "v2");
  await a.engine.change({ kind: "rename", from: "a.md", to: "b.md" });
  await b.engine.pull();
  expect([...b.files.entries()]).toEqual([["b.md", "v2"]]);
  expect(b.state.files.has("a.md")).toBe(false);
  remote.calls.length = 0;
  const applied: string[] = [];
  const c = await device(remote, session, new Map(), applied);
  const report = await c.engine.pull();
  expect(report.commits).toBe(3);
  expect(report.conflicts).toEqual([]);
  expect(c.state.getConflicts()).toEqual([]);
  expect([...c.files.entries()]).toEqual([["b.md", "v2"]]);
  expect([...c.state.files.keys()]).toEqual(["b.md"]);
  expect(c.state.files.get("b.md")?.blob.plainSha256).toBe(
    await sha256(utf8("v2"))
  );
  expect(applied.some((entry) => entry.startsWith("rename:"))).toBe(false);
  const finalBlob = c.state.files.get("b.md")?.blob;
  if (finalBlob?.kind !== "single") throw new Error("Missing final blob");
  const blobGets = remote.calls
    .filter(
      (call) => call.method === "get" && call.key.startsWith("wugan/blobs/")
    )
    .map((call) => call.key);
  expect(blobGets).toEqual([blobKey(finalBlob.blobId)]);
  a.state.close();
  b.state.close();
  c.state.close();
});
test("rename target creation does not use the source blob as merge base", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const a = await device(remote, session, new Map([["a.md", "remote-a"]]));
  await a.engine.push("a.md", utf8("remote-a"), 1);
  a.files.delete("a.md");
  a.files.set("b.md", "remote-a");
  await a.engine.change({ kind: "rename", from: "a.md", to: "b.md" });
  const b = await device(remote, session, new Map([["b.md", "local-b"]]));
  const report = await b.engine.pull();
  expect(report.conflicts).toHaveLength(1);
  const inbox = b.state.getConflicts();
  expect(inbox).toHaveLength(1);
  expect(inbox[0].kind).toBe("edit");
  expect(b.files.get("b.md")).toBe("local-b");
  const loaded = await loadConflict(b.engine, inbox[0]);
  expect(loaded.otherText).toBe("remote-a");
  a.state.close();
  b.state.close();
});
test("concurrent local row merges remote put chain against the chain head base without intermediate downloads", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const base = "one\ntwo\nthree\n";
  const a = await device(remote, session, new Map([["x.md", base]]));
  await a.engine.push("x.md", utf8(base), 1);
  const b = await device(remote, session);
  await b.engine.pull();
  expect(b.files.get("x.md")).toBe(base);
  b.files.set("x.md", `${base}local\n`);
  await b.engine.push("x.md", utf8(`${base}local\n`), 2);
  const mid = "ONE\ntwo\nthree\n";
  await a.engine.push("x.md", utf8(mid), 3);
  const final = "ONE\nTWO\nthree\n";
  await a.engine.push("x.md", utf8(final), 4);
  remote.calls.length = 0;
  const report = await b.engine.pull();
  expect(report.conflicts).toEqual([]);
  expect(report.merged).toEqual(["x.md"]);
  expect(b.state.getConflicts()).toEqual([]);
  expect(b.files.get("x.md")).toBe("ONE\nTWO\nthree\nlocal\n");
  const finalBlob = b.state.files.get("x.md")?.blob;
  if (finalBlob?.kind !== "single") throw new Error("Missing final blob");
  const blobGets = remote.calls
    .filter(
      (call) => call.method === "get" && call.key.startsWith("wugan/blobs/")
    )
    .map((call) => call.key);
  expect(blobGets).toEqual([blobKey(finalBlob.blobId)]);
  a.state.close();
  b.state.close();
});
test("delete target then rename overwrites baseline target without false conflict", async () => {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const a = await device(remote, session, new Map([["a.md", "a-content"]]));
  await a.engine.push("a.md", utf8("a-content"), 1);
  a.files.set("b.md", "b-content");
  await a.engine.push("b.md", utf8("b-content"), 2);
  const b = await device(remote, session);
  await b.engine.pull();
  expect(b.files.get("a.md")).toBe("a-content");
  expect(b.files.get("b.md")).toBe("b-content");
  a.files.delete("b.md");
  await a.engine.change({ kind: "delete", path: "b.md" });
  a.files.delete("a.md");
  a.files.set("b.md", "a-content");
  await a.engine.change({ kind: "rename", from: "a.md", to: "b.md" });
  const report = await b.engine.pull();
  expect(report.conflicts).toEqual([]);
  expect(report.merged).toEqual([]);
  expect(b.state.getConflicts()).toEqual([]);
  expect([...b.files.entries()]).toEqual([["b.md", "a-content"]]);
  expect([...b.state.files.keys()]).toEqual(["b.md"]);
  a.state.close();
  b.state.close();
});
const version = (
  deviceId: string,
  plainSha256: string,
  seq?: number
): ConflictEntry["current"] => ({
  deviceId,
  ...(seq === undefined ? {} : { seq }),
  createdAtMs: 1,
  plainSha256,
  plainSize: 1,
});
const conflict = (
  id: string,
  mode: ConflictEntry["mode"],
  current: ConflictEntry["current"],
  other: ConflictEntry["other"]
): ConflictEntry => ({
  id,
  path: "note.md",
  kind: "edit",
  mode,
  current,
  other,
  detectedAtMs: 1,
});
test("supersededConflicts resolves converged snapshots and causally covered local-held entries", () => {
  const c = {
    deviceId: "c",
    seq: 1,
    seen: { a: 2 },
  } as unknown as Commit;
  const converged = conflict(
    "converged",
    "converged",
    version("local", "disk-hash"),
    version("a", "remote-hash", 2)
  );
  expect(supersededConflicts([converged], "note.md", c, "disk-hash")).toEqual([
    "converged",
  ]);
  expect(
    supersededConflicts([converged], "note.md", c, "different-hash")
  ).toEqual([]);
  const convergedOther = conflict(
    "converged-other",
    "converged",
    version("c", "remote-hash", 1),
    version("local", "disk-hash")
  );
  expect(
    supersededConflicts([convergedOther], "note.md", c, "disk-hash")
  ).toEqual(["converged-other"]);
  const covered = conflict(
    "covered",
    "local-held",
    version("local", "local-hash"),
    version("a", "remote-hash", 2)
  );
  expect(supersededConflicts([covered], "note.md", c, "local-hash")).toEqual([
    "covered",
  ]);
  const concurrent = conflict(
    "concurrent",
    "local-held",
    version("local", "local-hash"),
    version("a", "remote-hash", 3)
  );
  expect(supersededConflicts([concurrent], "note.md", c, "local-hash")).toEqual(
    []
  );
});
const blob = (id: string): BlobRef => ({
  kind: "single",
  blobId: id,
  plainSha256: id,
  plainSize: 1,
  cipherSize: 35,
});
const commit = (
  deviceId: string,
  seq: number,
  seen: Record<string, number>,
  ops: Op[]
) => ({ deviceId, seq, seen, createdAtMs: seq, ops }) as unknown as Commit;
test("foldCommits keeps concurrent branches and drops effects covered by later commits", () => {
  const c1 = commit("a", 1, {}, [
    { kind: "put", path: "x.md", blob: blob("a1"), mtimeMs: 1 },
  ]);
  const c2 = commit("b", 1, {}, [
    { kind: "put", path: "x.md", blob: blob("b1"), mtimeMs: 2 },
  ]);
  const concurrent = foldCommits([c1, c2], new Map());
  expect(concurrent.get(c1)).toEqual(c1.ops);
  expect(concurrent.get(c2)).toEqual(c2.ops);
  const c3 = commit("c", 1, { a: 1, b: 1 }, [
    { kind: "put", path: "x.md", blob: blob("c1"), mtimeMs: 3 },
  ]);
  const merged = foldCommits([c1, c2, c3], new Map());
  expect(merged.get(c1)).toEqual([]);
  expect(merged.get(c2)).toEqual([]);
  expect(merged.get(c3)).toEqual(c3.ops);
});
test("foldCommits carries the chain head base through overwritten puts", () => {
  const c1 = commit("a", 1, {}, [
    { kind: "put", path: "x.md", blob: blob("v1"), mtimeMs: 1 },
  ]);
  const c2 = commit("a", 2, { a: 1 }, [
    {
      kind: "put",
      path: "x.md",
      blob: blob("v2"),
      mtimeMs: 2,
      baseBlob: blob("v1"),
    },
  ]);
  const c3 = commit("a", 3, { a: 2 }, [
    {
      kind: "put",
      path: "x.md",
      blob: blob("v3"),
      mtimeMs: 3,
      baseBlob: blob("v2"),
    },
  ]);
  const folded = foldCommits([c1, c2, c3], new Map());
  expect(folded.get(c1)).toEqual([]);
  expect(folded.get(c2)).toEqual([]);
  expect(folded.get(c3)).toEqual([
    {
      kind: "put",
      path: "x.md",
      blob: blob("v3"),
      mtimeMs: 3,
      baseBlob: blob("v1"),
    },
  ]);
});
test("foldCommits keeps concurrent rename branches independent", () => {
  const a1 = commit("a", 1, {}, [
    { kind: "put", path: "x.md", blob: blob("a1"), mtimeMs: 1 },
  ]);
  const b1 = commit("b", 1, {}, [
    { kind: "put", path: "x.md", blob: blob("b1"), mtimeMs: 1 },
  ]);
  const a2 = commit("a", 2, { a: 1 }, [
    { kind: "rename", from: "x.md", to: "y.md", baseBlob: blob("a1") },
  ]);
  const folded = foldCommits([a1, b1, a2], new Map());
  expect(folded.get(a1)).toEqual([]);
  expect(folded.get(b1)).toEqual(b1.ops);
  expect(folded.get(a2)).toEqual([
    { kind: "put", path: "y.md", blob: blob("a1"), mtimeMs: 1 },
  ]);
});
test("foldCommits does not pass through an unknown rename over later coverage", () => {
  const c1 = commit("a", 1, {}, [{ kind: "rename", from: "x.md", to: "y.md" }]);
  const c2 = commit("a", 2, { a: 1 }, [
    { kind: "put", path: "y.md", blob: blob("y1"), mtimeMs: 2 },
  ]);
  const folded = foldCommits([c1, c2], new Map());
  expect(folded.get(c1)).toEqual([]);
  expect(folded.get(c2)).toEqual(c2.ops);
});
test("orderCommits sorts by causality and rejects missing dependencies", () => {
  const a = commit("a", 1, {}, []);
  const b = commit("b", 1, { a: 1 }, []);
  expect(orderCommits([b, a], {})).toEqual([a, b]);
  const missing = commit("b", 2, { a: 5 }, []);
  expect(() => orderCommits([missing], {})).toThrow(
    "Missing causal dependency"
  );
});
