import { beforeEach, describe, expect, it, vi } from "vitest";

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

import { utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import {
  confirmAndBootstrapAdmission,
  isAdmissionActive,
  readAdmission,
} from "../src/sync/admission-io";
import { type Disk, SyncEngine } from "../src/sync/engine";
import {
  freezeEpochCutover,
  peekEpochCutoverIndex,
  prepareEpochCutover,
} from "../src/sync/epoch-cutover";
import { admissionKeyFor } from "../src/sync/epoch-ns";
import {
  commitPreparedVaultV2,
  prepareVaultV2Draft,
  unlockVaultV2,
} from "../src/sync/vault-v2";
import { Controller } from "../src/ui/controller";
import {
  EpochCutoverWizardModal,
  EpochJoinWizardModal,
} from "../src/ui/epoch-security-modal";
import { activateCutover, memDisk, setupE1Vault } from "./epoch-round2-helpers";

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

async function waitIdle(modal: unknown, timeoutMs = 90000) {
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
    // withLock 降级路径使用 window.setInterval；有 navigator.locks 时提供直接执行锁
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
    } catch {
      // fallback window = globalThis 已保证 setInterval 可用
    }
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

    // 正向探针：30 文件一致时纯核验为 true
    expect(await c7(v.engine)).toBe(true);

    // 先在干净状态建切钥草稿，验证 freezeEpochCutover 也走纯核验 C7
    const prepClean = await prepareEpochCutover({
      remote: v.remote,
      state: v.st,
      session: v.session,
      newPassword: "pw-ui-c7-e2",
      stage1SecretsConfirmed: true,
      verifyLocalClean: () => c7(v.engine),
    });
    expect(prepClean.secretKeyEncoded).toBeTruthy();

    // 从磁盘删掉 30 个文件（模拟未同步本地删除）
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

    // 恢复 30 个一致文件后正向恢复 true
    for (const [p, data] of expected) v.disk.files.set(p, { data, mtimeMs: 1 });
    expect(await c7(v.engine)).toBe(true);
  }, 120_000);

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

    // 第一次：不勾 C8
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

    // 第二次：勾选 C8 后成功启用准入并生成加密草稿
    toggleControl("C8：确认其他客户端已升级").set(true);
    textControl("新同步口令").change("pw-ui-c8-e2");
    textControl("确认新口令").change("pw-ui-c8-e2");
    toggleControl("我已理解撤销范围").set(true);
    buttonControl("生成新纪元密钥草稿").click();
    await waitIdle(m);

    expect(m as unknown as { stage: string }).toMatchObject({ stage: "draft" });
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
  }, 120_000);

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

    // Part A：lock() 清空缓存未 ready 会话并递增 lockGeneration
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

    // Part B：真实 openEpochJoinForSession 打开 EpochJoinWizardModal 并跑 runTask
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

    // 在 modal 打开后再挂网络暂停钩子，只拦截 runTask 内的网络读取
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

    // onCompleted 在锁后触发也拒绝且不启动会话
    const deps = (
      modal as unknown as { deps: { onCompleted: () => Promise<void> } }
    ).deps;
    await expect(deps.onCompleted()).rejects.toThrow(/会话已锁定/);
    expect(startCalls).toBe(0);
  }, 120_000);
});
