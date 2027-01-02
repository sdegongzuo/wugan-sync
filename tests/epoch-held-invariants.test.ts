import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { decode, sha256, utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { buildAdmissionRow, verifyAdmissionBytes } from "../src/sync/admission";
import { readAdmission } from "../src/sync/admission-io";
import {
  clearRetainedArchiveRecords,
  decodeBytesBase64,
  encodeBytesBase64,
  resolveRetainedHeld,
} from "../src/sync/conflicts";
import { Cycle } from "../src/sync/cycle";
import { type Disk, SyncEngine } from "../src/sync/engine";
import { joinEpoch, readEpochJoinTx } from "../src/sync/engine-join";
import {
  buildEpochCutoverRoot,
  confirmEpochCutoverFinalCard,
  enterEpochCutoverCommitting,
  freezeEpochCutover,
  prepareEpochCutover,
  sendEpochCutoverActivation,
} from "../src/sync/epoch-cutover";
import { initFreshEpochDevice } from "../src/sync/epoch-fresh-init";
import {
  EPOCH_SUPERSEDED_JOIN_BOX_META_KEY,
  getRetainedUnrecoveredPaths,
  RETAINED_UNRECOVERED_META_KEY,
  type RetainedUnrecoveredRecord,
  retainedConfirmationFor,
} from "../src/sync/epoch-join-guard";
import { admissionKeyFor } from "../src/sync/epoch-ns";
import { snapshotBlockReason } from "../src/sync/snapshot-manager";
import { unlockVaultV2 } from "../src/sync/vault-v2";
import { Controller } from "../src/ui/controller";
import { publicSettings } from "../src/ui/settings";
import {
  type StatusActions,
  StatusPanel,
  type StatusSnapshot,
} from "../src/ui/status-modal";
import {
  activateCutover,
  memDisk,
  openFreshE2Device,
  setupE1Vault,
} from "./epoch-round2-helpers";

const kdfMock = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../src/crypto/pbkdf2", async () => {
  const { createFastPbkdf2Mock } = await import("./helpers/fast-kdf");
  return createFastPbkdf2Mock(kdfMock);
});
afterAll(() => {
  expect(kdfMock.calls).toBeGreaterThan(0);
});

const h = vi.hoisted(() => ({
  controls: [] as Array<Record<string, unknown>>,
  modals: [] as Array<{
    contentEl: {
      allText: () => string;
      textContent: string;
      children: unknown[];
    };
    title: string;
  }>,
  notices: [] as string[],
  FakeEl: undefined as unknown as new () => {
    allText: () => string;
    textContent: string;
    children: unknown[];
  },
}));

vi.mock("obsidian", async () => {
  const { FakeEl } = await import("./helpers/obsidian-dom");
  class ModalEl extends FakeEl {
    override createEl(
      tag: string,
      opts?: { text?: string; cls?: string; attr?: Record<string, string> }
    ) {
      const c = new ModalEl(tag);
      if (opts?.text !== undefined) c.textContent = String(opts.text);
      if (opts?.cls) c.addClass(opts.cls);
      if (opts?.attr) {
        for (const [k, v] of Object.entries(opts.attr)) c.setAttribute(k, v);
      }
      this.children.push(c);
      return c;
    }
    override createDiv(opts?: {
      text?: string;
      cls?: string;
      attr?: Record<string, string>;
    }) {
      return this.createEl("div", opts);
    }
    override createSpan(opts?: {
      text?: string;
      cls?: string;
      attr?: Record<string, string>;
    }) {
      return this.createEl("span", opts);
    }
    toggleClass() {}
    allText(): string {
      if (!this.isConnected) return "";
      let s = this.textContent;
      for (const c of this.children) {
        if (!c.isConnected) continue;
        s += "\n" + (c instanceof ModalEl ? c.allText() : c.textContent);
      }
      return s;
    }
  }
  h.FakeEl = ModalEl;
  class FakeModalBase {
    contentEl = new ModalEl();
    title = "";
    constructor(_app?: unknown) {}
    setTitle(t: string) {
      this.title = t;
    }
    open() {
      (this as unknown as { onOpen?: () => void }).onOpen?.();
      h.modals.push(this as unknown as { contentEl: ModalEl; title: string });
    }
    close() {
      (this as unknown as { onClose?: () => void }).onClose?.();
    }
    onOpen() {}
    onClose() {}
  }
  class Notice {
    constructor(message?: unknown) {
      h.notices.push(String(message ?? ""));
    }
  }
  class Setting {
    settingEl = new ModalEl();
    name = "";
    desc = "";
    constructor(_el?: unknown) {}
    setName(n: string) {
      this.name = String(n);
      return this;
    }
    setDesc(d?: unknown) {
      this.desc = String(d ?? "");
      return this;
    }
    setHeading() {
      return this;
    }
    addButton(cb: (b: unknown) => void) {
      let label = "";
      let disabled = false;
      let click = () => {};
      const rec: Record<string, unknown> = {
        kind: "button",
        name: this.name,
        desc: this.desc,
        label,
        disabled,
        click: () => click(),
      };
      const btn = {
        buttonEl: new ModalEl(),
        setButtonText(v: string) {
          label = String(v);
          rec.label = label;
          return btn;
        },
        setCta() {
          return btn;
        },
        setWarning() {
          rec.warning = true;
          return btn;
        },
        setDisabled(d: boolean) {
          disabled = !!d;
          rec.disabled = disabled;
          return btn;
        },
        onClick(fn: () => void) {
          click = fn;
          return btn;
        },
        setTooltip() {
          return btn;
        },
      };
      h.controls.push(rec);
      cb(btn);
      return this;
    }
    addExtraButton() {
      return this;
    }
  }
  return {
    ItemView: class {},
    Modal: FakeModalBase,
    Notice,
    Platform: {
      isDesktop: false,
      isMobile: false,
      isWin: true,
      isMacOS: false,
      isLinux: false,
      isIosApp: false,
      isAndroidApp: false,
    },
    Plugin: class {},
    TFile: class {},
    PluginSettingTab: class {},
    Setting,
    requestUrl: async () => {
      throw new Error("network disabled in test");
    },
  };
});
describe("第 8 轮持久 held 不变量（原 round8）", () => {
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
        stage === "same"
          ? target
          : { ...target, priorSession: e2.engine.session }
      );
      expect(await count(target.engine)).toBe(before);
      expect(decode(disk.files.get(path)!.data)).toBe("C");
      expect(reopened.files.get(path)?.blob.plainSha256).toBe(
        remote && (await sha256(utf8(remote)))
      );
      if (remote)
        expect(reopened.getConflicts().some((c) => c.path === path)).toBe(true);
      else {
        const rec = reopened
          .getRetainedUnrecovered()
          .find((r) => r.path === path);
        expect(rec).toBeTruthy();
        expect(
          decode((await reopened.readRetainedBytes(rec!, "inline"))!)
        ).toBe("C");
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
        const rec = reopened
          .getRetainedUnrecovered()
          .find((r) => r.path === path);
        expect(rec).toBeTruthy();
        expect(
          decode((await reopened.readRetainedBytes(rec!, "inline"))!)
        ).toBe("C");
      } else {
        expect(reopened.files.get(path)?.blob.plainSha256).toBe(
          result && (await sha256(result))
        );
      }
      expect(delta).toBe(editFirst ? 0 : action === "edit" ? 1 : 0);
    },
    180000
  );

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
      await expect(
        joinEpoch({ ...entry, priorSession: prior })
      ).rejects.toThrow("power");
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
    console.log(
      "archive",
      original,
      JSON.stringify(archive).includes(original)
    );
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
});

