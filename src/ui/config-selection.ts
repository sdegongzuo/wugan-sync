import {
  type App,
  type ButtonComponent,
  Modal,
  Notice,
  Setting,
} from "obsidian";
import {
  type ConfigGroup,
  cloneConfigSelection,
  configGroups,
  configSelection,
  freezeConfigSelection,
  type ScopeSettings,
  validPluginId,
} from "../core/scope";

const labels: Record<ConfigGroup, string> = {
  "app.json": "基础设置",
  "appearance.json": "外观",
  "hotkeys.json": "快捷键",
  "core-plugins.json": "核心插件启用列表",
  "community-plugins.json": "社区插件启用列表（按端隔离）",
  snippets: "CSS 片段",
  themes: "主题文件",
  plugins: "社区插件本体与配置（按端隔离）",
};
type Selection = ReturnType<typeof configSelection>;
type Target = keyof Selection["pluginIds"];

function update<T>(items: T[], value: T, enabled: boolean) {
  const next = items.filter((item) => item !== value);
  if (enabled) next.push(value);
  return next;
}

function diffSize(a: string[], b: string[]) {
  const sa = new Set(a);
  const sb = new Set(b);
  let n = 0;
  for (const item of sa) if (!sb.has(item)) n++;
  for (const item of sb) if (!sa.has(item)) n++;
  return n;
}

export function countSelectionChanges(before: Selection, after: Selection) {
  let total = 0;
  for (const target of ["desktop", "mobile"] as const) {
    total += diffSize(before.configGroups[target], after.configGroups[target]);
    total += diffSize(before.pluginIds[target], after.pluginIds[target]);
  }
  return total;
}

export type ConfigSelectionSubmitMeta = {
  target: Target;
  enableSync: boolean;
};

export type ConfigSelectionModalOptions = {
  confirmToEnable?: boolean;
  allowUnchangedConfirm?: boolean;
  onCancel?: () => void;
};

export class ConfigSelectionModal extends Modal {
  private scopeDraft: Selection;
  private target: Target;
  private installed = new Map<string, string>();
  private status = "正在读取插件列表…";
  private saving = false;
  private submitted = false;
  private searchQuery = "";
  private footerEl?: HTMLDivElement;
  private readonly initialDraft: Selection;
  private footerDescEl?: HTMLElement;
  private footerSaveBtn?: ButtonComponent;
  private readonly confirmToEnable: boolean;
  private readonly allowUnchangedConfirm: boolean;
  private readonly onCancel?: () => void;

