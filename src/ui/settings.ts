import {
  type App,
  type ButtonComponent,
  Notice,
  type Plugin,
  PluginSettingTab,
  Setting,
  type SettingDefinitionGroup,
  type SettingDefinitionItem,
  type SettingGroupItem,
} from "obsidian";
import {
  buildConfigScopeConsent,
  type ConfigScopeConsent,
  cloneConfigSelection,
  configSelection,
  isConfigScopeConfirmed,
  normalizeIgnoreList,
  normalizeIgnorePrefix,
  normalizeIgnoreSuffix,
  parseConfigScopeConsent,
  requiresConfigScopeConfirmation,
  type ScopeSettings,
} from "../core/scope";
import type { Config } from "../remote/sign";
import {
  ConfigSelectionModal,
  type ConfigSelectionSubmitMeta,
} from "./config-selection";
import { type ConfigBundle, exportConfig } from "./config-transfer";
import type { Credentials } from "./credentials";
import { copyToClipboard } from "./export-actions";
import {
  classifyError,
  connectionError,
  message,
  ProgressNotice,
} from "./messages";
import { OSS_ENVIRONMENT_HINT } from "./oss-gate";
import { QrPairExportModal, QrPairImportModal } from "./qr-pairing-modal";
import { parseSecretKeyFromRecoveryInput } from "./secret-key-transfer";
import {
  ExportConfigModal,
  ImportConfigModal,
  Prompt,
  type PromptField,
} from "./settings-modals";
import { ConfirmOverwriteModal } from "./status-modal";
import { CLOUD_PRESETS } from "./sync-status-presenter";

export type { Credentials } from "./credentials";
export { message } from "./messages";
export { Prompt, type PromptField };

export type Settings = Omit<
  Config,
  "accessKeyId" | "secretAccessKey" | "mobile" | "provider"
> &
  Pick<ScopeSettings, "configGroups" | "pluginIds"> & {
    background: boolean;
    confirmIncomingDeletes?: boolean;
    recordLineBlame?: boolean;
    showInlineBlame?: boolean;
    provider: Config["provider"] | "webdav";
    ignorePrefixes?: string[];
    allowPaths?: string[];
    ignoreSuffixes?: string[];
    maxFileSizeMb?: number;
    mobileMaxTextKb?: number;
    mobileMaxAttachmentMb?: number;
    syncObsidianConfig?: boolean;
    configScopeConsent?: ConfigScopeConsent;
  };

const scopeDefaults = {
  maxFileSizeMb: 100,
  mobileMaxTextKb: 512,
  mobileMaxAttachmentMb: 5,
};