describe("第 9 轮持久 held 与物化未知（原 round9）", () => {
  const P = "doc.md";
  type Device = Awaited<ReturnType<typeof setupE1Vault>>;
  type Cut = Awaited<ReturnType<typeof activateCutover>>;
  type Session = Device["session"];
  type Pw = (n: number) => string;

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
    pw: Pw,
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
    return { engine, session, password: pw(n), secretKeyEncoded: cut.skE };
  }

  async function editP(
    engine: SyncEngine,
    disk: Device["disk"],
    value: string
  ) {
    const data = utf8(value);
    disk.files.set(P, { data, mtimeMs: 10 });
    await engine.push(P, data, 10);
  }

  async function cutoverDevice(v: Device, label: string) {
    const st = await StateStore.open(`r9-cdev-${label}-${crypto.randomUUID()}`);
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
    return {
      remote: v.remote,
      st,
      session: v.session,
      engine,
      disk,
      password: v.password,
    };
  }

  async function count(engine: SyncEngine) {
    const { state } = await readAdmission(engine, { full: true });
    return Object.values(state.admittedSeq).reduce((a, b) => a + b, 0);
  }

  async function crashJoin(opts: {
    v: Device;
    st: StateStore;
    disk: Device["disk"];
    cut: Cut;
    pw: Pw;
    epoch: number;
    priorSession: Session;
    mode: "before" | "after";
  }) {
    const entry = await enter(
      opts.v,
      opts.st,
      opts.disk,
      opts.cut,
      opts.pw,
      opts.epoch
    );
    const { st, disk } = opts;
    const origApply = disk.apply;
    const origWrite = st.writeEpochJoinBoxMarker;
    let applied = false;
    let crashed = false;
    disk.apply = async (op, content) => {
      if ((op.kind === "put" || op.kind === "delete") && op.path === P) {
        if (opts.mode === "before") throw new Error("power-before-apply");
        await origApply.call(disk, op, content);
        applied = true;
        return;
      }
      return origApply.call(disk, op, content);
    };
    if (opts.mode === "after") {
      st.writeEpochJoinBoxMarker = async (args) => {
        if (applied && !crashed) {
          crashed = true;
          throw new Error("power-after-apply");
        }
        return origWrite.call(st, args);
      };
    }
    try {
      await expect(
        joinEpoch({
          engine: entry.engine,
          password: opts.pw(opts.epoch),
          secretKeyEncoded: opts.cut.skE,
          priorSession: opts.priorSession,
          confirmDeletes: true,
        })
      ).rejects.toThrow(
        opts.mode === "before" ? "power-before-apply" : "power-after-apply"
      );
    } finally {
      disk.apply = origApply;
      st.writeEpochJoinBoxMarker = origWrite;
    }
    return entry;
  }

  async function retainedRecord(st: StateStore) {
    return st.getRetainedUnrecovered().find((r) => r.path === P);
  }

  async function resumeSameOrCross(opts: {
    v: Device;
    reopened: StateStore;
    disk: Device["disk"];
    cut: Cut;
    pw: Pw;
    crashed: { session: Session };
    priorSessionForSame: Session;
    recovery: "same" | "cross";
  }) {
    if (opts.recovery === "same") {
      const target = await enter(
        opts.v,
        opts.reopened,
        opts.disk,
        opts.cut,
        opts.pw,
        2
      );
      return {
        target,
        cut: opts.cut,
        epoch: 2,
        priorSession: opts.priorSessionForSame,
      };
    }
    const clean = await openFreshE2Device(
      opts.v.remote,
      opts.cut.finalCardJson,
      opts.pw(2)
    );
    const cut3 = await activateCutover(
      { ...clean, remote: opts.v.remote, password: opts.pw(2) },
      opts.pw(3)
    );
    const target = await enter(
      opts.v,
      opts.reopened,
      opts.disk,
      cut3,
      opts.pw,
      3
    );
    return { target, cut: cut3, epoch: 3, priorSession: opts.crashed.session };
  }

  async function expectUnknownHeld(opts: {
    st: StateStore;
    disk: Device["disk"];
    action: "edit" | "delete";
    engine: SyncEngine;
    before: number;
    conflict?: boolean;
  }) {
    expect(await count(opts.engine)).toBe(opts.before);
    expect((await getRetainedUnrecoveredPaths(opts.st)).has(P)).toBe(true);
    const rec = await retainedRecord(opts.st);
    expect(rec?.sourceKind).toBe("uncertain-materialization");
    if (opts.action === "edit") {
      expect(rec?.deleted).toBeUndefined();
      expect(decode((await opts.st.readRetainedBytes(rec!, "inline"))!)).toBe(
        "C"
      );
      expect(decode((await opts.disk.read(P))!.data)).toBe("C");
      expect(
        opts.st
          .getConflicts()
          .some((c) => c.path === P && c.mode === "local-held")
      ).toBe(opts.conflict ?? true);
    } else {
      expect(rec?.deleted).toBe(true);
      expect(rec?.inlineBytesBase64).toBeUndefined();
      expect(rec?.inlineBytesKey).toBeUndefined();
      expect(await opts.disk.read(P)).toBeNull();
      expect(
        opts.st
          .getConflicts()
          .some((c) => c.path === P && c.mode === "local-held")
      ).toBe(false);
    }
  }

  async function setupFreshUnknown(
    tag: string,
    pw: Pw,
    e3Remote: "delete" | "modify"
  ) {
    const v = await setupE1Vault();
    await editP(v.engine, v.disk, "B");
    const cut2 = await activateCutover(v, pw(2));
    const disk = memDisk();
    const st = await StateStore.open(`r9-fresh-${tag}-${crypto.randomUUID()}`);
    const e2 = await enter(v, st, disk, cut2, pw, 2);
    const origApply = disk.apply;
    disk.apply = async (op, content) => {
      if (op.kind === "put" && op.path === P) throw Error("power-fresh");
      return origApply.call(disk, op, content);
    };
    await expect(
      initFreshEpochDevice({
        engine: e2.engine,
        verifyLocalDiskEmpty: async () => true,
      })
    ).rejects.toThrow("power-fresh");
    disk.apply = origApply;
    disk.files.set(P, { data: utf8("C"), mtimeMs: 20 });
    const cleanE2 = await openFreshE2Device(
      v.remote,
      cut2.finalCardJson,
      pw(2)
    );
    if (e3Remote === "modify") await editP(cleanE2.engine, cleanE2.disk, "D");
    else {
      cleanE2.disk.files.delete(P);
      await cleanE2.engine.change({ kind: "delete", path: P });
    }
    const cut3 = await activateCutover(
      { ...cleanE2, remote: v.remote, password: pw(2) },
      pw(3)
    );
    const reopened = await reopen(st);
    const target = await enter(v, reopened, disk, cut3, pw, 3);
    const before = await count(target.engine);
    const result = await joinEpoch({
      engine: target.engine,
      password: pw(3),
      secretKeyEncoded: cut3.skE,
      priorSession: e2.engine.session,
      confirmDeletes: true,
    });
    expect(result.status).toBe("completed");
    await expectUnknownHeld({
      st: reopened,
      disk,
      action: "edit",
      engine: target.engine,
      before,
      conflict: e3Remote === "modify",
    });
    return {
      v,
      st: reopened,
      disk,
      engine: target.engine,
      cut: cut3,
      pw,
      epoch: 3,
    };
  }

  async function establishCleanHeld(
    tag: string,
    pw: Pw,
    action: "edit" | "delete"
  ) {
    const { v, cut } = await setupCleanAlign(tag, pw);
    await crashJoin({
      v,
      st: v.st,
      disk: v.disk,
      cut,
      pw,
      epoch: 2,
      priorSession: v.session,
      mode: "before",
    });
    if (action === "edit")
      v.disk.files.set(P, { data: utf8("C"), mtimeMs: 90 });
    else v.disk.files.delete(P);
    const reopened = await reopen(v.st);
    const target = await enter(v, reopened, v.disk, cut, pw, 2);
    const before = await count(target.engine);
    const result = await joinEpoch({
      engine: target.engine,
      password: pw(2),
      secretKeyEncoded: cut.skE,
      priorSession: v.session,
      confirmDeletes: true,
    });
    expect(result.status).toBe("completed");
    await expectUnknownHeld({
      st: reopened,
      disk: v.disk,
      action,
      engine: target.engine,
      before,
      conflict: action === "edit",
    });
    return {
      v,
      st: reopened,
      disk: v.disk,
      engine: target.engine,
      cut,
      pw,
      epoch: 2,
    };
  }

  async function expectResolvedCleared(st: StateStore) {
    expect((await getRetainedUnrecoveredPaths(st)).has(P)).toBe(false);
    expect(
      st.getConflicts().some((c) => c.path === P && c.mode === "local-held")
    ).toBe(false);
    expect(await st.getResolution()).toBeUndefined();
  }

  async function setupCleanAlign(
    tag: string,
    pw: Pw
  ): Promise<{ v: Device; cut: Cut }> {
    const v = await setupE1Vault();
    await editP(v.engine, v.disk, "A");
    const c = await cutoverDevice(v, `clean-${tag}`);
    await editP(c.engine, c.disk, "B");
    const cut = await activateCutover(c, pw(2));
    return { v, cut };
  }

  async function setupReplayMerge(
    tag: string,
    pw: Pw
  ): Promise<{ v: Device; cut: Cut }> {
    const v = await setupE1Vault();
    await editP(v.engine, v.disk, "line1\nline2\nline3\n");
    v.disk.files.set(P, {
      data: utf8("line1-local\nline2\nline3\n"),
      mtimeMs: 50,
    });
    const c = await cutoverDevice(v, `merge-${tag}`);
    await editP(c.engine, c.disk, "line1\nline2\nline3-remote\n");
    const cut = await activateCutover(c, pw(2));
    return { v, cut };
  }

  const matrix = [
    ["before", "edit", "same"],
    ["before", "edit", "cross"],
    ["before", "delete", "same"],
    ["before", "delete", "cross"],
    ["after", "edit", "same"],
    ["after", "edit", "cross"],
    ["after", "delete", "same"],
    ["after", "delete", "cross"],
  ] as const;

  describe("dot round9 物化未知与持久 held", () => {
    it.each(matrix)(
      "clean-align %s 断电 + 用户 %s + %s 纪元恢复",
      async (mode, action, recovery) => {
        const tag = `cl-${mode}-${action}-${recovery}`;
        const pw: Pw = (n) => `r9-${tag}-${n}`;
        const { v, cut } = await setupCleanAlign(tag, pw);
        const crashed = await crashJoin({
          v,
          st: v.st,
          disk: v.disk,
          cut,
          pw,
          epoch: 2,
          priorSession: v.session,
          mode,
        });
        const tx = await readEpochJoinTx({
          state: v.st,
          password: pw(2),
          secretKeyEncoded: cut.skE,
        });
        expect(tx?.paths[P]?.intent).toBe("clean-align");
        expect(tx?.paths[P]?.stage).toBe("decided");
        if (action === "edit")
          v.disk.files.set(P, { data: utf8("C"), mtimeMs: 90 });
        else v.disk.files.delete(P);
        const reopened = await reopen(v.st);
        const plan = await resumeSameOrCross({
          v,
          reopened,
          disk: v.disk,
          cut,
          pw,
          crashed,
          priorSessionForSame: v.session,
          recovery,
        });
        const before = await count(plan.target.engine);
        const result = await joinEpoch({
          engine: plan.target.engine,
          password: pw(plan.epoch),
          secretKeyEncoded: plan.cut.skE,
          priorSession: plan.priorSession,
          confirmDeletes: true,
        });
        expect(result.status).toBe("completed");
        await expectUnknownHeld({
          st: reopened,
          disk: v.disk,
          action,
          engine: plan.target.engine,
          before,
        });
      },
      180000
    );

    it.each(matrix)(
      "replay-put %s 断电 + 用户 %s + %s 纪元恢复",
      async (mode, action, recovery) => {
        const tag = `rp-${mode}-${action}-${recovery}`;
        const pw: Pw = (n) => `r9-${tag}-${n}`;
        const { v, cut } = await setupReplayMerge(tag, pw);
        const crashed = await crashJoin({
          v,
          st: v.st,
          disk: v.disk,
          cut,
          pw,
          epoch: 2,
          priorSession: v.session,
          mode,
        });
        const tx = await readEpochJoinTx({
          state: v.st,
          password: pw(2),
          secretKeyEncoded: cut.skE,
        });
        const plan = tx?.paths[P];
        expect(plan?.intent).toBe("replay-put");
        expect(plan?.stage).toBe("decided");
        expect(plan?.planDiskSha256).not.toBe(plan?.expectedLocalSha256);
        expect(plan?.planDiskSha256).not.toBeNull();
        if (action === "edit")
          v.disk.files.set(P, { data: utf8("C"), mtimeMs: 90 });
        else v.disk.files.delete(P);
        const reopened = await reopen(v.st);
        const next = await resumeSameOrCross({
          v,
          reopened,
          disk: v.disk,
          cut,
          pw,
          crashed,
          priorSessionForSame: v.session,
          recovery,
        });
        const before = await count(next.target.engine);
        const result = await joinEpoch({
          engine: next.target.engine,
          password: pw(next.epoch),
          secretKeyEncoded: next.cut.skE,
          priorSession: next.priorSession,
          confirmDeletes: true,
        });
        expect(result.status).toBe("completed");
        await expectUnknownHeld({
          st: reopened,
          disk: v.disk,
          action,
          engine: next.target.engine,
          before,
        });
      },
      180000
    );

    it("fresh unknown 保全后跨 E3→E4→E5（远端删除→重建→修改）", async () => {
      const pw: Pw = (n) => `r9-persist-a-${n}`;
      const h = await setupFreshUnknown("persist-a", pw, "delete");
      const cleanE3 = await openFreshE2Device(
        h.v.remote,
        h.cut.finalCardJson,
        pw(3)
      );
      await editP(cleanE3.engine, cleanE3.disk, "D");
      const cut4 = await activateCutover(
        { ...cleanE3, remote: h.v.remote, password: pw(3) },
        pw(4)
      );
      const t4 = await enter(h.v, h.st, h.disk, cut4, pw, 4);
      const before4 = await count(t4.engine);
      const r4 = await joinEpoch({
        engine: t4.engine,
        password: pw(4),
        secretKeyEncoded: cut4.skE,
        priorSession: h.engine.session,
        confirmDeletes: true,
      });
      expect(r4.status).toBe("completed");
      expect(await count(t4.engine)).toBe(before4);
      expect(decode(h.disk.files.get(P)!.data)).toBe("C");
      expect(h.st.files.get(P)?.blob.plainSha256).toBe(await sha256(utf8("D")));
      const rec4 = await retainedRecord(h.st);
      expect(rec4?.sourceKind).toBe("uncertain-materialization");
      expect(decode((await h.st.readRetainedBytes(rec4!, "inline"))!)).toBe(
        "C"
      );
      await t4.engine.pull();
      expect(decode(h.disk.files.get(P)!.data)).toBe("C");

      const cleanE4 = await openFreshE2Device(
        h.v.remote,
        cut4.finalCardJson,
        pw(4)
      );
      expect(decode(cleanE4.disk.files.get(P)!.data)).toBe("D");
      await editP(cleanE4.engine, cleanE4.disk, "E");
      const cut5 = await activateCutover(
        { ...cleanE4, remote: h.v.remote, password: pw(4) },
        pw(5)
      );
      const t5 = await enter(h.v, h.st, h.disk, cut5, pw, 5);
      const before5 = await count(t5.engine);
      const r5 = await joinEpoch({
        engine: t5.engine,
        password: pw(5),
        secretKeyEncoded: cut5.skE,
        priorSession: t4.engine.session,
        confirmDeletes: true,
      });
      expect(r5.status).toBe("completed");
      expect(await count(t5.engine)).toBe(before5);
      expect(decode(h.disk.files.get(P)!.data)).toBe("C");
      expect(h.st.files.get(P)?.blob.plainSha256).toBe(await sha256(utf8("E")));
      const rec5 = await retainedRecord(h.st);
      expect(rec5?.sourceKind).toBe("uncertain-materialization");
      expect(decode((await h.st.readRetainedBytes(rec5!, "inline"))!)).toBe(
        "C"
      );
      await t5.engine.pull();
      expect(decode(h.disk.files.get(P)!.data)).toBe("C");
    }, 180000);

    it("fresh unknown 保全后跨 E3→E4→E5（远端修改→修改→删除）", async () => {
      const pw: Pw = (n) => `r9-persist-b-${n}`;
      const h = await setupFreshUnknown("persist-b", pw, "modify");
      const cleanE3 = await openFreshE2Device(
        h.v.remote,
        h.cut.finalCardJson,
        pw(3)
      );
      expect(decode(cleanE3.disk.files.get(P)!.data)).toBe("D");
      await editP(cleanE3.engine, cleanE3.disk, "E");
      const cut4 = await activateCutover(
        { ...cleanE3, remote: h.v.remote, password: pw(3) },
        pw(4)
      );
      const t4 = await enter(h.v, h.st, h.disk, cut4, pw, 4);
      const before4 = await count(t4.engine);
      const r4 = await joinEpoch({
        engine: t4.engine,
        password: pw(4),
        secretKeyEncoded: cut4.skE,
        priorSession: h.engine.session,
        confirmDeletes: true,
      });
      expect(r4.status).toBe("completed");
      expect(await count(t4.engine)).toBe(before4);
      expect(decode(h.disk.files.get(P)!.data)).toBe("C");
      expect(h.st.files.get(P)?.blob.plainSha256).toBe(await sha256(utf8("E")));
      const rec4 = await retainedRecord(h.st);
      expect(decode((await h.st.readRetainedBytes(rec4!, "inline"))!)).toBe(
        "C"
      );
      await t4.engine.pull();
      expect(decode(h.disk.files.get(P)!.data)).toBe("C");

      const cleanE4 = await openFreshE2Device(
        h.v.remote,
        cut4.finalCardJson,
        pw(4)
      );
      expect(decode(cleanE4.disk.files.get(P)!.data)).toBe("E");
      cleanE4.disk.files.delete(P);
      await cleanE4.engine.change({ kind: "delete", path: P });
      const cut5 = await activateCutover(
        { ...cleanE4, remote: h.v.remote, password: pw(4) },
        pw(5)
      );
      const t5 = await enter(h.v, h.st, h.disk, cut5, pw, 5);
      const before5 = await count(t5.engine);
      const r5 = await joinEpoch({
        engine: t5.engine,
        password: pw(5),
        secretKeyEncoded: cut5.skE,
        priorSession: t4.engine.session,
        confirmDeletes: true,
      });
      expect(r5.status).toBe("completed");
      expect(await count(t5.engine)).toBe(before5);
      expect(decode(h.disk.files.get(P)!.data)).toBe("C");
      expect(h.st.files.get(P)).toBeUndefined();
      const rec5 = await retainedRecord(h.st);
      expect(rec5?.sourceKind).toBe("uncertain-materialization");
      expect(decode((await h.st.readRetainedBytes(rec5!, "inline"))!)).toBe(
        "C"
      );
      await t5.engine.pull();
      expect(decode(h.disk.files.get(P)!.data)).toBe("C");
    }, 180000);

    it.each([
      ["keep-local", "edit", "remote"],
      ["keep-local", "delete", "remote"],
      ["take-remote", "edit", "remote"],
      ["take-remote", "delete", "remote"],
      ["keep-local", "edit", "absent"],
      ["take-remote", "edit", "absent"],
    ] as const)(
      "显式人工裁决 %s %s %s 解除 held",
      async (resolution, local, remote) => {
        const tag = `res-${resolution}-${local}-${remote}`;
        const pw: Pw = (n) => `r9-${tag}-${n}`;
        const h =
          remote === "remote" && local === "edit"
            ? await establishCleanHeld(tag, pw, "edit")
            : remote === "remote" && local === "delete"
              ? await establishCleanHeld(tag, pw, "delete")
              : await setupFreshUnknown(tag, pw, "delete");
        if (resolution === "keep-local" && local === "edit") {
          await expect(h.engine.push(P, utf8("X"), 30)).rejects.toThrow(
            "未裁决保全"
          );
          await expect(
            h.engine.change({ kind: "delete", path: P })
          ).rejects.toThrow("未裁决保全");
          expect((await h.st.outbox()).length).toBe(0);
        }
        const res = await resolveRetainedHeld(
          h.engine,
          P,
          resolution,
          undefined,
          {
            confirmRecords: h.st
              .getRetainedUnrecovered()
              .filter((r) => r.path === P)
              .map(retainedConfirmationFor),
          }
        );
        expect(res.path).toBe(P);
        await expectResolvedCleared(h.st);

        if (resolution === "take-remote") {
          if (remote === "absent") {
            expect(await h.disk.read(P)).toBeNull();
            expect(h.st.files.get(P)).toBeUndefined();
          } else {
            expect(decode((await h.disk.read(P))!.data)).toBe("B");
            expect(h.st.files.get(P)?.blob.plainSha256).toBe(
              await sha256(utf8("B"))
            );
          }
          const fresh = await openFreshE2Device(
            h.v.remote,
            h.cut.finalCardJson,
            pw(h.epoch)
          );
          if (remote === "absent") {
            expect(await fresh.disk.read(P)).toBeNull();
          } else {
            expect(decode(fresh.disk.files.get(P)!.data)).toBe("B");
          }
          return;
        }
        if (local === "delete") {
          expect(await h.disk.read(P)).toBeNull();
          expect(h.st.files.get(P)).toBeUndefined();
          const fresh = await openFreshE2Device(
            h.v.remote,
            h.cut.finalCardJson,
            pw(h.epoch)
          );
          expect(await fresh.disk.read(P)).toBeNull();
          return;
        }

        expect(decode((await h.disk.read(P))!.data)).toBe("C");
        expect(h.st.files.get(P)?.blob.plainSha256).toBe(
          await sha256(utf8("C"))
        );
        const fresh = await openFreshE2Device(
          h.v.remote,
          h.cut.finalCardJson,
          pw(h.epoch)
        );
        expect(decode(fresh.disk.files.get(P)!.data)).toBe("C");
        await h.engine.push(P, utf8("X"), 40);
        expect(h.st.files.get(P)?.blob.plainSha256).toBe(
          await sha256(utf8("X"))
        );
      },
      180000
    );
  });
});

