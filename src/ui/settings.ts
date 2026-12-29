import {
  type App,
  Modal,
  Notice,
  type Plugin,
  PluginSettingTab,
  Setting,
} from "obsidian";
import type { Config } from "../remote/sign";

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
export function message(err: unknown) {
  return err instanceof Error ? err.message : "操作失败";
}
export class Prompt extends Modal {
  constructor(
    app: App,
    private title: string,
    private fields: string[],
    private submit: (values: string[]) => Promise<void>,
    private warning = ""
  ) {
    super(app);
  }
  onOpen() {
    this.setTitle(this.title);
    const values = this.fields.map(() => "");
    if (this.warning) this.contentEl.createEl("p", { text: this.warning });
    for (const [i, name] of this.fields.entries()) {
      new Setting(this.contentEl).setName(name).addText((t) => {
        t.inputEl.type = "password";
        t.onChange((v) => {
          values[i] = v;
        });
      });
    }
    new Setting(this.contentEl).addButton((b) =>
      b
        .setButtonText("确认")
        .setCta()
        .onClick(async () => {
          if (values.some((v) => !v)) {
            new Notice("请填写全部口令");
            return;
          }
          b.setDisabled(true);
          try {
            await this.submit(values);
            this.close();
          } catch (err) {
            new Notice(message(err));
            b.setDisabled(false);
          }
        })
    );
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
                await a.enable(config, credentials, password);
                new Notice("已解锁");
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
          new Notice("已锁定");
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
                ["输入 DELETE 授权自动删除"],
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
