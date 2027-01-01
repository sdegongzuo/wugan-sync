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
  configSelection,
  normalizeIgnoreList,
  normalizeIgnorePrefix,
  normalizeIgnoreSuffix,
  type ScopeSettings,
} from "../core/scope";
import type { Config } from "../remote/sign";
import { ConfigSelectionModal } from "./config-selection";
import { type ConfigBundle, exportConfig } from "./config-transfer";
import {
  type Credentials,
  type Keychain,
  resolveCredentials,
  writeCredential,
} from "./credentials";
import { copyToClipboard } from "./export-actions";
import {
  classifyError,
  connectionError,
  message,
  ProgressNotice,
} from "./messages";
import { OSS_ENVIRONMENT_HINT } from "./oss-gate";
import { QrPairExportModal, QrPairImportModal } from "./qr-pairing-modal";
import {
  ExportConfigModal,
  ImportConfigModal,
  Prompt,
  type PromptField,
} from "./settings-modals";
import { ConfirmOverwriteModal } from "./status-modal";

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
    provider: Config["provider"] | "webdav";
    ignorePrefixes?: string[];
    allowPaths?: string[];
    ignoreSuffixes?: string[];
    maxFileSizeMb?: number;
    mobileMaxTextKb?: number;
    mobileMaxAttachmentMb?: number;
    syncObsidianConfig?: boolean;
    vaultMode?: "2skd" | "password-only";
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
    virtualHost: c.virtualHost === true,
    ...scopeSettings(c),
    vaultMode: c.vaultMode === "password-only" ? "password-only" : "2skd",
  };
}

