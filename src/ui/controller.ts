import { Notice, Platform, type Plugin, requestUrl } from "obsidian";
import { parse } from "valibot";
import { normalizeSyncPath } from "../core/path";
import { type ConflictEntry, VaultMeta } from "../core/schema";
import { createScopePolicy } from "../core/scope";
import { decode, sha256 } from "../crypto/bytes";
import { verifyKeys } from "../crypto/keys";
import type { StateStore } from "../local/state-store";
import { VaultAdapter } from "../local/vault-adapter";
import { S3Store } from "../remote/s3-store";
import {
  type BucketVersioning,
  checkAbort,
  type RemoteStore,
} from "../remote/store";
import { WebDavStore } from "../remote/webdav-store";
import {
  loadConflict,
  overwriteFileFromRemote,
  type ResolveAction,
  remoteOverwritePlan,
  resolveAllConflictsWithRemote,
  resolveConflict,
  resolveConflictWithRemote,
} from "../sync/conflicts";
import { inspectTarget } from "../sync/connectivity";
import { Cycle, type CycleSummary, type SyncProgress } from "../sync/cycle";
import {
  type DeviceInfo,
  ensureOwnProfile,
  formatDeviceLabel,
  listDevices,
  loadDeviceLabeler,
  retireDevice,
  updateOwnName,
} from "../sync/devices";
import { SyncEngine } from "../sync/engine";
import { manualGC } from "../sync/gc-manager";
import {
  deletedHistory,
  type HistoryVersion,
  pathHistory,
  readVersion,
  restoreVersion,
} from "../sync/history";
import type { Change } from "../sync/outbox";
import { paths, required } from "../sync/protocol";
import { type RunHooks, Scheduler, withLock } from "../sync/scheduler";
import {
  createSnapshot,
  loadSnapshot,
  snapshotBlockReason,
  snapshots,
} from "../sync/snapshot-manager";
import {
  changeVaultPassword,
  connect,
  type VaultSession,
  verifyRunningPassword,
} from "../sync/vault";
import { confirmBulk } from "./bulk-modal";
import { ConflictModal } from "./conflict-modal";
import { DeviceModal } from "./device-modal";
import { composeDiagnostics } from "./diagnostics";
import { HistoryModal } from "./history-modal";
import {
  type ActivityEntry,
  ActivityLog,
  type ClassifiedError,
  classifyError,
  connectionError,
  formatClock,
  message,
  NoticeDeduper,
  ProgressNotice,
} from "./messages";
import {
  OSS_RISK_DESCRIPTION,
  OSS_RISK_TITLE,
  OSS_UNKNOWN_VERSIONING_DESCRIPTION,
  OSS_UNKNOWN_VERSIONING_TITLE,
  ossReadOnlyReason,
  ossTargetKey,
} from "./oss-gate";
import { RecycleModal } from "./recycle-modal";
import { sameTarget } from "./same-target";
import {
  type Actions,
  type Credentials,
  Prompt,
  publicSettings,
  type Settings,
  scopeSettings,
} from "./settings";
import {
  ConfirmOverwriteModal,
  type StatusActions,
  StatusModal,
  type StatusSnapshot,
  type StatusTone,
} from "./status-modal";
import { type StatusViewHost, VIEW_TYPE_STATUS } from "./status-view";
import { showStorage } from "./storage-modal";

const path = "wugan/vault.json";

const providerNames: Record<Settings["provider"], string> = {
  s3: "S3 / MinIO",
  oss: "阿里云 OSS（实验性）",
  r2: "Cloudflare R2",
  webdav: "WebDAV",
};

function remoteLabel(settings: Settings) {
  if (settings.provider === "webdav") return settings.endpoint || "未配置";
  const root = (settings.root ?? "").replace(/^\/+|\/+$/g, "");
  return [settings.bucket || "未设置存储桶", root].filter(Boolean).join(" / ");
}

function actionError(err: unknown) {
  const classified = classifyError(err);
  return classified.kind === "unknown" ? message(err) : classified.userMessage;
}

function syncingLabel(progress: SyncProgress) {
  if (progress.phase === "pull") return "⟳ 拉取中";
  if (progress.phase === "push" && progress.total)
    return `⟳ 上传 ${progress.done ?? 0}/${progress.total}`;
  return "⟳ 同步中";
}

function progressLabel(progress: SyncProgress) {
  switch (progress.phase) {
    case "pull":
      return "正在拉取远端变更…";
    case "push":
      return progress.total
        ? `正在上传 ${progress.done ?? 0}/${progress.total}…`
        : "正在同步…";
    case "snapshot":
      return "正在生成快照…";
    default:
      return "正在检查远端…";
  }
}

function summaryText(summary?: CycleSummary) {
  if (!summary || (summary.pushed === 0 && summary.pulled === 0))
    return "已是最新，无待同步变更";
  let text = `已同步：推送 ${summary.pushed} 篇，拉取 ${summary.pulled} 篇`;
  if (summary.merged.length) text += `，自动合并 ${summary.merged.length} 篇`;
  return text;
}

async function metadata(remote: RemoteStore, signal?: AbortSignal) {
  return parse(
    VaultMeta,
    JSON.parse(decode(await required(remote, path, signal)))
  );
}