  constructor(
    app: App,
    settings: ScopeSettings,
    private current: Target,
    private submit: (
      selection: Selection,
      meta: ConfigSelectionSubmitMeta
    ) => void | Promise<void>,
    private syncEnabled = true,
    options?: ConfigSelectionModalOptions
  ) {
    super(app);
    this.target = current;
    this.scopeDraft = cloneConfigSelection(configSelection(settings));
    this.initialDraft = cloneConfigSelection(configSelection(settings));
    this.confirmToEnable = options?.confirmToEnable === true;
    this.allowUnchangedConfirm =
      this.confirmToEnable || options?.allowUnchangedConfirm === true;
    this.onCancel = options?.onCancel;
  }
  private canSubmit(changes: number) {
    if (this.saving) return false;
    return changes > 0 || this.allowUnchangedConfirm;
  }
  private submitButtonLabel(changes: number) {
    if (this.saving) return "保存中…";
    if (this.confirmToEnable) return "确认并开启同步";
    if (changes === 0 && this.allowUnchangedConfirm) return "确认当前范围";
    return "保存选择";
  }
  private updateFooterStatus() {
    const changes = countSelectionChanges(this.initialDraft, this.scopeDraft);
    if (this.footerDescEl) {
      const base = this.saving
        ? "正在保存配置选择…"
        : this.confirmToEnable
          ? changes > 0
            ? `已调整 ${changes} 项，确认后将一次性保存范围并开启 .obsidian 配置同步`
            : "请核对当前平台的同步范围，确认后将一次性开启 .obsidian 配置同步"
          : changes > 0
            ? `有 ${changes} 项未保存的修改，${this.syncEnabled ? "保存后立即生效" : "保存后先落盘"}`
            : this.allowUnchangedConfirm
              ? "尚未确认当前平台同步范围，可直接确认保存（不会自动开启同步）"
              : this.syncEnabled
                ? "暂无未保存的修改"
                : "暂无未保存的修改（开启配置同步后保存才会同步）";
      this.footerDescEl.textContent = base;
      this.footerDescEl.toggleClass(
        "wugan-dirty-desc",
        (changes > 0 || this.confirmToEnable) && !this.saving
      );
    }
    if (this.footerSaveBtn) {
      this.footerSaveBtn.setDisabled(!this.canSubmit(changes));
      this.footerSaveBtn.setButtonText(this.submitButtonLabel(changes));
    }
  }
  private syncRowDirtyUi(row: Setting, before: boolean, after: boolean) {
    const dirty = before !== after;
    row.nameEl.toggleClass("wugan-name-changed", dirty);
    if (dirty) {
      if (!row.nameEl.querySelector(".wugan-changed-tag"))
        row.nameEl.createSpan({ cls: "wugan-changed-tag", text: "已修改" });
    } else {
      row.nameEl.querySelector(".wugan-changed-tag")?.remove();
    }
  }
  onOpen() {
    this.setTitle(
      this.confirmToEnable ? "确认 .obsidian 同步范围" : "选择同步配置"
    );
    this.contentEl.addClass("wugan-config-picker");
    this.render();
    void this.loadPlugins();
  }
  onClose() {
    if (!this.submitted) this.onCancel?.();
  }
  private async loadPlugins() {
    const { adapter, configDir } = this.app.vault;
    const root = `${configDir}/plugins`;
    try {
      const { folders } = await adapter.list(root);
      for (const folder of folders) {
        const id = folder.slice(root.length + 1);
        if (folder.startsWith(`${root}/`) && validPluginId(id))
          this.installed.set(id.toLowerCase(), id);
      }
      this.status = this.installed.size ? "" : "没有发现其他社区插件。";
    } catch {
      this.status = "无法读取插件目录，已保留原来的选择。";
    }
    if (this.contentEl.isConnected) this.render();
  }
  private render() {
    const el = this.contentEl;
    el.empty();
    this.footerEl?.remove();
    const target = this.target;
    const { configGroups: groups, pluginIds } = this.scopeDraft;
    new Setting(el)
      .setName("编辑平台")
      .setDesc(
        "两组规则独立保存。迁移配置时仅携带基础选项，插件需在每台设备重新勾选。"
      )
      .addDropdown((d) => {
        for (const key of ["desktop", "mobile"] as const)
          d.addOption(
            key,
            (key === "desktop" ? "桌面端" : "移动端") +
              (key === this.current ? "（本机）" : "")
          );
        d.setValue(target).onChange((value) => {
          this.target = value === "mobile" ? "mobile" : "desktop";
          this.render();
        });
      });
    for (const key of configGroups) {
      const beforeGroups = this.initialDraft.configGroups[target];
      const row = new Setting(el)
        .setName(labels[key])
        .setDesc(key.endsWith(".json") ? key : `${key}/`);
      this.syncRowDirtyUi(
        row,
        beforeGroups.includes(key),
        groups[target].includes(key)
      );
      row.addToggle((t) =>
        t.setValue(groups[target].includes(key)).onChange((on) => {
          groups[target] = update(groups[target], key, on);
          this.syncRowDirtyUi(
            row,
            beforeGroups.includes(key),
            groups[target].includes(key)
          );
          this.updateFooterStatus();
        })
      );
    }
    el.createEl("h3", { text: "社区插件单独授权（关闭全量插件同步时生效）" });
    el.createEl("p", {
      text: "开启上方“社区插件本体与配置”时会按桌面/移动分别同步其他插件的全部文件与 data.json（仍排除无感同步自身）。关闭该项后，仅同步下方勾选插件的 data.json。data.json 可能包含密钥、令牌或本地路径，请注意风险；接收插件更新后可能需要重启 Obsidian。",
    });
    if (this.status) el.createEl("p", { text: this.status });
    const ids = [
      ...new Set([...pluginIds[target], ...this.installed.keys()]),
    ].sort();
    const search = el.createEl("input", {
      type: "search",
      placeholder: "按插件 ID 搜索",
      attr: { "aria-label": "按插件 ID 搜索" },
    });
    search.value = this.searchQuery;
    search.hidden = ids.length === 0;
    const list = el.createDiv();
    const show = () => {
      list.empty();
      const query = search.value.trim().toLowerCase();
      for (const id of ids) {
        if (!id.includes(query)) continue;
        const row = new Setting(list).setName(this.installed.get(id) ?? id);
        const warnings = [];
        if (!this.installed.has(id))
          warnings.push("本机未发现该目录，取消勾选可停止同步");
        if (
          /ai|gpt|copilot|gemini|llm|sync|publish|git|cloud|s3|webdav|translate|notion|telegram|proxy|auth|token|backup/i.test(
            id
          )
        )
          warnings.push("可能含服务凭据，请特别留意");
        if (warnings.length) row.setDesc(warnings.join("。"));
        const beforePlugins = this.initialDraft.pluginIds[target];
        this.syncRowDirtyUi(
          row,
          beforePlugins.includes(id),
          pluginIds[target].includes(id)
        );
        row.addToggle((t) =>
          t.setValue(pluginIds[target].includes(id)).onChange((on) => {
            pluginIds[target] = update(pluginIds[target], id, on);
            this.syncRowDirtyUi(
              row,
              beforePlugins.includes(id),
              pluginIds[target].includes(id)
            );
            this.updateFooterStatus();
          })
        );
      }
      if (query && !list.childElementCount)
        list.createEl("p", { text: "没有匹配的插件。" });
    };
    search.oninput = () => {
      this.searchQuery = search.value;
      show();
    };
    show();
    const footerEl = this.modalEl.createDiv({
      cls: "wugan-config-picker-footer",
    });
    this.footerEl = footerEl;
    const footer = new Setting(footerEl)
      .setDesc(
        this.syncEnabled
          ? "点击保存后立即生效。"
          : "点击保存后立即落盘；开启 .obsidian 配置与插件同步后才会执行同步。"
      )
      .addButton((b) => b.setButtonText("取消").onClick(() => this.close()))
      .addButton((b) => {
        this.footerSaveBtn = b;
        b.setButtonText("保存选择")
          .setCta()
          .onClick(() => {
            if (this.saving) return;
            const changes = countSelectionChanges(
              this.initialDraft,
              this.scopeDraft
            );
            if (!this.canSubmit(changes)) {
              this.close();
              return;
            }
            const snapshot = freezeConfigSelection(
              cloneConfigSelection(configSelection(this.scopeDraft))
            );
            const meta: ConfigSelectionSubmitMeta = {
              target: this.target,
              enableSync: this.confirmToEnable,
            };
            this.saving = true;
            this.updateFooterStatus();
            void Promise.resolve(this.submit(snapshot, meta))
              .then(() => {
                this.submitted = true;
                this.close();
              })
              .catch((err: unknown) => {
                this.saving = false;
                this.updateFooterStatus();
                new Notice(err instanceof Error ? err.message : String(err));
              });
          });
      });
    this.footerDescEl = footer.descEl;
    this.updateFooterStatus();
  }
}
