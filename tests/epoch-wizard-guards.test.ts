import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { decode, sha256, utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import {
  confirmAndBootstrapAdmission,
  isAdmissionActive,
  readAdmission,
} from "../src/sync/admission-io";
import { type Disk, SyncEngine } from "../src/sync/engine";
import { joinEpoch, listArchivedJoins } from "../src/sync/engine-join";
import {
  freezeEpochCutover,
  peekEpochCutoverIndex,
  prepareEpochCutover,
} from "../src/sync/epoch-cutover";
import { initFreshEpochDevice } from "../src/sync/epoch-fresh-init";
import { admissionKeyFor, commitKeyFor } from "../src/sync/epoch-ns";
import { EPOCH_SWEEP_META_KEY } from "../src/sync/epoch-sweep";
import {
  commitPreparedVaultV2,
  prepareVaultV2Draft,
  unlockVaultV2,
} from "../src/sync/vault-v2";
import { Controller } from "../src/ui/controller";
import {
  EpochArchiveModal,
  EpochCutoverWizardModal,
  EpochJoinWizardModal,
  EpochSweepWizardModal,
} from "../src/ui/epoch-security-modal";
import {
  activateCutover,
  memDisk,
  openFreshE2Device,
  setupE1Vault,
} from "./epoch-round2-helpers";
import { sleep, waitIdle } from "./helpers/obsidian-dom";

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
  notices: [] as string[],
  modals: [] as unknown[],
}));

