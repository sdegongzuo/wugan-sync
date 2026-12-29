import { Notice, Platform, type Plugin, requestUrl } from "obsidian";
import { parse } from "valibot";
import { normalizeSyncPath } from "../core/path";
import { VaultMeta } from "../core/schema";
import { decode, utf8 } from "../crypto/bytes";
import { rekeyMasterKey, verifyKeys } from "../crypto/keys";
import type { StateStore } from "../local/state-store";
import { VaultAdapter } from "../local/vault-adapter";
import { S3Store } from "../remote/s3-store";
import { RemoteError, type RemoteStore } from "../remote/store";
import { WebDavStore } from "../remote/webdav-store";
import { Cycle } from "../sync/cycle";
import { SyncEngine } from "../sync/engine";
import { backgroundGC, manualGC } from "../sync/gc-manager";
import {
  type HistoryVersion,
  pathHistory,
  readVersion,
  restoreVersion,
} from "../sync/history";
import { required } from "../sync/protocol";
import { Scheduler, withLock } from "../sync/scheduler";
import {
  createSnapshot,
  loadSnapshot,
  snapshots,
} from "../sync/snapshot-manager";
import { connect, type VaultSession } from "../sync/vault";
import { HistoryModal } from "./history-modal";
import {
  type Actions,
  type Credentials,
  message,
  Prompt,
  publicSettings,
  type Settings,
} from "./settings";

