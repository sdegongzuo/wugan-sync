import { afterAll, expect, it, vi } from "vitest";

const kdfMock = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../src/crypto/pbkdf2", async () => {
  const { createFastPbkdf2Mock } = await import("./helpers/fast-kdf");
  return createFastPbkdf2Mock(kdfMock);
});
afterAll(() => {
  expect(kdfMock.calls).toBeGreaterThan(0);
});

import { decode, sha256, utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { buildAdmissionRow, verifyAdmissionBytes } from "../src/sync/admission";
import { readAdmission } from "../src/sync/admission-io";
import { type Disk, SyncEngine } from "../src/sync/engine";
import { joinEpoch } from "../src/sync/engine-join";
import { initFreshEpochDevice } from "../src/sync/epoch-fresh-init";
import { admissionKeyFor } from "../src/sync/epoch-ns";
import { unlockVaultV2 } from "../src/sync/vault-v2";
import {
  activateCutover,
  memDisk,
  openFreshE2Device,
  setupE1Vault,
} from "./epoch-round2-helpers";

const path = "doc.md";
type Device = Awaited<ReturnType<typeof setupE1Vault>>;
type Cut = Awaited<ReturnType<typeof activateCutover>>;
const pw = (n: number) => "round-eight-" + n;
async function reopen(st: StateStore) {
  const id = st.vaultAppId;
  st.close();
  return StateStore.open(id);
}
async function enter(
  v: Device,
  st: StateStore,
  disk: Device["disk"],
  cut: Cut,
  n: number
) {
  const { session } = await unlockVaultV2({
    remote: v.remote,
    state: st,
    password: pw(n),
    recoveryCard: cut.finalCardJson,
  });
  const engine = await SyncEngine.open(
    v.remote,
    st,
    session,
    disk as unknown as Disk,
    false
  );
  return {
    engine,
    password: pw(n),
    secretKeyEncoded: cut.skE,
    confirmDeletes: true,
  };
}
async function edit(v: Pick<Device, "engine" | "disk">, value: string) {
  const data = utf8(value);
  v.disk.files.set(path, { data, mtimeMs: 10 });
  await v.engine.push(path, data, 10);
}
async function next(v: Device, cut: Cut, n: number, value?: string) {
  const clean = await openFreshE2Device(v.remote, cut.finalCardJson, pw(n));
  if (value !== undefined) await edit(clean, value);
  else {
    clean.disk.files.delete(path);
    await clean.engine.change({ kind: "delete", path });
  }
  return activateCutover(
    { ...clean, remote: v.remote, password: pw(n) },
    pw(n + 1)
  );
}
async function count(engine: SyncEngine) {
  const { state } = await readAdmission(engine, { full: true });
  return Object.values(state.admittedSeq).reduce((a, b) => a + b, 0);
}
it.each([
  "before",
  "after",
  "same",
  "before-modify",
  "after-modify",
  "before-delete",
  "after-delete",
])(
  "fresh uncertain %s",
  async (stage) => {
    const v = await setupE1Vault();
    await edit(v, "B");
    const cut = await activateCutover(v, pw(2));
    const disk = memDisk();
    const st = await StateStore.open(crypto.randomUUID());
    const e2 = await enter(v, st, disk, cut, 2);
    const apply = disk.apply.bind(disk);
    disk.apply = async (...args) => {
      if (!stage.startsWith("before")) await apply(...args);
      throw Error("power");
    };
    await expect(
      initFreshEpochDevice({
        engine: e2.engine,
        verifyLocalDiskEmpty: async () => true,
      })
    ).rejects.toThrow("power");
    disk.apply = apply;
    disk.files.set(path, { data: utf8("C"), mtimeMs: 20 });
    const reopened = await reopen(st);
    const remote = stage.endsWith("delete")
      ? undefined
      : stage.endsWith("modify")
        ? "D"
        : "B";
    const target =
      stage === "same"
        ? await enter(v, reopened, disk, cut, 2)
        : await enter(v, reopened, disk, await next(v, cut, 2, remote), 3);
    const before = await count(target.engine);
    await joinEpoch(
      stage === "same" ? target : { ...target, priorSession: e2.engine.session }
    );
    expect(await count(target.engine)).toBe(before);
    expect(decode(disk.files.get(path)!.data)).toBe("C");
    expect(reopened.files.get(path)?.blob.plainSha256).toBe(
      remote && (await sha256(utf8(remote)))
    );
    if (remote)
      expect(reopened.getConflicts().some((c) => c.path === path)).toBe(true);
    else {
      const rec = reopened.getRetainedUnrecovered().find((r) => r.path === path);
      expect(rec).toBeTruthy();
      expect(decode((await reopened.readRetainedBytes(rec!, "inline"))!)).toBe(
        "C"
      );
    }
  },
  180000
);

it.each(["before", "after"])(
  "fresh rename %s",
  async (stage) => {
    const v = await setupE1Vault();
    await edit(v, "B");
    const cut = await activateCutover(v, pw(2));
    const other = await openFreshE2Device(v.remote, cut.finalCardJson, pw(2));
    const to = "renamed.md";
    const op = { kind: "rename" as const, from: path, to };
    await other.disk.apply(op);
    await other.engine.change(op);
    const disk = memDisk();
    const st = await StateStore.open(crypto.randomUUID());
    const e2 = await enter(v, st, disk, cut, 2);
    const apply = disk.apply.bind(disk);
    disk.apply = async (...args) => {
      if (args[0].kind !== "rename") return apply(...args);
      if (stage === "after") await apply(...args);
      throw Error("power");
    };
    await expect(
      initFreshEpochDevice({
        engine: e2.engine,
        verifyLocalDiskEmpty: async () => true,
      })
    ).rejects.toThrow("power");
    disk.apply = apply;
    const reopened = await reopen(st);
    const newer = await activateCutover(
      { ...other, remote: v.remote, password: pw(2) },
      pw(3)
    );
    const target = await enter(v, reopened, disk, newer, 3);
    const before = await count(target.engine);
    await joinEpoch({ ...target, priorSession: e2.engine.session });
    expect(await count(target.engine)).toBe(before);
    expect(disk.files.has(path)).toBe(false);
    expect(decode(disk.files.get(to)!.data)).toBe("B");
  },
  180000
);

it.each([
  ["delete", "baseline"],
  ["modify", "baseline"],
  ["edit", "baseline"],
  ["delete", "first"],
  ["modify", "first"],
  ["edit", "first"],
  ["resume", "first"],
  ["empty", "first"],
])(
  "fresh %s %s",
  async (action, stage) => {
    const v = await setupE1Vault();
    await edit(v, action === "empty" ? "" : "B");
    const cut = await activateCutover(v, pw(2));
    const disk = memDisk();
    const st = await StateStore.open(crypto.randomUUID());
    const e2 = await enter(v, st, disk, cut, 2);
    const commit = st.commit.bind(st);
    const apply = disk.apply.bind(disk);
    disk.apply = async (...args) => {
      await apply(...args);
      if (stage === "first") throw Error("power");
    };
    st.commit = async (batch) => {
      if (batch.metaPut?.appliedRootSha256) throw Error("power");
      return commit(batch);
    };
    await expect(
      initFreshEpochDevice({
        engine: e2.engine,
        verifyLocalDiskEmpty: async () => disk.files.size === 0,
      })
    ).rejects.toThrow("power");
    expect(decode(disk.files.get(path)!.data)).toBe(
      action === "empty" ? "" : "B"
    );
    disk.apply = apply;
    expect(st.files.size).toBe(0);
    const reopened = await reopen(st);
    if (action === "resume") {
      const resumed = await enter(v, reopened, disk, cut, 2);
      const before = await count(resumed.engine);
      await initFreshEpochDevice({
        engine: resumed.engine,
        verifyLocalDiskEmpty: async () => false,
      });
      expect(reopened.files.get(path)?.blob.plainSha256).toBe(
        await sha256(utf8("B"))
      );
      expect(await count(resumed.engine)).toBe(before);
      return;
    }
    if (action === "edit")
      disk.files.set(path, { data: utf8("C"), mtimeMs: 20 });
    const e3 = await enter(
      v,
      reopened,
      disk,
      await next(v, cut, 2, action === "modify" ? "D" : undefined),
      3
    );
    const before = await count(e3.engine);
    await joinEpoch({ ...e3, priorSession: e2.engine.session });
    const result = disk.files.get(path)?.data;
    const delta = (await count(e3.engine)) - before;
    console.log(action, result && decode(result), delta);
    const editFirst = action === "edit" && stage === "first";
    expect(result && decode(result)).toBe(
      action === "edit" ? "C" : action === "modify" ? "D" : undefined
    );
    if (editFirst) {
      expect(reopened.files.get(path)).toBeUndefined();
      const rec = reopened.getRetainedUnrecovered().find((r) => r.path === path);
      expect(rec).toBeTruthy();
      expect(decode((await reopened.readRetainedBytes(rec!, "inline"))!)).toBe(
        "C"
      );
    } else {
      expect(reopened.files.get(path)?.blob.plainSha256).toBe(
        result && (await sha256(result))
      );
    }
    expect(delta).toBe(editFirst ? 0 : action === "edit" ? 1 : 0);
  },
  180000
);

import { readEpochJoinTx } from "../src/sync/engine-join";
import { EPOCH_SUPERSEDED_JOIN_BOX_META_KEY } from "../src/sync/epoch-join-guard";

it("two supersessions", async () => {
  const { v, cut } = await pending(false);
  const get = v.remote.get.bind(v.remote);
  v.disk.files.set(path, { data: utf8("C"), mtimeMs: 30 });
  let st = v.st;
  let current = cut;
  let prior = v.session;
  let original = "";
  for (const n of [2, 3, 4]) {
    const entry = await enter(v, st, v.disk, current, n);
    if (n === 4) {
      const before = await count(entry.engine);
      await joinEpoch({ ...entry, priorSession: prior });
      expect((await count(entry.engine)) - before).toBe(1);
      break;
    }
    const install = st.commitEpochJoin.bind(st);
    if (n === 3) {
      st.commitEpochJoin = async () => {
        throw Error("before-install");
      };
      await expect(
        joinEpoch({ ...entry, priorSession: prior })
      ).rejects.toThrow("before-install");
      const old = await readEpochJoinTx({
        state: st,
        password: pw(2),
        secretKeyEncoded: cut.skE,
      });
      expect(old?.txId).toBe(original);
    }
    st.commitEpochJoin = async (args) => {
      await install(args);
      throw Error("power");
    };
    await expect(joinEpoch({ ...entry, priorSession: prior })).rejects.toThrow(
      "power"
    );
    expect(await st.outbox()).toHaveLength(0);
    st = await reopen(st);
    const tx = await readEpochJoinTx({ ...entry, state: st });
    if (n === 2) {
      original = tx!.txId;
      const b = tx!.retainedExtra?.find(
        (r) => r.sourceKind === "unpublishedOutbox-blob"
      );
      expect(atob(b!.inlineBytesBase64!)).toBe("B");
    }
    if (n === 2)
      v.remote.get = async (...args) =>
        args[0].startsWith("wugan/blobs/") ? null : get(...args);
    prior = entry.engine.session;
    current = await next(v, current, n, "A");
  }
  st = await reopen(st);
  const recovered = await readEpochJoinTx({
    state: st,
    password: pw(2),
    secretKeyEncoded: cut.skE,
    archivedTxId: original,
  });
  const b = recovered!.retainedExtra!.find(
    (r) => r.sourceKind === "unpublishedOutbox-blob"
  )!;
  expect(await sha256(utf8(atob(b.inlineBytesBase64!)))).toBe(
    await sha256(utf8("B"))
  );
  const archive = await st.getMeta(EPOCH_SUPERSEDED_JOIN_BOX_META_KEY);
  console.log("archive", original, JSON.stringify(archive).includes(original));
  expect(JSON.stringify(archive)).toContain(original);
  expect(decode(v.disk.files.get(path)!.data)).toBe("C");
}, 240000);

async function pending(admitted: boolean) {
  const v = await setupE1Vault();
  await edit(v, "A");
  const key = admissionKeyFor();
  const prefix = new Uint8Array((await v.remote.get(key))!.body);
  const commit = v.st.commit.bind(v.st);
  const append = v.remote.appendObject.bind(v.remote);
  v.st.commit = async (batch) => {
    if (admitted && batch.removeOutbox?.length && batch.seen)
      throw Error("power");
    return commit(batch);
  };
  v.remote.appendObject = async (...args) => {
    if (!admitted && args[0] === key) throw Error("power");
    return append(...args);
  };
  await expect(edit(v, "B")).rejects.toThrow();
  v.st.commit = commit;
  v.remote.appendObject = append;
  expect(await v.st.outbox()).toHaveLength(1);
  const st = await StateStore.open(crypto.randomUUID());
  await st.commit({ vaultId: v.session.vaultId });
  const disk = memDisk();
  const engine = await SyncEngine.open(
    v.remote,
    st,
    v.session,
    disk as unknown as Disk,
    false
  );
  await engine.pull();
  const cut = await activateCutover({ ...v, st, disk, engine }, pw(2));
  return { v, cut, key, prefix };
}
it.each(["rollback", "same-frontier"])(
  "alternate freeze %s",
  async (mode) => {
    const { v, cut, key, prefix } = await pending(true);
    const e2 = await enter(v, v.st, v.disk, cut, 2);
    const clean = await openFreshE2Device(v.remote, cut.finalCardJson, pw(2));
    clean.disk.files.delete(path);
    await clean.engine.change({ kind: "delete", path });
    const auth = v.session.authKey!;
    const lines = await verifyAdmissionBytes(
      new Uint8Array((await v.remote.get(key))!.body),
      auth
    );
    let bytes = prefix;
    const oldRow = (await v.st.outbox())[0];
    for (const { row } of lines.filter(
      (l) =>
        l.row.type === "freeze" ||
        l.row.type === "commit-intent" ||
        (mode === "same-frontier" &&
          l.row.type === "admit" &&
          l.row.seq === oldRow.seq)
    )) {
      const {
        mac: _mac,
        prevLineSha256: _prev,
        v: _version,
        epoch,
        epochId,
        opId,
        ts,
        ...fields
      } = row;
      const previous = await verifyAdmissionBytes(bytes, auth);
      const { bytes: line } = await buildAdmissionRow(
        auth,
        previous[previous.length - 1].lineSha256,
        row.type === "admit"
          ? { ...fields, commitSha256: "f".repeat(64) }
          : fields,
        { epoch, epochId, opId, ts }
      );
      bytes = new Uint8Array([...bytes, ...line]);
    }
    await verifyAdmissionBytes(bytes, auth);
    await v.remote.put(key, bytes.buffer, "application/x-ndjson");
    const before = await count(e2.engine);
    const error = await joinEpoch({ ...e2, priorSession: v.session }).catch(
      (e) => e
    );
    console.log("alternate", error, (await count(e2.engine)) - before);
    expect(error).toBeInstanceOf(Error);
    expect(await count(e2.engine)).toBe(before);
    expect(await v.st.outbox()).toEqual([oldRow]);
  },
  180000
);
it.each(["valid", "missing", "wrong-root"])(
  "E1 to E3 direct successor %s",
  async (mode) => {
    const { v, cut } = await pending(true);
    const third = await next(v, cut, 2);
    const st = await reopen(v.st);
    const target = await enter(v, st, v.disk, third, 3);
    const get = v.remote.get.bind(v.remote);
    const key = cut.act.session.rootRecordKey;
    const before = await count(target.engine);
    v.remote.get = async (...args) => {
      if (args[0] === key && mode !== "valid")
        return mode === "missing"
          ? null
          : get(third.act.session.rootRecordKey!);
      return get(...args);
    };
    const join = joinEpoch({ ...target, priorSession: v.session });
    if (mode === "valid") {
      await expect(join).resolves.toMatchObject({ status: "completed" });
      expect(st.files.has(path)).toBe(false);
      expect(v.disk.files.has(path)).toBe(false);
      expect(await st.outbox()).toHaveLength(0);
    } else {
      await expect(join).rejects.toThrow();
      expect(await st.outbox()).toHaveLength(1);
      expect(decode(v.disk.files.get(path)!.data)).toBe("B");
    }
    expect(await count(target.engine)).toBe(before);
  },
  180000
);
