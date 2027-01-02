import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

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
    addDropdown() {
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

import { decode, sha256, utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import {
  confirmAndBootstrapAdmission,
  isAdmissionActive,
  readAdmission,
} from "../src/sync/admission-io";
import { type Disk, SyncEngine } from "../src/sync/engine";
import { joinEpoch } from "../src/sync/engine-join";
import {
  freezeEpochCutover,
  peekEpochCutoverIndex,
  prepareEpochCutover,
} from "../src/sync/epoch-cutover";
import { admissionKeyFor, commitKeyFor } from "../src/sync/epoch-ns";
import { EPOCH_SWEEP_META_KEY } from "../src/sync/epoch-sweep";
import {
  commitPreparedVaultV2,
  prepareVaultV2Draft,
  unlockVaultV2,
} from "../src/sync/vault-v2";
import { Controller } from "../src/ui/controller";
import {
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

async function waitIdle(modal: unknown, timeoutMs = 5_000) {
  const start = Date.now();
  for (;;) {
    const m = modal as unknown as Record<string, unknown>;
    if (!m.busy) {
      await sleep(15);
      if (!(modal as unknown as Record<string, unknown>).busy) return;
    }
    if (Date.now() - start > timeoutMs) throw new Error("modal busy timeout");
    await sleep(25);
  }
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
  const od = remote.delete.bind(remote) as (...a: never[]) => Promise<unknown>;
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
    await waitIdle(modal as unknown, 60000);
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
    const status = String((modal as unknown as Record<string, unknown>).status);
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
    const status = String((modal as unknown as Record<string, unknown>).status);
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
    await waitIdle(modal as unknown, 60000);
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
    const status = String((modal as unknown as Record<string, unknown>).status);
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
      v.remote.get = (async (key: string, opts?: { signal?: AbortSignal }) => {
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
        await waitIdle(joinModal as unknown, 120000);
        expect(startCalls).toBe(0);
        expect(writes).toEqual({ put: 0, append: 0, del: 0 });
        expect(await st.outbox()).toEqual(rows);
        expect(await st.getMeta("epochJoinMarker")).toBeUndefined();
      }
      textControl("旧纪元口令").change(pwE1);
      textControl("旧纪元 Secret Key").change(oldSk!);
      buttonControl("开始 / 继续数据对账").click();
      await waitIdle(joinModal as unknown, 120000);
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