describe("第 10 轮保留记录与 UI（原 round10）", () => {
  const P = "doc.md";
  const Q = "renamed.md";
  const N = "added.md";
  type Device = Awaited<ReturnType<typeof setupE1Vault>>;
  type Cut = Awaited<ReturnType<typeof activateCutover>>;
  type Session = Device["session"];
  type Pw = (n: number) => string;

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
    pw: Pw,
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
    return { engine, session, password: pw(n), secretKeyEncoded: cut.skE };
  }

  async function editP(
    engine: SyncEngine,
    disk: Device["disk"],
    value: string
  ) {
    const data = utf8(value);
    disk.files.set(P, { data, mtimeMs: 10 });
    await engine.push(P, data, 10);
  }

  async function cutoverDevice(v: Device, label: string) {
    const st = await StateStore.open(
      `r10-cdev-${label}-${crypto.randomUUID()}`
    );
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
    return {
      remote: v.remote,
      st,
      session: v.session,
      engine,
      disk,
      password: v.password,
    };
  }

  async function count(engine: SyncEngine) {
    const { state } = await readAdmission(engine, { full: true });
    return Object.values(state.admittedSeq).reduce((a, b) => a + b, 0);
  }

  async function setupCleanAlign(tag: string, pw: Pw) {
    const v = await setupE1Vault();
    await editP(v.engine, v.disk, "A");
    const c = await cutoverDevice(v, `align-${tag}`);
    await editP(c.engine, c.disk, "B");
    const cut = await activateCutover(c, pw(2));
    return { v, cut };
  }

  async function establishCleanHeld(
    tag: string,
    pw: Pw,
    action: "edit" | "delete"
  ) {
    const { v, cut } = await setupCleanAlign(tag, pw);
    const entry = await enter(v, v.st, v.disk, cut, pw, 2);
    const origApply = v.disk.apply;
    v.disk.apply = async (op, content) => {
      if ((op.kind === "put" || op.kind === "delete") && op.path === P)
        throw new Error("power-before-apply");
      return origApply.call(v.disk, op, content);
    };
    await expect(
      joinEpoch({
        engine: entry.engine,
        password: pw(2),
        secretKeyEncoded: cut.skE,
        priorSession: v.session,
        confirmDeletes: true,
      })
    ).rejects.toThrow("power-before-apply");
    v.disk.apply = origApply;
    if (action === "edit")
      v.disk.files.set(P, { data: utf8("C"), mtimeMs: 90 });
    else v.disk.files.delete(P);
    const reopened = await reopen(v.st);
    const target = await enter(v, reopened, v.disk, cut, pw, 2);
    const before = await count(target.engine);
    const result = await joinEpoch({
      engine: target.engine,
      password: pw(2),
      secretKeyEncoded: cut.skE,
      priorSession: v.session,
      confirmDeletes: true,
    });
    expect(result.status).toBe("completed");
    expect(await count(target.engine)).toBe(before);
    expect((await getRetainedUnrecoveredPaths(reopened)).has(P)).toBe(true);
    return {
      v,
      st: reopened,
      disk: v.disk,
      engine: target.engine,
      cut,
      pw,
      epoch: 2,
    };
  }

  describe("dot round10 持久保全生命周期与逻辑基线", () => {
    it("P0-1 保全写盒后、完成事务前再次切钥：新纪元不复活已删路径且保全存活", async () => {
      const pw: Pw = (n) => `r10-p01-${n}`;
      const v = await setupE1Vault();
      await editP(v.engine, v.disk, "A");
      const c = await cutoverDevice(v, "p01");
      c.disk.files.delete(P);
      await c.engine.change({ kind: "delete", path: P });
      const cut2 = await activateCutover(c, pw(2));

      const first = await enter(v, v.st, v.disk, cut2, pw, 2);
      const origApply = v.disk.apply;
      v.disk.apply = async (op, content) => {
        if ((op.kind === "delete" || op.kind === "put") && op.path === P)
          throw new Error("power-before-apply");
        return origApply.call(v.disk, op, content);
      };
      await expect(
        joinEpoch({
          engine: first.engine,
          password: pw(2),
          secretKeyEncoded: cut2.skE,
          priorSession: v.session,
          confirmDeletes: true,
        })
      ).rejects.toThrow("power-before-apply");
      v.disk.apply = origApply;

      v.disk.files.set(P, { data: utf8("C"), mtimeMs: 90 });
      const st2 = await reopen(v.st);
      const second = await enter(v, st2, v.disk, cut2, pw, 2);
      const origComplete = st2.completeEpochJoin;
      st2.completeEpochJoin = async () => {
        throw new Error("power-before-complete");
      };
      await expect(
        joinEpoch({
          engine: second.engine,
          password: pw(2),
          secretKeyEncoded: cut2.skE,
          priorSession: v.session,
          confirmDeletes: true,
        })
      ).rejects.toThrow("power-before-complete");
      st2.completeEpochJoin = origComplete;

      const retained = st2.getRetainedUnrecovered().find((r) => r.path === P);
      expect(retained?.sourceKind).toBe("uncertain-materialization");
      expect(decode((await st2.readRetainedBytes(retained!, "inline"))!)).toBe(
        "C"
      );
      const tx = await readEpochJoinTx({
        state: st2,
        password: pw(2),
        secretKeyEncoded: cut2.skE,
      });
      expect(tx?.paths[P]?.intent).toBe("keep-conflict");
      expect(tx?.heldConflictPaths).toContain(P);

      const cleanE2 = await openFreshE2Device(
        v.remote,
        cut2.finalCardJson,
        pw(2)
      );
      expect(await cleanE2.disk.read(P)).toBeNull();
      const cut3 = await activateCutover(
        { ...cleanE2, remote: v.remote, password: pw(2) },
        pw(3)
      );
      const st3 = await reopen(st2);
      const target3 = await enter(v, st3, v.disk, cut3, pw, 3);
      const before = await count(target3.engine);
      const result = await joinEpoch({
        engine: target3.engine,
        password: pw(3),
        secretKeyEncoded: cut3.skE,
        priorSession: second.session,
        confirmDeletes: true,
      });
      expect(result.status).toBe("completed");
      expect(await count(target3.engine)).toBe(before);
      expect((await getRetainedUnrecoveredPaths(st3)).has(P)).toBe(true);
      const carried = st3.getRetainedUnrecovered().find((r) => r.path === P);
      expect(decode((await st3.readRetainedBytes(carried!, "inline"))!)).toBe(
        "C"
      );
      expect(decode((await v.disk.read(P))!.data)).toBe("C");
      expect(st3.files.has(P)).toBe(false);
      const freshE3 = await openFreshE2Device(
        v.remote,
        cut3.finalCardJson,
        pw(3)
      );
      expect(await freshE3.disk.read(P)).toBeNull();

      await resolveRetainedHeld(target3.engine, P, "take-remote", undefined, {
        confirmRecords: st3
          .getRetainedUnrecovered()
          .filter((r) => r.path === P)
          .map(retainedConfirmationFor),
      });
      expect(await v.disk.read(P)).toBeNull();
      expect(st3.getRetainedUnrecovered().some((r) => r.path === P)).toBe(
        false
      );
      expect(await st3.getResolution()).toBeUndefined();
    }, 180000);

    it("P0-2 held 期间远端修改：pull 更新逻辑基线但不动物化，take-remote 采用最新版本", async () => {
      const pw: Pw = (n) => `r10-p02-mod-${n}`;
      const h = await establishCleanHeld("mod", pw, "edit");
      const clean = await openFreshE2Device(
        h.v.remote,
        h.cut.finalCardJson,
        pw(2)
      );
      await editP(clean.engine, clean.disk, "D");
      await h.engine.pull();
      expect(h.st.files.get(P)?.blob.plainSha256).toBe(await sha256(utf8("D")));
      expect(decode((await h.disk.read(P))!.data)).toBe("C");
      expect((await getRetainedUnrecoveredPaths(h.st)).has(P)).toBe(true);

      await resolveRetainedHeld(h.engine, P, "take-remote", undefined, {
        confirmRecords: h.st
          .getRetainedUnrecovered()
          .filter((r) => r.path === P)
          .map(retainedConfirmationFor),
      });
      expect(decode((await h.disk.read(P))!.data)).toBe("D");
      expect(h.st.files.get(P)?.blob.plainSha256).toBe(await sha256(utf8("D")));
      expect((await getRetainedUnrecoveredPaths(h.st)).has(P)).toBe(false);
      expect(await h.st.getResolution()).toBeUndefined();
      const verify = await openFreshE2Device(
        h.v.remote,
        h.cut.finalCardJson,
        pw(2)
      );
      expect(decode(verify.disk.files.get(P)!.data)).toBe("D");
    }, 180000);

    it("P0-2 held 删除意图遇到远端删除后重建：keep-local 真正删除远端 D", async () => {
      const pw: Pw = (n) => `r10-p02-del-${n}`;
      const h = await establishCleanHeld("del", pw, "delete");
      expect(await snapshotBlockReason(h.engine)).toBe("存在未裁决的保全记录");
      const clean = await openFreshE2Device(
        h.v.remote,
        h.cut.finalCardJson,
        pw(2)
      );
      clean.disk.files.delete(P);
      await clean.engine.change({ kind: "delete", path: P });
      await h.engine.pull();
      expect(h.st.files.has(P)).toBe(false);
      expect(await h.disk.read(P)).toBeNull();

      clean.disk.files.set(P, { data: utf8("D"), mtimeMs: 40 });
      await clean.engine.push(P, utf8("D"), 40);
      await h.engine.pull();
      expect(h.st.files.get(P)?.blob.plainSha256).toBe(await sha256(utf8("D")));
      expect(await h.disk.read(P)).toBeNull();
      const rec = h.st.getRetainedUnrecovered().find((r) => r.path === P);
      expect(rec?.deleted).toBe(true);

      await resolveRetainedHeld(h.engine, P, "keep-local", undefined, {
        confirmRecords: h.st
          .getRetainedUnrecovered()
          .filter((r) => r.path === P)
          .map(retainedConfirmationFor),
      });
      expect(await h.disk.read(P)).toBeNull();
      expect(h.st.files.has(P)).toBe(false);
      expect((await getRetainedUnrecoveredPaths(h.st)).has(P)).toBe(false);
      expect(await h.st.getResolution()).toBeUndefined();
      const verify = await openFreshE2Device(
        h.v.remote,
        h.cut.finalCardJson,
        pw(2)
      );
      expect(await verify.disk.read(P)).toBeNull();
    }, 180000);

    it("P0-2 held 期间同纪元远端新增与重命名：基线推进后 keep-local 不破坏新路径", async () => {
      const pw: Pw = (n) => `r10-p02-rn-${n}`;
      const h = await establishCleanHeld("rn", pw, "edit");
      const clean = await openFreshE2Device(
        h.v.remote,
        h.cut.finalCardJson,
        pw(2)
      );
      clean.disk.files.set(N, { data: utf8("N"), mtimeMs: 20 });
      await clean.engine.push(N, utf8("N"), 20);
      clean.disk.files.delete(P);
      clean.disk.files.set(Q, { data: utf8("B"), mtimeMs: 30 });
      await clean.engine.change({ kind: "rename", from: P, to: Q });
      await h.engine.pull();

      expect(h.st.files.has(P)).toBe(false);
      expect(h.st.files.get(Q)?.blob.plainSha256).toBe(await sha256(utf8("B")));
      expect(h.st.files.get(N)?.blob.plainSha256).toBe(await sha256(utf8("N")));
      expect(decode((await h.disk.read(N))!.data)).toBe("N");
      expect(decode((await h.disk.read(Q))!.data)).toBe("B");
      expect(decode((await h.disk.read(P))!.data)).toBe("C");
      expect((await getRetainedUnrecoveredPaths(h.st)).has(P)).toBe(true);

      await resolveRetainedHeld(h.engine, P, "keep-local", undefined, {
        confirmRecords: h.st
          .getRetainedUnrecovered()
          .filter((r) => r.path === P)
          .map(retainedConfirmationFor),
      });
      expect(decode((await h.disk.read(P))!.data)).toBe("C");
      expect(h.st.files.get(P)?.blob.plainSha256).toBe(await sha256(utf8("C")));
      expect(h.st.files.get(Q)?.blob.plainSha256).toBe(await sha256(utf8("B")));
      expect((await getRetainedUnrecoveredPaths(h.st)).has(P)).toBe(false);
      expect(await h.st.getResolution()).toBeUndefined();
      const verify = await openFreshE2Device(
        h.v.remote,
        h.cut.finalCardJson,
        pw(2)
      );
      expect(decode(verify.disk.files.get(P)!.data)).toBe("C");
      expect(decode(verify.disk.files.get(Q)!.data)).toBe("B");
      expect(decode(verify.disk.files.get(N)!.data)).toBe("N");
    }, 180000);

    it("P1-1 多条同路径保全必须显式确认；真实 controller 入口与 UI 按钮链贯通", async () => {
      const pw: Pw = (n) => `r10-ui-${n}`;
      const held = await establishCleanHeld("ui", pw, "edit");
      const existing = held.st.getRetainedUnrecovered();
      const extra: RetainedUnrecoveredRecord = {
        path: P,
        txId: "legacy-delete-intent",
        recordedAtMs: 1,
        sourceKind: "legacy",
        rawEntries: ["{}"],
        deleted: true,
        unrecovered: false,
      };
      await held.st.commit({
        metaPut: {
          [RETAINED_UNRECOVERED_META_KEY]: [...existing, extra],
        },
      });
      expect(
        held.st.getRetainedUnrecovered().filter((r) => r.path === P)
      ).toHaveLength(2);

      const heldRecords = held.st
        .getRetainedUnrecovered()
        .filter((r) => r.path === P);
      await expect(
        resolveRetainedHeld(held.engine, P, "take-remote")
      ).rejects.toThrow("必须逐条确认");
      await expect(
        resolveRetainedHeld(held.engine, P, "take-remote", undefined, {
          confirmRecords: [retainedConfirmationFor(heldRecords[0])],
        })
      ).rejects.toThrow("必须逐条确认");
      await expect(
        resolveRetainedHeld(held.engine, P, "take-remote", undefined, {
          confirmRecords: heldRecords.map(retainedConfirmationFor),
        })
      ).resolves.toMatchObject({ path: P });
      expect((await getRetainedUnrecoveredPaths(held.st)).has(P)).toBe(false);
      expect(decode((await held.disk.read(P))!.data)).toBe("B");
      expect(await held.st.getResolution()).toBeUndefined();

      const h2 = await establishCleanHeld("ui2", pw, "edit");
      const c = Object.create(Controller.prototype) as Record<string, unknown>;
      c.state = h2.st;
      c.engine = h2.engine;
      c.disk = h2.disk;
      c.plugin = {
        app: {
          vault: {
            getAbstractFileByPath: (p: string) => (p === P ? {} : null),
            configDir: ".obsidian",
          },
        },
      };
      c.appId = h2.st.vaultAppId;
      c.settings = publicSettings({});
      c.credentials = { accessKeyId: "", secretAccessKey: "" };
      c.locked = false;
      c.manual = undefined;
      c.devices = new Map();
      c.log = { list: () => [] };
      c.cycle = undefined;
      c.scheduler = {
        task: async (fn: (signal: AbortSignal) => Promise<void>) =>
          fn(new AbortController().signal),
      };
      c.verifySessionIntegrity = async () => {};
      c.renderStatus = () => {};
      c.recordLog = () => {};
      c.persistLog = () => {};
      const snapshot = (c.statusSnapshot as () => StatusSnapshot).call(c);
      expect(snapshot.retained).toHaveLength(1);
      expect(snapshot.retained?.[0]).toMatchObject({
        path: P,
        localPresent: true,
        remotePresent: true,
      });
      expect(snapshot.retained?.[0].records).toHaveLength(1);

      const actions = (c.statusActions as () => StatusActions).call(c);
      await actions.resolveRetained(
        P,
        "keep-local",
        snapshot.retained![0].records.map(retainedConfirmationFor)
      );
      expect(decode((await h2.disk.read(P))!.data)).toBe("C");
      expect((await getRetainedUnrecoveredPaths(h2.st)).has(P)).toBe(false);
      expect(await h2.st.getResolution()).toBeUndefined();
      const after = (c.statusSnapshot as () => StatusSnapshot).call(c);
      expect(after.retained).toEqual([]);

      const record: RetainedUnrecoveredRecord = {
        path: P,
        txId: "ui-single",
        recordedAtMs: 10,
        sourceKind: "uncertain-materialization",
        rawEntries: ["{}"],
        inlineBytesBase64: encodeBytesBase64(utf8("C")),
        unrecovered: false,
      };
      const deleted: RetainedUnrecoveredRecord = {
        path: P,
        txId: "ui-delete",
        recordedAtMs: 20,
        sourceKind: "legacy",
        rawEntries: ["{}"],
        deleted: true,
        unrecovered: false,
      };
      const makePanel = (records: RetainedUnrecoveredRecord[]) => {
        const panel = Object.create(StatusPanel.prototype) as Record<
          string,
          unknown
        >;
        panel.conflictsEl = new h.FakeEl();
        panel.conflictTimers = [];
        panel.options = {};
        panel.actions = {
          resolveRetained: vi.fn(async () => {}),
          openFile: vi.fn(),
        };
        const snap: StatusSnapshot = {
          locked: false,
          stateText: "✓ 已同步",
          stateTitle: "",
          provider: "Cloudflare R2",
          remote: "bucket / vault",
          conflicts: [],
          retained: [
            {
              path: P,
              localPresent: true,
              remotePresent: true,
              records,
            },
          ],
          log: [],
        };
        panel.snapshot = snap;
        (panel.renderConflicts as (s: StatusSnapshot) => void).call(
          panel,
          snap
        );
        return panel;
      };

      h.controls.length = 0;
      h.modals.length = 0;
      const single = makePanel([record]);
      const singleActions = single.actions as {
        resolveRetained: ReturnType<typeof vi.fn>;
      };
      const keepBtn = h.controls.find(
        (x) => x.kind === "button" && x.label === "保留本地"
      ) as { click: () => void };
      expect(keepBtn).toBeDefined();
      keepBtn.click();
      expect(singleActions.resolveRetained).not.toHaveBeenCalled();
      await keepBtn.click();
      await Promise.resolve();
      expect(singleActions.resolveRetained).toHaveBeenCalledWith(
        P,
        "keep-local",
        [retainedConfirmationFor(record)]
      );

      h.controls.length = 0;
      h.modals.length = 0;
      const multi = makePanel([record, deleted]);
      const multiActions = multi.actions as {
        resolveRetained: ReturnType<typeof vi.fn>;
      };
      const takeBtn = h.controls.find(
        (x) => x.kind === "button" && x.label === "采用远端"
      ) as { click: () => void };
      expect(takeBtn).toBeDefined();
      takeBtn.click();
      expect(h.modals).toHaveLength(1);
      const detailText = h.modals[0].contentEl.allText();
      expect(detailText).toContain("记录 #1");
      expect(detailText).toContain("记录 #2");
      expect(detailText).toContain("保全内容 1 字节");
      expect(detailText).toContain("删除意图");
      const confirmBtn = h.controls.find(
        (x) => x.kind === "button" && x.label === "确认采用远端"
      ) as { click: () => void };
      expect(confirmBtn).toBeDefined();
      confirmBtn.click();
      expect(multiActions.resolveRetained).toHaveBeenCalledWith(
        P,
        "take-remote",
        [retainedConfirmationFor(record), retainedConfirmationFor(deleted)]
      );
    }, 180000);
  });

  beforeEach(() => {
    h.controls.length = 0;
    h.modals.length = 0;
    h.notices.length = 0;
    if (!(globalThis as unknown as Record<string, unknown>).window)
      (globalThis as unknown as Record<string, unknown>).window = globalThis;
  });
});

