import "fake-indexeddb/auto";
import type { Plugin } from "obsidian";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";
import type { StateStore } from "../src/local/state-store";
import type { RemoteStore } from "../src/remote/store";
import type { SyncEngine } from "../src/sync/engine";
import { EPOCH_READY_FOR_SYNC_META_KEY } from "../src/sync/epoch-join-guard";
import type { VaultSession } from "../src/sync/vault";
import { publicSettings, type Settings } from "../src/ui/settings";
import { createE2PairSnapshot } from "./helpers/epoch-harness";
import { FakeEl } from "./helpers/obsidian-dom";

const kdfMock = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../src/crypto/pbkdf2", async () => {
  const { createFastPbkdf2Mock } = await import("./helpers/fast-kdf");
  return createFastPbkdf2Mock(kdfMock);
});
afterAll(() => {
  expect(kdfMock.calls).toBeGreaterThan(0);
});

const h = vi.hoisted(() => ({
  ui: null as unknown as Awaited<
    typeof import("./helpers/obsidian-dom")
  >["createObsidianUiHarness"] extends () => infer R
    ? R
    : never,
  notices: [] as string[],
}));
vi.mock("obsidian", async () => {
  const { createObsidianUiHarness } = await import("./helpers/obsidian-dom");
  h.ui = createObsidianUiHarness();
  h.notices = h.ui.notices;
  return {
    ...h.ui.module,
    PluginSettingTab: class {},
    ItemView: class {},
    WorkspaceLeaf: class {},
    Platform: {
      isMobile: false,
      isDesktop: true,
      isIosApp: false,
      isAndroidApp: false,
    },
    normalizePath: (p: string) => p.replace(/\\/g, "/").replace(/\/+/g, "/"),
    requestUrl: async () => {
      throw new Error("network disabled in test");
    },
  };
});

import { Controller } from "../src/ui/controller";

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
      adapter: {
        list: async () => ({ files: [], folders: [] }),
        exists: async () => false,
        readBinary: async () => new ArrayBuffer(0),
        stat: async () => null,
      },
      getFiles: () => [],
      getAbstractFileByPath: () => null,
      on: () => ({}),
    },
    workspace: {
      on: () => ({}),
      getActiveFile: () => null,
      activeEditor: null,
    },
  };
  const plugin = {
    app,
    loadData: vi.fn(async () => settings),
    saveData: vi.fn(async () => {}),
    registerEvent: () => {},
    registerDomEvent: () => {},
    addStatusBarItem: () => new FakeEl("div"),
  } as unknown as Plugin;
  const controller = new Controller(plugin, appId, state);
  const internal = controller as unknown as {
    settings: Settings;
    credentials: { accessKeyId: string; secretAccessKey: string };
    store: (...args: unknown[]) => RemoteStore;
    engine?: SyncEngine;
    locked: boolean;
    unreadyEpochSession?: VaultSession;
    sessionIntegrityError?: string;
    restore: () => Promise<void>;
    start: (remote: RemoteStore, session: VaultSession) => Promise<void>;
  };
  internal.settings = settings;
  internal.credentials = { accessKeyId: "AK", secretAccessKey: "SK" };
  internal.store = () => remote;
  return { controller, internal };
}

beforeEach(() => {
  h.ui?.reset();
});

