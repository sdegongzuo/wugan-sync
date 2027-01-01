import {
  type App,
  type ButtonComponent,
  Modal,
  Notice,
  Platform,
  type Plugin,
  PluginSettingTab,
  Setting,
  type SettingDefinitionItem,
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
import {
  type ConfigBundle,
  configFileName,
  encryptConfig,
  exportConfig,
  importConfigText,
} from "./config-transfer";
import {
  type Credentials,
  type Keychain,
  resolveCredentials,
  writeCredential,
} from "./credentials";
import { copyToClipboard, exportText } from "./export-actions";
import {
  classifyError,
  connectionError,
  message,
  ProgressNotice,
} from "./messages";
import { OSS_ENVIRONMENT_HINT } from "./oss-gate";
import { QrPairExportModal, QrPairImportModal } from "./qr-pairing-modal";
import { ConfirmOverwriteModal } from "./status-modal";

export type { Credentials } from "./credentials";
export { message } from "./messages";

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
export function scopeSettings(c: Partial<Settings>) {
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
export type PromptField =
  | string
  | {
      label: string;
      secret?: boolean;
      placeholder?: string;
      optional?: boolean;
    };

type ResolvedField = {
  label: string;
  secret: boolean;
  placeholder?: string;
  optional: boolean;
};

export class Prompt extends Modal {
  constructor(
    app: App,
    private title: string,
    private fields: PromptField[],
    private submit: (values: string[]) => Promise<void>,
    private warning = ""
  ) {
    super(app);
  }
  onOpen() {
    this.setTitle(this.title);
    const fields = this.fields.map(
      (field): ResolvedField =>
        typeof field === "string"
          ? { label: field, secret: true, optional: false }
          : {
              label: field.label,
              secret: field.secret !== false,
              placeholder: field.placeholder,
              optional: field.optional === true,
            }
    );
    const values = fields.map(() => "");
    const inputs: HTMLInputElement[] = [];
    let button: ButtonComponent | undefined;
    let busy = false;
    const submit = async () => {
      if (busy) return;
      const empty = fields.findIndex(
        (_, i) => !values[i] && !fields[i].optional
      );
      if (empty >= 0) {
        new Notice(`请填写「${fields[empty].label}」`);
        inputs[empty]?.focus();
        return;
      }
      busy = true;
      button?.setDisabled(true).setButtonText("处理中…");
      try {
        await this.submit(values);
        this.close();
      } catch (err) {
        new Notice(message(err));
        busy = false;
        button?.setDisabled(false).setButtonText("确认");
      }
    };
    if (this.warning) this.contentEl.createEl("p", { text: this.warning });
    for (const [i, field] of fields.entries()) {
      new Setting(this.contentEl).setName(field.label).addText((t) => {
        if (field.secret) t.inputEl.type = "password";
        if (field.placeholder) t.inputEl.placeholder = field.placeholder;
        t.onChange((v) => {
          values[i] = v;
        });
        t.inputEl.addEventListener("keydown", (e) => {
          if (e.key === "Enter" && !e.isComposing) {
            e.preventDefault();
            void submit();
          }
        });
        inputs.push(t.inputEl);
      });
    }
    new Setting(this.contentEl).addButton((b) => {
      button = b;
      b.setButtonText("确认")
        .setCta()
        .onClick(() => {
          void submit();
        });
    });
    inputs[0]?.focus();
  }
  onClose() {
    this.contentEl.empty();
  }
}
class ExportConfigModal extends Modal {
  private password = "";
  private currentText = "";
  constructor(
    app: App,
    private plainText: string
  ) {
    super(app);
  }
  onOpen() {
    this.setTitle("导出配置（加密）");
    this.contentEl.createEl("p", {
      text: "导出的是打开窗口时的设置草稿，包含尚未保存或验证的连接与范围设置，请核对后使用。",
    });
    this.contentEl.createEl("p", {
      text: "导出内容包含云存储 Access Key 等敏感凭据，默认需设置加密口令后生成。复制或下载到另一台设备的「导入配置」时需输入同一口令；不包含同步口令与本地密钥。",
    });
    const area = this.contentEl.createEl("textarea", {
      cls: "wugan-config-text",
      attr: { placeholder: "设置加密口令后点击「加密并生成」" },
    });
    area.readOnly = true;
    area.rows = 10;
    let copyButton: ButtonComponent | undefined;
    let downloadButton: ButtonComponent | undefined;
    const syncButtons = () => {
      copyButton?.setDisabled(!this.currentText);
      downloadButton?.setDisabled(!this.currentText);
    };
    new Setting(this.contentEl)
      .setName("设置加密口令")
      .setDesc("使用 PBKDF2-SHA256 + AES-GCM 加密导出内容，请妥善记住该口令。")
      .addText((t) => {
        t.inputEl.type = "password";
        t.inputEl.placeholder = "请输入加密口令";
        t.onChange((v) => {
          this.password = v;
        });
      })
      .addButton((b) =>
        b
          .setButtonText("加密并生成")
          .setCta()
          .onClick(() => {
            if (!this.password) {
              new Notice("请输入加密口令");
              return;
            }
            const password = this.password;
            b.setDisabled(true);
            void encryptConfig(this.plainText, password)
              .then((encrypted) => {
                this.currentText = encrypted;
                area.value = encrypted;
                syncButtons();
                new Notice("已加密，复制或下载后导入时需输入该口令");
              })
              .catch((err: unknown) => {
                new Notice(message(err));
              })
              .finally(() => {
                b.setDisabled(false);
              });
          })
      );
    new Setting(this.contentEl)
      .addButton((b) => {
        copyButton = b;
        b.setButtonText("复制")
          .setCta()
          .onClick(() => {
            if (!this.currentText) return;
            area.select();
            void copyToClipboard(this.currentText).then((ok) => {
              if (!ok) area.select();
              new Notice(ok ? "已复制到剪贴板" : "复制失败，请手动全选复制");
            });
          });
        b.setDisabled(true);
      })
      .addButton((b) => {
        downloadButton = b;
        b.setButtonText("下载 JSON 文件").onClick(() => {
          if (!this.currentText) return;
          void exportText(
            this.currentText,
            configFileName(),
            Platform.isMobile
          ).then((result) => {
            if (result === "downloaded")
              new Notice("配置已导出为 JSON 文件，请妥善保管");
            else if (result === "shared")
              new Notice("已打开分享面板保存配置文件");
            else if (result === "copied")
              new Notice(
                Platform.isMobile
                  ? "当前环境不支持直接下载，已复制配置文本到剪贴板"
                  : "下载失败，已复制配置文本到剪贴板"
              );
            else if (result === "manual")
              new Notice("下载或复制不可用，请手动全选复制配置文本");
          });
        });
        b.setDisabled(true);
      });
    area.value = "";
    const details = this.contentEl.createEl("details");
    details.createEl("summary", { text: "高级：导出明文配置（不推荐）" });
    details.createEl("p", {
      text: "风险提示：明文配置会直接暴露 Access Key ID 与 Secret Access Key，任何看到或截获文本的人都可访问你的存储桶。仅在完全可控的离线环境使用。",
    });
    let armed = false;
    new Setting(details).addButton((b) =>
      b.setButtonText("导出明文配置").onClick(() => {
        if (!armed) {
          armed = true;
          b.setButtonText("再次点击确认导出明文（含密钥）");
          new Notice("再次点击以确认导出明文配置");
          return;
        }
        this.currentText = this.plainText;
        area.value = this.plainText;
        syncButtons();
        area.select();
        new Notice("已生成明文配置，请注意妥善保管");
      })
    );
    area.focus();
  }
  onClose() {
    this.contentEl.empty();
  }
}
class ImportConfigModal extends Modal {
  private password = "";
  private busy = false;
  private buttons: ButtonComponent[] = [];
  constructor(
    app: App,
    private submit: (bundle: ConfigBundle) => void
  ) {
    super(app);
  }
  private async attempt(text: string) {
    if (this.busy) return;
    this.busy = true;
    for (const button of this.buttons) button.setDisabled(true);
    this.buttons[0]?.setButtonText("解密中…");
    try {
      const bundle = await importConfigText(text, this.password);
      this.submit(bundle);
      this.close();
    } catch (err) {
      new Notice(message(err));
    } finally {
      this.busy = false;
      for (const button of this.buttons) button.setDisabled(false);
      this.buttons[0]?.setButtonText("导入");
    }
  }
  onOpen() {
    this.setTitle("导入配置");
    this.contentEl.createEl("p", {
      text: "导入会应用配置中包含的同步范围规则。请粘贴配置文本或选择 JSON 文件。",
    });
    const area = this.contentEl.createEl("textarea", {
      cls: "wugan-config-text",
    });
    area.rows = 12;
    area.placeholder = "在此粘贴配置文本";
    new Setting(this.contentEl)
      .setName("加密口令")
      .setDesc("导入加密配置时必填；明文配置留空即可。")
      .addText((t) => {
        t.inputEl.type = "password";
        t.inputEl.placeholder = "加密配置必填";
        t.onChange((v) => {
          this.password = v;
        });
      });
    new Setting(this.contentEl)
      .addButton((b) => {
        this.buttons.push(b);
        b.setButtonText("导入")
          .setCta()
          .onClick(() => {
            void this.attempt(area.value);
          });
      })
      .addButton((b) => {
        this.buttons.push(b);
        b.setButtonText("选择 JSON 文件").onClick(() => {
          const input = document.createElement("input");
          input.type = "file";
          input.accept = ".json,application/json";
          input.addEventListener("change", () => {
            const file = input.files?.[0];
            if (!file) return;
            void file.text().then(
              (text) => {
                void this.attempt(text);
              },
              (err: unknown) => new Notice(message(err))
            );
          });
          input.click();
        });
      });
    area.focus();
  }
  onClose() {
    this.contentEl.empty();
  }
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
    allowPaths: settings.allowPaths,
    ignorePrefixes: settings.ignorePrefixes,
    ignoreSuffixes: settings.ignoreSuffixes,
    maxFileSizeMb: settings.maxFileSizeMb,
    mobileMaxTextKb: settings.mobileMaxTextKb,
    mobileMaxAttachmentMb: settings.mobileMaxAttachmentMb,
    syncObsidianConfig: settings.syncObsidianConfig,
    ...configSelection(settings),
  };
}
const connectionHint =
  "只读检查网络、认证和远端状态。请使用 https://（本机自测可用 localhost http）。后端须支持条件创建。阿里云 OSS 使用 AppendObject 协议，测试连接、解锁与首次创建仓库都会查询版本控制状态：桶版本控制开启或暂停时只能只读解锁、无法写入，版本控制无法核实时创建新仓库会被拒绝，需要 oss:GetBucketVersioning 权限。";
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
  constructor(
    app: App,
    plugin: Plugin,
    private actions: Actions
  ) {
    super(app, plugin);
    this.draft = { ...actions.settings };
    this.credentials = { ...actions.credentials };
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
  private testing = false;
  private reopen = false;
  private scopeRulesOpen = false;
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
    writeCredential(keychain(this.app), this.refs[key], value);
  }
  private resetDraft() {
    this.draft = { ...this.actions.settings };
    this.credentials = { ...this.actions.credentials };
    this.refs = { ...this.fixedRefs };
    this.syncSecrets();
    this.credentials = this.resolvedCredentials();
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
    if (key === "ignorePrefixes")
      return (this.draft.ignorePrefixes ?? []).join("\n");
    if (key === "allowPaths") return (this.draft.allowPaths ?? []).join("\n");
    if (key === "ignoreSuffixes")
      return (this.draft.ignoreSuffixes ?? []).join("\n");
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
      return;
    }
    if (key === "vaultMode") {
      this.draft.vaultMode =
        value === "password-only" ? "password-only" : "2skd";
      return;
    }
    if (key === "background") {
      this.draft.background = value === true;
      return;
    }
    if (key === "confirmIncomingDeletes") {
      this.draft.confirmIncomingDeletes = value === true;
      return;
    }
    if (key === "syncObsidianConfig") {
      this.draft.syncObsidianConfig = value === true;
      return;
    }
    if (key === "allowPaths") {
      this.draft.allowPaths = normalizeIgnoreList(
        String(value ?? "").split(/\r?\n/),
        normalizeIgnorePrefix
      );
      return;
    }
    if (key === "ignorePrefixes") {
      this.draft.ignorePrefixes = normalizeIgnoreList(
        String(value ?? "").split(/\r?\n/),
        normalizeIgnorePrefix
      );
      return;
    }
    if (key === "ignoreSuffixes") {
      this.draft.ignoreSuffixes = normalizeIgnoreList(
        String(value ?? "").split(/\r?\n/),
        normalizeIgnoreSuffix
      );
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
      return;
    }
    if (key === "mobileMaxTextKb") {
      this.draft.mobileMaxTextKb = clamped(
        numeric,
        16,
        10240,
        scopeDefaults.mobileMaxTextKb
      );
      return;
    }
    if (key === "mobileMaxAttachmentMb") {
      this.draft.mobileMaxAttachmentMb = clamped(
        numeric,
        1,
        2048,
        scopeDefaults.mobileMaxAttachmentMb
      );
      return;
    }
    const text = typeof value === "string" ? value.trim() : "";
    if (key === "endpoint") this.draft.endpoint = text;
    else if (key === "region") this.draft.region = text;
    else if (key === "bucket") this.draft.bucket = text;
    else if (key === "root") this.draft.root = text;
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
    this.credentials = bundle.credentials;
    this.refs = { ...this.fixedRefs };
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
          new ConfigSelectionModal(this.app, this.draft, target, (selected) => {
            Object.assign(this.draft, selected);
            this.refresh();
          }).open();
        })
      );
  }
  private saveScope() {
    this.actions
      .applyScope({ ...this.draft })
      .then(() => {
        Object.assign(this.draft, scopeSettings(this.actions.settings));
        this.draft.confirmIncomingDeletes =
          this.actions.settings.confirmIncomingDeletes;
        this.refresh();
      })
      .catch((err: unknown) => {
        new Notice(message(err));
      });
  }
  getSettingDefinitions(): SettingDefinitionItem[] {
    const items: SettingDefinitionItem[] = [
      {
        name: "同步状态",
        render: (setting) => {
          setting.settingEl.empty();
          setting.settingEl.createEl("p", {
            text: this.actions.statusSummary(),
            cls: "wugan-status-summary",
          });
        },
      },
      {
        name: "服务商",
        control: {
          type: "dropdown",
          key: "provider",
          options: providerOptions,
        },
      },
      {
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
        desc: "通过 Obsidian 密钥库保存，仅保存在此设备",
        control: { type: "secret", key: "accessKeyId" },
      },
      {
        name: "Secret Access Key / WebDAV 应用密码",
        desc: "通过 Obsidian 密钥库保存，仅保存在此设备",
        control: { type: "secret", key: "secretAccessKey" },
      },
      {
        name: "使用桶名子域名",
        visible: () =>
          this.draft.provider !== "webdav" && this.draft.provider !== "oss",
        control: { type: "toggle", key: "virtualHost" },
      },
      {
        name: "定时检查远端",
        desc: "保存范围设置后生效。",
        control: { type: "toggle", key: "background" },
      },
      {
        name: "确认云端批量删除",
        desc: "关闭后仅提醒。保存同步范围后生效。",
        control: { type: "toggle", key: "confirmIncomingDeletes" },
      },
      {
        id: "scope-rules-toggle",
        name: "同步范围 · 忽略规则与体积上限",
        desc: scopeRulesSummary(this.draft),
        render: (setting) => {
          setting.addButton((b) =>
            b
              .setButtonText(this.scopeRulesOpen ? "收起" : "展开")
              .onClick(() => {
                this.scopeRulesOpen = !this.scopeRulesOpen;
                this.refresh();
              })
          );
        },
      },
      {
        name: "同步范围 · 忽略目录前缀（每行一个）",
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
        name: "同步范围 · 忽略后缀（每行一个）",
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
        name: "同步范围 · 单文件放行（每行一个）",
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
        name: "同步范围 · 本机单文件体积上限（MB）",
        desc: "超过上限的文件不会上传，也不会因本地缺失而误删云端版本。",
        visible: () => this.scopeRulesOpen,
        control: { type: "number", key: "maxFileSizeMb", min: 1, max: 4096 },
      },
      {
        name: "同步范围 · 移动端文本文件上限（KB）",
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
        name: "同步范围 · 移动端附件上限（MB）",
        desc: "仅移动端生效：超过上限的附件默认跳过入站写盘（标记为「尚未下载」）。点击笔记内链接可直接按需下载，也可通过右键菜单或状态面板为单个文件/整个目录设置离线保留，或释放本地空间保留云端。",
        visible: () => this.scopeRulesOpen,
        control: {
          type: "number",
          key: "mobileMaxAttachmentMb",
          min: 1,
          max: 2048,
        },
      },
      {
        name: "同步范围 · 同步 .obsidian 配置与插件",
        desc: "默认开启。基础配置与外观桌面/移动共用；社区插件启用列表与插件目录（含插件本体与 data.json）按桌面/移动自动分开同步。工作区布局和无感同步自身始终排除。",
        control: { type: "toggle", key: "syncObsidianConfig" },
      },
      {
        name: "配置分组与社区插件",
        render: (setting) => this.configPicker(setting),
      },
      {
        name: "同步范围 · 应用",
        desc: "修改范围后请保存范围设置以生效。保存后会补回云端已存在且重新放行的文件。",
        render: (setting) => {
          setting.addButton((b) =>
            b.setButtonText("保存范围设置").onClick(() => this.saveScope())
          );
        },
      },
      {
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
        desc: "仅对空前缀新建仓库生效：2SKD 使用口令 + Secret Key 双秘密派生，并生成恢复卡。已有远端仓库按其创世协议识别，绝不自动切换或降级。",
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
        name: "端到端加密",
        desc: "连接配置修改后请保存并解锁以生效。2SKD 仓库首次解锁后本机会加密保存 Secret Key；恢复卡须离线保管，不要与云存储 AK 放在一起。2SKD 是双秘密密钥派生，不是多因素身份认证（MFA）。",
        render: (setting) => {
          setting.addButton((b) =>
            b
              .setButtonText("保存并解锁")
              .setCta()
              .onClick(() => this.openEnable())
          );
        },
      },
      {
        name: "密钥管理",
        render: (setting) => {
          setting
            .addButton((b) =>
              b.setButtonText("修改口令").onClick(this.actions.changePassword)
            )
            .addButton((b) =>
              b.setButtonText("锁定").onClick(() => {
                void this.lockNow();
              })
            );
        },
      },
      {
        name: "升级老库到 v2（2SKD）",
        desc: "当前仓库为经典单口令 v1。升级会生成 Secret Key 与恢复卡并在远端原子写入 vault-v2.json（保留全部笔记与附件，无需重传；原 vault.json 保留作指纹锚点，升级后旧版 v1 客户端将无法继续写入）。WebDAV 等不支持原子条件写的后端不支持原地升级。",
        visible: () =>
          Boolean(this.actions.canUpgradeToV2?.() && this.actions.upgradeToV2),
        render: (setting) => {
          const upgrade = this.actions.upgradeToV2;
          if (upgrade) {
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
        name: "2SKD 密钥恢复",
        desc: "忘记口令时用 Recovery Key + Secret Key 重置新口令；轮换恢复密钥会生成新恢复卡并更新最新密钥包裹与恢复包裹版本，但不可变创世与历史日志中的旧包裹仍可被旧恢复密钥解开同一主密钥（不撤销旧恢复密钥解密能力；要彻底撤销需新建仓库迁移数据主密钥）。仅对 2SKD 仓库可用。",
        visible: () =>
          Boolean(
            this.actions.recoverPasswordV2 || this.actions.rotateRecoveryKeyV2
          ),
        render: (setting) => {
          if (this.actions.recoverPasswordV2) {
            const recover = this.actions.recoverPasswordV2;
            setting.addButton((b) =>
              b.setButtonText("忘记口令恢复").onClick(() => recover())
            );
          }
          if (this.actions.rotateRecoveryKeyV2) {
            const rotate = this.actions.rotateRecoveryKeyV2;
            setting.addButton((b) =>
              b.setButtonText("轮换恢复密钥").onClick(() => rotate())
            );
          }
        },
      },
      {
        name: "密钥纪元安全（密钥撤销 / 恢复卡 / 对账）",
        desc: "Secret Key 泄露时普通改密不可撤销其解密能力，需执行密钥纪元撤销（更换数据主密钥与 Secret Key）。其他设备需导入新纪元恢复卡并完成对账。",
        visible: () =>
          Boolean(
            this.actions.openEpochCutover ||
              this.actions.importEpochCard ||
              this.actions.showEpochCard ||
              this.actions.openEpochJoin
          ),
        render: (setting) => {
          if (this.actions.openEpochCutover) {
            const fn = this.actions.openEpochCutover;
            setting.addButton((b) =>
              b.setButtonText("密钥撤销（切新纪元）").onClick(() => fn())
            );
          }
          if (this.actions.importEpochCard) {
            const fn = this.actions.importEpochCard;
            setting.addButton((b) =>
              b.setButtonText("导入纪元恢复卡").onClick(() => fn())
            );
          }
          if (this.actions.showEpochCard) {
            const fn = this.actions.showEpochCard;
            setting.addButton((b) =>
              b.setButtonText("导出当前纪元恢复卡").onClick(() => fn())
            );
          }
          if (this.actions.openEpochJoin) {
            const fn = this.actions.openEpochJoin;
            setting.addButton((b) =>
              b.setButtonText("纪元加入对账（join）").onClick(() => fn())
            );
          }
        },
      },
      {
        name: "旧纪元数据清扫（手动）",
        desc: "手动清扫已被后续纪元取代的旧纪元固定前缀密文（唯一允许远端 DELETE 的功能；绝不删除未激活候选前缀，需桶版本控制 disabled）。被撤销者外拷副本与桶 AK/SK 泄露者不在承诺内。",
        visible: () => Boolean(this.actions.openEpochSweep),
        render: (setting) => {
          const summaryEl = setting.descEl.createEl("p", {
            text: "正在读取清扫状态…",
          });
          void this.actions.getEpochSweepStatusSummary?.().then(
            (text) => {
              summaryEl.textContent = text;
            },
            () => {
              summaryEl.textContent = "清扫状态读取失败";
            }
          );
          if (this.actions.openEpochSweep) {
            const fn = this.actions.openEpochSweep;
            setting.addButton((b) =>
              b
                .setButtonText("手动清扫旧纪元")
                .setWarning()
                .onClick(() => fn())
            );
          }
        },
      },
      {
        name: "高级：本地恢复",
        desc: "仅清理本机同步元数据，绝不删除本地笔记或云端数据。",
        render: (setting) => {
          this.renderAdvanced(setting.settingEl);
        },
      },
    ];
    items.push({
      name: "配置迁移",
      desc: "桌面端与手机端均支持导出/导入加密配置，以及生成/扫描加密配对二维码自由配对。包含同步范围规则，不含同步口令、2SKD Secret Key 与本地密钥。",
      render: (setting) => {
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
    });
    if (this.actions.desktop)
      items.push({
        name: "云端存储分析与清理预览",
        desc: cleanupHint,
        render: (setting) => {
          setting.addButton((b) =>
            b.setButtonText("预览清理").onClick(this.actions.clean)
          );
        },
      });
    return items;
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
    super.hide();
  }
  private renderLegacy() {
    const el = this.containerEl;
    el.empty();
    const a = this.actions;
    const config = this.draft;
    const credentials = this.credentials;
    el.createEl("p", {
      text: a.statusSummary(),
      cls: "wugan-status-summary",
    });
    new Setting(el).setName("服务商").addDropdown((d) =>
      d
        .addOptions(providerOptions)
        .setValue(config.provider)
        .onChange((v) => {
          config.provider = v as Settings["provider"];
          if (v === "r2") config.region = "auto";
          region.value = config.region;
          updateProvider();
        })
    );
    const ossRiskHint = el.createEl("p", {
      text: OSS_ENVIRONMENT_HINT,
      cls: "wugan-log-detail",
    });
    let region: HTMLInputElement;
    let endpointRow: Setting | undefined;
    const bucketSettings: HTMLElement[] = [];
    for (const [key, name] of [
      ["endpoint", "服务地址（含 https://，不含桶名）"],
      ["region", "区域（OSS 示例 cn-hangzhou）"],
      ["bucket", "存储桶"],
      ["root", "远端目录前缀（可选）"],
    ] as const) {
      const row = new Setting(el).setName(name).addText((t) => {
        if (key === "region") region = t.inputEl;
        t.setValue(config[key] ?? "").onChange((v) => {
          config[key] = v.trim();
        });
      });
      if (key === "region" || key === "bucket")
        bucketSettings.push(row.settingEl);
      if (key === "endpoint") endpointRow = row;
    }
    for (const [key, name] of [
      ["accessKeyId", "Access Key ID / WebDAV 用户名"],
      ["secretAccessKey", "Secret Access Key / WebDAV 应用密码"],
    ] as const)
      new Setting(el)
        .setName(name)
        .setDesc("仅保存在此设备")
        .addText((t) => {
          t.inputEl.type = "password";
          t.setValue(credentials[key]).onChange((v) => {
            this.updateCredential(key, v);
          });
        });
    const host = new Setting(el).setName("使用桶名子域名").addToggle((t) =>
      t.setValue(!!config.virtualHost).onChange((v) => {
        config.virtualHost = v;
      })
    );
    function updateProvider() {
      endpointRow?.setDesc(
        config.provider === "oss"
          ? "阿里云 OSS 自动使用桶名子域名。例如地域 cn-hangzhou 的服务地址为 https://oss-cn-hangzhou.aliyuncs.com。"
          : ""
      );
      for (const el of bucketSettings) el.toggle(config.provider !== "webdav");
      host.settingEl.toggle(
        config.provider !== "webdav" && config.provider !== "oss"
      );
      ossRiskHint.toggle(config.provider === "oss");
    }
    updateProvider();
    new Setting(el)
      .setName("定时检查远端")
      .setDesc("保存范围设置后生效。")
      .addToggle((t) =>
        t.setValue(config.background).onChange((v) => {
          config.background = v;
        })
      );
    new Setting(el)
      .setName("确认云端批量删除")
      .setDesc("关闭后仅提醒。保存同步范围后生效。")
      .addToggle((t) =>
        t.setValue(config.confirmIncomingDeletes !== false).onChange((v) => {
          config.confirmIncomingDeletes = v;
        })
      );
    const scope = scopeSettings(config);
    let toggleButton: ButtonComponent | undefined;
    const scopeToggle = new Setting(el)
      .setName("同步范围 · 忽略规则与体积上限")
      .setDesc(scopeRulesSummary(config))
      .addButton((b) => {
        toggleButton = b;
        b.setButtonText(this.scopeRulesOpen ? "收起" : "展开").onClick(() => {
          this.scopeRulesOpen = !this.scopeRulesOpen;
          syncScopeToggle();
        });
      });
    const scopeRulesEl = el.createDiv();
    const syncScopeToggle = () => {
      scopeToggle.setDesc(scopeRulesSummary(config));
      toggleButton?.setButtonText(this.scopeRulesOpen ? "收起" : "展开");
      scopeRulesEl.toggleClass("is-hidden", !this.scopeRulesOpen);
    };
    new Setting(scopeRulesEl)
      .setName("同步范围 · 忽略目录前缀（每行一个）")
      .setDesc(
        "按目录前缀忽略本机与远端路径，例如 archive 或 附件/旧资料；留空表示不额外忽略。"
      )
      .addTextArea((t) => {
        t.inputEl.placeholder = "archive\n附件/旧资料";
        t.inputEl.rows = 3;
        t.setValue(scope.ignorePrefixes.join("\n")).onChange((v) => {
          config.ignorePrefixes = normalizeIgnoreList(
            v.split(/\r?\n/),
            normalizeIgnorePrefix
          );
          scopeToggle.setDesc(scopeRulesSummary(config));
        });
      });
    new Setting(scopeRulesEl)
      .setName("同步范围 · 忽略后缀（每行一个）")
      .setDesc("按文件名后缀忽略路径，例如 .log 或 .bak；不区分大小写。")
      .addTextArea((t) => {
        t.inputEl.placeholder = ".log\n.bak";
        t.inputEl.rows = 3;
        t.setValue(scope.ignoreSuffixes.join("\n")).onChange((v) => {
          config.ignoreSuffixes = normalizeIgnoreList(
            v.split(/\r?\n/),
            normalizeIgnoreSuffix
          );
          scopeToggle.setDesc(scopeRulesSummary(config));
        });
      });
    new Setting(scopeRulesEl)
      .setName("同步范围 · 单文件放行（每行一个）")
      .setDesc("完整路径优先于自定义忽略规则，仍受系统保护和大小限制。")
      .addTextArea((t) => {
        t.inputEl.placeholder = "archive/note.md";
        t.inputEl.rows = 2;
        t.setValue(scope.allowPaths.join("\n")).onChange((v) => {
          config.allowPaths = normalizeIgnoreList(
            v.split(/\r?\n/),
            normalizeIgnorePrefix
          );
          scopeToggle.setDesc(scopeRulesSummary(config));
        });
      });
    const numberFields = [
      [
        "maxFileSizeMb",
        "同步范围 · 本机单文件体积上限（MB）",
        "超过上限的文件不会上传，也不会因本地缺失而误删云端版本。",
        1,
        4096,
        scopeDefaults.maxFileSizeMb,
      ],
      [
        "mobileMaxTextKb",
        "同步范围 · 移动端文本文件上限（KB）",
        "仅移动端生效：文本类文件超过上限时跳过入站写盘。",
        16,
        10240,
        scopeDefaults.mobileMaxTextKb,
      ],
      [
        "mobileMaxAttachmentMb",
        "同步范围 · 移动端附件上限（MB）",
        "仅移动端生效：非文本附件超过上限时跳过入站写盘。",
        1,
        2048,
        scopeDefaults.mobileMaxAttachmentMb,
      ],
    ] as const;
    for (const [key, name, desc, min, max, fallback] of numberFields) {
      new Setting(scopeRulesEl)
        .setName(name)
        .setDesc(desc)
        .addText((t) => {
          t.inputEl.type = "number";
          t.inputEl.min = String(min);
          t.inputEl.max = String(max);
          t.setValue(String(scope[key])).onChange((v) => {
            config[key] = clamped(Number(v), min, max, fallback);
            scopeToggle.setDesc(scopeRulesSummary(config));
          });
        });
    }
    syncScopeToggle();
    new Setting(el)
      .setName("同步范围 · 同步 .obsidian 配置与插件")
      .setDesc(
        "默认开启。基础配置与外观桌面/移动共用；社区插件启用列表与插件目录（含插件本体与 data.json）按桌面/移动自动分开同步。工作区布局和无感同步自身始终排除。"
      )
      .addToggle((t) =>
        t.setValue(config.syncObsidianConfig !== false).onChange((v) => {
          config.syncObsidianConfig = v;
        })
      );
    this.configPicker(new Setting(el).setName("配置分组与社区插件"));
    new Setting(el)
      .setName("同步范围 · 应用")
      .setDesc("保存后立即生效，并把云端已存在且重新放行的文件补回本机。")
      .addButton((b) =>
        b.setButtonText("保存范围设置").onClick(() => this.saveScope())
      );
    new Setting(el)
      .setName("连接检查")
      .setDesc(connectionHint)
      .addButton((b) =>
        b.setButtonText("测试连接").onClick(() => {
          void this.testConnection();
        })
      );
    new Setting(el)
      .setName("端到端加密")
      .setDesc(
        "首次连接空桶将创建加密仓库并开始双向同步。请妥善保存口令，遗失无法恢复。"
      )
      .addButton((b) =>
        b
          .setButtonText("保存并解锁")
          .setCta()
          .onClick(() => {
            this.openEnable();
          })
      );
    new Setting(el)
      .setName("密钥管理")
      .addButton((b) => b.setButtonText("修改口令").onClick(a.changePassword))
      .addButton((b) =>
        b.setButtonText("锁定").onClick(() => {
          void this.lockNow();
        })
      );
    if (
      a.openEpochCutover ||
      a.importEpochCard ||
      a.openEpochJoin ||
      a.openEpochArchive
    ) {
      const sec = new Setting(el)
        .setName("密钥纪元安全（撤销 / 恢复卡 / 对账）")
        .setDesc(
          "Secret Key 泄露需做密钥纪元撤销（更换数据主密钥）；其他设备导入新纪元恢复卡并完成对账。"
        );
      if (a.openEpochCutover)
        sec.addButton((b) =>
          b.setButtonText("密钥撤销").onClick(() => a.openEpochCutover?.())
        );
      if (a.importEpochCard)
        sec.addButton((b) =>
          b.setButtonText("导入纪元恢复卡").onClick(() => a.importEpochCard?.())
        );
      if (a.showEpochCard)
        sec.addButton((b) =>
          b.setButtonText("导出恢复卡").onClick(() => a.showEpochCard?.())
        );
      if (a.openEpochJoin)
        sec.addButton((b) =>
          b.setButtonText("纪元加入对账").onClick(() => a.openEpochJoin?.())
        );
      if (a.openEpochArchive)
        sec.addButton((b) =>
          b
            .setButtonText("导出旧对账归档")
            .onClick(() => a.openEpochArchive?.())
        );
    }
    if (a.openEpochSweep) {
      const sw = new Setting(el)
        .setName("旧纪元数据清扫（手动）")
        .setDesc(
          "仅清扫已被后续纪元取代的退役旧纪元固定前缀（需桶 disabled 版控，PreSweepRecheck 全量复核）。"
        );
      const stEl = sw.descEl.createEl("p", { text: "" });
      void a.getEpochSweepStatusSummary?.().then(
        (t) => {
          stEl.textContent = t;
        },
        () => undefined
      );
      sw.addButton((b) =>
        b
          .setButtonText("手动清扫旧纪元")
          .setWarning()
          .onClick(() => a.openEpochSweep?.())
      );
    }
    new Setting(el)
      .setName("配置迁移")
      .setDesc(
        "桌面端与手机端均支持导出/导入加密配置，以及生成/扫描加密配对二维码自由配对。包含同步范围规则，不含同步口令、2SKD Secret Key 与本地密钥。"
      )
      .addButton((b) =>
        b.setButtonText("导出配置").onClick(() => {
          this.exportConfig();
        })
      )
      .addButton((b) =>
        b.setButtonText("导入配置").onClick(() => {
          this.importConfig();
        })
      )
      .addButton((b) =>
        b.setButtonText("生成配对二维码").onClick(() => {
          this.exportQrPairing();
        })
      )
      .addButton((b) =>
        b.setButtonText("扫码导入配对").onClick(() => {
          this.importQrPairing();
        })
      );
    if (a.desktop)
      new Setting(el)
        .setName("云端存储分析与清理预览")
        .setDesc(cleanupHint)
        .addButton((b) => b.setButtonText("预览清理").onClick(a.clean));
    this.renderAdvanced(el);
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
