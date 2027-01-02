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

describe("第 16-22 轮终态认证裁决与收敛", () => {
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
    it("无冲突远端删除不能用旧行覆盖本地或生成陈旧快照", async () => {
      const v = await setupE1Vault();
      await pushAt(v, BIN, "V1", 10);
      const R = await cutoverDevice(v, "r16-delete");
      v.disk.files.set(BIN, { data: utf8("V2"), mtimeMs: 20 });
      R.disk.files.delete(BIN);
      await R.engine.change({ kind: "delete", path: BIN });
      await v.engine.pull();
      expect(v.st.conflicts.size).toBe(0);
      await expect(overwriteFileFromRemote(v.engine, BIN)).rejects.toThrow();
      expect(decode((await v.disk.read(BIN))!.data)).toBe("V2");
      const { createSnapshot } = await import("../src/sync/snapshot-manager");
      await expect(createSnapshot(v.engine)).rejects.toThrow(/认证/);
      const { evictAttachment, downloadAttachment } = await import(
        "../src/sync/attachments"
      );
      await expect(evictAttachment(v.engine, BIN)).rejects.toThrow(/认证/);
      await expect(downloadAttachment(v.engine, BIN)).rejects.toThrow(/认证/);
      // 16-4 模拟旧客户端生成的快照，seen 已消费删除而 files 仍含 V1。
      const { encodeMetadata } = await import("../src/crypto/envelope");
      const { snapshotObjectKey } = await import(
        "../src/sync/snapshot-manager"
      );
      const snapshot = {
        formatVersion: 1 as const,
        guard: "strict-v1" as const,
        vaultId: v.session.vaultId,
        deviceId: v.engine.deviceId,
        createdAtMs: Date.now(),
        seen: (await v.st.getSeen())!,
        files: [...v.st.files.values()],
      };
      expect(snapshot.files.some((row) => row.path === BIN)).toBe(true);
      const raw = await encodeMetadata(
        v.session.keys.metaKey,
        v.session.vaultId,
        5,
        snapshot
      );
      await v.remote.put(
        snapshotObjectKey({ ...snapshot, contentHash: await sha256(raw) }),
        raw.buffer,
        "application/octet-stream"
      );
      const empty = await cutoverDevice(v, "r17-empty");
      expect(await empty.disk.read(BIN)).toBeNull();
      expect(empty.st.files.has(BIN)).toBe(false);
      const pin = await v.st.getV2VaultPin();
      const secretKeyText = await v.st.getV2SecretKey({
        vaultId: v.session.vaultId,
        genesisSha256: pin!.genesisSha256,
      });
      const { restoreFiles } = await import("../tools/export");
      const exported = await restoreFiles(v.remote, v.password, {
        secretKeyText: secretKeyText!,
      });
      expect(exported.has(BIN)).toBe(false);
      const cut = await activateCutover(R, "r16-next");
      const fresh = await openFreshE2Device(
        v.remote,
        cut.finalCardJson,
        "r16-next"
      );
      expect(fresh.st.files.has(BIN)).toBe(false);
      expect(await fresh.disk.read(BIN)).toBeNull();
    }, 30_000);
    async function concurrent() {
      const pw: Pw = (n) => "r16-tips-" + n;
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
    it("第17轮 已发送未准入时冻结保留授权，重新开放仅落账原候选一次", async () => {
      const { b, base, v, pw } = await concurrent();
      await b.engine.pull();
      const c = [...b.st.conflicts.values()].find((e) => e.path === BIN)!;
      const commit = b.st.commit.bind(b.st);
      b.st.commit = async (batch) => {
        await commit(batch);
        if (batch.outbox?.[0]?.state === "CommitUploaded")
          throw new Error("cut-power");
      };
      const before = await count(b.engine);
      await expect(resolveConflictWithRemote(b.engine, c.id)).rejects.toThrow(
        "cut-power"
      );
      b.st.commit = commit;
      const pending = await b.st.getResolution();
      const original = (await b.st.outbox())[0];
      const args = {
        remote: v.remote,
        state: base.st,
        session: base.engine.session,
        newPassword: pw(3),
        stage1SecretsConfirmed: true,
      };
      const prep = await prepareEpochCutover(args);
      const freeze = {
        remote: v.remote,
        state: base.st,
        sourceSession: base.engine.session,
        password: pw(3),
        secretKeyEncoded: prep.secretKeyEncoded,
      };
      await freezeEpochCutover(freeze);
      await expect(resumePendingResolution(b.engine)).rejects.toThrow();
      expect(await b.st.getResolution()).toEqual(pending);
      expect((await b.st.outbox())[0].commitBytesSha256).toBe(
        original.commitBytesSha256
      );
      await expect(
        resolveConflict(b.engine, c.id, { kind: "keep-current" })
      ).rejects.toThrow();
      const { abandonEpochCutover } = await import("../src/sync/epoch-cutover");
      await abandonEpochCutover(freeze);
      await expect(b.engine.pull()).rejects.toThrow();
      expect(await count(b.engine)).toBe(before);
      await resumePendingResolution(b.engine);
      expect(await count(b.engine)).toBe(before + 1);
      expect(await b.st.getResolution()).toBeUndefined();
      expect(await b.st.outbox()).toEqual([]);
    }, 30_000);
    it.each([
      "after",
      "before-power",
      "after-power",
      "after-done",
      "original",
      "target",
      "edit",
    ])(
      "第24轮 存活行写盘前后恢复 %s",
      async (mode) => {
        const { Cycle } = await import("../src/sync/cycle");
        const { retainedConfirmationFor } = await import(
          "../src/sync/epoch-join-guard"
        );
        const { resolveRetainedHeld } = await import("../src/sync/conflicts");
        const v = await setupE1Vault();
        await pushAt(v, BIN, "base", 10);
        const cut = await activateCutover(v, "p24");
        const open = () =>
          openFreshE2Device(v.remote, cut.finalCardJson, "p24");
        const a = await open(),
          b = await open(),
          z = await open();
        await pushAt(b, BIN, "B", 30);
        await z.engine.pull();
        await pushAt(a, BIN, "A", 20);
        b.disk.files.delete(BIN);
        await b.engine.change({ kind: "delete", path: BIN });
        const before = await count(z.engine);
        const apply = z.disk.apply.bind(z.disk);
        const commit = z.st.commit.bind(z.st);
        z.disk.apply = async (...args) => {
          if (mode === "before-power" || mode === "original")
            throw Error("power");
          await apply(...args);
          if (mode === "after-power" || mode === "target" || mode === "edit")
            throw Error("power");
          if (mode === "after") z.disk.files.delete(BIN);
        };
        z.st.commit = async (batch) => {
          if (
            mode === "after-done" &&
            batch.seen?.[b.engine.deviceId] === 2 &&
            batch.seen?.[a.engine.deviceId] === 1
          )
            throw Error("power");
          await commit(batch);
        };
        if (mode === "after") await z.engine.pull();
        else await expect(z.engine.pull()).rejects.toThrow("power");
        z.disk.apply = apply;
        z.st.commit = commit;
        const unchanged = mode === "original" || mode === "target";
        if (mode === "edit")
          z.disk.files.set(BIN, { data: utf8("user"), mtimeMs: 42 });
        else if (!unchanged) z.disk.files.delete(BIN);
        const appId = z.st.vaultAppId;
        z.st.close();
        z.st = await StateStore.open(appId);
        z.engine = await SyncEngine.open(
          v.remote,
          z.st,
          z.session,
          z.disk as unknown as Disk,
          false
        );
        for (let i = 0; i < 2; i++) {
          await z.engine.pull();
          await new Cycle(z.engine, z.disk).run(new AbortController().signal);
          if (unchanged || mode === "edit")
            expect(decode(z.disk.files.get(BIN)!.data)).toBe(
              unchanged ? "A" : "user"
            );
          else expect(z.disk.files.has(BIN)).toBe(false);
          expect(z.st.files.get(BIN)?.lastCommit.deviceId).toBe(
            a.engine.deviceId
          );
          expect(await count(z.engine)).toBe(before);
        }
        const rows = z.st
          .getRetainedUnrecovered()
          .filter((x) => x.path === BIN);
        if (unchanged) {
          expect(rows).toHaveLength(0);
          return;
        }
        expect(rows).toHaveLength(1);
        expect(rows[0].deleted).toBe(mode !== "edit");
        const keep = mode === "after-done";
        await resolveRetainedHeld(
          z.engine,
          BIN,
          keep ? "keep-local" : "take-remote",
          undefined,
          { confirmRecords: rows.map(retainedConfirmationFor) }
        );
        expect(z.st.getRetainedUnrecovered()).toHaveLength(0);
        if (keep) expect(z.disk.files.has(BIN)).toBe(false);
        else expect(decode(z.disk.files.get(BIN)!.data)).toBe("A");
        expect(await count(z.engine)).toBe(before + (keep ? 1 : 0));
      },
      30_000
    );
    it.each([true, false])(
      "第23轮 混合前缀只见 B，迟到 A 与 B 删除同批，aFirst=%s",
      async (aFirst) => {
        const { Cycle } = await import("../src/sync/cycle");
        const { evictAttachment, downloadAttachment } = await import(
          "../src/sync/attachments"
        );
        const v = await setupE1Vault();
        await pushAt(v, BIN, "base", 10);
        const cut = await activateCutover(v, "p23");
        const open = () =>
          openFreshE2Device(v.remote, cut.finalCardJson, "p23");
        const a = await open(),
          b = await open(),
          z = await open(),
          edited = await open(),
          raced = await open(),
          evicted = await open(),
          normal = await open();
        for (const [i, dev] of (aFirst ? [a, b] : [b, a]).entries()) {
          const deviceId = "00000000-0000-4000-8000-00000000000" + (i + 1);
          await dev.st.commit({ metaPut: { deviceId } });
          dev.engine.deviceId = deviceId;
        }
        const now = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(now + 60000);
        try {
          await pushAt(b, BIN, "B", 30);
        } finally {
          clock.mockRestore();
        }
        for (const dev of [z, edited, evicted, normal, raced])
          await dev.engine.pull();
        await evictAttachment(evicted.engine, BIN);
        edited.disk.files.set(BIN, {
          data: utf8("unsaved-local"),
          mtimeMs: 40,
        });
        const apply = raced.disk.apply.bind(raced.disk);
        raced.disk.apply = async (...args) => {
          await apply(...args);
          raced.disk.files.set(BIN, {
            data: utf8("unsaved-local"),
            mtimeMs: 41,
          });
        };
        await pushAt(a, BIN, "A", 20);
        b.disk.files.delete(BIN);
        await b.engine.change({ kind: "delete", path: BIN });
        const before = await count(z.engine);
        const commit = z.st.commit.bind(z.st);
        z.st.commit = async (batch) => {
          const final =
            batch.seen?.[b.engine.deviceId] === 2 &&
            batch.seen?.[a.engine.deviceId] === 1;
          if (final && aFirst) throw Error("power");
          await commit(batch);
          if (final && !aFirst) throw Error("power");
        };
        await expect(z.engine.pull()).rejects.toThrow("power");
        z.st.commit = commit;
        z.engine = await SyncEngine.open(
          v.remote,
          z.st,
          z.session,
          z.disk as unknown as Disk,
          false
        );
        for (const dev of [normal, z, evicted, edited, raced]) {
          await dev.engine.pull();
          expect(dev.st.files.get(BIN)?.lastCommit.deviceId).toBe(
            a.engine.deviceId
          );
          if (dev === edited || dev === raced)
            expect([...dev.st.conflicts.values()]).toContainEqual(
              expect.objectContaining({ path: BIN, mode: "local-held" })
            );
          else expect(dev.st.conflicts.size).toBe(0);
          if (dev === evicted) {
            expect(dev.disk.files.has(BIN)).toBe(false);
            expect(
              (await dev.st.getAttachmentState()).entries[BIN]?.plainSha256
            ).toBe(await sha256(utf8("A")));
          } else
            expect(decode(dev.disk.files.get(BIN)!.data)).toBe(
              dev === edited || dev === raced ? "unsaved-local" : "A"
            );
          await new Cycle(dev.engine, dev.disk).run(
            new AbortController().signal
          );
        }
        expect(await count(z.engine)).toBe(before);
        await downloadAttachment(evicted.engine, BIN);
        expect(decode(evicted.disk.files.get(BIN)!.data)).toBe("A");
        const fresh = await open();
        expect(decode(fresh.disk.files.get(BIN)!.data)).toBe("A");
        const value = decode(z.disk.files.get(BIN)!.data) + "-local";
        await pushAt(z, BIN, value, 50);
        await fresh.engine.pull();
        expect(decode(fresh.disk.files.get(BIN)!.data)).toBe("A-local");
      },
      30_000
    );
    it("第22轮 所有并发写入都已被各自删除，无存活冲突", async () => {
      const v = await setupE1Vault();
      await pushAt(v, BIN, "V1", 10);
      const cut = await activateCutover(v, "all22");
      const open = () =>
        openFreshE2Device(v.remote, cut.finalCardJson, "all22");
      const a = await open(),
        b = await open(),
        z = await open();
      const { evictAttachment } = await import("../src/sync/attachments");
      await evictAttachment(z.engine, BIN);
      for (const writer of [a, b]) {
        await writer.engine.pushResolution(BIN, utf8("V1"), 20);
        await z.engine.pull();
      }
      expect(z.st.conflicts.size).toBe(1);
      for (const writer of [a, b]) {
        writer.disk.files.delete(BIN);
        await writer.engine.change({ kind: "delete", path: BIN });
      }
      const before = await count(z.engine);
      await z.engine.pull();
      expect(z.st.files.has(BIN)).toBe(false);
      expect(z.st.conflicts.size).toBe(0);
      expect((await z.st.getScopeSkipped())[BIN]).toBeUndefined();
      expect((await z.st.getAttachmentState()).entries[BIN]).toBeUndefined();
      const { createSnapshot } = await import("../src/sync/snapshot-manager");
      await createSnapshot(z.engine);
      expect(await count(z.engine)).toBe(before);
    }, 30_000);
    it.each([false, true])(
      "第22轮 三写两删，同批/分批/断电 reverse=%s",
      async (reverse) => {
        const { Cycle } = await import("../src/sync/cycle");
        const { evictAttachment, downloadAttachment } = await import(
          "../src/sync/attachments"
        );
        const v = await setupE1Vault();
        await pushAt(v, BIN, "V1", 10);
        const cut = await activateCutover(v, "p22");
        const open = () =>
          openFreshE2Device(v.remote, cut.finalCardJson, "p22");
        const a = await open(),
          b = await open(),
          c = await open(),
          z = await open(),
          split = await open(),
          normal = await open();
        const writers = reverse ? [a, c, b] : [a, b, c];
        for (const [i, device] of writers.entries()) {
          const deviceId = "00000000-0000-4000-8000-00000000000" + (i + 1);
          await device.st.commit({ metaPut: { deviceId } });
          device.engine.deviceId = deviceId;
        }
        await evictAttachment(z.engine, BIN);
        await evictAttachment(split.engine, BIN);
        for (const writer of [a, b, c]) {
          const data = utf8(reverse ? writer.engine.deviceId : "V1");
          writer.disk.files.set(BIN, { data, mtimeMs: 20 });
          await writer.engine.pushResolution(BIN, data, 20);
          for (const observer of [z, split, normal])
            await observer.engine.pull();
        }
        expect(z.st.conflicts.size).toBe(2);
        for (const writer of writers.slice(1)) {
          writer.disk.files.delete(BIN);
          await writer.engine.change({ kind: "delete", path: BIN });
          await split.engine.pull();
        }
        const before = await count(z.engine);
        const commit = z.st.commit.bind(z.st);
        z.st.commit = async (batch) => {
          const final =
            batch.seen?.[b.engine.deviceId] === 2 &&
            batch.seen?.[c.engine.deviceId] === 2;
          if (final && !reverse) throw Error("power");
          await commit(batch);
          if (final && reverse) throw Error("power");
        };
        await expect(z.engine.pull()).rejects.toThrow("power");
        z.st.commit = commit;
        z.engine = await SyncEngine.open(
          v.remote,
          z.st,
          z.session,
          z.disk as unknown as Disk,
          false
        );
        for (const device of [z, split, normal, a, b, c]) {
          await device.engine.pull();
          expect(device.st.conflicts.size).toBe(0);
          expect(device.st.files.get(BIN)?.lastCommit.deviceId).toBe(
            a.engine.deviceId
          );
          const absent = device === z || device === split;
          expect(device.disk.files.has(BIN)).toBe(!absent);
          expect(
            (await device.st.getAttachmentState()).entries[BIN]?.status
          ).toBe(absent ? "evicted" : undefined);
          await new Cycle(device.engine, device.disk).run(
            new AbortController().signal
          );
        }
        expect(await count(z.engine)).toBe(before);
        await downloadAttachment(z.engine, BIN);
        const { createSnapshot } = await import("../src/sync/snapshot-manager");
        await createSnapshot(z.engine);
        const next = await activateCutover(
          { ...z, remote: v.remote, password: "p22" },
          "next22"
        );
        const fresh = await openFreshE2Device(
          v.remote,
          next.finalCardJson,
          "next22"
        );
        expect(decode(fresh.disk.files.get(BIN)!.data)).toBe(
          reverse ? a.engine.deviceId : "V1"
        );
      },
      30_000
    );
  });
});
