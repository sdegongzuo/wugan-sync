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