vi.mock("obsidian", () => {
  class FakeEl {
    children: FakeEl[] = [];
    textContent = "";
    type = "";
    isConnected = true;
    style: Record<string, string> = {};
    constructor(public isRoot = false) {}
    createEl(_tag: string, opts?: { text?: string; cls?: string }) {
      const c = new FakeEl(false);
      if (opts?.text) c.textContent = opts.text;
      this.children.push(c);
      return c;
    }
    createDiv() {
      const c = new FakeEl(false);
      this.children.push(c);
      return c;
    }
    createSpan(opts?: { text?: string }) {
      const c = new FakeEl(false);
      if (opts?.text) c.textContent = opts.text;
      this.children.push(c);
      return c;
    }
    empty() {
      this.children = [];
      if (this.isRoot) h.controls.length = 0;
    }
    setText(t: string) {
      this.textContent = t;
    }
    addClass() {}
    removeClass() {}
    setAttribute() {}
    setAttr() {}
  }

  class Modal {
    contentEl = new FakeEl(true);
    title = "";
    constructor(_app?: unknown) {
      h.modals.push(this);
    }
    setTitle(t: string) {
      this.title = t;
    }
    open() {
      this.onOpen();
    }
    close() {
      this.onClose();
    }
    onOpen() {}
    onClose() {}
  }

  class Notice {
    constructor(msg?: unknown) {
      h.notices.push(String(msg));
    }
    hide() {}
    setMessage() {}
  }

  class Setting {
    private name = "";
    constructor(private el: FakeEl) {}
    setName(n: string) {
      this.name = String(n);
      return this;
    }
    setDesc(_d?: unknown) {
      return this;
    }
    setHeading() {
      return this;
    }
    addText(cb: (t: unknown) => void) {
      let onC: (v: string) => void = () => {};
      const t = {
        inputEl: { type: "text", value: "", style: {} },
        onChange(c: (v: string) => void) {
          onC = c;
          return t;
        },
        setValue(v: string) {
          t.inputEl.value = v;
          return t;
        },
        setPlaceholder() {
          return t;
        },
      };
      h.controls.push({
        kind: "text",
        name: this.name,
        change: (v: string) => onC(v),
      });
      cb(t);
      return this;
    }
    addDropdown(cb: (d: unknown) => void) {
      const rec: Record<string, unknown> = {
        kind: "dropdown",
        name: this.name,
        options: [] as Array<{ label: string; value: string }>,
        value: "",
        change: (_v: string) => {},
      };
      const d = {
        addOption(value: string, label: string) {
          (rec.options as Array<{ label: string; value: string }>).push({
            label,
            value,
          });
          return d;
        },
        addOptions(
          opts: Array<{ textLabel?: string; value: string }> | undefined
        ) {
          for (const o of opts ?? [])
            (rec.options as Array<{ label: string; value: string }>).push({
              label: o.textLabel ?? o.value,
              value: o.value,
            });
          return d;
        },
        setValue(v: string) {
          rec.value = v;
          return d;
        },
        onChange(fn: (v: string) => void) {
          rec.change = fn;
          return d;
        },
      };
      h.controls.push(rec);
      if (cb) cb(d);
      return this;
    }
    addToggle(cb: (tg: unknown) => void) {
      let onC: (v: boolean) => void = () => {};
      const tg = {
        onChange(c: (v: boolean) => void) {
          onC = c;
          return tg;
        },
        setValue(_v: boolean) {
          return tg;
        },
      };
      h.controls.push({
        kind: "toggle",
        name: this.name,
        set: (v: boolean) => onC(v),
      });
      cb(tg);
      return this;
    }
    addButton(cb: (b: unknown) => void) {
      const rec: Record<string, unknown> = {
        kind: "button",
        name: this.name,
        label: "",
        disabled: false,
        click: () => {},
      };
      const b = {
        setButtonText(s: string) {
          rec.label = s;
          return b;
        },
        setCta() {
          return b;
        },
        setWarning() {
          return b;
        },
        setDisabled(d: boolean) {
          rec.disabled = d;
          return b;
        },
        onClick(fn: () => void) {
          rec.click = fn;
          return b;
        },
        setTooltip() {
          return b;
        },
      };
      h.controls.push(rec);
      cb(b);
      return this;
    }
    addExtraButton() {
      return this;
    }
  }

  return {
    ItemView: class {},
    Modal,
    Notice,
    Platform: {
      isDesktop: true,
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
      throw new Error("network disabled in unit test");
    },
  };
});
describe("第 3 轮向导守卫（原 round3-ui）", () => {
  function textControl(namePart: string) {
    const c = h.controls.find(
      (x) => x.kind === "text" && String(x.name).includes(namePart)
    );
    if (!c)
      throw new Error(
        "text control not found: " +
          namePart +
          " in " +
          JSON.stringify(h.controls.map((x) => x.name))
      );
    return c as { change: (v: string) => void };
  }

  function toggleControl(namePart: string) {
    const c = h.controls.find(
      (x) => x.kind === "toggle" && String(x.name).includes(namePart)
    );
    if (!c) throw new Error("toggle control not found: " + namePart);
    return c as { set: (v: boolean) => void };
  }

  function buttonControl(labelPart: string) {
    const c = h.controls.find(
      (x) => x.kind === "button" && String(x.label).includes(labelPart)
    );
    if (!c)
      throw new Error(
        "button not found: " +
          labelPart +
          " labels=" +
          JSON.stringify(
            h.controls.filter((x) => x.kind === "button").map((x) => x.label)
          )
      );
    return c as { click: () => void; disabled: boolean };
  }

  function trackWrites(remote: {
    put: (...a: never[]) => Promise<unknown>;
    appendObject?: (...a: never[]) => Promise<unknown>;
    delete: (...a: never[]) => Promise<unknown>;
  }) {
    const c = { put: 0, append: 0, del: 0 };
    const op = remote.put.bind(remote) as (...a: never[]) => Promise<unknown>;
    const oa = remote.appendObject!.bind(remote) as (
      ...a: never[]
    ) => Promise<unknown>;
    const od = remote.delete.bind(remote) as (
      ...a: never[]
    ) => Promise<unknown>;
    remote.put = (async (...a: never[]) => {
      c.put++;
      return op(...a);
    }) as never;
    remote.appendObject = (async (...a: never[]) => {
      c.append++;
      return oa(...a);
    }) as never;
    remote.delete = (async (...a: never[]) => {
      c.del++;
      return od(...a);
    }) as never;
    return c;
  }

  async function setupUnbootstrappedE1(password: string) {
    const remote = (await import("./epoch-round2-helpers")).ossRemote();
    const st = await StateStore.open("r3-ui-unboot-" + crypto.randomUUID());
    await prepareVaultV2Draft({
      state: st,
      password,
      updateMode: "oss-append-log",
    });
    const out = await commitPreparedVaultV2({ remote, state: st, password });
    const session = out.session;
    const disk = memDisk();
    const engine = await SyncEngine.open(
      remote,
      st,
      session,
      disk as unknown as Disk,
      false
    );
    return { remote, st, session, engine, disk, password };
  }

  describe("dot 第 3 轮复审：真实 modal/controller 调用链（UI 层）", () => {
    beforeEach(() => {
      h.controls.length = 0;
      h.notices.length = 0;
      h.modals.length = 0;
      if (!(globalThis as unknown as Record<string, unknown>).window)
        (globalThis as unknown as Record<string, unknown>).window = globalThis;
      const nav = globalThis.navigator as unknown as Record<string, unknown>;
      if (!nav || typeof nav !== "object") return;
      try {
        Object.defineProperty(nav, "locks", {
          configurable: true,
          value: {
            request: async (
              _name: string,
              _opts: unknown,
              cb: (lock: { name: string }) => Promise<unknown>
            ) => cb({ name: _name }),
          },
        });
      } catch {}
    });

    it("P0-1 真实 c7LocalScanAndSync：30 文件磁盘缺失只读返回 false、零远端写，prepare/freeze C7 阻断且 freeze 不追加 admission", async () => {
      const v = await setupE1Vault("pw-ui-c7");
      const expected = new Map<string, ReturnType<typeof utf8>>();
      for (let i = 0; i < 30; i++) {
        const p = "notes/f" + i + ".md";
        const data = utf8("c7-body-" + i);
        expected.set(p, data);
        v.disk.files.set(p, { data, mtimeMs: 100 + i });
        await v.engine.push(p, data, 100 + i);
      }
      const diskAny = v.disk as unknown as Record<string, unknown>;
      diskAny.refreshHidden = async () => {};
      diskAny.hiddenStatus = () => ({ trusted: true });

      const c = Object.create(Controller.prototype) as Record<string, unknown>;
      c.state = v.st;
      c.disk = v.disk;
      const c7 = (e: SyncEngine, sig?: AbortSignal) =>
        (
          Controller.prototype as unknown as {
            c7LocalScanAndSync: (
              e: SyncEngine,
              s?: AbortSignal
            ) => Promise<boolean>;
          }
        ).c7LocalScanAndSync.call(c, e, sig);

      expect(await c7(v.engine)).toBe(true);

      const prepClean = await prepareEpochCutover({
        remote: v.remote,
        state: v.st,
        session: v.session,
        newPassword: "pw-ui-c7-e2",
        stage1SecretsConfirmed: true,
        verifyLocalClean: () => c7(v.engine),
      });
      expect(prepClean.secretKeyEncoded).toBeTruthy();

      v.disk.files.clear();
      const w = trackWrites(v.remote);
      const preAdm = await readAdmission(
        { remote: v.remote, state: v.st, session: v.session },
        { full: true }
      );
      expect(await c7(v.engine)).toBe(false);
      expect(w.put).toBe(0);
      expect(w.append).toBe(0);
      expect(w.del).toBe(0);

      await expect(
        prepareEpochCutover({
          remote: v.remote,
          state: v.st,
          session: v.session,
          newPassword: "pw-ui-c7-e2b",
          stage1SecretsConfirmed: true,
          verifyLocalClean: (sig) => c7(v.engine, sig),
        })
      ).rejects.toThrow(/请先执行普通同步/);
      await expect(
        freezeEpochCutover({
          remote: v.remote,
          state: v.st,
          sourceSession: v.session,
          password: "pw-ui-c7-e2",
          secretKeyEncoded: prepClean.secretKeyEncoded,
          verifyLocalClean: (sig) => c7(v.engine, sig),
        })
      ).rejects.toThrow(/请先执行普通同步/);
      expect(w.put).toBe(0);
      expect(w.append).toBe(0);
      expect(w.del).toBe(0);
      const postAdm = await readAdmission(
        { remote: v.remote, state: v.st, session: v.session },
        { full: true }
      );
      expect(postAdm.state.status).toBe("PUBLISHING");
      expect(postAdm.state.lastOffset).toBe(preAdm.state.lastOffset);

      for (const [p, data] of expected)
        v.disk.files.set(p, { data, mtimeMs: 1 });
      expect(await c7(v.engine)).toBe(true);
    }, 30_000);

    it("P1-1 真实 EpochCutoverWizardModal：未勾 C8 拒绝启用，勾选后 runTask signal 贯穿 bootstrap 锁与草稿生成", async () => {
      const v = await setupUnbootstrappedE1("pw-ui-c8-e1");
      const ctrl = new AbortController();
      const lockSignals: Array<AbortSignal | undefined> = [];
      const origPut = v.remote.put.bind(v.remote);
      v.remote.put = (async (
        key: string,
        body: ArrayBuffer,
        ct: string,
        opts?: { signal?: AbortSignal }
      ) => {
        if (key.includes("admission-bootstrap.lock"))
          lockSignals.push(opts?.signal);
        return origPut(key, body, ct, opts);
      }) as typeof v.remote.put;

      const m = new EpochCutoverWizardModal({} as never, {
        remote: v.remote,
        state: v.st,
        getSession: () => v.session,
        runTask: async (fn) => fn(ctrl.signal),
        verifyLocalClean: async () => true,
        onActivated: async () => {},
      });
      await (m as unknown as { init: () => Promise<void> }).init();

      textControl("新同步口令").change("pw-ui-c8-e2");
      textControl("确认新口令").change("pw-ui-c8-e2");
      toggleControl("我已理解撤销范围").set(true);
      buttonControl("生成新纪元密钥草稿").click();
      await waitIdle(m);
      expect(
        h.notices.some((n) => n.includes("首次启用准入协议需先勾选确认 C8"))
      ).toBe(true);
      expect(lockSignals.length).toBe(0);
      expect(await v.remote.get(admissionKeyFor())).toBeNull();

      toggleControl("C8：确认其他客户端已升级").set(true);
      textControl("新同步口令").change("pw-ui-c8-e2");
      textControl("确认新口令").change("pw-ui-c8-e2");
      toggleControl("我已理解撤销范围").set(true);
      buttonControl("生成新纪元密钥草稿").click();
      await waitIdle(m);

      expect(m as unknown as { stage: string }).toMatchObject({
        stage: "draft",
      });
      const adm = await readAdmission(
        { remote: v.remote, state: v.st, session: v.session },
        { full: true }
      );
      expect(adm.state.status).toBe("PUBLISHING");
      expect(
        await isAdmissionActive({
          remote: v.remote,
          state: v.st,
          session: v.session,
        })
      ).toBe(true);
      expect(lockSignals.length).toBeGreaterThan(0);
      expect(lockSignals.every((s) => s === ctrl.signal)).toBe(true);
      expect(await peekEpochCutoverIndex(v.st)).toBeTruthy();
    }, 30_000);

    it("P1-5 Controller.lock 清缓存会话；真实 openEpochJoinForSession 的 join 在 lock 时 signal 中止且不复活启动", async () => {
      const v = await setupE1Vault("pw-ui-p15-e1");
      await v.engine.push("j-base.md", utf8("jbase"), 1);
      const vc = await (async () => {
        const st = await StateStore.open("r3-ui-cdev-" + crypto.randomUUID());
        await st.commit({ vaultId: v.session.vaultId });
        const disk = memDisk();
        const eng = await SyncEngine.open(
          v.remote,
          st,
          v.session,
          disk as unknown as Disk,
          false
        );
        await eng.pull();
        return {
          remote: v.remote,
          st,
          session: v.session,
          engine: eng,
          disk,
          password: v.password,
        };
      })();
      const act = await activateCutover(vc, "pw-ui-p15-e2");

      const stA = await StateStore.open("r3-ui-p15a-" + crypto.randomUUID());
      await stA.commit({ vaultId: v.session.vaultId });
      const uA = await unlockVaultV2({
        remote: v.remote,
        state: stA,
        password: "pw-ui-p15-e2",
        recoveryCard: act.finalCardJson,
      });
      const cA = Object.create(Controller.prototype) as Record<string, unknown>;
      cA.state = stA;
      cA.lockGeneration = 0;
      cA.disposed = false;
      cA.locked = false;
      cA.manual = undefined;
      cA.scheduler = undefined;
      cA.pause = async () => {};
      cA.renderStatus = () => {};
      cA.unreadyEpochSession = uA.session;
      cA.unreadyEpochRemote = v.remote;
      await Controller.prototype.lock.call(cA);
      expect(cA.unreadyEpochSession).toBeUndefined();
      expect(cA.unreadyEpochRemote).toBeUndefined();
      expect(cA.lockGeneration).toBe(1);
      expect(cA.locked).toBe(true);

      const stB = await StateStore.open("r3-ui-p15b-" + crypto.randomUUID());
      await stB.commit({ vaultId: v.session.vaultId });
      const uB = await unlockVaultV2({
        remote: v.remote,
        state: stB,
        password: "pw-ui-p15-e2",
        recoveryCard: act.finalCardJson,
      });
      const diskB = memDisk();
      const c = Object.create(Controller.prototype) as Record<string, unknown>;
      c.state = stB;
      c.disk = diskB;
      c.plugin = { app: {} };
      c.appId = stB.vaultAppId;
      c.lockGeneration = 0;
      c.disposed = false;
      c.locked = false;
      c.manual = undefined;
      c.scheduler = undefined;
      c.pause = async () => {};
      c.renderStatus = () => {};
      let startCalls = 0;
      c.start = async () => {
        startCalls++;
      };
      c.startEpochSession = async () => {
        startCalls++;
      };

      await (
        c as Record<string, unknown> as {
          openEpochJoinForSession: (
            r: typeof v.remote,
            s: typeof uB.session,
            o: { password: string; cardSkEncoded?: string }
          ) => Promise<void>;
        }
      ).openEpochJoinForSession(v.remote, uB.session, {
        password: "pw-ui-p15-e2",
        cardSkEncoded: act.skE,
      });
      const modal = h.modals[h.modals.length - 1] as EpochJoinWizardModal;
      expect(modal).toBeInstanceOf(EpochJoinWizardModal);

      let gateRelease: () => void = () => {};
      const gate = new Promise<void>((r) => {
        gateRelease = r;
      });
      let hitSignal: AbortSignal | undefined;
      const origGet = v.remote.get.bind(v.remote);
      v.remote.get = (async (key: string, opts?: { signal?: AbortSignal }) => {
        if (!hitSignal) {
          hitSignal = opts?.signal;
          await gate;
        }
        return origGet(key, opts);
      }) as typeof v.remote.get;
      const origHead = v.remote.head.bind(v.remote);
      v.remote.head = (async (key: string, sig?: AbortSignal) => {
        if (!hitSignal) {
          hitSignal = sig;
          await gate;
        }
        return origHead(key, sig);
      }) as typeof v.remote.head;

      buttonControl("开始 / 继续数据对账").click();
      for (let i = 0; i < 1500 && !hitSignal; i++) await sleep(10);
      expect(
        hitSignal,
        "modal status=" +
          String((modal as unknown as Record<string, unknown>).status) +
          " notices=" +
          JSON.stringify(h.notices)
      ).toBeTruthy();

      await Controller.prototype.lock.call(c);
      expect(c.lockGeneration).toBe(1);
      for (let i = 0; i < 300 && hitSignal && !hitSignal.aborted; i++)
        await sleep(10);
      expect(hitSignal!.aborted).toBe(true);

      gateRelease();
      v.remote.get = origGet;
      v.remote.head = origHead;
      await waitIdle(modal as unknown as { busy?: boolean }, 30000);
      await sleep(100);
      expect(startCalls).toBe(0);
      expect(c.manual).toBeUndefined();

      const deps = (
        modal as unknown as { deps: { onCompleted: () => Promise<void> } }
      ).deps;
      await expect(deps.onCompleted()).rejects.toThrow(/会话已锁定/);
      expect(startCalls).toBe(0);
    }, 30_000);
  });
});

