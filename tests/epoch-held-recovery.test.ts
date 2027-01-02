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
      30_000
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
      30_000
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
    }, 30_000);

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
    }, 30_000);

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
      30_000
    );
  });
});