describe("第 11 轮 held 门禁与 UI（原 round11）", () => {
  const P = "doc.md";
  const Q = "renamed.md";
  const N = "added.md";
  type Device = Awaited<ReturnType<typeof setupE1Vault>>;
  type Cut = Awaited<ReturnType<typeof activateCutover>>;
  type Session = Device["session"];
  type Pw = (n: number) => string;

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
    pw: Pw,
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
    return { engine, session, password: pw(n), secretKeyEncoded: cut.skE };
  }

  async function editP(
    engine: SyncEngine,
    disk: Device["disk"],
    value: string
  ) {
    const data = utf8(value);
    disk.files.set(P, { data, mtimeMs: 10 });
    await engine.push(P, data, 10);
  }

  async function cutoverDevice(v: Device, label: string) {
    const st = await StateStore.open(
      `r10-cdev-${label}-${crypto.randomUUID()}`
    );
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
    return {
      remote: v.remote,
      st,
      session: v.session,
      engine,
      disk,
      password: v.password,
    };
  }

  async function count(engine: SyncEngine) {
    const { state } = await readAdmission(engine, { full: true });
    return Object.values(state.admittedSeq).reduce((a, b) => a + b, 0);
  }

  async function setupCleanAlign(tag: string, pw: Pw) {
    const v = await setupE1Vault();
    await editP(v.engine, v.disk, "A");
    const c = await cutoverDevice(v, `align-${tag}`);
    await editP(c.engine, c.disk, "B");
    const cut = await activateCutover(c, pw(2));
    return { v, cut };
  }

  async function establishCleanHeld(
    tag: string,
    pw: Pw,
    action: "edit" | "delete"
  ) {
    const { v, cut } = await setupCleanAlign(tag, pw);
    const entry = await enter(v, v.st, v.disk, cut, pw, 2);
    const origApply = v.disk.apply;
    v.disk.apply = async (op, content) => {
      if ((op.kind === "put" || op.kind === "delete") && op.path === P)
        throw new Error("power-before-apply");
      return origApply.call(v.disk, op, content);
    };
    await expect(
      joinEpoch({
        engine: entry.engine,
        password: pw(2),
        secretKeyEncoded: cut.skE,
        priorSession: v.session,
        confirmDeletes: true,
      })
    ).rejects.toThrow("power-before-apply");
    v.disk.apply = origApply;
    if (action === "edit")
      v.disk.files.set(P, { data: utf8("C"), mtimeMs: 90 });
    else v.disk.files.delete(P);
    const reopened = await reopen(v.st);
    const target = await enter(v, reopened, v.disk, cut, pw, 2);
    const before = await count(target.engine);
    const result = await joinEpoch({
      engine: target.engine,
      password: pw(2),
      secretKeyEncoded: cut.skE,
      priorSession: v.session,
      confirmDeletes: true,
    });
    expect(result.status).toBe("completed");
    expect(await count(target.engine)).toBe(before);
    expect((await getRetainedUnrecoveredPaths(reopened)).has(P)).toBe(true);
    return {
      v,
      st: reopened,
      disk: v.disk,
      engine: target.engine,
      cut,
      pw,
      epoch: 2,
    };
  }

  describe("dot round11 统一逻辑归约、裁决恢复与归档/held 分离", () => {
    it("P0-1 held 逻辑基线遵循 Modify > Delete：并发 put D 与 delete B 按 put→delete 消费后 D 存活", async () => {
      const pw: Pw = (n) => `r11-p01-mod-${n}`;
      const h = await establishCleanHeld("modify", pw, "edit");
      expect(h.st.files.get(P)?.blob.plainSha256).toBe(await sha256(utf8("B")));
      const devPut = await openFreshE2Device(
        h.v.remote,
        h.cut.finalCardJson,
        pw(2)
      );
      const devDel = await openFreshE2Device(
        h.v.remote,
        h.cut.finalCardJson,
        pw(2)
      );
      await editP(devPut.engine, devPut.disk, "D");
      devDel.disk.files.delete(P);
      await devDel.engine.change({ kind: "delete", path: P });

      await h.engine.pull();
      expect(h.st.files.get(P)?.blob.plainSha256).toBe(await sha256(utf8("D")));
      expect(decode((await h.disk.read(P))!.data)).toBe("C");
      expect((await getRetainedUnrecoveredPaths(h.st)).has(P)).toBe(true);

      const heldRecords = h.st
        .getRetainedUnrecovered()
        .filter((r) => r.path === P);
      await resolveRetainedHeld(h.engine, P, "take-remote", undefined, {
        confirmRecords: heldRecords.map(retainedConfirmationFor),
      });
      expect(decode((await h.disk.read(P))!.data)).toBe("D");
      expect((await getRetainedUnrecoveredPaths(h.st)).has(P)).toBe(false);
      expect(await h.st.getResolution()).toBeUndefined();
      const verify = await openFreshE2Device(
        h.v.remote,
        h.cut.finalCardJson,
        pw(2)
      );
      expect(decode(verify.disk.files.get(P)!.data)).toBe("D");
    }, 180000);

    it("P0-1 Cycle 自动清除绝不使用过期 ConflictEntry.other 回退已推进的逻辑基线", async () => {
      const pw: Pw = (n) => `r11-p01-cycle-${n}`;
      const h = await establishCleanHeld("cycle", pw, "edit");
      const entry = [...h.st.conflicts.values()].find(
        (c) => c.path === P && c.mode === "local-held"
      );
      expect(entry).toBeDefined();
      expect(entry!.other.plainSha256).toBe(await sha256(utf8("B")));
      const clean = await openFreshE2Device(
        h.v.remote,
        h.cut.finalCardJson,
        pw(2)
      );
      await editP(clean.engine, clean.disk, "D");
      await h.engine.pull();
      expect(h.st.files.get(P)?.blob.plainSha256).toBe(await sha256(utf8("D")));

      // 本地磁盘恰好等于旧 ConflictEntry.other（B），但逻辑基线已推进到 D
      h.disk.files.set(P, {
        data: utf8("B"),
        mtimeMs: entry!.other.createdAtMs,
      });
      const cycle = new Cycle(h.engine, h.disk);
      await cycle.run(new AbortController().signal);
      expect(h.st.files.get(P)?.blob.plainSha256).toBe(await sha256(utf8("D")));
      expect(h.st.conflicts.has(entry!.id)).toBe(true);
      expect((await getRetainedUnrecoveredPaths(h.st)).has(P)).toBe(true);
      expect(decode((await h.disk.read(P))!.data)).toBe("B");
    }, 180000);

    it("P0-2 裁决删除已准入且落账后断电：远端因果重建 E 后恢复物化 E 且不再执行旧删除", async () => {
      const pw: Pw = (n) => `r11-p02-resume-${n}`;
      const h = await establishCleanHeld("resume", pw, "delete");
      const clean = await openFreshE2Device(
        h.v.remote,
        h.cut.finalCardJson,
        pw(2)
      );
      clean.disk.files.delete(P);
      await clean.engine.change({ kind: "delete", path: P });
      await h.engine.pull();
      expect(h.st.files.has(P)).toBe(false);
      clean.disk.files.set(P, { data: utf8("D"), mtimeMs: 40 });
      await clean.engine.push(P, utf8("D"), 40);
      await h.engine.pull();
      expect(h.st.files.get(P)?.blob.plainSha256).toBe(await sha256(utf8("D")));
      expect(await h.disk.read(P)).toBeNull();

      const confirm = h.st
        .getRetainedUnrecovered()
        .filter((r) => r.path === P)
        .map(retainedConfirmationFor);
      const origCommit = h.st.commit.bind(h.st);
      let tripped = false;
      h.st.commit = async (batch) => {
        if (!tripped && batch.resolution === null) {
          tripped = true;
          throw new Error("power-before-finalize");
        }
        return origCommit(batch);
      };
      await expect(
        resolveRetainedHeld(h.engine, P, "keep-local", undefined, {
          confirmRecords: confirm,
        })
      ).rejects.toThrow("power-before-finalize");
      h.st.commit = origCommit;
      expect(tripped).toBe(true);
      const pending = await h.st.getResolution();
      expect(pending?.retainedPath).toBe(P);
      expect(pending?.mainCommitSha256).toBeTruthy();
      expect(await h.disk.read(P)).toBeNull();
      expect(h.st.getRetainedUnrecovered().some((r) => r.path === P)).toBe(
        true
      );

      // 另一设备拿到删除后合法重建 E（因果晚于删除）
      await clean.engine.pull();
      expect(clean.disk.files.has(P)).toBe(false);
      clean.disk.files.set(P, { data: utf8("E"), mtimeMs: 88 });
      await clean.engine.push(P, utf8("E"), 88);

      const reopened = await reopen(h.st);
      const target = await enter(h.v, reopened, h.disk, h.cut, pw, 2);
      await resolveRetainedHeld(target.engine, P, "keep-local", undefined, {
        confirmRecords: confirm,
      });
      expect(decode((await h.disk.read(P))!.data)).toBe("E");
      expect(reopened.files.get(P)?.blob.plainSha256).toBe(
        await sha256(utf8("E"))
      );
      expect(reopened.getRetainedUnrecovered().some((r) => r.path === P)).toBe(
        false
      );
      expect(await reopened.getResolution()).toBeUndefined();
      const verify = await openFreshE2Device(
        h.v.remote,
        h.cut.finalCardJson,
        pw(2)
      );
      expect(decode(verify.disk.files.get(P)!.data)).toBe("E");
    }, 180000);

    it("P1-1 归档与 held 分离：不阻塞快照、不显示待裁决、完整查看导出、确认绑定身份摘要", async () => {
      const pw: Pw = (n) => `r11-p11-${n}`;
      const held = await establishCleanHeld("archive", pw, "edit");
      const longArchive = `BUNIQUE-${"x".repeat(160)}-END`;
      const archive: RetainedUnrecoveredRecord = {
        path: P,
        txId: "archive-outbox",
        recordedAtMs: 5,
        sourceKind: "unpublishedOutbox-blob",
        inlineBytesBase64: encodeBytesBase64(utf8(longArchive)),
        rawEntries: ["{}"],
        unrecovered: false,
      };
      await held.st.commit({
        metaPut: {
          [RETAINED_UNRECOVERED_META_KEY]: [
            ...held.st.getRetainedUnrecovered(),
            archive,
          ],
        },
      });
      const archiveConfirm = retainedConfirmationFor(archive);
      await expect(
        clearRetainedArchiveRecords(held.engine, [
          { key: "wrong", digest: archiveConfirm.digest },
        ])
      ).rejects.toThrow("不一致");

      // 真实 held 裁决只清理已确认 held，不清同路径未确认归档
      const heldRecords = held.st
        .getRetainedUnrecovered()
        .filter(
          (r) => r.path === P && r.sourceKind !== "unpublishedOutbox-blob"
        );
      await resolveRetainedHeld(held.engine, P, "take-remote", undefined, {
        confirmRecords: heldRecords.map(retainedConfirmationFor),
      });
      const afterHeld = held.st.getRetainedUnrecovered();
      expect(afterHeld.some((r) => r.txId === "archive-outbox")).toBe(true);
      expect(
        afterHeld.some(
          (r) => r.path === P && r.sourceKind !== "unpublishedOutbox-blob"
        )
      ).toBe(false);
      // 仅剩纯归档时不再阻断快照
      expect(await snapshotBlockReason(held.engine)).not.toBe(
        "存在未裁决的保全记录"
      );
      await clearRetainedArchiveRecords(held.engine, [archiveConfirm]);
      expect(
        held.st
          .getRetainedUnrecovered()
          .some((r) => r.txId === "archive-outbox")
      ).toBe(false);

      // Controller + UI 展示：held 与归档分区，归档可完整查看/导出并独立清除
      const held2 = await establishCleanHeld("archive2", pw, "edit");
      await held2.st.commit({
        metaPut: {
          [RETAINED_UNRECOVERED_META_KEY]: [
            ...held2.st.getRetainedUnrecovered(),
            archive,
          ],
        },
      });
      const c = Object.create(Controller.prototype) as Record<string, unknown>;
      c.state = held2.st;
      c.engine = held2.engine;
      c.disk = held2.disk;
      c.plugin = {
        app: {
          vault: {
            getAbstractFileByPath: (p: string) => (p === P ? {} : null),
            configDir: ".obsidian",
          },
        },
      };
      c.appId = held2.st.vaultAppId;
      c.settings = publicSettings({});
      c.credentials = { accessKeyId: "", secretAccessKey: "" };
      c.locked = false;
      c.manual = undefined;
      c.devices = new Map();
      c.log = { list: () => [] };
      c.cycle = undefined;
      c.scheduler = {
        task: async (fn: (signal: AbortSignal) => Promise<void>) =>
          fn(new AbortController().signal),
      };
      c.verifySessionIntegrity = async () => {};
      c.renderStatus = () => {};
      c.recordLog = () => {};
      c.persistLog = () => {};
      const snapshot = (c.statusSnapshot as () => StatusSnapshot).call(c);
      expect(snapshot.retained).toHaveLength(1);
      expect(
        snapshot.retained![0].records.every(
          (r) => r.sourceKind !== "unpublishedOutbox-blob"
        )
      ).toBe(true);
      expect(snapshot.archives).toHaveLength(1);
      expect(snapshot.archives![0].records).toHaveLength(1);

      h.controls.length = 0;
      h.modals.length = 0;
      const panel = Object.create(StatusPanel.prototype) as Record<
        string,
        unknown
      >;
      panel.conflictsEl = new h.FakeEl();
      panel.conflictTimers = [];
      panel.options = {};
      const resolveRetained = vi.fn(async () => {});
      const clearArchives = vi.fn(async () => {});
      panel.actions = {
        resolveRetained,
        clearArchives,
        loadRetainedBytes: (
          r: RetainedUnrecoveredRecord,
          role: "inline" | "copy"
        ) => held2.st.readRetainedBytes(r, role),
        openFile: vi.fn(),
      };
      panel.snapshot = snapshot;
      (panel.renderConflicts as (s: StatusSnapshot) => void).call(
        panel,
        snapshot
      );
      const archiveRowButtons = h.controls.filter(
        (x) =>
          x.kind === "button" &&
          String(x.desc ?? "").includes("材料归档（非待裁决）")
      );
      expect(archiveRowButtons.some((x) => x.label === "查看内容")).toBe(true);
      expect(archiveRowButtons.some((x) => x.label === "清除归档")).toBe(true);
      expect(
        archiveRowButtons.some(
          (x) => x.label === "保留本地" || x.label === "采用远端"
        )
      ).toBe(false);

      const viewBtn = archiveRowButtons.find((x) => x.label === "查看内容") as {
        click: () => void;
      };
      viewBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(h.modals).toHaveLength(1);
      const contentText = h.modals[0].contentEl.allText();
      expect(contentText).toContain(longArchive);
      expect(contentText).not.toContain("…");
      expect(
        h.controls.some(
          (x) => x.kind === "button" && x.label === "导出全部材料"
        )
      ).toBe(true);

      const clearBtn = archiveRowButtons.find(
        (x) => x.label === "清除归档"
      ) as {
        click: () => void;
      };
      clearBtn.click();
      await Promise.resolve();
      expect(clearArchives).not.toHaveBeenCalled();
      await clearBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(clearArchives).toHaveBeenCalledWith([archiveConfirm], [P]);

      const heldRowButtons = h.controls.filter(
        (x) =>
          x.kind === "button" && String(x.desc ?? "").includes("保全待裁决")
      );
      const keepBtn = heldRowButtons.find((x) => x.label === "保留本地") as {
        click: () => void;
      };
      expect(keepBtn).toBeDefined();
      keepBtn.click();
      await Promise.resolve();
      await keepBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      const heldConfirm = snapshot.retained![0].records.map(
        retainedConfirmationFor
      );
      expect(resolveRetained).toHaveBeenCalledWith(
        P,
        "keep-local",
        heldConfirm
      );
    }, 180000);
  });
});
