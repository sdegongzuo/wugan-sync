import {
  type App,
  type ButtonComponent,
  Modal,
  Notice,
  Platform,
  Setting,
} from "obsidian";
import {
  type ConfigBundle,
  configFileName,
  encryptConfig,
  importConfigText,
} from "./config-transfer";
import { copyToClipboard, exportText } from "./export-actions";
import { message } from "./messages";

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
  private values: string[] = [];
  private inputs: HTMLInputElement[] = [];
  private submitGen = 0;
  private closed = false;
  constructor(
    app: App,
    private title: string,
    private fields: PromptField[],
    private submit: (
      values: string[],
      ctx?: { isActive: () => boolean }
    ) => Promise<void>,
    private warning = "",
    private auxActions?: Array<{
      label: string;
      onClick: (setValue: (index: number, value: string) => void) => void;
    }>,
    private onCloseCallback?: () => void
  ) {
    super(app);
  }
  onOpen() {
    this.closed = false;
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
    this.values = fields.map(() => "");
    this.inputs = [];
    const values = this.values;
    const inputs = this.inputs;
    let button: ButtonComponent | undefined;
    let busy = false;
    const submit = async () => {
      if (busy || this.closed) return;
      const empty = fields.findIndex(
        (_, i) => !values[i] && !fields[i].optional
      );
      if (empty >= 0) {
        new Notice(`请填写「${fields[empty].label}」`);
        inputs[empty]?.focus();
        return;
      }
      busy = true;
      const gen = ++this.submitGen;
      const isActive = () => !this.closed && this.submitGen === gen;
      button?.setDisabled(true).setButtonText("处理中…");
      try {
        await this.submit([...values], { isActive });
        if (isActive()) this.close();
      } catch (err) {
        if (!isActive()) return;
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
    const actionRow = new Setting(this.contentEl);
    if (this.auxActions?.length) {
      const setValue = (index: number, value: string) => {
        if (index < 0 || index >= values.length) return;
        values[index] = value;
        const input = inputs[index];
        if (input) input.value = value;
      };
      for (const act of this.auxActions) {
        actionRow.addButton((b) =>
          b.setButtonText(act.label).onClick(() => act.onClick(setValue))
        );
      }
    }
    actionRow.addButton((b) => {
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
    if (this.closed) return;
    this.closed = true;
    this.submitGen++;
    for (let i = 0; i < this.inputs.length; i++) {
      this.inputs[i].value = "";
    }
    for (let i = 0; i < this.values.length; i++) {
      this.values[i] = "";
    }
    this.inputs = [];
    this.values = [];
    this.contentEl.empty();
    const cb = this.onCloseCallback;
    this.onCloseCallback = undefined;
    cb?.();
  }
}

export class ExportConfigModal extends Modal {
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

export class ImportConfigModal extends Modal {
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
