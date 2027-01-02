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
describe("第 12 轮授权前像与并发收敛（原 round12）", () => {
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

  describe("dot round12 held 逻辑基线、统一裁决权限门与物化状态机", () => {
    it("P0-1 反例 A：远端已认证删除后 held 设备执行真实 Cycle，不回写旧 other、不清冲突", async () => {
      const pw: Pw = (n) => `r12-p01-cycle-${n}`;
      const h = await establishCleanHeld("cycle-del", pw, "edit");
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
      clean.disk.files.delete(P);
      await clean.engine.change({ kind: "delete", path: P });
      await h.engine.pull();
      expect(h.st.files.has(P)).toBe(false);
      expect((await getRetainedUnrecoveredPaths(h.st)).has(P)).toBe(true);

      // 本地磁盘恰好等于旧 ConflictEntry.other（B），逻辑基线却已被认证删除
      h.disk.files.set(P, {
        data: utf8("B"),
        mtimeMs: entry!.other.createdAtMs,
      });
      const cycle = new Cycle(h.engine, h.disk);
      await cycle.run(new AbortController().signal);
      expect(h.st.files.has(P)).toBe(false);
      expect(h.st.conflicts.has(entry!.id)).toBe(true);
      expect((await getRetainedUnrecoveredPaths(h.st)).has(P)).toBe(true);
      expect(decode((await h.disk.read(P))!.data)).toBe("B");
    }, 30_000);

    it.each([
      ["both-once", ["D", "E"], 1],
      ["split-D-then-E", ["D", "E"], 2],
      ["split-E-then-D", ["E", "D"], 2],
    ] as const)(
      "P0-1 反例 B：两设备并发 put D/E（%s）后 state.files 始终等于认证树 canonical（E）",
      async (tag, order, pulls) => {
        const pw: Pw = (n) => `r12-p01-${tag}-${n}`;
        const h = await establishCleanHeld(`conc-${tag}`, pw, "edit");
        const x = await openFreshE2Device(
          h.v.remote,
          h.cut.finalCardJson,
          pw(2)
        );
        const y = await openFreshE2Device(
          h.v.remote,
          h.cut.finalCardJson,
          pw(2)
        );
        const [devD, devE] =
          x.engine.deviceId < y.engine.deviceId ? [x, y] : [y, x];
        const pushVal = async (
          dev: typeof x,
          value: string,
          mtimeMs: number
        ) => {
          dev.disk.files.set(P, { data: utf8(value), mtimeMs });
          await dev.engine.push(P, utf8(value), mtimeMs);
        };
        const canonical = async () => {
          const tree = await loadEpochTreeAtFrontier({
            remote: h.engine.remote,
            state: h.st,
            session: h.engine.session,
          });
          return tree.files.get(P)?.blob.plainSha256 ?? null;
        };
        if (pulls === 1) {
          await pushVal(devD, "D", 20);
          await pushVal(devE, "E", 30);
          await h.engine.pull();
          expect(h.st.files.get(P)?.blob.plainSha256).toBe(await canonical());
          expect(h.st.files.get(P)?.blob.plainSha256).toBe(
            await sha256(utf8("E"))
          );
        } else if (order[0] === "D") {
          await pushVal(devD, "D", 20);
          await h.engine.pull();
          expect(h.st.files.get(P)?.blob.plainSha256).toBe(await canonical());
          expect(h.st.files.get(P)?.blob.plainSha256).toBe(
            await sha256(utf8("D"))
          );
          await pushVal(devE, "E", 30);
          await h.engine.pull();
          expect(h.st.files.get(P)?.blob.plainSha256).toBe(await canonical());
          expect(h.st.files.get(P)?.blob.plainSha256).toBe(
            await sha256(utf8("E"))
          );
        } else {
          await pushVal(devE, "E", 30);
          await h.engine.pull();
          expect(h.st.files.get(P)?.blob.plainSha256).toBe(await canonical());
          expect(h.st.files.get(P)?.blob.plainSha256).toBe(
            await sha256(utf8("E"))
          );
          await pushVal(devD, "D", 20);
          await h.engine.pull();
          expect(h.st.files.get(P)?.blob.plainSha256).toBe(await canonical());
          expect(h.st.files.get(P)?.blob.plainSha256).toBe(
            await sha256(utf8("E"))
          );
        }
        expect((await getRetainedUnrecoveredPaths(h.st)).has(P)).toBe(true);
        expect(decode((await h.disk.read(P))!.data)).toBe("C");
      },
      30_000
    );

    it("P0-2 真实 Controller 入口与普通 resolver、批量入口、Outbox 均拒绝 held", async () => {
      const pw: Pw = (n) => `r12-p02-gate-${n}`;
      const held = await establishCleanHeld("gate", pw, "edit");
      const entry = [...held.st.conflicts.values()].find(
        (c) => c.path === P && c.mode === "local-held"
      );
      expect(entry).toBeDefined();
      const before = await count(held.engine);

      const c = Object.create(Controller.prototype) as Record<string, unknown>;
      c.state = held.st;
      c.engine = held.engine;
      c.disk = held.disk;
      c.plugin = {
        app: {
          vault: {
            getAbstractFileByPath: (p: string) => (p === P ? {} : null),
            configDir: ".obsidian",
          },
        },
      };
      c.appId = held.st.vaultAppId;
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
      (c.confirmOverwriteFromRemote as (p: string) => void)(P);
      expect(h.modals).toHaveLength(0);
      expect(h.notices.some((n) => n.includes("保全待裁决"))).toBe(true);
      expect(c.openStatus as ReturnType<typeof vi.fn>).toHaveBeenCalledTimes(1);

      await expect(
        (c.overwriteFromRemote as (p: string) => Promise<unknown>)(P)
      ).rejects.toThrow("保全待裁决");
      expect(h.modals).toHaveLength(0);
      expect(decode((await held.disk.read(P))!.data)).toBe("C");

      await expect(
        resolveConflict(held.engine, entry!.id, { kind: "take-other" })
      ).rejects.toThrow("保全待裁决");
      await expect(
        resolveConflictWithRemote(held.engine, entry!.id)
      ).rejects.toThrow("保全待裁决");
      const batch = await resolveAllConflictsWithRemote(held.engine, [
        entry!.id,
      ]);
      expect(batch.resolved).toEqual([]);
      const failed = batch.failed;
      if (!failed) throw new Error("expected batch failure");
      expect((failed.error as Error).message).toContain("保全待裁决");
      expect(await count(held.engine)).toBe(before);
      expect(await held.st.getResolution()).toBeUndefined();
      expect((await getRetainedUnrecoveredPaths(held.st)).has(P)).toBe(true);
      expect(decode((await held.disk.read(P))!.data)).toBe("C");

      // Outbox 权限门：普通 pending、take-remote pending、错误纪元或缺少确认均不放行 held
      const confirm = heldConfirmations(held.st);
      const base = {
        entryId: "plain",
        phase: "prepared" as const,
        path: P,
        nextBytes: utf8("X"),
        diskSha256: await sha256(utf8("C")),
        mainSha256: await sha256(utf8("X")),
        now: Date.now(),
      };
      const blockedPending = [
        base,
        { ...base, retainedPath: P, retainedAction: "take-remote" },
        {
          ...base,
          retainedPath: P,
          retainedAction: "keep-local",
          retainedEpochId: "wrong-epoch",
          confirmedRetained: confirm,
        },
        {
          ...base,
          retainedPath: P,
          retainedAction: "keep-local",
          retainedEpochId: held.engine.session.epochId,
          confirmedRetained: [],
        },
      ] as const;
      for (const pending of blockedPending) {
        await held.st.commit({
          resolution: { ...pending } as unknown as PendingResolution,
        });
        await expect(
          held.engine.pushResolution(P, utf8("X"), 20)
        ).rejects.toThrow("未裁决保全");
        expect((await getRetainedUnrecoveredPaths(held.st)).has(P)).toBe(true);
        expect(await count(held.engine)).toBe(before);
      }
      await held.st.commit({ resolution: null });
    }, 30_000);

    it("P0-2 断电后改选相反动作：拒绝且不清 pending、不发布", async () => {
      const pw: Pw = (n) => `r12-p02-reverse-${n}`;
      const h = await establishCleanHeld("reverse", pw, "edit");
      const confirm = heldConfirmations(h.st);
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
      expect(await h.st.getResolution()).toMatchObject({
        retainedPath: P,
        retainedAction: "keep-local",
      });
      const afterFirst = await count(h.engine);
      const diskSha = await sha256(utf8("C"));
      await expect(
        resolveRetainedHeld(h.engine, P, "take-remote", undefined, {
          confirmRecords: confirm,
        })
      ).rejects.toThrow("未完成的");
      expect(await h.st.getResolution()).toMatchObject({
        retainedPath: P,
        retainedAction: "keep-local",
      });
      expect(await count(h.engine)).toBe(afterFirst);
      expect(await sha256((await h.disk.read(P))!.data)).toBe(diskSha);
      expect((await getRetainedUnrecoveredPaths(h.st)).has(P)).toBe(true);

      // 反向：take-remote pending 时改选 keep-local 同样拒绝
      const h2 = await establishCleanHeld("reverse2", pw, "edit");
      const confirm2 = heldConfirmations(h2.st);
      const orig2 = h2.st.commit.bind(h2.st);
      let tripped2 = false;
      h2.st.commit = async (batch) => {
        if (!tripped2 && batch.resolution === null) {
          tripped2 = true;
          throw new Error("power-before-finalize");
        }
        return orig2(batch);
      };
      await expect(
        resolveRetainedHeld(h2.engine, P, "take-remote", undefined, {
          confirmRecords: confirm2,
        })
      ).rejects.toThrow("power-before-finalize");
      h2.st.commit = orig2;
      expect(tripped2).toBe(true);
      expect(await h2.st.getResolution()).toMatchObject({
        retainedPath: P,
        retainedAction: "take-remote",
      });
      const afterTake = await count(h2.engine);
      await expect(
        resolveRetainedHeld(h2.engine, P, "keep-local", undefined, {
          confirmRecords: confirm2,
        })
      ).rejects.toThrow("未完成的");
      expect(await h2.st.getResolution()).toMatchObject({
        retainedPath: P,
        retainedAction: "take-remote",
      });
      expect(await count(h2.engine)).toBe(afterTake);
    }, 30_000);

    it("P1-1 take-remote/keep-local 物化后断电均可恢复成功，done 后用户编辑或删除保留 held 与用户内容", async () => {
      const pw: Pw = (n) => `r12-p11-${n}`;

      const crashFinal = async (
        target: Awaited<ReturnType<typeof establishCleanHeld>>,
        action: "keep-local" | "take-remote"
      ) => {
        const confirm = heldConfirmations(target.st);
        const orig = target.st.commit.bind(target.st);
        let tripped = false;
        target.st.commit = async (batch) => {
          if (!tripped && batch.resolution === null) {
            tripped = true;
            throw new Error("power-before-finalize");
          }
          return orig(batch);
        };
        await expect(
          resolveRetainedHeld(target.engine, P, action, undefined, {
            confirmRecords: confirm,
          })
        ).rejects.toThrow("power-before-finalize");
        target.st.commit = orig;
        expect(tripped).toBe(true);
        expect(await target.st.getResolution()).toMatchObject({
          retainedPath: P,
          retainedAction: action,
          retainedFinalize: { done: true },
        });
        return confirm;
      };

      // take-remote：远端最新 E 写盘完成、done 持久化后断电
      const take = await establishCleanHeld("take-resume", pw, "edit");
      const clean = await openFreshE2Device(
        take.v.remote,
        take.cut.finalCardJson,
        pw(2)
      );
      await editP(clean.engine, clean.disk, "E");
      await take.engine.pull();
      expect(take.st.files.get(P)?.blob.plainSha256).toBe(
        await sha256(utf8("E"))
      );
      const takeConfirm = await crashFinal(take, "take-remote");
      expect(decode((await take.disk.read(P))!.data)).toBe("E");
      const takeSt = await reopen(take.st);
      const takeTarget = await enter(
        take.v,
        takeSt,
        take.disk,
        take.cut,
        pw,
        2
      );
      await resolveRetainedHeld(
        takeTarget.engine,
        P,
        "take-remote",
        undefined,
        {
          confirmRecords: takeConfirm,
        }
      );
      expect(decode((await take.disk.read(P))!.data)).toBe("E");
      expect(takeSt.files.get(P)?.blob.plainSha256).toBe(
        await sha256(utf8("E"))
      );
      expect((await getRetainedUnrecoveredPaths(takeSt)).has(P)).toBe(false);
      expect(await takeSt.getResolution()).toBeUndefined();

      // keep-local：发布并物化完成、done 持久化后断电
      const keep = await establishCleanHeld("keep-resume", pw, "edit");
      const keepConfirm = await crashFinal(keep, "keep-local");
      expect(decode((await keep.disk.read(P))!.data)).toBe("C");
      const keepSt = await reopen(keep.st);
      const keepTarget = await enter(
        keep.v,
        keepSt,
        keep.disk,
        keep.cut,
        pw,
        2
      );
      await resolveRetainedHeld(keepTarget.engine, P, "keep-local", undefined, {
        confirmRecords: keepConfirm,
      });
      expect(decode((await keep.disk.read(P))!.data)).toBe("C");
      expect(keepSt.files.get(P)?.blob.plainSha256).toBe(
        await sha256(utf8("C"))
      );
      expect((await getRetainedUnrecoveredPaths(keepSt)).has(P)).toBe(false);
      expect(await keepSt.getResolution()).toBeUndefined();

      // done 后用户编辑：保留 held 与用户新内容，不宣称成功
      const editUser = await establishCleanHeld("take-edit", pw, "edit");
      const editClean = await openFreshE2Device(
        editUser.v.remote,
        editUser.cut.finalCardJson,
        pw(2)
      );
      await editP(editClean.engine, editClean.disk, "E");
      await editUser.engine.pull();
      const editConfirm = await crashFinal(editUser, "take-remote");
      editUser.disk.files.set(P, { data: utf8("USER-EDIT"), mtimeMs: 99 });
      const editSt = await reopen(editUser.st);
      const editTarget = await enter(
        editUser.v,
        editSt,
        editUser.disk,
        editUser.cut,
        pw,
        2
      );
      await expect(
        resolveRetainedHeld(editTarget.engine, P, "take-remote", undefined, {
          confirmRecords: editConfirm,
        })
      ).rejects.toThrow("已被再次修改");
      expect(decode((await editUser.disk.read(P))!.data)).toBe("USER-EDIT");
      expect(editSt.files.get(P)?.blob.plainSha256).toBe(
        await sha256(utf8("E"))
      );
      expect((await getRetainedUnrecoveredPaths(editSt)).has(P)).toBe(true);
      expect(await editSt.getResolution()).toBeUndefined();

      // done 后用户删除：保留 held 与删除状态
      const delUser = await establishCleanHeld("take-del", pw, "edit");
      const delClean = await openFreshE2Device(
        delUser.v.remote,
        delUser.cut.finalCardJson,
        pw(2)
      );
      await editP(delClean.engine, delClean.disk, "E");
      await delUser.engine.pull();
      const delConfirm = await crashFinal(delUser, "take-remote");
      delUser.disk.files.delete(P);
      const delSt = await reopen(delUser.st);
      const delTarget = await enter(
        delUser.v,
        delSt,
        delUser.disk,
        delUser.cut,
        pw,
        2
      );
      await expect(
        resolveRetainedHeld(delTarget.engine, P, "take-remote", undefined, {
          confirmRecords: delConfirm,
        })
      ).rejects.toThrow("已被再次修改");
      expect(await delUser.disk.read(P)).toBeNull();
      expect(delSt.files.get(P)?.blob.plainSha256).toBe(
        await sha256(utf8("E"))
      );
      expect((await getRetainedUnrecoveredPaths(delSt)).has(P)).toBe(true);
      expect(await delSt.getResolution()).toBeUndefined();
    }, 30_000);
  });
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