export interface Actions {
  isLocked: () => boolean;
  settings: Settings;
  credentials: Credentials;
  enable: (
    settings: Settings,
    credentials: Credentials,
    password: string,
    options?: { secretKeyText?: string }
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
  openEpochJoin?: () => void;
  openEpochArchive?: () => void;
  openEpochSweep?: () => void;
  getEpochSweepStatusSummary?: () => Promise<string>;
  clean: () => void;
  applyScope: (settings: Settings) => Promise<void>;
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
const vaultModeDesc =
  "仅对空前缀新建仓库生效；已有远端仓库自动按其原协议识别，切换不会改变现有仓库。";
const epochSectionDesc =
  "Secret Key 泄露时普通改密不可撤销其解密能力，需执行密钥纪元撤销（更换数据主密钥与 Secret Key）；其他设备导入新纪元恢复卡并完成对账。";
const cleanupHint =
  "仅分析云端占用并预览可清理的对象，当前版本不会删除远端数据。";

const providerOptions: Record<string, string> = {
  s3: "S3 / MinIO",
  oss: "阿里云 OSS",
  r2: "Cloudflare R2",
  webdav: "WebDAV",
};

const credentialKeys = ["accessKeyId", "secretAccessKey"] as const;
function isCredentialKey(key: string): key is keyof Credentials {
  return key === "accessKeyId" || key === "secretAccessKey";
}

function keychain(app: App): Keychain | undefined {
  const candidate: unknown = Reflect.get(app, "secretStorage");
  if (
    typeof candidate === "object" &&
    candidate !== null &&
    typeof Reflect.get(candidate, "getSecret") === "function" &&
    typeof Reflect.get(candidate, "setSecret") === "function"
  )
    return candidate as Keychain;
}

export class SettingsTab extends PluginSettingTab {
  private draft: Settings;
  private credentials: Credentials;
  private refs: Credentials;
  private fixedRefs: Credentials;
  private rawRules: {
    ignorePrefixes: string;
    ignoreSuffixes: string;
    allowPaths: string;
  };
  private testing = false;
  private reopen = false;
  private scopeRulesOpen = false;
  private credentialsDirty = false;
  private quickSaveChain: Promise<void> = Promise.resolve();
  private scopeSummaryEl?: HTMLElement;
  private scopeSaveDescEl?: HTMLElement;
  private scopeSaveBtn?: ButtonComponent;
  private scopeDiscardBtn?: ButtonComponent;
  private connectionDescEl?: HTMLElement;

  constructor(
    app: App,
    plugin: Plugin,
    private actions: Actions
  ) {
    super(app, plugin);
    this.draft = { ...actions.settings };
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
    this.fixedRefs = {
      accessKeyId: `wugan-${key}-access-key-id`,
      secretAccessKey: `wugan-${key}-secret-access-key`,
    };
    this.refs = { ...this.fixedRefs };
    this.syncSecrets();
    this.credentials = this.resolvedCredentials();
  }

  private syncSecrets() {
    const store = keychain(this.app);
    if (!store) return;
    for (const key of credentialKeys) {
      const value = this.credentials[key];
      if (!value) continue;
      writeCredential(store, this.refs[key], value);
    }
  }

  private resolvedCredentials(): Credentials {
    return resolveCredentials(keychain(this.app), this.refs, this.credentials);
  }

  private updateCredential(key: keyof Credentials, value: string) {
    this.credentials[key] = value;
    this.credentialsDirty =
      this.credentials.accessKeyId !== this.actions.credentials.accessKeyId ||
      this.credentials.secretAccessKey !==
        this.actions.credentials.secretAccessKey;
    writeCredential(keychain(this.app), this.refs[key], value);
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
    this.draft = { ...this.actions.settings };
    this.credentials = { ...this.actions.credentials };
    this.refs = { ...this.fixedRefs };
    this.credentialsDirty = false;
    this.syncRawRulesFromDraft();
    this.syncSecrets();
    this.credentials = this.resolvedCredentials();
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
    const refsDirty =
      this.refs.accessKeyId !== this.fixedRefs.accessKeyId ||
      this.refs.secretAccessKey !== this.fixedRefs.secretAccessKey;
    return fieldsDirty || refsDirty || this.credentialsDirty;
  }

  private clearLiveRefs() {
    this.scopeSummaryEl = undefined;
    this.scopeSaveDescEl = undefined;
    this.scopeSaveBtn = undefined;
    this.scopeDiscardBtn = undefined;
    this.connectionDescEl = undefined;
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

  private syncConnectionDirtyUi() {
    if (!this.connectionDescEl) return;
    const dirty = this.isConnectionDirty();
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

  // 2. Serialize immediate saves and commit only the targeted keys without flushing unsaved rule drafts.
  private saveQuickScope(
    patch: Partial<Settings>,
    rollback: Partial<Settings>,
    options?: { refresh?: boolean; rethrow?: boolean }
  ) {
    Object.assign(this.draft, patch);
    if (options?.refresh) this.refresh();
    const run = this.quickSaveChain.then(async () => {
      try {
        await this.actions.applyScope({ ...this.actions.settings, ...patch });
        if (options?.refresh) this.refresh();
      } catch (err: unknown) {
        Object.assign(this.draft, rollback);
        this.refresh();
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

  private refresh() {
    const tab = this as unknown as { update?: () => void };
    if (typeof tab.update === "function") tab.update();
    else this.renderLegacy();
  }

  getControlValue(key: string): unknown {
    if (isCredentialKey(key)) return this.refs[key];
    if (key === "provider") return this.draft.provider;
    if (key === "endpoint") return this.draft.endpoint;
    if (key === "region") return this.draft.region;
    if (key === "bucket") return this.draft.bucket;
    if (key === "root") return this.draft.root;
    if (key === "vaultMode") return this.draft.vaultMode ?? "2skd";
    if (key === "virtualHost") return this.draft.virtualHost;
    if (key === "background") return this.draft.background;
    if (key === "confirmIncomingDeletes")
      return this.draft.confirmIncomingDeletes !== false;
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
      this.refs[key] = typeof value === "string" ? value : "";
      this.syncConnectionDirtyUi();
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
    if (key === "vaultMode") {
      this.draft.vaultMode =
        value === "password-only" ? "password-only" : "2skd";
      return;
    }
    if (key === "background") {
      const prev = this.draft.background;
      void this.saveQuickScope(
        { background: value === true },
        { background: prev }
      );
      return;
    }
    if (key === "confirmIncomingDeletes") {
      const prev = this.draft.confirmIncomingDeletes;
      void this.saveQuickScope(
        { confirmIncomingDeletes: value === true },
        { confirmIncomingDeletes: prev }
      );
      return;
    }
    if (key === "syncObsidianConfig") {
      const prev = this.draft.syncObsidianConfig;
      void this.saveQuickScope(
        { syncObsidianConfig: value === true },
        { syncObsidianConfig: prev },
        { refresh: true }
      );
      return;
    }
    if (key === "allowPaths") {
      const raw = String(value ?? "");
      this.rawRules.allowPaths = raw;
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
      this.draft.ignoreSuffixes = normalizeIgnoreList(
        raw.split(/\r?\n/),
        normalizeIgnoreSuffix
      );
      this.syncScopeSaveUi();
      return;
    }
    const numeric = typeof value === "number" ? value : Number(value);
    if (key === "maxFileSizeMb") {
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
          await a.enable(
            { ...this.draft },
            this.resolvedCredentials(),
            password,
            {
              ...(secretKey?.trim() ? { secretKeyText: secretKey.trim() } : {}),
            }
          );
          progress.done("已解锁并开始同步");
          this.resetDraft();
          this.refresh();
        } catch (err) {
          const text = `${classifyError(err).userMessage}${a.isLocked() ? "。当前同步已锁定，请检查配置并重新解锁。" : ""}`;
          progress.fail(text);
          throw new Error(text);
        }
      },
      "空前缀默认创建 2SKD 双秘密仓库（需先在弹窗备份恢复卡并回填 Secret Key 末组字符）。连接已有 2SKD 仓库且本机首次使用时需填入 Secret Key；经典 v1 仓库只需口令。"
    ).open();
  }

  private openEnable() {
    this.promptEnable();
  }

  private applyImportedBundle(bundle: ConfigBundle) {
    this.draft = {
      ...scopePrefs(this.actions.settings),
      confirmIncomingDeletes: this.actions.settings.confirmIncomingDeletes,
      ...bundle.settings,
    };
    this.syncRawRulesFromDraft();
    this.credentials = bundle.credentials;
    this.refs = { ...this.fixedRefs };
    this.credentialsDirty = true;
    this.syncSecrets();
    this.refresh();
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

  private configPicker(setting: Setting) {
    const target = this.actions.desktop ? "desktop" : "mobile";
    const selection = configSelection(this.draft);
    const pluginSummary = selection.configGroups[target].includes("plugins")
      ? "全部其他插件（本体与 data.json，按端隔离）"
      : `${selection.pluginIds[target].length} 个插件 data.json`;
    setting
      .setDesc(
        `${this.actions.desktop ? "桌面端" : "移动端"}已选 ${selection.configGroups[target].length} 项配置分组；插件范围：${pluginSummary}。`
      )
      .addButton((b) =>
        b.setButtonText("选择同步配置").onClick(() => {
          const prevSelection = configSelection(this.draft);
          new ConfigSelectionModal(
            this.app,
            this.draft,
            target,
            (selected) =>
              this.saveQuickScope(selected, prevSelection, {
                refresh: true,
                rethrow: true,
              }),
            this.draft.syncObsidianConfig !== false
          ).open();
        })
      );
  }

  private renderScopeSaveRow(setting: Setting) {
    this.scopeSaveDescEl = setting.descEl;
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

  private renderEpochSection(setting: Setting) {
    const a = this.actions;
    setting.settingEl?.addClass?.("wugan-wrap-controls");
    if (a.openEpochCutover)
      setting.addButton((b) =>
        b
          .setButtonText("密钥撤销（切新纪元）")
          .onClick(() => a.openEpochCutover?.())
      );
    if (a.importEpochCard)
      setting.addButton((b) =>
        b.setButtonText("导入纪元恢复卡").onClick(() => a.importEpochCard?.())
      );
    if (a.showEpochCard)
      setting.addButton((b) =>
        b.setButtonText("导出当前纪元恢复卡").onClick(() => a.showEpochCard?.())
      );
    if (a.openEpochJoin)
      setting.addButton((b) =>
        b.setButtonText("纪元加入对账").onClick(() => a.openEpochJoin?.())
      );
    if (a.openEpochArchive)
      setting.addButton((b) =>
        b.setButtonText("导出旧对账归档").onClick(() => a.openEpochArchive?.())
      );
  }

  private saveScope() {
    this.actions
      .applyScope({ ...this.actions.settings, ...scopeRulesOnly(this.draft) })
      .then(() => {
        Object.assign(this.draft, scopeRulesOnly(this.actions.settings));
        this.syncRawRulesFromDraft();
        this.refresh();
      })
      .catch((err: unknown) => {
        new Notice(message(err));
      });
  }

  // 3. Single source of truth: both Obsidian 1.13+ native UI and legacy renderer consume these groups.
  getSettingDefinitions(): SettingDefinitionItem[] {
    const a = this.actions;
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
        items: [
          {
            name: "服务商",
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
            visible: () => this.draft.provider === "oss",
          },
          {
            name: "服务地址（含 https://，不含桶名）",
            desc:
              this.draft.provider === "oss"
                ? "阿里云 OSS 自动使用桶名子域名。例如地域 cn-hangzhou 的服务地址为 https://oss-cn-hangzhou.aliyuncs.com。"
                : undefined,
            control: { type: "text", key: "endpoint" },
          },
          {
            name: "区域（OSS 示例 cn-hangzhou）",
            visible: () => this.draft.provider !== "webdav",
            control: { type: "text", key: "region" },
          },
          {
            name: "存储桶",
            visible: () => this.draft.provider !== "webdav",
            control: { type: "text", key: "bucket" },
          },
          {
            name: "远端目录前缀（可选）",
            control: { type: "text", key: "root" },
          },
          {
            name: "Access Key ID / WebDAV 用户名",
            desc: credentialDesc,
            control: { type: "secret", key: "accessKeyId" },
          },
          {
            name: "Secret Access Key / WebDAV 应用密码",
            desc: credentialDesc,
            control: { type: "secret", key: "secretAccessKey" },
          },
          {
            name: "使用桶名子域名",
            visible: () =>
              this.draft.provider !== "webdav" && this.draft.provider !== "oss",
            control: { type: "toggle", key: "virtualHost" },
          },
          {
            id: "connection-test",
            name: "连接检查",
            desc: connectionHint,
            render: (setting) => {
              setting.addButton((b) =>
                b.setButtonText("测试连接").onClick(() => {
                  void this.testConnection();
                })
              );
            },
          },
          {
            name: "新建仓库密钥协议",
            desc: vaultModeDesc,
            control: {
              type: "dropdown",
              key: "vaultMode",
              options: {
                "2skd": "2SKD 双秘密派生（推荐，新建默认）",
                "password-only": "经典单口令 v1（仅兼容旧库）",
              },
            },
          },
          {
            id: "encryption-unlock",
            name: "端到端加密",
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
        ],
      },
      {
        type: "group",
        id: "scope",
        heading: "同步范围",
        items: [
          {
            name: "同步 .obsidian 配置与插件",
            desc: obsidianConfigDesc,
            control: { type: "toggle", key: "syncObsidianConfig" },
          },
          {
            id: "config-picker",
            name: "配置分组与社区插件",
            visible: () => this.draft.syncObsidianConfig !== false,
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
              setting.settingEl
                ?.closest?.(".wugan-scope-rules-card")
                ?.toggleClass?.("is-open", open);
              setting.addButton((b) => {
                b.setButtonText(this.scopeRulesOpen ? "收起" : "展开").onClick(
                  () => {
                    this.scopeRulesOpen = !this.scopeRulesOpen;
                    this.refresh();
                  }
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
        visible: hasSecurityActions,
        items: [
          {
            id: "key-management",
            name: "密钥管理",
            render: (setting) => {
              setting.settingEl?.addClass?.("wugan-wrap-controls");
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
            desc: "当前仓库为经典单口令 v1。升级会生成 Secret Key 与恢复卡并在远端原子写入 vault-v2.json（保留全部笔记与附件，无需重传；原 vault.json 保留作指纹锚点，升级后旧版 v1 客户端将无法继续写入）。WebDAV 等不支持原子条件写的后端不支持原地升级。",
            visible: () => Boolean(a.canUpgradeToV2?.() && a.upgradeToV2),
            render: (setting) => {
              if (a.upgradeToV2) {
                const upgrade = a.upgradeToV2;
                setting.addButton((b) =>
                  b
                    .setButtonText("升级到 2SKD（v2）")
                    .setCta()
                    .onClick(() => upgrade())
                );
              }
            },
          },
          {
            id: "recovery-v2",
            name: "2SKD 密钥恢复",
            desc: "忘记口令时用 Recovery Key + Secret Key 重置新口令；轮换恢复密钥会生成新恢复卡并更新最新密钥包裹与恢复包裹版本，但不可变创世与历史日志中的旧包裹仍可被旧恢复密钥解开同一主密钥（不撤销旧恢复密钥解密能力；要彻底撤销需新建仓库迁移数据主密钥）。仅对 2SKD 仓库可用。",
            visible: () =>
              Boolean(a.recoverPasswordV2 || a.rotateRecoveryKeyV2),
            render: (setting) => {
              setting.settingEl?.addClass?.("wugan-wrap-controls");
              if (a.recoverPasswordV2) {
                const recover = a.recoverPasswordV2;
                setting.addButton((b) =>
                  b.setButtonText("忘记口令恢复").onClick(() => recover())
                );
              }
              if (a.rotateRecoveryKeyV2) {
                const rotate = a.rotateRecoveryKeyV2;
                setting.addButton((b) =>
                  b.setButtonText("轮换恢复密钥").onClick(() => rotate())
                );
              }
            },
          },
          {
            id: "epoch-security",
            name: "密钥纪元安全（密钥撤销 / 恢复卡 / 对账）",
            desc: epochSectionDesc,
            visible: () =>
              Boolean(
                a.openEpochCutover ||
                  a.importEpochCard ||
                  a.showEpochCard ||
                  a.openEpochJoin ||
                  a.openEpochArchive
              ),
            render: (setting) => this.renderEpochSection(setting),
          },
          {
            id: "epoch-sweep",
            name: "旧纪元数据清扫（手动）",
            desc: "手动清扫已被后续纪元取代的旧纪元固定前缀密文（唯一允许远端 DELETE 的功能；绝不删除未激活候选前缀，需桶版本控制 disabled）。被撤销者外拷副本与桶 AK/SK 泄露者不在承诺内。",
            visible: () => Boolean(a.openEpochSweep),
            render: (setting) => {
              const summaryEl = setting.descEl.createEl("p", {
                text: "正在读取清扫状态…",
              });
              void a.getEpochSweepStatusSummary?.().then(
                (text) => {
                  summaryEl.textContent = text;
                },
                () => {
                  summaryEl.textContent = "清扫状态读取失败";
                }
              );
              if (a.openEpochSweep) {
                const fn = a.openEpochSweep;
                setting.addButton((b) =>
                  b
                    .setButtonText("手动清扫旧纪元")
                    .setWarning()
                    .onClick(() => fn())
                );
              }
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
    if (this.reopen) {
      this.reopen = false;
      this.resetDraft();
    }
    this.renderLegacy();
  }

  hide() {
    this.scopeRulesOpen = false;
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
    const button = (
      text: string,
      confirmText: string,
      run: () => Promise<void>
    ) => {
      details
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
      const viewDiagBtn = details.createEl("button", {
        text: "查看诊断与预检报告",
      });
      viewDiagBtn.addEventListener("click", () => openDiag());
    }
    if (this.actions.exportDiagnostics) {
      const exportDiag = this.actions.exportDiagnostics;
      const diagBtn = details.createEl("button", {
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