function clamped(value: unknown, min: number, max: number, fallback: number) {
  const n = typeof value === "number" ? value : Number.NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function scopeRulesOnly(c: Partial<Settings>) {
  return {
    allowPaths: normalizeIgnoreList(c.allowPaths, normalizeIgnorePrefix),
    ignorePrefixes: normalizeIgnoreList(
      c.ignorePrefixes,
      normalizeIgnorePrefix
    ),
    ignoreSuffixes: normalizeIgnoreList(
      c.ignoreSuffixes,
      normalizeIgnoreSuffix
    ),
    maxFileSizeMb: clamped(
      c.maxFileSizeMb,
      1,
      4096,
      scopeDefaults.maxFileSizeMb
    ),
    mobileMaxTextKb: clamped(
      c.mobileMaxTextKb,
      16,
      10240,
      scopeDefaults.mobileMaxTextKb
    ),
    mobileMaxAttachmentMb: clamped(
      c.mobileMaxAttachmentMb,
      1,
      2048,
      scopeDefaults.mobileMaxAttachmentMb
    ),
  };
}

export function scopeSettings(c: Partial<Settings>) {
  return {
    ...scopeRulesOnly(c),
    syncObsidianConfig: c.syncObsidianConfig !== false,
    ...configSelection(c),
  };
}

export function scopeRulesSummary(settings: Partial<Settings>) {
  const scope = scopeSettings(settings);
  const ignored = scope.ignorePrefixes.length + scope.ignoreSuffixes.length;
  const allowed = scope.allowPaths.length;
  const rules: string[] = [];
  if (ignored > 0) rules.push(`${ignored} 条忽略`);
  if (allowed > 0) rules.push(`${allowed} 条放行`);
  const ruleText = rules.length ? `已设 ${rules.join("、")}` : "未设自定义忽略";
  return `${ruleText}；本机上限 ${scope.maxFileSizeMb} MB，移动端文本 ${scope.mobileMaxTextKb} KB / 附件 ${scope.mobileMaxAttachmentMb} MB`;
}

export function publicSettings(c: Partial<Settings>): Settings {
  const consent = parseConfigScopeConsent(c.configScopeConsent);
  return {
    provider:
      c.provider === "oss" || c.provider === "r2" || c.provider === "webdav"
        ? c.provider
        : "s3",
    endpoint: c.endpoint ?? "",
    bucket: c.bucket ?? "",
    region: c.region ?? "us-east-1",
    root: c.root ?? "",
    background: c.background !== false,
    confirmIncomingDeletes: c.confirmIncomingDeletes !== false,
    recordLineBlame: c.recordLineBlame !== false,
    showInlineBlame: c.showInlineBlame !== false,
    virtualHost: c.virtualHost === true,
    ...scopeSettings(c),
    ...(consent ? { configScopeConsent: consent } : {}),
  };
}

export interface EpochSweepStatusInfo {
  kind: "preparing" | "prepared" | "active" | "completed" | "error";
  text: string;
}

export type SettingsCommitPatch = Partial<Settings>;

export type SettingsCommitOptions = {
  expectedGeneration?: number;
  expectedTargetKey?: string;
};

export interface Actions {
  isLocked: () => boolean;
  settings: Settings;
  credentials: Credentials;
  enable: (
    settings: Settings,
    credentials: Credentials,
    password: string,
    options?: {
      secretKeyText?: string;
      importedFields?: Array<keyof Settings>;
      confirmedConfigScopeConsent?: ConfigScopeConsent;
    }
  ) => Promise<void>;
  testConnection: (
    settings: Settings,
    credentials: Credentials
  ) => Promise<{ ok: boolean; message: string }>;
  lock: () => Promise<void>;
  changePassword: () => void;
  canUpgradeToV2?: () => boolean;
  upgradeToV2?: () => void;
  recoverPasswordV2?: () => void;
  rotateRecoveryKeyV2?: () => void;
  openEpochCutover?: () => void;
  importEpochCard?: () => void;
  showEpochCard?: () => void;
  showLocalSecretKey?: () => Promise<void>;
  importEncryptedSecretKey?: (
    settings: Settings,
    credentials: Credentials,
    rawText: string,
    password: string
  ) => Promise<{
    vaultId: string;
    genesisSha256: string;
    secretKey: string;
    epoch?: number;
    epochId?: string;
  }>;
  openEpochJoin?: () => void;
  openEpochArchive?: () => void;
  openEpochSweep?: (onClose?: () => void) => void;
  getEpochSweepStatusSummary?: () => Promise<string>;
  shouldSurfaceEpochSecurity?: () => boolean;
  epochSecurityBadge?: () => string | null;
  isEpochMulti?: () => boolean;
  getEpochSweepStatus?: () => Promise<EpochSweepStatusInfo>;
  subscribeEpochSweepStatus?: (
    listener: (status: EpochSweepStatusInfo) => void
  ) => () => void;
  clean: () => void;
  applyScope: (settings: Settings) => Promise<void>;
  commitSettingsPatch?: (
    patch: SettingsCommitPatch,
    options?: SettingsCommitOptions
  ) => Promise<void>;
  clearIsolationBlock: () => Promise<void>;
  resetLocalIndex: () => Promise<void>;
  exportDiagnostics?: () => string;
  openDiagnosticReport?: () => void;
  unbindRemote: () => Promise<void>;
  desktop: boolean;
  statusSummary: () => string;
}

function scopePrefs(settings: Settings): Partial<Settings> {
  return {
    ...scopeRulesOnly(settings),
    syncObsidianConfig: settings.syncObsidianConfig,
    ...configSelection(settings),
  };
}

function isVisible(visible?: boolean | (() => boolean)) {
  if (typeof visible === "function") return visible();
  return visible !== false;
}

const connectionHint =
  "只读检查网络、认证和远端状态（请使用 https://，本机自测可用 localhost http）。";
const credentialDesc = "通过 Obsidian 密钥库保存，仅保存在此设备";
const backgroundDesc = "开启后定期检查远端变化，修改后立即生效。";
const confirmDeleteDesc = "关闭后仅提醒不弹窗确认，修改后立即生效。";
const recordLineBlameDesc =
  "默认开启：将紧凑行级设备归属直接内嵌进 Commit（0 额外云端请求），供编辑器行尾提示、左侧归属栏与历史版本查看。关闭后仅停止写入新归属，仍可查看已有记录。";
const showInlineBlameDesc =
  "在当前编辑行行尾显示极淡的来源设备与时间提示，不影响正文内容或输入法。";
const obsidianConfigDesc =
  "默认开启，拨动即保存。基础配置与外观桌面/移动共用；社区插件启用列表与插件目录（含插件本体与 data.json）按桌面/移动自动分开同步。工作区布局和无感同步自身始终排除。";
const mobileAttachmentDesc =
  "仅移动端生效：超过上限的附件默认跳过入站写盘（标记为「尚未下载」）。点击笔记内链接可按需下载，也可通过右键菜单或状态面板设置离线保留或释放本地空间。";
const scopeSavedDesc =
  "忽略规则与体积上限已保存。修改上方规则后请在此保存以生效。";
const scopeDirtyDesc =
  "有未保存的忽略规则或体积上限修改。保存后立即生效，并补回云端已存在且重新放行的文件。";
const encryptionDesc =
  "连接配置修改后请点击「保存连接并解锁」以生效。2SKD 仓库首次解锁后本机会加密保存 Secret Key；恢复卡须离线保管，不要与云存储 AK 放在一起。";
const connectionDirtyDesc =
  "有未保存的连接配置修改，请点击「保存连接并解锁」以保存并生效。";
const keyManagementDesc = "管理当前仓库的同步口令与本地会话锁定。";
const recoveryV2Summary =
  "仅限 2SKD：用恢复密钥重置口令，或轮换新恢复卡（轮换不撤销旧恢复密钥）。";
const epochSectionSummary =
  "Secret Key 泄露切新纪元、多设备恢复卡/对账与手动清扫（日常无需操作）";
const epochCutoverSummary =
  "更换数据主密钥与 Secret Key；发起本机须 C7 全净且桶版本控制为 disabled。";
const epochExportCardSummary =
  "导出当前新纪元恢复卡供其他设备解锁或并入；请离线保管，勿与 AK/SK 或口令同放。";
const epochJoinSummary =
  "将本机已有数据安全并入新纪元；未完成前拒绝普通同步与写入。";
const epochArchiveSummary =
  "查看并导出本机保存的历史纪元对账归档记录（离线可读）。";
const epochSweepSummary =
  "唯一允许远端 DELETE：仅清扫已退役旧纪元固定前缀，须桶版本控制 disabled。";
const cleanupHint =
  "仅分析云端占用并预览可清理的对象，当前版本不会删除远端数据。";

const providerOptions: Record<string, string> = {
  s3: "S3 / MinIO",
  oss: "阿里云 OSS",
  r2: "Cloudflare R2",
  webdav: "WebDAV",
};
function isCredentialKey(key: string): key is keyof Credentials {
  return key === "accessKeyId" || key === "secretAccessKey";
}
function cloneSettingsPatch(patch: Partial<Settings>): Partial<Settings> {
  const out: Partial<Settings> = { ...patch };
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
  if (patch.configScopeConsent) {
    const parsed = parseConfigScopeConsent(patch.configScopeConsent);
    if (parsed) out.configScopeConsent = parsed;
    else delete out.configScopeConsent;
  }
  return out;
}

const ruleKeys = [
  "allowPaths",
  "ignorePrefixes",
  "ignoreSuffixes",
  "maxFileSizeMb",
  "mobileMaxTextKb",
  "mobileMaxAttachmentMb",
] as const;

const connectionPatchKeys = [
  "provider",
  "endpoint",
  "region",
  "bucket",
  "root",
  "virtualHost",
] as const;

function isElementActuallyVisible(el: HTMLElement | undefined): boolean {
  if (!el?.isConnected) return false;
  if (typeof el.closest === "function" && el.closest("[hidden]")) return false;
  if (typeof el.getClientRects === "function") {
    const rects = el.getClientRects();
    return rects.length > 0;
  }
  return true;
}

export class SettingsTab extends PluginSettingTab {
  private draft: Settings;
  private credentials: Credentials;
  private rawRules: {
    ignorePrefixes: string;
    ignoreSuffixes: string;
    allowPaths: string;
  };
  private testing = false;
  private reopen = false;
  private scopeRulesOpen = false;
  private connectionOpen = false;
  private epochSecurityOpen = false;
  private epochSecurityUserToggled = false;
  private epochSweepLoadedInSession = false;
  private epochSweepLoadToken = 0;
  private epochSweepState?: EpochSweepStatusInfo;
  private epochSweepUnsubscribe?: () => void;
  private epochSweepVisibilityObserver?: IntersectionObserver;
  private epochSweepMutationObserver?: MutationObserver;
  private epochSweepObservedEl?: HTMLElement;
  private epochSweepSessionActive = false;
  private credentialsDirty = false;
  private quickSaveChain: Promise<void> = Promise.resolve();
  private fieldDraftSeq = new Map<string, number>();
  private fieldCommitSeq = new Map<string, number>();
  private nextFieldSeq = 0;
  private importedExplicitFields: Array<keyof Settings> | null = null;
  private confirmedImportedConsent?: ConfigScopeConsent;
  private scopeSummaryEl?: HTMLElement;
  private connectionSummaryEl?: HTMLElement;
  private scopeSaveDescEl?: HTMLElement;
  private scopeSaveBtn?: ButtonComponent;
  private scopeDiscardBtn?: ButtonComponent;
  private syncObsidianConfigToggle?: { setValue: (value: boolean) => unknown };
  private suppressingConfigToggle = false;
  private connectionDescEl?: HTMLElement;
  private epochSecurityDescEl?: HTMLElement;
  private epochSweepStatusEl?: HTMLElement;
  private readonly cardIds: {
    connection: string;
    scopeRules: string;
    epochSecurity: string;
  };

  constructor(
    app: App,
    plugin: Plugin,
    private actions: Actions
  ) {
    super(app, plugin);
    this.draft = {
      ...actions.settings,
      ...cloneSettingsPatch(actions.settings),
    };
    this.credentials = { ...actions.credentials };
    this.rawRules = {
      ignorePrefixes: (this.draft.ignorePrefixes ?? []).join("\n"),
      ignoreSuffixes: (this.draft.ignoreSuffixes ?? []).join("\n"),
      allowPaths: (this.draft.allowPaths ?? []).join("\n"),
    };
    const appId: unknown = Reflect.get(app, "appId");
    const key =
      (typeof appId === "string" ? appId : "vault")
        .toLowerCase()
        .replace(/[^a-z0-9]/g, "")
        .slice(0, 24) || "vault";
    this.cardIds = {
      connection: `wugan-${key}-connection-card`,
      scopeRules: `wugan-${key}-scope-rules-card`,
      epochSecurity: `wugan-${key}-epoch-security-card`,
    };
  }

  private resolvedCredentials(): Credentials {
    return { ...this.credentials };
  }

  private updateCredential(key: keyof Credentials, value: string) {
    this.credentials[key] = value;
    this.credentialsDirty =
      this.credentials.accessKeyId !== this.actions.credentials.accessKeyId ||
      this.credentials.secretAccessKey !==
        this.actions.credentials.secretAccessKey;
    this.syncConnectionDirtyUi();
  }

  private syncRawRulesFromDraft() {
    this.rawRules = {
      ignorePrefixes: (this.draft.ignorePrefixes ?? []).join("\n"),
      ignoreSuffixes: (this.draft.ignoreSuffixes ?? []).join("\n"),
      allowPaths: (this.draft.allowPaths ?? []).join("\n"),
    };
  }

  private resetDraft() {
    this.draft = {
      ...this.actions.settings,
      ...cloneSettingsPatch(this.actions.settings),
    };
    this.credentials = { ...this.actions.credentials };
    this.credentialsDirty = false;
    this.importedExplicitFields = null;
    this.fieldDraftSeq.clear();
    this.fieldCommitSeq.clear();
    this.syncRawRulesFromDraft();
  }

  private bumpDraftSeq(keys: readonly string[]) {
    const seq = ++this.nextFieldSeq;
    for (const key of keys) this.fieldDraftSeq.set(key, seq);
    return seq;
  }

  private markCommitSeq(keys: readonly string[]) {
    const seq = ++this.nextFieldSeq;
    for (const key of keys) {
      this.fieldDraftSeq.set(key, seq);
      this.fieldCommitSeq.set(key, seq);
    }
    return seq;
  }

  private isRulesDirty() {
    return (
      JSON.stringify(scopeRulesOnly(this.draft)) !==
      JSON.stringify(scopeRulesOnly(this.actions.settings))
    );
  }

  private isConnectionDirty() {
    const a = this.actions.settings;
    const d = this.draft;
    const fieldsDirty =
      d.provider !== a.provider ||
      (d.endpoint ?? "").trim() !== (a.endpoint ?? "").trim() ||
      (d.region ?? "").trim() !== (a.region ?? "").trim() ||
      (d.bucket ?? "").trim() !== (a.bucket ?? "").trim() ||
      (d.root ?? "").trim() !== (a.root ?? "").trim() ||
      Boolean(d.virtualHost) !== Boolean(a.virtualHost);
    return fieldsDirty || this.credentialsDirty;
  }

  private clearLiveRefs() {
    this.scopeSummaryEl = undefined;
    this.scopeSaveDescEl = undefined;
    this.scopeSaveBtn = undefined;
    this.scopeDiscardBtn = undefined;
    this.syncObsidianConfigToggle = undefined;
    this.connectionDescEl = undefined;
    this.connectionSummaryEl = undefined;
    this.epochSecurityDescEl = undefined;
    this.epochSweepStatusEl = undefined;
  }

  // 1. Update live DOM nodes directly so keystrokes never trigger full re-render or steal focus.
  private syncScopeSaveUi() {
    const dirty = this.isRulesDirty();
    if (this.scopeSummaryEl) {
      this.scopeSummaryEl.textContent = scopeRulesSummary(this.draft);
    }
    if (this.scopeSaveDescEl) {
      this.scopeSaveDescEl.textContent = dirty
        ? scopeDirtyDesc
        : scopeSavedDesc;
      this.scopeSaveDescEl.toggleClass?.("wugan-dirty-desc", dirty);
    }
    this.scopeSummaryEl
      ?.closest?.(".wugan-scope-rules-card")
      ?.toggleClass?.("is-open", this.scopeRulesOpen || dirty);
    if (this.scopeSaveBtn) {
      this.scopeSaveBtn.setDisabled(!dirty);
      this.scopeSaveBtn.buttonEl?.toggleClass?.("mod-cta", dirty);
    }
    if (this.scopeDiscardBtn) {
      this.scopeDiscardBtn.buttonEl?.toggle?.(dirty);
    }
  }

  private connectionSummaryText() {
    const dirty = this.isConnectionDirty() ? " · 有未保存的修改" : "";
    return `${providerOptions[this.draft.provider] ?? this.draft.provider}${this.draft.bucket ? ` · ${this.draft.bucket}` : ""}${dirty}（日常无需修改）`;
  }

  private syncConnectionDirtyUi() {
    const dirty = this.isConnectionDirty();
    if (this.connectionSummaryEl) {
      this.connectionSummaryEl.textContent = this.connectionSummaryText();
      this.connectionSummaryEl.toggleClass?.("wugan-dirty-desc", dirty);
    }
    if (!this.connectionDescEl) return;
    this.connectionDescEl.textContent = dirty
      ? connectionDirtyDesc
      : encryptionDesc;
    this.connectionDescEl.toggleClass?.("wugan-dirty-desc", dirty);
  }

  private discardRules() {
    Object.assign(this.draft, scopeRulesOnly(this.actions.settings));
    this.syncRawRulesFromDraft();
    this.refresh();
  }

  // 2. Serialize immediate saves and commit only targeted keys without clobbering newer edits or committed values.
  private commitPatch(patch: Partial<Settings>) {
    const frozen = cloneSettingsPatch(patch);
    if (this.actions.commitSettingsPatch)
      return this.actions.commitSettingsPatch(frozen);
    return this.actions.applyScope({
      ...this.actions.settings,
      ...frozen,
    });
  }

  private applyPatchValueToDraft(
    key: keyof Settings,
    source: Partial<Settings>
  ) {
    if (key in source && source[key] !== undefined) {
      const cloned = cloneSettingsPatch({
        [key]: source[key],
      } as Partial<Settings>);
      (this.draft as Record<string, unknown>)[key] = cloned[key];
    } else {
      delete (this.draft as Record<string, unknown>)[key];
    }
  }

  private saveQuickScope(
    patch: Partial<Settings>,
    _rollback?: Partial<Settings>,
    options?: { refresh?: boolean; rethrow?: boolean }
  ) {
    const snapshot = cloneSettingsPatch(patch);
    const keys = Object.keys(snapshot) as Array<keyof Settings>;
    const seq = this.markCommitSeq(keys);
    Object.assign(this.draft, cloneSettingsPatch(snapshot));
    if (options?.refresh) this.refresh();
    const run = this.quickSaveChain.then(async () => {
      try {
        await this.commitPatch(snapshot);
        let synced = false;
        for (const key of keys) {
          if (
            this.fieldCommitSeq.get(key) === seq &&
            this.fieldDraftSeq.get(key) === seq
          ) {
            this.applyPatchValueToDraft(key, this.actions.settings);
            synced = true;
          }
        }
        if (options?.refresh && synced) this.refresh();
      } catch (err: unknown) {
        const committed =
          typeof err === "object" &&
          err !== null &&
          (err as { committed?: unknown }).committed === true;
        if (!committed) {
          let rolledBack = false;
          for (const key of keys) {
            if (
              this.fieldCommitSeq.get(key) === seq &&
              this.fieldDraftSeq.get(key) === seq
            ) {
              this.applyPatchValueToDraft(key, this.actions.settings);
              rolledBack = true;
            }
          }
          if (rolledBack) this.refresh();
        }
        if (options?.rethrow) throw err;
        new Notice(message(err));
      }
    });
    this.quickSaveChain = run.catch(() => undefined);
    return run;
  }

  private async testConnection() {
    if (this.testing) return;
    this.testing = true;
    const progress = new ProgressNotice("正在测试连接…");
    try {
      const result = await this.actions.testConnection(
        { ...this.draft },
        this.resolvedCredentials()
      );
      if (result.ok) progress.done(result.message, 6000);
      else progress.fail(result.message, 8000);
    } catch (err) {
      progress.fail(connectionError(err), 8000);
    } finally {
      this.testing = false;
    }
  }

  private setConfigToggleVisual(enabled: boolean) {
    if (!this.syncObsidianConfigToggle) return;
    this.suppressingConfigToggle = true;
    try {
      this.syncObsidianConfigToggle.setValue(enabled);
    } finally {
      this.suppressingConfigToggle = false;
    }
  }

  private refresh() {
    const tab = this as unknown as { update?: () => void };
    if (typeof tab.update === "function") tab.update();
    else this.renderLegacy();
  }

  getControlValue(key: string): unknown {
    if (isCredentialKey(key)) return this.credentials[key];
    if (key === "provider") return this.draft.provider;
    if (key === "endpoint") return this.draft.endpoint;
    if (key === "region") return this.draft.region;
    if (key === "bucket") return this.draft.bucket;
    if (key === "root") return this.draft.root;
    if (key === "virtualHost") return this.draft.virtualHost;
    if (key === "background") return this.draft.background;
    if (key === "confirmIncomingDeletes")
      return this.draft.confirmIncomingDeletes !== false;
    if (key === "recordLineBlame") return this.draft.recordLineBlame !== false;
    if (key === "showInlineBlame") return this.draft.showInlineBlame !== false;
    if (key === "ignorePrefixes") return this.rawRules.ignorePrefixes;
    if (key === "allowPaths") return this.rawRules.allowPaths;
    if (key === "ignoreSuffixes") return this.rawRules.ignoreSuffixes;
    if (key === "maxFileSizeMb") return this.draft.maxFileSizeMb ?? 100;
    if (key === "mobileMaxTextKb") return this.draft.mobileMaxTextKb ?? 512;
    if (key === "mobileMaxAttachmentMb")
      return this.draft.mobileMaxAttachmentMb ?? 5;
    if (key === "syncObsidianConfig")
      return this.draft.syncObsidianConfig !== false;
    return undefined;
  }

  setControlValue(key: string, value: unknown): void {
    if (isCredentialKey(key)) {
      this.updateCredential(key, typeof value === "string" ? value : "");
      return;
    }
    if (key === "provider") {
      const provider: Settings["provider"] =
        value === "oss" || value === "r2" || value === "webdav" ? value : "s3";
      this.draft.provider = provider;
      if (provider === "r2") this.draft.region = "auto";
      this.refresh();
      return;
    }
    if (key === "virtualHost") {
      this.draft.virtualHost = value === true;
      this.syncConnectionDirtyUi();
      return;
    }
    if (key === "background") {
      void this.saveQuickScope({ background: value === true });
      return;
    }
    if (key === "confirmIncomingDeletes") {
      void this.saveQuickScope({ confirmIncomingDeletes: value === true });
      return;
    }
    if (key === "recordLineBlame") {
      void this.saveQuickScope({ recordLineBlame: value === true });
      return;
    }
    if (key === "showInlineBlame") {
      void this.saveQuickScope({ showInlineBlame: value === true });
      return;
    }
    if (key === "syncObsidianConfig") {
      if (this.suppressingConfigToggle) return;
      const enabled = value === true;
      if (!enabled) {
        void this.saveQuickScope({ syncObsidianConfig: false }, undefined, {
          refresh: true,
        });
        return;
      }
      const target = this.actions.desktop ? "desktop" : "mobile";
      if (!isConfigScopeConfirmed(this.draft, target)) {
        // Keep toggle false until user explicitly confirms the scope.
        this.draft.syncObsidianConfig = false;
        this.setConfigToggleVisual(false);
        this.refresh();
        if (typeof window !== "undefined") {
          window.setTimeout(() => {
            this.setConfigToggleVisual(this.draft.syncObsidianConfig !== false);
          }, 0);
        }
        this.openConfigPicker({
          confirmToEnable: true,
          onCancel: () => {
            this.draft.syncObsidianConfig = false;
            this.setConfigToggleVisual(false);
            this.refresh();
          },
        });
        return;
      }
      void this.saveQuickScope({ syncObsidianConfig: true }, undefined, {
        refresh: true,
      });
      return;
    }
    if (key === "allowPaths") {
      const raw = String(value ?? "");
      this.rawRules.allowPaths = raw;
      this.bumpDraftSeq(["allowPaths"]);
      this.draft.allowPaths = normalizeIgnoreList(
        raw.split(/\r?\n/),
        normalizeIgnorePrefix
      );
      this.syncScopeSaveUi();
      return;
    }
    if (key === "ignorePrefixes") {
      const raw = String(value ?? "");
      this.rawRules.ignorePrefixes = raw;
      this.bumpDraftSeq(["ignorePrefixes"]);
      this.draft.ignorePrefixes = normalizeIgnoreList(
        raw.split(/\r?\n/),
        normalizeIgnorePrefix
      );
      this.syncScopeSaveUi();
      return;
    }
    if (key === "ignoreSuffixes") {
      const raw = String(value ?? "");
      this.rawRules.ignoreSuffixes = raw;
      this.bumpDraftSeq(["ignoreSuffixes"]);
      this.draft.ignoreSuffixes = normalizeIgnoreList(
        raw.split(/\r?\n/),
        normalizeIgnoreSuffix
      );
      this.syncScopeSaveUi();
      return;
    }
    const numeric = typeof value === "number" ? value : Number(value);
    if (key === "maxFileSizeMb") {
      this.bumpDraftSeq(["maxFileSizeMb"]);
      this.draft.maxFileSizeMb = clamped(
        numeric,
        1,
        4096,
        scopeDefaults.maxFileSizeMb
      );
      this.syncScopeSaveUi();
      return;
    }
    if (key === "mobileMaxTextKb") {
      this.bumpDraftSeq(["mobileMaxTextKb"]);
      this.draft.mobileMaxTextKb = clamped(
        numeric,
        16,
        10240,
        scopeDefaults.mobileMaxTextKb
      );
      this.syncScopeSaveUi();
      return;
    }
    if (key === "mobileMaxAttachmentMb") {
      this.bumpDraftSeq(["mobileMaxAttachmentMb"]);
      this.draft.mobileMaxAttachmentMb = clamped(
        numeric,
        1,
        2048,
        scopeDefaults.mobileMaxAttachmentMb
      );
      this.syncScopeSaveUi();
      return;
    }
    const text = typeof value === "string" ? value.trim() : "";
    if (key === "endpoint") this.draft.endpoint = text;
    else if (key === "region") this.draft.region = text;
    else if (key === "bucket") this.draft.bucket = text;
    else if (key === "root") this.draft.root = text;
    this.syncConnectionDirtyUi();
  }

  private promptEnable() {
    const a = this.actions;
    new Prompt(
      this.app,
      "解锁或创建仓库",
      [
        "同步口令",
        {
          label: "Secret Key（2SKD 新设备首次解锁必填，本机已保存可留空）",
          placeholder: "WGN1-…（本机已保存或创建新仓库可留空）",
          optional: true,
        },
      ],
      async ([password, secretKey]) => {
        const progress = new ProgressNotice("正在验证连接与口令…");
        try {
          const payload: Settings = {
            ...a.settings,
            ...cloneSettingsPatch(
              Object.fromEntries(
                connectionPatchKeys.map((k) => [k, this.draft[k]])
              ) as Partial<Settings>
            ),
          };
          const importedFields = this.importedExplicitFields
            ? [...this.importedExplicitFields]
            : undefined;
          if (importedFields) {
            for (const key of importedFields) {
              if (key === "configScopeConsent") continue;
              this.assignCopiedField(payload, key, this.draft);
            }
          }
          const confirmedConsent = this.confirmedImportedConsent;
          await a.enable(payload, this.resolvedCredentials(), password, {
            ...(secretKey?.trim() ? { secretKeyText: secretKey.trim() } : {}),
            ...(importedFields?.length ? { importedFields } : {}),
            ...(confirmedConsent
              ? { confirmedConfigScopeConsent: confirmedConsent }
              : {}),
          });
          this.confirmedImportedConsent = undefined;
          progress.done("已解锁并开始同步");
          this.resetDraft();
          this.refresh();
        } catch (err) {
          const text = `${classifyError(err).userMessage}${a.isLocked() ? "。当前同步已锁定，请检查配置并重新解锁。" : ""}`;
          progress.fail(text);
          throw new Error(text);
        }
      },
      "空前缀默认创建 2SKD 双秘密仓库（需先在弹窗备份恢复卡并回填 Secret Key 末组字符）。连接已有 2SKD 仓库且本机首次使用时需填入 Secret Key；经典 v1 仓库只需口令。",
      [
        {
          label: "从恢复卡回填 Secret Key",
          onClick: (setValue) => {
            const doc = this.containerEl?.ownerDocument;
            if (!doc) return;
            const picker = doc.createElement("input");
            picker.type = "file";
            picker.accept = ".json,.txt,application/json,text/plain";
            picker.addEventListener("change", () => {
              const file = picker.files?.[0];
              if (!file) return;
              void file
                .text()
                .then((text) => parseSecretKeyFromRecoveryInput(text))
                .then((sk) => {
                  setValue(1, sk);
                  new Notice("已从恢复卡文件回填 Secret Key");
                })
                .catch((err: unknown) => new Notice(message(err)));
            });
            picker.click();
          },
        },
        ...(a.importEncryptedSecretKey
          ? [
              {
                label: "从加密传输文本导入 Secret Key",
                onClick: (setValue: (index: number, value: string) => void) => {
                  const importFn = a.importEncryptedSecretKey;
                  if (!importFn) return;
                  const payload: Settings = {
                    ...a.settings,
                    ...cloneSettingsPatch(
                      Object.fromEntries(
                        connectionPatchKeys.map((k) => [k, this.draft[k]])
                      ) as Partial<Settings>
                    ),
                  };
                  const creds = this.resolvedCredentials();
                  new Prompt(
                    this.app,
                    "导入加密传输的 Secret Key",
                    [
                      {
                        label: "加密传输文本（wugan-sk:v1:…）",
                        secret: false,
                        placeholder: "粘贴扫码或复制得到的 wugan-sk:v1:…",
                      },
                      {
                        label: "传输解密口令",
                        secret: true,
                        placeholder: "生成二维码时设置的口令",
                      },
                    ],
                    async ([rawText, transferPassword]) => {
                      const imported = await importFn(
                        payload,
                        creds,
                        rawText,
                        transferPassword
                      );
                      setValue(1, imported.secretKey);
                      new Notice(
                        `已校验仓库与纪元（E${imported.epoch ?? 1}）并回填 Secret Key；请继续输入同步口令解锁`
                      );
                    },
                    "导入后将实时核验目标仓库的 vaultId、genesisSha256 与当前纪元一致性；E2+ 纪元仍需遵守恢复卡要求。"
                  ).open();
                },
              },
            ]
          : []),
      ]
    ).open();
  }

  private assignCopiedField(
    target: Settings,
    key: keyof Settings,
    source: Partial<Settings>
  ) {
    if (key in source && source[key] !== undefined) {
      const cloned = cloneSettingsPatch({
        [key]: source[key],
      } as Partial<Settings>);
      (target as Record<string, unknown>)[key] = cloned[key];
    }
  }

  private openEnable() {
    this.promptEnable();
  }

  private applyImportedBundle(bundle: ConfigBundle) {
    const importedKeys = Object.keys(bundle.settings).filter(
      (k): k is keyof Settings =>
        bundle.settings[k as keyof Settings] !== undefined &&
        k !== "configScopeConsent"
    );
    const sanitizedBundleSettings = cloneSettingsPatch(bundle.settings);
    delete sanitizedBundleSettings.configScopeConsent;
    this.importedExplicitFields = importedKeys;
    this.confirmedImportedConsent = undefined;
    this.draft = {
      ...this.actions.settings,
      ...scopePrefs(this.actions.settings),
      confirmIncomingDeletes: this.actions.settings.confirmIncomingDeletes,
      ...sanitizedBundleSettings,
      configScopeConsent: this.actions.settings.configScopeConsent,
    };
    this.syncRawRulesFromDraft();
    this.credentials = { ...bundle.credentials };
    this.credentialsDirty = true;
    this.refresh();
    const target = this.actions.desktop ? "desktop" : "mobile";
    if (
      requiresConfigScopeConfirmation(
        this.actions.settings,
        this.draft,
        target,
        { imported: true }
      )
    ) {
      new Notice(
        "导入的配置将开启或扩大 .obsidian 同步范围，请先确认范围后再解锁"
      );
      window.setTimeout(() => {
        new ConfigSelectionModal(
          this.app,
          this.draft,
          target,
          (selected, meta: ConfigSelectionSubmitMeta) => {
            const normalized = cloneConfigSelection(configSelection(selected));
            const consent = buildConfigScopeConsent(normalized, meta.target);
            this.draft = {
              ...this.draft,
              ...normalized,
              syncObsidianConfig: true,
              configScopeConsent: consent,
            };
            this.confirmedImportedConsent = consent;
            const nextFields = new Set(this.importedExplicitFields ?? []);
            nextFields.add("syncObsidianConfig");
            nextFields.add("configGroups");
            nextFields.add("pluginIds");
            this.importedExplicitFields = [...nextFields];
            this.refresh();
            window.setTimeout(() => this.openEnable(), 0);
          },
          false,
          {
            confirmToEnable: true,
            allowUnchangedConfirm: true,
            onCancel: () => {
              const preserved = configSelection(this.actions.settings);
              this.draft = {
                ...this.draft,
                syncObsidianConfig: this.actions.settings.syncObsidianConfig,
                ...cloneConfigSelection(preserved),
                configScopeConsent: this.actions.settings.configScopeConsent,
              };
              this.confirmedImportedConsent = undefined;
              this.importedExplicitFields = (
                this.importedExplicitFields ?? []
              ).filter(
                (k) =>
                  k !== "syncObsidianConfig" &&
                  k !== "configGroups" &&
                  k !== "pluginIds"
              );
              this.refresh();
              new Notice(
                "未确认扩大 .obsidian 配置同步范围，已保留本机原有配置同步设置"
              );
              window.setTimeout(() => this.openEnable(), 0);
            },
          }
        ).open();
      }, 0);
      return;
    }
    new Notice("已导入配置，请输入同步口令解锁并开始同步");
    window.setTimeout(() => this.openEnable(), 0);
  }

  private exportConfig() {
    const text = exportConfig(this.draft, this.resolvedCredentials());
    new ExportConfigModal(this.app, text).open();
  }

  private importConfig() {
    new ImportConfigModal(this.app, (bundle) => {
      this.applyImportedBundle(bundle);
    }).open();
  }

  private exportQrPairing() {
    const text = exportConfig(this.draft, this.resolvedCredentials());
    new QrPairExportModal(this.app, text).open();
  }

  private importQrPairing() {
    new QrPairImportModal(this.app, (bundle) => {
      this.applyImportedBundle(bundle);
    }).open();
  }

  private async lockNow() {
    await this.actions.lock();
    this.resetDraft();
    this.refresh();
  }

  private openConfigPicker(options?: {
    confirmToEnable?: boolean;
    onCancel?: () => void;
  }) {
    const target = this.actions.desktop ? "desktop" : "mobile";
    const confirmed = isConfigScopeConfirmed(this.draft, target);
    new ConfigSelectionModal(
      this.app,
      this.draft,
      target,
      (selected, meta: ConfigSelectionSubmitMeta) => {
        const normalized = cloneConfigSelection(configSelection(selected));
        const patch: Partial<Settings> = {
          ...normalized,
          configScopeConsent: buildConfigScopeConsent(normalized, meta.target),
          ...(meta.enableSync ? { syncObsidianConfig: true } : {}),
        };
        return this.saveQuickScope(patch, undefined, {
          refresh: true,
          rethrow: true,
        });
      },
      this.draft.syncObsidianConfig !== false,
      {
        confirmToEnable: options?.confirmToEnable === true,
        allowUnchangedConfirm: !confirmed,
        ...(options?.onCancel ? { onCancel: options.onCancel } : {}),
      }
    ).open();
  }

  private configPicker(setting: Setting) {
    const target = this.actions.desktop ? "desktop" : "mobile";
    const selection = configSelection(this.draft);
    const pluginSummary = selection.configGroups[target].includes("plugins")
      ? "全部其他插件（本体与 data.json，按端隔离）"
      : `${selection.pluginIds[target].length} 个插件 data.json`;
    const enabled = this.draft.syncObsidianConfig !== false;
    const confirmedText =
      !enabled && !isConfigScopeConfirmed(this.draft, target)
        ? "（尚未确认范围，开启前会先确认）"
        : !enabled
          ? "（当前已关闭，保存仅落盘不执行同步）"
          : "";
    setting
      .setDesc(
        `${this.actions.desktop ? "桌面端" : "移动端"}已选 ${selection.configGroups[target].length} 项配置分组；插件范围：${pluginSummary}。${confirmedText}`
      )
      .addButton((b) =>
        b.setButtonText("选择同步配置").onClick(() => {
          this.openConfigPicker();
        })
      );
  }

  private renderScopeSaveRow(setting: Setting) {
    this.scopeSaveDescEl = setting.descEl;
    setting.settingEl?.addClass?.("wugan-wrap-controls");
    setting
      .addButton((b) => {
        this.scopeDiscardBtn = b;
        b.setButtonText("放弃修改").onClick(() => this.discardRules());
      })
      .addButton((b) => {
        this.scopeSaveBtn = b;
        b.setButtonText("保存范围设置").onClick(() => this.saveScope());
      });
    this.syncScopeSaveUi();
  }

  private appendSecurityNote(
    descEl: HTMLElement | undefined,
    summary: string,
    body: string
  ) {
    if (!descEl?.createEl) return;
    const details = descEl.createEl("details", { cls: "wugan-security-note" });
    details.createEl("summary", { text: summary });
    details.createEl("p", { text: body });
  }

  private epochSecuritySummaryText() {
    if (this.epochSweepState?.kind === "active")
      return "存在进行中的旧纪元清扫任务 · 点击展开查看进度或继续";
    if (this.epochSweepState?.kind === "prepared")
      return "存在待确认的旧纪元清扫计划 · 点击展开核对并确认";
    const badge = this.actions.epochSecurityBadge?.();
    return badge ? `${badge} · 点击展开继续处理` : epochSectionSummary;
  }

  private syncEpochSweepStatusUi() {
    if (isElementActuallyVisible(this.epochSecurityDescEl)) {
      this.epochSecurityDescEl!.textContent = this.epochSecuritySummaryText();
      const alert =
        this.epochSweepState?.kind === "active" ||
        this.epochSweepState?.kind === "prepared" ||
        Boolean(this.actions.epochSecurityBadge?.());
      this.epochSecurityDescEl!.toggleClass?.("wugan-dirty-desc", alert);
    }
    if (
      isElementActuallyVisible(this.epochSweepStatusEl) &&
      this.epochSweepState
    ) {
      this.epochSweepStatusEl!.textContent = this.epochSweepState.text;
      this.epochSweepStatusEl!.toggleClass?.(
        "wugan-sweep-status-active",
        this.epochSweepState.kind === "active" ||
          this.epochSweepState.kind === "prepared"
      );
    }
  }

  private prepareOpenState() {
    if (this.reopen) {
      this.reopen = false;
      this.resetDraft();
    }
    if (
      !this.epochSecurityUserToggled &&
      !this.epochSecurityOpen &&
      this.actions.shouldSurfaceEpochSecurity?.()
    ) {
      this.epochSecurityOpen = true;
    }
  }

  private disconnectVisibilityObservers() {
    this.epochSweepVisibilityObserver?.disconnect();
    this.epochSweepVisibilityObserver = undefined;
    this.epochSweepMutationObserver?.disconnect();
    this.epochSweepMutationObserver = undefined;
    this.epochSweepObservedEl = undefined;
  }

  private applyEpochSweepStatus(res: EpochSweepStatusInfo) {
    this.epochSweepState = res;
    if (
      res.kind === "active" &&
      !this.epochSecurityUserToggled &&
      !this.epochSecurityOpen
    ) {
      this.epochSecurityOpen = true;
      this.refresh();
      return;
    }
    this.syncEpochSweepStatusUi();
  }

  private activateSweepStatusSession() {
    if (!this.epochSweepSessionActive) {
      this.epochSweepSessionActive = true;
      this.epochSweepUnsubscribe = this.actions.subscribeEpochSweepStatus?.(
        (status) => {
          if (!this.epochSweepSessionActive) return;
          this.epochSweepLoadToken += 1;
          this.epochSweepLoadedInSession = true;
          this.applyEpochSweepStatus(status);
        }
      );
    }
    this.ensureEpochSweepStatusLoaded();
  }

  private deactivateSweepStatusSession() {
    this.epochSweepSessionActive = false;
    this.epochSweepLoadedInSession = false;
    this.epochSweepLoadToken += 1;
    this.epochSweepState = undefined;
    this.epochSweepUnsubscribe?.();
    this.epochSweepUnsubscribe = undefined;
    this.disconnectVisibilityObservers();
  }

  private observeNativeVisibility(el: HTMLElement | undefined) {
    if (!el || this.epochSweepSessionActive) return;
    if (isElementActuallyVisible(el)) {
      this.disconnectVisibilityObservers();
      this.activateSweepStatusSession();
      return;
    }
    if (this.epochSweepObservedEl === el) return;
    this.disconnectVisibilityObservers();
    this.epochSweepObservedEl = el;
    const check = () => {
      if (isElementActuallyVisible(el)) {
        this.disconnectVisibilityObservers();
        this.activateSweepStatusSession();
      }
    };
    if (typeof IntersectionObserver !== "undefined") {
      this.epochSweepVisibilityObserver = new IntersectionObserver(
        (entries) => {
          if (
            entries.some((e) => e.isIntersecting) ||
            isElementActuallyVisible(el)
          )
            check();
        }
      );
      this.epochSweepVisibilityObserver.observe(el);
    }
    if (typeof MutationObserver !== "undefined") {
      const root = el.ownerDocument?.body;
      if (root) {
        this.epochSweepMutationObserver = new MutationObserver(check);
        this.epochSweepMutationObserver.observe(root, {
          attributes: true,
          childList: true,
          subtree: true,
        });
      }
    }
  }

  private reloadEpochSweepStatus() {
    this.epochSweepLoadedInSession = false;
    this.ensureEpochSweepStatusLoaded();
  }

  private ensureEpochSweepStatusLoaded() {
    if (this.epochSweepLoadedInSession) return;
    this.epochSweepLoadedInSession = true;
    const loader = this.actions.getEpochSweepStatus;
    const legacyLoader = this.actions.getEpochSweepStatusSummary;
    if (!loader && !legacyLoader) return;
    const token = ++this.epochSweepLoadToken;
    const promise: Promise<EpochSweepStatusInfo> = loader
      ? loader()
      : legacyLoader!().then((text) => ({ kind: "preparing", text }));
    void promise.then(
      (res) => {
        if (token !== this.epochSweepLoadToken) return;
        this.applyEpochSweepStatus(res);
      },
      () => {
        if (token !== this.epochSweepLoadToken) return;
        this.epochSweepState = { kind: "error", text: "清扫状态读取失败" };
        this.syncEpochSweepStatusUi();
      }
    );
  }

  private saveScope() {
    const snapshot = cloneSettingsPatch(scopeRulesOnly(this.draft));
    const seq = this.markCommitSeq(ruleKeys);
    this.commitPatch(snapshot)
      .then(() => {
        let changedAny = false;
        for (const key of ruleKeys) {
          if (
            this.fieldCommitSeq.get(key) === seq &&
            this.fieldDraftSeq.get(key) === seq
          ) {
            this.applyPatchValueToDraft(key, this.actions.settings);
            changedAny = true;
          }
        }
        if (changedAny) {
          this.syncRawRulesFromDraft();
          this.refresh();
        }
      })
      .catch((err: unknown) => {
        const committed =
          typeof err === "object" &&
          err !== null &&
          (err as { committed?: unknown }).committed === true;
        if (committed) {
          let changedAny = false;
          for (const key of ruleKeys) {
            if (
              this.fieldCommitSeq.get(key) === seq &&
              this.fieldDraftSeq.get(key) === seq
            ) {
              this.applyPatchValueToDraft(key, this.actions.settings);
              changedAny = true;
            }
          }
          if (changedAny) {
            this.syncRawRulesFromDraft();
            this.refresh();
          }
        }
        new Notice(message(err));
      });
  }

  private setCollapseA11y(
    button: ButtonComponent,
    expanded: boolean,
    controlsId: string,
    label: string
  ) {
    button.buttonEl?.setAttribute?.("aria-expanded", String(expanded));
    button.buttonEl?.setAttribute?.("aria-controls", controlsId);
    button.buttonEl?.setAttribute?.("aria-label", label);
  }

  // 3. Single source of truth: both Obsidian 1.13+ native UI and legacy renderer consume these groups.
  // Zero async I/O or sweep-status loading here so settings search indexing never hits IndexedDB.
  getSettingDefinitions(): SettingDefinitionItem[] {
    const a = this.actions;
    this.prepareOpenState();
    const hasSecurityActions = true;
    const groups: SettingDefinitionGroup[] = [
      {
        type: "group",
        id: "status",
        heading: "状态",
        items: [
          {
            id: "sync-status",
            name: "同步状态",
            render: (setting) => {
              setting.settingEl.empty();
              setting.settingEl.createEl("p", {
                text: a.statusSummary(),
                cls: "wugan-status-summary",
              });
            },
          },
        ],
      },
      {
        type: "group",
        id: "connection",
        heading: "连接与加密",
        cls: "wugan-connection-card",
        items: [
          {
            id: "connection-toggle",
            name: "服务商、存储桶与密钥",
            desc: this.connectionSummaryText(),
            render: (setting) => {
              this.connectionSummaryEl = setting.descEl;
              setting.settingEl?.addClass?.("wugan-wrap-controls");
              setting.settingEl?.addClass?.("wugan-connection-header");
              const cardEl = setting.settingEl?.closest?.(
                ".wugan-connection-card"
              );
              cardEl?.toggleClass?.("is-open", this.connectionOpen);
              cardEl?.setAttribute?.("id", this.cardIds.connection);
              setting.addButton((b) => {
                b.setButtonText("测试连接").onClick(() => {
                  void this.testConnection();
                });
                b.setTooltip?.(connectionHint);
              });
              setting.addButton((b) => {
                b.setButtonText(this.connectionOpen ? "收起" : "展开")
                  .setClass("wugan-collapse-btn")
                  .onClick(() => {
                    this.connectionOpen = !this.connectionOpen;
                    this.refresh();
                  });
                this.setCollapseA11y(
                  b,
                  this.connectionOpen,
                  this.cardIds.connection,
                  `${this.connectionOpen ? "收起" : "展开"}连接与加密设置`
                );
              });
            },
          },
          {
            id: "cloud-preset",
            name: "云存储一键预设（按个人成本排序）",
            desc: "个人推荐 Cloudflare R2（10 GB 免费 + 零流出流量费 + 原生 If-Match）；选择后自动填入模板，只需补全账户 ID 与桶名。",
            visible: () => this.connectionOpen,
            render: (setting) => {
              const presetOptions: Record<string, string> = {
                "": "选择预设以快速填充…",
              };
              for (const preset of CLOUD_PRESETS) {
                presetOptions[preset.id] = preset.label;
              }
              setting.addDropdown((d) =>
                d
                  .addOptions(presetOptions)
                  .setValue("")
                  .onChange((id) => {
                    const preset = CLOUD_PRESETS.find((p) => p.id === id);
                    if (!preset) return;
                    this.draft.provider = preset.provider;
                    this.draft.endpoint = preset.endpoint;
                    this.draft.region = preset.region;
                    if (preset.virtualHost !== undefined) {
                      this.draft.virtualHost = preset.virtualHost;
                    }
                    new Notice(`${preset.label}：${preset.hint}`, 8000);
                    this.refresh();
                  })
              );
            },
          },
          {
            name: "服务商",
            visible: () => this.connectionOpen,
            control: {
              type: "dropdown",
              key: "provider",
              options: providerOptions,
            },
          },
          {
            id: "oss-env-hint",
            name: "阿里云 OSS 环境要求",
            desc: OSS_ENVIRONMENT_HINT,
            visible: () => this.connectionOpen && this.draft.provider === "oss",
          },
          {
            name: "服务地址（含 https://，不含桶名）",
            visible: () => this.connectionOpen,
            desc:
              this.draft.provider === "oss"
                ? "阿里云 OSS 自动使用桶名子域名。例如地域 cn-hangzhou 的服务地址为 https://oss-cn-hangzhou.aliyuncs.com。"
                : undefined,
            control: { type: "text", key: "endpoint" },
          },
          {
            name: "区域（OSS 示例 cn-hangzhou）",
            visible: () =>
              this.connectionOpen && this.draft.provider !== "webdav",
            control: { type: "text", key: "region" },
          },
          {
            name: "存储桶",
            visible: () =>
              this.connectionOpen && this.draft.provider !== "webdav",
            control: { type: "text", key: "bucket" },
          },
          {
            name: "远端目录前缀（可选）",
            visible: () => this.connectionOpen,
            control: { type: "text", key: "root" },
          },
          {
            name: "Access Key ID / WebDAV 用户名",
            visible: () => this.connectionOpen,
            desc: credentialDesc,
            control: { type: "secret", key: "accessKeyId" },
          },
          {
            name: "Secret Access Key / WebDAV 应用密码",
            visible: () => this.connectionOpen,
            desc: credentialDesc,
            control: { type: "secret", key: "secretAccessKey" },
          },
          {
            name: "使用桶名子域名",
            visible: () =>
              this.connectionOpen &&
              this.draft.provider !== "webdav" &&
              this.draft.provider !== "oss",
            control: { type: "toggle", key: "virtualHost" },
          },
          {
            id: "encryption-unlock",
            name: "端到端加密",
            visible: () => this.connectionOpen,
            desc: this.isConnectionDirty()
              ? connectionDirtyDesc
              : encryptionDesc,
            render: (setting) => {
              this.connectionDescEl = setting.descEl;
              this.syncConnectionDirtyUi();
              setting.addButton((b) =>
                b
                  .setButtonText("保存连接并解锁")
                  .setCta()
                  .onClick(() => this.openEnable())
              );
            },
          },
        ],
      },
      {
        type: "group",
        id: "behavior",
        heading: "常规行为",
        items: [
          {
            name: "定时检查远端",
            desc: backgroundDesc,
            control: { type: "toggle", key: "background" },
          },
          {
            name: "确认云端批量删除",
            desc: confirmDeleteDesc,
            control: { type: "toggle", key: "confirmIncomingDeletes" },
          },
          {
            name: "记录行级设备归属",
            desc: recordLineBlameDesc,
            control: { type: "toggle", key: "recordLineBlame" },
          },
          {
            name: "编辑器当前行显示归属提示",
            desc: showInlineBlameDesc,
            control: { type: "toggle", key: "showInlineBlame" },
          },
        ],
      },
      {
        type: "group",
        id: "scope",
        heading: "同步范围",
        items: [
          {
            id: "sync-obsidian-config",
            name: "同步 .obsidian 配置与插件",
            desc: obsidianConfigDesc,
            render: (setting) => {
              setting.addToggle((t) => {
                this.syncObsidianConfigToggle = t;
                t.setValue(this.draft.syncObsidianConfig !== false).onChange(
                  (v) => {
                    this.setControlValue("syncObsidianConfig", v);
                  }
                );
              });
            },
          },
          {
            id: "config-picker",
            name: "配置分组与社区插件",
            render: (setting) => this.configPicker(setting),
          },
        ],
      },
      // 4. Unified accordion card binding header toggle, child rules, and save bar together.
      {
        type: "group",
        id: "scope-rules",
        cls: "wugan-scope-rules-card",
        items: [
          {
            id: "scope-rules-toggle",
            name: "忽略规则与体积上限",
            desc: scopeRulesSummary(this.draft),
            render: (setting) => {
              this.scopeSummaryEl = setting.descEl;
              const open = this.scopeRulesOpen || this.isRulesDirty();
              setting.settingEl?.addClass?.("wugan-scope-rules-header");
              const cardEl = setting.settingEl?.closest?.(
                ".wugan-scope-rules-card"
              );
              cardEl?.toggleClass?.("is-open", open);
              cardEl?.setAttribute?.("id", this.cardIds.scopeRules);
              setting.addButton((b) => {
                b.setButtonText(this.scopeRulesOpen ? "收起" : "展开")
                  .setClass("wugan-collapse-btn")
                  .onClick(() => {
                    this.scopeRulesOpen = !this.scopeRulesOpen;
                    this.refresh();
                  });
                this.setCollapseA11y(
                  b,
                  this.scopeRulesOpen,
                  this.cardIds.scopeRules,
                  `${this.scopeRulesOpen ? "收起" : "展开"}忽略规则与体积上限`
                );
              });
            },
          },
          {
            name: "忽略目录前缀（每行一个）",
            desc: "按目录前缀忽略本机与远端路径，例如 archive 或 附件/旧资料；留空表示不额外忽略。",
            visible: () => this.scopeRulesOpen,
            control: {
              type: "textarea",
              key: "ignorePrefixes",
              placeholder: "archive\n附件/旧资料",
              rows: 3,
            },
          },
          {
            name: "忽略后缀（每行一个）",
            desc: "按文件名后缀忽略路径，例如 .log 或 .bak；不区分大小写。",
            visible: () => this.scopeRulesOpen,
            control: {
              type: "textarea",
              key: "ignoreSuffixes",
              placeholder: ".log\n.bak",
              rows: 3,
            },
          },
          {
            name: "单文件放行（每行一个）",
            desc: "完整路径优先于自定义忽略规则，仍受系统保护和大小限制。",
            visible: () => this.scopeRulesOpen,
            control: {
              type: "textarea",
              key: "allowPaths",
              placeholder: "archive/note.md",
              rows: 2,
            },
          },
          {
            name: "本机单文件体积上限（MB）",
            desc: "超过上限的文件不会上传，也不会因本地缺失而误删云端版本。",
            visible: () => this.scopeRulesOpen,
            control: {
              type: "number",
              key: "maxFileSizeMb",
              min: 1,
              max: 4096,
            },
          },
          {
            name: "移动端文本文件上限（KB）",
            desc: "仅移动端生效：文本类文件超过上限时跳过入站写盘。",
            visible: () => this.scopeRulesOpen,
            control: {
              type: "number",
              key: "mobileMaxTextKb",
              min: 16,
              max: 10240,
            },
          },
          {
            name: "移动端附件上限（MB）",
            desc: mobileAttachmentDesc,
            visible: () => this.scopeRulesOpen,
            control: {
              type: "number",
              key: "mobileMaxAttachmentMb",
              min: 1,
              max: 2048,
            },
          },
          {
            id: "scope-apply",
            name: "应用范围规则",
            desc: this.isRulesDirty() ? scopeDirtyDesc : scopeSavedDesc,
            visible: () => this.scopeRulesOpen || this.isRulesDirty(),
            render: (setting) => this.renderScopeSaveRow(setting),
          },
        ],
      },
      {
        type: "group",
        id: "security",
        heading: "密钥与安全",
        cls: "wugan-security-card",
        visible: hasSecurityActions,
        items: [
          {
            id: "key-management",
            name: "密钥管理",
            desc: keyManagementDesc,
            render: (setting) => {
              setting.settingEl?.addClass?.("wugan-btn-row");
              this.appendSecurityNote(
                setting.descEl,
                "改密边界说明",
                "普通改密仅重新包裹同一主密钥，不撤销已解锁设备或已泄露 Secret Key 的解密能力；如 Secret Key 泄露，请使用下方「密钥撤销（切新纪元）」。"
              );
              setting
                .addButton((b) =>
                  b.setButtonText("修改口令").onClick(a.changePassword)
                )
                .addButton((b) =>
                  b.setButtonText("锁定").onClick(() => {
                    void this.lockNow();
                  })
                );
            },
          },
          {
            id: "upgrade-v2",
            name: "升级老库到 v2（2SKD）",
            desc: "原地升级为 2SKD（保留全部笔记无需重传），升级后旧版 v1 客户端将无法继续写入。",
            visible: () => Boolean(a.canUpgradeToV2?.() && a.upgradeToV2),
            render: (setting) => {
              if (!a.upgradeToV2) return;
              const upgrade = a.upgradeToV2;
              setting.settingEl?.addClass?.("wugan-btn-row");
              this.appendSecurityNote(
                setting.descEl,
                "升级细节",
                "升级会生成 Secret Key 与恢复卡并在远端原子写入 vault-v2.json，原 vault.json 保留作指纹锚点。WebDAV 等不支持原子条件写的后端不支持原地升级。"
              );
              setting.addButton((b) =>
                b
                  .setButtonText("升级到 2SKD（v2）")
                  .setCta()
                  .onClick(() => upgrade())
              );
            },
          },
          {
            id: "recovery-v2",
            name: "2SKD 密钥恢复",
            desc: recoveryV2Summary,
            visible: () =>
              Boolean(a.recoverPasswordV2 || a.rotateRecoveryKeyV2),
            render: (setting) => {
              setting.settingEl?.addClass?.("wugan-btn-row");
              this.appendSecurityNote(
                setting.descEl,
                "恢复与轮换边界",
                "忘记口令恢复需 Recovery Key + Secret Key（锁定态可用）。轮换恢复密钥会生成新恢复卡并更新最新包裹版本，但不可变创世与历史日志中的旧包裹仍可被旧恢复密钥解开同一主密钥；要彻底撤销旧恢复密钥与旧主密钥解密能力，请执行下方「密钥撤销（切新纪元）」（或迁移至全新仓库）。"
              );
              if (a.recoverPasswordV2) {
                const recover = a.recoverPasswordV2;
                setting.addButton((b) =>
                  b.setButtonText("忘记口令恢复").onClick(() => recover())
                );
              }
              if (a.rotateRecoveryKeyV2) {
                const rotate = a.rotateRecoveryKeyV2;
                setting.addButton((b) => {
                  b.setButtonText("轮换恢复密钥").onClick(() => rotate());
                  if (a.isLocked()) {
                    b.setDisabled(true);
                    b.setTooltip?.("请先解锁 2SKD 仓库");
                  }
                });
              }
            },
          },
        ],
      },
      {
        type: "group",
        id: "security-epoch",
        cls: "wugan-epoch-security-card",
        visible: () =>
          Boolean(
            a.openEpochCutover ||
              a.importEpochCard ||
              a.showEpochCard ||
              a.showLocalSecretKey ||
              a.openEpochJoin ||
              a.openEpochArchive ||
              a.openEpochSweep
          ),
        items: [
          {
            id: "epoch-security-toggle",
            name: "密钥纪元安全与旧纪元清扫",
            desc: this.epochSecuritySummaryText(),
            render: (setting) => {
              setting.settingEl?.addClass?.("wugan-epoch-security-header");
              setting.settingEl?.addClass?.("wugan-btn-row");
              const cardEl = setting.settingEl?.closest?.(
                ".wugan-epoch-security-card"
              );
              cardEl?.toggleClass?.("is-open", this.epochSecurityOpen);
              cardEl?.setAttribute?.("id", this.cardIds.epochSecurity);
              this.epochSecurityDescEl = setting.descEl;
              if (
                this.epochSweepState?.kind === "active" ||
                this.epochSweepState?.kind === "prepared" ||
                a.epochSecurityBadge?.()
              ) {
                setting.descEl?.toggleClass?.("wugan-dirty-desc", true);
              }
              if (a.importEpochCard) {
                const importCard = a.importEpochCard;
                setting.addButton((b) =>
                  b.setButtonText("导入纪元恢复卡").onClick(() => importCard())
                );
              }
              setting.addButton((b) => {
                b.setButtonText(this.epochSecurityOpen ? "收起" : "展开")
                  .setClass("wugan-collapse-btn")
                  .onClick(() => {
                    this.epochSecurityUserToggled = true;
                    this.epochSecurityOpen = !this.epochSecurityOpen;
                    this.refresh();
                  });
                this.setCollapseA11y(
                  b,
                  this.epochSecurityOpen,
                  this.cardIds.epochSecurity,
                  `${this.epochSecurityOpen ? "收起" : "展开"}密钥纪元安全与旧纪元清扫`
                );
              });
              this.observeNativeVisibility(setting.settingEl);
            },
          },
          {
            id: "epoch-cutover",
            name: "密钥撤销（切新纪元）",
            desc: epochCutoverSummary,
            visible: () =>
              this.epochSecurityOpen && Boolean(a.openEpochCutover),
            render: (setting) => {
              if (!a.openEpochCutover) return;
              const cutover = a.openEpochCutover;
              setting.settingEl?.addClass?.("wugan-epoch-subitem");
              setting.settingEl?.addClass?.("wugan-btn-row");
              this.appendSecurityNote(
                setting.descEl,
                "切钥前提与威胁边界（C7 / C8 / C8-1）",
                "发起前请确认其他设备均已升级至 0.4.0+ 或已停用（C8），且先完成普通同步（C7 仅只读核验，绝不自动 pull/push 删除差异）；所有撤销远端写入均要求桶版本控制严格为 disabled。安全边界（C8-1）：本协议仅约束 0.4.0+ 本插件客户端，不承诺阻止 0.3.x 旧版或持有桶 AK/SK 的外部程序。切钥向导会在准备与激活前再次强校验。"
              );
              setting.addButton((b) => {
                b.setButtonText("密钥撤销（切新纪元）").onClick(() =>
                  cutover()
                );
                if (a.isLocked()) {
                  b.setDisabled(true);
                  b.setTooltip?.("请先解锁 2SKD 仓库后再切新纪元");
                }
              });
            },
          },
          {
            id: "local-secret-key-transfer",
            name: "查看 / 扫码传输本机 Secret Key",
            desc: "E1 与 E2+ 通用：需重新输入当前同步口令验证后，可复制或生成加密二维码传给新设备（本机不含 Recovery Key）。",
            visible: () =>
              this.epochSecurityOpen && Boolean(a.showLocalSecretKey),
            render: (setting) => {
              if (!a.showLocalSecretKey) return;
              const showSk = a.showLocalSecretKey;
              setting.settingEl?.addClass?.("wugan-epoch-subitem");
              setting.settingEl?.addClass?.("wugan-btn-row");
              setting.addButton((b) => {
                b.setButtonText("查看 / 扫码传输").onClick(() => showSk());
                if (a.isLocked()) {
                  b.setDisabled(true);
                  b.setTooltip?.("请先解锁 2SKD 仓库");
                }
              });
            },
          },
          {
            id: "epoch-export-card",
            name: "导出当前纪元恢复卡",
            desc:
              a.isLocked() || a.isEpochMulti?.() === false
                ? "需已解锁、处于第 2 纪元及以上且本机保存 Secret Key 后可导出。"
                : epochExportCardSummary,
            visible: () => this.epochSecurityOpen && Boolean(a.showEpochCard),
            render: (setting) => {
              if (!a.showEpochCard) return;
              const showCard = a.showEpochCard;
              setting.settingEl?.addClass?.("wugan-epoch-subitem");
              setting.settingEl?.addClass?.("wugan-btn-row");
              this.appendSecurityNote(
                setting.descEl,
                "恢复卡保管",
                "恢复卡含当前纪元 Secret Key，须离线保管，切勿与云存储 AK/SK 或同步口令放在一起。"
              );
              setting.addButton((b) => {
                b.setButtonText("导出当前纪元恢复卡").onClick(() => showCard());
                if (a.isLocked() || a.isEpochMulti?.() === false) {
                  b.setDisabled(true);
                  b.setTooltip?.("需已解锁且处于第 2 纪元及以上");
                }
              });
            },
          },
          {
            id: "epoch-join",
            name: "纪元加入对账",
            desc: epochJoinSummary,
            visible: () => this.epochSecurityOpen && Boolean(a.openEpochJoin),
            render: (setting) => {
              if (!a.openEpochJoin) return;
              const join = a.openEpochJoin;
              setting.settingEl?.addClass?.("wugan-epoch-subitem");
              setting.settingEl?.addClass?.("wugan-btn-row");
              this.appendSecurityNote(
                setting.descEl,
                "并入规则（C-BOUND-3）",
                "仅严格 fresh 空库可免三方加入对账；跨纪元未完成 epochReadyForSync 或存在 join/fresh 标记时，普通同步与写入口一律拒绝。若刚切纪元尚未并入，也可先点上方「导入纪元恢复卡」。"
              );
              setting.addButton((b) => {
                b.setButtonText("纪元加入对账").onClick(() => join());
                if (a.isLocked() && !a.shouldSurfaceEpochSecurity?.()) {
                  b.setTooltip?.(
                    "若已显式锁定请先解锁，或用「导入纪元恢复卡」继续对账"
                  );
                }
              });
            },
          },
          {
            id: "epoch-archive",
            name: "旧对账归档",
            desc: epochArchiveSummary,
            visible: () =>
              this.epochSecurityOpen && Boolean(a.openEpochArchive),
            render: (setting) => {
              if (!a.openEpochArchive) return;
              const archive = a.openEpochArchive;
              setting.settingEl?.addClass?.("wugan-epoch-subitem");
              setting.settingEl?.addClass?.("wugan-btn-row");
              setting.addButton((b) =>
                b.setButtonText("导出旧对账归档").onClick(() => archive())
              );
            },
          },
          {
            id: "epoch-sweep",
            name: "旧纪元数据清扫（手动 · 远端删除）",
            desc: epochSweepSummary,
            visible: () => this.epochSecurityOpen && Boolean(a.openEpochSweep),
            render: (setting) => {
              if (!a.openEpochSweep) return;
              const sweep = a.openEpochSweep;
              setting.settingEl?.addClass?.("wugan-epoch-subitem");
              setting.settingEl?.addClass?.("wugan-danger-row");
              setting.settingEl?.addClass?.("wugan-btn-row");
              this.appendSecurityNote(
                setting.descEl,
                "清扫前提与非承诺边界",
                "绝不删除未激活候选前缀；仅删除已激活且被后续认证纪元取代的旧纪元固定前缀。生成计划、恢复执行及每批（≤50 key）删除前均须通过 PreSweepRecheck，新增残留须重新确认新 planSha256。被撤销者外拷副本与桶 AK/SK 泄露者不在承诺内，不宣称外部迟到写入已清除。"
              );
              if (this.epochSweepState && setting.descEl?.createEl) {
                const statusEl = setting.descEl.createEl("div", {
                  cls: "wugan-sweep-status",
                  text: this.epochSweepState.text,
                });
                if (
                  this.epochSweepState.kind === "active" ||
                  this.epochSweepState.kind === "prepared"
                )
                  statusEl.addClass?.("wugan-sweep-status-active");
                this.epochSweepStatusEl = statusEl;
              }
              setting.addButton((b) => {
                b.setButtonText("手动清扫旧纪元")
                  .setWarning()
                  .onClick(() => sweep(() => this.reloadEpochSweepStatus()));
                if (a.isLocked() || a.isEpochMulti?.() === false) {
                  b.setDisabled(true);
                  b.setTooltip?.("需解锁且处于第 2 纪元及以上");
                }
              });
            },
          },
        ],
      },
      {
        type: "group",
        id: "transfer",
        heading: "配置迁移",
        items: [
          {
            id: "config-transfer",
            name: "导出与配对",
            desc: "桌面端与手机端均支持导出/导入加密配置，以及生成/扫描加密配对二维码自由配对。包含同步范围规则，不含同步口令、2SKD Secret Key 与本地密钥。",
            render: (setting) => {
              setting.settingEl?.addClass?.("wugan-wrap-controls");
              setting
                .addButton((b) =>
                  b.setButtonText("导出配置").onClick(() => this.exportConfig())
                )
                .addButton((b) =>
                  b.setButtonText("导入配置").onClick(() => this.importConfig())
                )
                .addButton((b) =>
                  b
                    .setButtonText("生成配对二维码")
                    .onClick(() => this.exportQrPairing())
                )
                .addButton((b) =>
                  b
                    .setButtonText("扫码导入配对")
                    .onClick(() => this.importQrPairing())
                );
            },
          },
        ],
      },
      {
        type: "group",
        id: "advanced",
        heading: "高级与诊断",
        items: [
          {
            id: "cloud-cleanup",
            name: "云端存储分析与清理预览",
            desc: cleanupHint,
            visible: () => a.desktop,
            render: (setting) => {
              setting.addButton((b) =>
                b.setButtonText("预览清理").onClick(a.clean)
              );
            },
          },
          {
            id: "local-recovery",
            name: "本地恢复与诊断",
            desc: "仅清理本机同步元数据，绝不删除本地笔记或云端数据。",
            render: (setting) => {
              setting.settingEl.empty();
              setting.settingEl?.addClass?.("wugan-wrap-controls");
              this.renderAdvanced(setting.settingEl);
            },
          },
        ],
      },
    ];
    return groups;
  }

  display() {
    this.scopeRulesOpen = false;
    this.connectionOpen = false;
    this.epochSecurityUserToggled = false;
    this.epochSecurityOpen = false;
    this.deactivateSweepStatusSession();
    this.prepareOpenState();
    this.activateSweepStatusSession();
    this.renderLegacy();
  }

  hide() {
    this.scopeRulesOpen = false;
    this.connectionOpen = false;
    this.epochSecurityOpen = false;
    this.epochSecurityUserToggled = false;
    this.deactivateSweepStatusSession();
    this.reopen = true;
    this.clearLiveRefs();
    super.hide();
  }

  private renderLegacyItem(el: HTMLElement, item: SettingGroupItem) {
    if ("type" in item || !isVisible(item.visible)) return;
    const setting = new Setting(el).setName(item.name);
    if (typeof item.desc === "string" || item.desc) {
      setting.setDesc(item.desc);
    }
    if ("render" in item && item.render) {
      item.render(setting, {} as never);
      return;
    }
    if (!("control" in item && item.control)) return;
    const control = item.control;
    if (control.type === "dropdown") {
      setting.addDropdown((d) => {
        if (control.options) d.addOptions(control.options);
        d.setValue(String(this.getControlValue(control.key) ?? "")).onChange(
          (v) => {
            this.setControlValue(control.key, v);
          }
        );
      });
    } else if (control.type === "text") {
      setting.addText((t) => {
        if (control.placeholder) t.setPlaceholder(control.placeholder);
        t.setValue(String(this.getControlValue(control.key) ?? "")).onChange(
          (v) => {
            this.setControlValue(control.key, v);
          }
        );
      });
    } else if (control.type === "textarea") {
      setting.addTextArea((t) => {
        if (control.placeholder) t.inputEl.placeholder = control.placeholder;
        if (control.rows) t.inputEl.rows = control.rows;
        t.setValue(String(this.getControlValue(control.key) ?? "")).onChange(
          (v) => {
            this.setControlValue(control.key, v);
          }
        );
      });
    } else if (control.type === "number") {
      setting.addText((t) => {
        t.inputEl.type = "number";
        if (control.min !== undefined) t.inputEl.min = String(control.min);
        if (control.max !== undefined) t.inputEl.max = String(control.max);
        t.setValue(String(this.getControlValue(control.key) ?? "")).onChange(
          (v) => {
            this.setControlValue(control.key, Number(v));
          }
        );
      });
    } else if (control.type === "toggle") {
      setting.addToggle((t) =>
        t.setValue(this.getControlValue(control.key) === true).onChange((v) => {
          this.setControlValue(control.key, v);
        })
      );
    } else if (control.type === "secret" && isCredentialKey(control.key)) {
      const key = control.key;
      setting.addText((t) => {
        t.inputEl.type = "password";
        t.setValue(this.credentials[key]).onChange((v) => {
          this.updateCredential(key, v);
        });
      });
    }
  }

  private renderLegacy() {
    this.clearLiveRefs();
    const el = this.containerEl;
    el.empty();
    for (const entry of this.getSettingDefinitions()) {
      if (!("type" in entry && entry.type === "group")) continue;
      if (!isVisible(entry.visible)) continue;
      const items = (entry.items ?? []).filter(
        (item) => !("type" in item) && isVisible(item.visible)
      );
      if (!items.length) continue;
      if (entry.heading) {
        new Setting(el).setHeading().setName(entry.heading);
      }
      const targetEl = entry.cls ? el.createDiv({ cls: entry.cls }) : el;
      for (const item of items) {
        this.renderLegacyItem(targetEl, item);
      }
    }
  }

  private renderAdvanced(el: HTMLElement) {
    const details = el.createEl("details", { cls: "wugan-advanced-recovery" });
    details.createEl("summary", {
      text: "高级：本地恢复（仅清理本机同步状态）",
    });
    details.createEl("p", {
      text: "以下操作都不会删除本地笔记或云端对象。请仅在换桶、误删隔离文件或旧状态不可信时使用。",
    });
    const actions = details.createDiv({
      cls: "wugan-advanced-recovery-actions",
    });
    const button = (
      text: string,
      confirmText: string,
      run: () => Promise<void>
    ) => {
      actions
        .createEl("button", { text, cls: "mod-warning" })
        .addEventListener("click", () => {
          new ConfirmOverwriteModal(this.app, {
            title: text,
            description: confirmText,
            paths: [],
            confirmText: "确认",
            onConfirm: () =>
              void run().catch((err: unknown) => new Notice(message(err))),
          }).open();
        });
    };
    button(
      "确认并解除隔离保护阻断",
      "确认解除隔离保护阻断？只会移除指向已不存在隔离文件的本地保护记录并重新允许出站，不会修改本地笔记或云端数据。",
      this.actions.clearIsolationBlock
    );
    button(
      "重置本机同步索引（保留当前远端并重新对齐）",
      "确认重置本机同步索引？将清空待同步队列与本地基线并重新对齐当前远端；本地笔记与云端数据不会删除。若存在未解决冲突、未完成冲突解决或恢复事务，本操作会被拒绝，请先处理或另存这些记录。",
      this.actions.resetLocalIndex
    );
    button(
      "解绑当前远端仓库（切换新桶/新前缀）",
      "确认解绑当前远端仓库？将清除本机保存的仓库标识、加密子密钥和已存云存储凭据并停止同步；本地笔记与云端数据不会删除。若存在未解决冲突或未完成的恢复事务，本操作会被拒绝以保护仅存于冲突记录中的版本。",
      this.actions.unbindRemote
    );
    if (this.actions.openDiagnosticReport) {
      const openDiag = this.actions.openDiagnosticReport;
      const viewDiagBtn = actions.createEl("button", {
        text: "查看诊断与预检报告",
      });
      viewDiagBtn.addEventListener("click", () => openDiag());
    }
    if (this.actions.exportDiagnostics) {
      const exportDiag = this.actions.exportDiagnostics;
      const diagBtn = actions.createEl("button", {
        text: "复制匿名诊断摘要",
      });
      diagBtn.addEventListener("click", () => {
        void (async () => {
          const text = exportDiag();
          const copied = await copyToClipboard(text);
          new Notice(
            copied
              ? "已复制匿名诊断摘要（不含文件名、路径、路径哈希、凭据与服务地址）"
              : "剪贴板不可用，请检查权限后重试"
          );
        })();
      });
    }
  }
}