export class Controller implements Actions {
  desktop = Platform.isDesktop;
  settings: Settings = publicSettings({});
  credentials: Credentials = { accessKeyId: "", secretAccessKey: "" };
  private scheduler?: Scheduler;
  private engine?: SyncEngine;
  private cycle?: Cycle;
  private status?: HTMLElement;
  private disk: VaultAdapter;
  private manual?: AbortController;
  private manualSync?: ProgressNotice;
  private disposed = false;
  private ready = false;
  private locked = true;
  isLocked = () => this.locked;
  private writeBlockReason?: string;
  private ossPending?: "risk" | "unknown";
  private loggedWriteBlock?: string;
  ossRiskAcknowledged = async () => !!(await this.state.getOssRiskAck());
  acknowledgeOssRisk = async () => {
    await this.state.setOssRiskAck();
    if (this.ossPending === "risk") this.ossPending = undefined;
    this.renderStatus();
  };
  private syncingText?: string;
  private waiting = false;
  private issue?: ClassifiedError;
  private lastSync?: { atMs: number; pushed: number; pulled: number };
  private log = new ActivityLog();
  private logPersist: Promise<void> = Promise.resolve();
  private deduper = new NoticeDeduper(60_000);
  private devices = new Map<string, DeviceInfo>();
  private statusListeners = new Set<() => void>();
  private preparedEngine?: SyncEngine;
  private lastProfileAt = 0;
  private notifyStatus() {
    for (const listener of this.statusListeners) {
      try {
        listener();
      } catch {}
    }
  }
  private persistLastSync(record: {
    atMs: number;
    pushed: number;
    pulled: number;
  }) {
    this.logPersist = this.logPersist
      .then(() => {
        if (this.disposed) return;
        return this.state.setLastSync(record);
      })
      .catch(() => undefined);
  }
  private persistLog() {
    const snapshot = this.log.snapshot();
    this.logPersist = this.logPersist
      .then(() => {
        if (this.disposed) return;
        return this.state.setActivityLog(snapshot);
      })
      .catch(() => undefined);
  }
  private recordLog(entry: Omit<ActivityEntry, "atMs">) {
    this.log.add(entry);
    this.persistLog();
    this.notifyStatus();
  }
  private clearLog() {
    this.log.clear();
    this.persistLog();
    this.notifyStatus();
  }
  subscribeStatus(listener: () => void) {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }
  private platformName() {
    if (Platform.isWin) return "windows";
    if (Platform.isMacOS) return "macos";
    if (Platform.isLinux) return "linux";
    if (Platform.isIosApp) return "ios";
    if (Platform.isAndroidApp) return "android";
    return Platform.isMobile ? "mobile" : "desktop";
  }
  private scopePolicy(settings = this.settings) {
    return createScopePolicy({
      ...scopeSettings(settings),
      mobile: Platform.isMobile,
      configDir: this.plugin.app.vault.configDir,
    });
  }
  private applyDiskScope(settings = this.settings) {
    this.disk.setScope(this.scopePolicy(settings));
  }
  private deviceLabel(deviceId: string) {
    return formatDeviceLabel(
      this.devices.get(deviceId),
      deviceId,
      this.engine?.deviceId
    );
  }
  private deviceRefresh?: { engine: SyncEngine; promise: Promise<boolean> };
  private async refreshDevices() {
    const engine = this.engine;
    if (!engine) return;
    if (this.deviceRefresh?.engine === engine)
      return this.deviceRefresh.promise;
    const request = { engine, promise: Promise.resolve(false) };
    this.deviceRefresh = request;
    request.promise = (async () => {
      try {
        const list = await listDevices(engine);
        if (this.engine === engine && this.deviceRefresh === request) {
          this.devices = new Map(list.map((item) => [item.deviceId, item]));
          this.notifyStatus();
          return true;
        }
      } catch {}
      return false;
    })();
    try {
      return await request.promise;
    } finally {
      if (this.deviceRefresh === request) this.deviceRefresh = undefined;
    }
  }
  constructor(
    private plugin: Plugin,
    private appId: string,
    private state: StateStore
  ) {
    if (this.desktop) {
      this.status = plugin.addStatusBarItem();
      this.status.addClass("mod-clickable");
      this.status.setAttr("role", "button");
      this.status.addEventListener("click", () => this.onStatusClick());
    }
    this.disk = new VaultAdapter(plugin.app, state);
    this.disk.onIsolation = (from, to) => {
      const summary = `本地与远端存在文件/文件夹同名冲突，已隔离「${from}」为「${to}」`;
      this.recordLog({ level: "warn", summary, paths: [from, to] });
      new Notice(summary, 8000);
    };
    this.disk.onIsolationPaths = (pairs) => {
      if (!this.cycle || !this.scheduler) return;
      for (const pair of pairs) this.cycle.notify(pair.to, pair.from);
      this.renderStatus();
      this.scheduler.edit(true);
    };
  }
  async init() {
    await this.disk.load();
    try {
      const savedLog = await this.state.getActivityLog();
      if (savedLog.length) this.log.load(savedLog);
    } catch {}
    try {
      this.lastSync = await this.state.getLastSync();
    } catch {}
    const stored = (await this.plugin.loadData()) as Partial<Settings> | null;
    this.settings = publicSettings(stored ?? {});
    this.applyDiskScope();
    this.credentials = (await this.state.getCredentials()) ?? this.credentials;
    this.renderStatus();
    this.disk.watch(this.plugin, (p, structural, old) => {
      if (!this.cycle || !this.scheduler) return;
      this.cycle.notify(p, old);
      this.renderStatus();
      this.scheduler.edit(structural);
    });
    this.plugin.registerEvent(
      this.plugin.app.workspace.on("file-open", () => {
        this.scheduler?.probe();
      })
    );
    this.plugin.app.workspace.onLayoutReady(() => {
      this.ready = true;
      if (this.disposed) return;
      if (Platform.isMobile) this.ensureMobileStatusTab();
      if (this.scheduler) {
        this.scheduler.start();
        const engine = this.engine;
        if (engine) void this.prepareSession(engine);
      } else void this.restore().catch((e) => this.failed(e));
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
    const remote: RemoteStore = this.store();
    this.writeBlockReason = undefined;
    this.ossPending = undefined;
    if (this.settings.provider === "oss") {
      if (!(await this.state.getOssRiskAck())) {
        this.ossPending = "risk";
        this.renderStatus();
        new Notice(
          "阿里云 OSS（实验性）需确认风险后才能恢复同步，请打开无感同步设置解锁并确认"
        );
        return;
      }
      let versioning: BucketVersioning | undefined;
      try {
        versioning = (await remote.bucketVersioning?.()) ?? "unknown";
      } catch {
        versioning = "unknown";
      }
      if (versioning === "enabled" || versioning === "suspended")
        this.writeBlockReason = ossReadOnlyReason(versioning);
      else if (versioning === "unknown") {
        const ack = await this.state.getOssUnknownVersioningAck();
        if (!ack || ack.target !== ossTargetKey(this.settings)) {
          this.ossPending = "unknown";
          this.renderStatus();
          new Notice(
            "无法核实 OSS 桶版本控制状态，已暂停同步；请在无感同步设置中解锁并确认"
          );
          return;
        }
      }
    }
    await this.start(remote, { keys, vaultId });
  }
  private async start(
    remote: RemoteStore,
    session: VaultSession,
    signal?: AbortSignal,
    writeBlockReason = this.writeBlockReason
  ) {
    const engine = await SyncEngine.open(
      remote,
      this.state,
      session,
      this.disk,
      Platform.isMobile
    );
    engine.writeBlockedReason = writeBlockReason;
    checkAbort(signal);
    if (this.disposed) return;
    this.engine = engine;
    this.applyDiskScope();
    this.locked = false;
    if (writeBlockReason) {
      if (this.loggedWriteBlock !== writeBlockReason) {
        this.loggedWriteBlock = writeBlockReason;
        this.recordLog({ level: "warn", summary: writeBlockReason });
      }
    } else this.loggedWriteBlock = undefined;
    engine.bulkGuard = async (review, signal) => {
      if (this.bulkPaused) return "pause";
      if (review.inbound && this.settings.confirmIncomingDeletes === false) {
        new Notice(`正在接收云端批量删除，共 ${review.deleted.length} 个文件`);
        return "continue";
      }
      const decision = await confirmBulk(this.plugin.app, review, signal);
      if (decision === "pause" && !signal?.aborted) this.bulkPaused = true;
      return decision;
    };
    const cycle = new Cycle(engine, this.disk);
    this.cycle = cycle;
    this.renderStatus();
    let verified = false;
    this.scheduler = new Scheduler(
      this.appId,
      this.state,
      async (signal, progress) => {
        if (this.bulkPaused)
          throw new Error("批量变更已暂停，请点击立即同步重新确认");
        this.syncingText = "⟳ 同步中";
        this.waiting = false;
        this.issue = undefined;
        this.renderStatus();
        if (!verified) {
          const meta = await metadata(remote, signal);
          if (meta.vaultId !== session.vaultId)
            throw new Error("仓库标识不一致");
          await verifyKeys(meta, session.keys);
          verified = true;
        }
        await this.disk.refreshHidden();
        const summary = await cycle.run(signal, (p) => {
          this.syncingText = syncingLabel(p);
          this.renderStatus();
          progress(p);
        });
        this.syncingText = undefined;
        this.waiting = false;
        this.issue = undefined;
        this.deduper.reset();
        this.lastSync = {
          atMs: Date.now(),
          pushed: summary.pushed,
          pulled: summary.pulled,
        };
        if (summary.pushed > 0 || summary.pulled > 0)
          this.persistLastSync(this.lastSync);
        if (summary.merged.length)
          this.recordLog({
            level: "info",
            summary: `自动合并 ${summary.merged.length} 篇`,
            paths: summary.merged,
          });
        if (summary.pushed > 0 || summary.pulled > 0 || summary.changes.length)
          this.recordLog({
            level: "info",
            summary: `同步完成：推送 ${summary.pushed}，拉取 ${summary.pulled}`,
            ...(summary.changes.length ? { changes: summary.changes } : {}),
          });
        if (summary.conflicts.length) this.notifyConflicts(summary.conflicts);
        if (
          !engine.writeBlockedReason &&
          Date.now() - this.lastProfileAt >= 300000
        ) {
          try {
            await ensureOwnProfile(engine, this.platformName(), signal);
            this.lastProfileAt = Date.now();
          } catch {}
        }
        if (cycle.pending) this.scheduler?.edit(false);
        this.renderStatus();
        return summary;
      },
      (e, hooks) => this.failed(e, !!hooks?.manual),
      this.settings.background,
      Platform.isMobile
    );
    if (this.ready) {
      this.scheduler.start();
      void this.prepareSession(engine);
    }
  }
  private async prepareSession(engine: SyncEngine) {
    if (this.preparedEngine === engine || this.engine !== engine) return;
    this.preparedEngine = engine;
    if (!engine.writeBlockedReason) {
      try {
        await ensureOwnProfile(engine, this.platformName());
        this.lastProfileAt = Date.now();
      } catch {}
    }
    const refreshed = await this.refreshDevices();
    if (this.engine !== engine || !this.scheduler) return;
    if (!engine.writeBlockedReason) {
      try {
        const restored = await this.scheduler.task((signal) =>
          engine.reconcileScope(signal)
        );
        if (restored > 0) {
          this.recordLog({
            level: "info",
            summary: `已将 ${restored} 篇重新放行的云端文件恢复到本机`,
          });
          this.renderStatus();
        }
      } catch {}
    }
    if (!refreshed && this.engine === engine) await this.refreshDevices();
  }
  private failed(e: unknown, manual = false) {
    const c = classifyError(e);
    this.syncingText = undefined;
    if (c.code === "editor-busy") {
      this.waiting = true;
      this.renderStatus();
      this.scheduler?.edit(false);
      return;
    }
    if (c.code === "aborted") {
      this.renderStatus();
      return;
    }
    this.waiting = false;
    if (c.kind === "silent-retry") {
      this.renderStatus();
      return;
    }
    this.issue = c;
    this.recordLog({
      level: c.kind === "offline" || c.kind === "busy" ? "warn" : "error",
      summary: c.userMessage,
      detail: message(e),
    });
    this.renderStatus();
    if (c.notifyInBackground && !manual && this.deduper.shouldNotify(c.code))
      this.notifyIssue(c);
    return (
      c.kind === "offline" ||
      c.code === "vault-busy" ||
      c.code === "head-rollback"
    );
  }
  private notifyIssue(c: ClassifiedError) {
    const action = c.action;
    if (!action) {
      new Notice(c.userMessage, 8000);
      return;
    }
    const label =
      action === "open-settings"
        ? "[前往设置]"
        : action === "unlock"
          ? "[重新解锁]"
          : "[重试]";
    let notice: Notice;
    notice = new Notice(
      createFragment((fragment) => {
        fragment.appendText(`${c.userMessage} `);
        const link = fragment.createEl("a", { text: label });
        link.addClass("wugan-clickable");
        link.onclick = () => {
          notice.hide();
          if (action === "open-settings") this.openSettings();
          else if (action === "unlock") this.unlockPrompt();
          else this.sync();
        };
      }),
      8000
    );
  }
  private notifyConflicts(items: ConflictEntry[]) {
    this.recordLog({
      level: "warn",
      summary: `发现 ${items.length} 篇冲突（已收入收件箱）`,
      paths: items.map((c) => c.path),
    });
    if (items.length === 1) {
      const item = items[0];
      let notice: Notice;
      notice = new Notice(
        createFragment((fragment) => {
          fragment.appendText(`「${item.path}」存在冲突，未生成多余副本 `);
          const link = fragment.createEl("a", { text: "[立即对比处理]" });
          link.addClass("wugan-clickable");
          link.onclick = () => {
            notice.hide();
            this.openConflict(item.id);
          };
        }),
        8000
      );
      return;
    }
    let notice: Notice;
    notice = new Notice(
      createFragment((fragment) => {
        fragment.appendText(
          `本次同步发现 ${items.length} 篇冲突，已收入冲突收件箱 `
        );
        const link = fragment.createEl("a", { text: "[查看处理]" });
        link.addClass("wugan-clickable");
        link.onclick = () => {
          notice.hide();
          this.openStatus();
        };
      }),
      8000
    );
  }
  private statusInfo(): { text: string; title: string; tone: StatusTone } {
    if (this.locked) {
      if (this.ossPending === "risk")
        return {
          text: "⚠ 需确认 OSS 风险",
          title: "阿里云 OSS（实验性）需确认风险后才能继续同步",
          tone: "warn",
        };
      if (this.ossPending === "unknown")
        return {
          text: "⚠ 需确认 OSS 版本控制",
          title: "无法核实 OSS 桶版本控制，已暂停同步写入",
          tone: "warn",
        };
      return {
        text: "🔒 同步已锁定",
        title: "点击解锁或打开设置",
        tone: "muted",
      };
    }
    if (this.syncingText)
      return {
        text: this.syncingText,
        title: "正在同步，点击查看详情",
        tone: "syncing",
      };
    if (this.issue) {
      if (this.issue.kind === "offline") {
        const pending = this.cycle?.pending ?? 0;
        return {
          text: pending > 0 ? `⊘ 离线（待同步 ${pending}）` : "⊘ 离线",
          title: this.issue.userMessage,
          tone: "warn",
        };
      }
      if (this.issue.kind === "busy")
        return {
          text: "☁ 稍后重试",
          title: this.issue.userMessage,
          tone: "warn",
        };
      return { text: "⚠ 需处理", title: this.issue.userMessage, tone: "error" };
    }
    if (this.engine?.writeBlockedReason)
      return {
        text: "☁ OSS 只读（暂停写入）",
        title: this.engine.writeBlockedReason,
        tone: "warn",
      };
    if (this.waiting)
      return {
        text: "☁ 等待停笔",
        title: "正在编辑，停笔后自动继续同步",
        tone: "pending",
      };
    const conflicts = this.state.getConflicts();
    if (conflicts.length)
      return {
        text: `⚠ ${conflicts.length} 个冲突`,
        title: "存在待处理冲突，点击打开冲突收件箱",
        tone: "warn",
      };
    const pending = this.cycle?.pending ?? 0;
    if (pending > 0)
      return {
        text: `☁ 待同步 ${pending}`,
        title: "有本地变更等待同步",
        tone: "pending",
      };
    const last = this.lastSync;
    const idleLast = last && last.pushed === 0 && last.pulled === 0;
    return {
      text: "✓ 已同步",
      title: last
        ? idleLast
          ? `上次检查 ${formatClock(last.atMs)} · 已是最新`
          : `上次同步 ${formatClock(last.atMs)} · 推送 ${last.pushed} / 拉取 ${last.pulled}`
        : "点击查看同步状态与日志",
      tone: "ok",
    };
  }
  private renderStatus() {
    if (this.status) {
      const { text, title } = this.statusInfo();
      this.status.setText(text);
      this.status.title = title;
      this.status.setAttr("aria-label", title);
    }
    this.notifyStatus();
  }
  statusSummary = () => {
    const info = this.statusInfo();
    if (this.locked && !this.ossPending) return "状态：🔒 已锁定";
    const time = this.lastSync ? formatClock(this.lastSync.atMs) : "";
    const suffix = this.engine?.writeBlockedReason
      ? "（只读，已暂停云端写入）"
      : "";
    return `状态：${info.text}${suffix}${time ? ` · 上次同步 ${time}` : ""}`;
  };
  private statusSnapshot(): StatusSnapshot {
    const info = this.statusInfo();
    const issue =
      this.issue &&
      ["offline", "auth", "fatal", "unknown"].includes(this.issue.kind)
        ? this.issue
        : undefined;
    return {
      locked: this.locked,
      syncing: !!this.syncingText,
      tone: info.tone,
      stateText: info.text,
      stateTitle: info.title,
      provider: providerNames[this.settings.provider],
      remote: remoteLabel(this.settings),
      lastSync: this.lastSync,
      conflicts: this.state.getConflicts(),
      deviceId: this.engine?.deviceId,
      label: (deviceId: string) => this.deviceLabel(deviceId),
      issue,
      log: this.log.list(),
    };
  }
  private onStatusClick() {
    if (this.locked) {
      if (!this.settings.endpoint || !this.credentials.accessKeyId)
        this.openSettings();
      else this.unlockPrompt();
      return;
    }
    this.openStatus();
  }
  openSettings() {
    const setting = (
      this.plugin.app as unknown as {
        setting?: { open(): void; openTabById(id: string): void };
      }
    ).setting;
    if (!setting) return;
    setting.open();
    setting.openTabById(this.plugin.manifest.id);
  }
  private unlockPrompt() {
    const open = () =>
      new Prompt(
        this.plugin.app,
        "解锁同步",
        ["同步口令"],
        async ([password]) => {
          const progress = new ProgressNotice("正在验证连接与口令…");
          try {
            await this.enable(this.settings, this.credentials, password);
            progress.done("已解锁并开始同步");
          } catch (err) {
            const text = classifyError(err).userMessage;
            progress.fail(text);
            throw new Error(text);
          }
        },
        "使用本设备已保存的云存储凭据解锁同步仓库"
      ).open();
    if (this.settings.provider === "oss")
      void this.ensureOssRiskAck()
        .then(open)
        .catch((err) => new Notice(message(err)));
    else open();
  }
  private async ensureOssRiskAck() {
    if (await this.state.getOssRiskAck()) return;
    await new Promise<void>((resolve, reject) => {
      new ConfirmOverwriteModal(this.plugin.app, {
        title: OSS_RISK_TITLE,
        description: OSS_RISK_DESCRIPTION,
        paths: [],
        confirmText: "我已了解风险并继续",
        onConfirm: () => {
          this.state.setOssRiskAck().then(() => {
            if (this.ossPending === "risk") this.ossPending = undefined;
            this.renderStatus();
            resolve();
          }, reject);
        },
        onCancel: () =>
          reject(new Error("未确认 OSS 实验性风险，已保持同步暂停")),
      }).open();
    });
  }
  private async confirmUnknownVersioning(
    settings: Settings,
    signal?: AbortSignal
  ) {
    const target = ossTargetKey(settings);
    await new Promise<void>((resolve, reject) => {
      const modal = new ConfirmOverwriteModal(this.plugin.app, {
        title: OSS_UNKNOWN_VERSIONING_TITLE,
        description: OSS_UNKNOWN_VERSIONING_DESCRIPTION,
        paths: [],
        confirmText: "了解风险并继续使用",
        onConfirm: () => {
          this.state.setOssUnknownVersioningAck(target).then(() => {
            if (this.ossPending === "unknown") this.ossPending = undefined;
            this.renderStatus();
            resolve();
          }, reject);
        },
        onCancel: () =>
          reject(new Error("未确认 OSS 版本控制状态，已取消解锁且未保存配置")),
      });
      signal?.addEventListener(
        "abort",
        () => {
          modal.close();
          reject(new DOMException("Aborted", "AbortError"));
        },
        { once: true }
      );
      modal.open();
    });
  }
  openConflict(entryId: string) {
    const engine = this.engine;
    if (!engine) {
      new Notice("请先解锁");
      return;
    }
    const entry = this.state.conflicts.get(entryId);
    if (!entry) {
      this.renderStatus();
      new Notice("该冲突已解决");
      return;
    }
    new ConflictModal(this.plugin.app, entry, engine.deviceId, {
      load: (item) => {
        const current = this.engine;
        if (!current) throw new Error("请先解锁");
        return loadConflict(current, item);
      },
      resolve: (item, action: ResolveAction) =>
        this.runAction(async (current, signal) => {
          const done = await resolveConflict(current, item.id, action, signal);
          this.renderStatus();
          const summary = done.copyPath
            ? `已解决「${done.path}」冲突并另存副本：${done.copyPath}`
            : `已解决「${done.path}」冲突并同步`;
          this.recordLog({
            level: "info",
            summary,
            paths: done.copyPath ? [done.path, done.copyPath] : [done.path],
          });
          new Notice(summary);
        }),
      openFile: (target) => {
        void this.plugin.app.workspace.openLinkText(target, "", false);
      },
      label: (deviceId) => this.deviceLabel(deviceId),
    }).open();
  }
  prioritize(path: string) {
    if (!this.cycle || !this.scheduler) {
      new Notice("请先解锁同步");
      return;
    }
    if (this.disk.ignored(path)) {
      new Notice("此文件被忽略，请在同步状态中检查规则");
      return;
    }
    const file = this.plugin.app.vault.getAbstractFileByPath(path);
    if (
      !file ||
      !("stat" in file) ||
      this.disk.exceedsLimit((file as import("obsidian").TFile).stat.size, path)
    ) {
      new Notice("文件不存在或超过同步大小上限");
      return;
    }
    this.cycle.prioritize(normalizeSyncPath(path).path);
    this.sync();
  }
  async changeFileRule(path: string, allow: boolean) {
    try {
      const policy = this.scopePolicy();
      if (
        policy.protectedPath(path) ||
        (!policy.ignored(path) && this.disk.ignored(path))
      )
        throw new Error("受保护的文件不能更改规则");
      const key = normalizeSyncPath(path).foldPath;
      const prefs = scopeSettings(this.settings);
      const ignorePrefixes = prefs.ignorePrefixes.filter((p) => p !== key);
      const allowPaths = prefs.allowPaths.filter((p) => p !== key);
      if (!allow) ignorePrefixes.push(key);
      else if (
        this.scopePolicy({
          ...this.settings,
          ignorePrefixes,
          allowPaths,
        }).ignored(path)
      )
        allowPaths.push(key);
      await this.applyScope({ ...this.settings, ignorePrefixes, allowPaths });
      if (allow) {
        this.cycle?.notify(path);
        this.scheduler?.edit(true);
      }
    } catch (err) {
      new Notice(message(err));
    }
  }
  private async diagnostics() {
    try {
      await this.disk.refreshHidden();
    } catch {}
    const hiddenTrusted = this.disk.hiddenStatus().trusted;
    const [skipped, isolations, pending, outbox] = await Promise.all([
      this.state.getScopeSkipped(),
      this.state.getIsolations(),
      this.state.pending(),
      this.state.outbox(),
    ]);
    const files = new Map<string, number>();
    for (const file of this.plugin.app.vault.getFiles())
      files.set(file.path, file.stat.size);
    for (const file of this.disk.hiddenFiles()) files.set(file.path, file.size);
    return composeDiagnostics({
      files,
      pendingPush: this.cycle?.pendingPaths ?? [],
      waitUpload: outbox.flatMap((row) => row.blobs.map((draft) => draft.path)),
      waitCommit: outbox.flatMap((row) =>
        (row.ops ?? []).flatMap((op) => paths(op))
      ),
      waitLocal: pending.flatMap((row) => paths(row.op)),
      skippedPaths: Object.keys(skipped),
      isolations,
      ignoredByDisk: (path) => this.disk.ignored(path),
      policy: this.scopePolicy(),
      trackedSize: (path) => this.state.files.get(path)?.blob.plainSize,
      hiddenTrusted,
    });
  }
  private statusActions(): StatusActions {
    return {
      diagnostics: () => this.diagnostics(),
      allowFile: (path) => this.changeFileRule(path, true),
      prioritize: (path) => this.prioritize(path),
      overwriteFile: (path) => this.overwriteFromRemote(path),
      sync: () => this.sync(),
      openSettings: () => this.openSettings(),
      lock: () => {
        void this.lock();
      },
      unlock: () => this.unlockPrompt(),
      openFile: (target) => {
        const existing = this.plugin.app.vault.getAbstractFileByPath(target);
        if (!existing || !("stat" in existing)) {
          new Notice("本机已不存在此文件");
          return;
        }
        void this.plugin.app.workspace.openLinkText(target, "", false);
      },
      clearLog: () => this.clearLog(),
      resolveConflict: (entryId) => this.openConflict(entryId),
      overwriteConflict: (entryId) => this.overwriteConflictWithRemote(entryId),
      overwriteAllConflicts: (entryIds) =>
        this.overwriteAllConflictsWithRemote(entryIds),
      openDevices: () => this.openDevices(),
    };
  }
  statusViewHost(): StatusViewHost {
    return {
      snapshot: () => this.statusSnapshot(),
      actions: () => this.statusActions(),
      subscribe: (listener) => this.subscribeStatus(listener),
      refreshDevices: () => {
        void this.refreshDevices();
      },
    };
  }
  private mobileTabKey() {
    return `wugan-sync:${this.appId}:mobile-status-tab`;
  }
  private ensureMobileStatusTab() {
    const workspace = this.plugin.app.workspace;
    const key = this.mobileTabKey();
    const markInitialized = () => {
      try {
        window.localStorage?.setItem(key, "1");
      } catch {}
    };
    if (workspace.getLeavesOfType(VIEW_TYPE_STATUS).length > 0) {
      markInitialized();
      return;
    }
    try {
      if (window.localStorage?.getItem(key) === "1") return;
    } catch {}
    void this.openStatusView(false).then((ok) => {
      if (ok) markInitialized();
    });
  }
  async openStatusView(reveal = true) {
    if (this.disposed) return false;
    const workspace = this.plugin.app.workspace;
    const existing = workspace.getLeavesOfType(VIEW_TYPE_STATUS)[0];
    const leaf = existing ?? workspace.getRightLeaf(false);
    if (!leaf) return false;
    if (!existing)
      await leaf.setViewState({ type: VIEW_TYPE_STATUS, active: reveal });
    if (reveal && !this.disposed) await workspace.revealLeaf(leaf);
    return true;
  }
  private openStatusModal() {
    new StatusModal(this.plugin.app, this.statusViewHost()).open();
  }
  openStatus() {
    if (Platform.isMobile) {
      void this.openStatusView(true).then((ok) => {
        if (!ok && !this.disposed) this.openStatusModal();
      });
      return;
    }
    this.openStatusModal();
  }
  async overwriteConflictWithRemote(entryId: string) {
    await this.runAction(async (current, signal) => {
      const done = await resolveConflictWithRemote(current, entryId, signal);
      this.cycle?.clearDirty(done.path);
      this.renderStatus();
      const summary = `已用云端版本解决「${done.path}」的冲突并同步`;
      this.recordLog({ level: "info", summary, paths: [done.path] });
      new Notice(summary);
    });
  }
  overwriteAllConflictsWithRemote(entryIds: string[]) {
    const engine = this.engine;
    if (!engine) {
      new Notice("请先解锁");
      return;
    }
    const scheduler = this.scheduler;
    if (!scheduler) {
      new Notice("同步尚未就绪，请稍后再试");
      return;
    }
    if (this.manual) {
      new Notice("操作进行中");
      return;
    }
    const controller = new AbortController();
    this.manual = controller;
    const progress = new ProgressNotice("正在用云端版本覆盖冲突文件…");
    void scheduler
      .task((signal) =>
        resolveAllConflictsWithRemote(
          engine,
          entryIds,
          signal,
          (done, total, p) => {
            if (p) progress.update(`正在用云端覆盖 ${done + 1}/${total}：${p}`);
          }
        )
      )
      .then(
        (result) => {
          for (const p of result.resolved) this.cycle?.clearDirty(p);
          this.renderStatus();
          if (result.failed) {
            const reason = actionError(result.failed.error);
            const text = result.resolved.length
              ? `已完成 ${result.resolved.length} 篇，处理「${result.failed.path}」失败：${reason}`
              : `处理「${result.failed.path}」失败：${reason}`;
            progress.fail(text);
            this.recordLog({
              level: "warn",
              summary: text,
              paths: [result.failed.path],
            });
            return;
          }
          const summary = result.resolved.length
            ? `已用云端版本覆盖 ${result.resolved.length} 篇冲突并同步`
            : "当前没有待处理的冲突";
          progress.done(summary);
          if (result.resolved.length)
            this.recordLog({
              level: "info",
              summary,
              paths: result.resolved,
            });
        },
        (err) => {
          this.renderStatus();
          if (controller.signal.aborted) progress.close();
          else this.manualFail(progress, err);
        }
      )
      .finally(() => {
        if (this.manual === controller) this.manual = undefined;
      });
  }
  confirmOverwriteFromRemote(path: string) {
    if (!this.engine) {
      new Notice("请先解锁");
      return;
    }
    if (!this.scheduler) {
      new Notice("同步尚未就绪，请稍后再试");
      return;
    }
    if (this.manual) {
      new Notice("操作进行中");
      return;
    }
    let target: string;
    try {
      target = normalizeSyncPath(path).path;
    } catch (err) {
      new Notice(message(err));
      return;
    }
    if (this.disk.ignored(target)) {
      new Notice("当前文件不在同步范围");
      return;
    }
    const row = this.state.files.get(target);
    const conflict = this.state
      .getConflicts()
      .find((entry) => entry.path === target);
    const sourceId = conflict
      ? remoteOverwritePlan(conflict, this.engine.deviceId).version.deviceId
      : row?.lastCommit.deviceId;
    const sources = sourceId ? [this.deviceLabel(sourceId)] : undefined;
    new ConfirmOverwriteModal(this.plugin.app, {
      title: "用云端最新覆盖",
      description: `确认用云端最新版本覆盖「${target}」？本机尚未同步的改动将被直接替换，无法撤销。`,
      sources,
      paths: [],
      confirmText: "确认覆盖",
      onConfirm: () => {
        void this.overwriteFromRemote(target).catch(() => {});
      },
    }).open();
  }
  async overwriteFromRemote(path: string) {
    const engine = this.engine;
    if (!engine) {
      new Notice("请先解锁");
      throw new Error("请先解锁");
    }
    const scheduler = this.scheduler;
    if (!scheduler) {
      new Notice("同步尚未就绪，请稍后再试");
      throw new Error("同步尚未就绪，请稍后再试");
    }
    if (this.manual) {
      new Notice("操作进行中");
      throw new Error("操作进行中");
    }
    let target: string;
    try {
      target = normalizeSyncPath(path).path;
    } catch (err) {
      new Notice(message(err));
      throw err;
    }
    if (this.disk.ignored(target)) {
      new Notice("当前文件不在同步范围");
      throw new Error("当前文件不在同步范围");
    }
    const controller = new AbortController();
    this.manual = controller;
    const progress = new ProgressNotice(`正在拉取「${target}」的云端最新版…`);
    try {
      const result = await scheduler.task((signal) =>
        overwriteFileFromRemote(engine, target, signal)
      );
      this.cycle?.clearDirty(result.path);
      this.renderStatus();
      const from = result.deviceId
        ? `（来自 ${this.deviceLabel(result.deviceId)}）`
        : "";
      const summary =
        result.status === "unchanged"
          ? `「${result.path}」已是云端最新版本，无需覆盖`
          : result.status === "resolved-conflict"
            ? `已用云端版本覆盖「${result.path}」并解决冲突${from}`
            : `已用云端最新版本覆盖「${result.path}」${from}`;
      progress.done(summary);
      if (result.status !== "unchanged")
        this.recordLog({ level: "info", summary, paths: [result.path] });
    } catch (err) {
      this.renderStatus();
      if (controller.signal.aborted) progress.close();
      else this.manualFail(progress, err);
      throw err;
    } finally {
      if (this.manual === controller) this.manual = undefined;
    }
  }
  private async pause() {
    const scheduler = this.scheduler;
    this.scheduler = undefined;
    this.engine = undefined;
    this.cycle = undefined;
    await scheduler?.stop();
  }
  private async exclusive(
    fn: (signal: AbortSignal) => Promise<void>,
    owner?: AbortController
  ) {
    if ((this.manual && this.manual !== owner) || this.disposed)
      throw new Error("操作进行中");
    const controller = owner ?? new AbortController();
    this.manual = controller;
    try {
      await withLock(this.appId, this.state, controller, fn);
    } finally {
      if (!owner && this.manual === controller) this.manual = undefined;
    }
  }
  async testConnection(settings: Settings, credentials: Credentials) {
    const remote = this.store(settings, credentials);
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 15_000);
    try {
      const state = await inspectTarget(remote, controller.signal);
      const versioning =
        remote instanceof S3Store
          ? await remote.bucketVersioning(controller.signal)
          : undefined;
      const versionNotice =
        versioning === "unknown"
          ? " 未能核实 OSS 版本控制状态，请在控制台核实。"
          : "";
      if (versioning === "enabled" || versioning === "suspended")
        return {
          ok: false,
          message: `已连接到 OSS，但桶的版本控制${versioning === "enabled" ? "已开启" : "已暂停"}，防覆盖保护无效。请先备份并核实现有仓库，勿直接切换到空桶。`,
        };
      if (state === "existing")
        return {
          ok: true,
          message: `连接成功：已找到现有仓库，输入同步口令即可解锁${versionNotice}`,
        };
      if (state === "unrelated")
        return {
          ok: false,
          message:
            "远端前缀下已有无关对象但缺少仓库文件，请更换前缀或清空后重试",
        };
      if (versioning === "unknown")
        return {
          ok: false,
          message:
            "已连接到 OSS，但未能核实桶版本控制状态，无法确认防覆盖保护有效。首次创建仓库需要 oss:GetBucketVersioning 权限，或在 OSS 控制台确认版本控制未开启后重试",
        };
      return {
        ok: true,
        message:
          "连接成功：远端为空，首次解锁将创建新仓库（需后端支持条件创建 If-None-Match / x-oss-forbid-overwrite）" +
          versionNotice,
      };
    } catch (err) {
      if (controller.signal.aborted)
        return {
          ok: false,
          message: "连接测试超时（15 秒），请检查网络或服务地址",
        };
      return { ok: false, message: connectionError(err) };
    } finally {
      window.clearTimeout(timer);
    }
  }
  async enable(settings: Settings, credentials: Credentials, password: string) {
    if (this.manual || this.disposed) throw new Error("操作进行中");
    const owner = new AbortController();
    this.manual = owner;
    try {
      const running = this.engine;
      if (
        running &&
        !this.locked &&
        sameTarget(this.settings, settings, this.credentials, credentials)
      ) {
        const meta = await metadata(running.remote, owner.signal);
        await verifyRunningPassword(
          meta,
          running.session.vaultId,
          password,
          owner.signal
        );
        checkAbort(owner.signal);
        if (this.engine !== running || this.locked || this.disposed)
          throw new Error("同步会话已变更");
      }
      if (settings.provider === "oss" && !(await this.state.getOssRiskAck()))
        throw new Error(
          "启用阿里云 OSS（实验性）前需先确认实验性风险，请打开无感同步设置解锁并确认"
        );
      checkAbort(owner.signal);
      await this.pause();
      checkAbort(owner.signal);
      this.locked = true;
      this.renderStatus();
      const remote: RemoteStore = this.store(settings, credentials);
      let unlocked: VaultSession | undefined;
      let writeBlock: string | undefined;
      await this.exclusive(async (signal) => {
        checkAbort(signal);
        const existing = await this.state.getVaultId();
        if (existing && (await metadata(remote, signal)).vaultId !== existing)
          throw new Error("仓库标识不一致");
        let versioning: BucketVersioning | undefined;
        if (settings.provider === "oss") {
          versioning = (await remote.bucketVersioning?.(signal)) ?? "unknown";
          if (versioning === "unknown") {
            const target = await inspectTarget(remote, signal);
            if (target === "existing") {
              const ack = await this.state.getOssUnknownVersioningAck();
              if (!ack || ack.target !== ossTargetKey(settings))
                await this.confirmUnknownVersioning(settings, signal);
            }
          }
        }
        checkAbort(signal);
        const session = await connect(remote, password, signal);
        checkAbort(signal);
        if (existing && session.vaultId !== existing)
          throw new Error("仓库标识不一致");
        if (settings.provider === "oss") {
          versioning = (await remote.bucketVersioning?.(signal)) ?? "unknown";
          if (versioning === "unknown") {
            const ack = await this.state.getOssUnknownVersioningAck();
            if (!ack || ack.target !== ossTargetKey(settings))
              await this.confirmUnknownVersioning(settings, signal);
            checkAbort(signal);
          }
        }
        if (
          settings.provider === "oss" &&
          (versioning === "enabled" || versioning === "suspended")
        )
          writeBlock = ossReadOnlyReason(versioning);
        this.settings = publicSettings(settings);
        this.credentials = { ...credentials };
        this.applyDiskScope();
        await this.plugin.saveData(this.settings);
        checkAbort(signal);
        await this.state.setCredentials(credentials);
        checkAbort(signal);
        await this.state.commit({ vaultId: session.vaultId });
        checkAbort(signal);
        const mode = await this.state.setKeys(session.keys);
        if (signal.aborted) {
          await this.state.lock();
          checkAbort(signal);
        }
        if (mode === "memory") new Notice("当前设备需在重启后重新解锁");
        unlocked = session;
      }, owner);
      checkAbort(owner.signal);
      this.writeBlockReason = writeBlock;
      this.ossPending = undefined;
      if (unlocked)
        await this.start(remote, unlocked, owner.signal, writeBlock);
    } finally {
      if (this.manual === owner) this.manual = undefined;
    }
  }
  async lock() {
    this.locked = true;
    this.manual?.abort();
    await this.pause();
    await this.state.lock();
    this.writeBlockReason = undefined;
    this.loggedWriteBlock = undefined;
    this.syncingText = undefined;
    this.waiting = false;
    this.issue = undefined;
    this.renderStatus();
  }
  clearIsolationBlock = async () => {
    try {
      await this.disk.clearIsolationBlock();
      this.recordLog({ level: "info", summary: "已确认并解除隔离保护阻断" });
      this.issue = undefined;
      this.renderStatus();
      new Notice("已解除隔离保护阻断，本地笔记和云端数据未改动");
    } catch (err) {
      new Notice(`解除隔离阻断失败：${actionError(err)}`);
    }
  };
  resetLocalIndex = async () => {
    try {
      if (this.manual) throw new Error("操作进行中，请稍后再试");
      await this.state.assertResettable();
      const vaultId = await this.state.getVaultId();
      const keys = await this.state.getKeys();
      if (!vaultId || !keys) throw new Error("请先解锁同步仓库");
      const remote = this.store();
      await this.pause();
      this.locked = true;
      this.renderStatus();
      await this.exclusive(async () => {
        await this.state.resetSyncIndex();
      });
      await this.disk.load();
      this.devices.clear();
      this.lastSync = undefined;
      this.lastProfileAt = 0;
      this.issue = undefined;
      await this.start(
        remote,
        { vaultId, keys },
        undefined,
        this.writeBlockReason
      );
      this.recordLog({
        level: "warn",
        summary: "已重置本机同步索引并重新对齐远端",
      });
      new Notice("本机同步索引已重置，本地笔记未改动；正在重新对齐远端");
    } catch (err) {
      this.locked = !this.engine;
      this.renderStatus();
      new Notice(`重置本机同步索引失败：${actionError(err)}`);
    }
  };
  unbindRemote = async () => {
    try {
      if (this.manual) throw new Error("操作进行中，请稍后再试");
      await this.state.assertResettable();
      await this.pause();
      this.locked = true;
      this.renderStatus();
      await this.exclusive(async () => {
        await this.state.unbindRemote();
        await this.state.setCredentials(null);
      });
      this.credentials = { accessKeyId: "", secretAccessKey: "" };
      this.settings = publicSettings({});
      this.applyDiskScope();
      await this.plugin.saveData(this.settings);
      await this.disk.load();
      this.log.clear();
      this.devices.clear();
      this.lastSync = undefined;
      this.lastProfileAt = 0;
      this.issue = undefined;
      this.writeBlockReason = undefined;
      this.ossPending = undefined;
      this.loggedWriteBlock = undefined;
      this.renderStatus();
      new Notice("已解绑当前远端仓库；本地笔记与云端数据均未删除");
    } catch (err) {
      this.renderStatus();
      new Notice(`解绑远端仓库失败：${actionError(err)}`);
    }
  };
  async dispose() {
    this.disposed = true;
    this.statusListeners.clear();
    this.manual?.abort();
    await this.pause();
    await this.logPersist;
    this.state.close();
  }
  private async restart(engine: SyncEngine) {
    if (this.disposed || this.locked || this.engine) return;
    await this.start(engine.remote, engine.session);
  }
  private bulkPaused = false;
  sync() {
    this.bulkPaused = false;
    if (!this.scheduler) {
      new Notice(
        this.locked ? "请先在无感同步设置中解锁" : "同步尚未就绪，请稍后再试"
      );
      return;
    }
    if (this.manualSync) return;
    const notice = new ProgressNotice("正在同步…");
    this.manualSync = notice;
    let settled = false;
    const hooks: RunHooks = {
      manual: true,
      onProgress: (progress) => notice.update(progressLabel(progress)),
      onSuccess: (result) => {
        settled = true;
        notice.done(summaryText(result as CycleSummary | undefined));
      },
      onFailure: (err) => {
        settled = true;
        notice.fail(classifyError(err).userMessage);
      },
    };
    void this.scheduler.now(hooks).finally(() => {
      if (!settled) notice.close();
      if (this.manualSync === notice) this.manualSync = undefined;
    });
  }
  changePassword = () => {
    const engine = this.engine;
    if (!engine) {
      new Notice("请先解锁");
      return;
    }
    if (engine.writeBlockedReason) {
      new Notice(engine.writeBlockedReason);
      return;
    }
    new Prompt(
      this.plugin.app,
      "修改同步口令",
      ["旧口令", "新口令", "确认新口令"],
      async ([old, next, again]) => {
        if (next !== again) throw new Error("两次口令不一致");
        if (engine !== this.engine) throw new Error("请重新解锁");
        engine.assertWritable();
        await this.pause();
        try {
          await this.exclusive(async (signal) => {
            await changeVaultPassword(
              engine.remote,
              engine.session,
              old,
              next,
              signal
            );
            this.recordLog({ level: "info", summary: "同步口令已修改" });
            new Notice("同步口令已修改");
          });
        } finally {
          await this.restart(engine);
        }
      },
      this.settings.provider === "oss"
        ? "请勿在多台设备上同时修改口令。使用阿里云 OSS 时，后一次修改可能覆盖前一次。"
        : ""
    ).open();
  };
  private manualFail(progress: ProgressNotice, err: unknown) {
    const text = actionError(err);
    progress.fail(text);
    this.recordLog({ level: "warn", summary: text, detail: message(err) });
  }
  private manualTask(
    startText: string,
    fn: (engine: SyncEngine, signal: AbortSignal) => Promise<string | undefined>
  ) {
    const engine = this.engine;
    if (!engine) {
      new Notice("请先解锁");
      return;
    }
    const scheduler = this.scheduler;
    if (!scheduler) {
      new Notice("同步尚未就绪，请稍后再试");
      return;
    }
    if (this.manual) {
      new Notice("操作进行中");
      return;
    }
    const controller = new AbortController();
    this.manual = controller;
    const progress = new ProgressNotice(startText);
    void scheduler
      .task((signal) => fn(engine, signal))
      .then(
        (doneText) => {
          if (doneText) {
            progress.done(doneText);
            this.recordLog({ level: "info", summary: doneText });
          } else progress.close();
        },
        (err) => {
          if (controller.signal.aborted) progress.close();
          else this.manualFail(progress, err);
        }
      )
      .finally(() => {
        if (this.manual === controller) this.manual = undefined;
      });
  }
  verify = () =>
    this.manualTask("正在校验云端快照…", async (e, signal) => {
      await this.disk.refreshHidden();
      const blocked = await snapshotBlockReason(e, this.cycle?.pending ?? 0);
      if (blocked) throw new Error(`${blocked}，解决或同步完成后再生成快照`);
      const changes: Change[] = [];
      const seen = new Set<string>();
      const skipped = await e.state.getScopeSkipped();
      for (const file of this.disk.list()) {
        seen.add(file.path);
        if (
          this.disk.ignored(file.path) ||
          this.disk.exceedsLimit(file.size, file.path) ||
          file.path in skipped
        )
          continue;
        const size = await this.disk.size(file.path);
        if (
          size !== null &&
          size !== undefined &&
          this.disk.exceedsLimit(size, file.path)
        )
          continue;
        const actual = await this.disk.read(file.path);
        if (!actual) continue;
        if (this.disk.exceedsLimit(actual.data.length, file.path)) continue;
        const digest = await sha256(actual.data);
        const row = e.state.files.get(file.path);
        if (!row || row.blob.plainSha256 !== digest)
          changes.push({
            path: file.path,
            expectedHash: digest,
            size: actual.data.length,
            mtimeMs: actual.mtimeMs,
          });
      }
      for (const [path, row] of e.state.files) {
        if (
          seen.has(path) ||
          this.disk.ignored(path) ||
          this.disk.exceedsLimit(row.blob.plainSize, path) ||
          path in skipped
        )
          continue;
        if (await this.disk.exists(path)) continue;
        changes.push({ kind: "delete", path });
      }
      if (changes.length) await e.applyBatch(changes, signal);
      const name = await createSnapshot(e, signal, this.cycle?.pending ?? 0);
      const list = await e.remote.list(snapshots, { signal });
      if (!list.some((o) => o.key === name)) throw new Error("快照未写入");
      for (const obj of list) await loadSnapshot(e, obj, signal);
      return `已校验 ${list.length} 个快照`;
    });
  clean = () =>
    this.manualTask("正在扫描远端对象…", async (e, signal) => {
      const plan = await manualGC(e, { desktop: this.desktop, signal });
      if (signal.aborted || this.disposed) return;
      showStorage(this.plugin.app, plan);
      const work =
        plan.blobs.length +
        plan.devices.length +
        plan.commits.length +
        plan.headUpdates.length;
      if (!work) return "没有可清理的陈旧对象或过期设备记录";
      const lines = [
        `陈旧孤立对象 ${plan.blobs.length} 个（含候选提交共 ${plan.bytes} 字节）`,
        `过期或遗失设备 ${plan.devices.length} 台（对应 Head ${plan.heads.length} 个、提交 ${plan.commits.length} 条）`,
        `可裁剪过旧提交的活跃设备 ${plan.headUpdates.length} 台`,
      ];
      return `Dry-run 完成（未删除任何远端对象）：${lines.join("；")}`;
    });
  applyScope = async (input: Settings) => {
    const previous = scopeSettings(this.settings);
    const next = publicSettings({
      ...this.settings,
      ...scopeSettings(input),
      confirmIncomingDeletes: input.confirmIncomingDeletes !== false,
      background: input.background,
    });
    const updated = scopeSettings(next);
    const changed = JSON.stringify(previous) !== JSON.stringify(updated);
    const engine = this.engine;
    const scheduler = this.scheduler;
    const apply = async (signal?: AbortSignal) => {
      this.settings = next;
      await this.plugin.saveData(this.settings);
      scheduler?.setBackground(next.background);
      if (changed) this.applyDiskScope(next);
      if (changed) this.cycle?.rescan();
      this.renderStatus();
      return changed && engine && !engine.writeBlockedReason
        ? engine.reconcileScope(signal)
        : 0;
    };
    const restored =
      changed && engine && scheduler
        ? await scheduler.task((signal) => apply(signal))
        : await apply();
    if (restored > 0) {
      this.recordLog({
        level: "info",
        summary: `已将 ${restored} 篇重新放行的云端文件恢复到本机`,
      });
      this.renderStatus();
    }
    if (changed && scheduler && engine && !engine.writeBlockedReason)
      scheduler.edit(true);
    new Notice("同步范围设置已保存");
  };
  private async runAction(
    fn: (engine: SyncEngine, signal: AbortSignal) => Promise<void>
  ) {
    const engine = this.engine;
    if (!engine) throw new Error("请先解锁");
    const scheduler = this.scheduler;
    if (!scheduler) throw new Error("同步尚未就绪");
    if (this.manual) throw new Error("操作进行中");
    const controller = new AbortController();
    this.manual = controller;
    try {
      await scheduler.task((signal) => fn(engine, signal));
    } finally {
      if (this.manual === controller) this.manual = undefined;
    }
  }
  history = () =>
    this.fileHistory(this.plugin.app.workspace.getActiveFile()?.path);
  fileHistory(path?: string) {
    const engine = this.engine;
    if (!engine) {
      new Notice("请先解锁");
      return;
    }
    const scheduler = this.scheduler;
    if (!scheduler) {
      new Notice("同步尚未就绪，请稍后再试");
      return;
    }
    if (!path) {
      new Notice("请先打开一篇笔记");
      return;
    }
    let target: string;
    try {
      target = normalizeSyncPath(path).path;
    } catch (err) {
      new Notice(message(err));
      return;
    }
    if (this.disk.ignored(target)) {
      new Notice("当前文件不在同步范围");
      return;
    }
    if (this.manual) {
      new Notice("操作进行中");
      return;
    }
    const controller = new AbortController();
    this.manual = controller;
    const progress = new ProgressNotice("正在加载云端历史…");
    void (async () => {
      let versions: HistoryVersion[] = [];
      let label: ((deviceId: string) => string) | undefined;
      try {
        const loaded = await scheduler.task(async (signal) => {
          const [versions, labels] = await Promise.all([
            pathHistory(engine, target, signal),
            loadDeviceLabeler(engine, signal).catch(() => undefined),
          ]);
          return { versions, labels };
        });
        versions = loaded.versions;
        if (loaded.labels) {
          this.devices = new Map(
            loaded.labels.devices.map((item) => [item.deviceId, item])
          );
          label = loaded.labels.label;
        }
      } catch (err) {
        if (controller.signal.aborted) progress.close();
        else this.manualFail(progress, err);
        return;
      } finally {
        if (this.manual === controller) this.manual = undefined;
      }
      progress.close();
      new HistoryModal(this.plugin.app, target, versions, {
        preview: (version) => this.previewHistory(version),
        current: async () => {
          const actual = await this.disk.read(target);
          return actual ? actual.data : null;
        },
        label,
        restore: (version, mode) =>
          this.runAction(async (current, signal) => {
            const restored = await restoreVersion(
              current,
              target,
              version,
              mode,
              signal
            );
            this.renderStatus();
            new Notice(
              mode === "copy"
                ? `已恢复为副本：${restored}`
                : `已恢复：${restored}`
            );
          }),
      }).open();
    })();
  }
  openRecycle = () => {
    const engine = this.engine;
    if (!engine) {
      new Notice("请先解锁");
      return;
    }
    const scheduler = this.scheduler;
    if (!scheduler) {
      new Notice("同步尚未就绪，请稍后再试");
      return;
    }
    if (this.manual) {
      new Notice("操作进行中");
      return;
    }
    const controller = new AbortController();
    this.manual = controller;
    const progress = new ProgressNotice("正在加载设备信息…");
    void scheduler
      .task((signal) => loadDeviceLabeler(engine, signal))
      .then(({ devices, label }) => {
        this.devices = new Map(devices.map((item) => [item.deviceId, item]));
        progress.close();
        new RecycleModal(this.plugin.app, {
          query: (query, signal) => {
            const current = this.engine;
            if (!current) throw new Error("请先解锁");
            const s = this.scheduler;
            if (!s) throw new Error("同步尚未就绪");
            return s.task(
              (taskSignal) => deletedHistory(current, query, taskSignal),
              signal
            );
          },
          preview: (record) => this.previewHistory(record),
          restore: (record, mode) =>
            this.runAction(async (current, signal) => {
              const restored = await restoreVersion(
                current,
                record.path,
                record,
                mode,
                signal
              );
              this.renderStatus();
              new Notice(
                mode === "copy"
                  ? `已恢复为副本：${restored}`
                  : `已恢复：${restored}`
              );
            }),
          exists: async (path) =>
            !!this.plugin.app.vault.getAbstractFileByPath(path),
          label,
        }).open();
      })
      .catch((err) => {
        if (controller.signal.aborted) progress.close();
        else this.manualFail(progress, err);
      })
      .finally(() => {
        if (this.manual === controller) this.manual = undefined;
      });
  };
  openDevices = () => {
    const engine = this.engine;
    if (!engine) {
      new Notice("请先解锁");
      return;
    }
    const scheduler = this.scheduler;
    if (!scheduler) {
      new Notice("同步尚未就绪，请稍后再试");
      return;
    }
    if (this.manual) {
      new Notice("操作进行中");
      return;
    }
    const controller = new AbortController();
    this.manual = controller;
    const progress = new ProgressNotice("正在加载同步设备…");
    const remember = (devices: DeviceInfo[]) => {
      this.devices = new Map(devices.map((item) => [item.deviceId, item]));
      return devices;
    };
    void scheduler
      .task((signal) => listDevices(engine, signal))
      .then((devices) => {
        remember(devices);
        progress.close();
        new DeviceModal(this.plugin.app, devices, {
          selfId: engine.deviceId,
          list: async () => {
            const current = this.engine;
            if (!current) throw new Error("请先解锁");
            const s = this.scheduler;
            if (!s) throw new Error("同步尚未就绪");
            return remember(
              await s.task((signal) => listDevices(current, signal))
            );
          },
          renameSelf: (name) =>
            this.runAction(async (current, signal) => {
              await updateOwnName(current, name, signal);
              this.deviceRefresh = undefined;
              remember(await listDevices(current, signal));
            }),
          retire: (deviceId) =>
            this.runAction(async (current, signal) => {
              await retireDevice(current, deviceId, signal);
              this.deviceRefresh = undefined;
              remember(await listDevices(current, signal));
            }),
        }).open();
      })
      .catch((err) => {
        if (controller.signal.aborted) progress.close();
        else this.manualFail(progress, err);
      })
      .finally(() => {
        if (this.manual === controller) this.manual = undefined;
      });
  };
  private async previewHistory(version: HistoryVersion) {
    const engine = this.engine;
    if (!engine) throw new Error("请先解锁");
    if (!version.blob) throw new Error("该记录没有可恢复的正文");
    return readVersion(engine, version.blob);
  }
}
