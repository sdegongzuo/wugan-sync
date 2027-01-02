import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const kdfMock = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../src/crypto/pbkdf2", async () => {
  const { createFastPbkdf2Mock } = await import("./helpers/fast-kdf");
  return createFastPbkdf2Mock(kdfMock);
});
afterAll(() => {
  expect(kdfMock.calls).toBeGreaterThan(0);
});

const h = vi.hoisted(() => {
  class FakeEl {
    children: FakeEl[] = [];
    textContent = "";
    cls = "";
    style: Record<string, string> = {};
    isConnected = true;
    constructor(public isRoot = false) {}
    createEl(_tag: string, opts?: { text?: string; cls?: string }) {
      const c = new FakeEl(false);
      if (opts?.text !== undefined) c.textContent = String(opts.text);
      if (opts?.cls) c.cls = opts.cls;
      this.children.push(c);
      return c;
    }
    createDiv(opts?: { text?: string; cls?: string }) {
      return this.createEl("div", opts);
    }
    createSpan(opts?: { text?: string; cls?: string }) {
      return this.createEl("span", opts);
    }
    empty() {
      this.children = [];
    }
    setText(t: string) {
      this.textContent = String(t);
    }
    addClass() {}
    removeClass() {}
    toggleClass() {}
    setAttribute() {}
    setAttr() {}
    allText(): string {
      let s = this.textContent;
      for (const c of this.children) s += "\n" + c.allText();
      return s;
    }
  }
  const modals: Array<{ contentEl: FakeEl; title: string }> = [];
  class FakeModalBase {
    contentEl = new FakeEl();
    title = "";
    constructor(_app?: unknown) {}
    setTitle(t: string) {
      this.title = t;
    }
    open() {
      (this as unknown as { onOpen?: () => void }).onOpen?.();
      modals.push(this as unknown as { contentEl: FakeEl; title: string });
    }
    close() {
      (this as unknown as { onClose?: () => void }).onClose?.();
    }
    onOpen() {}
    onClose() {}
  }
  return {
    controls: [] as Array<Record<string, unknown>>,
    modals,
    notices: [] as string[],
    FakeEl,
    FakeModalBase,
  };
});

