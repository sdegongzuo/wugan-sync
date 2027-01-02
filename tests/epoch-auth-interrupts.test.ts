import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { decode, sha256, utf8 } from "../src/crypto/bytes";
import { type PendingResolution, StateStore } from "../src/local/state-store";
import { readAdmission } from "../src/sync/admission-io";
import {
  overwriteFileFromRemote,
  resolutionActionKey,
  resolveAllConflictsWithRemote,
  resolveConflict,
  resolveConflictWithRemote,
  resolveRetainedHeld,
  resumePendingResolution,
} from "../src/sync/conflicts";
import { Cycle } from "../src/sync/cycle";
import {
  type Disk,
  HELD_CANONICAL_PENDING_META_KEY,
  SyncEngine,
} from "../src/sync/engine";
import { joinEpoch } from "../src/sync/engine-join";
import {
  buildEpochCutoverRoot,
  confirmEpochCutoverFinalCard,
  enterEpochCutoverCommitting,
  freezeEpochCutover,
  prepareEpochCutover,
  sendEpochCutoverActivation,
} from "../src/sync/epoch-cutover";
import {
  getRetainedUnrecoveredPaths,
  retainedConfirmationFor,
} from "../src/sync/epoch-join-guard";
import { loadEpochTreeAtFrontier } from "../src/sync/epoch-root";
import { unlockVaultV2 } from "../src/sync/vault-v2";
import { Controller } from "../src/ui/controller";
import { publicSettings } from "../src/ui/settings";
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
}));

