import type { Plugin } from "obsidian";
import { afterAll, beforeEach, describe, expect, test, vi } from "vitest";

const kdfMock = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../src/crypto/pbkdf2", async () => {
  const { createFastPbkdf2Mock } = await import("./helpers/fast-kdf");
  return createFastPbkdf2Mock(kdfMock);
});
afterAll(() => {
  expect(kdfMock.calls).toBeGreaterThan(0);
});

import type { ConflictEntry } from "../src/core/schema";
import { type Bytes, sha256, utf8 } from "../src/crypto/bytes";
import {
  StateStore,
  V2PinConcurrentUpdateError,
} from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { RemoteError, type RemoteStore } from "../src/remote/store";
import { resolveAllConflictsWithRemote } from "../src/sync/conflicts";
import { inspectTarget } from "../src/sync/connectivity";
import { SyncEngine } from "../src/sync/engine";
import { connect } from "../src/sync/vault";
import {
  assertWrapLogAppendCapacity,
  changeVaultPasswordV2,
  commitPreparedVaultV2,
  keyWrapV2LogPath,
  prepareVaultV2Draft,
  readEffectiveV2,
  recoverPasswordV2 as recoverPasswordV2Protocol,
  rotateRecoveryKeyV2,
  unlockVaultV2,
  vaultV2GenesisPath,
  verifyV2WithCachedKeys,
} from "../src/sync/vault-v2";
import { classifyError } from "../src/ui/messages";
import { ossTargetKey } from "../src/ui/oss-gate";
import type { RecoveryCardInfo } from "../src/ui/recovery-card-modal";
import { publicSettings, type Settings } from "../src/ui/settings";
import { restoreFiles } from "../tools/export";

type ButtonRec = { click: () => void; disabled: () => boolean };
type ModalCtx = {
  inputs: Array<(v: string) => void>;
  buttons: Map<string, ButtonRec>;
  closed: boolean;
};

const h = vi.hoisted(() => ({
  notices: [] as string[],
  modals: [] as Array<{ ctx: ModalCtx }>,
}));

let activeCtx: ModalCtx | undefined;

vi.mock("obsidian", () => {
  class ModalMock {
    ctx: ModalCtx = { inputs: [], buttons: new Map(), closed: false };
    contentEl = {
      createEl: () => ({
        createEl() {
          return this;
        },
      }),
      empty: () => {},
    };
    setTitle() {}
    open() {
      activeCtx = this.ctx;
      h.modals.push({ ctx: this.ctx });
      (this as { onOpen?: () => void }).onOpen?.();
      activeCtx = undefined;
    }
    close() {
      if (!this.ctx.closed) {
        this.ctx.closed = true;
        (this as { onClose?: () => void }).onClose?.();
      }
    }
  }
  return {
    ItemView: class {},
    Modal: ModalMock,
    Notice: class {
      constructor(m?: unknown) {
        h.notices.push(String(m ?? ""));
      }
      setMessage() {}
      hide() {}
    },
    Platform: {
      isDesktop: false,
      isMobile: false,
      isWin: true,
      isMacOS: false,
      isLinux: false,
      isIosApp: false,
      isAndroidApp: false,
    },
    PluginSettingTab: class {},
    Setting: class {
      private ctx?: ModalCtx;
      constructor() {
        this.ctx = activeCtx;
      }
      setName() {
        return this;
      }
      setDesc() {
        return this;
      }
      addText(fn: (t: unknown) => void) {
        let change: ((v: string) => void) | undefined;
        const input = {
          value: "",
          inputEl: {
            type: "",
            placeholder: "",
            focus() {},
            addEventListener() {},
          },
          onChange(cb: (v: string) => void) {
            change = cb;
            return input;
          },
          setValue(v: string) {
            input.value = v;
            change?.(v);
            return input;
          },
        };
        fn(input);
        this.ctx?.inputs.push((v: string) => change?.(v));
        return this;
      }
      addButton(fn: (b: unknown) => void) {
        let label = "";
        let disabled = false;
        const ctx = this.ctx;
        const button = {
          setButtonText(v: string) {
            label = v;
            if (ctx && label)
              ctx.buttons.set(
                label,
                entry as unknown as {
                  click: () => void;
                  disabled: () => boolean;
                }
              );
            return button;
          },
          setCta() {
            return button;
          },
          setWarning() {
            return button;
          },
          setDisabled(d: boolean) {
            disabled = d;
            return button;
          },
          onClick(cb: () => void) {
            button._cb = cb;
            return button;
          },
          _cb: () => {},
        };
        const entry = { click: () => button._cb(), disabled: () => disabled };
        fn(button);
        if (ctx && label) ctx.buttons.set(label, entry);
        return this;
      }
    },
    requestUrl: async () => {
      throw new Error("network disabled in test");
    },
  };
});

import { Controller } from "../src/ui/controller";

const creds = { accessKeyId: "AK", secretAccessKey: "SK" };

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error("expected present");
  return v;
}

function makeOssRemote() {
  return Object.assign(new FakeRemoteStore(), {
    supportsAppendObject: true,
    supportsPutIfMatch: false,
    bucketVersioning: async (
      _signal?: AbortSignal
    ): Promise<"disabled" | "enabled" | "suspended" | "unknown"> => "disabled",
  });
}

function makeS3Remote() {
  return Object.assign(new FakeRemoteStore(), {
    supportsAppendObject: false,
    supportsPutIfMatch: true,
  });
}

function settingsFor(kind: "oss" | "s3", root = ""): Settings {
  return publicSettings({
    provider: kind === "oss" ? "oss" : "s3",
    endpoint:
      kind === "oss"
        ? "https://oss-cn-hangzhou.aliyuncs.com"
        : "https://s3.test",
    region: kind === "oss" ? "cn-hangzhou" : "us-east-1",
    bucket: "bucket",
    root,
  });
}

function makeController(
  state: StateStore,
  appId: string,
  remote: RemoteStore,
  settings: Settings
) {
  const app = {
    appId,
    vault: {
      configDir: ".obsidian",
      adapter: {},
      getFiles: () => [],
      getAbstractFileByPath: () => null,
    },
  };
  const plugin = {
    app,
    loadData: vi.fn(async () => settings),
    saveData: vi.fn(async () => {}),
  } as unknown as Plugin;
  const controller = new Controller(plugin, appId, state);
  const internal = controller as unknown as {
    settings: Settings;
    credentials: typeof creds;
    store: (...args: unknown[]) => RemoteStore;
    engine?: SyncEngine;
    locked: boolean;
    writeBlockReason?: string;
    sessionIntegrityError?: string;
    prepareSession: (e: SyncEngine) => Promise<void>;
    restart: (e: SyncEngine) => Promise<void>;
    runAction: (
      fn: (e: SyncEngine, s: AbortSignal) => Promise<void>
    ) => Promise<void>;
  };
  internal.settings = settings;
  internal.credentials = { ...creds };
  internal.store = () => remote;
  return { controller, plugin, internal };
}

type ControllerInternals = ReturnType<typeof makeController>["internal"];

async function stopScheduler(internal: ControllerInternals) {
  const s = (
    internal as unknown as { scheduler?: { stop: () => Promise<void> } }
  ).scheduler;
  await s?.stop();
}

async function createOssV2(
  remote: ReturnType<typeof makeOssRemote>,
  st: StateStore,
  password = "pw1",
  targetKey?: string
) {
  const { draft } = await prepareVaultV2Draft({
    state: st,
    password,
    updateMode: "oss-append-log",
    targetKey,
  });
  const out = await commitPreparedVaultV2({ remote, state: st, password });
  return { draft, out };
}

function countWrites(remote: FakeRemoteStore, since = 0) {
  return remote.calls
    .slice(since)
    .filter(
      (c) =>
        c.method === "put" ||
        c.method === "appendObject" ||
        c.method === "delete"
    ).length;
}

async function submitPrompt(
  values: string[],
  buttonLabel = "确认",
  expectClose = false
): Promise<{ closed: boolean; notices: string[] }> {
  await vi.waitFor(
    () => {
      const open = h.modals.map((m) => m.ctx).filter((c) => !c.closed);
      const ctx = open[open.length - 1];
      if (!ctx?.buttons.has(buttonLabel))
        throw new Error("prompt button not ready");
    },
    { timeout: 5000 }
  );
  const open = h.modals.map((m) => m.ctx).filter((c) => !c.closed);
  const ctx = must(open[open.length - 1]);
  values.forEach((v, i) => {
    must(ctx.inputs[i])(v);
  });
  const beforeNotices = h.notices.length;
  must(ctx.buttons.get(buttonLabel)).click();
  try {
    await vi.waitFor(
      () => {
        if (!ctx.closed && (expectClose || h.notices.length === beforeNotices))
          throw new Error("submit still pending");
      },
      { timeout: 10000 }
    );
  } catch {
    throw new Error(
      `submit failed (closed=${ctx.closed}): ${h.notices.slice(beforeNotices).join(" | ")}`
    );
  }
  return { closed: ctx.closed, notices: h.notices.slice(beforeNotices) };
}

beforeEach(() => {
  h.notices.length = 0;
  h.modals.length = 0;
});

describe("P0-1 OSS 新建 v2 创世版本控制门禁", () => {
  test("协议层在恢复卡确认后拒绝 unknown/enabled/suspended/无查询能力且 PUT=0（含卡窗口翻转）", async () => {
    for (const mode of ["unknown", "enabled", "suspended"] as const) {
      const remote = makeOssRemote();
      let cur: "disabled" | "enabled" | "suspended" | "unknown" = "disabled";
      remote.bucketVersioning = async () => cur;
      const st = await StateStore.open(`p0-1-${mode}-${crypto.randomUUID()}`);
      await prepareVaultV2Draft({
        state: st,
        password: "pw1",
        updateMode: "oss-append-log",
      });
      // 模拟弹恢复卡确认期间桶版本控制从 disabled 变为 unknown/enabled/suspended
      cur = mode;
      await expect(
        commitPreparedVaultV2({ remote, state: st, password: "pw1" })
      ).rejects.toThrow("disabled");
      const puts = remote.calls.filter(
        (c) => c.method === "put" && c.key === vaultV2GenesisPath
      );
      expect(puts).toHaveLength(0);
      expect(await remote.get(vaultV2GenesisPath)).toBeNull();
      st.close();
    }

    const remoteNoQuery = makeOssRemote();
    (remoteNoQuery as { bucketVersioning?: unknown }).bucketVersioning =
      undefined;
    const st2 = await StateStore.open(`p0-1-noq-${crypto.randomUUID()}`);
    await prepareVaultV2Draft({
      state: st2,
      password: "pw1",
      updateMode: "oss-append-log",
    });
    await expect(
      commitPreparedVaultV2({
        remote: remoteNoQuery,
        state: st2,
        password: "pw1",
      })
    ).rejects.toThrow("版本控制");
    expect(remoteNoQuery.calls.filter((c) => c.method === "put")).toHaveLength(
      0
    );
    st2.close();
  });

  test("双设备在 unknown 版控下并发创建：两者均被拒且远端无创世、PUT=0", async () => {
    const remote = makeOssRemote();
    remote.bucketVersioning = async () => "unknown";
    const stA = await StateStore.open(`p0-1-raceA-${crypto.randomUUID()}`);
    const stB = await StateStore.open(`p0-1-raceB-${crypto.randomUUID()}`);
    await Promise.all([
      prepareVaultV2Draft({
        state: stA,
        password: "pwA",
        updateMode: "oss-append-log",
      }),
      prepareVaultV2Draft({
        state: stB,
        password: "pwB",
        updateMode: "oss-append-log",
      }),
    ]);
    const r = await Promise.allSettled([
      commitPreparedVaultV2({ remote, state: stA, password: "pwA" }),
      commitPreparedVaultV2({ remote, state: stB, password: "pwB" }),
    ]);
    expect(r.map((x) => x.status)).toEqual(["rejected", "rejected"]);
    expect(await remote.get(vaultV2GenesisPath)).toBeNull();
    expect(remote.calls.filter((c) => c.method === "put")).toHaveLength(0);
    stA.close();
    stB.close();
  });

  test("Controller enable 在 OSS unknown 空前缀直接拒绝，不弹恢复卡也不写远端", async () => {
    const remote = makeOssRemote();
    remote.bucketVersioning = async () => "unknown";
    const st = await StateStore.open(`p0-1-ctrl-${crypto.randomUUID()}`);
    const settings = settingsFor("oss");
    const { controller } = makeController(st, "p0-1-app", remote, settings);
    let cardOpened = false;
    controller.confirmV2RecoveryCard = async () => {
      cardOpened = true;
      return true;
    };
    await expect(controller.enable(settings, creds, "pw1")).rejects.toThrow(
      "disabled"
    );
    expect(cardOpened).toBe(false);
    expect(remote.calls.filter((c) => c.method === "put")).toHaveLength(0);
    st.close();
  });
});

