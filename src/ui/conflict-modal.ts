import { type App, Modal, Notice } from "obsidian";
import type { ConflictEntry, ConflictVersion } from "../core/schema";
import {
  canConcatConflict,
  type LoadedConflict,
  type ResolveAction,
} from "../sync/conflicts";
import { formatDeviceLabel } from "../sync/devices";
import { diffPreview } from "./diff-preview";
import { message } from "./messages";

export interface ConflictModalActions {
  load: (entry: ConflictEntry) => Promise<LoadedConflict>;
  resolve: (entry: ConflictEntry, action: ResolveAction) => Promise<void>;
  openFile: (path: string) => void;
  label?: (deviceId: string) => string;
}

function formatDateTime(ms: number) {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function formatBytes(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}
function describeVersion(
  label: string,
  version: ConflictVersion,
  selfDeviceId: string,
  deviceLabel?: (deviceId: string) => string
) {
  const who =
    version.deviceId === selfDeviceId
      ? "本机"
      : (deviceLabel?.(version.deviceId) ??
        formatDeviceLabel(undefined, version.deviceId, selfDeviceId));
  return `${label} · ${who} · ${formatDateTime(version.createdAtMs)} · ${formatBytes(version.plainSize)}`;
}

export class ConflictModal extends Modal {
  constructor(
    app: App,
    private entry: ConflictEntry,
    private selfDeviceId: string,
    private actions: ConflictModalActions
  ) {
    super(app);
  }
  onOpen() {
    this.modalEl.addClass("wugan-conflict-modal");
    this.setTitle(`解决冲突 · ${this.entry.path}`);
    const root = this.contentEl;
    const hint =
      this.entry.mode === "local-held"
        ? "当前文件保留了你的本机修改，已暂停单独推送；处理后将立刻同步到所有设备。"
        : "各设备已自动保留较新版本，另一版本安全暂存在收件箱中；任一设备处理后全端自动消解。";
    root.createEl("p", { text: hint, cls: "wugan-conflict-hint" });

    const meta = root.createDiv({ cls: "wugan-conflict-meta" });
    meta.createDiv({
      text: describeVersion(
        "当前文件 (+)",
        this.entry.current,
        this.selfDeviceId,
        this.actions.label
      ),
      cls: "wugan-conflict-badge wugan-conflict-badge-add",
    });
    meta.createDiv({
      text: describeVersion(
        "另一版本 (-)",
        this.entry.other,
        this.selfDeviceId,
        this.actions.label
      ),
      cls: "wugan-conflict-badge wugan-conflict-badge-del",
    });

    const body = root.createDiv({ cls: "wugan-conflict-body" });
    body.createEl("p", { text: "正在加载版本内容…" });

    void this.loadInto(body);
  }
  private async loadInto(body: HTMLElement) {
    let loaded: LoadedConflict;
    try {
      loaded = await this.actions.load(this.entry);
    } catch (err) {
      body.empty();
      body.createEl("p", {
        text: `加载冲突版本失败：${message(err)}`,
        cls: "wugan-conflict-error",
      });
      return;
    }
    body.empty();
    let mode: "diff" | "edit" = "diff";
    const buttons: HTMLButtonElement[] = [];
    let editor: HTMLTextAreaElement | undefined;
    let saveEditBtn: HTMLButtonElement | undefined;

    const disableAll = (disabled: boolean) => {
      for (const b of buttons) b.disabled = disabled;
      if (editor) editor.disabled = disabled;
    };
    const run = async (action: ResolveAction) => {
      disableAll(true);
      try {
        await this.actions.resolve(this.entry, action);
        this.close();
      } catch (err) {
        new Notice(message(err));
        disableAll(false);
      }
    };

    const allowConcat = canConcatConflict(loaded);
    if (
      loaded.isText &&
      loaded.currentText !== undefined &&
      loaded.otherText !== undefined
    ) {
      if (!allowConcat) {
        body.createEl("p", {
          text: "该文件为结构化格式，不支持上下拼接两版，请保留单版、另存副本或手动编辑。",
          cls: "wugan-conflict-hint",
        });
      }
      const currentText = loaded.currentText;
      const otherText = loaded.otherText;
      const tabs = body.createDiv({ cls: "wugan-conflict-tabs" });
      const diffTab = tabs.createEl("button", {
        text: "差异对比",
        cls: "mod-cta",
      });
      const editTab = tabs.createEl("button", { text: "手动编辑合并" });
      const openBtn = tabs.createEl("button", {
        text: "打开原文件",
        cls: "wugan-conflict-open",
      });
      buttons.push(diffTab, editTab, openBtn);
      openBtn.onclick = () => {
        this.close();
        this.actions.openFile(this.entry.path);
      };

      const diffPanel = body.createDiv({ cls: "wugan-diff-panel" });
      const preview = diffPreview(otherText, currentText);
      if (!preview.lines.length) diffPanel.createEl("p", { text: "没有差异" });
      if (preview.coarse)
        diffPanel.createDiv({
          text: "内容过长，差异区域按整段删除和新增展示。",
          cls: "wugan-diff-truncated",
        });
      if (preview.truncated)
        diffPanel.createDiv({
          text: "超长行或预览内容过大，已截断显示局部内容。",
          cls: "wugan-diff-truncated",
        });
      for (const line of preview.lines) {
        const row = diffPanel.createDiv({
          cls: `wugan-diff-line wugan-diff-${line.kind}`,
        });
        row.createSpan({
          text: line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ",
          cls: "wugan-diff-gutter",
        });
        const content = row.createSpan({ cls: "wugan-diff-text" });
        if (line.segments?.length) {
          for (const seg of line.segments) {
            content.createSpan({
              text: seg.text,
              cls:
                seg.kind === "same" ? undefined : `wugan-diff-seg-${seg.kind}`,
            });
          }
        } else {
          content.setText(line.text || " ");
        }
      }
      if (preview.omitted) {
        diffPanel.createDiv({
          text: `已省略 ${preview.omitted} 行。`,
          cls: "wugan-diff-truncated",
        });
      }

      const editPanel = body.createDiv({ cls: "wugan-edit-panel is-hidden" });
      const helperRow = editPanel.createDiv({ cls: "wugan-edit-helpers" });
      const fillCurrent = helperRow.createEl("button", { text: "填入当前版" });
      const fillOther = helperRow.createEl("button", { text: "填入另一版" });
      buttons.push(fillCurrent, fillOther);
      const textarea = editPanel.createEl("textarea", {
        cls: "wugan-conflict-editor",
      });
      textarea.value = currentText;
      editor = textarea;
      fillCurrent.onclick = () => {
        textarea.value = currentText;
      };
      fillOther.onclick = () => {
        textarea.value = otherText;
      };
      if (allowConcat) {
        const fillBoth = helperRow.createEl("button", { text: "填入两版拼接" });
        buttons.push(fillBoth);
        fillBoth.onclick = () => {
          const first = currentText.replace(/\n+$/, "");
          const second = otherText.replace(/^\n+/, "");
          textarea.value =
            first && second ? `${first}\n\n${second}` : first || second;
        };
      }

      const switchTab = (next: "diff" | "edit") => {
        mode = next;
        diffTab.toggleClass("mod-cta", mode === "diff");
        editTab.toggleClass("mod-cta", mode === "edit");
        diffPanel.toggleClass("is-hidden", mode !== "diff");
        editPanel.toggleClass("is-hidden", mode !== "edit");
        saveEditBtn?.toggleClass("is-hidden", mode !== "edit");
      };
      diffTab.onclick = () => switchTab("diff");
      editTab.onclick = () => switchTab("edit");
    } else {
      const card = body.createDiv({ cls: "wugan-conflict-binary" });
      card.createEl("p", {
        text: "该文件为二进制或非文本格式，无法逐行对比，请直接选择保留哪一版，或将另一版另存为副本。",
      });
      card.createEl("p", {
        text: `当前文件 SHA-256：${this.entry.current.plainSha256.slice(0, 12)}…`,
      });
      card.createEl("p", {
        text: `另一版本 SHA-256：${this.entry.other.plainSha256.slice(0, 12)}…`,
      });
    }

    const actionsRow = body.createDiv({ cls: "wugan-conflict-actions" });
    const keepCurrent = actionsRow.createEl("button", {
      text: "保留当前版",
      cls: "mod-cta",
    });
    const takeOther = actionsRow.createEl("button", { text: "采用另一版" });
    buttons.push(keepCurrent, takeOther);
    keepCurrent.onclick = () => void run({ kind: "keep-current" });
    takeOther.onclick = () => void run({ kind: "take-other" });

    if (allowConcat) {
      const concatBtn = actionsRow.createEl("button", { text: "上下拼接两版" });
      buttons.push(concatBtn);
      concatBtn.onclick = () => void run({ kind: "concat" });
    }
    if (loaded.isText) {
      saveEditBtn = actionsRow.createEl("button", {
        text: "保存手动合并",
        cls: "mod-cta is-hidden",
      });
      buttons.push(saveEditBtn);
      saveEditBtn.onclick = () =>
        void run({ kind: "custom", text: editor?.value ?? "" });
    }

    const saveCopy = actionsRow.createEl("button", {
      text: "另存副本",
      cls: "wugan-conflict-secondary",
    });
    buttons.push(saveCopy);
    saveCopy.onclick = () => void run({ kind: "save-copy" });
  }
  onClose() {
    this.contentEl.empty();
  }
}
