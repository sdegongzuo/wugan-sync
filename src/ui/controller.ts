import type { EditorView } from "@codemirror/view";
import {
  type Modal,
  Notice,
  Platform,
  type Plugin,
  requestUrl,
} from "obsidian";
import { parse } from "valibot";
import {
  cleanLinkTarget,
  deriveAttachmentStatus,
  isAttachmentExactFilePinned,
  isAttachmentFilePinned,
  isAttachmentFolderPinned,
  resolveCloudAttachmentLink,
} from "../core/attachments";
import {
  type DiagnosticEvent,
  DiagnosticLog,
  type DiagnosticStage,
  type DiagnosticSummaryExport,
  type DiagnosticVaultMode,
  exportDiagnosticSummary,
} from "../core/diagnostics";
import { normalizeSyncPath } from "../core/path";
import {
  formatBytes,
  ProgressThrottler,
  progressHeadline,
  progressStatusBarText,
} from "../core/progress";
import type { ConflictEntry } from "../core/schema";
import { EpochRecoveryCard as EpochRecoveryCardSchema } from "../core/schema-v2";
import {
  type ConfigScopeConsent,
  createScopePolicy,
  parseConfigScopeConsent,
  requiresConfigScopeConfirmation,
} from "../core/scope";
import { random, sha256, utf8 } from "../crypto/bytes";
import { verifyKeys } from "../crypto/keys";
import { formatRecoveryKey, parseSecretKey } from "../crypto/secret-key";
import { withUnlockedMasterV2 } from "../crypto/two-secret";
import {
  bulkRestorePaths,
  PULL_PLAN,
  type StateStore,
  V2PinConcurrentUpdateError,
} from "../local/state-store";
import { VaultAdapter } from "../local/vault-adapter";
import { S3Store, type Transport } from "../remote/s3-store";
import {
  type BucketVersioning,
  type BucketVersioningFailure,
  type BucketVersioningProbe,
  bucketVersioningFailureMessage,
  checkAbort,
  classifyBucketVersioningFailure,
  isTransientNetworkMessage,
  probeRemoteBucketVersioning,
  RemoteError,
  type RemoteStore,
} from "../remote/store";
import { WebDavStore } from "../remote/webdav-store";
import {
  clearVerifiedEpochBindingCache,
  readAdmission,
} from "../sync/admission-io";
import {
  buildAttachmentOverview,
  downloadAttachment as downloadCloudAttachment,
  evictAttachment as evictCloudAttachment,
  evictFolder as evictCloudFolder,
  pinAttachment as pinCloudAttachment,
  pinFolder as pinCloudFolder,
} from "../sync/attachments";
import {
  estimateVersionBlame,
  readCurrentBlame,
  readVersionBlame,
} from "../sync/blame";
import { recoverPendingBulkRestore } from "../sync/bulk-guard";
import {
  clearRetainedArchiveRecords,
  encodeBytesBase64,
  loadConflict,
  overwriteFileFromRemote,
  type ResolveAction,
  remoteOverwritePlan,
  resolveAllConflictsWithRemote,
  resolveConflict,
  resolveConflictWithRemote,
  resolveRetainedHeld,
  resumePendingResolution,
} from "../sync/conflicts";
import {
  captureDateHeader,
  diagnoseTarget,
  inspectTarget,
  type TargetDiagnosticReport,
} from "../sync/connectivity";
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
import {
  assertLocalC7Clean,
  CAPACITY_C7_PRESERVE_META_KEY,
  type CapacityC7PreserveRecord,
  type CapacityPreservedEdit,
  isCapacityPreserveRecord,
  isNearAdmissionSoftLimitState,
  recoverCommittingEpoch,
} from "../sync/epoch-cutover";
import {
  EpochFreshInitRefusedError,
  initFreshEpochDevice,
} from "../sync/epoch-fresh-init";
import {
  assertEpochReadyForSession,
  getEpochFreshInitMarker,
  getEpochJoinMarker,
  getEpochReadyForSync,
  hasLocalEpochStateEvidence,
  isReadyForSession,
  isRetainedHeldRecord,
  type RetainedRecordConfirmation,
  retainedRecordKind,
} from "../sync/epoch-join-guard";
import { rootRecordKeyFor } from "../sync/epoch-ns";
import { effectiveSweepStatus, getEpochSweepTx } from "../sync/epoch-sweep";
import { manualGC } from "../sync/gc-manager";
import {
  deletedHistory,
  type HistoryVersion,
  pathHistory,
  readVersion,
  restoreVersion,
} from "../sync/history";
import type { Change } from "../sync/outbox";
import { paths } from "../sync/protocol";
import { recoverPull } from "../sync/pull-writes";
import { type RunHooks, Scheduler, withLock } from "../sync/scheduler";
import {
  createSnapshot,
  loadSnapshot,
  snapshotBlockReason,
  snapshots,
} from "../sync/snapshot-manager";
import {
  changeVaultPassword,
  readEffectiveVaultMeta,
  readEffectiveVaultMetaOptional,
  type VaultSession,
  verifyRunningPassword,
} from "../sync/vault";
import {
  assertNoMixedGenesis,
  changeVaultPasswordV2,
  clearV2ReadCache,
  commitPreparedV1ToV2Upgrade,
  commitPreparedVaultV2,
  derivePriorSessionForJoin,
  EpochChangedError,
  hasV1Genesis,
  hasV2Genesis,
  inspectMigratedV1Genesis,
  prepareV1ToV2UpgradeDraft,
  prepareVaultV2Draft,
  readEffectiveV2,
  recoverPasswordV2 as recoverPasswordV2Vault,
  rotateRecoveryKeyV2 as rotateRecoveryKeyV2Vault,
  unlockVaultV2,
  V2LogCorruptError,
  type V2OssWriteAuth,
  v2EffectiveEpoch,
  verifyAndPinV2WithCachedKeys,
  verifyV2WithCachedKeys,
} from "../sync/vault-v2";
import {
  closeBlamePopover,
  createBlameEditorExtension,
  dispatchBlameData,
  dispatchBlameGutterVisible,
  dispatchBlameInlineEnabled,
  getBlameDocRev,
} from "./blame-cm-extension";
import { BlameModal } from "./blame-renderer";
import { confirmBulk } from "./bulk-modal";
import { ConflictModal } from "./conflict-modal";
import { DeviceModal } from "./device-modal";
import { DiagnosticReportModal } from "./diagnostic-report-modal";
import { composeDiagnostics } from "./diagnostics";
import {
  EpochArchiveModal,
  EpochCardDisplayModal,
  EpochCardImportModal,
  EpochCutoverWizardModal,
  EpochJoinWizardModal,
  EpochSweepWizardModal,
} from "./epoch-security-modal";
import { HistoryModal, type HistoryModalOptions } from "./history-modal";
import {
  type ActivityEntry,
  ActivityLog,
  type ClassifiedError,
  classifyError,
  connectionError,
  epochSweepStatusText,
  formatClock,
  message,
  NoticeDeduper,
  ProgressNotice,
} from "./messages";
import {
  OSS_UNKNOWN_VERSIONING_DESCRIPTION,
  OSS_UNKNOWN_VERSIONING_TITLE,
  ossReadOnlyReason,
  ossTargetKey,
} from "./oss-gate";
import {
  type RecoveryCardInfo,
  RecoveryCardModal,
} from "./recovery-card-modal";
import { RecycleModal } from "./recycle-modal";
import { sameTarget } from "./same-target";
import {
  importSecretKeyFromEncryptedPayload,
  SecretKeyExportModal,
} from "./secret-key-transfer";
import {
  deriveWriteBlockReason,
  v2IfMatchReadOnlyReasonForRemote,
} from "./session-write-policy";
import {
  type Actions,
  type Credentials,
  type EpochSweepStatusInfo,
  Prompt,
  publicSettings,
  type Settings,
  type SettingsCommitOptions,
  type SettingsCommitPatch,
  scopeSettings,
} from "./settings";

export class SettingsCommitError extends Error {
  constructor(
    message: string,
    readonly committed: boolean,
    readonly cause?: unknown
  ) {
    super(message);
    this.name = "SettingsCommitError";
  }
}

function deepCloneSettingsPatch(
  patch: SettingsCommitPatch
): SettingsCommitPatch {
  const out: SettingsCommitPatch = { ...patch };
  if (patch.ignorePrefixes) out.ignorePrefixes = [...patch.ignorePrefixes];
  if (patch.ignoreSuffixes) out.ignoreSuffixes = [...patch.ignoreSuffixes];
  if (patch.allowPaths) out.allowPaths = [...patch.allowPaths];
  if (patch.configGroups)
    out.configGroups = {
      desktop: [...patch.configGroups.desktop],
      mobile: [...patch.configGroups.mobile],
    };
  if (patch.pluginIds)
    out.pluginIds = {
      desktop: [...patch.pluginIds.desktop],
      mobile: [...patch.pluginIds.mobile],
    };
  if ("configScopeConsent" in patch) {
    const parsed = parseConfigScopeConsent(patch.configScopeConsent);
    if (parsed) out.configScopeConsent = parsed;
    else out.configScopeConsent = undefined;
  }
  return out;
}

function canonicalSettingsString(s: Settings): string {
  const norm = publicSettings(s);
  return JSON.stringify(norm);
}

const connectionOnlyKeys = [
  "provider",
  "endpoint",
  "region",
  "bucket",
  "root",
  "virtualHost",
] as const;

import {
  ConfirmOverwriteModal,
  type RetainedHeldGroup,
  type StatusActions,
  StatusModal,
  type StatusSnapshot,
  type StatusTone,
} from "./status-modal";
import { type StatusViewHost, VIEW_TYPE_STATUS } from "./status-view";
import { showStorage } from "./storage-modal";
import { presentIdleStatus } from "./sync-status-presenter";

const providerNames: Record<Settings["provider"], string> = {
  s3: "S3 / MinIO",
  oss: "阿里云 OSS",
  r2: "Cloudflare R2",
  webdav: "WebDAV",
};

const readOnlyLabels: Record<Settings["provider"], string> = {
  s3: "S3",
  oss: "OSS",
  r2: "R2",
  webdav: "WebDAV",
};

export function readOnlyStatusText(provider: Settings["provider"]) {
  return `☁ ${readOnlyLabels[provider]} 只读（暂停写入）`;
}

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
  return progressStatusBarText(progress);
}

function progressLabel(progress: SyncProgress) {
  const headline = progressHeadline(progress);
  if (progress.currentFile) {
    const chunk =
      progress.chunkTotal && progress.chunkTotal > 1
        ? `（分片 ${progress.chunkDone ?? 0}/${progress.chunkTotal}）`
        : "";
    return `${headline} · ${progress.currentFile}${chunk}`;
  }
  return `${headline}…`;
}

function summaryText(summary?: CycleSummary) {
  if (!summary || (summary.pushed === 0 && summary.pulled === 0))
    return "已是最新，无待同步变更";
  let text = `已同步：推送 ${summary.pushed} 篇，拉取 ${summary.pulled} 篇`;
  if (summary.merged.length) text += `，自动合并 ${summary.merged.length} 篇`;
  return text;
}

async function metadata(remote: RemoteStore, signal?: AbortSignal) {
  return (await readEffectiveVaultMeta(remote, signal)).meta;
}

function isTransientReadFailure(err: unknown): boolean {
  if (err instanceof RemoteError) return true;
  if (!(err instanceof Error) || err instanceof V2LogCorruptError) return false;
  return (
    isTransientNetworkMessage(err.message) ||
    /Failed to fetch|fetch failed|NetworkError|Load failed|net::ERR_|ECONNRESET|ECONNREFUSED|ENOTFOUND|ETIMEDOUT/i.test(
      err.message
    )
  );
}

function v2IfMatchReadOnlyReason(
  st: { updateMode: string },
  remote: RemoteStore
): string | undefined {
  return v2IfMatchReadOnlyReasonForRemote(st, remote);
}