describe("第 4 轮向导守卫（原 round4-ui）", () => {
  function textControl(namePart: string) {
    const c = h.controls.find(
      (x) => x.kind === "text" && String(x.name).includes(namePart)
    );
    if (!c)
      throw new Error(
        "text control not found: " +
          namePart +
          " in " +
          JSON.stringify(h.controls.map((x) => x.name))
      );
    return c as { change: (v: string) => void };
  }

  function toggleControl(namePart: string) {
    const c = h.controls.find(
      (x) => x.kind === "toggle" && String(x.name).includes(namePart)
    );
    if (!c) throw new Error("toggle control not found: " + namePart);
    return c as { set: (v: boolean) => void };
  }

  function buttonControl(labelPart: string) {
    const c = h.controls.find(
      (x) => x.kind === "button" && String(x.label).includes(labelPart)
    );
    if (!c)
      throw new Error(
        "button not found: " +
          labelPart +
          " labels=" +
          JSON.stringify(
            h.controls.filter((x) => x.kind === "button").map((x) => x.label)
          )
      );
    return c as { click: () => void; disabled: boolean };
  }

  function trackWrites(remote: {
    put: (...a: never[]) => Promise<unknown>;
    appendObject?: (...a: never[]) => Promise<unknown>;
    delete: (...a: never[]) => Promise<unknown>;
  }) {
    const c = { put: 0, append: 0, del: 0 };
    const op = remote.put.bind(remote) as (...a: never[]) => Promise<unknown>;
    const oa = remote.appendObject!.bind(remote) as (
      ...a: never[]
    ) => Promise<unknown>;
    const od = remote.delete.bind(remote) as (
      ...a: never[]
    ) => Promise<unknown>;
    remote.put = (async (...a: never[]) => {
      c.put++;
      return op(...a);
    }) as never;
    remote.appendObject = (async (...a: never[]) => {
      c.append++;
      return oa(...a);
    }) as never;
    remote.delete = (async (...a: never[]) => {
      c.del++;
      return od(...a);
    }) as never;
    return c;
  }

  async function cleanCutoverDevice(
    v: Awaited<ReturnType<typeof setupE1Vault>>,
    label: string
  ) {
    const st = await StateStore.open(
      "r4-ui-cdev-" + label + "-" + crypto.randomUUID()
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

  async function e2World(pwE1: string, pwE2: string, baseText: string) {
    const v = await setupE1Vault(pwE1);
    const base = utf8(baseText);
    await v.engine.push("doc.md", base, 1);
    v.disk.files.set("doc.md", { data: base, mtimeMs: 1 });
    const act = await activateCutover(v, pwE2);
    return { v, base, act };
  }

  function makeC(state: StateStore, disk: unknown, engine?: unknown) {
    const c = Object.create(Controller.prototype) as Record<string, unknown>;
    c.state = state;
    c.disk = disk;
    c.plugin = { app: {} };
    c.appId = state.vaultAppId;
    c.lockGeneration = 0;
    c.disposed = false;
    c.locked = false;
    c.explicitUserLock = false;
    c.manual = undefined;
    c.scheduler = undefined;
    c.ready = false;
    c.writeBlockReason = undefined;
    c.pause = async () => {};
    c.renderStatus = () => {};
    if (engine !== undefined) c.engine = engine;
    return c;
  }

  function trustedDisk(disk: unknown) {
    const d = disk as Record<string, unknown>;
    d.refreshHidden = async () => {};
    d.hiddenStatus = () => ({ trusted: true });
  }

  type Proto = {
    enterEpochAfterAuth: (
      this: unknown,
      args: Record<string, unknown>
    ) => Promise<void>;
    openEpochJoinForSession: (
      this: unknown,
      remote: unknown,
      session: unknown,
      opts?: Record<string, unknown>
    ) => Promise<void>;
    openEpochCutover: (this: unknown) => void;
    openEpochSweep: (this: unknown) => void;
    lock: (this: unknown) => Promise<void>;
    c7LocalScanAndSync: (
      this: unknown,
      e: SyncEngine,
      sig?: AbortSignal,
      preserve?: boolean
    ) => Promise<boolean>;
    makeEpochRunTask: (
      this: unknown,
      args: Record<string, unknown>
    ) => <T>(fn: (sig: AbortSignal) => Promise<T>) => Promise<T>;
  };
  const proto = Controller.prototype as unknown as Proto;

  async function newE2Session(
    v: Awaited<ReturnType<typeof setupE1Vault>>,
    pwE2: string,
    cardJson: string,
    label: string
  ) {
    const st = await StateStore.open(
      "r4-ui-" + label + "-" + crypto.randomUUID()
    );
    await st.commit({ vaultId: v.session.vaultId });
    const u = await unlockVaultV2({
      remote: v.remote,
      state: st,
      password: pwE2,
      recoveryCard: cardJson,
    });
    return { st, session: u.session };
  }

  describe("dot 第 4 轮复审：真实 modal/controller 调用链（UI 层）", () => {
    beforeEach(() => {
      h.controls.length = 0;
      h.notices.length = 0;
      h.modals.length = 0;
      if (!(globalThis as unknown as Record<string, unknown>).window)
        (globalThis as unknown as Record<string, unknown>).window = globalThis;
      const nav = globalThis.navigator as unknown as Record<string, unknown>;
      if (!nav || typeof nav !== "object") return;
      try {
        Object.defineProperty(nav, "locks", {
          configurable: true,
          value: {
            request: async (
              _name: string,
              _opts: unknown,
              cb: (lock: { name: string }) => Promise<unknown>
            ) => cb({ name: _name }),
          },
        });
      } catch {}
    });
    it("P1-3a 真实 unlock→join→正常启动：enterEpochAfterAuth 待交接 locked 下 join 完成 startCalls=1 且无锁定拒绝", async () => {
      const pwE2 = "pw-r4-ui-p13a-e2";
      const { v, base, act } = await e2World(
        "pw-r4-ui-p13a-e1",
        pwE2,
        "base-p13a"
      );
      const { st: stA, session: sA } = await newE2Session(
        v,
        pwE2,
        act.finalCardJson,
        "p13a"
      );
      const diskA = memDisk();
      diskA.files.set("doc.md", { data: base, mtimeMs: 1 });
      const c = makeC(stA, diskA);
      c.locked = true;
      c.explicitUserLock = true;
      let startCalls = 0;
      c.start = async () => {
        startCalls++;
        c.locked = false;
        c.explicitUserLock = false;
      };
      await proto.enterEpochAfterAuth.call(c, {
        remote: v.remote,
        session: sA,
        password: pwE2,
        cardSkEncoded: act.skE,
        explicitJoin: true,
      });
      expect(c.locked).toBe(true);
      expect(c.explicitUserLock).toBe(false);
      const modal = h.modals[h.modals.length - 1] as EpochJoinWizardModal;
      expect(modal).toBeInstanceOf(EpochJoinWizardModal);
      buttonControl("开始 / 继续数据对账").click();
      for (let i = 0; i < 4000 && startCalls === 0; i++) await sleep(15);
      await waitIdle(modal as unknown, 15_000);
      expect(
        startCalls,
        "status=" +
          String((modal as unknown as Record<string, unknown>).status) +
          " notices=" +
          JSON.stringify(h.notices)
      ).toBe(1);
      expect(h.notices.some((n) => n.includes("会话已锁定"))).toBe(false);
      expect(c.manual).toBeUndefined();
      expect(await stA.getMeta("epochReadyForSync")).toBeTruthy();
    }, 30_000);

    it("P1-3b 打开未运行的 join 向导后 lock 再点开始：远端写与本地改盘均为 0", async () => {
      const pwE2 = "pw-r4-ui-p13b-e2";
      const { v, base, act } = await e2World(
        "pw-r4-ui-p13b-e1",
        pwE2,
        "base-p13b"
      );
      const { st: stB, session: sB } = await newE2Session(
        v,
        pwE2,
        act.finalCardJson,
        "p13b"
      );
      const diskB = memDisk();
      diskB.files.set("doc.md", { data: base, mtimeMs: 1 });
      const c = makeC(stB, diskB);
      await proto.openEpochJoinForSession.call(c, v.remote, sB, {
        password: pwE2,
        cardSkEncoded: act.skE,
      });
      const modal = h.modals[h.modals.length - 1] as EpochJoinWizardModal;
      expect(modal).toBeInstanceOf(EpochJoinWizardModal);
      const w = trackWrites(v.remote);
      let diskApply = 0;
      const origApply = diskB.apply.bind(diskB);
      diskB.apply = async (op, content) => {
        diskApply++;
        return origApply(op, content);
      };
      await proto.lock.call(c);
      expect(c.lockGeneration).toBe(1);
      buttonControl("开始 / 继续数据对账").click();
      await sleep(200);
      await waitIdle(modal as unknown, 10000);
      expect(w.put + w.append + w.del).toBe(0);
      expect(diskApply).toBe(0);
      const status = String(
        (modal as unknown as Record<string, unknown>).status
      );
      expect(status + JSON.stringify(h.notices)).toContain("向导已过期");
    }, 30_000);

    it("P1-3b 打开未运行的 sweep 向导后 lock 再点执行：远端写与删除、本地改盘均为 0", async () => {
      const pwE2 = "pw-r4-ui-p13s-e2";
      const { v, act } = await e2World("pw-r4-ui-p13s-e1", pwE2, "base-p13s");
      const { st: stB, session: sB } = await newE2Session(
        v,
        pwE2,
        act.finalCardJson,
        "p13s"
      );
      await stB.commit({
        metaPut: {
          [EPOCH_SWEEP_META_KEY]: {
            sweepId: "sweep-p13s",
            status: "active",
            retiredEpoch: 1,
            retiredPrefixWhitelist: ["wugan/e/old/"],
            deletedCount: 0,
            candidateKeys: ["wugan/e/old/probe"],
            planSha256: "a".repeat(64),
            authorization: {
              sweepId: "sweep-p13s",
              planSha256: "a".repeat(64),
              authorizedAtMs: Date.now(),
            },
          },
        },
      });
      const diskB = memDisk();
      const c = makeC(stB, diskB, {
        session: sB,
        remote: v.remote,
        writeBlockedReason: undefined,
      });
      const runTask = proto.makeEpochRunTask.call(c, {
        remote: v.remote,
        session: () => sB,
        shouldAutoStart: () => true,
      });
      const modal = new EpochSweepWizardModal({} as never, {
        remote: v.remote,
        state: stB,
        getSession: () => sB,
        runTask,
      });
      modal.open();
      for (let i = 0; i < 300; i++) {
        if (
          h.controls.some(
            (x) =>
              x.kind === "button" && String(x.label).includes("恢复/继续删除")
          )
        )
          break;
        await sleep(15);
      }
      expect(modal).toBeInstanceOf(EpochSweepWizardModal);
      const w = trackWrites(v.remote);
      let diskApply = 0;
      const origApply = diskB.apply.bind(diskB);
      diskB.apply = async (op, content) => {
        diskApply++;
        return origApply(op, content);
      };
      await proto.lock.call(c);
      buttonControl("恢复/继续删除").click();
      await sleep(200);
      await waitIdle(modal as unknown, 10000);
      expect(w.put + w.append + w.del).toBe(0);
      expect(diskApply).toBe(0);
      const status = String(
        (modal as unknown as Record<string, unknown>).status
      );
      expect(status + JSON.stringify(h.notices)).toContain("向导已过期");
    }, 30_000);

    it("P1-3b 打开 cutover 向导并生成草稿后 lock 再点后续冻结构建按钮：远端写与本地改盘均为 0", async () => {
      const pwE1 = "pw-r4-ui-p13c-e1";
      const pwE2 = "pw-r4-ui-p13c-e2";
      const v = await setupE1Vault(pwE1);
      const base = utf8("base-p13c");
      await v.engine.push("doc.md", base, 1);
      v.disk.files.set("doc.md", { data: base, mtimeMs: 1 });
      trustedDisk(v.disk);
      const c = makeC(v.st, v.disk, v.engine);
      const runTask = proto.makeEpochRunTask.call(c, {
        remote: v.remote,
        session: () => v.session,
        shouldAutoStart: () => true,
      });
      const modal = new EpochCutoverWizardModal({} as never, {
        remote: v.remote,
        state: v.st,
        getSession: () => v.session,
        runTask,
        verifyLocalClean: (sig, preserve) =>
          proto.c7LocalScanAndSync.call(c, v.engine, sig, preserve),
        onActivated: async () => {},
      });
      await (modal as unknown as { init: () => Promise<void> }).init();
      for (let i = 0; i < 300; i++) {
        if (
          h.controls.some(
            (x) =>
              x.kind === "button" &&
              String(x.label).includes("生成新纪元密钥草稿")
          )
        )
          break;
        await sleep(15);
      }
      expect(modal).toBeInstanceOf(EpochCutoverWizardModal);
      textControl("新同步口令").change(pwE2);
      textControl("确认新口令").change(pwE2);
      toggleControl("我已理解撤销范围").set(true);
      buttonControl("生成新纪元密钥草稿").click();
      await waitIdle(modal as unknown, 15_000);
      expect((modal as unknown as Record<string, unknown>).stage).toBe("draft");
      const w = trackWrites(v.remote);
      let diskApply = 0;
      const origApply = v.disk.apply.bind(v.disk);
      v.disk.apply = async (op, content) => {
        diskApply++;
        return origApply(op, content);
      };
      await proto.lock.call(c);
      expect(c.lockGeneration).toBe(1);
      buttonControl("冻结旧纪元并构建认证新根").click();
      await sleep(200);
      await waitIdle(modal as unknown, 10000);
      expect(w.put + w.append + w.del).toBe(0);
      expect(diskApply).toBe(0);
      const rec = modal as unknown as Record<string, unknown>;
      expect(String(rec.statusLine) + JSON.stringify(h.notices)).toContain(
        "向导已过期"
      );
    }, 30_000);

    it("P1-3c makeEpochRunTask 自动 restart 在 manual owner 内执行且 lock 后 ownerGuard 拒绝", async () => {
      const v = await setupE1Vault("pw-r4-ui-p13o-e1");
      const c = makeC(v.st, v.disk);
      let manualAtStart: unknown;
      let guard: (() => void) | undefined;
      let startCalls = 0;
      c.start = async (
        _remote: unknown,
        _session: unknown,
        _signal: unknown,
        _reason: unknown,
        ownerGuard?: () => void
      ) => {
        startCalls++;
        manualAtStart = c.manual;
        guard = ownerGuard;
      };
      const session = v.session;
      const runTask = proto.makeEpochRunTask.call(c, {
        remote: v.remote,
        session: () => session,
        shouldAutoStart: () => true,
      });
      await runTask(async () => {});
      expect(startCalls).toBe(1);
      expect(manualAtStart).toBeTruthy();
      expect(c.manual).toBeUndefined();
      expect(typeof guard).toBe("function");
      await proto.lock.call(c);
      expect(() => guard!()).toThrow(/自动恢复同步启动/);
    }, 30_000);

    it("P1-2 真实 openEpochJoinForSession 缺 priorSession 无法证明 admit 时挂起且零重推", async () => {
      const pwE2 = "pw-r4-ui-p12-e2";
      const v = await setupE1Vault("pw-r4-ui-p12-e1");
      const dA = utf8("A-base");
      v.disk.files.set("doc.md", { data: dA, mtimeMs: 1 });
      await v.engine.push("doc.md", dA, 1);
      const origCommit = v.st.commit.bind(v.st);
      let injected = false;
      v.st.commit = async (batch) => {
        if (!injected && batch.removeOutbox?.length && batch.seen) {
          injected = true;
          throw new Error("power-loss-p12-ui");
        }
        return origCommit(batch);
      };
      const dB = utf8("B-admitted-p12-ui");
      v.disk.files.set("doc.md", { data: dB, mtimeMs: 10 });
      await expect(v.engine.push("doc.md", dB, 10)).rejects.toThrow(
        "power-loss-p12-ui"
      );
      v.st.commit = origCommit;
      expect(injected).toBe(true);
      const rows = await v.st.outbox();
      expect(rows).toHaveLength(1);
      expect(rows[0].commitBytes).toBeTruthy();
      expect(rows[0].commitBytesSha256).toBe(
        await sha256(new Uint8Array(rows[0].commitBytes as Uint8Array))
      );
      expect(decode((await v.disk.read("doc.md"))!.data)).toBe(
        "B-admitted-p12-ui"
      );
      const cdev = await cleanCutoverDevice(v, "p12");
      const act = await activateCutover(cdev, pwE2);
      const uE2 = await unlockVaultV2({
        remote: v.remote,
        state: v.st,
        password: pwE2,
        recoveryCard: act.finalCardJson,
      });
      const c = makeC(v.st, v.disk);
      await proto.openEpochJoinForSession.call(c, v.remote, uE2.session, {
        password: pwE2,
        cardSkEncoded: act.skE,
      });
      const modal = h.modals[h.modals.length - 1] as EpochJoinWizardModal;
      expect(modal).toBeInstanceOf(EpochJoinWizardModal);
      const w = trackWrites(v.remote);
      buttonControl("开始 / 继续数据对账").click();
      await sleep(400);
      await waitIdle(modal as unknown, 30000);
      const status = String(
        (modal as unknown as Record<string, unknown>).status
      );
      expect(status).toContain("无法核实是否已在旧纪元 admit");
      expect(w.put + w.append + w.del).toBe(0);
      expect(await v.st.outbox()).toHaveLength(1);
    }, 30_000);

    it.each(["present", "swept", "skip"])(
      "P1-2 重启后导入新卡并在 join 模态输入旧凭据完整恢复（%s）",
      async (mode) => {
        const swept = mode !== "present";
        const skip = mode === "skip";
        const label = mode;
        const pwE1 = "pw-r5-rst-" + label + "-e1";
        const pwE2 = "pw-r5-rst-" + label + "-e2";
        const v = await setupE1Vault(pwE1);
        const appId = v.st.vaultAppId;
        const dA = utf8("A-restart-" + label);
        v.disk.files.set("doc.md", { data: dA, mtimeMs: 1 });
        await v.engine.push("doc.md", dA, 1);
        const pinOld = await v.st.getV2VaultPin();
        const oldSk = await v.st.getV2SecretKey({
          vaultId: pinOld!.vaultId,
          genesisSha256: pinOld!.genesisSha256,
        });
        expect(oldSk).toBeTruthy();
        const origCommit = v.st.commit.bind(v.st);
        let injected = false;
        v.st.commit = async (batch) => {
          if (!injected && batch.removeOutbox?.length && batch.seen) {
            injected = true;
            throw new Error("power-loss-restart-" + label);
          }
          return origCommit(batch);
        };
        const dB = utf8("B-restart-" + label);
        v.disk.files.set("doc.md", { data: dB, mtimeMs: 10 });
        await expect(v.engine.push("doc.md", dB, 10)).rejects.toThrow(
          "power-loss-restart-" + label
        );
        v.st.commit = origCommit;
        expect(injected).toBe(true);
        const rows = await v.st.outbox();
        expect(rows).toHaveLength(1);
        const row = rows[0];
        expect(row.commitBytes).toBeTruthy();
        const cdev = await cleanCutoverDevice(v, "rst-" + label);
        const act = await activateCutover(cdev, pwE2);
        let target = act;
        let wrongSession: typeof v.session | undefined;
        const targetPassword = skip ? "pw-r6-e3" : pwE2;
        if (skip) {
          const e2 = await openFreshE2Device(v.remote, act.finalCardJson, pwE2);
          wrongSession = e2.session;
          e2.disk.files.delete("doc.md");
          await e2.engine.change({ kind: "delete", path: "doc.md" });
          target = await activateCutover(
            { ...e2, remote: v.remote, password: pwE2 },
            targetPassword
          );
        }
        const ck = commitKeyFor(v.engine.deviceId, row.seq, v.session.epochId);
        expect(await v.remote.get(ck)).toBeTruthy();
        if (swept) {
          await v.remote.delete(ck);
          expect(await v.remote.get(ck)).toBeNull();
        }
        v.st.close();
        const st = await StateStore.open(appId);
        const c = makeC(st, v.disk);
        let startCalls = 0;
        c.start = async () => {
          startCalls++;
          c.locked = false;
          c.explicitUserLock = false;
          c.scheduler = { start: () => {}, stop: async () => {} };
        };
        const uE2 = await unlockVaultV2({
          remote: v.remote,
          state: st,
          password: targetPassword,
          recoveryCard: target.finalCardJson,
        });
        expect(uE2.session.epoch).toBe(skip ? 3 : 2);
        await proto.enterEpochAfterAuth.call(c, {
          remote: v.remote,
          session: uE2.session,
          password: targetPassword,
          cardSkEncoded: target.skE,
          explicitJoin: true,
        });
        const joinModal = h.modals.find(
          (m) => m instanceof EpochJoinWizardModal
        ) as EpochJoinWizardModal | undefined;
        expect(joinModal).toBeTruthy();
        let ckGets = 0;
        const origGet = v.remote.get.bind(v.remote);
        v.remote.get = (async (
          key: string,
          opts?: { signal?: AbortSignal }
        ) => {
          if (key === ck) ckGets++;
          return origGet(key, opts);
        }) as typeof v.remote.get;
        if (skip) {
          const writes = trackWrites(v.remote);
          const engine = await SyncEngine.open(
            v.remote,
            st,
            uE2.session,
            v.disk as unknown as Disk,
            false
          );
          await expect(
            joinEpoch({
              engine,
              password: targetPassword,
              secretKeyEncoded: target.skE,
              priorSession: wrongSession,
            })
          ).rejects.toThrow("来源纪元");
          expect(await st.outbox()).toEqual(rows);
          textControl("旧纪元口令").change(pwE2);
          textControl("旧纪元 Secret Key").change(act.skE);
          buttonControl("开始 / 继续数据对账").click();
          await waitIdle(joinModal as unknown, 15_000);
          expect(startCalls).toBe(0);
          expect(writes).toEqual({ put: 0, append: 0, del: 0 });
          expect(await st.outbox()).toEqual(rows);
          expect(await st.getMeta("epochJoinMarker")).toBeUndefined();
        }
        textControl("旧纪元口令").change(pwE1);
        textControl("旧纪元 Secret Key").change(oldSk!);
        buttonControl("开始 / 继续数据对账").click();
        await waitIdle(joinModal as unknown, 15_000);
        for (let i = 0; i < 6000 && startCalls === 0; i++) await sleep(15);
        const jrec = joinModal as unknown as Record<string, unknown>;
        expect(
          startCalls,
          "status=" +
            String(jrec.status) +
            " notices=" +
            JSON.stringify(h.notices)
        ).toBeGreaterThan(0);
        expect(ckGets).toBe(0);
        expect(await st.getMeta("epochReadyForSync")).toBeTruthy();
        expect(await st.outbox()).toHaveLength(0);
        if (skip) {
          expect(st.files.has("doc.md")).toBe(false);
          expect(v.disk.files.has("doc.md")).toBe(false);
          return;
        }
        expect(st.files.get("doc.md")?.blob.plainSha256).toBe(await sha256(dB));
        expect(decode(v.disk.files.get("doc.md")!.data)).toBe(
          "B-restart-" + label
        );
        const pin = await st.getV2VaultPin();
        expect(pin?.epoch).toBe(2);
        expect(pin?.epochId).toBe(uE2.session.epochId);
        expect(
          await st.getV2SecretKey({
            vaultId: pin!.vaultId,
            genesisSha256: pin!.genesisSha256,
          })
        ).toBe(act.skE);
      },
      30_000
    );
  });
});

describe("第 8 轮归档导出与 UI（原 round8-ui）", () => {
  const path = "doc.md";

  function textControl(namePart: string) {
    const c = h.controls.find(
      (x) => x.kind === "text" && String(x.name).includes(namePart)
    );
    if (!c) throw new Error("text control not found: " + namePart);
    return c as { change: (v: string) => void };
  }

  function buttonControl(labelPart: string) {
    const c = h.controls.find(
      (x) => x.kind === "button" && String(x.label).includes(labelPart)
    );
    if (!c)
      throw new Error(
        "button not found: " +
          labelPart +
          " labels=" +
          JSON.stringify(
            h.controls.filter((x) => x.kind === "button").map((x) => x.label)
          )
      );
    return c as { click: () => void; disabled: boolean };
  }

  function makeC(state: StateStore, disk: unknown) {
    const c = Object.create(Controller.prototype) as Record<string, unknown>;
    c.state = state;
    c.disk = disk;
    c.plugin = { app: {} };
    c.appId = state.vaultAppId;
    c.lockGeneration = 0;
    c.disposed = false;
    c.locked = false;
    c.explicitUserLock = false;
    c.manual = undefined;
    c.scheduler = undefined;
    c.ready = false;
    c.writeBlockReason = undefined;
    c.pause = async () => {};
    c.renderStatus = () => {};
    return c;
  }

  function trustedDisk(disk: unknown) {
    const d = disk as Record<string, unknown>;
    d.refreshHidden = async () => {};
    d.hiddenStatus = () => ({ trusted: true });
  }

  function trackWrites(remote: {
    put: (...a: never[]) => Promise<unknown>;
    appendObject?: (...a: never[]) => Promise<unknown>;
    delete: (...a: never[]) => Promise<unknown>;
  }) {
    const c = { put: 0, append: 0, del: 0 };
    const op = remote.put.bind(remote) as (...a: never[]) => Promise<unknown>;
    const oa = remote.appendObject!.bind(remote) as (
      ...a: never[]
    ) => Promise<unknown>;
    const od = remote.delete.bind(remote) as (
      ...a: never[]
    ) => Promise<unknown>;
    remote.put = (async (...a: never[]) => {
      c.put++;
      return op(...a);
    }) as never;
    remote.appendObject = (async (...a: never[]) => {
      c.append++;
      return oa(...a);
    }) as never;
    remote.delete = (async (...a: never[]) => {
      c.del++;
      return od(...a);
    }) as never;
    return c;
  }

  type Proto = {
    enterEpochAfterAuth: (
      this: unknown,
      args: Record<string, unknown>
    ) => Promise<void>;
    openEpochArchive: (this: unknown) => void;
  };
  const proto = Controller.prototype as unknown as Proto;

  async function reopen(st: StateStore) {
    const id = st.vaultAppId;
    st.close();
    return StateStore.open(id);
  }

  async function admissionCount(args: {
    remote: unknown;
    state: StateStore;
    session: unknown;
  }) {
    const { state } = await readAdmission(args as never, { full: true });
    return Object.values(state.admittedSeq).reduce((a, b) => a + b, 0);
  }

  describe("dot 第 8 轮复审：真实 UI/controller 恢复与归档导出", () => {
    beforeEach(() => {
      h.controls.length = 0;
      h.notices.length = 0;
      h.modals.length = 0;
      if (!(globalThis as unknown as Record<string, unknown>).window)
        (globalThis as unknown as Record<string, unknown>).window = globalThis;
      const nav = globalThis.navigator as unknown as Record<string, unknown>;
      if (!nav || typeof nav !== "object") return;
      try {
        Object.defineProperty(nav, "locks", {
          configurable: true,
          value: {
            request: async (
              _name: string,
              _opts: unknown,
              cb: (lock: { name: string }) => Promise<unknown>
            ) => cb({ name: _name }),
          },
        });
      } catch {}
    });

    it("P1-1 真实 controller 同纪元 fresh 编辑恢复：进入 join 向导并保留 C/held，不推远端", async () => {
      const pwE1 = "r8-ui-fresh-e1";
      const pwE2 = "r8-ui-fresh-e2";
      const v = await setupE1Vault(pwE1);
      const dataB = utf8("B");
      v.disk.files.set(path, { data: dataB, mtimeMs: 10 });
      await v.engine.push(path, dataB, 10);
      const cut = await activateCutover(v, pwE2);

      const disk = memDisk();
      const st = await StateStore.open("r8-ui-fresh-" + crypto.randomUUID());
      const u2 = await unlockVaultV2({
        remote: v.remote,
        state: st,
        password: pwE2,
        recoveryCard: cut.finalCardJson,
      });
      const freshEngine = await SyncEngine.open(
        v.remote,
        st,
        u2.session,
        disk as unknown as Disk,
        false
      );
      const apply = disk.apply.bind(disk);
      disk.apply = async (...args) => {
        await apply(...args);
        throw Error("power");
      };
      await expect(
        initFreshEpochDevice({
          engine: freshEngine,
          verifyLocalDiskEmpty: async () => true,
        })
      ).rejects.toThrow("power");
      disk.apply = apply;
      disk.files.set(path, { data: utf8("C"), mtimeMs: 20 });

      const session = (
        await unlockVaultV2({
          remote: v.remote,
          state: st,
          password: pwE2,
          recoveryCard: cut.finalCardJson,
        })
      ).session;
      const before = await admissionCount({
        remote: v.remote,
        state: st,
        session,
      });
      const c = makeC(st, disk);
      trustedDisk(disk);
      let startCalls = 0;
      c.start = async () => {
        startCalls++;
        c.locked = false;
      };
      await proto.enterEpochAfterAuth.call(c, {
        remote: v.remote,
        session,
        password: pwE2,
        cardSkEncoded: cut.skE,
      });
      const modal = h.modals.find((m) => m instanceof EpochJoinWizardModal) as
        | EpochJoinWizardModal
        | undefined;
      expect(modal).toBeInstanceOf(EpochJoinWizardModal);
      expect(h.notices.some((n) => n.includes("加入对账"))).toBe(true);
      buttonControl("开始 / 继续数据对账").click();
      for (let i = 0; i < 8000 && startCalls === 0; i++) await sleep(15);
      await waitIdle(modal as unknown, 15_000);
      expect(
        startCalls,
        "status=" +
          String((modal as unknown as Record<string, unknown>).status) +
          " notices=" +
          JSON.stringify(h.notices)
      ).toBe(1);
      expect(decode(disk.files.get(path)!.data)).toBe("C");
      expect(st.files.get(path)?.blob.plainSha256).toBe(
        await sha256(utf8("B"))
      );
      const docConflicts = st.getConflicts().filter((x) => x.path === path);
      expect(docConflicts.length).toBeGreaterThanOrEqual(1);
      const curBytes = await st.readConflictVersionBytes(
        docConflicts[0].id,
        "current"
      );
      expect(curBytes ? decode(curBytes) : undefined).toBe("C");
      expect(await st.getMeta("epochReadyForSync")).toBeTruthy();
      expect(
        await admissionCount({ remote: v.remote, state: st, session })
      ).toBe(before);
    }, 30_000);

    it("P1-2 真实 EpochArchiveModal：列出归档事务与纪元，旧凭据只读导出且 pin/远端不变", async () => {
      const pwE1 = "r8-ui-arch-e1";
      const pwE2 = "r8-ui-arch-e2";
      const pwE3 = "r8-ui-arch-e3";
      const v = await setupE1Vault(pwE1);
      const dataA = utf8("A");
      v.disk.files.set(path, { data: dataA, mtimeMs: 1 });
      await v.engine.push(path, dataA, 1);
      const key = admissionKeyFor();
      const commit = v.st.commit.bind(v.st);
      const append = v.remote.appendObject.bind(v.remote);
      v.st.commit = async (batch) => {
        if (batch.removeOutbox?.length && batch.seen) throw Error("power");
        return commit(batch);
      };
      v.remote.appendObject = async (...args) => {
        if (args[0] === key) throw Error("power");
        return append(...args);
      };
      const dataB = utf8("B");
      v.disk.files.set(path, { data: dataB, mtimeMs: 2 });
      await expect(v.engine.push(path, dataB, 2)).rejects.toThrow();
      v.st.commit = commit;
      v.remote.appendObject = append;
      const cleanSt = await StateStore.open(
        "r8-ui-arch-clean-" + crypto.randomUUID()
      );
      await cleanSt.commit({ vaultId: v.session.vaultId });
      const cleanDisk = memDisk();
      const cleanEngine = await SyncEngine.open(
        v.remote,
        cleanSt,
        v.session,
        cleanDisk as unknown as Disk,
        false
      );
      await cleanEngine.pull();
      const cut = await activateCutover(
        { ...v, st: cleanSt, disk: cleanDisk, engine: cleanEngine },
        pwE2
      );

      v.disk.files.set(path, { data: utf8("C"), mtimeMs: 30 });
      let st = v.st;
      const enterAt = async (target: typeof cut, pw: string) => {
        const { session } = await unlockVaultV2({
          remote: v.remote,
          state: st,
          password: pw,
          recoveryCard: target.finalCardJson,
        });
        const engine = await SyncEngine.open(
          v.remote,
          st,
          session,
          v.disk as unknown as Disk,
          false
        );
        return {
          engine,
          session,
          password: pw,
          secretKeyEncoded: target.skE,
          confirmDeletes: true,
        };
      };
      const e2 = await enterAt(cut, pwE2);
      const install2 = st.commitEpochJoin.bind(st);
      st.commitEpochJoin = async (args) => {
        await install2(args);
        throw Error("power");
      };
      await expect(
        joinEpoch({ ...e2, priorSession: v.session })
      ).rejects.toThrow("power");
      st.commitEpochJoin = install2;
      st = await reopen(st);

      const clean = await openFreshE2Device(v.remote, cut.finalCardJson, pwE2);
      const third = await activateCutover(
        { ...clean, remote: v.remote, password: pwE2 },
        pwE3
      );
      const e3 = await enterAt(third, pwE3);
      const install3 = st.commitEpochJoin.bind(st);
      st.commitEpochJoin = async (args) => {
        await install3(args);
        throw Error("power");
      };
      await expect(
        joinEpoch({ ...e3, priorSession: e2.session })
      ).rejects.toThrow("power");
      st.commitEpochJoin = install3;
      st = await reopen(st);

      const archives = await listArchivedJoins(st);
      expect(archives).toHaveLength(1);
      const archive = archives[0];
      expect(archive.epochId).toBe(cut.act.session.epochId);

      let exported = "";
      const nav = globalThis.navigator as unknown as Record<string, unknown>;
      Object.defineProperty(nav, "clipboard", {
        configurable: true,
        value: {
          writeText: async (t: string) => {
            exported = t;
          },
        },
      });
      const pinBefore = await st.getV2VaultPin();
      const writes = trackWrites(v.remote);
      const c = makeC(st, memDisk());
      proto.openEpochArchive.call(c);
      const modal = h.modals.find((m) => m instanceof EpochArchiveModal) as
        | EpochArchiveModal
        | undefined;
      expect(modal).toBeInstanceOf(EpochArchiveModal);
      for (
        let i = 0;
        i < 400 && !h.controls.some((x) => x.kind === "dropdown");
        i++
      )
        await sleep(10);
      const drop = h.controls.find((x) => x.kind === "dropdown") as
        | {
            options: Array<{ label: string; value: string }>;
            value: string;
          }
        | undefined;
      expect(drop).toBeTruthy();
      expect(drop!.value).toBe(archive.txId);
      expect(
        drop!.options.some(
          (o) =>
            o.value === archive.txId &&
            o.label.includes(String(archive.epochId))
        )
      ).toBe(true);

      textControl("旧密码").change(pwE2);
      textControl("旧 Secret Key").change(cut.skE);
      buttonControl("解锁并导出").click();
      for (let i = 0; i < 600 && !exported; i++) await sleep(10);
      expect(exported).toBeTruthy();
      const data = JSON.parse(exported);
      expect(data.txId).toBe(archive.txId);
      expect(data.epoch).toBe(2);
      expect(data.epochId).toBe(cut.act.session.epochId);
      expect(JSON.stringify(data)).toContain("Qg==");
      expect(await st.getV2VaultPin()).toEqual(pinBefore);
      expect(writes).toEqual({ put: 0, append: 0, del: 0 });
      expect(decode(v.disk.files.get(path)!.data)).toBe("C");
      expect(await sha256(utf8("C"))).toBe(
        await sha256(v.disk.files.get(path)!.data)
      );
    }, 30_000);
  });
});