vi.mock("obsidian", async () => {
  const { FakeEl: ModalEl } = await import("./helpers/obsidian-dom");
  class FakeModalBase {
    contentEl = new ModalEl();
    title = "";
    constructor(_app?: unknown) {}
    setTitle(t: string) {
      this.title = t;
    }
    open() {
      (this as unknown as { onOpen?: () => void }).onOpen?.();
      h.modals.push(
        this as unknown as {
          contentEl: InstanceType<typeof ModalEl>;
          title: string;
        }
      );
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

describe("第 17-21 轮超限、重命名与中断恢复", () => {
  const P = "doc.md";
  const BIN = "bin.dat";
  type Device = Awaited<ReturnType<typeof setupE1Vault>>;
  type Cut = Awaited<ReturnType<typeof activateCutover>>;
  type Pw = (n: number) => string;

  beforeEach(() => {
    h.controls.length = 0;
    h.modals.length = 0;
    h.notices.length = 0;
  });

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

  async function pushAt(
    dev: { disk: ReturnType<typeof memDisk>; engine: SyncEngine },
    path: string,
    value: string,
    mtimeMs: number
  ) {
    const data = utf8(value);
    dev.disk.files.set(path, { data, mtimeMs });
    await dev.engine.push(path, data, mtimeMs);
  }

  async function cutoverDevice(v: Device, label: string) {
    const st = await StateStore.open(
      `r14-cdev-${label}-${crypto.randomUUID()}`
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

  function makeController(dev: {
    st: StateStore;
    disk: { read: Device["disk"]["read"] };
    engine: SyncEngine;
  }) {
    const c = Object.create(Controller.prototype) as Record<string, unknown>;
    c.state = dev.st;
    c.engine = dev.engine;
    c.disk = dev.disk;
    c.plugin = {
      app: {
        vault: {
          getAbstractFileByPath: (p: string) =>
            p === BIN || p === P ? {} : null,
          configDir: ".obsidian",
        },
      },
    };
    c.appId = dev.st.vaultAppId;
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
    c.openStatus = vi.fn();
    c.renderStatus = () => {};
    c.recordLog = () => {};
    c.persistLog = () => {};
    return c;
  }

  describe("第16轮认证裁决", () => {
    it.each(["A-B", "B-A", "different-A-B", "different-B-A"])(
      "第21轮 并发两次写入仅删除 B %s",
      async (order) => {
        const { Cycle } = await import("../src/sync/cycle");
        const { evictAttachment, downloadAttachment } = await import(
          "../src/sync/attachments"
        );
        const v = await setupE1Vault();
        await pushAt(v, BIN, "V1", 10);
        const cut = await activateCutover(v, "p21");
        const open = () =>
          openFreshE2Device(v.remote, cut.finalCardJson, "p21");
        const a = await open(),
          b = await open(),
          c = await open();
        const devices = order.endsWith("B-A") ? [b, a] : [a, b];
        for (const [i, device] of devices.entries()) {
          const deviceId =
            i === 0
              ? "00000000-0000-4000-8000-000000000001"
              : "ffffffff-ffff-4fff-8fff-ffffffffffff";
          await device.st.commit({ metaPut: { deviceId } });
          device.engine.deviceId = deviceId;
        }
        await evictAttachment(c.engine, BIN);

        const once = await open(),
          split = await open(),
          onceEvicted = await open();
        await evictAttachment(onceEvicted.engine, BIN);

        const diff = order.startsWith("different");
        const winner = diff ? "A" : "V1";
        const first = order.endsWith("B-A") ? b : a;
        const publish = async (dev: typeof a) => {
          const value = dev === a ? winner : diff ? "B" : "V1";
          dev.disk.files.set(BIN, { data: utf8(value), mtimeMs: 20 });
          await dev.engine.pushResolution(BIN, utf8(value), 20);
        };
        await publish(first);
        await c.engine.pull();
        await split.engine.pull();
        await publish(first === a ? b : a);
        await c.engine.pull();
        await split.engine.pull();
        for (const device of [c, split]) {
          expect(device.st.conflicts.size).toBe(1);
          await new Cycle(device.engine, device.disk).run(
            new AbortController().signal
          );
        }
        b.disk.files.delete(BIN);
        await b.engine.change({ kind: "delete", path: BIN });
        const before = await count(c.engine);
        for (const device of [c, split, once, onceEvicted, a, b]) {
          const evicted = device === c || device === onceEvicted;
          await device.engine.pull();
          expect(device.st.files.get(BIN)?.lastCommit.deviceId).toBe(
            a.engine.deviceId
          );
          expect(device.disk.files.has(BIN)).toBe(!evicted);
          if (!evicted)
            expect(decode(device.disk.files.get(BIN)!.data)).toBe(winner);
          expect(
            (await device.st.getAttachmentState()).entries[BIN]?.status
          ).toBe(evicted ? "evicted" : undefined);
          expect(!!(await device.st.getScopeSkipped())[BIN]).toBe(evicted);
          const seen = await device.st.getSeen();
          expect(seen?.[a.engine.deviceId]).toBe(1);
          expect(seen?.[b.engine.deviceId]).toBe(2);
          expect(device.st.conflicts.size).toBe(0);
          expect(await device.st.getResolution()).toBeUndefined();
          await new Cycle(device.engine, device.disk).run(
            new AbortController().signal
          );
        }
        await downloadAttachment(c.engine, BIN);
        expect(decode(c.disk.files.get(BIN)!.data)).toBe(winner);
        expect(await count(c.engine)).toBe(before);
        const { createSnapshot } = await import("../src/sync/snapshot-manager");
        await createSnapshot(split.engine);
        const next = await activateCutover(
          { ...split, remote: v.remote, password: "p21" },
          "next21"
        );
        const fresh = await openFreshE2Device(
          v.remote,
          next.finalCardJson,
          "next21"
        );
        expect(decode(fresh.disk.files.get(BIN)!.data)).toBe(winner);
      },
      30_000
    );
    it.each(["put-first", "delete-first"])(
      "第20轮 同摘要重新发布仍是独立版本 %s",
      async (order) => {
        const { Cycle } = await import("../src/sync/cycle");
        const { evictAttachment, downloadAttachment } = await import(
          "../src/sync/attachments"
        );
        const v = await setupE1Vault();
        await pushAt(v, BIN, "V1", 10);
        const cut = await activateCutover(v, "p20");
        const open = () =>
          openFreshE2Device(v.remote, cut.finalCardJson, "p20");
        const a = await open(),
          b = await open(),
          c = await open();
        const devices = order === "delete-first" ? [b, a] : [a, b];
        for (const [i, device] of devices.entries()) {
          const deviceId =
            i === 0
              ? "00000000-0000-4000-8000-000000000001"
              : "ffffffff-ffff-4fff-8fff-ffffffffffff";
          await device.st.commit({ metaPut: { deviceId } });
          device.engine.deviceId = deviceId;
        }
        await evictAttachment(c.engine, BIN);

        const once = await open(),
          split = await open(),
          onceEvicted = await open();
        await evictAttachment(onceEvicted.engine, BIN);
        await a.engine.pushResolution(BIN, utf8("V1"), 20);
        await c.engine.pull();
        await split.engine.pull();
        expect(c.st.files.get(BIN)?.lastCommit.deviceId).toBe(
          a.engine.deviceId
        );
        b.disk.files.delete(BIN);
        await b.engine.change({ kind: "delete", path: BIN });
        const before = await count(c.engine);
        for (const device of [c, split, once, onceEvicted, a, b]) {
          const evicted = device === c || device === onceEvicted;
          await device.engine.pull();
          expect(device.st.files.get(BIN)?.lastCommit.deviceId).toBe(
            a.engine.deviceId
          );
          expect(device.disk.files.has(BIN)).toBe(!evicted);
          if (!evicted)
            expect(decode(device.disk.files.get(BIN)!.data)).toBe("V1");
          expect(
            (await device.st.getAttachmentState()).entries[BIN]?.status
          ).toBe(evicted ? "evicted" : undefined);
          expect(!!(await device.st.getScopeSkipped())[BIN]).toBe(evicted);
          const seen = await device.st.getSeen();
          expect(seen?.[a.engine.deviceId]).toBe(1);
          expect(seen?.[b.engine.deviceId]).toBe(1);
          expect(device.st.conflicts.size).toBe(0);
          expect(await device.st.getResolution()).toBeUndefined();
          await new Cycle(device.engine, device.disk).run(
            new AbortController().signal
          );
        }
        await downloadAttachment(c.engine, BIN);
        expect(decode(c.disk.files.get(BIN)!.data)).toBe("V1");
        expect(await count(c.engine)).toBe(before);
        const { createSnapshot } = await import("../src/sync/snapshot-manager");
        await createSnapshot(once.engine);
        const next = await activateCutover(
          { ...once, remote: v.remote, password: "p20" },
          "next20"
        );
        const fresh = await openFreshE2Device(
          v.remote,
          next.finalCardJson,
          "next20"
        );
        expect(decode(fresh.disk.files.get(BIN)!.data)).toBe("V1");
      },
      30_000
    );
    it.each(["split", "put-first", "delete-first"])(
      "第19轮 释放后并发修改胜过删除 %s",
      async (order) => {
        const { Cycle } = await import("../src/sync/cycle");
        const { evictAttachment, downloadAttachment } = await import(
          "../src/sync/attachments"
        );
        const v = await setupE1Vault();
        await pushAt(v, BIN, "V1", 10);
        const cut = await activateCutover(v, "p19");
        const open = () =>
          openFreshE2Device(v.remote, cut.finalCardJson, "p19");
        const a = await open(),
          b = await open(),
          c = await open();
        const devices = order === "delete-first" ? [b, a] : [a, b];
        for (const [i, device] of devices.entries()) {
          const deviceId =
            i === 0
              ? "00000000-0000-4000-8000-000000000001"
              : "ffffffff-ffff-4fff-8fff-ffffffffffff";
          await device.st.commit({ metaPut: { deviceId } });
          device.engine.deviceId = deviceId;
        }
        await evictAttachment(c.engine, BIN);
        const del = async () => {
          b.disk.files.delete(BIN);
          await b.engine.change({ kind: "delete", path: BIN });
        };
        if (order === "delete-first") await del();
        await pushAt(a, BIN, "V2", 20);
        if (order === "split") await c.engine.pull();
        if (order !== "delete-first") await del();
        const before = await count(c.engine);
        const report = await c.engine.pull();
        expect(c.st.files.get(BIN)?.blob.plainSha256).toBe(
          await sha256(utf8("V2"))
        );
        await new Cycle(c.engine, c.disk).run(new AbortController().signal);
        expect(await count(c.engine)).toBe(before);
        expect(
          report.changes.some((x) => x.path === BIN && x.action === "delete")
        ).toBe(false);
        expect(c.disk.files.has(BIN)).toBe(false);
        expect((await c.st.getAttachmentState()).entries[BIN]?.status).toBe(
          "evicted"
        );
        await downloadAttachment(c.engine, BIN);
        expect(decode(c.disk.files.get(BIN)!.data)).toBe("V2");
      },
      30_000
    );
    it("第19轮 fresh 落账后放宽上限并取消忽略，物化再断电", async () => {
      const v = await setupE1Vault();
      const data = new Uint8Array(6 * 1024 * 1024);
      v.disk.files.set(BIN, { data, mtimeMs: 10 });
      await v.engine.push(BIN, data, 10);
      await pushAt(v, "hidden.bin", "unignored", 11);
      const cut = await activateCutover(v, "p19");
      const st = await StateStore.open("fresh19-" + crypto.randomUUID());
      const u = await unlockVaultV2({
        remote: v.remote,
        state: st,
        password: "p19",
        recoveryCard: cut.finalCardJson,
      });
      const disk = memDisk();
      disk.ignored = (p) => p === "hidden.bin";
      disk.exceedsLimit = (size) => size > 5 * 1024 * 1024;
      const engine = await SyncEngine.open(
        v.remote,
        st,
        u.session,
        disk as unknown as Disk,
        false
      );
      const { initFreshEpochDevice } = await import(
        "../src/sync/epoch-fresh-init"
      );
      const init = () =>
        initFreshEpochDevice({
          engine,
          verifyLocalDiskEmpty: async () => disk.files.size === 0,
        });
      const before = await count(engine);
      const commit = st.commit.bind(st);
      st.commit = async (batch) => {
        await commit(batch);
        if (batch.metaPut?.appliedRootSha256) throw Error("power");
      };
      await expect(init()).rejects.toThrow("power");
      st.commit = commit;
      disk.ignored = () => false;
      disk.exceedsLimit = (size) => size > 10 * 1024 * 1024;
      const apply = disk.apply.bind(disk);
      disk.apply = async (...args) => {
        await apply(...args);
        throw Error("disk-power");
      };
      await expect(init()).rejects.toThrow("disk-power");
      disk.apply = apply;
      await init();
      expect(await sha256(disk.files.get(BIN)!.data)).toBe(await sha256(data));
      expect(decode(disk.files.get("hidden.bin")!.data)).toBe("unignored");
      expect(await st.getScopeSkipped()).toEqual({});
      expect((await st.getAttachmentState()).entries).toEqual({});
      expect(await count(engine)).toBe(before);
    }, 30_000);
    it("第18轮 fresh 超限及忽略目标 rename 落账断电恢复", async () => {
      const v = await setupE1Vault();
      const data = new Uint8Array(6 * 1024 * 1024);
      data[125] = 1;
      v.disk.files.set(BIN, { data, mtimeMs: 10 });
      await v.engine.push(BIN, data, 10);
      v.disk.files.set("delta.bin", { data, mtimeMs: 11 });
      await v.engine.push("delta.bin", data, 11);
      const cut = await activateCutover(v, "mobile17");
      const x = await openFreshE2Device(
        v.remote,
        cut.finalCardJson,
        "mobile17"
      );
      for (const [from, to] of [
        [BIN, "b.pdf"],
        ["delta.bin", "hidden.bin"],
      ]) {
        x.disk.files.set(to, x.disk.files.get(from)!);
        x.disk.files.delete(from);
        await x.engine.change({ kind: "rename", from, to });
      }
      const st = await StateStore.open("mobile17-" + crypto.randomUUID());
      const u = await unlockVaultV2({
        remote: v.remote,
        state: st,
        password: "mobile17",
        recoveryCard: cut.finalCardJson,
      });
      const disk = memDisk();
      disk.ignored = (p) => p === "hidden.bin";
      const read = disk.read.bind(disk);
      disk.read = async (p) => {
        if (disk.ignored(p)) throw new Error("Protected local path");
        return read(p);
      };
      disk.exceedsLimit = (size) => size > 5 * 1024 * 1024;
      const engine = await SyncEngine.open(
        v.remote,
        st,
        u.session,
        disk as unknown as Disk,
        false
      );
      const { initFreshEpochDevice } = await import(
        "../src/sync/epoch-fresh-init"
      );
      const init = () =>
        initFreshEpochDevice({
          engine,
          verifyLocalDiskEmpty: async () => disk.files.size === 0,
        });
      const commit = st.commit.bind(st);
      st.commit = async (batch) => {
        await commit(batch);
        if (batch.scopeSkipped?.["b.pdf"]?.kind === "rename-target")
          throw new Error("root-power");
      };
      const before = await count(engine);
      await expect(init()).rejects.toThrow("root-power");
      st.commit = commit;
      await init();
      await engine.pull();
      expect(await count(engine)).toBe(before);

      const skipped = await st.getScopeSkipped();
      for (const old of [BIN, "delta.bin"]) {
        expect(st.files.has(old)).toBe(false);
        expect(skipped[old]).toBeUndefined();
        expect((await st.getAttachmentState()).entries[old]).toBeUndefined();
      }
      expect(skipped["hidden.bin"]?.kind).toBe("rename-target");
      const { downloadAttachment } = await import("../src/sync/attachments");
      await downloadAttachment(engine, "b.pdf", { pin: true });
      expect(await sha256(disk.files.get("b.pdf")!.data)).toBe(
        await sha256(data)
      );
      expect(await count(engine)).toBe(before);
      const { evictAttachment } = await import("../src/sync/attachments");
      await evictAttachment(engine, "b.pdf");
      const local = utf8("recreated");
      disk.files.set("b.pdf", { data: local, mtimeMs: 101 });
      const next = await activateCutover(
        { ...x, remote: v.remote, password: "mobile17" },
        "mobile18"
      );
      const unlocked = await unlockVaultV2({
        remote: v.remote,
        state: st,
        password: "mobile18",
        recoveryCard: next.finalCardJson,
      });
      const joined = await SyncEngine.open(
        v.remote,
        st,
        unlocked.session,
        disk as unknown as Disk,
        false
      );
      const { joinEpoch } = await import("../src/sync/engine-join");
      expect(
        (
          await joinEpoch({
            engine: joined,
            password: "mobile18",
            secretKeyEncoded: next.skE,
            priorSession: u.session,
            confirmDeletes: true,
          })
        ).status
      ).toBe("completed");
      expect((await st.getScopeSkipped())["b.pdf"]).toBeUndefined();
      expect((await st.getAttachmentState()).entries["b.pdf"]).toBeUndefined();
      expect(st.files.get("b.pdf")?.blob.plainSha256).toBe(await sha256(local));
      expect(disk.files.get("b.pdf")?.data).toEqual(local);
    }, 30_000);
    it("第17轮 E2 手机根与增量超限，根落账断电恢复后按需下载", async () => {
      const v = await setupE1Vault();
      const data = new Uint8Array(6 * 1024 * 1024);
      data[125] = 1;
      v.disk.files.set(BIN, { data, mtimeMs: 10 });
      await v.engine.push(BIN, data, 10);
      const cut = await activateCutover(v, "mobile17");
      const x = await openFreshE2Device(
        v.remote,
        cut.finalCardJson,
        "mobile17"
      );
      x.disk.files.set("delta.bin", { data, mtimeMs: 11 });
      await x.engine.push("delta.bin", data, 11);
      const st = await StateStore.open("mobile17-" + crypto.randomUUID());
      const u = await unlockVaultV2({
        remote: v.remote,
        state: st,
        password: "mobile17",
        recoveryCard: cut.finalCardJson,
      });
      const disk = memDisk();
      disk.exceedsLimit = (size) => size > 5 * 1024 * 1024;
      const engine = await SyncEngine.open(
        v.remote,
        st,
        u.session,
        disk as unknown as Disk,
        false
      );
      const { initFreshEpochDevice } = await import(
        "../src/sync/epoch-fresh-init"
      );
      const init = () =>
        initFreshEpochDevice({
          engine,
          verifyLocalDiskEmpty: async () => disk.files.size === 0,
        });
      const commit = st.commit.bind(st);
      st.commit = async (batch) => {
        await commit(batch);
        if (batch.metaPut?.appliedRootSha256) throw new Error("root-power");
      };
      const before = await count(engine);
      await expect(init()).rejects.toThrow("root-power");
      st.commit = commit;
      await init();
      await engine.pull();
      expect(await count(engine)).toBe(before);
      x.disk.files.set("new.bin", { data, mtimeMs: 13 });
      await x.engine.push("new.bin", data, 13);
      const next = await activateCutover(
        { ...x, remote: v.remote, password: "mobile17" },
        "mobile18"
      );
      const unlocked = await unlockVaultV2({
        remote: v.remote,
        state: st,
        password: "mobile18",
        recoveryCard: next.finalCardJson,
      });
      const joined = await SyncEngine.open(
        v.remote,
        st,
        unlocked.session,
        disk as unknown as Disk,
        false
      );
      const { joinEpoch } = await import("../src/sync/engine-join");
      const countBefore = await count(joined);
      expect(
        (
          await joinEpoch({
            engine: joined,
            password: "mobile18",
            secretKeyEncoded: next.skE,
            priorSession: u.session,
            confirmDeletes: true,
          })
        ).status
      ).toBe("completed");
      const { downloadAttachment } = await import("../src/sync/attachments");
      for (const p of [BIN, "delta.bin", "new.bin"]) {
        expect(disk.files.has(p)).toBe(false);
        expect((await st.getAttachmentState()).entries[p]?.status).toBe(
          "cloud-only"
        );
        await downloadAttachment(joined, p, { pin: true });
        expect(await sha256(disk.files.get(p)!.data)).toBe(await sha256(data));
      }
      await joined.pull();
      expect(await count(joined)).toBe(countBefore);
    }, 30_000);
    async function concurrent() {
      const pw: Pw = (n) => `r16-tips-${n}`;
      const { v, cut } = await setupCleanAlign("r16", pw);
      const fresh = () => openFreshE2Device(v.remote, cut.finalCardJson, pw(2));
      const base = await fresh();
      await pushAt(base, BIN, "base", 10);
      const x = await fresh(),
        y = await fresh();
      const [a, z] = x.engine.deviceId < y.engine.deviceId ? [x, y] : [y, x];
      const b = await fresh();
      b.disk.files.set(BIN, { data: utf8("C"), mtimeMs: 20 });
      await pushAt(z, BIN, "E", 30);
      await pushAt(a, BIN, "D", 40);
      return { a, b, base, v, cut, pw };
    }
    it("converged 胜者与认证树顺序相反仍可选择最新", async () => {
      const { a } = await concurrent();
      await a.engine.pull();
      const c = [...a.st.conflicts.values()].find((e) => e.path === BIN)!;
      expect(c.mode).toBe("converged");
      await resolveConflictWithRemote(a.engine, c.id);
      await a.engine.pull();
      expect(decode((await a.disk.read(BIN))!.data)).toBe("E");
      expect(a.st.conflicts.size).toBe(0);
    }, 30_000);
    it.each(["pending", "frozen", "admit", "accounted"])(
      "中断于 %s 后编辑或删除不授权新提交",
      async (stage) => {
        const { b } = await concurrent();
        await b.engine.pull();
        const c = [...b.st.conflicts.values()].find((e) => e.path === BIN)!;
        const before = await count(b.engine);
        const commit = b.st.commit.bind(b.st);
        b.st.commit = async (batch) => {
          const stop =
            (stage === "pending" && batch.resolution?.remoteLatest) ||
            (stage === "frozen" &&
              batch.outbox?.[0]?.state === "BlobsUploaded") ||
            ((stage === "admit" || stage === "accounted") &&
              batch.removeOutbox?.length);
          if (stop && stage === "admit") throw new Error("power");
          await commit(batch);
          if (stop) throw new Error("power");
        };
        await expect(resolveConflictWithRemote(b.engine, c.id)).rejects.toThrow(
          "power"
        );
        b.st.commit = commit;
        const edit = stage === "pending" || stage === "accounted";
        if (edit) b.disk.files.set(BIN, { data: utf8("X"), mtimeMs: 80 });
        else b.disk.files.delete(BIN);
        await expect(resumePendingResolution(b.engine)).rejects.toThrow();
        expect(await count(b.engine)).toBe(
          before + Number(stage === "admit" || stage === "accounted")
        );
        expect(await b.st.outbox()).toEqual([]);
        expect(await b.st.getResolution()).toBeUndefined();
        expect(b.st.conflicts.has(c.id)).toBe(true);
        expect(b.disk.files.has(BIN)).toBe(edit);
        if (edit) expect(decode((await b.disk.read(BIN))!.data)).toBe("X");
      },
      30_000
    );
  });
});