async function setupOssController() {
  const remote = makeOssRemote();
  const st = await StateStore.open(`r2-ctrl-${crypto.randomUUID()}`);
  const settings = settingsFor("oss");
  const { controller, plugin, internal } = makeController(
    st,
    `app-r2-${crypto.randomUUID()}`,
    remote,
    settings
  );
  let card: RecoveryCardInfo | undefined;
  controller.confirmV2RecoveryCard = async (info) => {
    card = info;
    return true;
  };
  await controller.enable(settings, creds, "pw1");
  await stopScheduler(internal);
  const created = must(card);
  return {
    remote,
    st,
    settings,
    controller,
    plugin,
    internal,
    sk: created.secretKey,
    rk: must(created.recoveryKey),
  };
}

describe("P1-1 三种密钥更新共享写前门禁", () => {
  test("锁定状态无缓存密钥下仅凭 RK+SK+新口令即可恢复并启动新口令会话", async () => {
    const f = await setupOssController();
    const pinBefore = must(await f.st.getV2VaultPin());
    await f.controller.lock();
    expect(await f.st.getKeys()).toBeUndefined();
    expect(await f.st.getV2AuthKey()).toBeUndefined();
    f.controller.recoverPasswordV2();
    const res = await submitPrompt(
      [f.rk, "pwLockedRec", "pwLockedRec", f.sk],
      "确认",
      true
    );
    expect(res.closed).toBe(true);
    expect(f.internal.locked).toBe(false);
    const engine = must(f.internal.engine);
    expect(engine.session.protocolVersion).toBe(2);
    expect(engine.session.vaultId).toBe(pinBefore.vaultId);
    expect(await f.st.getV2AuthKey()).toBeDefined();
    expect(must(await f.st.getV2VaultPin()).minKeyVersion).toBe(2);
    await expect(
      engine.push("notes/after-locked-recovery.md", utf8("ok"), 1001)
    ).resolves.toBeDefined();
    await expect(
      changeVaultPasswordV2({
        remote: f.remote,
        state: f.st,
        password: "pw1",
        newPassword: "shouldNotApply",
      })
    ).rejects.toThrow();
    await f.controller.lock();
    f.st.close();
  }, 30000);

  test("重启后（重开 StateStore 无缓存 AES/HMAC 密钥）锁定态仅凭 RK+SK 恢复成功", async () => {
    const remote = makeOssRemote();
    const dbName = `p1-1-restart-${crypto.randomUUID()}`;
    const appId = `app-${crypto.randomUUID()}`;
    const settings = settingsFor("oss");
    const st1 = await StateStore.open(dbName);
    const c1 = makeController(st1, appId, remote, settings);
    let card: RecoveryCardInfo | undefined;
    c1.controller.confirmV2RecoveryCard = async (info) => {
      card = info;
      return true;
    };
    await c1.controller.enable(settings, creds, "pw1");
    await c1.controller.lock();
    st1.close();
    const created = must(card);

    const st2 = await StateStore.open(dbName);
    const c2 = makeController(st2, appId, remote, settings);
    await c2.controller.lock();
    expect(await st2.getKeys()).toBeUndefined();
    expect(await st2.getV2AuthKey()).toBeUndefined();
    expect(c2.internal.locked).toBe(true);
    c2.controller.recoverPasswordV2();
    const res = await submitPrompt(
      [
        must(created.recoveryKey),
        "pwRestartRec",
        "pwRestartRec",
        created.secretKey,
      ],
      "确认",
      true
    );
    expect(res.closed).toBe(true);
    expect(c2.internal.locked).toBe(false);
    expect(must(c2.internal.engine).session.protocolVersion).toBe(2);
    expect(await st2.getV2AuthKey()).toBeDefined();
    expect(must(await st2.getV2VaultPin()).minKeyVersion).toBe(2);
    await c2.controller.lock();
    st2.close();
  }, 30000);

  test("锁定恢复下错误 RK、错误 SK、确认前切目标、只读桶均零追加", async () => {
    const f = await setupOssController();
    await f.controller.lock();
    const dismiss = () => {
      for (const m of h.modals) m.ctx.closed = true;
      h.modals.length = 0;
    };
    const assertZeroAppendSince = async (since: number) => {
      expect(
        f.remote.calls.slice(since).filter((c) => c.method === "appendObject")
      ).toHaveLength(0);
      expect((await readEffectiveV2(f.remote))?.keyVersion).toBe(1);
    };
    const s0 = f.remote.calls.length;
    f.controller.recoverPasswordV2();
    await submitPrompt(["WGR1-not-a-valid-recovery-key", "pwZ", "pwZ", f.sk]);
    await assertZeroAppendSince(s0);
    dismiss();

    const tmpSt = await StateStore.open(`wrong-sk-${crypto.randomUUID()}`);
    const otherDraft = await prepareVaultV2Draft({
      state: tmpSt,
      password: "other",
      updateMode: "oss-append-log",
    });
    tmpSt.close();
    f.controller.recoverPasswordV2();
    await submitPrompt([f.rk, "pwZ", "pwZ", otherDraft.draft.secretKeyEncoded]);
    await assertZeroAppendSince(s0);
    dismiss();

    f.controller.recoverPasswordV2();
    f.internal.settings = settingsFor("oss", "changed-target-root");
    await submitPrompt([f.rk, "pwZ", "pwZ", f.sk]);
    expect(h.notices.join(" ")).toContain("目标");
    f.internal.settings = settingsFor("oss");
    await assertZeroAppendSince(s0);
    dismiss();

    for (const mode of ["enabled", "suspended"] as const) {
      f.remote.bucketVersioning = async () => mode;
      f.controller.recoverPasswordV2();
      await submitPrompt([f.rk, "pwZ", "pwZ", f.sk]);
      await assertZeroAppendSince(s0);
      dismiss();
    }
    f.remote.bucketVersioning = async () => "unknown";
    f.controller.recoverPasswordV2();
    await submitPrompt([f.rk, "pwZ", "pwZ", f.sk]);
    await assertZeroAppendSince(s0);
    expect(f.internal.locked).toBe(true);
    f.st.close();
  }, 30_000);

  test("恢复提交后查询版控期间再次锁定：不自动启动会话，可用新口令再解锁", async () => {
    const f = await setupOssController();
    await f.controller.lock();
    let appended = false;
    f.remote.after = (call) => {
      if (call.method === "appendObject") appended = true;
    };
    const origBV = f.remote.bucketVersioning.bind(f.remote);
    let lockedDuringCheck = false;
    f.remote.bucketVersioning = async (signal) => {
      const v = await origBV(signal);
      if (appended && !lockedDuringCheck) {
        lockedDuringCheck = true;
        await f.controller.lock();
      }
      return v;
    };
    f.controller.recoverPasswordV2();
    const res = await submitPrompt([f.rk, "pwAfterLock", "pwAfterLock", f.sk]);
    expect(lockedDuringCheck).toBe(true);
    expect(res.closed).toBe(false);
    expect(f.internal.locked).toBe(true);
    expect(f.internal.engine).toBeUndefined();
    expect(await f.st.getKeys()).toBeUndefined();
    expect((await readEffectiveV2(f.remote))?.keyVersion).toBe(2);
    f.remote.after = undefined;
    const stVerify = await StateStore.open(
      `verify-new-pw-${crypto.randomUUID()}`
    );
    const unlocked = await unlockVaultV2({
      remote: f.remote,
      state: stVerify,
      password: "pwAfterLock",
      secretKeyText: f.sk,
    });
    expect(unlocked.session.vaultId).toBeDefined();
    stVerify.close();
    f.st.close();
  }, 30000);

  test("找回口令在 OSS unknown 无既有 ACK 或 enabled 时拒绝且零追加；有本目标 ACK 时允许", async () => {
    for (const mode of ["unknown", "enabled"] as const) {
      const f = await setupOssController();
      let cur: "disabled" | "enabled" | "unknown" = "disabled";
      f.remote.bucketVersioning = async () => cur;
      cur = mode;
      const verBefore = (await readEffectiveV2(f.remote))?.keyVersion;
      const logBefore = await f.remote.get(keyWrapV2LogPath);
      f.controller.recoverPasswordV2();
      const res = await submitPrompt([f.rk, "pwNew", "pwNew"]);
      expect(res.closed).toBe(false);
      expect(res.notices.join(" ")).toMatch(/版本控制|只读/);
      expect((await readEffectiveV2(f.remote))?.keyVersion).toBe(verBefore);
      expect((await f.remote.get(keyWrapV2LogPath))?.body.byteLength ?? 0).toBe(
        logBefore?.body.byteLength ?? 0
      );
      f.st.close();
    }

    // unknown 但本目标已有明确风险授权（既有仓库 ACK 策略）
    const okF = await setupOssController();
    okF.remote.bucketVersioning = async () => "unknown";
    await okF.st.setOssUnknownVersioningAck(ossTargetKey(okF.settings));
    okF.controller.recoverPasswordV2();
    const okRes = await submitPrompt([okF.rk, "pwNew", "pwNew"], "确认", true);
    expect(okRes.notices.join(" ")).not.toContain("风险授权");
    await vi.waitFor(async () => {
      if ((await readEffectiveV2(okF.remote))?.keyVersion !== 2)
        throw new Error("not recovered yet");
    });
    await okF.controller.lock();
    okF.st.close();
  }, 30000);

  test("轮换 RK 在恢复卡确认期间发生锁定/切目标/解绑时，确认后写前复查拒绝且零追加", async () => {
    for (const fault of ["lock", "switch-target", "unbind"] as const) {
      const f = await setupOssController();
      const verBefore = (await readEffectiveV2(f.remote))?.keyVersion;
      f.controller.confirmV2RecoveryCard = async () => {
        if (fault === "lock") await f.controller.lock();
        else if (fault === "switch-target")
          f.internal.settings = settingsFor("oss", "other-prefix/");
        else await f.st.unbindRemote();
        return true;
      };
      f.controller.rotateRecoveryKeyV2();
      const res = await submitPrompt(["pw1"]);
      expect(res.closed).toBe(false);
      expect(res.notices.length).toBeGreaterThan(0);
      expect((await readEffectiveV2(f.remote))?.keyVersion).toBe(verBefore);
      f.st.close();
    }
  }, 30000);

  test("协议层 OSS 更新在 enabled/suspended 版控或缺 appendObject 方法时拒绝，读路径不受影响", async () => {
    const remote = makeOssRemote();
    const st = await StateStore.open(`p1-1-proto-${crypto.randomUUID()}`);
    await createOssV2(remote, st);
    remote.bucketVersioning = async () => "enabled";
    await expect(
      changeVaultPasswordV2({
        remote,
        state: st,
        password: "pw1",
        newPassword: "pw2",
      })
    ).rejects.toThrow("只读");
    expect((await readEffectiveV2(remote))?.keyVersion).toBe(1);

    // 只读视图：有 supportsAppendObject 布尔标记但无 appendObject 函数
    const readOnlyView = {
      get: remote.get.bind(remote),
      head: remote.head.bind(remote),
      list: remote.list.bind(remote),
      supportsAppendObject: true,
      supportsPutIfMatch: false,
      bucketVersioning: async () => "disabled" as const,
    } as unknown as RemoteStore;
    expect(await readEffectiveV2(readOnlyView)).not.toBeNull();
    await expect(
      changeVaultPasswordV2({
        remote: readOnlyView,
        state: st,
        password: "pw1",
        newPassword: "pw2",
      })
    ).rejects.toThrow(/AppendObject/);
    expect((await readEffectiveV2(remote))?.keyVersion).toBe(1);
    st.close();
  });
});

describe("P2-3 密钥日志容量写前预检", () => {
  test("行字节/行数/总字节三个边界精确拦截且边界值本身允许", () => {
    expect(() => assertWrapLogAppendCapacity(0, 0, 8192)).not.toThrow();
    expect(() => assertWrapLogAppendCapacity(0, 0, 8193)).toThrow("8192");
    expect(() => assertWrapLogAppendCapacity(0, 9999, 1024)).not.toThrow();
    expect(() => assertWrapLogAppendCapacity(0, 10000, 1024)).toThrow("10000");
    const cap = 4 * 1024 * 1024;
    expect(() =>
      assertWrapLogAppendCapacity(cap - 1000, 10, 1000)
    ).not.toThrow();
    expect(() => assertWrapLogAppendCapacity(cap - 999, 10, 1000)).toThrow(
      "4 MiB"
    );
  });
});

