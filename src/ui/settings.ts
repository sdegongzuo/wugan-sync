import {
  type App,
  type ButtonComponent,
  Modal,
  Notice,
  type Plugin,
  PluginSettingTab,
  Setting,
} from "obsidian";
import type { Config } from "../remote/sign";
import { classifyError, message, ProgressNotice } from "./messages";

export { message } from "./messages";

declare const __WUGAN_V2__: boolean;
export type Settings = Omit<
  Config,
  "accessKeyId" | "secretAccessKey" | "mobile" | "provider"
> & { background: boolean; provider: Config["provider"] | "webdav" };
export type Credentials = Pick<Config, "accessKeyId" | "secretAccessKey">;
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
export interface Actions {
  settings: Settings;
  credentials: Credentials;
  enable: (
    settings: Settings,
    credentials: Credentials,
    password: string
  ) => Promise<void>;
  lock: () => Promise<void>;
  changePassword: () => void;
  clean: () => void;
  desktop: boolean;
  autoGCEnabled: boolean;
  setAutoGC?: (enabled: boolean) => Promise<void>;
  statusSummary: () => string;
}
export class SettingsTab extends PluginSettingTab {
  constructor(
    app: App,
    plugin: Plugin,
    private actions: Actions
  ) {
    super(app, plugin);
  }
  display() {
    const el = this.containerEl;
    el.empty();
    const a = this.actions;
    const summary = el.createEl("p", {
      text: a.statusSummary(),
      cls: "wugan-status-summary",
    });
    summary.style.fontWeight = "600";
    const config = { ...a.settings };
    const credentials = { ...a.credentials };
    new Setting(el).setName("服务商").addDropdown((d) =>
      d
        .addOptions({
          s3: "S3 / MinIO",
          oss: "阿里云 OSS",
          r2: "Cloudflare R2",
          webdav: "WebDAV",
        })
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
            credentials[key] = v;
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
      .setName("端到端加密")
      .setDesc(
        "首次连接空桶将创建加密仓库并开始双向同步。请妥善保存口令，遗失无法恢复。"
      )
      .addButton((b) =>
        b
          .setButtonText("保存并解锁")
          .setCta()
          .onClick(() => {
            new Prompt(
              this.app,
              "解锁或创建仓库",
              ["同步口令"],
              async ([password]) => {
                const progress = new ProgressNotice("正在验证连接与口令…");
                try {
                  await a.enable(config, credentials, password);
                  progress.done("已解锁并开始同步");
                  this.display();
                } catch (err) {
                  const text = classifyError(err).userMessage;
                  progress.fail(text);
                  throw new Error(text);
                }
              }
            ).open();
          })
      );
    new Setting(el)
      .setName("密钥管理")
      .addButton((b) => b.setButtonText("修改口令").onClick(a.changePassword))
      .addButton((b) =>
        b.setButtonText("锁定").onClick(async () => {
          await a.lock();
          this.display();
        })
      );
    if (a.desktop)
      new Setting(el)
        .setName("手动清理")
        .setDesc("先预览，确认后才会删除远端对象。")
        .addButton((b) => b.setButtonText("预览").onClick(a.clean));
    const configure = a.setAutoGC;
    if (__WUGAN_V2__ && configure)
      new Setting(el)
        .setName("v2 自动清理（仅本设备）")
        .setDesc(
          "需开启定时检查。连续两次相隔至少 24 小时的扫描确认后，自动永久删除超过 37 天的孤立对象。请先备份并升级所有设备。"
        )
        .addButton((b) =>
          b
            .setButtonText(a.autoGCEnabled ? "关闭" : "启用")
            .onClick(async () => {
              if (a.autoGCEnabled) {
                try {
                  await configure(false);
                  this.display();
                } catch (err) {
                  new Notice(message(err));
                }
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
                  this.display();
                }
              ).open();
            })
        );
  }
}
