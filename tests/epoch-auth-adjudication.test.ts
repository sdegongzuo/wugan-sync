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
      let s = this.textContent;
      for (const c of this.children) {
        s += "\n" + (c instanceof ModalEl ? c.allText() : c.textContent);
      }
      return s;
    }
  }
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

describe("第 13 轮认证裁决（原 round13）", () => {
  const P = "doc.md";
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

  async function cutoverDevice(v: Device, label: string) {
    const st = await StateStore.open(
      `r12-cdev-${label}-${crypto.randomUUID()}`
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

  function heldConfirmations(st: StateStore, path = P) {
    return st
      .getRetainedUnrecovered()
      .filter((r) => r.path === path)
      .map(retainedConfirmationFor);
  }

  async function pushP(
    dev: { disk: ReturnType<typeof memDisk>; engine: SyncEngine },
    value: string,
    mtimeMs: number
  ) {
    const data = utf8(value);
    dev.disk.files.set(P, { data, mtimeMs });
    await dev.engine.push(P, data, mtimeMs);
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

  describe("dot round13 授权前像、认证逻辑行与已消费前沿规范化", () => {
    it("P0-1 首次最终物化计划前断电 × 用户编辑/删除：停止旧决定并保留新内容", async () => {
      const crashFirstPlan = async (
        target: Awaited<ReturnType<typeof establishCleanHeld>>,
        action: "keep-local" | "take-remote"
      ) => {
        const confirm = heldConfirmations(target.st);
        const orig = target.st.commit.bind(target.st);
        let tripped = false;
        target.st.commit = async (batch) => {
          const res = batch.resolution;
          if (
            !tripped &&
            res &&
            res.retainedPath &&
            res.retainedFinalize &&
            !res.retainedFinalize.done
          ) {
            tripped = true;
            throw new Error("power-before-first-plan");
          }
          return orig(batch);
        };
        await expect(
          resolveRetainedHeld(target.engine, P, action, undefined, {
            confirmRecords: confirm,
          })
        ).rejects.toThrow("power-before-first-plan");
        target.st.commit = orig;
        expect(tripped).toBe(true);
        const pending = await target.st.getResolution();
        expect(pending).toMatchObject({
          retainedPath: P,
          retainedAction: action,
        });
        expect(pending?.retainedFinalize).toBeUndefined();
      };

      for (const action of ["take-remote", "keep-local"] as const) {
        for (const mutation of ["edit", "delete"] as const) {
          const pw: Pw = (n) => `r13-p01-first-${action}-${mutation}-${n}`;
          const t = await establishCleanHeld(
            `first-${action}-${mutation}`,
            pw,
            "edit"
          );
          await crashFirstPlan(t, action);
          if (mutation === "edit")
            t.disk.files.set(P, { data: utf8("X"), mtimeMs: 99 });
          else t.disk.files.delete(P);
          const st = await reopen(t.st);
          const target = await enter(t.v, st, t.disk, t.cut, pw, 2);
          const before = await count(target.engine);
          const confirm = heldConfirmations(st);
          await expect(
            resolveRetainedHeld(target.engine, P, action, undefined, {
              confirmRecords: confirm,
            })
          ).rejects.toThrow("已被再次修改");
          expect(await count(target.engine)).toBe(before);
          expect(await st.getResolution()).toBeUndefined();
          expect((await getRetainedUnrecoveredPaths(st)).has(P)).toBe(true);
          expect(
            [...st.conflicts.values()].some(
              (c) => c.path === P && c.mode === "local-held"
            )
          ).toBe(true);
          if (mutation === "edit")
            expect(decode((await t.disk.read(P))!.data)).toBe("X");
          else expect(await t.disk.read(P)).toBeNull();
        }
      }
    }, 30_000);

    it("P0-1 旧计划重建间隙：无新编辑按新目标物化，用户新编辑保留并以旧前像拒绝重建", async () => {
      const pw: Pw = (n) => `r13-p01-gap-${n}`;

      // 无用户编辑：远端目标更新为 T2，重建仅使用已核验前像 C
      const t = await establishCleanHeld("gap-rebuild", pw, "edit");
      const clean = await openFreshE2Device(
        t.v.remote,
        t.cut.finalCardJson,
        pw(2)
      );
      await editP(clean.engine, clean.disk, "E");
      await t.engine.pull();
      expect(t.st.files.get(P)?.blob.plainSha256).toBe(await sha256(utf8("E")));
      const confirm = heldConfirmations(t.st);
      const origApply = t.disk.apply;
      let tripped = false;
      t.disk.apply = async (op, content) => {
        if (!tripped && op.kind === "put" && op.path === P) {
          tripped = true;
          throw new Error("power-before-materialize");
        }
        return origApply.call(t.disk, op, content);
      };
      await expect(
        resolveRetainedHeld(t.engine, P, "take-remote", undefined, {
          confirmRecords: confirm,
        })
      ).rejects.toThrow("power-before-materialize");
      t.disk.apply = origApply;
      expect(tripped).toBe(true);
      const oldPlan = (await t.st.getResolution())?.retainedFinalize;
      expect(oldPlan).toMatchObject({
        done: false,
        targetSha256: await sha256(utf8("E")),
      });
      await editP(clean.engine, clean.disk, "T2");
      const st = await reopen(t.st);
      const target = await enter(t.v, st, t.disk, t.cut, pw, 2);
      const before = await count(target.engine);
      await resolveRetainedHeld(target.engine, P, "take-remote", undefined, {
        confirmRecords: heldConfirmations(st),
      });
      expect(await count(target.engine)).toBe(before);
      expect(decode((await t.disk.read(P))!.data)).toBe("T2");
      expect(st.files.get(P)?.blob.plainSha256).toBe(await sha256(utf8("T2")));
      expect((await getRetainedUnrecoveredPaths(st)).has(P)).toBe(false);
      expect(await st.getResolution()).toBeUndefined();

      // 用户新编辑 X：旧计划前像 C、目标 E，现值 X 必须拒绝且保留 X
      const t2 = await establishCleanHeld("gap-edit", pw, "edit");
      const clean2 = await openFreshE2Device(
        t2.v.remote,
        t2.cut.finalCardJson,
        pw(2)
      );
      await editP(clean2.engine, clean2.disk, "E");
      await t2.engine.pull();
      const confirm2 = heldConfirmations(t2.st);
      const origApply2 = t2.disk.apply;
      let tripped2 = false;
      t2.disk.apply = async (op, content) => {
        if (!tripped2 && op.kind === "put" && op.path === P) {
          tripped2 = true;
          throw new Error("power-before-materialize");
        }
        return origApply2.call(t2.disk, op, content);
      };
      await expect(
        resolveRetainedHeld(t2.engine, P, "take-remote", undefined, {
          confirmRecords: confirm2,
        })
      ).rejects.toThrow("power-before-materialize");
      t2.disk.apply = origApply2;
      expect(tripped2).toBe(true);
      expect((await t2.st.getResolution())?.retainedFinalize).toMatchObject({
        done: false,
        beforeSha256: await sha256(utf8("C")),
      });
      t2.disk.files.set(P, { data: utf8("X"), mtimeMs: 99 });
      const st2 = await reopen(t2.st);
      const target2 = await enter(t2.v, st2, t2.disk, t2.cut, pw, 2);
      const before2 = await count(target2.engine);
      await expect(
        resolveRetainedHeld(target2.engine, P, "take-remote", undefined, {
          confirmRecords: heldConfirmations(st2),
        })
      ).rejects.toThrow("已被再次修改");
      expect(await count(target2.engine)).toBe(before2);
      expect(decode((await t2.disk.read(P))!.data)).toBe("X");
      expect((await getRetainedUnrecoveredPaths(st2)).has(P)).toBe(true);
      expect(
        [...st2.conflicts.values()].some(
          (c) => c.path === P && c.mode === "local-held"
        )
      ).toBe(true);
      expect(await st2.getResolution()).toBeUndefined();
    }, 30_000);

    it("P0-2 普通 local-held 冲突后远端合法删除：笔记菜单覆盖不复活、零新 admit", async () => {
      const pw: Pw = (n) => `r13-p02-menu-${n}`;
      const { v, cut } = await setupCleanAlign("p02-menu", pw);
      const A = await openFreshE2Device(v.remote, cut.finalCardJson, pw(2));
      const B = await openFreshE2Device(v.remote, cut.finalCardJson, pw(2));
      const BIN = "bin.dat";
      await pushAt(A, BIN, "base", 10);
      await B.engine.pull();
      expect(B.st.files.get(BIN)?.blob.plainSha256).toBe(
        await sha256(utf8("base"))
      );
      expect(decode((await B.disk.read(BIN))!.data)).toBe("base");
      // B 本地有未发布编辑 C；A 提交 B，二进制文件不能文本合并
      B.disk.files.set(BIN, { data: utf8("C"), mtimeMs: 20 });
      await pushAt(A, BIN, "B", 30);
      await B.engine.pull();
      const conflict = [...B.st.conflicts.values()].find((c) => c.path === BIN);
      expect(conflict).toBeDefined();
      expect(conflict!.mode).toBe("local-held");
      expect(conflict!.other.plainSha256).toBe(await sha256(utf8("B")));
      expect((await getRetainedUnrecoveredPaths(B.st)).has(BIN)).toBe(false);
      expect(decode((await B.disk.read(BIN))!.data)).toBe("C");
      // A 合法删除 B；B 拉取后认证逻辑行缺行，磁盘保留 C 与旧冲突
      A.disk.files.delete(BIN);
      await A.engine.change({ kind: "delete", path: BIN });
      await B.engine.pull();
      expect(B.st.files.has(BIN)).toBe(false);
      expect(B.st.conflicts.has(conflict!.id)).toBe(true);
      expect(decode((await B.disk.read(BIN))!.data)).toBe("C");

      // 笔记菜单入口不再被 held 权限门误拦
      const c = Object.create(Controller.prototype) as Record<string, unknown>;
      c.state = B.st;
      c.engine = B.engine;
      c.disk = B.disk;
      c.plugin = {
        app: {
          vault: {
            getAbstractFileByPath: (p: string) => (p === BIN ? {} : null),
            configDir: ".obsidian",
          },
        },
      };
      c.appId = B.st.vaultAppId;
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
      (c.confirmOverwriteFromRemote as (p: string) => void)(BIN);
      expect(h.modals).toHaveLength(1);
      expect(h.notices.some((n) => n.includes("保全待裁决"))).toBe(false);

      const before = await count(B.engine);
      const res = await overwriteFileFromRemote(B.engine, BIN);
      expect(res.status).toBe("resolved-conflict");
      expect(await count(B.engine)).toBe(before);
      expect(await B.st.getResolution()).toBeUndefined();
      expect(B.st.files.has(BIN)).toBe(false);
      expect(await B.disk.read(BIN)).toBeNull();
      expect([...B.st.conflicts.values()].some((e) => e.path === BIN)).toBe(
        false
      );
      expect(await B.st.pending()).toEqual([]);
      // 对方拉取不出现已删除文件复活，admission 计数零增长
      await A.engine.pull();
      expect(A.st.files.has(BIN)).toBe(false);
      expect(await A.disk.read(BIN)).toBeNull();
      expect(await count(A.engine)).toBe(before);
    }, 30_000);

    it("P1-1 已消费前沿后注入无关提交 F：held canonical 仍为 E 且 marker 清除", async () => {
      const pw: Pw = (n) => `r13-p11-f-${n}`;
      const h = await establishCleanHeld("p11-f", pw, "edit");
      const x = await openFreshE2Device(h.v.remote, h.cut.finalCardJson, pw(2));
      const y = await openFreshE2Device(h.v.remote, h.cut.finalCardJson, pw(2));
      const z = await openFreshE2Device(h.v.remote, h.cut.finalCardJson, pw(2));
      const [devD, devE] =
        x.engine.deviceId < y.engine.deviceId ? [x, y] : [y, x];
      const canonicalE = await sha256(utf8("E"));
      const shaD = await sha256(utf8("D"));
      await pushP(devE, "E", 30);
      await h.engine.pull();
      expect(h.st.files.get(P)?.blob.plainSha256).toBe(canonicalE);
      await pushP(devD, "D", 20);
      const origCommit = h.st.commit.bind(h.st);
      let injected = false;
      h.st.commit = async (batch) => {
        if (
          !injected &&
          batch.metaPut &&
          HELD_CANONICAL_PENDING_META_KEY in batch.metaPut
        ) {
          injected = true;
          z.disk.files.set("other.md", { data: utf8("F"), mtimeMs: 40 });
          await z.engine.push("other.md", utf8("F"), 40);
        }
        return origCommit(batch);
      };
      await h.engine.pull();
      h.st.commit = origCommit;
      expect(injected).toBe(true);
      expect(h.st.files.get(P)?.blob.plainSha256).toBe(canonicalE);
      expect(h.st.files.get(P)?.blob.plainSha256).not.toBe(shaD);
      expect(
        await h.st.getMeta(HELD_CANONICAL_PENDING_META_KEY)
      ).toBeUndefined();
      expect((await getRetainedUnrecoveredPaths(h.st)).has(P)).toBe(true);
      expect(decode((await h.disk.read(P))!.data)).toBe("C");
      await h.engine.pull();
      expect(h.st.files.get("other.md")?.blob.plainSha256).toBe(
        await sha256(utf8("F"))
      );
    }, 30_000);

    it("P1-1 规范化提交前断电：marker 保留，重启再拉取恢复 canonical E 并清 marker", async () => {
      const pw: Pw = (n) => `r13-p11-crash-${n}`;
      const h = await establishCleanHeld("p11-crash", pw, "edit");
      const x = await openFreshE2Device(h.v.remote, h.cut.finalCardJson, pw(2));
      const y = await openFreshE2Device(h.v.remote, h.cut.finalCardJson, pw(2));
      const [devD, devE] =
        x.engine.deviceId < y.engine.deviceId ? [x, y] : [y, x];
      const canonicalE = await sha256(utf8("E"));
      const shaD = await sha256(utf8("D"));
      await pushP(devE, "E", 30);
      await h.engine.pull();
      expect(h.st.files.get(P)?.blob.plainSha256).toBe(canonicalE);
      await pushP(devD, "D", 20);
      const origCommit = h.st.commit.bind(h.st);
      let tripped = false;
      h.st.commit = async (batch) => {
        if (
          !tripped &&
          batch.metaDelete?.includes(HELD_CANONICAL_PENDING_META_KEY)
        ) {
          tripped = true;
          throw new Error("power-before-canonical");
        }
        return origCommit(batch);
      };
      await expect(h.engine.pull()).rejects.toThrow("power-before-canonical");
      h.st.commit = origCommit;
      expect(tripped).toBe(true);
      expect(h.st.files.get(P)?.blob.plainSha256).toBe(shaD);
      expect(await h.st.getMeta(HELD_CANONICAL_PENDING_META_KEY)).toBeDefined();
      const st = await reopen(h.st);
      expect(await st.getMeta(HELD_CANONICAL_PENDING_META_KEY)).toBeDefined();
      const target = await enter(h.v, st, h.disk, h.cut, pw, 2);
      await target.engine.pull();
      expect(st.files.get(P)?.blob.plainSha256).toBe(canonicalE);
      expect(await st.getMeta(HELD_CANONICAL_PENDING_META_KEY)).toBeUndefined();
      expect((await getRetainedUnrecoveredPaths(st)).has(P)).toBe(true);
      expect(decode((await h.disk.read(P))!.data)).toBe("C");
    }, 30_000);
  });
  it("第16轮认证裁决 retained 采用远端先收敛并发版本", async () => {
    const pw: Pw = (n) => "r16-held-" + n;
    const h = await establishCleanHeld("r16-held", pw, "edit");
    const fresh = () =>
      openFreshE2Device(h.v.remote, h.cut.finalCardJson, pw(2));
    const x = await fresh(),
      y = await fresh();
    await pushP(x, "D", 30);
    await pushP(y, "E", 40);
    await h.engine.pull();
    const before = await count(h.engine);
    const sha = h.st.files.get(P)!.blob.plainSha256;
    await resolveRetainedHeld(h.engine, P, "take-remote", undefined, {
      confirmRecords: heldConfirmations(h.st),
    });
    expect(await count(h.engine)).toBe(before + 1);
    expect(heldConfirmations(h.st)).toEqual([]);
    expect(await sha256((await h.disk.read(P))!.data)).toBe(sha);
    expect(
      (
        await loadEpochTreeAtFrontier({
          remote: h.v.remote,
          state: h.st,
          session: h.engine.session,
        })
      ).unresolvedConcurrentPaths
    ).toEqual([]);
  }, 30_000);
});

describe("第 14 轮终态认证裁决（原 round14）", () => {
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

  describe("dot round14 认证状态读取、授权互斥、冻结规范化与并发 tips 收敛", () => {
    it("P0-1 E1 已 bootstrap：本地冲突后远端删除，采用最新零新 admit 删除本地且不复活 A", async () => {
      const v = await setupE1Vault();
      v.disk.files.set(BIN, { data: utf8("A"), mtimeMs: 10 });
      await v.engine.push(BIN, utf8("A"), 10);
      const R = await cutoverDevice(v, "p01-e1");
      // R 已拉取 A，本地修改为 B 后推送；v 本地未发布修改 C 形成 local-held 冲突
      v.disk.files.set(BIN, { data: utf8("C"), mtimeMs: 20 });
      await pushAt(R, BIN, "B", 30);
      await v.engine.pull();
      const conflict = [...v.st.conflicts.values()].find((c) => c.path === BIN);
      expect(conflict).toBeDefined();
      expect(conflict!.mode).toBe("local-held");
      expect(conflict!.other.plainSha256).toBe(await sha256(utf8("B")));
      // R 合法删除 BIN，v 拉取后认证逻辑行缺行、磁盘保留 C 与冲突
      R.disk.files.delete(BIN);
      await R.engine.change({ kind: "delete", path: BIN });
      await v.engine.pull();
      expect(v.st.files.has(BIN)).toBe(false);
      expect(v.st.conflicts.has(conflict!.id)).toBe(true);
      expect(decode((await v.disk.read(BIN))!.data)).toBe("C");

      const before = await count(v.engine);
      const res = await overwriteFileFromRemote(v.engine, BIN);
      expect(res.status).toBe("resolved-conflict");
      expect(await count(v.engine)).toBe(before);
      expect(await v.st.getResolution()).toBeUndefined();
      expect(v.st.files.has(BIN)).toBe(false);
      expect(await v.disk.read(BIN)).toBeNull();
      expect([...v.st.conflicts.values()].some((e) => e.path === BIN)).toBe(
        false
      );
      // 另一方拉取不出现 A/B/C 复活
      await R.engine.pull();
      expect(R.st.files.has(BIN)).toBe(false);
      expect(await R.disk.read(BIN)).toBeNull();
      expect(await count(R.engine)).toBe(before);
    }, 30_000);

    it("P0-2 历史 pending 遇远端删除：状态面板采用最新被明确拒绝且零新 admit/不清 pending", async () => {
      const pw: Pw = (n) => `r14-p02-hist-${n}`;
      const { v, cut } = await setupCleanAlign("p02-hist", pw);
      const A = await openFreshE2Device(v.remote, cut.finalCardJson, pw(2));
      const B = await openFreshE2Device(v.remote, cut.finalCardJson, pw(2));
      await pushAt(A, BIN, "base", 10);
      await B.engine.pull();
      B.disk.files.set(BIN, { data: utf8("C"), mtimeMs: 20 });
      await pushAt(A, BIN, "B", 30);
      await B.engine.pull();
      const conflict = [...B.st.conflicts.values()].find((c) => c.path === BIN);
      expect(conflict).toBeDefined();
      expect(conflict!.mode).toBe("local-held");
      // 历史 take-other pending：首次物化写盘前断电，保留历史授权与冲突
      const origApply = B.disk.apply;
      let tripped = false;
      B.disk.apply = async (op, content) => {
        if (!tripped && op.kind === "put" && op.path === BIN) {
          tripped = true;
          throw new Error("power-before-history");
        }
        return origApply.call(B.disk, op, content);
      };
      await expect(
        resolveConflict(B.engine, conflict!.id, { kind: "take-other" })
      ).rejects.toThrow("power-before-history");
      B.disk.apply = origApply;
      expect(tripped).toBe(true);
      expect(await B.st.getResolution()).toMatchObject({
        authorizationKind: "history",
        actionKey: resolutionActionKey({ kind: "take-other" }),
      });
      // 远端合法删除 BIN；B 拉取后认证逻辑行缺行，冲突与历史 pending 仍在
      A.disk.files.delete(BIN);
      await A.engine.change({ kind: "delete", path: BIN });
      await B.engine.pull();
      expect(B.st.files.has(BIN)).toBe(false);
      expect(B.st.conflicts.has(conflict!.id)).toBe(true);
      expect(decode((await B.disk.read(BIN))!.data)).toBe("C");

      const before = await count(B.engine);
      const c = makeController(B);
      const actions = (
        c.statusActions as () => {
          overwriteConflict: (id: string) => Promise<void>;
        }
      ).call(c);
      await expect(actions.overwriteConflict(conflict!.id)).rejects.toThrow(
        "历史裁决"
      );
      expect(await count(B.engine)).toBe(before);
      expect(await B.st.getResolution()).toMatchObject({
        authorizationKind: "history",
        actionKey: resolutionActionKey({ kind: "take-other" }),
      });
      expect(B.st.conflicts.has(conflict!.id)).toBe(true);
      expect(B.st.files.has(BIN)).toBe(false);
      expect(decode((await B.disk.read(BIN))!.data)).toBe("C");
      // 不发布旧冲突版本 B 复活
      await A.engine.pull();
      expect(A.st.files.has(BIN)).toBe(false);
      expect(await A.disk.read(BIN)).toBeNull();
      expect(await count(A.engine)).toBe(before);
    }, 30_000);

    it("P1-1 规范化前断电后另一设备冻结纪元：重启 pull 从冻结前缀恢复 canonical 并清 marker", async () => {
      const pw: Pw = (n) => `r14-p11-freeze-${n}`;
      const v = await setupE1Vault();
      await editP(v.engine, v.disk, "A");
      const c = await cutoverDevice(v, "p11-freeze");
      await editP(c.engine, c.disk, "B");
      const cut = await activateCutover(c, pw(2));
      // 建立 E2 held 冲突状态
      const base = await enter(v, v.st, v.disk, cut, pw, 2);
      const origApply = v.disk.apply;
      v.disk.apply = async (op, content) => {
        if ((op.kind === "put" || op.kind === "delete") && op.path === P)
          throw new Error("power-before-apply");
        return origApply.call(v.disk, op, content);
      };
      const { joinEpoch } = await import("../src/sync/engine-join");
      await expect(
        joinEpoch({
          engine: base.engine,
          password: pw(2),
          secretKeyEncoded: cut.skE,
          priorSession: v.session,
          confirmDeletes: true,
        })
      ).rejects.toThrow("power-before-apply");
      v.disk.apply = origApply;
      v.disk.files.set(P, { data: utf8("C"), mtimeMs: 90 });
      const st = await reopen(v.st);
      const target = await enter(v, st, v.disk, cut, pw, 2);
      const { joinEpoch: join2 } = await import("../src/sync/engine-join");
      const r = await join2({
        engine: target.engine,
        password: pw(2),
        secretKeyEncoded: cut.skE,
        priorSession: v.session,
        confirmDeletes: true,
      });
      expect(r.status).toBe("completed");
      const x = await openFreshE2Device(v.remote, cut.finalCardJson, pw(2));
      const y = await openFreshE2Device(v.remote, cut.finalCardJson, pw(2));
      const [devD, devE] =
        x.engine.deviceId < y.engine.deviceId ? [x, y] : [y, x];
      const canonicalE = await sha256(utf8("E"));
      await pushAt(devE, P, "E", 30);
      await target.engine.pull();
      expect(st.files.get(P)?.blob.plainSha256).toBe(canonicalE);
      await pushAt(devD, P, "D", 20);
      const origCommit = st.commit.bind(st);
      let tripped = false;
      st.commit = async (batch) => {
        if (
          !tripped &&
          batch.metaDelete?.includes(HELD_CANONICAL_PENDING_META_KEY)
        ) {
          tripped = true;
          throw new Error("power-before-canonical");
        }
        return origCommit(batch);
      };
      await expect(target.engine.pull()).rejects.toThrow(
        "power-before-canonical"
      );
      st.commit = origCommit;
      expect(tripped).toBe(true);
      expect(await st.getMeta(HELD_CANONICAL_PENDING_META_KEY)).toBeDefined();
      // 另一干净设备冻结当前纪元（FROZEN），固定认证前缀
      const prep = await prepareEpochCutover({
        remote: v.remote,
        state: devE.st,
        session: devE.session,
        newPassword: pw(3),
        stage1SecretsConfirmed: true,
      });
      await freezeEpochCutover({
        remote: v.remote,
        state: devE.st,
        sourceSession: devE.session,
        password: pw(3),
        secretKeyEncoded: prep.secretKeyEncoded,
      });
      // 重启后从冻结前缀安全归约 canonical，且仅在规范化成功后清 marker
      const st2 = await reopen(st);
      expect(await st2.getMeta(HELD_CANONICAL_PENDING_META_KEY)).toBeDefined();
      const restarted = await enter(v, st2, v.disk, cut, pw, 2);
      await restarted.engine.pull();
      expect(st2.files.get(P)?.blob.plainSha256).toBe(canonicalE);
      expect(
        await st2.getMeta(HELD_CANONICAL_PENDING_META_KEY)
      ).toBeUndefined();
      expect((await getRetainedUnrecoveredPaths(st2)).has(P)).toBe(true);
      expect(decode((await v.disk.read(P))!.data)).toBe("C");
    }, 30_000);

    it("P1-2 两设备并发二进制 put D/E：采用最新发布覆盖裁决提交后才清冲突，随后再次切钥成功", async () => {
      const pw: Pw = (n) => `r14-p12-tips-${n}`;
      const { v, cut } = await setupCleanAlign("p12-tips", pw);
      const A = await openFreshE2Device(v.remote, cut.finalCardJson, pw(2));
      const B = await openFreshE2Device(v.remote, cut.finalCardJson, pw(2));
      await pushAt(A, BIN, "base", 10);
      await B.engine.pull();
      B.disk.files.set(BIN, { data: utf8("C"), mtimeMs: 20 });
      await pushAt(A, BIN, "B", 30);
      await B.engine.pull();
      const conflict = [...B.st.conflicts.values()].find((c) => c.path === BIN);
      expect(conflict).toBeDefined();
      expect(conflict!.mode).toBe("local-held");
      // 两设备并发二进制 put D/E，形成真正多因果 tips
      const x = await openFreshE2Device(v.remote, cut.finalCardJson, pw(2));
      const y = await openFreshE2Device(v.remote, cut.finalCardJson, pw(2));
      await pushAt(x, BIN, "D", 40);
      await pushAt(y, BIN, "E", 50);
      await B.engine.pull();
      expect(decode((await B.disk.read(BIN))!.data)).toBe("C");
      const currentConflict = [...B.st.conflicts.values()].find(
        (c) => c.path === BIN
      );
      expect(currentConflict).toBeDefined();
      const preTree = await loadEpochTreeAtFrontier({
        remote: v.remote,
        state: B.st,
        session: B.engine.session,
        allowFrozen: true,
      });
      expect(preTree.unresolvedConcurrentPaths).toContain(BIN);
      const canonicalShaD = await sha256(utf8("D"));
      const canonicalShaE = await sha256(utf8("E"));
      const expectedSha = preTree.files.get(BIN)?.blob.plainSha256;
      expect([canonicalShaD, canonicalShaE]).toContain(expectedSha);
      const expectedText = expectedSha === canonicalShaD ? "D" : "E";
      const before = await count(B.engine);
      const res = await resolveConflictWithRemote(
        B.engine,
        currentConflict!.id
      );
      expect(res.path).toBe(BIN);
      // 多 tip 必须形成覆盖全部 tips 的认证裁决提交（+1 admit），随后才清冲突并物化 canonical
      expect(await count(B.engine)).toBe(before + 1);
      expect(await B.st.getResolution()).toBeUndefined();
      expect([...B.st.conflicts.values()].some((e) => e.path === BIN)).toBe(
        false
      );
      expect(await B.st.pending()).toEqual([]);
      expect(decode((await B.disk.read(BIN))!.data)).toBe(expectedText);
      expect(B.st.files.get(BIN)?.blob.plainSha256).toBe(expectedSha);
      const tree = await loadEpochTreeAtFrontier({
        remote: v.remote,
        state: B.st,
        session: B.engine.session,
        allowFrozen: true,
      });
      expect(tree.unresolvedConcurrentPaths).toEqual([]);
      expect(tree.files.get(BIN)?.blob.plainSha256).toBe(expectedSha);
      // 再次切钥（E2→E3）端到端成功：建根折叠 epoch2 提交不得再有多 tip 冲突
      const clean = await openFreshE2Device(v.remote, cut.finalCardJson, pw(2));
      await clean.engine.pull();
      const cleanDevice = {
        remote: v.remote,
        st: clean.st,
        session: clean.session,
        engine: clean.engine,
        disk: clean.disk,
        password: pw(2),
      } as unknown as Device;
      const prep = await prepareEpochCutover({
        remote: v.remote,
        state: clean.st,
        session: clean.session,
        newPassword: pw(3),
        stage1SecretsConfirmed: true,
      });
      await freezeEpochCutover({
        remote: v.remote,
        state: clean.st,
        sourceSession: clean.session,
        password: pw(3),
        secretKeyEncoded: prep.secretKeyEncoded,
      });
      const root = await buildEpochCutoverRoot({
        remote: v.remote,
        state: clean.st,
        sourceSession: clean.session,
        password: pw(3),
        secretKeyEncoded: prep.secretKeyEncoded,
      });
      expect(root.finalCardJson).toBeTruthy();
      await confirmEpochCutoverFinalCard({
        state: clean.st,
        password: pw(3),
        secretKeyEncoded: prep.secretKeyEncoded,
        confirmedByUser: true,
      });
      await enterEpochCutoverCommitting({
        remote: v.remote,
        state: clean.st,
        sourceSession: clean.session,
        password: pw(3),
        secretKeyEncoded: prep.secretKeyEncoded,
        confirmFinalCardBackedUp: true,
      });
      const act = await sendEpochCutoverActivation({
        remote: v.remote,
        state: clean.st,
        sourceSession: clean.session,
        password: pw(3),
        secretKeyEncoded: prep.secretKeyEncoded,
      });
      expect(act.activated).toBe(true);
      expect(act.session.epoch).toBe(3);
      expect(cleanDevice.remote).toBe(v.remote);
    }, 30_000);

    it("P1-2 并发 tips 为删除与重命名时采用最新拒绝并保留冲突", async () => {
      const pw: Pw = (n) => `r14-p12-del-${n}`;
      const { v, cut } = await setupCleanAlign("p12-del", pw);
      const A = await openFreshE2Device(v.remote, cut.finalCardJson, pw(2));
      const B = await openFreshE2Device(v.remote, cut.finalCardJson, pw(2));
      await pushAt(A, BIN, "base", 10);
      await B.engine.pull();
      B.disk.files.set(BIN, { data: utf8("C"), mtimeMs: 20 });
      await pushAt(A, BIN, "B", 30);
      await B.engine.pull();
      const x = await openFreshE2Device(v.remote, cut.finalCardJson, pw(2));
      const y = await openFreshE2Device(v.remote, cut.finalCardJson, pw(2));
      // 两 tips 均以 B 为 base：x 删除 BIN，y 重命名 BIN→Q
      x.disk.files.delete(BIN);
      await x.engine.change({ kind: "delete", path: BIN });
      y.disk.files.delete(BIN);
      y.disk.files.set("q.md", { data: utf8("B"), mtimeMs: 40 });
      await y.engine.change({ kind: "rename", from: BIN, to: "q.md" });
      await B.engine.pull();
      const tree = await loadEpochTreeAtFrontier({
        remote: v.remote,
        state: B.st,
        session: B.engine.session,
        allowFrozen: true,
      });
      expect(tree.unresolvedConcurrentPaths).toEqual([BIN]);
      expect(tree.files.has(BIN)).toBe(false);
      const currentConflict = [...B.st.conflicts.values()].find(
        (c) => c.path === BIN
      );
      expect(currentConflict).toBeDefined();
      const before = await count(B.engine);
      await expect(
        resolveConflictWithRemote(B.engine, currentConflict!.id)
      ).rejects.toThrow("采用结果为删除");
      expect(await count(B.engine)).toBe(before);
      expect(await B.st.getResolution()).toBeUndefined();
      expect(B.st.conflicts.has(currentConflict!.id)).toBe(true);
      expect(decode((await B.disk.read(BIN))!.data)).toBe("C");
    }, 30_000);
  });
});
