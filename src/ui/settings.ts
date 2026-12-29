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
import type { Config } from "../remote/sign";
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

export type { Credentials } from "./credentials";
export { message } from "./messages";

declare const __WUGAN_V2__: boolean;
export type Settings = Omit<
  Config,
  "accessKeyId" | "secretAccessKey" | "mobile" | "provider"
> & { background: boolean; provider: Config["provider"] | "webdav" };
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
    virtualHost: c.virtualHost === true,
  };
}
export type PromptField =
  string | { label: string; secret?: boolean; placeholder?: string };

type ResolvedField = { label: string; secret: boolean; placeholder?: string };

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
          ? { label: field, secret: true }
          : {
              label: field.label,
              secret: field.secret !== false,
              placeholder: field.placeholder,
            }
    );
    const values = fields.map(() => "");
    const inputs: HTMLInputElement[] = [];
    let button: ButtonComponent | undefined;
    let busy = false;
    const submit = async () => {
      if (busy) return;
      const empty = fields.findIndex((_, i) => !values[i]);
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
  private currentText: string;
  constructor(
    app: App,
    private plainText: string
  ) {
    super(app);
    this.currentText = plainText;
  }
  onOpen() {
    this.setTitle("导出配置");
    this.contentEl.createEl("p", {
      text: "复制以下文本到另一台设备的「导入配置」，或下载为 JSON 文件。可在下方设置加密口令后再导出；不包含同步口令与本地密钥，请妥善保管。",
    });
    const area = this.contentEl.createEl("textarea", {
      cls: "wugan-config-text",
    });
    area.value = this.currentText;
    area.readOnly = true;
    area.rows = 12;
    const encryptRow = new Setting(this.contentEl)
      .setName("加密口令（可选）")
      .setDesc(
        "设置后点击「加密」，导出内容将用 AES-GCM 加密，导入时需输入同一口令。"
      )
      .addText((t) => {
        t.inputEl.type = "password";
        t.inputEl.placeholder = "留空则导出明文";
        t.onChange((v) => {
          this.password = v;
        });
      });
    encryptRow.addButton((b) =>
      b.setButtonText("加密").onClick(() => {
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
            area.select();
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
      .addButton((b) =>
        b
          .setButtonText("复制")
          .setCta()
          .onClick(() => {
            area.select();
            void copyToClipboard(this.currentText).then((ok) => {
              if (!ok) area.select();
              new Notice(ok ? "已复制到剪贴板" : "复制失败，请手动全选复制");
            });
          })
      )
      .addButton((b) =>
        b.setButtonText("下载 JSON 文件").onClick(() => {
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
        })
      );
    area.focus();
    area.select();
  }
  onClose() {
    this.contentEl.empty();
  }
}
class ImportConfigModal extends Modal {
  private password = "";
  private busy = false;
  constructor(
    app: App,
    private submit: (bundle: ConfigBundle) => void
  ) {
    super(app);
  }
  private async attempt(text: string) {
    if (this.busy) return;
    this.busy = true;
    try {
      const bundle = await importConfigText(text, this.password);
      this.submit(bundle);
      this.close();
    } catch (err) {
      new Notice(message(err));
    } finally {
      this.busy = false;
    }
  }
  onOpen() {
    this.setTitle("导入配置");
    this.contentEl.createEl("p", {
      text: "粘贴另一台设备导出的配置文本，或选择导出的 JSON 文件：",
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
      .addButton((b) =>
        b
          .setButtonText("导入")
          .setCta()
          .onClick(() => {
            void this.attempt(area.value);
          })
      )
      .addButton((b) =>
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
        })
      );
    area.focus();
  }
  onClose() {
    this.contentEl.empty();
  }
}
export interface Actions {
  settings: Settings;
  credentials: Credentials;
  enable: (
    settings: Settings,
    credentials: Credentials,
    password: string
  ) => Promise<void>;
  testConnection: (
    settings: Settings,
    credentials: Credentials
  ) => Promise<{ ok: boolean; message: string }>;
  lock: () => Promise<void>;
  changePassword: () => void;
  clean: () => void;
  desktop: boolean;
  autoGCEnabled: boolean;
  setAutoGC?: (enabled: boolean) => Promise<void>;
  statusSummary: () => string;
}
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
    if (key === "virtualHost") return this.draft.virtualHost;
    if (key === "background") return this.draft.background;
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
    if (key === "background") {
      this.draft.background = value === true;
      return;
    }
    const text = typeof value === "string" ? value.trim() : "";
    if (key === "endpoint") this.draft.endpoint = text;
    else if (key === "region") this.draft.region = text;
    else if (key === "bucket") this.draft.bucket = text;
    else if (key === "root") this.draft.root = text;
  }
  private openEnable() {
    const a = this.actions;
    new Prompt(this.app, "解锁或创建仓库", ["同步口令"], async ([password]) => {
      const progress = new ProgressNotice("正在验证连接与口令…");
      try {
        await a.enable({ ...this.draft }, this.resolvedCredentials(), password);
        progress.done("已解锁并开始同步");
        this.resetDraft();
        this.refresh();
      } catch (err) {
        const text = classifyError(err).userMessage;
        progress.fail(text);
        throw new Error(text);
      }
    }).open();
  }
  private exportConfig() {
    const text = exportConfig(this.draft, this.resolvedCredentials());
    new ExportConfigModal(this.app, text).open();
  }
  private importConfig() {
    new ImportConfigModal(this.app, (bundle) => {
      this.draft = bundle.settings;
      this.credentials = bundle.credentials;
      this.refs = { ...this.fixedRefs };
      this.syncSecrets();
      this.refresh();
      new Notice("已导入配置，请输入同步口令解锁并开始同步");
      window.setTimeout(() => this.openEnable(), 0);
    }).open();
  }
  private async lockNow() {
    await this.actions.lock();
    this.resetDraft();
    this.refresh();
  }
  private toggleAutoGC() {
    const a = this.actions;
    const configure = a.setAutoGC;
    if (!configure) return;
    if (a.autoGCEnabled) {
      void configure(false)
        .then(() => {
          this.refresh();
        })
        .catch((err: unknown) => {
          new Notice(message(err));
        });
      return;
    }
    new Prompt(
      this.app,
      "确认启用自动清理",
      [
        {
          label: "输入 DELETE 授权自动删除",
          secret: false,
          placeholder: "DELETE",
        },
      ],
      async ([confirm]) => {
        if (confirm !== "DELETE") throw new Error("未确认");
        await configure(true);
        this.refresh();
      }
    ).open();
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
        name: "服务地址（含 https://，不含桶名）",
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
        name: "使用桶名子域名（OSS 强制开启）",
        visible: () => this.draft.provider !== "webdav",
        control: { type: "toggle", key: "virtualHost" },
      },
      {
        name: "定时检查远端",
        control: { type: "toggle", key: "background" },
      },
      {
        name: "连接检查",
        desc: "用当前填写的服务地址与凭据检查网络、认证和远端状态，不写入任何数据。",
        render: (setting) => {
          setting.addButton((b) =>
            b.setButtonText("测试连接").onClick(() => {
              void this.testConnection();
            })
          );
        },
      },
      {
        name: "端到端加密",
        desc: "首次连接空桶将创建加密仓库并开始双向同步。请妥善保存口令，遗失无法恢复。",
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
    ];
    items.push({
      name: "配置迁移",
      desc: "默认导出为可复制的文本（也可下载 JSON 文件），可选设置加密口令加密导出；内容不含同步口令与本地密钥。新设备导入后输入同步口令即可开始同步。",
      render: (setting) => {
        setting
          .addButton((b) =>
            b.setButtonText("导出配置").onClick(() => this.exportConfig())
          )
          .addButton((b) =>
            b.setButtonText("导入配置").onClick(() => this.importConfig())
          );
      },
    });
    if (this.actions.desktop)
      items.push({
        name: "手动清理",
        desc: "先预览，确认后才会删除远端对象。",
        render: (setting) => {
          setting.addButton((b) =>
            b.setButtonText("预览").onClick(this.actions.clean)
          );
        },
      });
    if (__WUGAN_V2__ && this.actions.setAutoGC)
      items.push({
        name: "v2 自动清理（仅本设备）",
        desc: "需开启定时检查。连续两次相隔至少 24 小时的扫描确认后，自动永久删除超过 37 天的孤立对象。请先备份并升级所有设备。",
        render: (setting) => {
          setting.addButton((b) =>
            b
              .setButtonText(this.actions.autoGCEnabled ? "关闭" : "启用")
              .onClick(() => this.toggleAutoGC())
          );
        },
      });
    return items;
  }
  display() {
    this.resetDraft();
    this.renderLegacy();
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
    let region: HTMLInputElement;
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
    const host = new Setting(el)
      .setName("使用桶名子域名（OSS 强制开启）")
      .addToggle((t) =>
        t.setValue(!!config.virtualHost).onChange((v) => {
          config.virtualHost = v;
        })
      );
    bucketSettings.push(host.settingEl);
    function updateProvider() {
      for (const el of bucketSettings) el.toggle(config.provider !== "webdav");
    }
    updateProvider();
    new Setting(el).setName("定时检查远端").addToggle((t) =>
      t.setValue(config.background).onChange((v) => {
        config.background = v;
      })
    );
    new Setting(el)
      .setName("连接检查")
      .setDesc(
        "用当前填写的服务地址与凭据检查网络、认证和远端状态，不写入任何数据。"
      )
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
    new Setting(el)
      .setName("配置迁移")
      .setDesc(
        "默认导出为可复制的文本（也可下载 JSON 文件），可选设置加密口令加密导出；内容不含同步口令与本地密钥。新设备导入后输入同步口令即可开始同步。"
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
      );
    if (a.desktop)
      new Setting(el)
        .setName("手动清理")
        .setDesc("先预览，确认后才会删除远端对象。")
        .addButton((b) => b.setButtonText("预览").onClick(a.clean));
    if (__WUGAN_V2__ && a.setAutoGC)
      new Setting(el)
        .setName("v2 自动清理（仅本设备）")
        .setDesc(
          "需开启定时检查。连续两次相隔至少 24 小时的扫描确认后，自动永久删除超过 37 天的孤立对象。请先备份并升级所有设备。"
        )
        .addButton((b) =>
          b.setButtonText(a.autoGCEnabled ? "关闭" : "启用").onClick(() => {
            this.toggleAutoGC();
          })
        );
  }
}