describe("E2+ P0-A/P0-B 会话写策略与重置索引恢复回归", () => {
  let snap: Awaited<ReturnType<typeof createE2PairSnapshot>>;
  beforeAll(async () => {
    snap = await createE2PairSnapshot("pw-e2");
  }, 30_000);

  test("restore(unready) -> start() 不继承 unready 写阻断；sessionIntegrityError 在 lock 前保持 sticky", async () => {
    const pair = await snap.clone(`e2-restore-y-${crypto.randomUUID()}`);
    const appId = `e2-restore-${crypto.randomUUID()}`;
    const st = pair.x.st;
    const remote = pair.v.remote;
    const e2Session = pair.x.session;
    const settings = publicSettings({
      provider: "oss",
      endpoint: "https://oss-cn-hangzhou.aliyuncs.com",
      region: "cn-hangzhou",
      bucket: "bucket",
      root: "",
    });
    await st.commit({ vaultId: e2Session.vaultId });
    await st.setKeys(e2Session.keys);
    await st.setProtocolVersion(2);
    if (e2Session.authKey) {
      await st.setV2AuthKey(e2Session.authKey);
    }
    await st.commit({ metaDelete: [EPOCH_READY_FOR_SYNC_META_KEY] });

    const { controller, internal } = makeController(
      st,
      appId,
      remote,
      settings
    );
    await internal.restore();

    // Confirmed we hit the unready E2+ branch
    expect(internal.locked).toBe(true);
    expect(internal.unreadyEpochSession?.epochId).toBe(e2Session.epochId);

    // After ready, start() must recompute writeBlockedReason cleanly as undefined
    await st.commit({
      metaPut: {
        [EPOCH_READY_FOR_SYNC_META_KEY]: {
          vaultId: e2Session.vaultId,
          epoch: e2Session.epoch,
          epochId: e2Session.epochId,
          rootRecordSha256: e2Session.rootRecordSha256,
        },
      },
    });
    await internal.start(remote, e2Session);
    expect(internal.engine?.writeBlockedReason).toBeUndefined();

    // Sticky sessionIntegrityError must survive start() until explicit lock()
    internal.sessionIntegrityError = "tampered-pin";
    await internal.start(remote, e2Session);
    expect(internal.engine?.writeBlockedReason).toBe("tampered-pin");

    await controller.lock();
    expect(internal.sessionIntegrityError).toBeUndefined();
    await internal.start(remote, e2Session);
    expect(internal.engine?.writeBlockedReason).toBeUndefined();

    await controller.lock();
    st.close();
    pair.ySt.close();
  }, 30_000);

  test("resetLocalIndex 在 E2+ 仓库保留完整会话字段、deviceId 与 epochReadyForSync", async () => {
    const pair = await snap.clone(`e2-reset-y-${crypto.randomUUID()}`);
    const appId = `e2-reset-${crypto.randomUUID()}`;
    const st = pair.x.st;
    const remote = pair.v.remote;
    const e2Session = pair.x.session;
    const settings = publicSettings({
      provider: "oss",
      endpoint: "https://oss-cn-hangzhou.aliyuncs.com",
      region: "cn-hangzhou",
      bucket: "bucket",
      root: "",
    });
    const deviceIdBefore = await st.deviceId();
    const readyBefore = {
      vaultId: e2Session.vaultId,
      epoch: e2Session.epoch,
      epochId: e2Session.epochId,
      rootRecordSha256: e2Session.rootRecordSha256,
    };
    await st.commit({ vaultId: e2Session.vaultId });
    await st.setKeys(e2Session.keys);
    await st.setProtocolVersion(2);
    if (e2Session.authKey) {
      await st.setV2AuthKey(e2Session.authKey);
    }
    await st.commit({
      metaPut: {
        [EPOCH_READY_FOR_SYNC_META_KEY]: readyBefore,
      },
    });

    const { controller, internal } = makeController(
      st,
      appId,
      remote,
      settings
    );
    await internal.start(remote, e2Session);
    await controller.resetLocalIndex();

    expect(await st.deviceId()).toBe(deviceIdBefore);
    expect(await st.getMeta(EPOCH_READY_FOR_SYNC_META_KEY)).toEqual(
      readyBefore
    );
    expect(internal.engine?.session.epoch).toBe(e2Session.epoch);
    expect(internal.engine?.session.epochId).toBe(e2Session.epochId);
    expect(internal.engine?.session.rootRecordKey).toBe(
      e2Session.rootRecordKey
    );
    expect(internal.engine?.session.rootRecordSha256).toBe(
      e2Session.rootRecordSha256
    );
    expect(internal.engine?.session.authKey).toBeDefined();
    expect(internal.engine?.writeBlockedReason).toBeUndefined();
    expect(h.notices.join(" ")).toContain("本机同步索引已重置");

    await controller.lock();
    st.close();
    pair.ySt.close();
  }, 30_000);

  test("resetLocalIndex 保留 caseAliases/scopeSkipped，途中 lock() 不得把 locked 重置为 false", async () => {
    const pair = await snap.clone(`e2-reset-lock-${crypto.randomUUID()}`);
    const appId = `e2-reset-lock-${crypto.randomUUID()}`;
    const st = pair.x.st;
    const remote = pair.v.remote;
    const e2Session = pair.x.session;
    const settings = publicSettings({
      provider: "oss",
      endpoint: "https://oss-cn-hangzhou.aliyuncs.com",
      region: "cn-hangzhou",
      bucket: "bucket",
      root: "",
    });
    await st.commit({
      vaultId: e2Session.vaultId,
      caseAliases: {
        "a (alias).md": {
          localPath: "a (alias).md",
          materializedSha256: null,
        },
      },
      scopeSkipped: { "skip.md": { materializedSha256: null } },
      metaPut: {
        [EPOCH_READY_FOR_SYNC_META_KEY]: {
          vaultId: e2Session.vaultId,
          epoch: e2Session.epoch,
          epochId: e2Session.epochId,
          rootRecordSha256: e2Session.rootRecordSha256,
        },
      },
    });
    await st.setKeys(e2Session.keys);
    await st.setProtocolVersion(2);
    if (e2Session.authKey) await st.setV2AuthKey(e2Session.authKey);

    const { controller, internal } = makeController(
      st,
      appId,
      remote,
      settings
    );
    await internal.start(remote, e2Session);

    const rawCtrl = controller as unknown as {
      disk: { load: () => Promise<void> };
    };
    const origLoad = rawCtrl.disk.load.bind(rawCtrl.disk);
    let lockedMidReset = false;
    rawCtrl.disk.load = async () => {
      await origLoad();
      if (!lockedMidReset) {
        lockedMidReset = true;
        await controller.lock();
      }
    };

    await controller.resetLocalIndex();
    expect(lockedMidReset).toBe(true);
    expect(controller.isLocked()).toBe(true);
    expect(await st.getCaseAliases()).toEqual({
      "a (alias).md": {
        localPath: "a (alias).md",
        materializedSha256: null,
      },
    });
    expect(await st.getScopeSkipped()).toEqual({
      "skip.md": { materializedSha256: null },
    });

    st.close();
    pair.ySt.close();
  }, 30_000);

  test("P2-2: 定时勿扰到期时若 manual 正在执行，释放后自动恢复", async () => {
    const pair = await snap.clone(`e2-dnd-${crypto.randomUUID()}`);
    const appId = `e2-dnd-${crypto.randomUUID()}`;
    const st = pair.x.st;
    const remote = pair.v.remote;
    const settings = publicSettings({
      provider: "oss",
      endpoint: "https://oss-cn-hangzhou.aliyuncs.com",
      region: "cn-hangzhou",
      bucket: "bucket",
      root: "",
    });
    const { controller } = makeController(st, appId, remote, settings);
    const rawCtrl = controller as unknown as {
      scheduler: {
        pauseByUser: () => void;
        resumeByUser: () => void;
        stop: () => Promise<void>;
      };
      sync: () => void;
      locked: boolean;
      manual?: AbortController;
      pausedByUser: boolean;
      pendingTimedResume: boolean;
      releaseManual: (owner: AbortController) => void;
    };
    const fakeScheduler = {
      pauseByUser: vi.fn(),
      resumeByUser: vi.fn(),
      stop: vi.fn(async () => undefined),
    };
    rawCtrl.locked = false;
    rawCtrl.scheduler = fakeScheduler;
    rawCtrl.sync = vi.fn();

    vi.useFakeTimers();
    try {
      const owner = new AbortController();
      rawCtrl.manual = owner;
      controller.pauseSync(1_000);
      vi.advanceTimersByTime(1_000);
      // Still paused while manual holds ownership
      expect(rawCtrl.pausedByUser).toBe(true);
      expect(rawCtrl.pendingTimedResume).toBe(true);

      // Releasing manual triggers automatic resume
      rawCtrl.releaseManual(owner);
      expect(rawCtrl.pausedByUser).toBe(false);
      expect(rawCtrl.pendingTimedResume).toBe(false);
      expect(rawCtrl.sync).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
    await controller.lock();
    st.close();
    pair.ySt.close();
  }, 30_000);
});
