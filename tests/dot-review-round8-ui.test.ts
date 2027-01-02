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

import { decode, sha256, utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { readAdmission } from "../src/sync/admission-io";
import { type Disk, SyncEngine } from "../src/sync/engine";
import { joinEpoch, listArchivedJoins } from "../src/sync/engine-join";
import { initFreshEpochDevice } from "../src/sync/epoch-fresh-init";
import { admissionKeyFor } from "../src/sync/epoch-ns";
import { unlockVaultV2 } from "../src/sync/vault-v2";
import { Controller } from "../src/ui/controller";
import {
  EpochArchiveModal,
  EpochJoinWizardModal,
} from "../src/ui/epoch-security-modal";
import {
  activateCutover,
  memDisk,
  openFreshE2Device,
  setupE1Vault,
} from "./epoch-round2-helpers";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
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
    await waitIdle(modal as unknown, 120000);
    expect(
      startCalls,
      "status=" +
        String((modal as unknown as Record<string, unknown>).status) +
        " notices=" +
        JSON.stringify(h.notices)
    ).toBe(1);
    expect(decode(disk.files.get(path)!.data)).toBe("C");
    expect(st.files.get(path)?.blob.plainSha256).toBe(await sha256(utf8("B")));
    const docConflicts = st.getConflicts().filter((x) => x.path === path);
    expect(docConflicts.length).toBeGreaterThanOrEqual(1);
    const curBytes = await st.readConflictVersionBytes(
      docConflicts[0].id,
      "current"
    );
    expect(curBytes ? decode(curBytes) : undefined).toBe("C");
    expect(await st.getMeta("epochReadyForSync")).toBeTruthy();
    expect(await admissionCount({ remote: v.remote, state: st, session })).toBe(
      before
    );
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
    await expect(joinEpoch({ ...e2, priorSession: v.session })).rejects.toThrow(
      "power"
    );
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
          o.value === archive.txId && o.label.includes(String(archive.epochId))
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