export class Controller implements Actions {
  desktop = Platform.isDesktop;
  settings: Settings = publicSettings({});
  credentials: Credentials = { accessKeyId: "", secretAccessKey: "" };
  private scheduler?: Scheduler;
  private engine?: SyncEngine;
  private sessionIntegrityError?: string;
  private cycle?: Cycle;
  private status?: HTMLElement;
  private disk: VaultAdapter;
  private manual?: AbortController;
  private manualSync?: ProgressNotice;
  private disposed = false;
  private ready = false;
  private locked = true;
  private explicitUserLock = true;
  private lockGeneration = 0;
  private settingsGeneration = 0;
  private settingsCommitChain: Promise<void> = Promise.resolve();
  private settingsPersistenceUnknown = false;
  private configMigrationBlockedReason?: string;
  private activeConfigRecoveryPermit?: symbol;
  private enabling = false;
  private epochSweepListeners = new Set<
    (status: EpochSweepStatusInfo) => void
  >();
  private unreadyEpochSession?: VaultSession;
  private unreadyEpochRemote?: RemoteStore;
  confirmV2RecoveryCard = (info: RecoveryCardInfo) =>
    new Promise<boolean>((resolve) => {
      new RecoveryCardModal(this.plugin.app, info, resolve).open();
    });
  isLocked = () => this.locked;
  private ossVersioningState?: BucketVersioning;
  private v2UpdateMode?: string;
  private ossPending?: "unknown";
  private loggedWriteBlock?: string;
  private syncingText?: string;
  private currentProgress?: SyncProgress;
  private lastTransferProgress?: SyncProgress;
  private pausedByUser = false;
  private progressThrottler = new ProgressThrottler(100);
  private waiting = false;
  private issue?: ClassifiedError;
  private lastSync?: { atMs: number; pushed: number; pulled: number };
  private sweepRemaining?: number;
  private cachedSkippedCount = 0;
  private pausedUntilMs?: number;
  private pauseResumeTimer?: ReturnType<typeof setTimeout>;
  private pendingTimedResume = false;
  private activeSecretModals = new Set<Modal>();
  private log = new ActivityLog();
  private diagLog = new DiagnosticLog();
  private diagCleared = false;
  private lastProbeReport?: TargetDiagnosticReport;
  private logPersist: Promise<void> = Promise.resolve();
  private deduper = new NoticeDeduper(60_000);
  private devices = new Map<string, DeviceInfo>();
  private statusListeners = new Set<() => void>();
  private preparedEngine?: SyncEngine;
  private lastProfileAt = 0;
  private blameGutterVisible = false;
  private blameRefreshToken = 0;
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
  private persistDiagnostics() {
    const snapshot = this.diagLog.snapshot();
    this.logPersist = this.logPersist
      .then(() => {
        if (this.disposed) return;
        return this.state.setDiagnosticLog(snapshot);
      })
      .catch(() => undefined);
  }
  private recordDiagnostic(
    entry: Omit<DiagnosticEvent, "atMs" | "platform" | "provider"> & {
      provider?: DiagnosticEvent["provider"];
    }
  ) {
    this.diagLog.add({
      ...entry,
      platform: this.desktop ? "desktop" : "mobile",
      provider: entry.provider ?? this.settings.provider,
    });
    this.persistDiagnostics();
  }
  private vaultMode(): DiagnosticVaultMode {
    const pv = this.engine?.session.protocolVersion;
    if (pv === 2) return "v2";
    if (pv === 1) return "v1";
    return "unknown";
  }
  private appVersion(): string | undefined {
    const v = (this.plugin as { manifest?: { version?: unknown } }).manifest
      ?.version;
    return typeof v === "string" ? v : undefined;
  }
  getDiagnosticReport = (): DiagnosticSummaryExport =>
    exportDiagnosticSummary(this.diagLog.snapshot(), {
      platform: this.desktop ? "desktop" : "mobile",
      provider: this.settings.provider,
      appVersion: this.appVersion(),
      vaultMode: this.vaultMode(),
    });
  getLastProbeReport = () => this.lastProbeReport;
  clearDiagnostics = async () => {
    this.diagCleared = true;
    this.diagLog.clear();
    this.lastProbeReport = undefined;
    this.persistDiagnostics();
    await this.logPersist;
  };
  openDiagnosticReport = () => {
    new DiagnosticReportModal(this.plugin.app, {
      getReport: this.getDiagnosticReport,
      getLastProbe: this.getLastProbeReport,
      runProbe: async () => {
        await this.testConnection(this.settings, this.credentials);
        return (
          this.lastProbeReport ?? {
            status: "error",
            durationMs: 0,
            clockSkewWarning: false,
            capabilities: {
              list: "error",
              head: "not-needed",
              putIfMatch: this.settings.provider !== "oss",
              appendObject: this.settings.provider === "oss",
              versioning: "not-applicable",
            },
            errorCode: "unknown",
            warnings: [],
            advice: ["请先在设置中填写并保存连接配置。"],
          }
        );
      },
      clearDiagnostics: this.clearDiagnostics,
      mobile: !this.desktop,
    }).open();
  };
  exportDiagnostics = () => JSON.stringify(this.getDiagnosticReport(), null, 2);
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
      const savedDiag = await this.state.getDiagnosticLog();
      if (savedDiag.length && !this.diagCleared) this.diagLog.load(savedDiag);
    } catch {}
    try {
      this.lastSync = await this.state.getLastSync();
    } catch {}
    try {
      if ((await this.state.getMeta<unknown>("sweepCursor")) != null)
        this.sweepRemaining = -1;
    } catch {}
    const stored = (await this.plugin.loadData()) as Partial<Settings> | null;
    this.settings = publicSettings(stored ?? {});
    this.applyDiskScope();
    try {
      await this.state.migrateConfigPaths(
        this.plugin.app.vault.configDir,
        Platform.isMobile ? "mobile" : "desktop"
      );
      this.configMigrationBlockedReason = undefined;
    } catch (e) {
      const reason = actionError(e);
      this.configMigrationBlockedReason = reason;
      this.recordLog({
        level: "warn",
        summary: `配置路径规范化迁移未完成：${reason}`,
      });
    }
    this.disk.setPinnedMatcher((path) =>
      isAttachmentFilePinned(this.state.getAttachmentStateSync(), path)
    );
    this.credentials = (await this.state.getCredentials()) ?? this.credentials;
    this.renderStatus();
    this.disk.watch(this.plugin, (p, structural, old) => {
      if (!this.cycle || !this.scheduler) return;
      this.cycle.notify(p, old);
      this.renderStatus();
      this.scheduler.edit(structural);
    });
    // 1. Intercept clicks on unresolved internal links or embeds pointing to cloud-only/evicted attachments.
    this.plugin.registerDomEvent(
      document,
      "click",
      (event) => {
        if (event.defaultPrevented) return;
        if (
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.altKey
        )
          return;
        const target = event.target as HTMLElement | null;
        const linkEl = target?.closest?.(
          "a.internal-link, .cm-hmd-internal-link, .internal-embed"
        ) as HTMLElement | null;
        if (!linkEl) return;
        const rawHref =
          linkEl.getAttribute?.("data-href") ??
          linkEl.getAttribute?.("src") ??
          linkEl.textContent ??
          "";
        if (!rawHref.trim()) return;
        const matched = this.matchUnlocalCloudAttachment(rawHref);
        if (!matched) return;
        event.preventDefault();
        event.stopPropagation();
        void this.downloadAttachment(matched, { openAfter: true });
      },
      true
    );
    this.plugin.registerEvent(
      this.plugin.app.workspace.on("file-open", (file) => {
        if (file?.path) {
          try {
            this.cycle?.prioritize(normalizeSyncPath(file.path).path);
          } catch {
            // ignore non-syncable paths
          }
        }
        this.scheduler?.probe();
        void this.refreshActiveEditorBlame();
      })
    );
    this.plugin.registerEvent(
      this.plugin.app.workspace.on("active-leaf-change", () => {
        const active = this.plugin.app.workspace.getActiveFile?.();
        if (active?.path) {
          try {
            this.cycle?.prioritize(normalizeSyncPath(active.path).path);
          } catch {
            // ignore non-syncable paths
          }
        }
        void this.refreshActiveEditorBlame();
      })
    );
    this.plugin.registerEditorExtension?.(
      createBlameEditorExtension({
        label: (deviceId) => this.deviceLabel(deviceId),
        openHistoryVersion: (path, target) => {
          this.fileHistory(path, {
            initialTarget: target,
            initialTab: "blame",
          });
        },
        isMobile: Platform.isMobile,
        isInlineEnabled: () => this.settings.showInlineBlame !== false,
        isGutterVisible: () => this.blameGutterVisible,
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
  private store(
    settings = this.settings,
    credentials = this.credentials,
    transport?: Transport
  ) {
    const send: Transport = transport ?? ((req) => requestUrl(req));
    if (settings.provider === "webdav")
      return new WebDavStore(
        { ...settings, ...credentials, mobile: Platform.isMobile },
        send
      );
    return new S3Store(
      {
        ...settings,
        provider: settings.provider,
        ...credentials,
        mobile: Platform.isMobile,
      },
      send
    );
  }
  private async probeOssVersioning(
    remote: RemoteStore,
    credentials: Credentials = this.credentials,
    signal?: AbortSignal
  ): Promise<BucketVersioningProbe | undefined> {
    if (!credentials.accessKeyId || !credentials.secretAccessKey)
      return { state: "unknown", failure: "missing-credentials" };
    try {
      const probe = await probeRemoteBucketVersioning(remote, signal);
      return probe;
    } catch (err) {
      checkAbort(signal);
      const failure = classifyBucketVersioningFailure(err, {
        credentialsPresent: true,
      });
      return {
        state: "unknown",
        failure,
        ...(err instanceof RemoteError
          ? {
              ...(err.code ? { errorCode: err.code } : {}),
              httpStatus: err.status,
            }
          : {}),
      };
    }
  }
  private lockForVersioningFailure(
    code: string,
    failure: BucketVersioningFailure,
    userMessage: string,
    httpStatus?: number
  ) {
    this.locked = true;
    this.explicitUserLock = false;
    this.issue =
      failure === "network-error"
        ? {
            kind: "offline",
            code,
            userMessage,
            action: "retry",
            notifyInBackground: false,
          }
        : failure === "auth-error"
          ? {
              kind: "auth",
              code,
              userMessage,
              action: "open-settings",
              notifyInBackground: true,
            }
          : {
              kind: "fatal",
              code,
              userMessage,
              action: "open-settings",
              notifyInBackground: true,
            };
    this.recordLog({
      level: "warn",
      summary: userMessage,
      ...(httpStatus !== undefined ? { detail: `HTTP ${httpStatus}` } : {}),
    });
    new Notice(userMessage, 10000);
    this.renderStatus();
  }
  private computeWriteBlockReason(
    remote: RemoteStore,
    overrides?: {
      ossVersioning?: BucketVersioning;
      v2Effective?: { updateMode: string };
      epochReadyBlockedReason?: string;
    }
  ): string | undefined {
    const v2Mode = overrides?.v2Effective?.updateMode ?? this.v2UpdateMode;
    return deriveWriteBlockReason({
      provider: this.settings.provider,
      ossVersioning: overrides?.ossVersioning ?? this.ossVersioningState,
      ...(v2Mode ? { v2Effective: { updateMode: v2Mode } } : {}),
      remoteSupportsPutIfMatch: remote.supportsPutIfMatch,
      sessionIntegrityError: this.sessionIntegrityError,
      epochReadyBlockedReason: overrides?.epochReadyBlockedReason,
    });
  }
  private async restore() {
    const keys = await this.state.getKeys();
    const vaultId = await this.state.getVaultId();
    if (!keys || !vaultId || !this.settings.endpoint || this.disposed) return;
    this.ossVersioningState = undefined;
    this.v2UpdateMode = undefined;
    this.ossPending = undefined;
    if (!this.credentials.accessKeyId || !this.credentials.secretAccessKey) {
      this.lockForVersioningFailure(
        "missing-credentials",
        "missing-credentials",
        "未读取到存储凭据，请在设置中重新填写或解锁"
      );
      return;
    }
    const pin = await this.state.getV2VaultPin();
    const proto = await this.state.getProtocolVersion();
    if (!pin && proto !== 2) {
      this.locked = true;
      this.explicitUserLock = false;
      const msg =
        "检测到经典单口令 v1 仓库：当前版本已停止 v1 常规同步。请点击「保存连接并解锁」输入原口令并原地升级到 2SKD（v2）后继续同步（升级前不会修改远端数据）。";
      this.renderStatus();
      new Notice(msg, 10000);
      return;
    }
    const remote: RemoteStore = this.store();
    if (this.settings.provider === "oss") {
      const probe = await this.probeOssVersioning(remote, this.credentials);
      const versioning = probe?.state ?? "unknown";
      this.ossVersioningState = versioning;
      if (versioning === "unknown") {
        if (probe?.failure && probe.failure !== "permission-denied") {
          this.lockForVersioningFailure(
            `oss-versioning-${probe.failure}`,
            probe.failure,
            bucketVersioningFailureMessage(
              probe.failure,
              probe.httpStatus,
              probe.errorCode
            ),
            probe.httpStatus
          );
          return;
        }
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
    try {
      const st = await verifyV2WithCachedKeys({
        remote,
        state: this.state,
        keys,
      });
      if (st.vaultId !== vaultId) throw new Error("仓库标识不一致");
      this.v2UpdateMode = st.updateMode;
      const authKey = await this.state.getV2AuthKey();
      const restoreSession: VaultSession = {
        keys,
        vaultId,
        protocolVersion: 2,
        ...(authKey ? { authKey } : {}),
        keyVersion: st.keyVersion,
        epoch: st.epoch ?? 1,
        ...(st.epochId !== undefined
          ? {
              epochId: st.epochId,
              ...(st.rootRecordKey ? { rootRecordKey: st.rootRecordKey } : {}),
              ...(st.rootRecordSha256
                ? { rootRecordSha256: st.rootRecordSha256 }
                : {}),
            }
          : {}),
      };
      const restoreGen = this.lockGeneration;
      if (restoreSession.epochId !== undefined) {
        const ready = await getEpochReadyForSync(this.state);
        const joinM = await getEpochJoinMarker(this.state);
        const freshM = await getEpochFreshInitMarker(this.state);
        if (!isReadyForSession(ready, restoreSession) || joinM || freshM) {
          if (this.disposed || this.lockGeneration !== restoreGen) return;
          this.locked = true;
          this.explicitUserLock = false;
          this.unreadyEpochSession = restoreSession;
          this.unreadyEpochRemote = remote;
          // 1. Keep unready hint strictly local to locked state; never leak into future start().
          const unreadyMsg =
            "本机新纪元尚未完成加入对账或空库初始化（存在未完成事务或 ready 屏障未就绪），请点击「纪元加入对账」或导入恢复卡完成恢复后再同步";
          this.renderStatus();
          new Notice(unreadyMsg, 10000);
          return;
        }
      }
      await this.start(remote, restoreSession, undefined, () => {
        if (this.disposed || this.lockGeneration !== restoreGen)
          throw new Error("恢复启动已被锁定操作取代");
      });
    } catch (err) {
      this.locked = true;
      this.explicitUserLock = true;
      this.issue = classifyError(err);
      this.recordLog({
        level: "error",
        summary: "2SKD 完整性或钉扎校验未通过，已暂停同步",
        detail: message(err),
      });
      new Notice(
        `2SKD 完整性或钉扎校验未通过，已暂停同步：${actionError(err)}`
      );
      this.renderStatus();
    }
    return;
  }
  private async start(
    remote: RemoteStore,
    initialSession: VaultSession,
    signal?: AbortSignal,
    ownerGuard?: () => void,
    policyOverrides?: {
      ossVersioning?: BucketVersioning;
      v2Effective?: { updateMode: string };
      epochReadyBlockedReason?: string;
    }
  ) {
    const session: VaultSession = {
      ...initialSession,
      protocolVersion:
        initialSession.protocolVersion ??
        ((await this.state.getProtocolVersion()) === 2 ? 2 : 1),
    };
    const engine = await SyncEngine.open(
      remote,
      this.state,
      session,
      this.disk,
      Platform.isMobile
    );
    const writeBlockReason = this.computeWriteBlockReason(
      engine.remote,
      policyOverrides
    );
    engine.writeBlockedReason = writeBlockReason;
    engine.recordLineBlame = this.settings.recordLineBlame !== false;
    const startGen = this.lockGeneration;
    engine.leaseGuard = () => {
      if (this.disposed || this.locked || this.lockGeneration !== startGen) {
        throw new DOMException("Aborted", "AbortError");
      }
    };
    engine.guardWrite = (signal, recoveryPermit) =>
      this.verifySessionIntegrity(
        signal,
        { remote: engine.remote, session: engine.session },
        engine,
        false,
        recoveryPermit
      );
    engine.guardPull = async (_signal, recoveryPermit) => {
      this.assertRuntimeSyncAllowed(recoveryPermit);
    };
    checkAbort(signal);
    ownerGuard?.();
    if (this.disposed) return;
    this.engine = engine;
    this.applyDiskScope();
    this.locked = false;
    this.explicitUserLock = false;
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
    this.scheduler = new Scheduler(
      this.appId,
      this.state,
      async (signal, progress) => {
        if (this.configMigrationBlockedReason) {
          await this.recoverBlockedConfigMigration(engine, signal);
        }
        this.assertRuntimeSyncAllowed();
        if (this.bulkPaused)
          throw new Error("批量变更已暂停，请点击立即同步重新确认");
        this.pausedByUser = false;
        this.syncingText = "⟳ 同步中";
        this.currentProgress = {
          phase: "probe",
          transferState: "transferring",
        };
        this.progressThrottler.reset();
        this.waiting = false;
        this.issue = undefined;
        this.renderStatus();
        await this.verifySessionIntegrity(
          signal,
          { remote: engine.remote, session: engine.session },
          engine
        );
        await this.disk.refreshHidden();
        const startedAt = Date.now();
        const summary = await cycle.run(signal, (p) => {
          this.lastTransferProgress = p;
          if (!this.progressThrottler.shouldEmit(p)) {
            progress(p);
            return;
          }
          this.currentProgress = p;
          this.syncingText = syncingLabel(p);
          this.renderStatus();
          progress(p);
        });
        const durationMs = Math.max(0, Date.now() - startedAt);
        this.recordDiagnostic({
          kind: "sync-ok",
          stage: "sync",
          durationMs,
          pushed: summary.pushed,
          pulled: summary.pulled,
          mergedCount: summary.merged.length,
          conflictCount: summary.conflicts.length,
        });
        if (summary.conflicts.length)
          this.recordDiagnostic({
            kind: "conflict",
            stage: "conflict",
            conflictCount: summary.conflicts.length,
          });
        this.syncingText = undefined;
        this.currentProgress = undefined;
        this.lastTransferProgress = undefined;
        this.pausedByUser = false;
        this.waiting = false;
        this.issue = undefined;
        this.deduper.reset();
        this.lastSync = {
          atMs: Date.now(),
          pushed: summary.pushed,
          pulled: summary.pulled,
        };
        this.sweepRemaining =
          (summary.sweepRemaining ?? 0) > 0
            ? (summary.sweepRemaining ?? 0)
            : undefined;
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
        void this.refreshActiveEditorBlame();
        return summary;
      },
      (e, hooks) => this.failed(e, !!hooks?.manual),
      this.settings.background,
      Platform.isMobile
    );
    this.scheduler.onRetryState = (info) => {
      if (this.pausedByUser) return;
      if (!info) {
        if (this.currentProgress?.transferState === "retrying") {
          this.currentProgress = undefined;
          this.renderStatus();
        }
        return;
      }
      const base = this.lastTransferProgress ?? { phase: "push" as const };
      this.currentProgress = {
        ...base,
        transferState: "retrying",
        retryInSeconds: info.retryInSeconds,
        retryAttempt: info.retryAttempt,
      };
      this.renderStatus();
    };
    if (this.ready) {
      this.scheduler.start();
      void this.prepareSession(engine);
    }
  }
  private async prepareSession(engine: SyncEngine) {
    if (this.preparedEngine === engine || this.engine !== engine) return;
    if (this.configMigrationBlockedReason) return;
    this.preparedEngine = engine;
    try {
      await this.verifySessionIntegrity(
        undefined,
        { remote: engine.remote, session: engine.session },
        engine
      );
    } catch (err) {
      if (!this.disposed) new Notice(message(err), 8000);
      return;
    }
    if (this.engine !== engine) return;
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
  private async collectLegacyConfigRecoveryPaths(
    baseScope: ReturnType<typeof createScopePolicy>
  ): Promise<Set<string>> {
    const allowed = new Set<string>();
    const addIfLegacyConfig = (p: string | undefined) => {
      if (!p) return;
      const canonical = baseScope.toSyncPath(p);
      if (canonical === p) return;
      if (baseScope.ignored(canonical)) return;
      allowed.add(p);
    };
    const pullPlan = await this.state.getMeta<{
      steps?: Array<{
        op?: { kind?: string; path?: string; from?: string; to?: string };
        edges?: Array<{ path?: string }>;
      }>;
    }>(PULL_PLAN);
    for (const step of pullPlan?.steps ?? []) {
      for (const edge of step.edges ?? []) addIfLegacyConfig(edge.path);
      if (step.op?.kind === "rename") {
        addIfLegacyConfig(step.op.from);
        addIfLegacyConfig(step.op.to);
      } else {
        addIfLegacyConfig(step.op?.path);
      }
    }
    const resolution = await this.state.getResolution();
    if (resolution) {
      addIfLegacyConfig(resolution.path);
      addIfLegacyConfig(resolution.copyPath);
    }
    for (const row of await this.state.outbox()) {
      for (const b of row.blobs) addIfLegacyConfig(b.path);
      for (const op of row.ops ?? []) {
        for (const p of paths(op)) addIfLegacyConfig(p);
      }
    }
    const salvage = await this.state.getSalvage();
    for (const p of salvage?.affected ?? []) addIfLegacyConfig(p);
    const bulkRestore = await this.state.getBulkRestore();
    for (const p of bulkRestorePaths(bulkRestore)) addIfLegacyConfig(p);
    return allowed;
  }
  // 28 三阶段受控恢复出口：先在旧命名空间仅重放原持久化事务，再原子执行规范迁移，最后解除普通同步阻断。
  private async recoverBlockedConfigMigration(
    engine: SyncEngine,
    signal?: AbortSignal
  ) {
    if (this.settingsPersistenceUnknown)
      throw new SettingsCommitError(
        "无法确认上次设置是否已保存，已暂停后续写入与数据同步；请重新加载插件核对 data.json",
        false
      );
    if (
      (await this.state.getMeta<unknown>("epochJoinMarker")) != null ||
      (await this.state.getMeta<unknown>("epochFreshInitMarker")) != null
    ) {
      throw new Error(
        `配置路径迁移被未完成纪元事务阻断，请先完成纪元加入或空库初始化恢复：${this.configMigrationBlockedReason ?? ""}`
      );
    }
    const recoveryPermit = Symbol("configMigrationRecovery");
    this.activeConfigRecoveryPermit = recoveryPermit;
    try {
      await this.verifySessionIntegrity(
        signal,
        { remote: engine.remote, session: engine.session },
        engine,
        false,
        recoveryPermit
      );
      const baseScope = this.scopePolicy();
      const legacyPaths =
        await this.collectLegacyConfigRecoveryPaths(baseScope);
      if (legacyPaths.size > 0) {
        this.disk.setScope({
          ...baseScope,
          ignored: (p: string) =>
            legacyPaths.has(p) ? false : baseScope.ignored(p),
        });
      }
      if ((await this.state.getMeta<unknown>(PULL_PLAN)) != null) {
        const adm = await readAdmission(
          {
            remote: engine.remote,
            state: this.state,
            session: engine.session,
          },
          { signal }
        );
        await recoverPull(engine, adm.state, signal);
      }
      if ((await this.state.getResolution()) != null) {
        if (!engine.writeBlockedReason)
          await engine.precheckHeadRollbacks(signal);
        await resumePendingResolution(engine, signal, recoveryPermit);
      }
      if (
        !engine.writeBlockedReason &&
        ((await this.state.outbox()).length > 0 ||
          (await this.state.getSalvage()) != null)
      ) {
        await engine.recover(signal, false, recoveryPermit);
      }
      if (bulkRestorePaths(await this.state.getBulkRestore()).length) {
        await recoverPendingBulkRestore(engine, signal);
      }
      this.applyDiskScope();
      await this.state.migrateConfigPaths(
        this.plugin.app.vault.configDir,
        Platform.isMobile ? "mobile" : "desktop"
      );
      this.configMigrationBlockedReason = undefined;
      this.cycle?.rescan();
      this.recordLog({
        level: "info",
        summary:
          "已完成旧配置路径未完成事务的受控恢复并完成规范迁移，恢复正常同步",
      });
      this.renderStatus();
    } finally {
      this.activeConfigRecoveryPermit = undefined;
      this.applyDiskScope();
    }
  }
  private assertRuntimeSyncAllowed(recoveryPermit?: symbol) {
    if (this.settingsPersistenceUnknown)
      throw new SettingsCommitError(
        "无法确认上次设置是否已保存，已暂停后续写入与数据同步；请重新加载插件核对 data.json",
        false
      );
    if (
      this.configMigrationBlockedReason &&
      (!recoveryPermit || recoveryPermit !== this.activeConfigRecoveryPermit)
    )
      throw new Error(
        `配置路径迁移被未完成事务阻断，已暂停普通同步：${this.configMigrationBlockedReason}`
      );
  }
  private enterSettingsPersistenceUnknown(reason: string) {
    this.settingsPersistenceUnknown = true;
    this.scheduler?.pauseByUser();
    this.issue = classifyError(new Error(reason));
    this.renderStatus();
  }
  private async verifySessionIntegrity(
    signal: AbortSignal | undefined,
    target: { remote: RemoteStore; session: VaultSession },
    writeTarget?: SyncEngine,
    retriedPinRace = false,
    recoveryPermit?: symbol
  ): Promise<void> {
    this.assertRuntimeSyncAllowed(recoveryPermit);
    if (this.sessionIntegrityError) throw new Error(this.sessionIntegrityError);
    const { remote, session } = target;
    let st: Awaited<ReturnType<typeof readEffectiveV2>> = null;
    let v1HasV2 = false;
    try {
      checkAbort(signal);
      if (session.protocolVersion === 2) {
        await assertNoMixedGenesis(remote, signal);
        const existingPin = await this.state.getV2VaultPin();
        const useCache =
          !retriedPinRace &&
          existingPin !== undefined &&
          existingPin.vaultId === session.vaultId;
        st = await readEffectiveV2(remote, signal, { useCache });
      } else {
        v1HasV2 = await hasV2Genesis(remote, signal);
        if (v1HasV2) {
          const info = await inspectMigratedV1Genesis(remote, signal).catch(
            () => ({ migrated: false as const })
          );
          if (info.migrated) {
            throw new Error(
              "该仓库已升级到 2SKD（v2），请在设置中重新解锁并输入原口令 + 升级时保存的 Secret Key 接入（无需重传数据）"
            );
          }
        }
        throw new Error(
          "当前版本已停止 v1 常规同步，请先原地升级为 2SKD（v2）仓库"
        );
      }
      checkAbort(signal);
    } catch (err) {
      if (signal?.aborted || (err as { name?: string })?.name === "AbortError")
        throw err;
      if (isTransientReadFailure(err)) throw err;
      this.markSessionIntegrityFailure(err, writeTarget);
    }
    try {
      if (session.protocolVersion === 2) {
        if (!st)
          throw new Error("远端缺失 v2 创世对象，拒绝降级为 v1 并暂停同步");
        if (st.vaultId !== session.vaultId)
          throw new Error("远端仓库标识与本机会话不一致");
        const verifiedSt = await verifyAndPinV2WithCachedKeys({
          remote,
          state: this.state,
          keys: session.keys,
          st,
          ...(signal ? { signal } : {}),
        });
        if (
          (session.epoch ?? 1) !== (verifiedSt.epoch ?? 1) ||
          (session.epochId ?? undefined) !== (verifiedSt.epochId ?? undefined)
        )
          throw new EpochChangedError(
            "远端密钥纪元与当前同步会话纪元不一致，请重新认证并加入当前纪元"
          );
      } else {
        if (v1HasV2)
          throw new Error("远端存在 v2 创世对象，拒绝 v1 会话继续同步");
        throw new Error(
          "当前版本已停止 v1 常规同步，请先原地升级为 2SKD（v2）仓库"
        );
      }
      checkAbort(signal);
    } catch (err) {
      if (signal?.aborted || (err as { name?: string })?.name === "AbortError")
        throw err;
      if (err instanceof V2PinConcurrentUpdateError) {
        if (!retriedPinRace)
          return this.verifySessionIntegrity(signal, target, writeTarget, true);
        throw err;
      }
      this.markSessionIntegrityFailure(err, writeTarget);
    }
  }
  private closeActiveSecretModals() {
    if (!this.activeSecretModals) return;
    for (const modal of [...this.activeSecretModals]) {
      this.activeSecretModals.delete(modal);
      try {
        modal.close();
      } catch {}
    }
  }
  private isCurrentOwner(owner: AbortController, gen: number): boolean {
    return (
      !this.disposed &&
      this.lockGeneration === gen &&
      this.manual === owner &&
      !owner.signal.aborted
    );
  }
  private flushPendingTimedResume() {
    if (
      this.pendingTimedResume &&
      this.pausedByUser &&
      !this.manual &&
      !this.locked &&
      !this.disposed
    ) {
      this.pendingTimedResume = false;
      this.resumeSync();
    }
  }
  private releaseManual(owner: AbortController) {
    if (this.manual === owner) {
      this.manual = undefined;
      this.flushPendingTimedResume();
    }
  }
  private markSessionIntegrityFailure(
    err: unknown,
    writeTarget?: SyncEngine
  ): never {
    const msg = `会话完整性/钉扎校验未通过，已阻断本机远端写入：${message(err)}`;
    this.sessionIntegrityError = msg;
    clearV2ReadCache(writeTarget?.remote ?? this.engine?.remote);
    clearVerifiedEpochBindingCache();
    const eng = writeTarget ?? this.engine;
    if (eng) eng.writeBlockedReason = msg;
    this.recordLog({ level: "error", summary: msg, detail: message(err) });
    this.renderStatus();
    throw new Error(msg);
  }
  private async checkOssKeyWritePolicy(
    remote: RemoteStore,
    targetKey: string,
    signal?: AbortSignal
  ): Promise<V2OssWriteAuth> {
    const ack = await this.state.getOssUnknownVersioningAck();
    const allowUnknown = !!ack && ack.target === targetKey;
    if (
      this.settings.provider === "oss" ||
      remote.supportsAppendObject === true
    ) {
      const probe = await this.probeOssVersioning(
        remote,
        this.credentials,
        signal
      );
      checkAbort(signal);
      const versioning = probe?.state ?? "unknown";
      if (versioning === "enabled" || versioning === "suspended")
        throw new Error(ossReadOnlyReason(versioning));
      if (versioning === "unknown") {
        if (probe?.failure && probe.failure !== "permission-denied")
          throw new Error(
            bucketVersioningFailureMessage(
              probe.failure,
              probe.httpStatus,
              probe.errorCode
            )
          );
        if (!allowUnknown)
          throw new Error(
            "无法核实 OSS 桶版本控制状态且当前目标尚无明确风险授权，拒绝密钥元数据写入"
          );
      }
    }
    return { targetKey, allowUnknown };
  }
  private async assertV2KeyWritePreconditions(
    engine: SyncEngine,
    targetKey: string,
    signal?: AbortSignal,
    opts?: { paused?: boolean }
  ): Promise<V2OssWriteAuth> {
    checkAbort(signal);
    if (this.locked || this.disposed)
      throw new Error("当前已锁定或未就绪，拒绝密钥更新操作");
    if (engine.session.protocolVersion !== 2)
      throw new Error("仅 2SKD 仓库支持该密钥更新操作");
    if (opts?.paused ? this.engine !== undefined : this.engine !== engine)
      throw new Error("当前会话已切换、解绑或正在执行其他操作，拒绝密钥更新");
    engine.assertWritable();
    const currentBlock = this.computeWriteBlockReason(engine.remote);
    if (currentBlock)
      throw new Error(`当前处于只读保护状态，拒绝密钥写入：${currentBlock}`);
    if (ossTargetKey(this.settings) !== targetKey)
      throw new Error("远端目标在密钥操作期间已变更，拒绝写入");
    const bound = await this.state.getVaultId();
    if (!bound || bound !== engine.session.vaultId)
      throw new Error("本机绑定仓库与当前会话不一致，拒绝密钥写入");
    const pin = await this.state.getV2VaultPin();
    if (pin && pin.vaultId !== engine.session.vaultId)
      throw new Error("本地钉扎仓库与当前会话不一致，拒绝密钥写入");
    return this.checkOssKeyWritePolicy(engine.remote, targetKey, signal);
  }
  private async assertV2RecoveryWritePreconditions(
    remote: RemoteStore,
    targetKey: string,
    expectedVaultId: string,
    signal?: AbortSignal
  ): Promise<V2OssWriteAuth> {
    checkAbort(signal);
    if (this.disposed) throw new Error("插件已关闭，拒绝口令恢复写入");
    const currentBlock = this.computeWriteBlockReason(remote);
    if (currentBlock)
      throw new Error(`当前处于只读保护状态，拒绝密钥写入：${currentBlock}`);
    if (ossTargetKey(this.settings) !== targetKey)
      throw new Error("远端目标在口令恢复期间已变更，拒绝写入");
    const bound = await this.state.getVaultId();
    const pin = await this.state.getV2VaultPin();
    if (!bound && !pin)
      throw new Error("本机缺少持久化仓库标识或钉扎信息，拒绝口令恢复");
    if (bound && bound !== expectedVaultId)
      throw new Error("本机绑定仓库与恢复目标仓库不一致，拒绝口令恢复");
    if (pin && pin.vaultId !== expectedVaultId)
      throw new Error("本地钉扎仓库与恢复目标仓库不一致，拒绝口令恢复");
    if (
      this.engine &&
      (this.engine.session.protocolVersion !== 2 ||
        this.engine.session.vaultId !== expectedVaultId)
    )
      throw new Error("当前会话与恢复目标仓库不一致，拒绝口令恢复");
    return this.checkOssKeyWritePolicy(remote, targetKey, signal);
  }
  private failed(e: unknown, manual = false, stage?: DiagnosticStage) {
    const c = classifyError(e);
    this.syncingText = undefined;
    if (c.code === "editor-busy") {
      this.currentProgress = undefined;
      this.waiting = true;
      this.renderStatus();
      this.scheduler?.edit(false);
      return;
    }
    if (c.code === "aborted") {
      if (!this.pausedByUser) this.currentProgress = undefined;
      this.renderStatus();
      return;
    }
    this.currentProgress = undefined;
    this.waiting = false;
    if (c.kind === "silent-retry") {
      this.renderStatus();
      return;
    }
    this.issue = c;
    const rawStatus = (e as { status?: unknown } | null)?.status;
    this.recordDiagnostic({
      kind: "sync-fail",
      stage: stage ?? "sync",
      errorCode: c.code,
      ...(typeof rawStatus === "number" &&
      Number.isInteger(rawStatus) &&
      rawStatus >= 100 &&
      rawStatus <= 599
        ? { httpStatus: rawStatus }
        : {}),
    });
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
      c.code === "pin-concurrent-update" ||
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
      if (this.ossPending === "unknown")
        return {
          text: "⚠ 需确认 OSS 版本控制",
          title: "无法核实 OSS 桶版本控制，已暂停同步写入",
          tone: "warn",
        };
      if (this.issue?.code === "missing-credentials")
        return {
          text: "⚠ 缺少存储凭据",
          title: this.issue.userMessage,
          tone: "error",
        };
      if (this.issue && !this.explicitUserLock)
        return {
          text: "⚠ 需处理",
          title: this.issue.userMessage,
          tone: "error",
        };
      return {
        text: "🔒 同步已锁定",
        title: "点击解锁或打开设置",
        tone: "muted",
      };
    }
    if (this.pausedByUser) {
      const remainMin =
        this.pausedUntilMs !== undefined
          ? Math.max(1, Math.ceil((this.pausedUntilMs - Date.now()) / 60_000))
          : undefined;
      return {
        text:
          remainMin !== undefined
            ? `⏸ 已暂停（剩 ${remainMin}m）`
            : "⏸ 同步已暂停",
        title: "已保留已完成分片，点击「继续」可断点续传",
        tone: "muted",
      };
    }
    if (this.currentProgress?.transferState === "retrying")
      return {
        text: progressStatusBarText(this.currentProgress),
        title: progressHeadline(this.currentProgress),
        tone: "warn",
      };
    if (this.syncingText)
      return {
        text: this.syncingText,
        title: this.currentProgress
          ? progressHeadline(this.currentProgress)
          : "正在同步，点击查看详情",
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
        text: readOnlyStatusText(this.settings.provider),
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
    const pending = this.cycle?.pending ?? 0;
    const heldCount = this.state
      .getRetainedUnrecovered()
      .filter((r) => r.unrecovered !== false).length;
    const skippedCount = this.cachedSkippedCount;
    const cloudOnlyCount = Object.values(
      this.state.getAttachmentStateSync().entries
    ).filter((e) => e.status === "cloud-only" || e.status === "evicted").length;
    return presentIdleStatus({
      conflictCount: conflicts.length,
      heldCount,
      skippedCount,
      cloudOnlyCount,
      pendingCount: pending,
      sweepRemaining: this.sweepRemaining,
      lastSync: this.lastSync,
      formatClock,
    });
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
    if (this.locked && !this.ossPending) {
      if (this.issue?.code === "missing-credentials")
        return `状态：⚠ 缺少存储凭据（${this.issue.userMessage}）`;
      if (this.issue && !this.explicitUserLock)
        return `状态：⚠ 需处理（${this.issue.userMessage}）`;
      return "状态：🔒 已锁定";
    }
    const time = this.lastSync ? formatClock(this.lastSync.atMs) : "";
    const suffix = this.engine?.writeBlockedReason
      ? "（只读，已暂停云端写入）"
      : "";
    return `状态：${info.text}${suffix}${time ? ` · 上次同步 ${time}` : ""}`;
  };
  statusSnapshot(): StatusSnapshot {
    const info = this.statusInfo();
    const issue =
      this.issue &&
      ["offline", "auth", "fatal", "unknown"].includes(this.issue.kind)
        ? this.issue
        : undefined;
    return {
      locked: this.locked,
      syncing: !!this.syncingText,
      paused: this.pausedByUser,
      progress: this.currentProgress,
      tone: info.tone,
      stateText: info.text,
      stateTitle: info.title,
      provider: providerNames[this.settings.provider],
      remote: remoteLabel(this.settings),
      lastSync: this.lastSync,
      conflicts: this.state.getConflicts(),
      retained: this.retainedGroups("held"),
      archives: this.retainedGroups("archive"),
      deviceId: this.engine?.deviceId,
      label: (deviceId: string) => this.deviceLabel(deviceId),
      issue,
      log: this.log.list(),
    };
  }
  private retainedGroups(kind: "held" | "archive"): RetainedHeldGroup[] {
    const records = this.state
      .getRetainedUnrecovered()
      .filter((r) => retainedRecordKind(r) === kind);
    if (!records.length) return [];
    const groups = new Map<string, RetainedHeldGroup>();
    for (const record of records) {
      let path = record.path;
      try {
        path = normalizeSyncPath(record.path).path;
      } catch {}
      let group = groups.get(path);
      if (!group) {
        let localPresent = false;
        try {
          localPresent = !!this.plugin.app.vault.getAbstractFileByPath(path);
        } catch {}
        group = {
          path,
          localPresent,
          remotePresent: this.state.files.has(path),
          records: [],
        };
        groups.set(path, group);
      }
      group.records.push(record);
    }
    return [...groups.values()].sort((a, b) => a.path.localeCompare(b.path));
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
        [
          "同步口令",
          {
            label: "Secret Key（2SKD 新设备首次解锁必填，本机已保存可留空）",
            placeholder: "WGN1-…（本机已保存或经典 v1 仓库可留空）",
            optional: true,
          },
        ],
        async ([password, secretKey]) => {
          const progress = new ProgressNotice("正在验证连接与口令…");
          try {
            await this.enable(this.settings, this.credentials, password, {
              ...(secretKey?.trim() ? { secretKeyText: secretKey.trim() } : {}),
            });
            progress.done("已解锁并开始同步");
          } catch (err) {
            const text = classifyError(err).userMessage;
            progress.fail(text);
            throw new Error(text);
          }
        },
        "2SKD 双秘密仓库需要同步口令 + Secret Key（本机已保存 Secret Key 时只需口令）。"
      ).open();
    open();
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
    // 12-9 held 路径不打开普通冲突解决流程，引导到同步状态面板逐条确认保全记录
    if (this.blockHeldRetained(entry.path)) return;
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
  // 12-9 held 路径统一提示并路由到状态面板，避免误走普通覆盖入口
  private blockHeldRetained(path: string) {
    const held = this.state
      .getRetainedUnrecovered()
      .some((r) => r.path === path && isRetainedHeldRecord(r));
    if (!held) return false;
    new Notice(
      `路径「${path}」处于保全待裁决状态，请在同步状态面板逐条确认保全记录后选择保留本地或采用远端`
    );
    this.openStatus();
    return true;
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
      const key = normalizeSyncPath(path).foldPath;
      await this.commitSettingsPatchWithUpdater(
        (current) => {
          const policy = this.scopePolicy(current);
          if (
            policy.protectedPath(path) ||
            (!policy.ignored(path) && this.disk.ignored(path))
          )
            throw new Error("受保护的文件不能更改规则");
          const prefs = scopeSettings(current);
          const ignorePrefixes = prefs.ignorePrefixes.filter((p) => p !== key);
          const allowPaths = prefs.allowPaths.filter((p) => p !== key);
          if (!allow) ignorePrefixes.push(key);
          else if (
            this.scopePolicy({
              ...current,
              ignorePrefixes,
              allowPaths,
            }).ignored(path)
          )
            allowPaths.push(key);
          return { ignorePrefixes, allowPaths };
        },
        { notify: true }
      );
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
    const [skipped, isolations, pending, outbox, attState] = await Promise.all([
      this.state.getScopeSkipped(),
      this.state.getIsolations(),
      this.state.pending(),
      this.state.outbox(),
      this.state.getAttachmentState(),
    ]);
    const files = new Map<string, number>();
    for (const file of this.plugin.app.vault.getFiles())
      files.set(file.path, file.stat.size);
    for (const file of this.disk.hiddenFiles()) files.set(file.path, file.size);
    const policy = this.scopePolicy();
    const attachmentStates = new Map<string, "not-downloaded" | "evicted">();
    for (const [path, row] of this.state.files) {
      if (files.has(path)) continue;
      const status = deriveAttachmentStatus({
        path,
        localExists: false,
        tracked: true,
        state: attState,
        scopeSkipped: path in skipped,
        exceedsLimit: this.disk.exceedsLimit(row.blob.plainSize, path),
      });
      if (status === "evicted" || status === "not-downloaded")
        attachmentStates.set(path, status);
    }
    return composeDiagnostics({
      files,
      pendingPush: this.cycle?.pendingPaths ?? [],
      waitUpload: outbox.flatMap((row) => row.blobs.map((draft) => draft.path)),
      waitCommit: outbox.flatMap((row) =>
        (row.ops ?? []).flatMap((op) => paths(op))
      ),
      waitLocal: pending.flatMap((row) => paths(row.op)),
      skippedPaths: Object.keys(skipped),
      attachmentStates,
      isolations,
      ignoredByDisk: (path) => this.disk.ignored(path),
      policy,
      trackedSize: (path) => this.state.files.get(path)?.blob.plainSize,
      hiddenTrusted,
    });
  }
  private matchUnlocalCloudAttachment(rawLink: string): string | undefined {
    if (this.locked || !this.engine) return undefined;
    const sourcePath = this.plugin.app.workspace.getActiveFile()?.path ?? "";
    const cleaned = cleanLinkTarget(rawLink);
    if (!cleaned) return undefined;
    const existingLocal = this.plugin.app.metadataCache?.getFirstLinkpathDest?.(
      cleaned,
      sourcePath
    );
    if (existingLocal) return undefined;
    const attState = this.state.getAttachmentStateSync();
    const candidates: string[] = [];
    for (const [path, row] of this.state.files) {
      if (this.plugin.app.vault.getAbstractFileByPath(path)) continue;
      const status = deriveAttachmentStatus({
        path,
        localExists: false,
        tracked: true,
        state: attState,
        exceedsLimit: this.disk.exceedsLimit(row.blob.plainSize, path),
      });
      if (status === "not-downloaded" || status === "evicted")
        candidates.push(path);
    }
    return resolveCloudAttachmentLink(candidates, rawLink, sourcePath);
  }
  isFilePinned(path: string): boolean {
    return isAttachmentExactFilePinned(
      this.state.getAttachmentStateSync(),
      path
    );
  }
  isFolderPinned(folder: string): boolean {
    return isAttachmentFolderPinned(
      this.state.getAttachmentStateSync(),
      folder
    );
  }
  pauseSync(durationMs?: number) {
    if (!this.scheduler) return;
    if (this.pauseResumeTimer !== undefined) {
      clearTimeout(this.pauseResumeTimer);
      this.pauseResumeTimer = undefined;
    }
    this.pendingTimedResume = false;
    this.pausedByUser = true;
    this.pausedUntilMs =
      durationMs && durationMs > 0 ? Date.now() + durationMs : undefined;
    if (this.pausedUntilMs !== undefined && durationMs) {
      this.pauseResumeTimer = setTimeout(() => {
        this.pauseResumeTimer = undefined;
        if (this.disposed || this.locked || !this.pausedByUser) {
          return;
        }
        if (this.manual) {
          this.pendingTimedResume = true;
          return;
        }
        this.resumeSync();
      }, durationMs);
    }
    this.syncingText = undefined;
    this.currentProgress = {
      ...(this.lastTransferProgress ?? { phase: "push" }),
      transferState: "paused",
    };
    this.scheduler.pauseByUser();
    this.renderStatus();
    if (this.pausedUntilMs !== undefined && durationMs) {
      const mins = Math.round(durationMs / 60_000);
      new Notice(`已暂停同步 ${mins} 分钟，到期自动恢复（可随时手动继续）`);
    } else {
      new Notice("已暂停同步，已完成的分片已保留，点击「继续」可断点续传");
    }
  }
  resumeSync() {
    if (this.pauseResumeTimer !== undefined) {
      clearTimeout(this.pauseResumeTimer);
      this.pauseResumeTimer = undefined;
    }
    this.pendingTimedResume = false;
    this.pausedUntilMs = undefined;
    this.pausedByUser = false;
    this.currentProgress = undefined;
    this.sync();
  }
  togglePauseSync() {
    if (this.pausedByUser) this.resumeSync();
    else this.pauseSync();
  }
  async attachmentOverview() {
    const engine = this.engine;
    if (!engine)
      return {
        notDownloaded: [],
        evicted: [],
        pinnedFiles: [],
        pinnedFolders: [],
        totalNotDownloadedBytes: 0,
        totalEvictedBytes: 0,
      };
    const localPaths = new Set(
      this.plugin.app.vault
        .getFiles()
        .map((f) => normalizeSyncPath(f.path).path)
    );
    for (const file of this.disk.hiddenFiles()) localPaths.add(file.path);
    return buildAttachmentOverview(engine, localPaths);
  }
  async downloadAttachment(
    path: string,
    opts?: { openAfter?: boolean; pin?: boolean }
  ) {
    const engine = this.engine;
    if (!engine || !this.scheduler) {
      new Notice("请先解锁同步后再下载云端附件");
      throw new Error("请先解锁同步");
    }
    const target = normalizeSyncPath(path).path;
    const progress = new ProgressNotice(`正在按需下载「${target}」…`);
    this.progressThrottler.reset();
    try {
      const result = await this.scheduler.task(async (signal) => {
        await this.verifySessionIntegrity(
          signal,
          { remote: engine.remote, session: engine.session },
          engine
        );
        return downloadCloudAttachment(engine, target, {
          signal,
          pin: opts?.pin,
          onProgress: (p) => {
            this.lastTransferProgress = p;
            if (this.progressThrottler.shouldEmit(p)) {
              this.currentProgress = p;
              this.syncingText = syncingLabel(p);
              this.renderStatus();
              progress.update(progressLabel(p));
            }
          },
        });
      });
      this.currentProgress = undefined;
      this.syncingText = undefined;
      this.cycle?.clearDirty(result.path);
      this.renderStatus();
      const text =
        result.status === "already-local"
          ? `「${result.path}」已在本机`
          : `已下载「${result.path}」（${formatBytes(result.size)}）`;
      progress.done(text);
      this.recordLog({ level: "info", summary: text, paths: [result.path] });
      if (opts?.openAfter) {
        const source = this.plugin.app.workspace.getActiveFile()?.path ?? "";
        void this.plugin.app.workspace.openLinkText(result.path, source, false);
      }
    } catch (err) {
      this.syncingText = undefined;
      if (this.pausedByUser || classifyError(err).code === "aborted") {
        if (!this.pausedByUser) this.currentProgress = undefined;
        this.renderStatus();
        progress.close();
        return;
      }
      this.currentProgress = undefined;
      this.renderStatus();
      const text = `下载「${target}」失败：${actionError(err)}`;
      progress.fail(text);
      throw err;
    }
  }
  async evictFile(path: string) {
    const engine = this.engine;
    if (!engine || !this.scheduler) {
      new Notice("请先解锁同步");
      throw new Error("请先解锁同步");
    }
    const target = normalizeSyncPath(path).path;
    try {
      const result = await this.scheduler.task((signal) =>
        evictCloudAttachment(engine, target, { signal })
      );
      this.cycle?.clearDirty(result.path);
      this.renderStatus();
      const text = `已释放「${result.path}」本地空间（${formatBytes(result.freedBytes)}），云端副本已保留`;
      new Notice(text);
      this.recordLog({ level: "info", summary: text, paths: [result.path] });
    } catch (err) {
      const text = `释放失败：${actionError(err)}`;
      new Notice(text, 6000);
      throw err;
    }
  }
  async evictFolder(folderPath: string) {
    const engine = this.engine;
    if (!engine || !this.scheduler) {
      new Notice("请先解锁同步");
      throw new Error("请先解锁同步");
    }
    const progress = new ProgressNotice(
      `正在释放目录「${folderPath}」的本地空间…`
    );
    try {
      const result = await this.scheduler.task((signal) =>
        evictCloudFolder(engine, folderPath, { signal })
      );
      for (const p of result.evicted) this.cycle?.clearDirty(p);
      this.renderStatus();
      const summary = result.skipped.length
        ? `已释放 ${result.evicted.length} 个文件（${formatBytes(result.freedBytes)}），跳过 ${result.skipped.length} 个未同步或冲突文件；云端副本已保留`
        : `已释放目录「${folderPath}」共 ${result.evicted.length} 个文件（${formatBytes(result.freedBytes)}），云端副本已保留`;
      progress.done(summary, 5000);
      this.recordLog({ level: "info", summary });
    } catch (err) {
      progress.fail(`释放目录失败：${actionError(err)}`);
      throw err;
    }
  }
  async togglePinFile(path: string, pinned: boolean) {
    const engine = this.engine;
    if (!engine || !this.scheduler) {
      new Notice("请先解锁同步");
      throw new Error("请先解锁同步");
    }
    const target = normalizeSyncPath(path).path;
    const progress = pinned
      ? new ProgressNotice(`正在离线保留「${target}」…`)
      : undefined;
    try {
      await this.scheduler.task((signal) =>
        pinCloudAttachment(engine, target, pinned, {
          signal,
          onProgress: (p) => {
            this.lastTransferProgress = p;
            if (progress && this.progressThrottler.shouldEmit(p)) {
              this.currentProgress = p;
              this.syncingText = syncingLabel(p);
              this.renderStatus();
              progress.update(progressLabel(p));
            }
          },
        })
      );
      this.currentProgress = undefined;
      this.syncingText = undefined;
      this.renderStatus();
      const text = pinned
        ? `已设为离线保留：「${target}」`
        : `已取消离线保留：「${target}」`;
      if (progress) progress.done(text);
      else new Notice(text);
      this.recordLog({ level: "info", summary: text, paths: [target] });
    } catch (err) {
      this.syncingText = undefined;
      if (this.pausedByUser || classifyError(err).code === "aborted") {
        if (!this.pausedByUser) this.currentProgress = undefined;
        this.renderStatus();
        progress?.close();
        return;
      }
      this.currentProgress = undefined;
      this.renderStatus();
      const text = `操作失败：${actionError(err)}`;
      if (progress) progress.fail(text);
      else new Notice(text);
      throw err;
    }
  }
  async togglePinFolder(folderPath: string, pinned: boolean) {
    const engine = this.engine;
    if (!engine || !this.scheduler) {
      new Notice("请先解锁同步");
      throw new Error("请先解锁同步");
    }
    const progress = pinned
      ? new ProgressNotice(`正在离线保留目录「${folderPath}」并下载缺失附件…`)
      : undefined;
    try {
      const result = await this.scheduler.task((signal) =>
        pinCloudFolder(engine, folderPath, pinned, {
          signal,
          onProgress: (p) => {
            this.lastTransferProgress = p;
            if (progress && this.progressThrottler.shouldEmit(p)) {
              this.currentProgress = p;
              this.syncingText = syncingLabel(p);
              this.renderStatus();
              progress.update(progressLabel(p));
            }
          },
        })
      );
      this.currentProgress = undefined;
      this.syncingText = undefined;
      this.renderStatus();
      const text = pinned
        ? "downloaded" in result && result.downloaded.length
          ? `已离线保留目录「${folderPath}」，并下载 ${result.downloaded.length} 个缺失附件（${formatBytes(result.bytes)}）`
          : `已离线保留目录「${folderPath}」`
        : `已取消目录「${folderPath}」的离线保留`;
      if (progress) progress.done(text, 5000);
      else new Notice(text);
      this.recordLog({ level: "info", summary: text });
    } catch (err) {
      this.syncingText = undefined;
      if (this.pausedByUser || classifyError(err).code === "aborted") {
        if (!this.pausedByUser) this.currentProgress = undefined;
        this.renderStatus();
        progress?.close();
        return;
      }
      this.currentProgress = undefined;
      this.renderStatus();
      const text = `操作失败：${actionError(err)}`;
      if (progress) progress.fail(text);
      else new Notice(text);
      throw err;
    }
  }
  statusActions(): StatusActions {
    return {
      diagnostics: () => this.diagnostics(),
      allowFile: (path) => this.changeFileRule(path, true),
      prioritize: (path) => this.prioritize(path),
      overwriteFile: (path) => this.overwriteFromRemote(path),
      sync: () => this.sync(),
      pauseSync: (durationMs?: number) => this.pauseSync(durationMs),
      resumeSync: () => this.resumeSync(),
      attachments: () => this.attachmentOverview(),
      downloadAttachment: (path, opts) => this.downloadAttachment(path, opts),
      evictAttachment: (path) => this.evictFile(path),
      pinAttachment: (path, pinned) => this.togglePinFile(path, pinned),
      pinFolder: (folder, pinned) => this.togglePinFolder(folder, pinned),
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
      resolveRetained: (path, action, confirmRecords) =>
        this.resolveRetainedHeldWithAction(path, action, confirmRecords),
      clearArchives: (confirm, paths) =>
        this.clearRetainedArchivesWithAction(confirm, paths),
      loadRetainedBytes: (record, role) =>
        this.state.readRetainedBytes(record, role),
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
  async resolveRetainedHeldWithAction(
    path: string,
    action: "keep-local" | "take-remote",
    confirmRecords?: RetainedRecordConfirmation[]
  ) {
    await this.runAction(async (current, signal) => {
      const done = await resolveRetainedHeld(current, path, action, signal, {
        ...(confirmRecords ? { confirmRecords } : {}),
      });
      this.cycle?.clearDirty(done.path);
      this.renderStatus();
      const summary =
        action === "keep-local"
          ? `已对「${done.path}」的保全记录选择保留本地并同步`
          : `已对「${done.path}」的保全记录选择采用远端版本`;
      this.recordLog({ level: "info", summary, paths: [done.path] });
      new Notice(summary);
    });
  }
  async clearRetainedArchivesWithAction(
    confirm: RetainedRecordConfirmation[],
    paths: string[]
  ) {
    await this.runAction(async (current, signal) => {
      const count = await clearRetainedArchiveRecords(current, confirm, signal);
      this.renderStatus();
      const summary = `已清除 ${count} 条已确认的归档材料`;
      this.recordLog({ level: "info", summary, paths });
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
      .task(async (signal) => {
        await this.verifySessionIntegrity(
          signal,
          { remote: engine.remote, session: engine.session },
          engine
        );
        return resolveAllConflictsWithRemote(
          engine,
          entryIds,
          signal,
          (done, total, p) => {
            if (p) progress.update(`正在用云端覆盖 ${done + 1}/${total}：${p}`);
          }
        );
      })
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
        this.releaseManual(controller);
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
    if (this.blockHeldRetained(target)) return;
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
    if (this.blockHeldRetained(target))
      throw new Error(
        "该路径处于保全待裁决状态，请在同步状态面板逐条确认保全记录后裁决"
      );
    const controller = new AbortController();
    this.manual = controller;
    const progress = new ProgressNotice(`正在拉取「${target}」的云端最新版…`);
    try {
      const result = await scheduler.task(async (signal) => {
        await this.verifySessionIntegrity(
          signal,
          { remote: engine.remote, session: engine.session },
          engine
        );
        return overwriteFileFromRemote(engine, target, signal);
      });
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
      this.releaseManual(controller);
    }
  }
  private async pause() {
    this.blameRefreshToken++;
    const cm = this.activeEditorCm();
    if (cm) dispatchBlameData(cm, null);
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
      if (!owner) this.releaseManual(controller);
    }
  }
  async testConnection(settings: Settings, credentials: Credentials) {
    if (!credentials.accessKeyId || !credentials.secretAccessKey) {
      const message = "未读取到存储凭据，请在设置中重新填写或解锁";
      this.lastProbeReport = {
        status: "error",
        durationMs: 0,
        clockSkewWarning: false,
        capabilities: {
          list: "error",
          head: "not-needed",
          putIfMatch: settings.provider !== "oss",
          appendObject: settings.provider === "oss",
          versioning: "not-applicable",
        },
        errorCode: "missing-credentials",
        warnings: [message],
        advice: [message],
      };
      this.recordDiagnostic({
        kind: "probe",
        stage: "probe",
        provider: settings.provider,
        errorCode: "missing-credentials",
        capabilities: {
          list: "error",
          head: "not-needed",
          putIfMatch: settings.provider !== "oss",
          appendObject: settings.provider === "oss",
          versioning: "not-applicable",
        },
      });
      return { ok: false, message };
    }
    let serverDateMs: number | undefined;
    const recordDate = (headers: Record<string, string> | undefined) => {
      const dateHeader = captureDateHeader(headers);
      if (dateHeader) {
        const parsed = Date.parse(dateHeader);
        if (Number.isFinite(parsed)) serverDateMs = parsed;
      }
    };
    let remote: RemoteStore;
    try {
      remote = this.store(settings, credentials, async (req) => {
        try {
          const response = await requestUrl(req);
          recordDate(response.headers);
          return response;
        } catch (reqErr) {
          recordDate(
            (reqErr as { headers?: Record<string, string> } | null)?.headers
          );
          throw reqErr;
        }
      });
    } catch (err) {
      this.lastProbeReport = {
        status: "error",
        durationMs: 0,
        clockSkewWarning: false,
        capabilities: {
          list: "error",
          head: "not-needed",
          putIfMatch: settings.provider !== "oss",
          appendObject: settings.provider === "oss",
          versioning: "not-applicable",
        },
        errorCode: "invalid-config",
        warnings: [],
        advice: [
          "请检查服务地址（需 https://、不含桶名和路径）、区域、存储桶与凭据。",
        ],
      };
      this.recordDiagnostic({
        kind: "probe",
        stage: "probe",
        provider: settings.provider,
        errorCode: "invalid-config",
        capabilities: this.lastProbeReport.capabilities,
      });
      return { ok: false, message: connectionError(err) };
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 15_000);
    try {
      const report = await diagnoseTarget(remote, {
        signal: controller.signal,
        serverDateMs,
      });
      this.lastProbeReport = report;
      this.recordDiagnostic({
        kind: "probe",
        stage: "probe",
        provider: settings.provider,
        durationMs: report.durationMs,
        ...(report.target ? { remoteState: report.target } : {}),
        ...(report.versioning !== undefined
          ? { versioning: report.versioning }
          : {}),
        ...(report.clockSkewMs !== undefined
          ? { clockSkewMs: report.clockSkewMs }
          : {}),
        capabilities: report.capabilities,
        ...(report.errorCode ? { errorCode: report.errorCode } : {}),
        ...(report.httpStatus !== undefined
          ? { httpStatus: report.httpStatus }
          : {}),
      });
      const skewNotice =
        report.clockSkewWarning && report.clockSkewMs !== undefined
          ? ` 本机时间与服务器偏差约 ${Math.max(1, Math.round(Math.abs(report.clockSkewMs) / 60_000))} 分钟，建议校准系统时间。`
          : "";
      const adviceNotice = report.advice.length
        ? ` 建议：${report.advice.join(" ")}`
        : "";
      if (report.status === "error") {
        if (controller.signal.aborted) {
          return {
            ok: false,
            message: `连接测试超时（15 秒），请检查网络或服务地址${skewNotice}`,
          };
        }
        return {
          ok: false,
          message: `连接检查失败（${report.errorCode ?? "unknown"}${report.httpStatus ? ` · ${report.httpStatus}` : ""}）${skewNotice}${adviceNotice}`,
        };
      }
      const state = report.target;
      const versioning = report.versioning;
      const versionNotice =
        versioning === "unknown"
          ? ` ${
              report.versioningFailure
                ? bucketVersioningFailureMessage(
                    report.versioningFailure,
                    report.httpStatus
                  )
                : "未能核实 OSS 版本控制状态，请在控制台核实。"
            }。`
          : "";
      const capSummary = ` 能力：list=${report.capabilities.list}, head=${report.capabilities.head}, If-Match=${report.capabilities.putIfMatch ? "支持" : "不支持"}${report.capabilities.appendObject ? ", AppendObject=支持" : ""}。`;
      if (versioning === "enabled" || versioning === "suspended")
        return {
          ok: false,
          message: `已连接到 OSS，但桶的版本控制${versioning === "enabled" ? "已开启" : "已暂停"}，防覆盖保护无效。请先备份并核实现有仓库，勿直接切换到空桶。${skewNotice}`,
        };
      if (state === "existing")
        return {
          ok: true,
          message: `连接成功：已找到现有仓库，输入同步口令即可解锁${versionNotice}${skewNotice}${capSummary}`,
        };
      if (state === "unrelated")
        return {
          ok: false,
          message: `远端前缀下已有无关对象但缺少仓库文件，请更换前缀或清空后重试${skewNotice}`,
        };
      if (versioning === "unknown" && !report.versioningFailure)
        return {
          ok: false,
          message: `已连接到 OSS，但未能核实桶版本控制状态，无法确认防覆盖保护有效。首次创建仓库需要 oss:GetBucketVersioning 权限，或在 OSS 控制台确认版本控制未开启后重试${skewNotice}${capSummary}${adviceNotice}`,
        };
      if (versioning === "unknown")
        return {
          ok: false,
          message: `已连接到 OSS，但${versionNotice}${skewNotice}${capSummary}${adviceNotice}`,
        };
      return {
        ok: true,
        message:
          "连接成功：远端为空，首次解锁将创建新仓库（需后端支持条件创建 If-None-Match / x-oss-forbid-overwrite）" +
          versionNotice +
          skewNotice +
          capSummary,
      };
    } finally {
      window.clearTimeout(timer);
    }
  }
  async enable(
    settings: Settings,
    credentials: Credentials,
    password: string,
    options?: {
      secretKeyText?: string;
      importedFields?: Array<keyof Settings>;
      confirmedConfigScopeConsent?: ConfigScopeConsent;
    }
  ) {
    const skOpt = options?.secretKeyText?.trim()
      ? { secretKeyText: options.secretKeyText.trim() }
      : {};
    if (this.manual || this.disposed || this.enabling)
      throw new Error("操作进行中");
    if (this.settingsPersistenceUnknown)
      throw new SettingsCommitError(
        "无法确认上次设置是否已保存，已暂停后续写入；请重新加载插件核对 data.json",
        false
      );
    if (!credentials.accessKeyId || !credentials.secretAccessKey)
      throw new Error("未读取到存储凭据，请在设置中重新填写或解锁");
    const preEnablePatch: SettingsCommitPatch = {};
    for (const key of connectionOnlyKeys) {
      (preEnablePatch as Record<string, unknown>)[key] = settings[key];
    }
    const fromImport = Boolean(options?.importedFields?.length);
    if (options?.importedFields) {
      for (const key of options.importedFields) {
        if (key === "configScopeConsent") continue;
        (preEnablePatch as Record<string, unknown>)[key] = settings[key];
      }
    }
    if (options?.confirmedConfigScopeConsent) {
      const parsedConsent = parseConfigScopeConsent(
        options.confirmedConfigScopeConsent
      );
      if (parsedConsent) preEnablePatch.configScopeConsent = parsedConsent;
    }
    const platform = Platform.isMobile ? "mobile" : "desktop";
    const baseSettings = publicSettings(this.settings);
    const candidateEnableSettings = publicSettings({
      ...baseSettings,
      ...preEnablePatch,
      ...(preEnablePatch.configScopeConsent
        ? { configScopeConsent: preEnablePatch.configScopeConsent }
        : {}),
    });
    if (
      requiresConfigScopeConfirmation(
        baseSettings,
        candidateEnableSettings,
        platform,
        { imported: fromImport }
      )
    ) {
      throw new SettingsCommitError(
        "开启或扩大 .obsidian 配置同步范围前，必须先在本机确认同步范围",
        false
      );
    }
    this.enabling = true;
    this.lockGeneration++;
    this.settingsGeneration++;
    const owner = new AbortController();
    const enableGen = this.lockGeneration;
    this.manual = owner;
    await this.settingsCommitChain.catch(() => undefined);
    const enablePrePin = await this.state.getV2VaultPin();
    const enablePreEvidence = await hasLocalEpochStateEvidence(this.state);
    try {
      const running = this.engine;
      if (
        running &&
        !this.locked &&
        sameTarget(this.settings, settings, this.credentials, credentials)
      ) {
        if (running.session.protocolVersion === 2) {
          await unlockVaultV2({
            remote: running.remote,
            state: this.state,
            password,
            ...skOpt,
            signal: owner.signal,
          });
        } else {
          const meta = await metadata(running.remote, owner.signal);
          await verifyRunningPassword(
            meta,
            running.session.vaultId,
            password,
            owner.signal
          );
        }
        checkAbort(owner.signal);
        if (this.engine !== running || this.locked || this.disposed)
          throw new Error("同步会话已变更");
      }
      checkAbort(owner.signal);
      await this.pause();
      checkAbort(owner.signal);
      this.locked = true;
      this.renderStatus();
      const remote: RemoteStore = this.store(settings, credentials);
      let unlocked: VaultSession | undefined;
      let unlockedVersioning: BucketVersioning | undefined;
      let unlockedV2UpdateMode: string | undefined;
      let writeBlock: string | undefined;
      await this.exclusive(async (signal) => {
        checkAbort(signal);
        const existing = await this.state.getVaultId();
        const pin = await this.state.getV2VaultPin();
        const proto = await this.state.getProtocolVersion();
        const v2Exists = await hasV2Genesis(remote, signal);
        const v1Exists = await hasV1Genesis(remote, signal);
        if (v2Exists && v1Exists) await assertNoMixedGenesis(remote, signal);
        if ((pin || proto === 2) && !v2Exists)
          throw new Error(
            "本机已钉扎 v2 双秘密仓库，但远端缺少 vault-v2.json，疑似删除或降级回滚，拒绝回退 v1"
          );
        if (pin && existing && pin.vaultId !== existing)
          throw new Error(
            "本机绑定仓库与 2SKD 钉扎标识不一致，请检查远端目录前缀"
          );
        let versioning: BucketVersioning | undefined;
        if (settings.provider === "oss") {
          const probe = await this.probeOssVersioning(
            remote,
            credentials,
            signal
          );
          versioning = probe?.state ?? "unknown";
          if (versioning === "unknown") {
            if (probe?.failure && probe.failure !== "permission-denied")
              throw new Error(
                bucketVersioningFailureMessage(
                  probe.failure,
                  probe.httpStatus,
                  probe.errorCode
                )
              );
            const target = await inspectTarget(remote, signal);
            if (target === "existing" && !(v1Exists && !v2Exists)) {
              const ack = await this.state.getOssUnknownVersioningAck();
              if (!ack || ack.target !== ossTargetKey(settings))
                await this.confirmUnknownVersioning(settings, signal);
            }
          }
        }
        checkAbort(signal);
        let session: VaultSession;
        if (v2Exists) {
          const out = await unlockVaultV2({
            remote,
            state: this.state,
            password,
            ...skOpt,
            signal,
          });
          session = out.session;
          unlockedV2UpdateMode = out.effective.updateMode;
          writeBlock = v2IfMatchReadOnlyReason(out.effective, remote);
        } else if (v1Exists) {
          const v1Meta = await readEffectiveVaultMetaOptional(remote, signal);
          if (!v1Meta) throw new Error("缺少仓库元数据");
          await verifyRunningPassword(
            v1Meta.meta,
            v1Meta.meta.vaultId,
            password,
            signal
          );
          if (existing && v1Meta.meta.vaultId !== existing)
            throw new Error("仓库标识不一致");
          const updateMode =
            settings.provider === "oss" || remote.supportsAppendObject === true
              ? "oss-append-log"
              : "if-match-object";
          if (
            updateMode === "if-match-object" &&
            remote.supportsPutIfMatch !== true
          )
            throw new Error(
              "检测到经典单口令 v1 仓库。当前版本已停止 v1 常规同步，且当前存储不支持原子条件写（If-Match），无法原地安全升级为 2SKD（v2）。请先使用只读导出工具备份数据，再在支持条件写的存储或新前缀创建 2SKD（v2）仓库"
            );
          if (settings.provider === "oss" && versioning !== "disabled")
            throw new Error(
              `检测到经典单口令 v1 仓库。当前版本已停止 v1 常规同步，原地升级为 2SKD（v2）要求 OSS 桶版本控制明确未开启（disabled），当前为 ${versioning ?? "unknown"}（未向远端写入任何数据）。请在 OSS 控制台确认版本控制未开启后重试，或先使用只读导出工具备份数据`
            );
          const { draft, reused } = await prepareV1ToV2UpgradeDraft({
            remote,
            state: this.state,
            password,
            updateMode,
            deviceId: await this.state.deviceId(),
            targetKey: ossTargetKey(settings),
            signal,
          });
          const confirmed = await this.confirmV2RecoveryCard({
            title: "升级老库到 2SKD（v2）：请备份恢复卡后确认升级",
            vaultId: draft.vaultId,
            genesisSha256: await sha256(utf8(draft.genesisJson)),
            secretKey: draft.secretKeyEncoded,
            recoveryKey: draft.recoveryKeyEncoded,
          });
          checkAbort(signal);
          if (!confirmed) {
            if (!reused) await this.state.clearV2InitDraft();
            throw new Error(
              reused
                ? "已取消本次确认，未写入 vault-v2.json（当前版本已停止 v1 常规同步；保留原升级草稿与 Secret Key 供重试）"
                : "已取消升级老库到 2SKD（v2），未向远端写入任何数据；当前版本已停止 v1 常规同步，升级完成后方可继续同步"
            );
          }
          const out = await commitPreparedV1ToV2Upgrade({
            remote,
            state: this.state,
            password,
            signal,
          });
          session = out.session;
          unlockedV2UpdateMode = out.effective.updateMode;
          writeBlock = v2IfMatchReadOnlyReason(out.effective, remote);
        } else {
          if (existing)
            throw new Error(
              "本机已绑定旧仓库标识，不能在空前缀直接另建 2SKD 仓库；请先在「高级：本地恢复」解绑远端并确认新前缀后再创建"
            );
          if (settings.provider === "oss" && versioning !== "disabled")
            throw new Error(
              `新建 2SKD 仓库要求 OSS 桶版本控制明确未开启（disabled），当前为 ${versioning ?? "unknown"}（开启、暂停或无法核实均拒绝新建，防止防覆盖失效导致双设备创世覆盖）。请检查凭据与权限，并在 OSS 控制台确认版本控制未开启后重试`
            );
          const updateMode =
            settings.provider === "oss" || remote.supportsAppendObject === true
              ? "oss-append-log"
              : "if-match-object";
          if (
            updateMode === "if-match-object" &&
            remote.supportsPutIfMatch !== true
          )
            throw new Error(
              "当前存储不支持原子条件写（If-Match），拒绝创建无法安全并发改密的 2SKD 仓库"
            );
          const { draft, reused } = await prepareVaultV2Draft({
            state: this.state,
            password,
            updateMode,
            deviceId: await this.state.deviceId(),
            targetKey: ossTargetKey(settings),
          });
          const confirmed = await this.confirmV2RecoveryCard({
            title: "备份 2SKD 恢复卡后再创建仓库",
            vaultId: draft.vaultId,
            genesisSha256: await sha256(utf8(draft.genesisJson)),
            secretKey: draft.secretKeyEncoded,
            recoveryKey: draft.recoveryKeyEncoded,
          });
          checkAbort(signal);
          if (!confirmed) {
            if (!reused) await this.state.clearV2InitDraft();
            throw new Error(
              reused
                ? "已取消本次确认，未写入新创世（保留原待确认草稿与 Secret Key 供重试确认）"
                : "已取消创建 2SKD 仓库，未向远端写入任何数据"
            );
          }
          const out = await commitPreparedVaultV2({
            remote,
            state: this.state,
            password,
            signal,
          });
          session = out.session;
          unlockedV2UpdateMode = updateMode;
        }
        checkAbort(signal);
        if (existing && session.vaultId !== existing)
          throw new Error("仓库标识不一致");
        if (settings.provider === "oss") {
          const probe = await this.probeOssVersioning(
            remote,
            credentials,
            signal
          );
          versioning = probe?.state ?? "unknown";
          if (versioning === "unknown") {
            if (probe?.failure && probe.failure !== "permission-denied")
              throw new Error(
                bucketVersioningFailureMessage(
                  probe.failure,
                  probe.httpStatus,
                  probe.errorCode
                )
              );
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
          writeBlock = writeBlock ?? ossReadOnlyReason(versioning);
        unlockedVersioning = versioning;
        const enablePatch: SettingsCommitPatch = {};
        for (const key of connectionOnlyKeys) {
          (enablePatch as Record<string, unknown>)[key] = settings[key];
        }
        if (options?.importedFields) {
          for (const key of options.importedFields) {
            if (key === "configScopeConsent") continue;
            (enablePatch as Record<string, unknown>)[key] = settings[key];
          }
        }
        if (options?.confirmedConfigScopeConsent) {
          const parsedConsent = parseConfigScopeConsent(
            options.confirmedConfigScopeConsent
          );
          if (parsedConsent) enablePatch.configScopeConsent = parsedConsent;
        }
        await this.commitSettingsPatchLocked({
          patch: enablePatch,
          credentials,
          skipVerify: true,
          applyScopeEffects: true,
          fromImport,
          signal,
        });
        checkAbort(signal);
        await this.state.setCredentials(credentials);
        checkAbort(signal);
        await this.state.commit({ vaultId: session.vaultId });
        checkAbort(signal);
        const mode = await this.state.setKeys(session.keys);
        await this.state.setProtocolVersion(session.protocolVersion ?? 1);
        if (signal.aborted) {
          await this.state.lock();
          checkAbort(signal);
        }
        if (mode === "memory") new Notice("当前设备需在重启后重新解锁");
        unlocked = session;
      }, owner);
      checkAbort(owner.signal);
      this.sessionIntegrityError = undefined;
      this.ossVersioningState = unlockedVersioning;
      this.v2UpdateMode = unlockedV2UpdateMode;
      this.ossPending = undefined;
      if (unlocked) {
        this.assertEpochOwnerLive(
          owner,
          enableGen,
          enablePrePin && (enablePrePin.epoch ?? 1) !== (unlocked.epoch ?? 1)
            ? true
            : false
        );
        if (unlocked.epochId !== undefined)
          await this.enterEpochAfterAuth({
            remote,
            session: unlocked,
            preAuthEvidence: enablePreEvidence,
            preAuthPin: enablePrePin,
            password,
            ...(writeBlock ? { writeBlockReason: writeBlock } : {}),
          });
        else
          await this.start(remote, unlocked, owner.signal, () =>
            this.assertEpochOwnerLive(owner, enableGen)
          );
      }
    } catch (err) {
      const c = classifyError(err);
      if (c.code !== "aborted") {
        const rawStatus = (err as { status?: unknown } | null)?.status;
        this.recordDiagnostic({
          kind: "sync-fail",
          stage: "unlock",
          provider: settings.provider,
          errorCode: c.code,
          ...(typeof rawStatus === "number" &&
          Number.isInteger(rawStatus) &&
          rawStatus >= 100 &&
          rawStatus <= 599
            ? { httpStatus: rawStatus }
            : {}),
        });
      }
      throw err;
    } finally {
      this.enabling = false;
      this.releaseManual(owner);
      this.notifyEpochSweepStatus();
    }
  }
  async lock() {
    this.blameRefreshToken++;
    const cm = this.activeEditorCm();
    if (cm) dispatchBlameData(cm, null);
    this.lockGeneration++;
    this.settingsGeneration = (this.settingsGeneration ?? 0) + 1;
    this.locked = true;
    this.explicitUserLock = true;
    this.closeActiveSecretModals();
    clearV2ReadCache(this.engine?.remote);
    clearVerifiedEpochBindingCache();
    this.manual?.abort();
    const clearingSecrets = this.state.lock();
    await this.pause();
    await clearingSecrets;
    this.ossVersioningState = undefined;
    this.v2UpdateMode = undefined;
    this.sessionIntegrityError = undefined;
    this.loggedWriteBlock = undefined;
    this.unreadyEpochSession = undefined;
    this.unreadyEpochRemote = undefined;
    this.syncingText = undefined;
    this.currentProgress = undefined;
    this.notifyEpochSweepStatus();
    this.lastTransferProgress = undefined;
    if (this.pauseResumeTimer !== undefined) {
      clearTimeout(this.pauseResumeTimer);
      this.pauseResumeTimer = undefined;
    }
    this.pendingTimedResume = false;
    this.pausedUntilMs = undefined;
    this.pausedByUser = false;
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
    let owner: AbortController | undefined;
    try {
      if (this.disposed) return;
      if (this.manual) throw new Error("操作进行中，请稍后再试");
      const resetGen = this.lockGeneration;
      await this.state.assertResettable({ allowRetained: true });
      if (this.disposed || this.lockGeneration !== resetGen) return;
      const vaultId = await this.state.getVaultId();
      const keys = await this.state.getKeys();
      if (this.disposed || this.lockGeneration !== resetGen) return;
      if (!vaultId || !keys) throw new Error("请先解锁同步仓库");
      const remote = this.store();
      const prevSession = this.engine?.session;
      const protocolVersion =
        prevSession?.protocolVersion ??
        ((await this.state.getProtocolVersion()) === 2 ? 2 : 1);
      await this.pause();
      if (this.disposed || this.lockGeneration !== resetGen) return;
      if (this.manual) throw new Error("操作进行中，请稍后再试");
      owner = new AbortController();
      this.manual = owner;
      this.locked = true;
      this.renderStatus();
      const assertOwner = () => {
        if (!owner || !this.isCurrentOwner(owner, resetGen)) {
          throw new DOMException("Aborted", "AbortError");
        }
      };
      await this.exclusive(async (signal) => {
        assertOwner();
        // 2. Verify using the real full VaultSession (including E2+ epoch fields), never a stripped stub.
        let verifySession: VaultSession = prevSession ?? {
          vaultId,
          keys,
          protocolVersion,
        };
        if (protocolVersion === 2 && !prevSession?.epochId) {
          const st = await verifyV2WithCachedKeys({
            remote,
            state: this.state,
            keys,
            signal,
          });
          assertOwner();
          if (st.vaultId !== vaultId) throw new Error("仓库标识不一致");
          const authKey = await this.state.getV2AuthKey();
          assertOwner();
          this.v2UpdateMode = st.updateMode;
          verifySession = {
            vaultId,
            keys,
            protocolVersion: 2,
            ...(authKey ? { authKey } : {}),
            keyVersion: st.keyVersion,
            epoch: st.epoch ?? 1,
            ...(st.epochId !== undefined
              ? {
                  epochId: st.epochId,
                  ...(st.rootRecordKey
                    ? { rootRecordKey: st.rootRecordKey }
                    : {}),
                  ...(st.rootRecordSha256
                    ? { rootRecordSha256: st.rootRecordSha256 }
                    : {}),
                }
              : {}),
          };
        }
        await this.verifySessionIntegrity(signal, {
          remote,
          session: verifySession,
        });
        assertOwner();
        await this.state.resetSyncIndex();
      }, owner);
      assertOwner();
      await this.disk.load();
      assertOwner();
      this.devices.clear();
      this.lastSync = undefined;
      this.lastProfileAt = 0;
      this.issue = undefined;
      let restartSession: VaultSession = { vaultId, keys, protocolVersion };
      if (protocolVersion === 2) {
        const st = await verifyV2WithCachedKeys({
          remote,
          state: this.state,
          keys,
          signal: owner.signal,
        });
        assertOwner();
        if (st.vaultId !== vaultId) throw new Error("仓库标识不一致");
        const authKey = await this.state.getV2AuthKey();
        assertOwner();
        this.v2UpdateMode = st.updateMode;
        restartSession = {
          keys,
          vaultId,
          protocolVersion: 2,
          ...(authKey ? { authKey } : {}),
          keyVersion: st.keyVersion,
          epoch: st.epoch ?? 1,
          ...(st.epochId !== undefined
            ? {
                epochId: st.epochId,
                ...(st.rootRecordKey
                  ? { rootRecordKey: st.rootRecordKey }
                  : {}),
                ...(st.rootRecordSha256
                  ? { rootRecordSha256: st.rootRecordSha256 }
                  : {}),
              }
            : {}),
        };
        if (restartSession.epochId !== undefined) {
          const ready = await getEpochReadyForSync(this.state);
          const joinM = await getEpochJoinMarker(this.state);
          const freshM = await getEpochFreshInitMarker(this.state);
          assertOwner();
          if (!isReadyForSession(ready, restartSession) || joinM || freshM) {
            this.locked = true;
            this.explicitUserLock = false;
            this.unreadyEpochSession = restartSession;
            this.unreadyEpochRemote = remote;
            this.renderStatus();
            new Notice(
              "本机新纪元尚未完成加入对账或空库初始化，请完成恢复后再同步",
              10000
            );
            return;
          }
        }
      }
      await this.start(remote, restartSession, owner.signal, assertOwner);
      if (!this.isCurrentOwner(owner, resetGen)) return;
      this.recordLog({
        level: "warn",
        summary: "已重置本机同步索引并重新对齐远端",
      });
      new Notice("本机同步索引已重置，本地笔记未改动；正在重新对齐远端");
    } catch (err) {
      if (owner && err instanceof DOMException && err.name === "AbortError") {
        this.renderStatus();
        return;
      }
      if (!owner || this.manual === owner) {
        this.locked = !this.engine;
      }
      this.renderStatus();
      new Notice(`重置本机同步索引失败：${actionError(err)}`);
    } finally {
      if (owner) this.releaseManual(owner);
    }
  };
  unbindRemote = async () => {
    try {
      if (this.manual) throw new Error("操作进行中，请稍后再试");
      await this.state.assertResettable();
      if ((await this.state.outbox()).length)
        throw new Error(
          "仍有未上传的 Outbox 变更，请完成同步（或先离线备份本地笔记）后再解绑"
        );
      await this.pause();
      this.locked = true;
      this.settingsGeneration++;
      this.explicitUserLock = true;
      this.closeActiveSecretModals();
      clearV2ReadCache(this.engine?.remote);
      clearVerifiedEpochBindingCache();
      this.renderStatus();
      await this.exclusive(async () => {
        await this.state.unbindRemote();
        await this.state.setCredentials(null);
      });
      await this.commitSettingsPatchLocked({
        replaceAll: publicSettings({}),
        credentials: { accessKeyId: "", secretAccessKey: "" },
        skipVerify: true,
        applyScopeEffects: true,
      });
      await this.disk.load();
      this.log.clear();
      this.diagLog.clear();
      this.devices.clear();
      this.lastSync = undefined;
      this.lastProfileAt = 0;
      this.issue = undefined;
      this.ossVersioningState = undefined;
      this.v2UpdateMode = undefined;
      this.sessionIntegrityError = undefined;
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
    if (this.pauseResumeTimer !== undefined) {
      clearTimeout(this.pauseResumeTimer);
      this.pauseResumeTimer = undefined;
    }
    this.pendingTimedResume = false;
    this.pausedUntilMs = undefined;
    this.closeActiveSecretModals();
    clearV2ReadCache(this.engine?.remote);
    clearVerifiedEpochBindingCache();
    closeBlamePopover();
    this.blameRefreshToken++;
    const cm = this.activeEditorCm();
    if (cm) dispatchBlameData(cm, null);
    this.lockGeneration++;
    this.settingsGeneration++;
    this.locked = true;
    this.explicitUserLock = true;
    this.disposed = true;
    this.statusListeners.clear();
    this.epochSweepListeners.clear();
    this.manual?.abort();
    await this.pause();
    await this.logPersist;
    this.state.close();
  }
  private async restart(engine: SyncEngine) {
    if (this.disposed || this.locked || this.engine) return;
    try {
      await this.verifySessionIntegrity(
        undefined,
        { remote: engine.remote, session: engine.session },
        engine
      );
    } catch (err) {
      if (!this.disposed) new Notice(message(err), 8000);
      return;
    }
    if (this.disposed || this.locked || this.engine) return;
    await this.start(engine.remote, engine.session);
  }
  private bulkPaused = false;
  sync() {
    this.bulkPaused = false;
    this.pausedByUser = false;
    if (!this.scheduler) {
      new Notice(
        this.locked
          ? this.issue?.code === "missing-credentials"
            ? "未读取到存储凭据，请在设置中重新填写或解锁"
            : "请先在无感同步设置中解锁"
          : "同步尚未就绪，请稍后再试"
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
    const isV2 = engine.session.protocolVersion === 2;
    const targetKeyAtSubmit = ossTargetKey(this.settings);
    new Prompt(
      this.plugin.app,
      "修改同步口令",
      isV2
        ? [
            "旧口令",
            "新口令",
            "确认新口令",
            {
              label: "Secret Key（本机已保存可留空）",
              placeholder: "WGN1-…（本机已保存可留空）",
              optional: true,
            },
          ]
        : ["旧口令", "新口令", "确认新口令"],
      async ([old, next, again, secretKey]) => {
        if (next !== again) throw new Error("两次口令不一致");
        if (engine !== this.engine) throw new Error("请重新解锁");
        engine.assertWritable();
        if (isV2)
          await this.assertV2KeyWritePreconditions(engine, targetKeyAtSubmit);
        const skOpt = secretKey?.trim()
          ? { secretKeyText: secretKey.trim() }
          : {};
        await this.pause();
        try {
          await this.exclusive(async (signal) => {
            if (isV2) {
              const ossWriteAuth = await this.assertV2KeyWritePreconditions(
                engine,
                targetKeyAtSubmit,
                signal,
                { paused: true }
              );
              await changeVaultPasswordV2({
                remote: engine.remote,
                state: this.state,
                password: old,
                newPassword: next,
                ...skOpt,
                updatedByDeviceId: engine.deviceId,
                expectedVaultId: engine.session.vaultId,
                ossWriteAuth,
                expectedTargetKey: targetKeyAtSubmit,
                signal,
              });
            } else {
              await changeVaultPassword(
                engine.remote,
                engine.session,
                old,
                next,
                signal,
                engine.deviceId
              );
            }
            this.recordLog({ level: "info", summary: "同步口令已修改" });
            new Notice("同步口令已修改");
          });
        } finally {
          await this.restart(engine);
        }
      },
      isV2
        ? "2SKD 改密会递增密钥版本并重新生成「口令 + Secret Key」包裹，Recovery Key 保持不变。若 Secret Key 未泄露，单纯旧口令泄露随之失效；但本操作不更换数据主密钥，也不撤销已泄密的 Secret Key、Recovery Key 或已解锁设备（历史日志仍保留旧包裹）。改密超时请勿立即换另一新口令重试。"
        : "改密只更换主密钥的包裹口令，不轮换主密钥，也不撤销知道旧口令者的解密能力（OSS 改密日志会永久保留历史包裹记录）。如需撤销访问请重建仓库。"
    ).open();
  };
  canUpgradeToV2 = () =>
    !this.disposed &&
    !this.locked &&
    this.engine?.session.protocolVersion === 1 &&
    (this.engine.remote.supportsPutIfMatch === true ||
      this.settings.provider === "oss");
  upgradeToV2 = () => {
    const engine = this.engine;
    const settings = this.settings;
    if (!engine || this.locked || this.disposed) {
      new Notice("请先解锁当前 v1 仓库后再执行升级");
      return;
    }
    if (engine.session.protocolVersion !== 1) {
      new Notice("当前仓库已经是 2SKD（v2），无需升级");
      return;
    }
    if (this.manual) {
      new Notice("操作进行中，请稍后再试");
      return;
    }
    const remote = engine.remote;
    const updateMode =
      settings.provider === "oss" || remote.supportsAppendObject === true
        ? "oss-append-log"
        : "if-match-object";
    if (
      updateMode === "if-match-object" &&
      remote.supportsPutIfMatch !== true
    ) {
      new Notice(
        "当前存储不支持原子条件写（If-Match），无法原地安全升级为 2SKD（v2）",
        8000
      );
      return;
    }
    new Prompt(
      this.plugin.app,
      "升级老库到 2SKD（v2）",
      ["当前仓库口令"],
      async ([password]) => {
        if (this.manual) throw new Error("操作进行中，请稍后再试");
        const owner = new AbortController();
        const upgradeGen = this.lockGeneration;
        this.manual = owner;
        let upgraded = false;
        let paused = false;
        try {
          if (settings.provider === "oss") {
            const probe = await this.probeOssVersioning(
              remote,
              this.credentials,
              owner.signal
            );
            const versioning = probe?.state ?? "unknown";
            if (versioning !== "disabled") {
              const detail = probe?.failure
                ? bucketVersioningFailureMessage(
                    probe.failure,
                    probe.httpStatus,
                    probe.errorCode
                  )
                : `当前为 ${versioning}`;
              throw new Error(
                `升级到 2SKD 仓库要求 OSS 桶版本控制明确未开启（disabled），${detail}`
              );
            }
          }
          const { draft, reused } = await prepareV1ToV2UpgradeDraft({
            remote,
            state: this.state,
            password,
            updateMode,
            deviceId: await this.state.deviceId(),
            targetKey: ossTargetKey(settings),
            signal: owner.signal,
          });
          const confirmed = await this.confirmV2RecoveryCard({
            title: "备份 2SKD 恢复卡后再升级老库",
            vaultId: draft.vaultId,
            genesisSha256: await sha256(utf8(draft.genesisJson)),
            secretKey: draft.secretKeyEncoded,
            recoveryKey: draft.recoveryKeyEncoded,
          });
          checkAbort(owner.signal);
          if (!confirmed) {
            if (!reused) await this.state.clearV2InitDraft();
            throw new Error(
              reused
                ? "已取消本次确认，未写入 vault-v2.json（保留原升级草稿与 Secret Key 供重试）"
                : "已取消升级，未向远端写入任何数据"
            );
          }
          await this.pause();
          paused = true;
          checkAbort(owner.signal);
          let nextSession: VaultSession | undefined;
          await this.exclusive(async (signal) => {
            const out = await commitPreparedV1ToV2Upgrade({
              remote,
              state: this.state,
              password,
              signal,
            });
            upgraded = true;
            nextSession = out.session;
            this.v2UpdateMode = out.effective.updateMode;
            await this.state.setKeys(out.session.keys);
            await this.state.setProtocolVersion(2);
          }, owner);
          if (
            nextSession &&
            !owner.signal.aborted &&
            !this.disposed &&
            this.lockGeneration === upgradeGen
          ) {
            await this.start(remote, nextSession, owner.signal, () =>
              this.assertEpochOwnerLive(owner, upgradeGen)
            );
            this.recordLog({
              level: "info",
              summary:
                "已原地升级为 2SKD（v2）仓库；其他设备请使用原口令 + 新恢复卡 Secret Key 接入",
            });
            new Notice(
              "已成功升级为 2SKD（v2）仓库！其他设备请使用原口令 + 新恢复卡的 Secret Key 解锁接入。",
              10000
            );
            this.renderStatus();
          }
        } finally {
          this.releaseManual(owner);
          if (paused && !upgraded && this.engine === engine && !this.disposed) {
            await this.restart(engine);
          }
        }
      },
      "原地升级会保留全部笔记、附件与本地同步状态，无需重传数据，也不删除云端原有对象（vault.json 保留作指纹锚点）。升级后旧版 v1 客户端将无法继续写入，请妥善保存即将生成的恢复卡与 Secret Key。"
    ).open();
  };
  recoverPasswordV2 = () => {
    const settings = this.settings;
    const engine = this.engine;
    if (!settings.endpoint) {
      new Notice("请先在设置中配置远端存储连接");
      return;
    }
    if (engine && engine.session.protocolVersion !== 2) {
      new Notice("当前会话不是 2SKD 仓库，无法使用 2SKD 口令恢复");
      return;
    }
    if (this.manual) {
      new Notice("操作进行中，请稍后再试");
      return;
    }
    const remote: RemoteStore = engine?.remote ?? this.store();
    const targetKey = ossTargetKey(settings);
    new Prompt(
      this.plugin.app,
      "忘记口令恢复（2SKD）",
      [
        "Recovery Key（WGR1-…）",
        "新口令",
        "确认新口令",
        {
          label: "Secret Key（本机已保存可留空）",
          placeholder: "WGN1-…（本机已保存可留空）",
          optional: true,
        },
      ],
      async ([rk, next, again, secretKey]) => {
        if (this.manual) throw new Error("操作进行中，请稍后再试");
        const owner = new AbortController();
        this.manual = owner;
        const skOpt = secretKey?.trim()
          ? { secretKeyText: secretKey.trim() }
          : {};
        let remoteCommitted = false;
        try {
          if (next !== again) throw new Error("两次口令不一致");
          const boundVaultId = await this.state.getVaultId();
          const pin = await this.state.getV2VaultPin();
          checkAbort(owner.signal);
          const expectedVaultId =
            boundVaultId ?? pin?.vaultId ?? engine?.session.vaultId;
          if (!expectedVaultId)
            throw new Error(
              "本机尚未绑定 2SKD 仓库标识（缺少持久化 vaultId/钉扎信息），拒绝执行恢复"
            );
          if (boundVaultId && pin && boundVaultId !== pin.vaultId)
            throw new Error("本机绑定仓库与钉扎仓库不一致，拒绝口令恢复");
          await this.assertV2RecoveryWritePreconditions(
            remote,
            targetKey,
            expectedVaultId,
            owner.signal
          );
          await this.pause();
          let nextSession: VaultSession | undefined;
          let nextEffectiveUpdateMode:
            | "oss-append-log"
            | "if-match-object"
            | undefined;
          await this.exclusive(async (signal) => {
            const ossWriteAuth = await this.assertV2RecoveryWritePreconditions(
              remote,
              targetKey,
              expectedVaultId,
              signal
            );
            const out = await recoverPasswordV2Vault({
              remote,
              state: this.state,
              recoveryKeyText: rk.trim(),
              newPassword: next,
              ...skOpt,
              expectedVaultId,
              expectedTargetKey: targetKey,
              ...(engine?.deviceId
                ? { updatedByDeviceId: engine.deviceId }
                : {}),
              ossWriteAuth,
              signal,
            });
            remoteCommitted = true;
            checkAbort(signal);
            nextSession = out.session;
            nextEffectiveUpdateMode = out.effective.updateMode;
            await this.state.setKeys(out.session.keys);
            checkAbort(signal);
            await this.state.commit({ vaultId: out.session.vaultId });
          }, owner);
          const cancelledMsg = remoteCommitted
            ? "口令已在远端重置，但恢复期间发生锁定或关闭，未自动启动同步；请用新口令解锁"
            : "恢复已取消，未写入远端";
          if (owner.signal.aborted || this.disposed || this.manual !== owner)
            throw new Error(cancelledMsg);
          if (!nextSession) throw new Error("恢复会话未生成");
          let holdLockedForUnknown = false;
          let holdLockedVersioningFailure: string | undefined;
          let recoveredVersioning: BucketVersioning | undefined;
          if (settings.provider === "oss") {
            const probe = await this.probeOssVersioning(
              remote,
              this.credentials,
              owner.signal
            );
            const versioning: BucketVersioning = probe?.state ?? "unknown";
            recoveredVersioning = versioning;
            if (versioning === "unknown") {
              if (probe?.failure && probe.failure !== "permission-denied")
                holdLockedVersioningFailure = bucketVersioningFailureMessage(
                  probe.failure,
                  probe.httpStatus,
                  probe.errorCode
                );
              else {
                const ack = await this.state.getOssUnknownVersioningAck();
                if (!ack || ack.target !== targetKey)
                  holdLockedForUnknown = true;
              }
            }
          }
          if (owner.signal.aborted || this.disposed || this.manual !== owner)
            throw new Error(cancelledMsg);
          if (holdLockedVersioningFailure) {
            this.locked = true;
            this.explicitUserLock = true;
            await this.state.lock();
            throw new Error(
              `口令已在远端重置（新口令已生效），但${holdLockedVersioningFailure}，已保持锁定、未启动任何云端写入；请处理后用新口令解锁`
            );
          }
          if (holdLockedForUnknown) {
            this.locked = true;
            this.explicitUserLock = true;
            await this.state.lock();
            throw new Error(
              "口令已在远端重置（新口令已生效），但桶版本控制无法核实（unknown）且本目标无既有风险授权，已保持锁定、未启动任何云端写入；请核对版本控制或授权风险后用新口令解锁"
            );
          }
          this.sessionIntegrityError = undefined;
          this.ossVersioningState = recoveredVersioning;
          this.v2UpdateMode = nextEffectiveUpdateMode;
          this.recordLog({
            level: "info",
            summary: "已通过 Recovery Key 重置同步口令",
          });
          await this.start(remote, nextSession, owner.signal);
          new Notice("已重置同步口令并开始同步");
        } catch (err) {
          const text = remoteCommitted
            ? `远端口令已重置，但未自动启动会话：${actionError(err)}。请用新口令手动解锁。`
            : `恢复未完成：${actionError(err)}。若你之前已解锁但重置失败，请用原口令重新解锁。`;
          new Notice(text, 10000);
          throw err;
        } finally {
          this.releaseManual(owner);
        }
      },
      "恢复会用 Recovery Key + Secret Key 重置口令并递增密钥版本（不更换数据主密钥，其他已解锁设备仍可继续同步）。若恢复结果不确定，请保留新旧口令与恢复卡并稍后重新解锁核实。"
    ).open();
  };
  rotateRecoveryKeyV2 = () => {
    const engine = this.engine;
    if (engine?.session.protocolVersion !== 2) {
      new Notice("请先解锁一个 2SKD 仓库");
      return;
    }
    if (engine.writeBlockedReason) {
      new Notice(engine.writeBlockedReason);
      return;
    }
    const targetKey = ossTargetKey(this.settings);
    new Prompt(
      this.plugin.app,
      "轮换恢复密钥（Recovery Key）",
      [
        "当前同步口令",
        {
          label: "Secret Key（本机已保存可留空）",
          placeholder: "WGN1-…（本机已保存可留空）",
          optional: true,
        },
      ],
      async ([old, secretKey]) => {
        const pin = await this.state.getV2VaultPin();
        const localSk = pin ? await this.state.getV2SecretKey(pin) : undefined;
        const skText = secretKey?.trim() || localSk || undefined;
        if (!skText)
          throw new Error("本机未保存 Secret Key，请在输入框中填写后再轮换");
        const nextRaw = random(32);
        const nextEncoded = await formatRecoveryKey(nextRaw);
        const confirmed = await this.confirmV2RecoveryCard({
          title: "备份新恢复密钥后再提交轮换",
          vaultId: engine.session.vaultId,
          genesisSha256: pin?.genesisSha256 ?? "",
          secretKey: skText,
          recoveryKey: nextEncoded,
        });
        if (!confirmed) {
          new Notice("已取消轮换，远端密钥未改动");
          return;
        }
        await this.assertV2KeyWritePreconditions(engine, targetKey);
        await this.pause();
        try {
          await this.exclusive(async (signal) => {
            const ossWriteAuth = await this.assertV2KeyWritePreconditions(
              engine,
              targetKey,
              signal,
              { paused: true }
            );
            await rotateRecoveryKeyV2Vault({
              remote: engine.remote,
              state: this.state,
              password: old,
              secretKeyText: skText,
              newRecoveryKeyRaw: nextRaw,
              updatedByDeviceId: engine.deviceId,
              expectedVaultId: engine.session.vaultId,
              ossWriteAuth,
              expectedTargetKey: targetKey,
              signal,
            });
            this.recordLog({
              level: "info",
              summary: "2SKD 恢复密钥已轮换",
            });
            new Notice(
              "轮换已写入本纪元最新恢复包裹（不撤销旧 Recovery Key 对历史数据主密钥的解密能力）；本纪元创世与本纪元包裹恢复当前纪元密钥材料（E2 创世包裹对应其原纪元主密钥材料），跨纪元历史主密钥包裹只对应原纪元；请离线备份新 Recovery Key"
            );
          });
        } finally {
          await this.restart(engine);
        }
      },
      "轮换前会先展示新生成的 Recovery Key，请确认已离线备份再点确认；确认后才会写入远端。若提交结果超时未知，请保留新 Recovery Key 并先重新解锁核实，切勿盲目重试。"
    ).open();
  };
  private makeEpochRunTask(args: {
    remote: RemoteStore;
    session: () => VaultSession | null;
    shouldAutoStart: () => boolean;
  }) {
    const taskLockGen = this.lockGeneration;
    const assertWizardLive = () => {
      if (this.disposed || this.lockGeneration !== taskLockGen)
        throw new Error(
          "向导已过期（会话已锁定、重置或被取代），请关闭后重新打开"
        );
    };
    return async <T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> => {
      assertWizardLive();
      if (this.manual) throw new Error("操作进行中，请稍后再试");
      const owner = new AbortController();
      this.manual = owner;
      const scheduler = this.scheduler;
      this.scheduler = undefined;
      let box: { value: T } | undefined;
      try {
        await scheduler?.stop();
        assertWizardLive();
        await withLock(this.appId, this.state, owner, async (sig) => {
          assertWizardLive();
          box = { value: await fn(sig) };
        });
        if (!box) throw new Error("任务未返回结果");
        return box.value;
      } finally {
        try {
          const s = args.session();
          if (
            args.shouldAutoStart() &&
            !owner.signal.aborted &&
            !this.disposed &&
            !this.locked &&
            !this.explicitUserLock &&
            this.lockGeneration === taskLockGen &&
            !this.scheduler &&
            s
          ) {
            await this.start(args.remote, s, owner.signal, () => {
              if (
                this.disposed ||
                owner.signal.aborted ||
                this.lockGeneration !== taskLockGen ||
                this.manual !== owner
              )
                throw new Error("自动恢复同步启动已被锁定或新操作取代");
            }).catch((err) => {
              if (!this.disposed)
                new Notice(`恢复同步调度失败：${message(err)}`, 8000);
            });
          }
        } finally {
          this.releaseManual(owner);
        }
      }
    };
  }

  private assertEpochOwnerLive(
    owner: AbortController,
    gen: number,
    _crossPin = false
  ) {
    if (
      owner.signal.aborted ||
      this.disposed ||
      this.lockGeneration !== gen ||
      this.manual !== owner
    )
      throw new Error("纪元认证/交接已被锁定、取消或新会话取代");
  }

  private async runOwnedEpochHandoff<T>(
    work: (
      owner: AbortController,
      gen: number,
      assertLive: () => void
    ) => Promise<T>,
    existingOwner?: AbortController
  ): Promise<T> {
    const prevManual = this.manual;
    const owner = existingOwner ?? prevManual ?? new AbortController();
    const gen = this.lockGeneration;
    const assertLive = () => this.assertEpochOwnerLive(owner, gen);
    if (!this.manual) this.manual = owner;
    if (this.manual !== owner)
      throw new Error("当前已有其他操作持有 owner，拒绝并发纪元交接");
    try {
      assertLive();
      return await work(owner, gen, assertLive);
    } finally {
      if (!prevManual) this.releaseManual(owner);
    }
  }

  private async startEpochSession(
    remote: RemoteStore,
    session: VaultSession,
    existingOwner?: AbortController
  ) {
    await this.runOwnedEpochHandoff(async (owner, _gen, assertLive) => {
      await this.state.setKeys(session.keys);
      await this.state.commit({ vaultId: session.vaultId });
      assertLive();
      await assertEpochReadyForSession(this.state, session);
      assertLive();
      await this.start(remote, session, owner.signal, assertLive);
    }, existingOwner);
  }

  private async trustedDiskScan(): Promise<{
    trusted: boolean;
    files: { path: string; size: number; mtimeMs: number }[];
  }> {
    try {
      await this.disk.refreshHidden();
      if (!this.disk.hiddenStatus().trusted)
        return { trusted: false, files: [] };
      return { trusted: true, files: this.disk.list() };
    } catch {
      return { trusted: false, files: [] };
    }
  }

  private async c7LocalScanAndSync(
    e: SyncEngine,
    signal?: AbortSignal,
    preserveSoftLimit = false
  ): Promise<boolean> {
    try {
      checkAbort(signal);
      const s = await this.trustedDiskScan();
      if (!s.trusted) return false;
      const adm = await readAdmission(
        { remote: e.remote, state: this.state, session: e.session },
        { ...(signal ? { signal } : {}) }
      );
      const nearSoftLimit = isNearAdmissionSoftLimitState(adm.state);
      await assertLocalC7Clean(this.state, {
        remote: e.remote,
        session: e.session,
        ...(signal ? { signal } : {}),
      });
      if (Object.keys(await this.state.getScopeSkipped()).length > 0)
        return false;
      const diskFiles = s.files.filter((f) => !this.disk.ignored?.(f.path));
      const diskPaths = new Set(diskFiles.map((f) => f.path));
      const trackedPaths = [...e.state.files.keys()].filter(
        (p) => !this.disk.ignored?.(p)
      );
      if (preserveSoftLimit && nearSoftLimit) {
        const emptySha = await sha256(new Uint8Array(0));
        const entries: CapacityPreservedEdit[] = [];
        for (const p of trackedPaths) {
          checkAbort(signal);
          const row = e.state.files.get(p);
          if (!row) return false;
          const d = await e.disk.read?.(p);
          if (!d) {
            entries.push({
              path: p,
              priorBlob: row.blob,
              priorMtimeMs: row.mtimeMs,
              priorLastCommit: { ...row.lastCommit },
              deleted: true,
              localPlainSha256: emptySha,
              localBytesBase64: "",
              localSize: 0,
              localMtimeMs: Date.now(),
            });
            continue;
          }
          const sha = await sha256(d.data);
          if (sha === row.blob.plainSha256) continue;
          entries.push({
            path: p,
            priorBlob: row.blob,
            priorMtimeMs: row.mtimeMs,
            priorLastCommit: { ...row.lastCommit },
            localPlainSha256: sha,
            localBytesBase64: encodeBytesBase64(d.data),
            localSize: d.data.length,
            localMtimeMs: d.mtimeMs,
          });
        }
        for (const f of diskFiles) {
          checkAbort(signal);
          if (e.state.files.has(f.path)) continue;
          const d = await e.disk.read?.(f.path);
          if (!d) return false;
          const sha = await sha256(d.data);
          entries.push({
            path: f.path,
            localPlainSha256: sha,
            localBytesBase64: encodeBytesBase64(d.data),
            localSize: d.data.length,
            localMtimeMs: d.mtimeMs,
          });
        }
        const existingRaw = await this.state.getMeta<unknown>(
          CAPACITY_C7_PRESERVE_META_KEY
        );
        const existing =
          isCapacityPreserveRecord(existingRaw) &&
          existingRaw.vaultId === e.session.vaultId &&
          existingRaw.sourceEpoch === (e.session.epoch ?? 1) &&
          existingRaw.sourceEpochId === (e.session.epochId ?? null)
            ? existingRaw
            : undefined;
        await this.state.commit({
          metaPut: {
            [CAPACITY_C7_PRESERVE_META_KEY]: {
              version: 2,
              recordedAtMs: Date.now(),
              admissionLastOffset: adm.state.lastOffset,
              vaultId: e.session.vaultId,
              sourceEpoch: e.session.epoch ?? 1,
              sourceEpochId: e.session.epochId ?? null,
              ...(e.session.rootRecordSha256
                ? { sourceRootRecordSha256: e.session.rootRecordSha256 }
                : {}),
              ...(existing?.targetEpoch !== undefined
                ? { targetEpoch: existing.targetEpoch }
                : {}),
              ...(existing?.targetEpochId !== undefined
                ? { targetEpochId: existing.targetEpochId }
                : {}),
              ...(existing?.rotationId !== undefined
                ? { rotationId: existing.rotationId }
                : {}),
              ...(existing?.frozenAdmissionFrontier !== undefined
                ? {
                    frozenAdmissionFrontier: {
                      ...existing.frozenAdmissionFrontier,
                    },
                  }
                : {}),
              ...(existing?.frozenAdmissionLastOffset !== undefined
                ? {
                    frozenAdmissionLastOffset:
                      existing.frozenAdmissionLastOffset,
                  }
                : {}),
              entries,
            } satisfies CapacityC7PreserveRecord,
          },
        });
        return true;
      }
      if (trackedPaths.length !== diskFiles.length) return false;
      for (const f of diskFiles) {
        checkAbort(signal);
        const row = e.state.files.get(f.path);
        if (!row || !diskPaths.has(f.path)) return false;
        const d = await e.disk.read?.(f.path);
        if (!d || row.blob.plainSha256 !== (await sha256(d.data))) return false;
      }
      return true;
    } catch {
      checkAbort(signal);
      return false;
    }
  }

  private async enterEpochAfterAuth(args: {
    remote: RemoteStore;
    session: VaultSession;
    priorSession?: VaultSession;
    cardSkEncoded?: string;
    password?: string;
    explicitJoin?: boolean;
    preAuthEvidence?: boolean;
    preAuthPin?: { epoch?: number; epochId?: string } | null;
    writeBlockReason?: string;
    existingOwner?: AbortController;
  }): Promise<void> {
    await this.runOwnedEpochHandoff(async (owner, _gen, assertLive) => {
      const { remote, session } = args;
      if (session.epochId === undefined) {
        await this.state.setKeys(session.keys);
        await this.state.commit({ vaultId: session.vaultId });
        assertLive();
        await this.start(remote, session, owner.signal, assertLive);
        return;
      }
      const pinNow = await this.state.getV2VaultPin();
      const prePin = args.preAuthPin !== undefined ? args.preAuthPin : pinNow;
      const priorEvidence =
        (args.preAuthEvidence ?? false) ||
        (await hasLocalEpochStateEvidence(this.state));
      const prePinCross =
        !!prePin &&
        ((prePin.epoch ?? 1) !== (session.epoch ?? 1) ||
          (prePin.epochId ?? undefined) !== session.epochId);
      await this.state.setKeys(session.keys);
      await this.state.commit({ vaultId: session.vaultId });
      assertLive();
      this.explicitUserLock = false;
      this.locked = true;
      this.renderStatus();

      const openJoin = async () => {
        assertLive();
        await this.openEpochJoinForSession(remote, session, {
          ...(args.cardSkEncoded ? { cardSkEncoded: args.cardSkEncoded } : {}),
          ...(args.password ? { password: args.password } : {}),
          ...(args.priorSession ? { priorSession: args.priorSession } : {}),
        });
      };

      const joinMarker = await getEpochJoinMarker(this.state);
      const freshMarker = await getEpochFreshInitMarker(this.state);
      const ready = await getEpochReadyForSync(this.state);
      assertLive();
      if (joinMarker || args.explicitJoin) {
        await openJoin();
        return;
      }
      if (!freshMarker && isReadyForSession(ready, session)) {
        assertLive();
        await this.start(remote, session, owner.signal, assertLive);
        this.unreadyEpochSession = undefined;
        this.unreadyEpochRemote = undefined;
        return;
      }
      const diskScan = await this.trustedDiskScan();
      assertLive();
      const strictlyFresh =
        !priorEvidence &&
        !prePinCross &&
        !(await hasLocalEpochStateEvidence(this.state)) &&
        diskScan.trusted &&
        diskScan.files.length === 0;
      if (!strictlyFresh && !freshMarker) {
        await openJoin();
        new Notice(
          "本机存在旧状态、磁盘笔记或未可信扫描结果，须先完成新纪元加入对账（join）后再同步",
          10000
        );
        return;
      }
      // 严格 fresh 或续跑本机 fresh marker：分阶段初始化根与磁盘核对后才写 ready
      try {
        const freshEngine = await SyncEngine.open(
          remote,
          this.state,
          session,
          this.disk,
          Platform.isMobile
        );
        freshEngine.writeBlockedReason = this.computeWriteBlockReason(
          freshEngine.remote
        );
        assertLive();
        await initFreshEpochDevice({
          engine: freshEngine,
          signal: owner.signal,
          verifyLocalDiskEmpty: async () => {
            const s = await this.trustedDiskScan();
            return s.trusted && s.files.length === 0;
          },
        });
        assertLive();
        await this.start(remote, session, owner.signal, assertLive);
        new Notice("空库初始化已完成根装载与磁盘核对，开始新纪元同步");
      } catch (err) {
        if (err instanceof EpochFreshInitRefusedError) {
          await openJoin();
          new Notice("空库初始化预检未通过，已转入三方加入对账（join）", 10000);
          return;
        }
        throw err;
      }
    }, args.existingOwner);
  }

  private promptEpochPassword(
    title: string,
    desc: string,
    submit: (password: string) => Promise<void>
  ) {
    new Prompt(
      this.plugin.app,
      title,
      ["对应纪元的同步口令", "再次输入口令确认"],
      async ([pw, again]) => {
        if (!pw || pw.length < 8) throw new Error("口令至少 8 位字符");
        if (pw !== again) throw new Error("两次口令输入不一致");
        await submit(pw);
      },
      desc
    ).open();
  }

  openEpochCutover = () => {
    const engine = this.engine;
    if (engine?.session.protocolVersion !== 2) {
      new Notice("请先解锁一个 2SKD 仓库后再进行密钥纪元撤销");
      return;
    }
    if (engine.writeBlockedReason) {
      new Notice(engine.writeBlockedReason);
      return;
    }
    if (this.manual) {
      new Notice("操作进行中，请稍后再试");
      return;
    }
    const remote = engine.remote;
    const origSession: VaultSession = engine.session;
    let currentSession: VaultSession = origSession;
    let handedOffToJoin = false;
    const runTask = this.makeEpochRunTask({
      remote,
      session: () => currentSession,
      shouldAutoStart: () => !handedOffToJoin,
    });
    const modal = new EpochCutoverWizardModal(this.plugin.app, {
      remote,
      state: this.state,
      getSession: () => currentSession,
      runTask,
      verifyLocalClean: (sig, preserve) =>
        this.c7LocalScanAndSync(engine, sig, preserve),
      onActivated: async (nextSession) => {
        handedOffToJoin = true;
        currentSession = nextSession;
        // 去掉 setTimeout 逃逸：直接在当前 runTask owner 内完成密钥落账与 join/启动交接
        await this.enterEpochAfterAuth({
          remote,
          session: nextSession,
          priorSession:
            (origSession.epoch ?? 1) < (nextSession.epoch ?? 2)
              ? origSession
              : undefined,
          existingOwner: this.manual,
        });
      },
    });
    modal.onDidClose = () => {
      if (handedOffToJoin) return;
      if (
        !this.disposed &&
        !this.locked &&
        !this.scheduler &&
        !this.manual &&
        currentSession
      )
        void this.start(remote, currentSession).catch(
          (err) => new Notice(message(err))
        );
    };
    modal.open();
  };

  private async openEpochJoinForSession(
    remote: RemoteStore,
    session: VaultSession,
    opts?: {
      priorSession?: VaultSession;
      cardSkEncoded?: string;
      password?: string;
    },
    onDone?: () => Promise<void>
  ) {
    const joinEngine = await SyncEngine.open(
      remote,
      this.state,
      session,
      this.disk,
      Platform.isMobile
    );
    const runTask = this.makeEpochRunTask({
      remote,
      session: () => session,
      shouldAutoStart: () => false,
    });
    const joinLockGen = this.lockGeneration;
    const modal = new EpochJoinWizardModal(this.plugin.app, {
      engine: joinEngine,
      ...(opts?.password ? { initialPassword: opts.password } : {}),
      ...(opts?.cardSkEncoded
        ? { secretKeyEncodedFromCard: opts.cardSkEncoded }
        : {}),
      ...(opts?.priorSession ? { priorSession: opts.priorSession } : {}),
      derivePriorSession: (input) =>
        derivePriorSessionForJoin({
          remote,
          state: this.state,
          targetSession: session,
          password: input.password,
          ...(input.secretKeyText
            ? { secretKeyText: input.secretKeyText }
            : {}),
          ...(input.recoveryCard ? { recoveryCard: input.recoveryCard } : {}),
          signal: input.signal,
        }),
      runTask,
      onCompleted: async () => {
        if (
          this.explicitUserLock ||
          this.disposed ||
          this.lockGeneration !== joinLockGen
        )
          throw new Error("会话已锁定或已被取代，拒绝启动旧会话，请重新解锁");
        this.unreadyEpochSession = undefined;
        this.unreadyEpochRemote = undefined;
        if (onDone) await onDone();
        else await this.startEpochSession(remote, session);
      },
    });
    modal.open();
  }

  openEpochArchive() {
    new EpochArchiveModal(this.plugin.app, this.state).open();
  }

  openEpochJoin = () => {
    const engine = this.engine;
    if (!engine) {
      if (this.explicitUserLock) {
        new Notice("当前处于锁定状态，请先显式解锁后再发起纪元对账");
        return;
      }
      if (this.unreadyEpochSession && this.unreadyEpochRemote) {
        void this.openEpochJoinForSession(
          this.unreadyEpochRemote,
          this.unreadyEpochSession
        ).catch((err) => new Notice(message(err), 8000));
        return;
      }
      new Notice(
        "请先解锁；若刚完成密钥撤销尚未并入本机数据，也可用「导入纪元恢复卡 → 本机数据对账并入」继续。"
      );
      return;
    }
    if (engine.session.epoch === undefined || engine.session.epoch < 2) {
      new Notice("当前仍处于第 1 纪元，无需执行新纪元加入对账");
      return;
    }
    void this.openEpochJoinForSession(engine.remote, engine.session).catch(
      (err) => new Notice(message(err), 8000)
    );
  };

  importEpochCard = () => {
    new EpochCardImportModal(this.plugin.app, async (cardJson, mode) => {
      const card = parse(EpochRecoveryCardSchema, JSON.parse(cardJson));
      const remote = this.engine?.remote ?? this.store();
      const priorSession = this.engine?.session;
      this.promptEpochPassword(
        mode === "join"
          ? "本机数据并入新纪元"
          : mode === "recover-committing"
            ? "异机续传撤销激活"
            : "用恢复卡解锁纪元",
        "口令为恢复卡对应的新纪元密码；解锁过程可随时通过「锁定」中止，不会删除加密盒。",
        async (password) => {
          this.lockGeneration++;
          await this.runOwnedEpochHandoff(async (owner, _gen, assertLive) => {
            const preAuthPin = await this.state.getV2VaultPin();
            const preAuthEvidence = await hasLocalEpochStateEvidence(
              this.state
            );
            assertLive();
            if (mode === "recover-committing") {
              const out = await recoverCommittingEpoch({
                remote,
                state: this.state,
                password,
                cardJson,
                ...(priorSession ? { oldSession: priorSession } : {}),
                signal: owner.signal,
              });
              assertLive();
              if (!out.activated)
                throw new Error("撤销尚未完成激活，请稍后重试");
              await this.enterEpochAfterAuth({
                remote,
                session: out.session,
                preAuthEvidence,
                preAuthPin,
                password,
                cardSkEncoded: card.secretKeyEncoded,
                ...(priorSession ? { priorSession } : {}),
                existingOwner: owner,
              });
              return;
            }
            const u = await unlockVaultV2({
              remote,
              state: this.state,
              password,
              recoveryCard: cardJson,
              signal: owner.signal,
            });
            assertLive();
            if (u.session.epochId !== card.epochId) {
              new Notice(
                "恢复卡纪元与当前已激活远端纪元不一致，请核对最新恢复卡",
                10000
              );
              return;
            }
            await this.enterEpochAfterAuth({
              remote,
              session: u.session,
              preAuthEvidence,
              preAuthPin,
              password,
              cardSkEncoded: card.secretKeyEncoded,
              explicitJoin: mode === "join",
              ...(priorSession &&
              (priorSession.epoch ?? 1) < (u.session.epoch ?? 1)
                ? { priorSession }
                : {}),
              existingOwner: owner,
            });
          });
        }
      );
    }).open();
  };

  importEncryptedSecretKey = async (
    settings: Settings,
    credentials: Credentials,
    rawText: string,
    password: string
  ) => {
    const remote = this.store(settings, credentials);
    return importSecretKeyFromEncryptedPayload({
      remote,
      rawText,
      password,
    });
  };

  showLocalSecretKey = async () => {
    const startEngine = this.engine;
    if (!startEngine || startEngine.session.protocolVersion !== 2) {
      new Notice("请先解锁 2SKD（v2）仓库后再查看或传输本机 Secret Key");
      return;
    }
    const gen = this.lockGeneration;
    let promptActive = true;
    let handedOff = false;
    let prompt: Prompt | undefined;
    const assertActive = (ctx?: { isActive: () => boolean }) => {
      if (
        !promptActive ||
        handedOff ||
        (ctx && !ctx.isActive()) ||
        this.disposed ||
        this.locked ||
        this.lockGeneration !== gen ||
        this.engine !== startEngine
      ) {
        throw new Error("验证窗口已关闭或会话已变更，已中止展示 Secret Key");
      }
    };
    prompt = new Prompt(
      this.plugin.app,
      "验证当前同步口令",
      ["当前同步口令"],
      async ([password], ctx) => {
        if (!password) throw new Error("请输入当前同步口令");
        assertActive(ctx);
        const st = await verifyV2WithCachedKeys({
          remote: startEngine.remote,
          state: this.state,
          keys: startEngine.session.keys,
        });
        assertActive(ctx);
        if (
          st.vaultId !== startEngine.session.vaultId ||
          (st.epoch ?? 1) !== (startEngine.session.epoch ?? 1) ||
          (st.epochId ?? undefined) !==
            (startEngine.session.epochId ?? undefined) ||
          (st.rootRecordSha256 ?? undefined) !==
            (startEngine.session.rootRecordSha256 ?? undefined)
        ) {
          throw new Error(
            "远端仓库或纪元状态与当前会话不一致，已拒绝展示 Secret Key"
          );
        }
        const sk = await this.state.getV2SecretKey({
          vaultId: startEngine.session.vaultId,
          genesisSha256: st.genesisSha256,
        });
        assertActive(ctx);
        if (!sk) {
          throw new Error("本机未保存当前纪元的 Secret Key");
        }
        const parsedSk = await parseSecretKey(sk);
        try {
          await withUnlockedMasterV2(
            {
              password,
              secretKeyRaw: parsedSk.raw,
              crypto: st.crypto,
              vaultId: st.vaultId,
              keyVersion: st.keyVersion,
            },
            async () => undefined
          );
        } catch {
          throw new Error("当前同步口令不正确，已拒绝展示 Secret Key");
        }
        assertActive(ctx);
        handedOff = true;
        promptActive = false;
        const modal = new SecretKeyExportModal(
          this.plugin.app,
          {
            v: 1,
            vaultId: st.vaultId,
            genesisSha256: st.genesisSha256,
            secretKey: parsedSk.encoded,
            epoch: startEngine.session.epoch ?? 1,
            ...(startEngine.session.epochId
              ? { epochId: startEngine.session.epochId }
              : {}),
          },
          () => {
            this.activeSecretModals?.delete(modal);
          }
        );
        this.activeSecretModals ??= new Set();
        this.activeSecretModals.add(modal);
        modal.open();
      },
      "安全验证：展示或生成加密传输二维码前，必须重新验证当前同步口令。",
      undefined,
      () => {
        promptActive = false;
        if (prompt) this.activeSecretModals?.delete(prompt);
      }
    );
    this.activeSecretModals ??= new Set();
    this.activeSecretModals.add(prompt);
    prompt.open();
  };
  showEpochCard = async () => {
    const engine = this.engine;
    if (
      !engine?.session.epochId ||
      !engine.session.epoch ||
      engine.session.epoch < 2 ||
      !engine.session.rootRecordSha256
    ) {
      new Notice("当前会话尚未处于独立新纪元，暂无可导出的纪元恢复卡");
      return;
    }
    try {
      const st = await readEffectiveV2(engine.remote);
      if (
        !st ||
        st.epochId !== engine.session.epochId ||
        v2EffectiveEpoch(st) !== engine.session.epoch
      )
        throw new Error("远端当前纪元与本机会话不一致，请确认已切换到最新纪元");
      const sk = await this.state.getV2SecretKey({
        vaultId: engine.session.vaultId,
        genesisSha256: st.genesisSha256,
      });
      if (!sk)
        throw new Error("本机未保存当前纪元的 Secret Key，无法导出恢复卡");
      const card = parse(EpochRecoveryCardSchema, {
        v: 1,
        vaultId: engine.session.vaultId,
        epoch: engine.session.epoch,
        epochId: engine.session.epochId,
        genesisSha256: st.genesisSha256,
        rootRecordKey: rootRecordKeyFor(engine.session.epochId),
        rootRecordSha256: engine.session.rootRecordSha256,
        secretKeyEncoded: sk,
      });
      new EpochCardDisplayModal(
        this.plugin.app,
        JSON.stringify(card, null, 2),
        "当前密钥纪元恢复卡"
      ).open();
    } catch (err) {
      new Notice(message(err), 8000);
    }
  };

  openEpochSweep = (onClose?: () => void) => {
    const engine = this.engine;
    if (!engine) {
      new Notice("请先解锁");
      return;
    }
    const session = engine.session;
    if (!session.epochId || (session.epoch ?? 1) < 2) {
      new Notice("当前仍处于第 1 纪元，尚无已退役旧纪元可清扫");
      return;
    }
    const runTask = this.makeEpochRunTask({
      remote: engine.remote,
      session: () => session,
      shouldAutoStart: () => true,
    });
    new EpochSweepWizardModal(this.plugin.app, {
      remote: engine.remote,
      state: this.state,
      getSession: () => session,
      runTask,
      onClose: () => {
        this.notifyEpochSweepStatus();
        onClose?.();
      },
      onStatusChange: () => {
        this.notifyEpochSweepStatus();
      },
    }).open();
  };

  shouldSurfaceEpochSecurity = () =>
    !this.explicitUserLock &&
    Boolean(this.unreadyEpochSession && this.unreadyEpochRemote);

  epochSecurityBadge = () =>
    this.shouldSurfaceEpochSecurity() ? "有待完成的纪元加入对账" : null;

  isEpochMulti = () =>
    !this.locked &&
    Boolean(this.engine?.session.epochId) &&
    (this.engine?.session.epoch ?? 1) >= 2;

  subscribeEpochSweepStatus = (
    listener: (status: EpochSweepStatusInfo) => void
  ) => {
    this.epochSweepListeners.add(listener);
    return () => {
      this.epochSweepListeners.delete(listener);
    };
  };

  private notifyEpochSweepStatus() {
    if (!this.epochSweepListeners?.size || this.disposed) return;
    void this.getEpochSweepStatus().then((status) => {
      for (const listener of this.epochSweepListeners) {
        try {
          listener(status);
        } catch {}
      }
    });
  }

  getEpochSweepStatus = async (): Promise<EpochSweepStatusInfo> => {
    try {
      const tx = await getEpochSweepTx(this.state);
      const eff = effectiveSweepStatus(tx);
      if (!tx || eff === "none")
        return {
          kind: "preparing",
          text: epochSweepStatusText({ kind: "preparing" }),
        };
      if (eff === "prepared")
        return {
          kind: "prepared",
          text: epochSweepStatusText({
            kind: "prepared",
            retiredEpoch: tx.retiredEpoch,
            deletedCount: tx.deletedCount,
            totalCount: tx.candidateKeys.length,
            planSha256: tx.planSha256,
          }),
        };
      if (eff === "active")
        return {
          kind: "active",
          text: epochSweepStatusText({
            kind: "active",
            retiredEpoch: tx.retiredEpoch,
            deletedCount: tx.deletedCount,
            totalCount: tx.candidateKeys.length,
            planSha256: tx.planSha256,
          }),
        };
      return {
        kind: "completed",
        text: epochSweepStatusText({
          kind: "completed",
          retiredEpoch: tx.retiredEpoch,
          deletedCount: tx.deletedCount,
          planSha256: tx.planSha256,
        }),
      };
    } catch {
      return { kind: "error", text: "清扫状态暂不可用" };
    }
  };

  getEpochSweepStatusSummary = async (): Promise<string> =>
    (await this.getEpochSweepStatus()).text;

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
      .task(async (signal) => {
        await this.verifySessionIntegrity(
          signal,
          { remote: engine.remote, session: engine.session },
          engine
        );
        return fn(engine, signal);
      })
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
        this.releaseManual(controller);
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
  private targetIdentity(s = this.settings, c = this.credentials): string {
    return JSON.stringify([
      s.provider,
      (s.endpoint ?? "").trim(),
      (s.region ?? "").trim(),
      (s.bucket ?? "").trim(),
      (s.root ?? "").trim(),
      Boolean(s.virtualHost),
      c.accessKeyId,
      c.secretAccessKey,
    ]);
  }

  private assertSettingsCommitTargetLive(
    expectedGeneration?: number,
    expectedTargetKey?: string
  ) {
    if (this.disposed)
      throw new SettingsCommitError("插件已卸载，设置未保存", false);
    if (this.settingsPersistenceUnknown)
      throw new SettingsCommitError(
        "无法确认上次设置是否已保存，已暂停后续写入；请重新加载插件核对 data.json",
        false
      );
    if (
      expectedGeneration !== undefined &&
      expectedGeneration !== this.settingsGeneration
    )
      throw new SettingsCommitError(
        "同步会话或目标已变更，本次设置未保存",
        false
      );
    if (
      expectedTargetKey !== undefined &&
      expectedTargetKey !== this.targetIdentity()
    )
      throw new SettingsCommitError("同步目标已变更，本次设置未保存", false);
  }

  // Must only be called when caller already owns the exclusive lock (e.g. enable / unbindRemote / queued commit).
  private async commitSettingsPatchLocked(args: {
    patch?: SettingsCommitPatch;
    updater?: (current: Settings) => SettingsCommitPatch;
    credentials?: Credentials;
    replaceAll?: Settings;
    skipVerify?: boolean;
    applyScopeEffects?: boolean;
    fromImport?: boolean;
    expectedGeneration?: number;
    expectedTargetKey?: string;
    signal?: AbortSignal;
  }): Promise<{ committed: boolean; restored: number; changed: boolean }> {
    this.assertSettingsCommitTargetLive(
      args.expectedGeneration,
      args.expectedTargetKey
    );
    const base = publicSettings(this.settings);
    const baseCanonical = canonicalSettingsString(base);
    const previousScope = scopeSettings(base);
    const patch = args.replaceAll
      ? undefined
      : deepCloneSettingsPatch(
          args.updater ? args.updater(base) : (args.patch ?? {})
        );
    const next = args.replaceAll
      ? publicSettings(args.replaceAll)
      : publicSettings({
          ...base,
          ...patch,
          ...(patch && "configScopeConsent" in patch
            ? { configScopeConsent: patch.configScopeConsent }
            : {}),
        });
    const platform = Platform.isMobile ? "mobile" : "desktop";
    if (
      !args.replaceAll &&
      requiresConfigScopeConfirmation(base, next, platform, {
        imported: args.fromImport === true,
      })
    ) {
      throw new SettingsCommitError(
        "开启或扩大 .obsidian 配置同步范围前，必须先在本机确认同步范围",
        false
      );
    }
    const nextCanonical = canonicalSettingsString(next);
    const updatedScope = scopeSettings(next);
    const changed =
      JSON.stringify(previousScope) !== JSON.stringify(updatedScope);
    const engine = this.engine;
    const scheduler = this.scheduler;
    if (!args.skipVerify && changed && engine) {
      await this.verifySessionIntegrity(
        args.signal,
        { remote: engine.remote, session: engine.session },
        engine
      );
      this.assertSettingsCommitTargetLive(
        args.expectedGeneration,
        args.expectedTargetKey
      );
    }
    let saveConfirmed = false;
    try {
      await this.plugin.saveData(next);
      saveConfirmed = true;
    } catch (saveErr) {
      // saveData throwing does not prove the write failed; read back to confirm.
      let readbackRaw: unknown;
      try {
        readbackRaw = await this.plugin.loadData();
      } catch (readErr) {
        const reason = `设置保存异常且回读失败，无法确认状态，已暂停后续写入与数据同步：${message(readErr)}`;
        this.enterSettingsPersistenceUnknown(reason);
        throw new SettingsCommitError(reason, false, saveErr);
      }
      if (readbackRaw === null || readbackRaw === undefined) {
        // Only treat empty readback as "definitely not saved" if we had no prior saved file;
        // otherwise persistence state is ambiguous.
        if (baseCanonical === canonicalSettingsString(publicSettings({}))) {
          throw new SettingsCommitError(message(saveErr), false, saveErr);
        }
        const reason = `设置保存异常且回读为空，无法确认状态，已暂停后续写入与数据同步：${message(saveErr)}`;
        this.enterSettingsPersistenceUnknown(reason);
        throw new SettingsCommitError(reason, false, saveErr);
      }
      const readbackCanonical = canonicalSettingsString(
        publicSettings(readbackRaw as Partial<Settings>)
      );
      if (readbackCanonical === nextCanonical) {
        saveConfirmed = true;
      } else if (readbackCanonical === baseCanonical) {
        throw new SettingsCommitError(message(saveErr), false, saveErr);
      } else {
        const reason = `设置保存异常且回读内容与新旧版本均不一致，无法确认状态，已暂停后续写入与数据同步：${message(saveErr)}`;
        this.enterSettingsPersistenceUnknown(reason);
        throw new SettingsCommitError(reason, false, saveErr);
      }
    }
    if (!saveConfirmed) {
      throw new SettingsCommitError("设置未保存", false);
    }
    // Committed: update in-memory state first and NEVER roll back if post-commit recovery fails.
    this.settings = next;
    if (args.credentials) this.credentials = { ...args.credentials };
    let restored = 0;
    try {
      if (this.engine) {
        this.engine.recordLineBlame = next.recordLineBlame !== false;
      }
      const activeCm = this.activeEditorCm();
      if (activeCm) {
        dispatchBlameInlineEnabled(activeCm, next.showInlineBlame !== false);
      }
      if (args.applyScopeEffects !== false) {
        scheduler?.setBackground(next.background);
        if (changed) this.applyDiskScope(next);
        if (changed) this.cycle?.rescan();
        this.renderStatus();
        if (
          !args.skipVerify &&
          changed &&
          engine &&
          !engine.writeBlockedReason
        ) {
          restored = await engine.reconcileScope(args.signal);
        }
        if (restored > 0) {
          this.recordLog({
            level: "info",
            summary: `已将 ${restored} 篇重新放行的云端文件恢复到本机`,
          });
          this.renderStatus();
        }
        if (
          !args.skipVerify &&
          changed &&
          scheduler &&
          engine &&
          !engine.writeBlockedReason
        ) {
          scheduler.edit(true);
        }
      }
    } catch (recoveryErr) {
      throw new SettingsCommitError(
        `设置已保存，但运行时应用/恢复失败：${message(recoveryErr)}`,
        true,
        recoveryErr
      );
    }
    return { committed: true, restored, changed };
  }

  private commitSettingsPatchWithUpdater(
    updater: (current: Settings) => SettingsCommitPatch,
    options?: SettingsCommitOptions & { notify?: boolean }
  ): Promise<void> {
    if (this.enabling)
      return Promise.reject(
        new SettingsCommitError(
          "正在验证并切换仓库连接，请稍后再保存设置",
          false
        )
      );
    const expectedGeneration =
      options?.expectedGeneration ?? this.settingsGeneration;
    const expectedTargetKey =
      options?.expectedTargetKey ?? this.targetIdentity();
    const run = this.settingsCommitChain.then(async () => {
      if (this.enabling)
        throw new SettingsCommitError(
          "正在验证并切换仓库连接，请稍后再保存设置",
          false
        );
      this.assertSettingsCommitTargetLive(
        expectedGeneration,
        expectedTargetKey
      );
      const engine = this.engine;
      const scheduler = this.scheduler;
      if (engine && scheduler) {
        await scheduler.task((signal) =>
          this.commitSettingsPatchLocked({
            updater,
            expectedGeneration,
            expectedTargetKey,
            signal,
          })
        );
      } else {
        await this.commitSettingsPatchLocked({
          updater,
          expectedGeneration,
          expectedTargetKey,
        });
      }
      if (options?.notify) new Notice("同步范围设置已保存");
    });
    this.settingsCommitChain = run.catch(() => undefined);
    return run;
  }

  private doCommitSettingsPatch(
    patch: SettingsCommitPatch,
    options?: SettingsCommitOptions
  ): Promise<void> {
    const snapshot = deepCloneSettingsPatch(patch);
    return this.commitSettingsPatchWithUpdater(() => snapshot, {
      ...options,
      notify: true,
    });
  }

  commitSettingsPatch = (
    patch: SettingsCommitPatch,
    options?: SettingsCommitOptions
  ): Promise<void> => this.doCommitSettingsPatch(patch, options);

  applyScope = (input: Settings): Promise<void> => {
    const patch: SettingsCommitPatch = {
      ...scopeSettings(input),
      confirmIncomingDeletes: input.confirmIncomingDeletes !== false,
      background: input.background,
      ...("configScopeConsent" in input
        ? { configScopeConsent: input.configScopeConsent }
        : {}),
    };
    return this.doCommitSettingsPatch(patch);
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
      await scheduler.task(async (signal) => {
        await this.verifySessionIntegrity(
          signal,
          { remote: engine.remote, session: engine.session },
          engine
        );
        await fn(engine, signal);
      });
    } finally {
      this.releaseManual(controller);
    }
  }
  private activeEditorCm(): EditorView | undefined {
    const editor = this.plugin?.app?.workspace?.activeEditor?.editor;
    if (!editor || typeof editor !== "object") return undefined;
    const cm: unknown = Reflect.get(editor, "cm");
    return cm && typeof cm === "object" && "dispatch" in cm
      ? (cm as EditorView)
      : undefined;
  }
  async refreshActiveEditorBlame(retryDepth = 0): Promise<void> {
    if (this.disposed || this.locked) return;
    const cm = this.activeEditorCm();
    const file = this.plugin.app?.workspace?.getActiveFile?.();
    const engine = this.engine;
    if (!cm || !file || !engine || !file.path.toLowerCase().endsWith(".md")) {
      if (cm) dispatchBlameData(cm, null);
      return;
    }
    const token = ++this.blameRefreshToken;
    const capturedEpochId = engine.session.epochId;
    const capturedDocRev = getBlameDocRev(cm);
    const capturedDocText = cm.state?.doc?.toString?.();
    let normalizedPath: string;
    try {
      normalizedPath = normalizeSyncPath(file.path).path;
    } catch {
      dispatchBlameData(cm, null);
      return;
    }
    const resolved = await readCurrentBlame(engine, normalizedPath, {
      diskText: capturedDocText,
      offlineOnly: !this.blameGutterVisible,
    }).catch(() => undefined);
    if (
      token !== this.blameRefreshToken ||
      this.disposed ||
      this.locked ||
      this.engine !== engine ||
      engine.session.epochId !== capturedEpochId
    )
      return;
    const currentCm = this.activeEditorCm();
    const currentFile = this.plugin.app?.workspace?.getActiveFile?.();
    if (currentCm !== cm || currentFile?.path !== file.path) return;
    const currentDocRev = getBlameDocRev(cm);
    const currentDocText = cm.state?.doc?.toString?.();
    if (
      currentDocRev !== capturedDocRev ||
      currentDocText !== capturedDocText
    ) {
      if (retryDepth < 2) {
        void this.refreshActiveEditorBlame(retryDepth + 1);
      }
      return;
    }
    if (!resolved) {
      dispatchBlameData(cm, null);
      return;
    }
    dispatchBlameData(cm, {
      path: normalizedPath,
      deviceId: engine.deviceId,
      origins: resolved.origins,
      estimated: resolved.estimated,
      expectedDocRev: capturedDocRev,
    });
  }
  toggleLineBlameGutter = () => {
    const engine = this.engine;
    if (!engine) {
      new Notice("请先解锁同步");
      return;
    }
    const activeEditor = this.plugin.app?.workspace?.activeEditor as
      | { getMode?: () => string }
      | null
      | undefined;
    const file = this.plugin.app?.workspace?.getActiveFile?.();
    if (!file || !file.path.toLowerCase().endsWith(".md")) {
      new Notice("请先打开一篇 Markdown 笔记");
      return;
    }
    const mode = activeEditor?.getMode?.();
    if (mode === "preview") {
      void this.openFileBlameModal(file.path);
      return;
    }
    this.blameGutterVisible = !this.blameGutterVisible;
    const cm = this.activeEditorCm();
    if (cm) dispatchBlameGutterVisible(cm, this.blameGutterVisible);
    if (this.blameGutterVisible) void this.refreshActiveEditorBlame();
  };
  async openFileBlameModal(path?: string) {
    const engine = this.engine;
    if (!engine) {
      new Notice("请先解锁同步");
      return;
    }
    const targetPath = path ?? this.plugin.app.workspace.getActiveFile()?.path;
    if (!targetPath || !targetPath.toLowerCase().endsWith(".md")) {
      new Notice("请先打开一篇 Markdown 笔记");
      return;
    }
    let normalized: string;
    try {
      normalized = normalizeSyncPath(targetPath).path;
    } catch (err) {
      new Notice(message(err));
      return;
    }
    const disk = await this.disk.read(normalized);
    if (!disk) {
      new Notice("无法读取当前文件");
      return;
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(disk.data);
    } catch {
      new Notice("该文件为二进制或非 UTF-8 文本");
      return;
    }
    const resolved = await readCurrentBlame(engine, normalized, {
      diskText: text,
      diskSha256: await sha256(disk.data),
    }).catch(() => undefined);
    new BlameModal(this.plugin.app, normalized, {
      text,
      origins: resolved?.origins,
      estimated: resolved?.estimated,
      label: (id) => this.deviceLabel(id),
      onJump: (target) => {
        this.fileHistory(normalized, {
          initialTarget: target,
          initialTab: "blame",
        });
      },
    }).open();
  }
  history = () =>
    this.fileHistory(this.plugin.app.workspace.getActiveFile()?.path);
  fileHistory(path?: string, options?: HistoryModalOptions) {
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
        this.releaseManual(controller);
      }
      progress.close();
      new HistoryModal(
        this.plugin.app,
        target,
        versions,
        {
          preview: (version) => this.previewHistory(version),
          current: async () => {
            const actual = await this.disk.read(target);
            return actual ? actual.data : null;
          },
          label,
          blame: (version) =>
            readVersionBlame(engine, version, {
              versions,
              allowEstimated: true,
            }).then((res) =>
              res
                ? { origins: res.origins, estimated: res.estimated }
                : undefined
            ),
          estimateBlame: (version, signal, onProgress) =>
            estimateVersionBlame(engine, target, version, {
              signal,
              versions,
              onProgress,
            }).then((res) =>
              res
                ? { origins: res.origins, estimated: res.estimated }
                : undefined
            ),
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
        },
        options
      ).open();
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
        this.releaseManual(controller);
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
        this.releaseManual(controller);
      });
  };
  private async previewHistory(version: HistoryVersion) {
    const engine = this.engine;
    if (!engine) throw new Error("请先解锁");
    if (!version.blob) throw new Error("该记录没有可恢复的正文");
    return readVersion(engine, version.blob);
  }
}