describe("P1-2 会话完整性门禁覆盖手动写与启动/重启路径", () => {
  test("创世被替换后：prepareSession、engine.push、runAction、reconcileScope、resetLocalIndex 全部拒绝且零远端写/零清库", async () => {
    const f = await setupOssController();
    const engine = must(f.internal.engine);
    const pinBefore = await f.st.getV2VaultPin();
    const resetSpy = vi.spyOn(f.st, "resetSyncIndex");

    // 用另一份合法创世覆盖远端 vault-v2.json
    const otherState = await StateStore.open(
      `p12-other-${crypto.randomUUID()}`
    );
    const other = await prepareVaultV2Draft({
      state: otherState,
      password: "other-pw",
      updateMode: "oss-append-log",
    });
    otherState.close();
    await f.remote.put(
      vaultV2GenesisPath,
      utf8(other.draft.genesisJson).buffer as ArrayBuffer,
      "application/json"
    );
    (f.internal as unknown as { preparedEngine?: unknown }).preparedEngine =
      undefined;
    const callsBefore = f.remote.calls.length;

    // 1. 启动准备 prepareSession 必须先过门禁
    await f.internal.prepareSession(engine);
    expect(f.internal.sessionIntegrityError).toBeDefined();
    expect(engine.writeBlockedReason).toContain("钉扎");

    // 2. 常规与手动写均被阻断（即使把远端创世恢复原样，会话也已 sticky 阻断）
    await expect(
      engine.push("notes/a.md", utf8("tamper-test"), Date.now())
    ).rejects.toThrow();
    await expect(
      f.internal.runAction(async (e, signal) => {
        await e.reconcileScope(signal);
      })
    ).rejects.toThrow();

    // 3. reset 重启路径在清库前被门禁拦截
    await f.controller.resetLocalIndex();
    expect(resetSpy).not.toHaveBeenCalled();
    expect(countWrites(f.remote, callsBefore)).toBe(0);
    expect(await f.st.getV2VaultPin()).toEqual(pinBefore);
    f.st.close();
  }, 30000);

  test("restart 在启动新会话前先过门禁（远端创世已删时不重建引擎）", async () => {
    const f = await setupOssController();
    const oldEngine = must(f.internal.engine);
    await f.remote.delete(vaultV2GenesisPath);
    f.internal.engine = undefined;
    await f.internal.restart(oldEngine);
    expect(f.internal.engine).toBeUndefined();
    f.st.close();
  }, 30000);

  test("v1-only 远端仓库经 controller.enable 取消升级时零远端写且拒绝启动常规同步", async () => {
    const remote = makeS3Remote();
    await connect(remote, "v1pw");
    const st = await StateStore.open(`p12-v1-${crypto.randomUUID()}`);
    const settings = settingsFor("s3");
    const { controller, internal } = makeController(
      st,
      "p12-v1-app",
      remote,
      settings
    );
    controller.confirmV2RecoveryCard = async () => false;
    const writesBefore = countWrites(remote, 0);
    await expect(controller.enable(settings, creds, "v1pw")).rejects.toThrow(
      "已停止 v1 常规同步"
    );
    expect(internal.engine).toBeUndefined();
    expect(countWrites(remote, 0)).toBe(writesBefore);
    st.close();
  }, 30000);
});

