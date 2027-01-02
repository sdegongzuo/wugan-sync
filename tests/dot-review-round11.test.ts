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
  clearRetainedArchiveRecords,
  decodeBytesBase64,
  encodeBytesBase64,
  resolveRetainedHeld,
} from "../src/sync/conflicts";
import { Cycle } from "../src/sync/cycle";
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

describe("dot round11 统一逻辑归约、裁决恢复与归档/held 分离", () => {
  it("P0-1 held 逻辑基线遵循 Modify > Delete：并发 put D 与 delete B 按 put→delete 消费后 D 存活", async () => {
    const pw: Pw = (n) => `r11-p01-mod-${n}`;
    const h = await establishCleanHeld("modify", pw, "edit");
    expect(h.st.files.get(P)?.blob.plainSha256).toBe(await sha256(utf8("B")));
    const devPut = await openFreshE2Device(
      h.v.remote,
      h.cut.finalCardJson,
      pw(2)
    );
    const devDel = await openFreshE2Device(
      h.v.remote,
      h.cut.finalCardJson,
      pw(2)
    );
    await editP(devPut.engine, devPut.disk, "D");
    devDel.disk.files.delete(P);
    await devDel.engine.change({ kind: "delete", path: P });

    await h.engine.pull();
    expect(h.st.files.get(P)?.blob.plainSha256).toBe(await sha256(utf8("D")));
    expect(decode((await h.disk.read(P))!.data)).toBe("C");
    expect((await getRetainedUnrecoveredPaths(h.st)).has(P)).toBe(true);

    const heldRecords = h.st
      .getRetainedUnrecovered()
      .filter((r) => r.path === P);
    await resolveRetainedHeld(h.engine, P, "take-remote", undefined, {
      confirmRecords: heldRecords.map(retainedConfirmationFor),
    });
    expect(decode((await h.disk.read(P))!.data)).toBe("D");
    expect((await getRetainedUnrecoveredPaths(h.st)).has(P)).toBe(false);
    expect(await h.st.getResolution()).toBeUndefined();
    const verify = await openFreshE2Device(
      h.v.remote,
      h.cut.finalCardJson,
      pw(2)
    );
    expect(decode(verify.disk.files.get(P)!.data)).toBe("D");
  }, 180000);

  it("P0-1 Cycle 自动清除绝不使用过期 ConflictEntry.other 回退已推进的逻辑基线", async () => {
    const pw: Pw = (n) => `r11-p01-cycle-${n}`;
    const h = await establishCleanHeld("cycle", pw, "edit");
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
    await editP(clean.engine, clean.disk, "D");
    await h.engine.pull();
    expect(h.st.files.get(P)?.blob.plainSha256).toBe(await sha256(utf8("D")));

    // 本地磁盘恰好等于旧 ConflictEntry.other（B），但逻辑基线已推进到 D
    h.disk.files.set(P, { data: utf8("B"), mtimeMs: entry!.other.createdAtMs });
    const cycle = new Cycle(h.engine, h.disk);
    await cycle.run(new AbortController().signal);
    expect(h.st.files.get(P)?.blob.plainSha256).toBe(await sha256(utf8("D")));
    expect(h.st.conflicts.has(entry!.id)).toBe(true);
    expect((await getRetainedUnrecoveredPaths(h.st)).has(P)).toBe(true);
    expect(decode((await h.disk.read(P))!.data)).toBe("B");
  }, 180000);

  it("P0-2 裁决删除已准入且落账后断电：远端因果重建 E 后恢复物化 E 且不再执行旧删除", async () => {
    const pw: Pw = (n) => `r11-p02-resume-${n}`;
    const h = await establishCleanHeld("resume", pw, "delete");
    const clean = await openFreshE2Device(
      h.v.remote,
      h.cut.finalCardJson,
      pw(2)
    );
    clean.disk.files.delete(P);
    await clean.engine.change({ kind: "delete", path: P });
    await h.engine.pull();
    expect(h.st.files.has(P)).toBe(false);
    clean.disk.files.set(P, { data: utf8("D"), mtimeMs: 40 });
    await clean.engine.push(P, utf8("D"), 40);
    await h.engine.pull();
    expect(h.st.files.get(P)?.blob.plainSha256).toBe(await sha256(utf8("D")));
    expect(await h.disk.read(P)).toBeNull();

    const confirm = h.st
      .getRetainedUnrecovered()
      .filter((r) => r.path === P)
      .map(retainedConfirmationFor);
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
    const pending = await h.st.getResolution();
    expect(pending?.retainedPath).toBe(P);
    expect(pending?.mainCommitSha256).toBeTruthy();
    expect(await h.disk.read(P)).toBeNull();
    expect(h.st.getRetainedUnrecovered().some((r) => r.path === P)).toBe(true);

    // 另一设备拿到删除后合法重建 E（因果晚于删除）
    await clean.engine.pull();
    expect(clean.disk.files.has(P)).toBe(false);
    clean.disk.files.set(P, { data: utf8("E"), mtimeMs: 88 });
    await clean.engine.push(P, utf8("E"), 88);

    const reopened = await reopen(h.st);
    const target = await enter(h.v, reopened, h.disk, h.cut, pw, 2);
    await resolveRetainedHeld(target.engine, P, "keep-local", undefined, {
      confirmRecords: confirm,
    });
    expect(decode((await h.disk.read(P))!.data)).toBe("E");
    expect(reopened.files.get(P)?.blob.plainSha256).toBe(
      await sha256(utf8("E"))
    );
    expect(reopened.getRetainedUnrecovered().some((r) => r.path === P)).toBe(
      false
    );
    expect(await reopened.getResolution()).toBeUndefined();
    const verify = await openFreshE2Device(
      h.v.remote,
      h.cut.finalCardJson,
      pw(2)
    );
    expect(decode(verify.disk.files.get(P)!.data)).toBe("E");
  }, 180000);

  it("P1-1 归档与 held 分离：不阻塞快照、不显示待裁决、完整查看导出、确认绑定身份摘要", async () => {
    const pw: Pw = (n) => `r11-p11-${n}`;
    const held = await establishCleanHeld("archive", pw, "edit");
    const longArchive = `BUNIQUE-${"x".repeat(160)}-END`;
    const archive: RetainedUnrecoveredRecord = {
      path: P,
      txId: "archive-outbox",
      recordedAtMs: 5,
      sourceKind: "unpublishedOutbox-blob",
      inlineBytesBase64: encodeBytesBase64(utf8(longArchive)),
      rawEntries: ["{}"],
      unrecovered: false,
    };
    await held.st.commit({
      metaPut: {
        [RETAINED_UNRECOVERED_META_KEY]: [
          ...held.st.getRetainedUnrecovered(),
          archive,
        ],
      },
    });
    const archiveConfirm = retainedConfirmationFor(archive);
    await expect(
      clearRetainedArchiveRecords(held.engine, [
        { key: "wrong", digest: archiveConfirm.digest },
      ])
    ).rejects.toThrow("不一致");

    // 真实 held 裁决只清理已确认 held，不清同路径未确认归档
    const heldRecords = held.st
      .getRetainedUnrecovered()
      .filter((r) => r.path === P && r.sourceKind !== "unpublishedOutbox-blob");
    await resolveRetainedHeld(held.engine, P, "take-remote", undefined, {
      confirmRecords: heldRecords.map(retainedConfirmationFor),
    });
    const afterHeld = held.st.getRetainedUnrecovered();
    expect(afterHeld.some((r) => r.txId === "archive-outbox")).toBe(true);
    expect(
      afterHeld.some(
        (r) => r.path === P && r.sourceKind !== "unpublishedOutbox-blob"
      )
    ).toBe(false);
    // 仅剩纯归档时不再阻断快照
    expect(await snapshotBlockReason(held.engine)).not.toBe(
      "存在未裁决的保全记录"
    );
    await clearRetainedArchiveRecords(held.engine, [archiveConfirm]);
    expect(
      held.st.getRetainedUnrecovered().some((r) => r.txId === "archive-outbox")
    ).toBe(false);

    // Controller + UI 展示：held 与归档分区，归档可完整查看/导出并独立清除
    const held2 = await establishCleanHeld("archive2", pw, "edit");
    await held2.st.commit({
      metaPut: {
        [RETAINED_UNRECOVERED_META_KEY]: [
          ...held2.st.getRetainedUnrecovered(),
          archive,
        ],
      },
    });
    const c = Object.create(Controller.prototype) as Record<string, unknown>;
    c.state = held2.st;
    c.engine = held2.engine;
    c.disk = held2.disk;
    c.plugin = {
      app: {
        vault: {
          getAbstractFileByPath: (p: string) => (p === P ? {} : null),
          configDir: ".obsidian",
        },
      },
    };
    c.appId = held2.st.vaultAppId;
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
    expect(
      snapshot.retained![0].records.every(
        (r) => r.sourceKind !== "unpublishedOutbox-blob"
      )
    ).toBe(true);
    expect(snapshot.archives).toHaveLength(1);
    expect(snapshot.archives![0].records).toHaveLength(1);

    h.controls.length = 0;
    h.modals.length = 0;
    const panel = Object.create(StatusPanel.prototype) as Record<
      string,
      unknown
    >;
    panel.conflictsEl = new h.FakeEl();
    panel.conflictTimers = [];
    panel.options = {};
    const resolveRetained = vi.fn(async () => {});
    const clearArchives = vi.fn(async () => {});
    panel.actions = {
      resolveRetained,
      clearArchives,
      loadRetainedBytes: (r: RetainedUnrecoveredRecord, role: "inline" | "copy") =>
        held2.st.readRetainedBytes(r, role),
      openFile: vi.fn(),
    };
    panel.snapshot = snapshot;
    (panel.renderConflicts as (s: StatusSnapshot) => void).call(
      panel,
      snapshot
    );
    const archiveRowButtons = h.controls.filter(
      (x) =>
        x.kind === "button" &&
        String(x.desc ?? "").includes("材料归档（非待裁决）")
    );
    expect(archiveRowButtons.some((x) => x.label === "查看内容")).toBe(true);
    expect(archiveRowButtons.some((x) => x.label === "清除归档")).toBe(true);
    expect(
      archiveRowButtons.some(
        (x) => x.label === "保留本地" || x.label === "采用远端"
      )
    ).toBe(false);

    const viewBtn = archiveRowButtons.find((x) => x.label === "查看内容") as {
      click: () => void;
    };
    viewBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.modals).toHaveLength(1);
    const contentText = h.modals[0].contentEl.allText();
    expect(contentText).toContain(longArchive);
    expect(contentText).not.toContain("…");
    expect(
      h.controls.some((x) => x.kind === "button" && x.label === "导出全部材料")
    ).toBe(true);

    const clearBtn = archiveRowButtons.find((x) => x.label === "清除归档") as {
      click: () => void;
    };
    clearBtn.click();
    await Promise.resolve();
    expect(clearArchives).not.toHaveBeenCalled();
    await clearBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(clearArchives).toHaveBeenCalledWith([archiveConfirm], [P]);

    const heldRowButtons = h.controls.filter(
      (x) => x.kind === "button" && String(x.desc ?? "").includes("保全待裁决")
    );
    const keepBtn = heldRowButtons.find((x) => x.label === "保留本地") as {
      click: () => void;
    };
    expect(keepBtn).toBeDefined();
    keepBtn.click();
    await Promise.resolve();
    await keepBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const heldConfirm = snapshot.retained![0].records.map(
      retainedConfirmationFor
    );
    expect(resolveRetained).toHaveBeenCalledWith(P, "keep-local", heldConfirm);
  }, 180000);
});