const path = "wugan/vault.json";
declare const __WUGAN_V2__: boolean;
async function metadata(remote: RemoteStore, signal?: AbortSignal) {
  return parse(
    VaultMeta,
    JSON.parse(decode(await required(remote, path, signal)))
  );
}
export class Controller implements Actions {
  desktop = Platform.isDesktop;
  autoGCEnabled = false;
  setAutoGC =
    __WUGAN_V2__ && this.desktop
      ? async (enabled: boolean) => {
          const engine = this.engine;
          if (!engine) throw new Error("请先解锁");
          await this.exclusive(async () => {
            await this.state.setAutoGC(
              enabled
                ? { vaultId: engine.session.vaultId, checkedAt: 0 }
                : undefined
            );
            this.autoGCEnabled = enabled;
          });
        }
      : undefined;
  settings: Settings = publicSettings({});
  credentials: Credentials = { accessKeyId: "", secretAccessKey: "" };
  private scheduler?: Scheduler;
  private engine?: SyncEngine;
  private cycle?: Cycle;
  private status: HTMLElement;
  private disk: VaultAdapter;
  private manual?: AbortController;
  private disposed = false;
  private ready = false;
  private locked = true;
  constructor(
    private plugin: Plugin,
    private appId: string,
    private state: StateStore
  ) {
    this.status = plugin.addStatusBarItem();
    this.disk = new VaultAdapter(plugin.app);
  }
  async init() {
    if (this.setAutoGC) this.autoGCEnabled = !!(await this.state.autoGC());
    this.settings = publicSettings((await this.plugin.loadData()) ?? {});
    this.credentials = (await this.state.getCredentials()) ?? this.credentials;
    this.status.setText("同步已锁定");
    this.disk.watch(this.plugin, (p, structural, old) => {
      if (!this.cycle || !this.scheduler) return;
      this.status.setText(`☁ 待同步 ${this.cycle.notify(p, old)}`);
      this.scheduler.edit(structural);
    });
    this.plugin.app.workspace.onLayoutReady(() => {
      this.ready = true;
      if (this.disposed) return;
      if (this.scheduler) this.scheduler.start();
      else void this.restore().catch((e) => this.failed(e));
    });
  }
  private store(settings = this.settings, credentials = this.credentials) {
    if (settings.provider === "webdav")
      return new WebDavStore({ ...settings, ...credentials }, (req) =>
        requestUrl(req)
      );
    return new S3Store(
      {
        ...settings,
        provider: settings.provider,
        ...credentials,
        mobile: Platform.isMobile,
      },
      (req) => requestUrl(req)
    );
  }
  private async restore() {
    const keys = await this.state.getKeys();
    const vaultId = await this.state.getVaultId();
    if (!keys || !vaultId || !this.settings.endpoint || this.disposed) return;
    const remote = this.store();
    await this.start(remote, { keys, vaultId });
  }
  private async start(remote: RemoteStore, session: VaultSession) {
    const engine = await SyncEngine.open(
      remote,
      this.state,
      session,
      this.disk
    );
    if (this.disposed) return;
    this.engine = engine;
    this.locked = false;
    const cycle = new Cycle(engine, this.disk);
    this.cycle = cycle;
    let verified = false;
    this.scheduler = new Scheduler(
      this.appId,
      this.state,
      async (signal) => {
        this.status.setText("⟳ 同步中");
        if (!verified) {
          const meta = await metadata(remote, signal);
          if (meta.vaultId !== session.vaultId)
            throw new Error("仓库标识不一致");
          await verifyKeys(meta, session.keys);
          verified = true;
        }
        await cycle.run(signal);
        if (
          __WUGAN_V2__ &&
          this.desktop &&
          this.settings.background &&
          this.autoGCEnabled &&
          !cycle.pending
        ) {
          try {
            const cleaned = await backgroundGC(engine, this.desktop, signal);
            if (cleaned)
              new Notice(
                `后台清理完成，已删除 ${cleaned.blobs.length} 个孤立对象`
              );
          } catch (err) {
            if (signal.aborted) throw err;
            new Notice(`后台清理中止：${message(err)}`);
          }
        }
        this.status.title = "";
        if (cycle.pending) {
          this.status.setText(`☁ 待同步 ${cycle.pending}`);
          this.scheduler?.edit(false);
        } else this.status.setText("✓ 已同步");
      },
      (e) => this.failed(e),
      this.settings.background
    );
    if (this.ready) this.scheduler.start();
  }
  private failed(e: unknown) {
    this.status.setText("⚠ 需处理");
    this.status.title = message(e);
    if (
      (e instanceof RemoteError && [401, 403].includes(e.status)) ||
      /快照|口令|仓库标识|密钥/.test(message(e))
    )
      new Notice(message(e));
    if (message(e) === "Editor busy" || message(e) === "Local file changed")
      this.scheduler?.edit(false);
  }
  private async pause() {
    const scheduler = this.scheduler;
    this.scheduler = undefined;
    this.engine = undefined;
    this.cycle = undefined;
    await scheduler?.stop();
  }
  private async exclusive(fn: (signal: AbortSignal) => Promise<void>) {
    if (this.manual || this.disposed) throw new Error("操作进行中");
    const controller = new AbortController();
    this.manual = controller;
    try {
      await withLock(this.appId, this.state, controller, fn);
    } finally {
      this.manual = undefined;
    }
  }
  async enable(settings: Settings, credentials: Credentials, password: string) {
    if (this.manual) throw new Error("操作进行中");
    await this.pause();
    this.status.setText("同步已锁定");
    const remote = this.store(settings, credentials);
    let unlocked: VaultSession | undefined;
    await this.exclusive(async (signal) => {
      const existing = await this.state.getVaultId();
      if (existing && (await metadata(remote, signal)).vaultId !== existing)
        throw new Error("仓库标识不一致");
      const session = await connect(remote, password, signal);
      if (existing && session.vaultId !== existing)
        throw new Error("仓库标识不一致");
      this.settings = publicSettings(settings);
      this.credentials = { ...credentials };
      await this.plugin.saveData(this.settings);
      await this.state.setCredentials(credentials);
      await this.state.commit({ vaultId: session.vaultId });
      const mode = await this.state.setKeys(session.keys);
      if (mode === "memory") new Notice("当前设备需在重启后重新解锁");
      unlocked = session;
    });
    if (unlocked) await this.start(remote, unlocked);
  }
  async lock() {
    this.locked = true;
    this.manual?.abort();
    await this.pause();
    await this.state.lock();
    this.status.setText("同步已锁定");
  }
  async dispose() {
    this.disposed = true;
    this.manual?.abort();
    await this.pause();
    this.state.close();
  }
  private async restart(engine: SyncEngine) {
    if (this.disposed || this.locked || this.engine) return;
    await this.start(engine.remote, engine.session);
  }
  sync() {
    if (!this.scheduler) {
      new Notice("请先在无感同步设置中解锁");
      return;
    }
    void this.scheduler.now();
  }
  changePassword = () => {
    const engine = this.engine;
    if (!engine) {
      new Notice("请先解锁");
      return;
    }
    new Prompt(
      this.plugin.app,
      "修改同步口令",
      ["旧口令", "新口令", "确认新口令"],
      async ([old, next, again]) => {
        if (next !== again) throw new Error("两次口令不一致");
        if (engine !== this.engine) throw new Error("请重新解锁");
        await this.pause();
        try {
          await this.exclusive(async (signal) => {
            const previous = await metadata(engine.remote, signal);
            if (previous.vaultId !== engine.session.vaultId)
              throw new Error("仓库标识不一致");
            const updated = await rekeyMasterKey(previous, old, next);
            await engine.remote.put(
              path,
              utf8(JSON.stringify(updated)).buffer,
              "application/json",
              { signal }
            );
            const saved = await metadata(engine.remote, signal);
            if (
              saved.crypto?.wrappedMasterKey !==
              updated.crypto?.wrappedMasterKey
            )
              throw new Error("改密未确认");
            new Notice("同步口令已修改");
          });
        } finally {
          await this.restart(engine);
        }
      }
    ).open();
  };
  verify = () =>
    this.action(async (e, signal) => {
      const name = await createSnapshot(e, signal);
      const list = await e.remote.list(snapshots, { signal });
      if (!list.some((o) => o.key === name)) throw new Error("快照未写入");
      for (const obj of list) await loadSnapshot(e, obj, signal);
      new Notice(`已校验 ${list.length} 个快照`);
    });
  clean = () =>
    this.action(async (e, signal) => {
      const plan = await manualGC(e, { desktop: this.desktop, signal });
      const summary = `可清理 ${plan.blobs.length} 个对象（${plan.bytes} 字节）及 ${plan.devices.length} 台过期设备的记录`;
      if (!plan.blobs.length && !plan.devices.length) {
        new Notice(summary);
        return;
      }
      new Prompt(
        this.plugin.app,
        "手动清理",
        ["输入 DELETE 确认删除"],
        async ([confirm]) => {
          const current = this.engine;
          if (
            confirm !== "DELETE" ||
            !current ||
            current.session.vaultId !== e.session.vaultId
          )
            throw new Error("未确认");
          if (this.manual) throw new Error("操作进行中");
          await this.pause();
          try {
            await this.exclusive(async (signal) => {
              await manualGC(current, {
                desktop: this.desktop,
                signal,
                execute: true,
                preview: JSON.stringify(plan),
              });
            });
            new Notice("清理完成");
          } finally {
            await this.restart(current);
          }
        },
        summary
      ).open();
    });
  private async runAction(
    fn: (engine: SyncEngine, signal: AbortSignal) => Promise<void>
  ) {
    const engine = this.engine;
    if (!engine) throw new Error("请先解锁");
    if (this.manual) throw new Error("操作进行中");
    await this.pause();
    try {
      await this.exclusive((signal) => fn(engine, signal));
    } finally {
      await this.restart(engine);
    }
  }
  private action(
    fn: (engine: SyncEngine, signal: AbortSignal) => Promise<void>
  ) {
    const engine = this.engine;
    if (!engine) {
      new Notice("请先解锁");
      return;
    }
    if (this.manual) {
      new Notice("操作进行中");
      return;
    }
    void this.runAction(fn).catch((err) => new Notice(message(err)));
  }
  history = () => {
    const engine = this.engine;
    if (!engine) {
      new Notice("请先解锁");
      return;
    }
    const file = this.plugin.app.workspace.getActiveFile();
    if (!file) {
      new Notice("请先打开一篇笔记");
      return;
    }
    let path: string;
    try {
      path = normalizeSyncPath(file.path).path;
    } catch (err) {
      new Notice(message(err));
      return;
    }
    if (this.disk.ignored(path)) {
      new Notice("当前文件不在同步范围");
      return;
    }
    if (this.manual) {
      new Notice("操作进行中");
      return;
    }
    void (async () => {
      let versions: HistoryVersion[] = [];
      await this.pause();
      try {
        await this.exclusive(async (signal) => {
          versions = await pathHistory(engine, path, signal);
        });
      } catch (err) {
        new Notice(message(err));
        return;
      } finally {
        await this.restart(engine);
      }
      new HistoryModal(this.plugin.app, path, versions, {
        preview: (version) => this.previewHistory(version),
        restore: (version, mode) =>
          this.runAction(async (current, signal) => {
            const target = await restoreVersion(
              current,
              path,
              version,
              mode,
              signal
            );
            this.status.setText("✓ 已同步");
            new Notice(
              mode === "copy" ? `已恢复为副本：${target}` : `已恢复：${target}`
            );
          }),
      }).open();
    })();
  };
  private async previewHistory(version: HistoryVersion) {
    const engine = this.engine;
    if (!engine) throw new Error("请先解锁");
    if (!version.blob) throw new Error("该记录没有可恢复的正文");
    return readVersion(engine, version.blob);
  }
}