describe("P1-3 OSS 钉扎历史记录与事务合并", () => {
  test("攻击者用合法 MAC 的创世分叉链替换已钉扎 v2 行并追加到 v3：拒绝推进且 pin 不变", async () => {
    const remote = makeOssRemote();
    const stA = await StateStore.open(`p13-A-${crypto.randomUUID()}`);
    const { draft, out: outA } = await createOssV2(remote, stA, "pw1");
    const sk = draft.secretKeyEncoded;

    // B 在只有创世（keyVersion=1）的分叉副本上用同一 SK + 口令合法改密两次，生成 B2、B3
    const forkRemote = makeOssRemote();
    const gObj = must(await remote.get(vaultV2GenesisPath));
    await forkRemote.put(
      vaultV2GenesisPath,
      gObj.body.slice(0) as ArrayBuffer,
      "application/json"
    );
    const stB = await StateStore.open(`p13-B-${crypto.randomUUID()}`);
    await unlockVaultV2({
      remote: forkRemote,
      state: stB,
      password: "pw1",
      secretKeyText: sk,
    });
    await changeVaultPasswordV2({
      remote: forkRemote,
      state: stB,
      password: "pw1",
      newPassword: "pwB1",
    });
    await changeVaultPasswordV2({
      remote: forkRemote,
      state: stB,
      password: "pwB1",
      newPassword: "pwB2",
    });
    const forkLog = must(await forkRemote.get(keyWrapV2LogPath));
    expect((await readEffectiveV2(forkRemote))?.keyVersion).toBe(3);

    // A 在正常远端改密一次到 keyVersion=2（包裹 A2），pin 推进到 2
    await changeVaultPasswordV2({
      remote,
      state: stA,
      password: "pw1",
      newPassword: "pwA2",
    });
    const pinBefore = await stA.getV2VaultPin();
    expect(pinBefore?.minKeyVersion).toBe(2);
    expect(pinBefore?.wrapHistory?.["2"]).toBeDefined();
    const keysA = outA.session.keys;

    // 远端日志被替换成分叉链（A2 行消失，出现合法的 B2 行）—— B2 MAC 与 keyCheck 对本仓库全部合法
    await remote.put(
      keyWrapV2LogPath,
      forkLog.body.slice(0) as ArrayBuffer,
      "application/octet-stream"
    );
    await expect(
      verifyV2WithCachedKeys({ remote, state: stA, keys: keysA })
    ).rejects.toThrow("历史密钥记录");
    expect(await stA.getV2VaultPin()).toEqual(pinBefore);
    stA.close();
    stB.close();
  }, 30000);

  test("commitV2Pin 事务内 CAS：并发不同历史哈希只有一个能提交且不覆盖已确认历史", async () => {
    const st = await StateStore.open(`p13-cas-${crypto.randomUUID()}`);
    const p1 = await st.commitV2Pin({
      vaultId: "v1",
      genesisSha256: "g",
      keyVersion: 2,
      effectiveWrapSha256: "h2",
      wrapHistory: { "1": "g1", "2": "h2" },
    });
    const results = await Promise.allSettled([
      st.commitV2Pin({
        vaultId: "v1",
        genesisSha256: "g",
        keyVersion: 3,
        effectiveWrapSha256: "h3",
        wrapHistory: { "3": "h3" },
        expectedPrior: p1,
      }),
      st.commitV2Pin({
        vaultId: "v1",
        genesisSha256: "g",
        keyVersion: 3,
        effectiveWrapSha256: "h3fork",
        wrapHistory: { "2": "h2fork", "3": "h3fork" },
      }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const finalPin = await st.getV2VaultPin();
    expect(finalPin?.wrapHistory?.["1"]).toBe("g1");
    expect(finalPin?.wrapHistory?.["2"]).toBe("h2");
    expect(finalPin?.minKeyVersion).toBe(3);
    st.close();
  });
});

describe("P1-4 OSS v2 只读导出", () => {
  test("改密到 keyVersion=2 后 restoreFiles 仅凭 get/head/list 成功导出且零远端写调用", async () => {
    const remote = makeOssRemote();
    const st = await StateStore.open(`p14-oss-${crypto.randomUUID()}`);
    const { draft, out } = await createOssV2(remote, st, "pw1");
    const mem = new Map<
      string,
      { data: ReturnType<typeof utf8>; mtimeMs: number }
    >();
    const engine = await SyncEngine.open(remote, st, out.session, {
      async read(p: string) {
        return mem.get(p) ?? null;
      },
      async apply(op, data) {
        if (op.kind === "delete") mem.delete(op.path);
        else if (op.kind === "put" && data)
          mem.set(op.path, { data, mtimeMs: op.mtimeMs });
      },
    });
    await engine.push("notes/oss-v2.md", utf8("oss 2skd payload"), 54321);
    await changeVaultPasswordV2({
      remote,
      state: st,
      password: "pw1",
      newPassword: "pw2",
    });

    const callsBefore = remote.calls.length;
    const files = await restoreFiles(remote, "pw2", {
      secretKeyText: draft.secretKeyEncoded,
    });
    expect(new TextDecoder().decode(files.get("notes/oss-v2.md")?.data)).toBe(
      "oss 2skd payload"
    );
    expect(countWrites(remote, callsBefore)).toBe(0);
    st.close();
  }, 30000);
});

async function rawPutOutbox(st: StateStore, seq: number) {
  const db = (st as unknown as { db: IDBDatabase }).db;
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction("outbox", "readwrite");
    tx.objectStore("outbox").put({
      seq,
      path: `notes/inflight-${seq}.md`,
    });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function rawClearOutbox(st: StateStore) {
  const db = (st as unknown as { db: IDBDatabase }).db;
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction("outbox", "readwrite");
    tx.objectStore("outbox").clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

describe("P1-5 创世结果未知的草稿续用与迟到创世免重输 SK", () => {
  test("超时未落盘→重开 StateStore→重试：复用同一 SK/RK/vaultId 草稿完成创建", async () => {
    const remote = makeOssRemote();
    const dbName = `p15-draft-retry-${crypto.randomUUID()}`;
    const settings = settingsFor("oss");
    let failPut = true;
    remote.before = (call) => {
      if (failPut && call.method === "put" && call.key === vaultV2GenesisPath)
        throw new RemoteError(503, "GatewayTimeout");
    };
    const st1 = await StateStore.open(dbName);
    const c1 = makeController(st1, "p15-app", remote, settings);
    c1.controller.confirmV2RecoveryCard = async () => true;
    await expect(c1.controller.enable(settings, creds, "pw1")).rejects.toThrow(
      "结果未知"
    );
    failPut = false;
    const d1 = must(await st1.getV2InitDraft());
    expect(await remote.get(vaultV2GenesisPath)).toBeNull();
    st1.close();

    // 模拟重启后内存状态全空，重新打开同一 IndexedDB 库
    const st2 = await StateStore.open(dbName);
    expect(
      (st2 as unknown as { volatileDraft?: unknown }).volatileDraft
    ).toBeUndefined();
    const dReopened = must(await st2.getV2InitDraft());
    expect(dReopened.secretKeyEncoded).toBe(d1.secretKeyEncoded);

    const c2 = makeController(st2, "p15-app", remote, settings);
    let card2: RecoveryCardInfo | undefined;
    c2.controller.confirmV2RecoveryCard = async (info) => {
      card2 = info;
      return true;
    };
    await c2.controller.enable(settings, creds, "pw1");
    await stopScheduler(c2.internal);
    expect(card2?.secretKey).toBe(d1.secretKeyEncoded);
    expect(card2?.recoveryKey).toBe(d1.recoveryKeyEncoded);
    expect(card2?.vaultId).toBe(d1.vaultId);
    const pin = must(await st2.getV2VaultPin());
    expect(pin.vaultId).toBe(d1.vaultId);
    expect(await st2.getV2SecretKey(pin)).toBe(d1.secretKeyEncoded);
    expect(await st2.getV2InitDraft()).toBeUndefined();
    await c2.controller.lock();
    st2.close();
  }, 30000);

  test("第一次超时迟到创世在用户重试前已落盘：enable 自动用草稿内 SK 解锁，不让用户重输也不换 SK", async () => {
    const remote = makeOssRemote();
    const dbName = `p15-late-${crypto.randomUUID()}`;
    const settings = settingsFor("oss");
    let failPut = true;
    remote.before = (call) => {
      if (failPut && call.method === "put" && call.key === vaultV2GenesisPath)
        throw new RemoteError(503, "GatewayTimeout");
    };
    const st1 = await StateStore.open(dbName);
    const c1 = makeController(st1, "p15-app2", remote, settings);
    c1.controller.confirmV2RecoveryCard = async () => true;
    await expect(c1.controller.enable(settings, creds, "pw1")).rejects.toThrow(
      "结果未知"
    );
    const d1 = must(await st1.getV2InitDraft());
    st1.close();

    // 迟到的服务端创世在两次操作之间落盘
    failPut = false;
    await remote.put(
      vaultV2GenesisPath,
      utf8(d1.genesisJson).buffer as ArrayBuffer,
      "application/json",
      { createOnly: true }
    );

    const st2 = await StateStore.open(dbName);
    const c2 = makeController(st2, "p15-app2", remote, settings);
    let cardOpened = false;
    c2.controller.confirmV2RecoveryCard = async () => {
      cardOpened = true;
      return true;
    };
    await c2.controller.enable(settings, creds, "pw1");
    await stopScheduler(c2.internal);
    expect(cardOpened).toBe(false);
    const pin = must(await st2.getV2VaultPin());
    expect(pin.vaultId).toBe(d1.vaultId);
    expect(await st2.getV2SecretKey(pin)).toBe(d1.secretKeyEncoded);
    expect(await st2.getV2InitDraft()).toBeUndefined();
    await c2.controller.lock();
    st2.close();
  }, 30000);

  test("prepareVaultV2Draft 拒绝用不同口令或不同目标覆盖未确认草稿", async () => {
    const st = await StateStore.open(`p15-noverwrite-${crypto.randomUUID()}`);
    const first = await prepareVaultV2Draft({
      state: st,
      password: "pw1",
      updateMode: "oss-append-log",
      targetKey: "target-A",
    });
    await expect(
      prepareVaultV2Draft({
        state: st,
        password: "pw-wrong",
        updateMode: "oss-append-log",
        targetKey: "target-A",
      })
    ).rejects.toThrow("口令与草稿不符");
    await expect(
      prepareVaultV2Draft({
        state: st,
        password: "pw1",
        updateMode: "oss-append-log",
        targetKey: "target-B",
      })
    ).rejects.toThrow("其他远端目标");
    const same = await prepareVaultV2Draft({
      state: st,
      password: "pw1",
      updateMode: "oss-append-log",
      targetKey: "target-A",
    });
    expect(same.reused).toBe(true);
    expect(same.draft.secretKeyEncoded).toBe(first.draft.secretKeyEncoded);
    expect((await st.getV2InitDraft())?.genesisJson).toBe(
      first.draft.genesisJson
    );
    st.close();
  });
});

describe("P1-6 CryptoKey 不可结构化克隆时的内存降级", () => {
  test("setKeys 与 setV2AuthKey 同时 DataCloneError 时当前会话同步验证仍通过，close/重开后需重新解锁", async () => {
    const remote = makeOssRemote();
    const dbName = `p16-volatile-${crypto.randomUUID()}`;
    const settings = settingsFor("oss");
    const seedSt = await StateStore.open(dbName);
    await createOssV2(remote, seedSt, "pw1");
    await seedSt.lock();
    seedSt.close();

    const st = await StateStore.open(dbName);
    const { controller, internal } = makeController(
      st,
      "p16-app",
      remote,
      settings
    );
    const origPut = IDBObjectStore.prototype.put;
    const patched = function (
      this: IDBObjectStore,
      value: unknown,
      key?: IDBValidKey
    ) {
      if (key === "keys" || key === "v2AuthKey")
        throw new DOMException("simulated DataCloneError", "DataCloneError");
      return origPut.call(this, value as ArrayBuffer, key as IDBValidKey);
    } as unknown as IDBObjectStore["put"];
    try {
      IDBObjectStore.prototype.put = patched;
      await controller.enable(settings, creds, "pw1");
    } finally {
      IDBObjectStore.prototype.put = origPut;
    }
    await stopScheduler(internal);

    expect(h.notices.some((n) => n.includes("重启后重新解锁"))).toBe(true);
    expect(await st.getV2AuthKey()).toBeDefined();
    const keys = must(await st.getKeys());
    const engine = must(internal.engine);
    await expect(
      verifyV2WithCachedKeys({ remote, state: st, keys: engine.session.keys })
    ).resolves.toBeDefined();
    void keys;

    // 关闭并重新打开同一 IndexedDB：volatile 秘密不残留，必须重新口令解锁
    await controller.dispose();
    const reopened = await StateStore.open(dbName);
    expect(await reopened.getV2AuthKey()).toBeUndefined();
    expect(await reopened.getKeys()).toBeUndefined();
    reopened.close();
  }, 30000);

  test("手动 lock 清空 volatileV2AuthKey，unbindRemote 清空全部内存秘密", async () => {
    const remote = makeOssRemote();
    const st = await StateStore.open(`p16-lock-${crypto.randomUUID()}`);
    await createOssV2(remote, st, "pw1");
    const v = st as unknown as {
      volatileV2AuthKey?: CryptoKey;
      volatileV2SecretKey?: unknown;
      volatileDraft?: unknown;
    };
    v.volatileV2AuthKey = await st.getV2AuthKey();
    expect(v.volatileV2AuthKey).toBeDefined();
    await st.lock();
    expect(v.volatileV2AuthKey).toBeUndefined();

    // 再解锁后 unbind，确认 volatileV2AuthKey / SK / draft 全部清空
    const out = await unlockVaultV2({ remote, state: st, password: "pw1" });
    void out;
    v.volatileDraft = { vaultId: "x" };
    await st.unbindRemote();
    expect(v.volatileV2AuthKey).toBeUndefined();
    expect(v.volatileV2SecretKey).toBeUndefined();
    expect(v.volatileDraft).toBeUndefined();
    st.close();
  });
});

describe("P1-7 解绑 Outbox 检查与清理同事务", () => {
  test("直接 state.unbindRemote 在 Outbox 非空时原子拒绝且保留 pin/SK/authKey/vaultId，清空 Outbox 后成功", async () => {
    const f = await setupOssController();
    const pinBefore = await f.st.getV2VaultPin();
    const sk = must(await f.st.getV2SecretKey(must(pinBefore)));
    await rawPutOutbox(f.st, 901);
    await expect(f.st.unbindRemote()).rejects.toThrow("Outbox");
    expect(await f.st.getVaultId()).toBe(pinBefore?.vaultId);
    expect(await f.st.getV2VaultPin()).toEqual(pinBefore);
    expect(await f.st.getV2SecretKey(must(pinBefore))).toBe(sk);
    expect(await f.st.getV2AuthKey()).toBeDefined();
    expect((await f.st.outbox()).length).toBe(1);

    await rawClearOutbox(f.st);
    await f.st.unbindRemote();
    expect(await f.st.getVaultId()).toBeUndefined();
    expect(await f.st.getV2VaultPin()).toBeUndefined();
    expect(await f.st.getV2AuthKey()).toBeUndefined();
    f.st.close();
  }, 30000);

  test("控制器预检通过后、清理事务前并发插入 Outbox：事务内检查回滚，绑定与秘密零丢失", async () => {
    const f = await setupOssController();
    const saveCallsBefore = (f.plugin.saveData as ReturnType<typeof vi.fn>).mock
      .calls.length;
    const origPause = (
      f.controller as unknown as { pause: () => Promise<void> }
    ).pause.bind(f.controller);
    (f.controller as unknown as { pause: () => Promise<void> }).pause =
      async () => {
        await origPause();
        await rawPutOutbox(f.st, 902);
      };
    await f.controller.unbindRemote();
    expect(h.notices.join(" ")).toContain("解绑远端仓库失败");
    expect(h.notices.join(" ")).toContain("Outbox");
    const vaultId = await f.st.getVaultId();
    expect(vaultId).toBeDefined();
    expect(await f.st.getV2VaultPin()).toBeDefined();
    expect(
      await f.st.getV2SecretKey(must(await f.st.getV2VaultPin()))
    ).toBeDefined();
    expect((await f.st.outbox()).length).toBe(1);
    expect(
      (f.plugin.saveData as ReturnType<typeof vi.fn>).mock.calls.length
    ).toBe(saveCallsBefore);
    expect(vaultId).not.toBe("");
    f.st.close();
  }, 30000);
});

describe("P2-1 与 P2-2 连接识别与撤销文案", () => {
  test("testConnection 识别纯 vault-v2.json 前缀为现有仓库", async () => {
    const remote = makeS3Remote();
    const st = await StateStore.open(`p21-conn-${crypto.randomUUID()}`);
    await prepareVaultV2Draft({
      state: st,
      password: "pw",
      updateMode: "if-match-object",
    });
    await commitPreparedVaultV2({ remote, state: st, password: "pw" });
    const settings = settingsFor("s3");
    const { controller } = makeController(st, "p21-app", remote, settings);
    const res = await controller.testConnection(settings, creds);
    expect(res.ok).toBe(true);
    expect(await inspectTarget(remote)).toBe("existing");
    st.close();
  });

  test("轮换 RK 成功提示明确不撤销旧密钥历史解密能力，不再宣称旧 RK 已失效", async () => {
    const f = await setupOssController();
    f.controller.rotateRecoveryKeyV2();
    const res = await submitPrompt(["pw1"], "确认", true);
    expect(res.closed).toBe(true);
    const all = h.notices.join(" ");
    expect(all).toContain("不撤销");
    expect(all).not.toContain("Recovery Key 已失效");
    expect(all).not.toContain("随之失效");
    await f.controller.lock();
    f.st.close();
  }, 30000);
});

test("正常未受篡改的 v2 仓库 resetLocalIndex 通过门禁并重新对齐（不误走 v1 分支）", async () => {
  const f = await setupOssController();
  const pinBefore = await f.st.getV2VaultPin();
  const resetSpy = vi.spyOn(f.st, "resetSyncIndex");
  await f.controller.resetLocalIndex();
  expect(resetSpy).toHaveBeenCalledTimes(1);
  expect(await f.st.getV2VaultPin()).toEqual(pinBefore);
  expect(h.notices.join(" ")).toContain("本机同步索引已重置");
  await f.controller.lock();
  f.st.close();
}, 30000);

describe("本轮 P1-2 协议层末次 OSS 版控检查 unknown 授权", () => {
  const ops = ["change", "rotate", "recover"] as const;
  async function runProtocolOp(
    op: (typeof ops)[number],
    remote: ReturnType<typeof makeOssRemote>,
    st: StateStore,
    sk: string,
    rk: string,
    ossWriteAuth?: { targetKey: string; allowUnknown: boolean }
  ) {
    const auth = {
      expectedTargetKey: ossTargetKey(settingsFor("oss")),
      ...(ossWriteAuth ? { ossWriteAuth } : {}),
    };
    if (op === "change")
      return changeVaultPasswordV2({
        remote,
        state: st,
        password: "pw1",
        newPassword: "pwChanged",
        secretKeyText: sk,
        ...auth,
      });
    if (op === "rotate")
      return rotateRecoveryKeyV2({
        remote,
        state: st,
        password: "pw1",
        secretKeyText: sk,
        ...auth,
      });
    return recoverPasswordV2Protocol({
      remote,
      state: st,
      recoveryKeyText: rk,
      newPassword: "pwRecovered",
      ...auth,
    });
  }

  test("协议末次查询返回 unknown（或查询抛错）时：无授权/false/异目标拒绝且零追加，匹配目标 allowUnknown=true 放行", async () => {
    for (const op of ops) {
      for (const scenario of [
        "none",
        "false",
        "wrongTarget",
        "throwing",
      ] as const) {
        const remote = makeOssRemote();
        const st = await StateStore.open(
          `p12-proto-${op}-${scenario}-${crypto.randomUUID()}`
        );
        const { draft } = await createOssV2(remote, st, "pw1");
        const sk = draft.secretKeyEncoded;
        const rk = must(draft.recoveryKeyEncoded);
        remote.bucketVersioning = async () => "unknown";
        if (scenario === "throwing")
          remote.bucketVersioning = async () => {
            throw new RemoteError(403, "AccessDenied");
          };
        const beforeCalls = remote.calls.length;
        const auth =
          scenario === "none" || scenario === "throwing"
            ? undefined
            : scenario === "false"
              ? {
                  targetKey: ossTargetKey(settingsFor("oss")),
                  allowUnknown: false,
                }
              : {
                  targetKey: ossTargetKey(settingsFor("oss", "other-prefix")),
                  allowUnknown: true,
                };
        await expect(
          runProtocolOp(op, remote, st, sk, rk, auth)
        ).rejects.toThrow("unknown");
        expect(
          remote.calls
            .slice(beforeCalls)
            .filter((c) => c.method === "appendObject")
        ).toHaveLength(0);
        expect((await readEffectiveV2(remote))?.keyVersion).toBe(1);
        st.close();
      }

      const okRemote = makeOssRemote();
      const okSt = await StateStore.open(
        `p12-proto-ok-${op}-${crypto.randomUUID()}`
      );
      const { draft: okDraft } = await createOssV2(okRemote, okSt, "pw1");
      okRemote.bucketVersioning = async () => "unknown";
      await expect(
        runProtocolOp(
          op,
          okRemote,
          okSt,
          okDraft.secretKeyEncoded,
          must(okDraft.recoveryKeyEncoded),
          { targetKey: ossTargetKey(settingsFor("oss")), allowUnknown: true }
        )
      ).resolves.toBeDefined();
      expect((await readEffectiveV2(okRemote))?.keyVersion).toBe(2);
      okSt.close();
    }
  }, 30_000);

  test("协议末次 unknown 授权也不放行 enabled/suspended；无 bucketVersioning 方法时无授权拒绝", async () => {
    const remote = makeOssRemote();
    const st = await StateStore.open(`p12-enabled-auth-${crypto.randomUUID()}`);
    const { draft } = await createOssV2(remote, st, "pw1");
    const auth = {
      targetKey: ossTargetKey(settingsFor("oss")),
      allowUnknown: true,
    };
    remote.bucketVersioning = async () => "enabled";
    await expect(
      changeVaultPasswordV2({
        remote,
        state: st,
        password: "pw1",
        newPassword: "pw2",
        secretKeyText: draft.secretKeyEncoded,
        ossWriteAuth: auth,
      })
    ).rejects.toThrow();
    (remote as { bucketVersioning?: unknown }).bucketVersioning = undefined;
    await expect(
      changeVaultPasswordV2({
        remote,
        state: st,
        password: "pw1",
        newPassword: "pw2",
        secretKeyText: draft.secretKeyEncoded,
      })
    ).rejects.toThrow("unknown");
    expect(
      remote.calls.filter((c) => c.method === "appendObject")
    ).toHaveLength(0);
    expect((await readEffectiveV2(remote))?.keyVersion).toBe(1);
    st.close();
  }, 30000);

  test("Controller 两次检查 disabled 后协议层末次 unknown：无本目标 ACK 零追加，有本目标 ACK 才放行", async () => {
    for (const ackMode of ["none", "otherTarget", "matching"] as const) {
      const f = await setupOssController();
      let vCalls = 0;
      f.remote.bucketVersioning = async () => {
        vCalls += 1;
        return vCalls <= 2 ? "disabled" : "unknown";
      };
      if (ackMode === "matching")
        await f.st.setOssUnknownVersioningAck(ossTargetKey(f.settings));
      else if (ackMode === "otherTarget")
        await f.st.setOssUnknownVersioningAck(
          ossTargetKey(settingsFor("oss", "other-prefix"))
        );
      const appendsBefore = f.remote.calls.filter(
        (c) => c.method === "appendObject"
      ).length;
      f.controller.changePassword();
      const res = await submitPrompt(
        ["pw1", "pwNext123", "pwNext123"],
        "确认",
        ackMode === "matching"
      );
      if (ackMode === "matching") {
        expect(res.closed).toBe(true);
        expect((await readEffectiveV2(f.remote))?.keyVersion).toBe(2);
      } else {
        expect(res.closed).toBe(false);
        expect(vCalls).toBe(3);
        expect(h.notices.join(" ")).toContain("unknown");
        expect(
          f.remote.calls
            .slice(appendsBefore)
            .filter((c) => c.method === "appendObject")
        ).toHaveLength(0);
        expect((await readEffectiveV2(f.remote))?.keyVersion).toBe(1);
      }
      await f.controller.lock();
      f.st.close();
    }
  }, 30_000);
});

async function sha256Hex(data: Uint8Array<ArrayBuffer>) {
  return sha256(data);
}

async function buildConflictEngineFixture() {
  const remote = makeOssRemote();
  const st = await StateStore.open(`p13-cf-${crypto.randomUUID()}`);
  const { out } = await createOssV2(remote, st, "pw1");
  const settings = settingsFor("oss");
  const { controller, internal } = makeController(
    st,
    `app-cf-${crypto.randomUUID()}`,
    remote,
    settings
  );
  const curBytes = utf8("本地冲突正文 current\n");
  const otherBytes = utf8("云端冲突正文 other\n");
  const mem = new Map<
    string,
    { data: Uint8Array<ArrayBuffer>; mtimeMs: number }
  >([["notes/conflict.md", { data: curBytes, mtimeMs: 1000 }]]);
  const disk = {
    async read(p: string) {
      const hit = mem.get(p);
      return hit ? { data: hit.data, mtimeMs: hit.mtimeMs } : null;
    },
    async apply(
      op: { kind: string; path: string; mtimeMs?: number },
      data?: Uint8Array<ArrayBuffer>
    ) {
      if (op.kind === "delete") mem.delete(op.path);
      else if (op.kind === "put" && data)
        mem.set(op.path, {
          data: new Uint8Array(data),
          mtimeMs: op.mtimeMs ?? 0,
        });
    },
  };
  const engine = await SyncEngine.open(
    remote,
    st,
    { ...out.session, protocolVersion: 2 },
    disk as unknown as Parameters<typeof SyncEngine.open>[3],
    false
  );
  const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...Array.from(b)));
  const entry: ConflictEntry = {
    id: "conflict-item-1",
    path: "notes/conflict.md",
    kind: "edit",
    mode: "local-held",
    current: {
      inlineBase64: b64(curBytes),
      deviceId: engine.deviceId,
      seq: 1,
      createdAtMs: 1000,
      plainSha256: await sha256Hex(curBytes),
      plainSize: curBytes.byteLength,
    },
    other: {
      inlineBase64: b64(otherBytes),
      deviceId: "remote-device-2",
      seq: 2,
      createdAtMs: 2000,
      plainSha256: await sha256Hex(otherBytes),
      plainSize: otherBytes.byteLength,
    },
    detectedAtMs: 3000,
  };
  await st.commit({ conflicts: [entry] });
  internal.engine = engine;
  const verifyIntegrity = (
    signal: AbortSignal | undefined,
    target: { remote: RemoteStore; session: typeof engine.session },
    writeTarget?: SyncEngine
  ) =>
    (
      controller as unknown as {
        verifySessionIntegrity: (
          s: AbortSignal | undefined,
          t: { remote: RemoteStore; session: typeof engine.session },
          w?: SyncEngine
        ) => Promise<void>;
      }
    ).verifySessionIntegrity(signal, target, writeTarget);
  engine.guardWrite = (signal) =>
    verifyIntegrity(signal, { remote, session: engine.session }, engine);
  return {
    remote,
    st,
    controller,
    internal,
    engine,
    mem,
    entry,
    curBytes,
    otherBytes,
    verifyIntegrity,
  };
}

describe("本轮 P1-3 批量用云端覆盖冲突前置完整性门禁", () => {
  test("正对照：未篡改远端时批量覆盖可正常解决冲突并更新本地文件", async () => {
    const c = await buildConflictEngineFixture();
    const result = await resolveAllConflictsWithRemote(c.engine, [c.entry.id]);
    expect(result.failed).toBeUndefined();
    expect(result.resolved).toEqual(["notes/conflict.md"]);
    expect(
      new TextDecoder().decode(must(c.mem.get("notes/conflict.md")).data)
    ).toBe("云端冲突正文 other\n");
    expect(c.st.conflicts.size).toBe(0);
    c.st.close();
  }, 30000);

  test("全新未 sticky 会话远端创世被替换后：控制器批量覆盖与协议批量入口零改盘/零改 resolution/seen/Outbox/远端", async () => {
    for (const viaController of [true, false]) {
      const c = await buildConflictEngineFixture();
      expect(c.internal.sessionIntegrityError).toBeUndefined();
      expect(c.engine.writeBlockedReason).toBeUndefined();

      // 替换远端创世为另一份合法创世（已证实替换发生在门禁校验时，尚未 sticky）
      const otherRemote = makeOssRemote();
      const otherSt = await StateStore.open(`p13-other-${crypto.randomUUID()}`);
      const other = await createOssV2(otherRemote, otherSt, "other-pw");
      otherSt.close();
      await c.remote.put(
        vaultV2GenesisPath,
        utf8(other.draft.genesisJson).buffer as ArrayBuffer,
        "application/json"
      );

      const fileBefore = new Uint8Array(
        must(c.mem.get("notes/conflict.md")).data
      );
      const resolutionBefore = await c.st.getResolution();
      const seenBefore = await c.st.getSeen();
      const outboxBefore = await c.st.outbox();
      const conflictsBefore = c.engine.state.conflicts.size;
      const writesBefore = countWrites(c.remote, 0);
      const logBefore = (await c.remote.get(keyWrapV2LogPath))?.body ?? null;
      expect(c.internal.sessionIntegrityError).toBeUndefined();

      let taskPromise: Promise<unknown> = Promise.resolve();
      if (viaController) {
        (c.internal as unknown as { scheduler: unknown }).scheduler = {
          task: <T>(fn: (s: AbortSignal) => Promise<T>) => {
            taskPromise = fn(new AbortController().signal);
            return taskPromise;
          },
        };
        c.controller.overwriteAllConflictsWithRemote([c.entry.id]);
      } else {
        taskPromise = resolveAllConflictsWithRemote(c.engine, [c.entry.id]);
      }
      await expect(taskPromise).rejects.toThrow();

      expect(
        new TextDecoder().decode(must(c.mem.get("notes/conflict.md")).data)
      ).toBe(new TextDecoder().decode(fileBefore));
      expect(await c.st.getResolution()).toEqual(resolutionBefore);
      expect(await c.st.getSeen()).toEqual(seenBefore);
      expect(await c.st.outbox()).toEqual(outboxBefore);
      expect(c.engine.state.conflicts.size).toBe(conflictsBefore);
      expect(countWrites(c.remote, 0)).toBe(writesBefore);
      expect((await c.remote.get(keyWrapV2LogPath))?.body ?? null).toEqual(
        logBefore
      );
      c.st.close();
    }
  }, 30_000);
});

describe("本轮 P1-4 网络临时错误非 sticky 与真篡改持久阻断区分", () => {
  test("v2 会话远端 503 / Failed to fetch 不 sticky、保留原错误实例与离线分类，恢复后自动续传", async () => {
    const f = await setupOssController();
    const engine = must(f.internal.engine);
    let mode: "ok" | "503" | "fetch" = "503";
    f.remote.before = (call) => {
      if (
        mode !== "ok" &&
        call.method === "get" &&
        (call.key === vaultV2GenesisPath || call.key === keyWrapV2LogPath)
      ) {
        if (mode === "503") throw new RemoteError(503);
        throw new TypeError("Failed to fetch");
      }
    };
    let e1: unknown;
    try {
      await engine.push("notes/net-v2.md", utf8("v2 data"), 5001);
    } catch (err) {
      e1 = err;
    }
    expect(e1).toBeInstanceOf(RemoteError);
    expect(must(e1 as RemoteError | undefined).status).toBe(503);
    expect(classifyError(e1).kind).toBe("offline");
    const failedRetry = (
      f.controller as unknown as {
        failed: (e: unknown, m?: boolean) => unknown;
      }
    ).failed.bind(f.controller)(e1, false);
    expect(failedRetry).toBe(true);
    expect(f.internal.sessionIntegrityError).toBeUndefined();
    expect(engine.writeBlockedReason).toBeUndefined();

    mode = "fetch";
    let e2: unknown;
    try {
      await engine.push("notes/net-v2.md", utf8("v2 data"), 5002);
    } catch (err) {
      e2 = err;
    }
    expect(e2).toBeInstanceOf(TypeError);
    expect((e2 as Error).message).toBe("Failed to fetch");
    expect(classifyError(e2).kind).toBe("offline");
    expect(f.internal.sessionIntegrityError).toBeUndefined();
    expect(engine.writeBlockedReason).toBeUndefined();

    mode = "ok";
    f.remote.before = undefined;
    await expect(
      engine.push("notes/net-v2.md", utf8("v2 data"), 5003)
    ).resolves.toBeDefined();
    expect(f.internal.sessionIntegrityError).toBeUndefined();
    await f.controller.lock();
    f.st.close();
  }, 30000);

  test("v1 会话在 verifySessionIntegrity 阶段直接拒绝常规同步（零远端写）", async () => {
    const remote = makeS3Remote();
    await connect(remote, "v1pw");
    const st = await StateStore.open(`p14-v1-net-${crypto.randomUUID()}`);
    const settings = settingsFor("s3");
    const { controller, internal } = makeController(
      st,
      "p14-v1-net-app",
      remote,
      settings
    );
    controller.confirmV2RecoveryCard = async () => false;
    const writesBefore = countWrites(remote, 0);
    await expect(controller.enable(settings, creds, "v1pw")).rejects.toThrow(
      "已停止 v1 常规同步"
    );
    expect(internal.engine).toBeUndefined();
    expect(countWrites(remote, 0)).toBe(writesBefore);
    st.close();
  }, 30000);

  test("反向对照：已证实篡改设置 sticky 后即便远端恢复完好，仍持续拒绝直到重新认证", async () => {
    const f = await setupOssController();
    const engine = must(f.internal.engine);
    const origGenesisBody = new Uint8Array(
      must(await f.remote.get(vaultV2GenesisPath)).body
    );
    const otherRemote = makeOssRemote();
    const otherSt = await StateStore.open(`p14-other-${crypto.randomUUID()}`);
    const other = await createOssV2(otherRemote, otherSt, "other-pw");
    otherSt.close();
    await f.remote.put(
      vaultV2GenesisPath,
      utf8(other.draft.genesisJson).buffer as ArrayBuffer,
      "application/json"
    );
    await expect(
      engine.push("notes/tamper.md", utf8("x"), 7001)
    ).rejects.toThrow("会话完整性/钉扎校验未通过");
    expect(f.internal.sessionIntegrityError).toBeDefined();
    expect(engine.writeBlockedReason).toBeTruthy();

    await f.remote.put(
      vaultV2GenesisPath,
      origGenesisBody.buffer as ArrayBuffer,
      "application/json"
    );
    await expect(
      engine.push("notes/tamper.md", utf8("x"), 7002)
    ).rejects.toThrow("会话完整性/钉扎校验未通过");
    expect(f.internal.sessionIntegrityError).toBeDefined();
    await f.controller.lock();
    f.st.close();
  }, 30000);
});

describe("第四轮收口：恢复秘密落盘取消保护、恢复后 unknown 门禁与重复 pin CAS 重试", () => {
  test("finalizeUnlock 的 setV2SecretKey 阶段暂停并调用 lock()：pin 保留但 engine/keys/authKey 全空，新口令可解锁", async () => {
    const f = await setupOssController();
    await f.controller.lock();
    const pinBefore = must(await f.st.getV2VaultPin());
    const origSetSk = f.st.setV2SecretKey.bind(f.st);
    let lockedInsideFinalize = false;
    vi.spyOn(f.st, "setV2SecretKey").mockImplementation(
      async (text, binding) => {
        const out = await origSetSk(text, binding);
        if (!lockedInsideFinalize) {
          lockedInsideFinalize = true;
          await f.controller.lock();
        }
        return out;
      }
    );
    f.controller.recoverPasswordV2();
    const res = await submitPrompt([f.rk, "pwMidFin", "pwMidFin", f.sk]);
    expect(lockedInsideFinalize).toBe(true);
    expect(res.closed).toBe(false);
    expect(f.internal.locked).toBe(true);
    expect(f.internal.engine).toBeUndefined();
    expect(await f.st.getKeys()).toBeUndefined();
    expect(await f.st.getV2AuthKey()).toBeUndefined();
    // 已确认远端提交已升到 v2，pin 保留且推进到 2
    expect((await readEffectiveV2(f.remote))?.keyVersion).toBe(2);
    const pinAfter = must(await f.st.getV2VaultPin());
    expect(pinAfter.vaultId).toBe(pinBefore.vaultId);
    expect(pinAfter.minKeyVersion).toBe(2);
    // 清理序列化后秘密仍为空
    await f.controller.lock();
    expect(await f.st.getKeys()).toBeUndefined();
    expect(await f.st.getV2AuthKey()).toBeUndefined();
    const st2 = await StateStore.open(`unlock-midfin-${crypto.randomUUID()}`);
    await expect(
      unlockVaultV2({
        remote: f.remote,
        state: st2,
        password: "pwMidFin",
        secretKeyText: f.sk,
      })
    ).resolves.toBeDefined();
    st2.close();
    f.st.close();
  }, 30000);

  test("恢复提交回调前两次 IndexedDB 读取期间发生锁定：owner 已占用，取消零远端追加且密钥为空", async () => {
    const f = await setupOssController();
    await f.controller.lock();
    const origGetVaultId = f.st.getVaultId.bind(f.st);
    let once = false;
    vi.spyOn(f.st, "getVaultId").mockImplementation(async () => {
      const v = await origGetVaultId();
      if (!once) {
        once = true;
        await f.controller.lock();
      }
      return v;
    });
    const appendsBefore = f.remote.calls.filter(
      (c) => c.method === "appendObject"
    ).length;
    f.controller.recoverPasswordV2();
    const res = await submitPrompt([f.rk, "pwEarlyLock", "pwEarlyLock", f.sk]);
    expect(once).toBe(true);
    expect(res.closed).toBe(false);
    expect(
      f.remote.calls
        .slice(appendsBefore)
        .filter((c) => c.method === "appendObject")
    ).toHaveLength(0);
    expect((await readEffectiveV2(f.remote))?.keyVersion).toBe(1);
    expect(f.internal.engine).toBeUndefined();
    expect(f.internal.locked).toBe(true);
    expect(await f.st.getKeys()).toBeUndefined();
    expect(await f.st.getV2AuthKey()).toBeUndefined();
    f.st.close();
  }, 30000);

  test("协议层 unknown 放行严格要求非空 expectedTargetKey 且与授权目标相等（缺失即拒绝零追加）", async () => {
    const remote = makeOssRemote();
    const st = await StateStore.open(
      `exp-target-missing-${crypto.randomUUID()}`
    );
    const { draft } = await createOssV2(remote, st, "pw1");
    remote.bucketVersioning = async () => "unknown";
    const tk = ossTargetKey(settingsFor("oss"));
    await expect(
      changeVaultPasswordV2({
        remote,
        state: st,
        password: "pw1",
        newPassword: "pw2",
        secretKeyText: draft.secretKeyEncoded,
        ossWriteAuth: { targetKey: tk, allowUnknown: true },
      })
    ).rejects.toThrow("unknown");
    await expect(
      recoverPasswordV2Protocol({
        remote,
        state: st,
        recoveryKeyText: must(draft.recoveryKeyEncoded),
        newPassword: "pwRecNoTarget",
        ossWriteAuth: { targetKey: tk, allowUnknown: true },
      })
    ).rejects.toThrow("unknown");
    expect(
      remote.calls.filter((c) => c.method === "appendObject")
    ).toHaveLength(0);
    expect((await readEffectiveV2(remote))?.keyVersion).toBe(1);
    st.close();
  }, 30000);

  test("恢复前三次 disabled、第四次 unknown/403：无 ACK 时 keyVersion 升 2 但保持锁定零后续远端写；有本目标 ACK 才正常启动", async () => {
    for (const fourth of ["unknown", "403"] as const) {
      for (const hasAck of [false, true]) {
        const f = await setupOssController();
        let vCalls = 0;
        let fourthDone = false;
        let callsAtFourth = 0;
        f.remote.bucketVersioning = async () => {
          vCalls += 1;
          if (vCalls <= 3) return "disabled";
          fourthDone = true;
          callsAtFourth = f.remote.calls.length;
          if (fourth === "403") throw new RemoteError(403, "AccessDenied");
          return "unknown";
        };
        if (hasAck)
          await f.st.setOssUnknownVersioningAck(ossTargetKey(f.settings));
        f.controller.recoverPasswordV2();
        const res = await submitPrompt(
          [f.rk, "pwAfterVer", "pwAfterVer", f.sk],
          "确认",
          hasAck
        );
        expect(fourthDone).toBe(true);
        expect(vCalls).toBe(4);
        expect((await readEffectiveV2(f.remote))?.keyVersion).toBe(2);
        if (!hasAck) {
          expect(res.closed).toBe(false);
          expect(f.internal.locked).toBe(true);
          expect(f.internal.engine).toBeUndefined();
          expect(await f.st.getKeys()).toBeUndefined();
          expect(await f.st.getV2AuthKey()).toBeUndefined();
          expect(countWrites(f.remote, callsAtFourth)).toBe(0);
          expect(
            f.remote.calls
              .slice(callsAtFourth)
              .filter((c) => c.method === "appendObject")
          ).toHaveLength(0);
          expect(h.notices.join(" ")).toContain("unknown");
        } else {
          expect(res.closed).toBe(true);
          expect(f.internal.locked).toBe(false);
          const eng = must(f.internal.engine);
          expect(eng.writeBlockedReason).toBeUndefined();
          await expect(
            eng.push("notes/after-ack-sync.md", utf8("sync ok"), 9101)
          ).resolves.toBeDefined();
        }
        await f.controller.lock();
        f.st.close();
      }
    }
  }, 30_000);

  test("连续两次合法 pin CAS 冲突均不 sticky、分类为可退避重试；竞争解除后同一会话成功同步", async () => {
    const f = await setupOssController();
    const engine = must(f.internal.engine);
    const spy = vi
      .spyOn(f.st, "commitV2Pin")
      .mockRejectedValueOnce(new V2PinConcurrentUpdateError())
      .mockRejectedValueOnce(new V2PinConcurrentUpdateError());
    let err: unknown;
    try {
      await engine.push("notes/pin-race.md", utf8("race data"), 9201);
    } catch (e) {
      err = e;
    }
    expect(spy).toHaveBeenCalledTimes(2);
    expect(err).toBeInstanceOf(V2PinConcurrentUpdateError);
    expect(f.internal.sessionIntegrityError).toBeUndefined();
    expect(engine.writeBlockedReason).toBeUndefined();
    const cls = classifyError(err);
    expect(cls.code).toBe("pin-concurrent-update");
    const failedRetry = (
      f.controller as unknown as {
        failed: (e: unknown, m?: boolean) => unknown;
      }
    ).failed.bind(f.controller)(err, false);
    expect(failedRetry).toBe(true);
    spy.mockRestore();
    await expect(
      engine.push("notes/pin-race.md", utf8("race data"), 9202)
    ).resolves.toBeDefined();
    expect(f.internal.sessionIntegrityError).toBeUndefined();
    expect(engine.writeBlockedReason).toBeUndefined();
    await f.controller.lock();
    f.st.close();
  }, 30000);
});

describe("跨 lock owner 交接", () => {
  test("跨 lock 交接不复活：交接中途 lock() 递增 lockGeneration 并 abort owner，后续 start 不执行", async () => {
    const c = Object.create(Controller.prototype) as Record<string, unknown>;
    c.lockGeneration = 0;
    c.disposed = false;
    c.locked = true;
    c.manual = undefined;
    c.state = { lock: () => Promise.resolve() };
    c.pause = async () => {};
    c.renderStatus = () => {};

    let entered = false;
    let releaseGate!: () => void;
    const gate = new Promise<void>((r) => {
      releaseGate = r;
    });
    let startCalls = 0;

    const handoff = (
      c.runOwnedEpochHandoff as (
        fn: (o: AbortController, g: number, live: () => void) => Promise<void>
      ) => Promise<void>
    ).call(c, async (_owner, _gen, assertLive) => {
      entered = true;
      await gate;
      assertLive();
      startCalls++;
    });
    while (!entered) await new Promise((r) => setTimeout(r, 2));
    const ownerDuring = c.manual as AbortController;
    expect(ownerDuring).toBeInstanceOf(AbortController);
    await (c.lock as () => Promise<void>).call(c);
    expect(c.lockGeneration).toBe(1);
    expect(c.locked).toBe(true);
    expect(ownerDuring.signal.aborted).toBe(true);
    releaseGate();
    await expect(handoff).rejects.toThrow("纪元认证/交接已被锁定");
    expect(startCalls).toBe(0);
    expect(c.locked).toBe(true);
  });
});

describe("R2 P1-1 自定义配置目录升级受控恢复出口", () => {
  test("真实 Controller 启动：未完成 PULL_PLAN 阻断任意新写 -> 受控恢复原计划 -> 原子规范迁移 -> 解除阻断并正常同步", async () => {
    const remote = makeOssRemote();
    const appId = `r2-p1-1-ctrl-${crypto.randomUUID()}`;
    const pw = "pw-r2-p1-1";
    const settings = settingsFor("oss");

    // 1. 先在远端建好 v2 仓库并由另一台设备发布普通笔记 notes/in-flight.md（走 admission）
    const stSeed = await StateStore.open(`seed-${crypto.randomUUID()}`);
    const { draft: seedDraft, out: seedOut } = await createOssV2(
      remote,
      stSeed,
      pw
    );
    const { confirmAndBootstrapAdmission } = await import(
      "../src/sync/admission-io"
    );
    const { PULL_CURSOR, PULL_PLAN } = await import("../src/local/state-store");
    const seedMem = new Map<string, { data: Bytes; mtimeMs: number }>();
    const seedDisk = {
      async read(p: string) {
        return seedMem.get(p) ?? null;
      },
      async apply(op: { kind: string; path?: string }, data?: Bytes) {
        if (op.kind === "delete" && op.path) seedMem.delete(op.path);
        else if (op.kind === "put" && op.path && data)
          seedMem.set(op.path, { data, mtimeMs: Date.now() });
      },
    };
    const seedEng = await SyncEngine.open(
      remote,
      stSeed,
      seedOut.session,
      seedDisk,
      false
    );
    await confirmAndBootstrapAdmission({
      remote,
      state: stSeed,
      session: seedOut.session,
    });
    const noteBytes = utf8("in-flight-note-body");
    seedMem.set("notes/in-flight.md", { data: noteBytes, mtimeMs: 100 });
    await seedEng.push("notes/in-flight.md", noteBytes, 100);
    stSeed.close();

    // 2. 构造自定义配置目录 .custom 的旧数据库：已解锁 v2、含旧 .custom/app.json 行，并在拉取 notes/in-flight.md 时落盘前断电留下 PULL_PLAN
    const st = await StateStore.open(appId);
    await st.setCredentials(creds);
    const unlocked = await unlockVaultV2({
      remote,
      state: st,
      password: pw,
      secretKeyText: seedDraft.secretKeyEncoded,
    });
    await st.setKeys(unlocked.session.keys);
    await st.setV2AuthKey(unlocked.session.authKey ?? null);
    await st.commit({ vaultId: unlocked.session.vaultId });
    await st.setProtocolVersion(2);
    const localFiles = new Map<string, { data: Bytes; mtimeMs: number }>();
    localFiles.set(".custom/app.json", {
      data: utf8('{"tabSize":4}'),
      mtimeMs: 50,
    });
    const fakeBlob = {
      kind: "single" as const,
      blobId: await sha256(utf8('{"tabSize":4}')),
      plainSha256: await sha256(utf8('{"tabSize":4}')),
      plainSize: 13,
      cipherSize: 47,
    };
    await st.commit({
      files: [
        {
          path: ".custom/app.json",
          blob: fakeBlob,
          mtimeMs: 50,
          lastCommit: { deviceId: "legacy-dev", seq: 1 },
        },
      ],
    });
    const origStCommit = st.commit.bind(st);
    let planPersisted = false;
    st.commit = async (batch) => {
      await origStCommit(batch);
      if (!planPersisted && batch.metaPut && PULL_PLAN in batch.metaPut) {
        planPersisted = true;
        throw new Error("power-cut-after-plan-persist");
      }
    };
    const crashDisk = {
      async read(p: string) {
        return localFiles.get(p) ?? null;
      },
      async apply() {
        throw new Error("should-not-reach-apply");
      },
      ignored: () => false,
    };
    const crashEng = await SyncEngine.open(
      remote,
      st,
      unlocked.session,
      crashDisk,
      false
    );
    await expect(crashEng.pull()).rejects.toThrow(
      "power-cut-after-plan-persist"
    );
    st.commit = origStCommit;
    expect(await st.getMeta(PULL_PLAN)).toBeDefined();
    expect(await st.getMeta(PULL_CURSOR)).toBeDefined();

    // 3. 用真实 Controller 启动（自定义 configDir = ".custom"），构造支持普通文件与隐藏配置目录的内存 Vault
    const makeTFile = (p: string) => ({
      path: p,
      stat: {
        mtime: localFiles.get(p)?.mtimeMs ?? Date.now(),
        size: localFiles.get(p)?.data.length ?? 0,
      },
    });
    const adapter = {
      exists: async (p: string) => localFiles.has(p),
      stat: async (p: string) => {
        const entry = localFiles.get(p);
        return entry
          ? { type: "file", mtime: entry.mtimeMs, size: entry.data.length }
          : null;
      },
      list: async (dir: string) => {
        const prefix = dir ? `${dir.replace(/\/+$/, "")}/` : "";
        const files: string[] = [];
        const folders = new Set<string>();
        for (const k of localFiles.keys()) {
          if (!k.startsWith(prefix)) continue;
          const rest = k.slice(prefix.length);
          const slash = rest.indexOf("/");
          if (slash === -1) files.push(k);
          else folders.add(`${prefix}${rest.slice(0, slash)}`);
        }
        return { files, folders: [...folders] };
      },
      readBinary: async (p: string) => {
        const entry = localFiles.get(p);
        if (!entry) throw new Error(`ENOENT ${p}`);
        return entry.data.slice().buffer;
      },
      writeBinary: async (
        p: string,
        buf: ArrayBuffer,
        opts?: { mtime?: number }
      ) => {
        localFiles.set(p, {
          data: new Uint8Array(buf.slice(0)),
          mtimeMs: opts?.mtime ?? Date.now(),
        });
      },
      remove: async (p: string) => {
        localFiles.delete(p);
      },
      mkdir: async () => {},
      rename: async (from: string, to: string) => {
        const entry = localFiles.get(from);
        if (entry) {
          localFiles.delete(from);
          localFiles.set(to, entry);
        }
      },
    };
    const app = {
      appId,
      vault: {
        configDir: ".custom",
        adapter,
        getFiles: () =>
          [...localFiles.keys()]
            .filter((p) => !p.startsWith("."))
            .map(makeTFile),
        getAbstractFileByPath: (p: string) =>
          localFiles.has(p) && !p.startsWith(".") ? makeTFile(p) : null,
        readBinary: async (f: { path: string }) => adapter.readBinary(f.path),
        createBinary: async (
          p: string,
          buf: ArrayBuffer,
          opts?: { mtime?: number }
        ) => {
          await adapter.writeBinary(p, buf, opts);
          return makeTFile(p);
        },
        modifyBinary: async (
          f: { path: string },
          buf: ArrayBuffer,
          opts?: { mtime?: number }
        ) => {
          await adapter.writeBinary(f.path, buf, opts);
        },
        delete: async (f: { path: string }) => {
          localFiles.delete(f.path);
        },
        createFolder: async () => {},
        on: () => ({}),
      },
      workspace: {
        on: () => ({}),
        onLayoutReady: () => {},
        getActiveFile: () => null,
        getActiveViewOfType: () => null,
      },
    };
    const plugin = {
      app,
      loadData: vi.fn(async () => settings),
      saveData: vi.fn(async () => {}),
      registerDomEvent: vi.fn(),
      registerEvent: vi.fn(),
    } as unknown as Plugin;

    const controller = new Controller(plugin, appId, st);
    const internal = controller as unknown as {
      store: (...args: unknown[]) => RemoteStore;
      engine?: SyncEngine;
      cycle?: { notify: (path: string) => number };
      scheduler?: {
        now: (hooks?: {
          onFailure?: (err: unknown) => void;
        }) => Promise<unknown>;
        stop: () => Promise<void>;
      };
      configMigrationBlockedReason?: string;
      restore: () => Promise<void>;
    };
    internal.store = () => remote;

    const prevDocument = (globalThis as { document?: unknown }).document;
    const prevWindow = (globalThis as { window?: unknown }).window;
    if (prevDocument === undefined)
      (globalThis as { document?: unknown }).document = {
        addEventListener: () => {},
        removeEventListener: () => {},
      };
    if (prevWindow === undefined)
      (globalThis as { window?: unknown }).window = {
        addEventListener: () => {},
        removeEventListener: () => {},
      };
    try {
      await controller.init();
      // 升级启动时存在 PULL_PLAN：必须阻断迁移并保留旧行
      expect(internal.configMigrationBlockedReason).toContain("拉取物化计划");
      expect(st.files.has(".custom/app.json")).toBe(true);

      // restore() 启动引擎，但未完成受控恢复前任意直接写入必须被阻断
      await internal.restore();
      expect(internal.engine).toBeDefined();
      await expect(
        internal.engine!.push("notes/unauth.md", utf8("blocked"), 200)
      ).rejects.toThrow("配置路径迁移被未完成事务阻断");

      // 4. 在受控恢复窗口内部（recoverPull 已结束、migrateConfigPaths 尚未落账前）注入外部直写与常规拉取，
      //    验证 scoped recoveryPermit 绝不会放开普通写入口或常规 pull
      const origMigrate = st.migrateConfigPaths.bind(st);
      let midWindowChecked = false;
      const migrateSpy = vi
        .spyOn(st, "migrateConfigPaths")
        .mockImplementation(async (cfgDir, platform) => {
          const writesBefore = countWrites(remote, 0);
          await expect(
            internal.engine!.push("notes/mid-window.md", utf8("forbidden"), 300)
          ).rejects.toThrow("配置路径迁移被未完成事务阻断");
          await expect(internal.engine!.pull()).rejects.toThrow(
            "配置路径迁移被未完成事务阻断"
          );
          expect(countWrites(remote, 0)).toBe(writesBefore);
          midWindowChecked = true;
          return origMigrate(cfgDir, platform);
        });

      // 通过真实调度入口触发同步：受控恢复 PULL_PLAN -> 自动规范迁移 -> 解除阻断 -> 正常同步
      let syncErr: unknown;
      await internal.scheduler!.now({
        onFailure: (err) => {
          syncErr = err;
        },
      });
      migrateSpy.mockRestore();
      expect(syncErr).toBeUndefined();
      expect(midWindowChecked).toBe(true);

      expect(await st.getMeta(PULL_PLAN)).toBeUndefined();
      expect(await st.getMeta(PULL_CURSOR)).toBeUndefined();
      expect(internal.configMigrationBlockedReason).toBeUndefined();
      expect(st.files.has(".custom/app.json")).toBe(false);
      expect(st.files.has(".obsidian/app.json")).toBe(true);
      expect(localFiles.get("notes/in-flight.md")?.data).toEqual(noteBytes);

      // 5. 阻断解除后新命名空间可正常写入并推送新笔记到远端
      localFiles.set("notes/after-recovery.md", {
        data: utf8("recovered-and-live"),
        mtimeMs: 500,
      });
      internal.cycle!.notify("notes/after-recovery.md");
      await internal.scheduler!.now({
        onFailure: (err) => {
          syncErr = err;
        },
      });
      expect(syncErr).toBeUndefined();
      expect(st.files.has("notes/after-recovery.md")).toBe(true);

      await stopScheduler(internal as unknown as ControllerInternals);
    } finally {
      if (prevDocument === undefined)
        delete (globalThis as { document?: unknown }).document;
      if (prevWindow === undefined)
        delete (globalThis as { window?: unknown }).window;
      st.close();
    }
  }, 30_000);

  test("R3 P1-1: bulkRestore 受控恢复仅按已持久化基线恢复目标文件，不调用常规 engine.pull() 拉入新提交", async () => {
    const remote = makeOssRemote();
    const appId = `ctrl-bulk-restore-scoped-${crypto.randomUUID()}`;
    const st = await StateStore.open(appId);
    const { draft } = await createOssV2(remote, st, "pw1");
    const unlocked = await unlockVaultV2({
      remote,
      state: st,
      password: "pw1",
      secretKeyText: draft.secretKeyEncoded,
    });
    await st.setCredentials(creds);
    await st.setKeys(unlocked.session.keys);
    await st.setV2AuthKey(unlocked.session.authKey ?? null);
    await st.commit({ vaultId: unlocked.session.vaultId });
    await st.setProtocolVersion(2);
    const session = unlocked.session;

    // 1. 设备 B 先推入 .obsidian/app.json 与 notes/restored.md，本机拉齐
    const stB = await StateStore.open(`ctrl-bulk-b-${crypto.randomUUID()}`);
    const filesB = new Map<string, { data: Bytes; mtimeMs: number }>([
      [".obsidian/app.json", { data: utf8('{"a":1}'), mtimeMs: 100 }],
      ["notes/restored.md", { data: utf8("baseline-v1"), mtimeMs: 100 }],
    ]);
    const engineB = await SyncEngine.open(remote, stB, session, {
      ignored: () => false,
      read: async (p) => filesB.get(p) ?? null,
      apply: async () => {},
    });
    await engineB.push(".obsidian/app.json", utf8('{"a":1}'), 100);
    await engineB.push("notes/restored.md", utf8("baseline-v1"), 100);

    const localFiles = new Map<string, { data: Bytes; mtimeMs: number }>();
    const seedEngine = await SyncEngine.open(remote, st, session, {
      ignored: () => false,
      read: async (p) => localFiles.get(p) ?? null,
      apply: async (op, data) => {
        if (op.kind === "put" && data)
          localFiles.set(op.path, { data, mtimeMs: op.mtimeMs });
        else if (op.kind === "delete") localFiles.delete(op.path);
      },
    });
    await seedEngine.pull();

    // 2. 模拟旧自定义目录存在未完成 v2 bulkRestore 物化计划（原授权前像为 null，磁盘均待恢复）
    localFiles.delete("notes/restored.md");
    localFiles.delete(".custom/app.json");
    const appRow = must(st.files.get(".obsidian/app.json"));
    const restoredRow = must(st.files.get("notes/restored.md"));
    await st.commit({
      files: [{ ...appRow, path: ".custom/app.json" }],
      bulkRestore: {
        version: 2,
        txId: "tx-bulk-scoped-1",
        entries: [
          {
            path: ".custom/app.json",
            beforeSha256: null,
            targetBlob: appRow.blob,
            targetMtimeMs: appRow.mtimeMs,
            done: false,
          },
          {
            path: "notes/restored.md",
            beforeSha256: null,
            targetBlob: restoredRow.blob,
            targetMtimeMs: restoredRow.mtimeMs,
            done: false,
          },
        ],
      },
    });

    // 3. 远端 B 在本机恢复前又推了一条全新提交 notes/fresh-remote.md
    await engineB.push("notes/fresh-remote.md", utf8("remote-new"), 250);
    stB.close();

    const settings: Settings = settingsFor("oss");
    const makeTFile = (p: string) => ({
      path: p,
      stat: {
        mtime: localFiles.get(p)?.mtimeMs ?? 1,
        size: localFiles.get(p)?.data.length ?? 0,
      },
    });
    const adapter = {
      exists: async (p: string) => localFiles.has(p),
      stat: async (p: string) => {
        const entry = localFiles.get(p);
        return entry
          ? { type: "file", mtime: entry.mtimeMs, size: entry.data.length }
          : null;
      },
      list: async (dir: string) => {
        const prefix = dir ? `${dir.replace(/\/+$/, "")}/` : "";
        const files: string[] = [];
        const folders = new Set<string>();
        for (const k of localFiles.keys()) {
          if (!k.startsWith(prefix)) continue;
          const rest = k.slice(prefix.length);
          const slash = rest.indexOf("/");
          if (slash === -1) files.push(k);
          else folders.add(`${prefix}${rest.slice(0, slash)}`);
        }
        return { files, folders: [...folders] };
      },
      readBinary: async (p: string) => {
        const entry = localFiles.get(p);
        if (!entry) throw new Error(`ENOENT ${p}`);
        return entry.data.slice().buffer;
      },
      writeBinary: async (
        p: string,
        buf: ArrayBuffer,
        opts?: { mtime?: number }
      ) => {
        localFiles.set(p, {
          data: new Uint8Array(buf.slice(0)),
          mtimeMs: opts?.mtime ?? Date.now(),
        });
      },
      remove: async (p: string) => {
        localFiles.delete(p);
      },
      mkdir: async () => {},
      rename: async (from: string, to: string) => {
        const entry = localFiles.get(from);
        if (entry) {
          localFiles.delete(from);
          localFiles.set(to, entry);
        }
      },
    };
    const app = {
      appId,
      vault: {
        configDir: ".custom",
        adapter,
        getFiles: () =>
          [...localFiles.keys()]
            .filter((p) => !p.startsWith("."))
            .map(makeTFile),
        getAbstractFileByPath: (p: string) =>
          localFiles.has(p) && !p.startsWith(".") ? makeTFile(p) : null,
        readBinary: async (f: { path: string }) => adapter.readBinary(f.path),
        createBinary: async (
          p: string,
          buf: ArrayBuffer,
          opts?: { mtime?: number }
        ) => {
          await adapter.writeBinary(p, buf, opts);
          return makeTFile(p);
        },
        modifyBinary: async (
          f: { path: string },
          buf: ArrayBuffer,
          opts?: { mtime?: number }
        ) => {
          await adapter.writeBinary(f.path, buf, opts);
        },
        delete: async (f: { path: string }) => {
          localFiles.delete(f.path);
        },
        createFolder: async () => {},
        on: () => ({}),
      },
      workspace: {
        on: () => ({}),
        onLayoutReady: () => {},
        getActiveFile: () => null,
        getActiveViewOfType: () => null,
      },
    };
    const plugin = {
      app,
      loadData: vi.fn(async () => settings),
      saveData: vi.fn(async () => {}),
      registerDomEvent: vi.fn(),
      registerEvent: vi.fn(),
    } as unknown as Plugin;

    const controller = new Controller(plugin, appId, st);
    const internal = controller as unknown as {
      store: (...args: unknown[]) => RemoteStore;
      engine?: SyncEngine;
      scheduler?: {
        now: (hooks?: {
          onFailure?: (err: unknown) => void;
        }) => Promise<unknown>;
        stop: () => Promise<void>;
      };
      configMigrationBlockedReason?: string;
      restore: () => Promise<void>;
    };
    internal.store = () => remote;

    const prevDocument = (globalThis as { document?: unknown }).document;
    const prevWindow = (globalThis as { window?: unknown }).window;
    if (prevDocument === undefined)
      (globalThis as { document?: unknown }).document = {
        addEventListener: () => {},
        removeEventListener: () => {},
      };
    if (prevWindow === undefined)
      (globalThis as { window?: unknown }).window = {
        addEventListener: () => {},
        removeEventListener: () => {},
      };
    try {
      await controller.init();
      expect(internal.configMigrationBlockedReason).toContain("批量恢复");
      await internal.restore();

      const origMigrate = st.migrateConfigPaths.bind(st);
      let checkedBeforeMigrate = false;
      const migrateSpy = vi
        .spyOn(st, "migrateConfigPaths")
        .mockImplementation(async (cfgDir, platform) => {
          // 在 migrateConfigPaths 执行瞬间核验：
          // 1) bulkRestore 目标已恢复且清空；
          // 2) 绝未在迁移恢复窗口内调用常规 pull 拉入 notes/fresh-remote.md！
          expect(await st.getBulkRestore()).toBeUndefined();
          expect(localFiles.get("notes/restored.md")?.data).toEqual(
            utf8("baseline-v1")
          );
          expect(st.files.has("notes/fresh-remote.md")).toBe(false);
          expect(localFiles.has("notes/fresh-remote.md")).toBe(false);
          checkedBeforeMigrate = true;
          return origMigrate(cfgDir, platform);
        });

      let syncErr: unknown;
      await internal.scheduler!.now({
        onFailure: (err) => {
          syncErr = err;
        },
      });
      migrateSpy.mockRestore();
      expect(syncErr).toBeUndefined();
      expect(checkedBeforeMigrate).toBe(true);
      expect(internal.configMigrationBlockedReason).toBeUndefined();
      // 迁移解除阻断后，后续正常 Cycle 才拉入 notes/fresh-remote.md
      expect(st.files.has("notes/fresh-remote.md")).toBe(true);
      expect(localFiles.get("notes/fresh-remote.md")?.data).toEqual(
        utf8("remote-new")
      );

      await stopScheduler(internal as unknown as ControllerInternals);
    } finally {
      if (prevDocument === undefined)
        delete (globalThis as { document?: unknown }).document;
      if (prevWindow === undefined)
        delete (globalThis as { window?: unknown }).window;
      st.close();
    }
  }, 30_000);

  test("R4 P0-2: bulkRestore 落账前/后断电与重新创建/修改/删除及旧版 string[] 全分支严格遵守 materializationOrigin，绝不重新授权覆盖新编辑", async () => {
    const { recoverPendingBulkRestore, reviewBatch } = await import(
      "../src/sync/bulk-guard"
    );
    const { sha256 } = await import("../src/crypto/bytes");

    const remote = makeOssRemote();
    const appId = `bulk-r4-p02-${crypto.randomUUID()}`;
    const st = await StateStore.open(appId);
    const { draft } = await createOssV2(remote, st, "pw1");
    const unlocked = await unlockVaultV2({
      remote,
      state: st,
      password: "pw1",
      secretKeyText: draft.secretKeyEncoded,
    });
    const localFiles = new Map<string, { data: Bytes; mtimeMs: number }>();
    let failOnPath: string | null = null;
    const disk = {
      ignored: () => false,
      read: async (p: string) => localFiles.get(p) ?? null,
      size: async (p: string) => localFiles.get(p)?.data.length ?? null,
      apply: async (
        op: { kind: string; path?: string; mtimeMs?: number },
        data?: Bytes,
        expected?: string | null
      ) => {
        if (op.kind === "put" && op.path && data) {
          if (failOnPath === op.path) throw new Error("power-cut-mid-restore");
          const cur = localFiles.get(op.path);
          const curSha = cur ? await sha256(cur.data) : null;
          if (expected !== undefined && curSha !== expected)
            throw new Error("Local file changed");
          localFiles.set(op.path, { data, mtimeMs: op.mtimeMs ?? 1 });
        } else if (op.kind === "delete" && op.path) {
          localFiles.delete(op.path);
        }
      },
    };
    const engine = await SyncEngine.open(remote, st, unlocked.session, disk);
    const seedNames = [
      "before-clean.md",
      "before-recreated.md",
      "before-modified.md",
      "before-deleted.md",
      "after-clean.md",
      "after-edited.md",
      "after-deleted.md",
      "legacy-done.md",
      "legacy-absent.md",
      "legacy-edited.md",
    ];
    for (const p of seedNames) {
      const bytes = utf8(`baseline-${p}`);
      localFiles.set(p, { data: bytes, mtimeMs: 100 });
      await engine.push(p, bytes, 100);
    }

    // 1. v2 计划：覆盖落盘前(done=false)与落盘后(done=true)的干净、重建、修改、删除全部 7 个分支
    const modPre = utf8("authorized-modified-M");
    const modPreSha = await sha256(modPre);
    localFiles.delete("before-clean.md"); // 仍为原前像 null -> 允许恢复
    localFiles.set("before-recreated.md", {
      data: utf8("user-recreated-C"),
      mtimeMs: 200,
    }); // 重启间隙用户新建 C -> 绝不覆盖
    localFiles.set("before-modified.md", {
      data: utf8("user-edited-C2"),
      mtimeMs: 200,
    }); // 原前像 M 被用户再改为 C2 -> 绝不覆盖
    localFiles.delete("before-deleted.md"); // 原前像 M 被用户删除 -> 绝不复活 A
    // after-clean.md 磁盘保持 baseline-after-clean.md (target) -> 直接确认完成
    localFiles.set("after-edited.md", {
      data: utf8("user-after-write-edit-C3"),
      mtimeMs: 210,
    }); // 写盘后用户再改 C3 -> 绝不覆盖
    localFiles.delete("after-deleted.md"); // 写盘后用户再删 -> 绝不复活 A

    const entryOf = (
      path: string,
      beforeSha256: string | null,
      done: boolean
    ) => {
      const row = must(st.files.get(path));
      return {
        path,
        beforeSha256,
        targetBlob: row.blob,
        targetMtimeMs: row.mtimeMs,
        done,
      };
    };
    await st.commit({
      bulkRestore: {
        version: 2,
        txId: "tx-v2-matrix",
        entries: [
          entryOf("before-clean.md", null, false),
          entryOf("before-recreated.md", null, false),
          entryOf("before-modified.md", modPreSha, false),
          entryOf("before-deleted.md", modPreSha, false),
          entryOf("after-clean.md", null, true),
          entryOf("after-edited.md", null, true),
          entryOf("after-deleted.md", null, true),
        ],
      },
    });
    // v2 bulkRestore 存在时 assertResettable 必须阻断重置/解绑
    await expect(st.assertResettable()).rejects.toThrow("未完成的批量恢复");

    await recoverPendingBulkRestore(engine);
    expect(await st.getBulkRestore()).toBeUndefined();
    // 已证明原前像的恢复成功，其余新编辑/删除全部原地保全
    expect(localFiles.get("before-clean.md")?.data).toEqual(
      utf8("baseline-before-clean.md")
    );
    expect(localFiles.get("after-clean.md")?.data).toEqual(
      utf8("baseline-after-clean.md")
    );
    expect(localFiles.get("before-recreated.md")?.data).toEqual(
      utf8("user-recreated-C")
    );
    expect(localFiles.get("before-modified.md")?.data).toEqual(
      utf8("user-edited-C2")
    );
    expect(localFiles.has("before-deleted.md")).toBe(false);
    expect(localFiles.get("after-edited.md")?.data).toEqual(
      utf8("user-after-write-edit-C3")
    );
    expect(localFiles.has("after-deleted.md")).toBe(false);

    const diverged = st
      .getRetainedUnrecovered()
      .filter((r) => r.sourceKind === "bulk-restore-diverged");
    expect(diverged.map((r) => r.path).sort()).toEqual([
      "after-deleted.md",
      "after-edited.md",
      "before-deleted.md",
      "before-modified.md",
      "before-recreated.md",
    ]);
    expect(
      await st.readRetainedBytes(
        must(diverged.find((r) => r.path === "before-recreated.md")),
        "inline"
      )
    ).toEqual(utf8("user-recreated-C"));
    expect(
      await st.readRetainedBytes(
        must(diverged.find((r) => r.path === "after-edited.md")),
        "inline"
      )
    ).toEqual(utf8("user-after-write-edit-C3"));
    expect(
      must(diverged.find((r) => r.path === "before-deleted.md")).deleted
    ).toBe(true);
    expect(
      must(diverged.find((r) => r.path === "after-deleted.md")).deleted
    ).toBe(true);

    // 2. 旧版 string[]：仅已完成项(legacy-done.md)自动核销，缺盘与已改项绝不写入且转入 held
    localFiles.delete("legacy-absent.md");
    localFiles.set("legacy-edited.md", {
      data: utf8("legacy-user-C"),
      mtimeMs: 220,
    });
    await st.commit({
      bulkRestore: ["legacy-done.md", "legacy-absent.md", "legacy-edited.md"],
    });
    await recoverPendingBulkRestore(engine);
    expect(await st.getBulkRestore()).toBeUndefined();
    expect(localFiles.get("legacy-done.md")?.data).toEqual(
      utf8("baseline-legacy-done.md")
    );
    expect(localFiles.has("legacy-absent.md")).toBe(false);
    expect(localFiles.get("legacy-edited.md")?.data).toEqual(
      utf8("legacy-user-C")
    );
    const legacyHeld = st
      .getRetainedUnrecovered()
      .filter((r) => r.sourceKind === "legacy-bulk-restore-unproven");
    expect(legacyHeld.map((r) => r.path).sort()).toEqual([
      "legacy-absent.md",
      "legacy-edited.md",
    ]);
    expect(
      await st.readRetainedBytes(
        must(legacyHeld.find((r) => r.path === "legacy-edited.md")),
        "inline"
      )
    ).toEqual(utf8("legacy-user-C"));
    expect(
      must(legacyHeld.find((r) => r.path === "legacy-absent.md")).deleted
    ).toBe(true);

    // 3. 真实 reviewBatch 落盘中途断电：持久化 v2 计划精准记录 done=true/false，重启间隙新建 C 不被覆盖
    const crashBatch = [
      "before-clean.md",
      "after-clean.md",
      "legacy-done.md",
      "before-recreated.md",
      "before-modified.md",
    ];
    for (const p of crashBatch) localFiles.delete(p);
    engine.bulkGuard = async () => "restore";
    failOnPath = "after-clean.md";
    await expect(
      reviewBatch(
        engine,
        crashBatch.map((path) => ({ kind: "delete" as const, path })),
        false
      )
    ).rejects.toThrow("power-cut-mid-restore");
    failOnPath = null;
    const savedPlan = await st.getBulkRestore();
    expect(savedPlan && !Array.isArray(savedPlan) && savedPlan.version).toBe(2);
    if (savedPlan && !Array.isArray(savedPlan)) {
      expect(
        savedPlan.entries.find((e) => e.path === "before-clean.md")?.done
      ).toBe(true);
      expect(
        savedPlan.entries.find((e) => e.path === "after-clean.md")?.done
      ).toBe(false);
    }
    // 重启间隙用户在未写盘的 after-clean.md 上新建独有内容 C4
    localFiles.set("after-clean.md", {
      data: utf8("mid-crash-new-C4"),
      mtimeMs: 300,
    });
    await recoverPendingBulkRestore(engine);
    expect(await st.getBulkRestore()).toBeUndefined();
    expect(localFiles.get("after-clean.md")?.data).toEqual(
      utf8("mid-crash-new-C4")
    );
    expect(localFiles.get("legacy-done.md")?.data).toEqual(
      utf8("baseline-legacy-done.md")
    );

    // 4. 远端基线已被删除（state.files 缺行）时，即使磁盘仍等于原前像也绝不允许恢复写入，必须转入 held
    const deletedRow = must(st.files.get("before-clean.md"));
    localFiles.delete("before-clean.md");
    await st.commit({
      removeFiles: ["before-clean.md"],
      bulkRestore: {
        version: 2,
        txId: "tx-deleted-baseline",
        entries: [
          {
            path: "before-clean.md",
            beforeSha256: null,
            targetBlob: deletedRow.blob,
            targetMtimeMs: deletedRow.mtimeMs,
            done: false,
          },
        ],
      },
    });
    await recoverPendingBulkRestore(engine);
    expect(await st.getBulkRestore()).toBeUndefined();
    expect(localFiles.has("before-clean.md")).toBe(false);
    expect(
      st
        .getRetainedUnrecovered()
        .some(
          (r) =>
            r.path === "before-clean.md" &&
            r.txId === "bulk-restore:tx-deleted-baseline" &&
            r.sourceKind === "bulk-restore-diverged" &&
            r.deleted === true
        )
    ).toBe(true);

    st.close();
  }, 30_000);
});