vi.mock("obsidian", () => {
  class Notice {
    constructor(message?: unknown) {
      h.notices.push(String(message ?? ""));
    }
  }
  const FakeEl = h.FakeEl;
  class Setting {
    settingEl = new FakeEl();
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
        buttonEl: new FakeEl(),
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
    Modal: h.FakeModalBase,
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

import { decode, sha256, utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { readAdmission } from "../src/sync/admission-io";
import {
  decodeBytesBase64,
  encodeBytesBase64,
  resolveRetainedHeld,
} from "../src/sync/conflicts";
import { type Disk, SyncEngine } from "../src/sync/engine";
import { joinEpoch, readEpochJoinTx } from "../src/sync/engine-join";
import {
  getRetainedUnrecoveredPaths,
  RETAINED_UNRECOVERED_META_KEY,
  type RetainedUnrecoveredRecord,
  retainedConfirmationFor,
} from "../src/sync/epoch-join-guard";
import { snapshotBlockReason } from "../src/sync/snapshot-manager";
import { unlockVaultV2 } from "../src/sync/vault-v2";
import { Controller } from "../src/ui/controller";
import { publicSettings } from "../src/ui/settings";
import {
  type StatusActions,
  StatusPanel,
  type StatusSnapshot,
} from "../src/ui/status-modal";
import {
  activateCutover,
  memDisk,
  openFreshE2Device,
  setupE1Vault,
} from "./epoch-round2-helpers";

const P = "doc.md";
const Q = "renamed.md";
const N = "added.md";
type Device = Awaited<ReturnType<typeof setupE1Vault>>;
type Cut = Awaited<ReturnType<typeof activateCutover>>;
type Session = Device["session"];
type Pw = (n: number) => string;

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

async function editP(engine: SyncEngine, disk: Device["disk"], value: string) {
  const data = utf8(value);
  disk.files.set(P, { data, mtimeMs: 10 });
  await engine.push(P, data, 10);
}

async function cutoverDevice(v: Device, label: string) {
  const st = await StateStore.open(`r10-cdev-${label}-${crypto.randomUUID()}`);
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
  if (action === "edit") v.disk.files.set(P, { data: utf8("C"), mtimeMs: 90 });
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

describe("dot round10 持久保全生命周期与逻辑基线", () => {
  it("P0-1 保全写盒后、完成事务前再次切钥：新纪元不复活已删路径且保全存活", async () => {
    const pw: Pw = (n) => `r10-p01-${n}`;
    const v = await setupE1Vault();
    await editP(v.engine, v.disk, "A");
    const c = await cutoverDevice(v, "p01");
    c.disk.files.delete(P);
    await c.engine.change({ kind: "delete", path: P });
    const cut2 = await activateCutover(c, pw(2));

    const first = await enter(v, v.st, v.disk, cut2, pw, 2);
    const origApply = v.disk.apply;
    v.disk.apply = async (op, content) => {
      if ((op.kind === "delete" || op.kind === "put") && op.path === P)
        throw new Error("power-before-apply");
      return origApply.call(v.disk, op, content);
    };
    await expect(
      joinEpoch({
        engine: first.engine,
        password: pw(2),
        secretKeyEncoded: cut2.skE,
        priorSession: v.session,
        confirmDeletes: true,
      })
    ).rejects.toThrow("power-before-apply");
    v.disk.apply = origApply;

    v.disk.files.set(P, { data: utf8("C"), mtimeMs: 90 });
    const st2 = await reopen(v.st);
    const second = await enter(v, st2, v.disk, cut2, pw, 2);
    const origComplete = st2.completeEpochJoin;
    st2.completeEpochJoin = async () => {
      throw new Error("power-before-complete");
    };
    await expect(
      joinEpoch({
        engine: second.engine,
        password: pw(2),
        secretKeyEncoded: cut2.skE,
        priorSession: v.session,
        confirmDeletes: true,
      })
    ).rejects.toThrow("power-before-complete");
    st2.completeEpochJoin = origComplete;

    const retained = st2.getRetainedUnrecovered().find((r) => r.path === P);
    expect(retained?.sourceKind).toBe("uncertain-materialization");
    expect(decode((await st2.readRetainedBytes(retained!, "inline"))!)).toBe(
      "C"
    );
    const tx = await readEpochJoinTx({
      state: st2,
      password: pw(2),
      secretKeyEncoded: cut2.skE,
    });
    expect(tx?.paths[P]?.intent).toBe("keep-conflict");
    expect(tx?.heldConflictPaths).toContain(P);

    const cleanE2 = await openFreshE2Device(
      v.remote,
      cut2.finalCardJson,
      pw(2)
    );
    expect(await cleanE2.disk.read(P)).toBeNull();
    const cut3 = await activateCutover(
      { ...cleanE2, remote: v.remote, password: pw(2) },
      pw(3)
    );
    const st3 = await reopen(st2);
    const target3 = await enter(v, st3, v.disk, cut3, pw, 3);
    const before = await count(target3.engine);
    const result = await joinEpoch({
      engine: target3.engine,
      password: pw(3),
      secretKeyEncoded: cut3.skE,
      priorSession: second.session,
      confirmDeletes: true,
    });
    expect(result.status).toBe("completed");
    expect(await count(target3.engine)).toBe(before);
    expect((await getRetainedUnrecoveredPaths(st3)).has(P)).toBe(true);
    const carried = st3.getRetainedUnrecovered().find((r) => r.path === P);
    expect(decode((await st3.readRetainedBytes(carried!, "inline"))!)).toBe(
      "C"
    );
    expect(decode((await v.disk.read(P))!.data)).toBe("C");
    expect(st3.files.has(P)).toBe(false);
    const freshE3 = await openFreshE2Device(
      v.remote,
      cut3.finalCardJson,
      pw(3)
    );
    expect(await freshE3.disk.read(P)).toBeNull();

    await resolveRetainedHeld(target3.engine, P, "take-remote", undefined, {
      confirmRecords: st3
        .getRetainedUnrecovered()
        .filter((r) => r.path === P)
        .map(retainedConfirmationFor),
    });
    expect(await v.disk.read(P)).toBeNull();
    expect(st3.getRetainedUnrecovered().some((r) => r.path === P)).toBe(false);
    expect(await st3.getResolution()).toBeUndefined();
  }, 180000);

  it("P0-2 held 期间远端修改：pull 更新逻辑基线但不动物化，take-remote 采用最新版本", async () => {
    const pw: Pw = (n) => `r10-p02-mod-${n}`;
    const h = await establishCleanHeld("mod", pw, "edit");
    const clean = await openFreshE2Device(
      h.v.remote,
      h.cut.finalCardJson,
      pw(2)
    );
    await editP(clean.engine, clean.disk, "D");
    await h.engine.pull();
    expect(h.st.files.get(P)?.blob.plainSha256).toBe(await sha256(utf8("D")));
    expect(decode((await h.disk.read(P))!.data)).toBe("C");
    expect((await getRetainedUnrecoveredPaths(h.st)).has(P)).toBe(true);

    await resolveRetainedHeld(h.engine, P, "take-remote", undefined, {
      confirmRecords: h.st
        .getRetainedUnrecovered()
        .filter((r) => r.path === P)
        .map(retainedConfirmationFor),
    });
    expect(decode((await h.disk.read(P))!.data)).toBe("D");
    expect(h.st.files.get(P)?.blob.plainSha256).toBe(await sha256(utf8("D")));
    expect((await getRetainedUnrecoveredPaths(h.st)).has(P)).toBe(false);
    expect(await h.st.getResolution()).toBeUndefined();
    const verify = await openFreshE2Device(
      h.v.remote,
      h.cut.finalCardJson,
      pw(2)
    );
    expect(decode(verify.disk.files.get(P)!.data)).toBe("D");
  }, 180000);

  it("P0-2 held 删除意图遇到远端删除后重建：keep-local 真正删除远端 D", async () => {
    const pw: Pw = (n) => `r10-p02-del-${n}`;
    const h = await establishCleanHeld("del", pw, "delete");
    expect(await snapshotBlockReason(h.engine)).toBe("存在未裁决的保全记录");
    const clean = await openFreshE2Device(
      h.v.remote,
      h.cut.finalCardJson,
      pw(2)
    );
    clean.disk.files.delete(P);
    await clean.engine.change({ kind: "delete", path: P });
    await h.engine.pull();
    expect(h.st.files.has(P)).toBe(false);
    expect(await h.disk.read(P)).toBeNull();

    clean.disk.files.set(P, { data: utf8("D"), mtimeMs: 40 });
    await clean.engine.push(P, utf8("D"), 40);
    await h.engine.pull();
    expect(h.st.files.get(P)?.blob.plainSha256).toBe(await sha256(utf8("D")));
    expect(await h.disk.read(P)).toBeNull();
    const rec = h.st.getRetainedUnrecovered().find((r) => r.path === P);
    expect(rec?.deleted).toBe(true);

    await resolveRetainedHeld(h.engine, P, "keep-local", undefined, {
      confirmRecords: h.st
        .getRetainedUnrecovered()
        .filter((r) => r.path === P)
        .map(retainedConfirmationFor),
    });
    expect(await h.disk.read(P)).toBeNull();
    expect(h.st.files.has(P)).toBe(false);
    expect((await getRetainedUnrecoveredPaths(h.st)).has(P)).toBe(false);
    expect(await h.st.getResolution()).toBeUndefined();
    const verify = await openFreshE2Device(
      h.v.remote,
      h.cut.finalCardJson,
      pw(2)
    );
    expect(await verify.disk.read(P)).toBeNull();
  }, 180000);

  it("P0-2 held 期间同纪元远端新增与重命名：基线推进后 keep-local 不破坏新路径", async () => {
    const pw: Pw = (n) => `r10-p02-rn-${n}`;
    const h = await establishCleanHeld("rn", pw, "edit");
    const clean = await openFreshE2Device(
      h.v.remote,
      h.cut.finalCardJson,
      pw(2)
    );
    clean.disk.files.set(N, { data: utf8("N"), mtimeMs: 20 });
    await clean.engine.push(N, utf8("N"), 20);
    clean.disk.files.delete(P);
    clean.disk.files.set(Q, { data: utf8("B"), mtimeMs: 30 });
    await clean.engine.change({ kind: "rename", from: P, to: Q });
    await h.engine.pull();

    expect(h.st.files.has(P)).toBe(false);
    expect(h.st.files.get(Q)?.blob.plainSha256).toBe(await sha256(utf8("B")));
    expect(h.st.files.get(N)?.blob.plainSha256).toBe(await sha256(utf8("N")));
    expect(decode((await h.disk.read(N))!.data)).toBe("N");
    expect(decode((await h.disk.read(Q))!.data)).toBe("B");
    expect(decode((await h.disk.read(P))!.data)).toBe("C");
    expect((await getRetainedUnrecoveredPaths(h.st)).has(P)).toBe(true);

    await resolveRetainedHeld(h.engine, P, "keep-local", undefined, {
      confirmRecords: h.st
        .getRetainedUnrecovered()
        .filter((r) => r.path === P)
        .map(retainedConfirmationFor),
    });
    expect(decode((await h.disk.read(P))!.data)).toBe("C");
    expect(h.st.files.get(P)?.blob.plainSha256).toBe(await sha256(utf8("C")));
    expect(h.st.files.get(Q)?.blob.plainSha256).toBe(await sha256(utf8("B")));
    expect((await getRetainedUnrecoveredPaths(h.st)).has(P)).toBe(false);
    expect(await h.st.getResolution()).toBeUndefined();
    const verify = await openFreshE2Device(
      h.v.remote,
      h.cut.finalCardJson,
      pw(2)
    );
    expect(decode(verify.disk.files.get(P)!.data)).toBe("C");
    expect(decode(verify.disk.files.get(Q)!.data)).toBe("B");
    expect(decode(verify.disk.files.get(N)!.data)).toBe("N");
  }, 180000);

  it("P1-1 多条同路径保全必须显式确认；真实 controller 入口与 UI 按钮链贯通", async () => {
    const pw: Pw = (n) => `r10-ui-${n}`;
    const held = await establishCleanHeld("ui", pw, "edit");
    const existing = held.st.getRetainedUnrecovered();
    const extra: RetainedUnrecoveredRecord = {
      path: P,
      txId: "legacy-delete-intent",
      recordedAtMs: 1,
      sourceKind: "legacy",
      rawEntries: ["{}"],
      deleted: true,
      unrecovered: false,
    };
    await held.st.commit({
      metaPut: {
        [RETAINED_UNRECOVERED_META_KEY]: [...existing, extra],
      },
    });
    expect(
      held.st.getRetainedUnrecovered().filter((r) => r.path === P)
    ).toHaveLength(2);

    const heldRecords = held.st
      .getRetainedUnrecovered()
      .filter((r) => r.path === P);
    await expect(
      resolveRetainedHeld(held.engine, P, "take-remote")
    ).rejects.toThrow("必须逐条确认");
    await expect(
      resolveRetainedHeld(held.engine, P, "take-remote", undefined, {
        confirmRecords: [retainedConfirmationFor(heldRecords[0])],
      })
    ).rejects.toThrow("必须逐条确认");
    await expect(
      resolveRetainedHeld(held.engine, P, "take-remote", undefined, {
        confirmRecords: heldRecords.map(retainedConfirmationFor),
      })
    ).resolves.toMatchObject({ path: P });
    expect((await getRetainedUnrecoveredPaths(held.st)).has(P)).toBe(false);
    expect(decode((await held.disk.read(P))!.data)).toBe("B");
    expect(await held.st.getResolution()).toBeUndefined();

    const h2 = await establishCleanHeld("ui2", pw, "edit");
    const c = Object.create(Controller.prototype) as Record<string, unknown>;
    c.state = h2.st;
    c.engine = h2.engine;
    c.disk = h2.disk;
    c.plugin = {
      app: {
        vault: {
          getAbstractFileByPath: (p: string) => (p === P ? {} : null),
          configDir: ".obsidian",
        },
      },
    };
    c.appId = h2.st.vaultAppId;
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
    c.verifySessionIntegrity = async () => {};
    c.renderStatus = () => {};
    c.recordLog = () => {};
    c.persistLog = () => {};
    const snapshot = (c.statusSnapshot as () => StatusSnapshot).call(c);
    expect(snapshot.retained).toHaveLength(1);
    expect(snapshot.retained?.[0]).toMatchObject({
      path: P,
      localPresent: true,
      remotePresent: true,
    });
    expect(snapshot.retained?.[0].records).toHaveLength(1);

    const actions = (c.statusActions as () => StatusActions).call(c);
    await actions.resolveRetained(
      P,
      "keep-local",
      snapshot.retained![0].records.map(retainedConfirmationFor)
    );
    expect(decode((await h2.disk.read(P))!.data)).toBe("C");
    expect((await getRetainedUnrecoveredPaths(h2.st)).has(P)).toBe(false);
    expect(await h2.st.getResolution()).toBeUndefined();
    const after = (c.statusSnapshot as () => StatusSnapshot).call(c);
    expect(after.retained).toEqual([]);

    const record: RetainedUnrecoveredRecord = {
      path: P,
      txId: "ui-single",
      recordedAtMs: 10,
      sourceKind: "uncertain-materialization",
      rawEntries: ["{}"],
      inlineBytesBase64: encodeBytesBase64(utf8("C")),
      unrecovered: false,
    };
    const deleted: RetainedUnrecoveredRecord = {
      path: P,
      txId: "ui-delete",
      recordedAtMs: 20,
      sourceKind: "legacy",
      rawEntries: ["{}"],
      deleted: true,
      unrecovered: false,
    };
    const makePanel = (records: RetainedUnrecoveredRecord[]) => {
      const panel = Object.create(StatusPanel.prototype) as Record<
        string,
        unknown
      >;
      panel.conflictsEl = new h.FakeEl();
      panel.conflictTimers = [];
      panel.options = {};
      panel.actions = {
        resolveRetained: vi.fn(async () => {}),
        openFile: vi.fn(),
      };
      const snap: StatusSnapshot = {
        locked: false,
        stateText: "✓ 已同步",
        stateTitle: "",
        provider: "Cloudflare R2",
        remote: "bucket / vault",
        conflicts: [],
        retained: [
          {
            path: P,
            localPresent: true,
            remotePresent: true,
            records,
          },
        ],
        log: [],
      };
      panel.snapshot = snap;
      (panel.renderConflicts as (s: StatusSnapshot) => void).call(panel, snap);
      return panel;
    };

    h.controls.length = 0;
    h.modals.length = 0;
    const single = makePanel([record]);
    const singleActions = single.actions as {
      resolveRetained: ReturnType<typeof vi.fn>;
    };
    const keepBtn = h.controls.find(
      (x) => x.kind === "button" && x.label === "保留本地"
    ) as { click: () => void };
    expect(keepBtn).toBeDefined();
    keepBtn.click();
    expect(singleActions.resolveRetained).not.toHaveBeenCalled();
    await keepBtn.click();
    await Promise.resolve();
    expect(singleActions.resolveRetained).toHaveBeenCalledWith(
      P,
      "keep-local",
      [retainedConfirmationFor(record)]
    );

    h.controls.length = 0;
    h.modals.length = 0;
    const multi = makePanel([record, deleted]);
    const multiActions = multi.actions as {
      resolveRetained: ReturnType<typeof vi.fn>;
    };
    const takeBtn = h.controls.find(
      (x) => x.kind === "button" && x.label === "采用远端"
    ) as { click: () => void };
    expect(takeBtn).toBeDefined();
    takeBtn.click();
    expect(h.modals).toHaveLength(1);
    const detailText = h.modals[0].contentEl.allText();
    expect(detailText).toContain("记录 #1");
    expect(detailText).toContain("记录 #2");
    expect(detailText).toContain("保全内容 1 字节");
    expect(detailText).toContain("删除意图");
    const confirmBtn = h.controls.find(
      (x) => x.kind === "button" && x.label === "确认采用远端"
    ) as { click: () => void };
    expect(confirmBtn).toBeDefined();
    confirmBtn.click();
    expect(multiActions.resolveRetained).toHaveBeenCalledWith(
      P,
      "take-remote",
      [retainedConfirmationFor(record), retainedConfirmationFor(deleted)]
    );
  }, 180000);
});

beforeEach(() => {
  h.controls.length = 0;
  h.modals.length = 0;
  h.notices.length = 0;
  if (!(globalThis as unknown as Record<string, unknown>).window)
    (globalThis as unknown as Record<string, unknown>).window = globalThis;
});
