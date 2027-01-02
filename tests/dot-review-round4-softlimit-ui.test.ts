import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const kdfMock = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../src/crypto/pbkdf2", async () => {
  const { createFastPbkdf2Mock } = await import("./helpers/fast-kdf");
  return createFastPbkdf2Mock(kdfMock);
});
afterAll(() => {
  expect(kdfMock.calls).toBeGreaterThan(0);
});

vi.mock("../src/sync/admission", async (orig) => {
  const m = await orig<typeof import("../src/sync/admission")>();
  return { ...m, ADMISSION_NORMAL_LIMIT: 64 * 1024 };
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
        inputEl: {
          type: "text",
          value: "",
          style: {},
          classList: { add: () => {} },
        },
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
import { readAdmission } from "../src/sync/admission-io";
import { type Disk, SyncEngine } from "../src/sync/engine";
import { joinEpoch } from "../src/sync/engine-join";
import {
  abandonEpochCutover,
  CAPACITY_C7_PRESERVE_META_KEY,
  prepareEpochCutover,
} from "../src/sync/epoch-cutover";
import { AdmissionSoftLimitReservedError } from "../src/sync/outbox";
import type { VaultSession } from "../src/sync/vault";
import { unlockVaultV2 } from "../src/sync/vault-v2";
import { Controller } from "../src/ui/controller";
import {
  EpochCutoverWizardModal,
  EpochJoinWizardModal,
} from "../src/ui/epoch-security-modal";
import {
  activateCutover,
  memDisk,
  ossRemote,
  setupE1Vault,
} from "./epoch-round2-helpers";
import {
  cloneVaultSession,
  restoreFakeRemote,
  restoreStateStore,
  snapshotFakeRemote,
  snapshotStateStore,
} from "./helpers/v2-fixture";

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

async function waitIdle(modal: unknown, timeoutMs = 15_000) {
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

function trustedDisk(disk: unknown) {
  const d = disk as Record<string, unknown>;
  d.refreshHidden = async () => {};
  d.hiddenStatus = () => ({ trusted: true });
}

type Proto = {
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
  enterEpochAfterAuth: (
    this: unknown,
    args: Record<string, unknown>
  ) => Promise<void>;
};
const proto = Controller.prototype as unknown as Proto;

function makeC(state: StateStore, disk: unknown, engine: unknown) {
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
  c.engine = engine;
  return c;
}

type SoftLimitBaseSnap = {
  remote: ReturnType<typeof snapshotFakeRemote>;
  state: Awaited<ReturnType<typeof snapshotStateStore>>;
  session: VaultSession;
  diskFiles: Array<[string, { data: Uint8Array; mtimeMs: number }]>;
  password: string;
};

let baseNearSoftLimitSnap: SoftLimitBaseSnap;

async function cloneBaseE1Vault() {
  const remote = restoreFakeRemote(baseNearSoftLimitSnap.remote, ossRemote);
  const st = await restoreStateStore(
    baseNearSoftLimitSnap.state,
    `r4-sl-${crypto.randomUUID()}`
  );
  const session = cloneVaultSession(baseNearSoftLimitSnap.session);
  const disk = memDisk();
  for (const [k, val] of baseNearSoftLimitSnap.diskFiles) {
    disk.files.set(k, { data: val.data.slice(0), mtimeMs: val.mtimeMs });
  }
  const engine = await SyncEngine.open(
    remote,
    st,
    session,
    disk as unknown as Disk,
    false
  );
  return {
    remote,
    st,
    session,
    engine,
    disk,
    password: baseNearSoftLimitSnap.password,
  };
}

async function nearSoftLimitWorld(_pwE1: string) {
  const v = await cloneBaseE1Vault();
  const A = utf8("SOFT-LIMIT-COMMITTED-A");
  v.disk.files.set("doc.md", { data: A, mtimeMs: 1 });
  await v.engine.push("doc.md", A, 1);
  let loopRejected = false;
  for (let i = 0; i < 400 && !loopRejected; i++) {
    const data = utf8("seed-body-" + i);
    try {
      await v.engine.push("seed-" + i + ".md", data, 2000 + i);
      v.disk.files.set("seed-" + i + ".md", { data, mtimeMs: 2000 + i });
    } catch (err) {
      expect(err).toBeInstanceOf(AdmissionSoftLimitReservedError);
      loopRejected = true;
    }
  }
  expect(loopRejected).toBe(true);
  const adm = (
    await readAdmission({
      remote: v.remote,
      state: v.st,
      session: v.session,
    })
  ).state;
  expect(adm.lastOffset).toBeGreaterThanOrEqual(49500);
  expect(adm.lastOffset).toBeLessThan(64 * 1024);
  expect(adm.status).toBe("PUBLISHING");
  const B = utf8("SOFT-LIMIT-UNCOMMITTED-B");
  v.disk.files.set("doc.md", { data: B, mtimeMs: 9001 });
  let rejected = false;
  try {
    await v.engine.push("doc.md", B, 9001);
  } catch (err) {
    expect(err).toBeInstanceOf(AdmissionSoftLimitReservedError);
    rejected = true;
  }
  expect(rejected).toBe(true);
  expect(await v.st.outbox()).toHaveLength(0);
  return { v, A, B, adm };
}

describe("dot 第 4 轮 P1-1：准入软限下显式保全切钥与严格 C7 保留（64 KiB mock 软限）", () => {
  beforeAll(async () => {
    const v = await setupE1Vault("pw-r4-sl-base-e1");
    for (let i = 0; i < 400; i++) {
      const st = (
        await readAdmission({
          remote: v.remote,
          state: v.st,
          session: v.session,
        })
      ).state;
      if (st.lastOffset >= 47000) break;
      const data = utf8("base-seed-" + i);
      await v.engine.push("base-seed-" + i + ".md", data, 1000 + i);
      v.disk.files.set("base-seed-" + i + ".md", { data, mtimeMs: 1000 + i });
    }
    const adm = (
      await readAdmission({
        remote: v.remote,
        state: v.st,
        session: v.session,
      })
    ).state;
    expect(adm.lastOffset).toBeGreaterThanOrEqual(47000);
    expect(adm.lastOffset).toBeLessThan(48500);
    baseNearSoftLimitSnap = {
      remote: snapshotFakeRemote(v.remote),
      state: await snapshotStateStore(v.st),
      session: cloneVaultSession(v.session),
      diskFiles: [...v.disk.files.entries()].map(([k, val]) => [
        k,
        { data: val.data.slice(0), mtimeMs: val.mtimeMs },
      ]),
      password: v.password,
    };
    v.st.close();
  }, 60_000);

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
  it("严格 C7 拒绝保留：不勾保全时 c7 返回 false、prepare 拒绝且不写保全记录", async () => {
    const { v } = await nearSoftLimitWorld("pw-r4-sl-strict-e1");
    trustedDisk(v.disk);
    const c = makeC(v.st, v.disk, v.engine);
    expect(await proto.c7LocalScanAndSync.call(c, v.engine)).toBe(false);
    expect(await v.st.getMeta(CAPACITY_C7_PRESERVE_META_KEY)).toBeUndefined();
    await expect(
      prepareEpochCutover({
        remote: v.remote,
        state: v.st,
        session: v.session,
        newPassword: "pw-r4-sl-strict-e2",
        stage1SecretsConfirmed: true,
        verifyLocalClean: (sig) =>
          proto.c7LocalScanAndSync.call(c, v.engine, sig),
      })
    ).rejects.toThrow(/请先执行普通同步/);
    expect(await v.st.getMeta(CAPACITY_C7_PRESERVE_META_KEY)).toBeUndefined();
    expect(await v.st.outbox()).toHaveLength(0);
  }, 30_000);

  it("真实 EpochCutoverWizardModal 显式保全切钥：Outbox=0、磁盘 B、切钥成功并可恢复 B", async () => {
    const pwE2 = "pw-r4-sl-ui-e2";
    const { v, B } = await nearSoftLimitWorld("pw-r4-sl-ui-e1");
    trustedDisk(v.disk);
    const c = makeC(v.st, v.disk, v.engine);
    let handedOff = false;
    let startCalls = 0;
    let currentSession: VaultSession = v.session;
    c.start = async () => {
      startCalls++;
      c.locked = false;
      c.explicitUserLock = false;
      c.scheduler = {
        start: () => {},
        stop: async () => {},
      };
    };
    const runTask = proto.makeEpochRunTask.call(c, {
      remote: v.remote,
      session: () => currentSession,
      shouldAutoStart: () => !handedOff,
    });
    const modal = new EpochCutoverWizardModal({} as never, {
      remote: v.remote,
      state: v.st,
      getSession: () => currentSession,
      runTask,
      verifyLocalClean: (sig, preserve) =>
        proto.c7LocalScanAndSync.call(c, v.engine, sig, preserve),
      onActivated: async (nextSession: VaultSession) => {
        handedOff = true;
        currentSession = nextSession;
        await proto.enterEpochAfterAuth.call(c, {
          remote: v.remote,
          session: nextSession,
          priorSession: v.session,
          existingOwner: c.manual,
        });
      },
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
    toggleControl("容量接近软限保全切钥").set(true);
    textControl("新同步口令").change(pwE2);
    textControl("确认新口令").change(pwE2);
    toggleControl("我已理解撤销范围").set(true);
    buttonControl("生成新纪元密钥草稿").click();
    await waitIdle(modal as unknown, 15_000);
    const recModal = modal as unknown as Record<string, unknown>;
    expect(recModal.stage, "notices=" + JSON.stringify(h.notices)).toBe(
      "draft"
    );
    const draft = recModal.draft as { secretKeyEncoded?: string } | undefined;
    const skE = draft?.secretKeyEncoded;
    expect(skE).toBeTruthy();
    const preserve = await v.st.getMeta<{
      entries: { path: string; localBytesBase64: string }[];
    }>(CAPACITY_C7_PRESERVE_META_KEY);
    expect(preserve).toBeTruthy();
    const entry = preserve!.entries.find((e) => e.path === "doc.md");
    expect(entry).toBeTruthy();
    expect(
      decode(
        Uint8Array.from(atob(entry!.localBytesBase64), (ch) => ch.charCodeAt(0))
      )
    ).toBe(decode(B));
    expect(await v.st.outbox()).toHaveLength(0);

    toggleControl("已离线保存上述 SK_E 与 Recovery Key").set(true);
    buttonControl("冻结旧纪元并构建认证新根").click();
    await waitIdle(modal as unknown, 15_000);
    expect(recModal.stage, "notices=" + JSON.stringify(h.notices)).toBe(
      "final-card"
    );
    const fp = String(recModal.fingerprint ?? "");
    expect(fp.length).toBe(16);
    textControl("回填 16 位指纹核对").change(fp);
    toggleControl("我已离线备份最终恢复卡").set(true);
    buttonControl("确认最终恢复卡，进入撤销提交确认").click();
    await waitIdle(modal as unknown, 15_000);
    expect(recModal.stage, "notices=" + JSON.stringify(h.notices)).toBe("c8");
    toggleControl("我已确认上述 C8 前置条件与不可逆后果").set(true);
    buttonControl("提交撤销并发送激活（不可逆）").click();
    await waitIdle(modal as unknown, 15_000);
    expect(recModal.stage, "notices=" + JSON.stringify(h.notices)).toBe("done");

    const joinModal = h.modals.find((m) => m instanceof EpochJoinWizardModal) as
      | EpochJoinWizardModal
      | undefined;
    expect(joinModal).toBeTruthy();
    (joinModal as unknown as { render: () => void }).render();
    textControl("加入恢复卡对应的新密码").change(pwE2);
    textControl("新 Secret Key").change(String(skE));
    buttonControl("开始 / 继续数据对账").click();
    for (let i = 0; i < 6000 && startCalls === 0; i++) await sleep(15);
    await waitIdle(joinModal as unknown, 15_000);
    const jr = joinModal as unknown as Record<string, unknown>;
    expect(
      startCalls,
      "status=" + String(jr.status) + " notices=" + JSON.stringify(h.notices)
    ).toBeGreaterThan(0);
    expect(await v.st.getMeta("epochReadyForSync")).toBeTruthy();
    expect(v.disk.files.get("doc.md")).toBeTruthy();
    expect(decode(v.disk.files.get("doc.md")!.data)).toBe(
      "SOFT-LIMIT-UNCOMMITTED-B"
    );
    expect(v.st.files.get("doc.md")?.blob.plainSha256).toBe(await sha256(B));
    expect(await v.st.getMeta(CAPACITY_C7_PRESERVE_META_KEY)).toBeUndefined();
    expect(await v.st.outbox()).toHaveLength(0);
  }, 30_000);

  it("P0-2 容量保全放弃后原子失效：普通同步确认 B、再次严格切钥后远端删除不复活且陈旧记录不消费", async () => {
    const pwE2 = "pw-r5-p02-e2";
    const v = await cloneBaseE1Vault();
    const A = utf8("P02-A");
    const D = utf8("P02-DEL");
    v.disk.files.set("doc.md", { data: A, mtimeMs: 1 });
    await v.engine.push("doc.md", A, 1);
    v.disk.files.set("del.md", { data: D, mtimeMs: 2 });
    await v.engine.push("del.md", D, 2);
    for (let i = 0; i < 400; i++) {
      const st = (
        await readAdmission({
          remote: v.remote,
          state: v.st,
          session: v.session,
        })
      ).state;
      if (st.lastOffset >= 49500) break;
      const data = utf8("p02-seed-" + i);
      await v.engine.push("seed-" + i + ".md", data, 2000 + i);
      v.disk.files.set("seed-" + i + ".md", { data, mtimeMs: 2000 + i });
    }
    const admNear = (
      await readAdmission({
        remote: v.remote,
        state: v.st,
        session: v.session,
      })
    ).state;
    expect(admNear.lastOffset).toBeGreaterThanOrEqual(49500);
    expect(admNear.lastOffset).toBeLessThan(55000);
    expect(admNear.status).toBe("PUBLISHING");
    const B = utf8("P02-B");
    v.disk.files.set("doc.md", { data: B, mtimeMs: 9001 });
    trustedDisk(v.disk);
    const c = makeC(v.st, v.disk, v.engine);
    expect(
      await proto.c7LocalScanAndSync.call(c, v.engine, undefined, true)
    ).toBe(true);
    const recRaw = await v.st.getMeta<Record<string, unknown>>(
      CAPACITY_C7_PRESERVE_META_KEY
    );
    expect(recRaw?.version).toBe(2);
    expect(recRaw?.vaultId).toBe(v.session.vaultId);
    expect(recRaw?.sourceEpoch).toBe(1);
    expect(Array.isArray(recRaw?.entries)).toBe(true);
    const prep = await prepareEpochCutover({
      remote: v.remote,
      state: v.st,
      session: v.session,
      newPassword: pwE2,
      stage1SecretsConfirmed: true,
      verifyLocalClean: (sig) =>
        proto.c7LocalScanAndSync.call(c, v.engine, sig, true),
      allowCapacitySoftLimitLocalEdits: true,
    });
    const boundRec = await v.st.getMeta<Record<string, unknown>>(
      CAPACITY_C7_PRESERVE_META_KEY
    );
    expect(boundRec?.targetEpochId).toBe(prep.draft.targetEpochId);
    expect(boundRec?.rotationId).toBe(prep.draft.rotationId);
    const staleRecord = JSON.parse(JSON.stringify(boundRec)) as unknown;
    await abandonEpochCutover({
      remote: v.remote,
      state: v.st,
      sourceSession: v.session,
      password: pwE2,
      secretKeyEncoded: prep.secretKeyEncoded,
    });
    expect(await v.st.getMeta(CAPACITY_C7_PRESERVE_META_KEY)).toBeUndefined();
    await v.engine.push("doc.md", B, 9001);
    expect(v.st.files.get("doc.md")?.blob.plainSha256).toBe(await sha256(B));
    expect(await v.st.outbox()).toHaveLength(0);
    const dst = await StateStore.open("r5-p02-del-" + crypto.randomUUID());
    await dst.commit({ vaultId: v.session.vaultId });
    const ddisk = memDisk();
    const deng = await SyncEngine.open(
      v.remote,
      dst,
      v.session,
      ddisk as unknown as Disk,
      false
    );
    await deng.pull();
    expect(ddisk.files.has("doc.md")).toBe(true);
    ddisk.files.delete("doc.md");
    await deng.change({ kind: "delete", path: "doc.md" });
    const act = await activateCutover(v, pwE2);
    await v.st.commit({
      metaPut: { [CAPACITY_C7_PRESERVE_META_KEY]: staleRecord },
    });
    const uE2 = await unlockVaultV2({
      remote: v.remote,
      state: v.st,
      password: pwE2,
      recoveryCard: act.finalCardJson,
    });
    const engJoin = await SyncEngine.open(
      v.remote,
      v.st,
      uE2.session,
      v.disk as unknown as Disk,
      false
    );
    const jr = await joinEpoch({
      engine: engJoin,
      password: pwE2,
      secretKeyEncoded: act.skE,
      priorSession: v.session,
      confirmDeletes: true,
    });
    expect(jr.status).toBe("completed");
    expect(v.st.files.get("doc.md")).toBeUndefined();
    expect(v.disk.files.has("doc.md")).toBe(false);
    expect(await v.st.getMeta(CAPACITY_C7_PRESERVE_META_KEY)).toBeUndefined();
  }, 30_000);

  it.each(["original", "edited", "restart"])(
    "真实 UI 保全切钥、删除确认与零字节 %s",
    async (mode) => {
      const pwE2 = "pw-r5-p11-ui-e2";
      const v = await cloneBaseE1Vault();
      const A = utf8("P11-A");
      const D = utf8("P11-DEL");
      const C = utf8("P11-CLEAR");
      v.disk.files.set("doc.md", { data: A, mtimeMs: 1 });
      await v.engine.push("doc.md", A, 1);
      v.disk.files.set("del.md", { data: D, mtimeMs: 2 });
      await v.engine.push("del.md", D, 2);
      v.disk.files.set("clear.md", { data: C, mtimeMs: 3 });
      await v.engine.push("clear.md", C, 3);
      let loopRejected = false;
      for (let i = 0; i < 400 && !loopRejected; i++) {
        const data = utf8("p11-seed-" + i);
        try {
          await v.engine.push("seed-" + i + ".md", data, 2000 + i);
          v.disk.files.set("seed-" + i + ".md", {
            data,
            mtimeMs: 2000 + i,
          });
        } catch (err) {
          expect(err).toBeInstanceOf(AdmissionSoftLimitReservedError);
          loopRejected = true;
        }
      }
      expect(loopRejected).toBe(true);
      const B = utf8("P11-B");
      const empty = new Uint8Array(0);
      const emptySha = await sha256(empty);
      v.disk.files.set("doc.md", { data: B, mtimeMs: 9001 });
      v.disk.files.delete("del.md");
      v.disk.files.set("clear.md", { data: empty, mtimeMs: 9002 });
      v.disk.files.set("empty.md", { data: empty, mtimeMs: 9003 });
      let rejected = false;
      try {
        await v.engine.push("doc.md", B, 9001);
      } catch (err) {
        expect(err).toBeInstanceOf(AdmissionSoftLimitReservedError);
        rejected = true;
      }
      expect(rejected).toBe(true);
      expect(await v.st.outbox()).toHaveLength(0);
      trustedDisk(v.disk);
      const c = makeC(v.st, v.disk, v.engine);
      let handedOff = false;
      let startCalls = 0;
      let currentSession: VaultSession = v.session;
      c.start = async () => {
        startCalls++;
        c.locked = false;
        c.explicitUserLock = false;
        c.scheduler = { start: () => {}, stop: async () => {} };
      };
      const runTask = proto.makeEpochRunTask.call(c, {
        remote: v.remote,
        session: () => currentSession,
        shouldAutoStart: () => !handedOff,
      });
      const modal = new EpochCutoverWizardModal({} as never, {
        remote: v.remote,
        state: v.st,
        getSession: () => currentSession,
        runTask,
        verifyLocalClean: (sig, preserve) =>
          proto.c7LocalScanAndSync.call(c, v.engine, sig, preserve),
        onActivated: async (nextSession: VaultSession) => {
          handedOff = true;
          currentSession = nextSession;
          await proto.enterEpochAfterAuth.call(c, {
            remote: v.remote,
            session: nextSession,
            priorSession: v.session,
            existingOwner: c.manual,
          });
        },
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
      toggleControl("容量接近软限保全切钥").set(true);
      textControl("新同步口令").change(pwE2);
      textControl("确认新口令").change(pwE2);
      toggleControl("我已理解撤销范围").set(true);
      buttonControl("生成新纪元密钥草稿").click();
      await waitIdle(modal as unknown, 15_000);
      const recModal = modal as unknown as Record<string, unknown>;
      expect(recModal.stage, "notices=" + JSON.stringify(h.notices)).toBe(
        "draft"
      );
      const draft = recModal.draft as { secretKeyEncoded?: string } | undefined;
      const skE = draft?.secretKeyEncoded;
      expect(skE).toBeTruthy();
      const preserve = await v.st.getMeta<{
        entries: {
          path: string;
          deleted?: boolean;
          localSize: number;
          localBytesBase64: string;
        }[];
      }>(CAPACITY_C7_PRESERVE_META_KEY);
      expect(preserve).toBeTruthy();
      const delEntry = preserve!.entries.find((e) => e.path === "del.md");
      expect(delEntry?.deleted).toBe(true);
      expect(delEntry?.localSize).toBe(0);
      expect(delEntry?.localBytesBase64).toBe("");
      const clearEntry = preserve!.entries.find((e) => e.path === "clear.md");
      expect(clearEntry?.localSize).toBe(0);
      expect(clearEntry?.localBytesBase64).toBe("");
      const emptyEntry = preserve!.entries.find((e) => e.path === "empty.md");
      expect(emptyEntry?.localSize).toBe(0);
      expect(emptyEntry?.localBytesBase64).toBe("");
      toggleControl("已离线保存上述 SK_E 与 Recovery Key").set(true);
      buttonControl("冻结旧纪元并构建认证新根").click();
      await waitIdle(modal as unknown, 15_000);
      expect(recModal.stage, "notices=" + JSON.stringify(h.notices)).toBe(
        "final-card"
      );
      const later = utf8("C-after-freeze");
      if (mode !== "original") {
        v.disk.files.set("doc.md", { data: later, mtimeMs: 10001 });
        v.disk.files.set("del.md", { data: later, mtimeMs: 10002 });
        v.disk.files.delete("clear.md");
      }
      const fp = String(recModal.fingerprint ?? "");
      expect(fp.length).toBe(16);
      textControl("回填 16 位指纹核对").change(fp);
      toggleControl("我已离线备份最终恢复卡").set(true);
      buttonControl("确认最终恢复卡，进入撤销提交确认").click();
      await waitIdle(modal as unknown, 15_000);
      expect(recModal.stage, "notices=" + JSON.stringify(h.notices)).toBe("c8");
      toggleControl("我已确认上述 C8 前置条件与不可逆后果").set(true);
      buttonControl("提交撤销并发送激活（不可逆）").click();
      await waitIdle(modal as unknown, 15_000);
      expect(recModal.stage, "notices=" + JSON.stringify(h.notices)).toBe(
        "done"
      );
      if (mode === "restart") {
        const appId = v.st.vaultAppId;
        v.st.close();
        v.st = await StateStore.open(appId);
        const restarted = makeC(v.st, v.disk, undefined);
        restarted.start = c.start;
        h.modals.length = 0;
        await proto.enterEpochAfterAuth.call(restarted, {
          remote: v.remote,
          session: currentSession,
          password: pwE2,
          cardSkEncoded: skE,
          explicitJoin: true,
        });
      }
      const joinModal = h.modals.find(
        (m) => m instanceof EpochJoinWizardModal
      ) as EpochJoinWizardModal | undefined;
      expect(joinModal).toBeTruthy();
      (joinModal as unknown as { render: () => void }).render();
      textControl("加入恢复卡对应的新密码").change(pwE2);
      textControl("新 Secret Key").change(String(skE));
      buttonControl("开始 / 继续数据对账").click();
      await waitIdle(joinModal as unknown, 15_000);
      const jrec = joinModal as unknown as Record<string, unknown>;
      const pending = Array.isArray(jrec.pendingDeletes)
        ? (jrec.pendingDeletes as string[])
        : [];
      if (pending.length > 0) {
        expect(pending).toContain(mode === "original" ? "del.md" : "clear.md");
        toggleControl("我已核对并确认执行上述批量删除").set(true);
        buttonControl("确认删除并完成对账").click();
        await waitIdle(joinModal as unknown, 15_000);
      }
      for (let i = 0; i < 6000 && startCalls === 0; i++) await sleep(15);
      expect(
        startCalls,
        "status=" +
          String(jrec.status) +
          " notices=" +
          JSON.stringify(h.notices)
      ).toBeGreaterThan(0);
      expect(await v.st.getMeta("epochReadyForSync")).toBeTruthy();
      if (mode !== "original") {
        expect(v.disk.files.get("doc.md")?.data).toEqual(later);
        expect(v.st.files.get("doc.md")?.blob.plainSha256).toBe(
          await sha256(later)
        );
        expect(v.disk.files.get("del.md")?.data).toEqual(later);
        expect(v.st.files.get("del.md")?.blob.plainSha256).toBe(
          await sha256(later)
        );
        expect(v.st.files.has("clear.md")).toBe(false);
        const retained = v.st.getRetainedUnrecovered();
        const docRec = retained.find((r) => r.path === "doc.md");
        const docBytes = docRec
          ? await v.st.readRetainedBytes(docRec, "inline")
          : undefined;
        expect(
          docBytes ? Buffer.from(docBytes).toString("base64") : undefined
        ).toBe(
          preserve!.entries.find((e) => e.path === "doc.md")?.localBytesBase64
        );
        const delRec = retained.find((r) => r.path === "del.md");
        expect(delRec?.copyInlineBytesKey).toBeTruthy();
        expect(
          delRec ? await v.st.readRetainedBytes(delRec, "copy") : undefined
        ).toBeTruthy();
        expect(
          await v.st.getMeta(CAPACITY_C7_PRESERVE_META_KEY)
        ).toBeUndefined();
        return;
      }
      expect(v.disk.files.get("doc.md")?.data).toEqual(B);
      expect(v.st.files.get("doc.md")?.blob.plainSha256).toBe(await sha256(B));
      expect(v.disk.files.has("del.md")).toBe(false);
      expect(v.st.files.get("del.md")).toBeUndefined();
      expect(v.disk.files.get("clear.md")?.data.length).toBe(0);
      expect(v.st.files.get("clear.md")?.blob.plainSha256).toBe(emptySha);
      expect(v.disk.files.get("empty.md")?.data.length).toBe(0);
      expect(v.st.files.get("empty.md")?.blob.plainSha256).toBe(emptySha);
      expect(await v.st.getMeta(CAPACITY_C7_PRESERVE_META_KEY)).toBeUndefined();
      expect(await v.st.outbox()).toHaveLength(0);
    },
    30_000
  );
});
