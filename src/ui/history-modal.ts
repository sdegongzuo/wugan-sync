import { type App, Modal, Notice } from "obsidian";
import { decode } from "../crypto/bytes";
import type { HistoryVersion } from "../sync/history";
import { message } from "./settings";

export type HistoryActions = {
  preview: (version: HistoryVersion) => Promise<Uint8Array<ArrayBuffer>>;
  restore: (
    version: HistoryVersion,
    mode: "overwrite" | "copy"
  ) => Promise<void>;
};
const maxRows = 200;
const maxPreview = 50000;
const kindLabel: Record<HistoryVersion["kind"], string> = {
  put: "保存",
  rename: "重命名",
  delete: "删除",
};
function formatTime(ms: number) {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function describe(v: HistoryVersion) {
  const kind =
    v.kind === "rename" && v.from && v.to
      ? `重命名 ${v.from} → ${v.to}`
      : kindLabel[v.kind];
  const size = v.blob ? ` · ${v.blob.plainSize} 字节` : "";
  return `${formatTime(v.createdAtMs)} · ${kind} · 设备 ${v.deviceId.slice(0, 8)} · #${v.seq}${size}`;
}
export class HistoryModal extends Modal {
  constructor(
    app: App,
    private path: string,
    private versions: HistoryVersion[],
    private actions: HistoryActions
  ) {
    super(app);
  }
  onOpen() {
    this.setTitle(`云端历史版本 · ${this.path}`);
    const root = this.contentEl;
    root.createEl("p", {
      text: this.versions.length
        ? `共 ${this.versions.length} 条记录，按时间倒序${this.versions.length > maxRows ? `（仅显示最近 ${maxRows} 条）` : ""}。点击一条可解密预览并恢复。`
        : "未找到该路径的云端历史版本。",
    });
    if (!this.versions.length) return;
    const list = root.createDiv();
    list.style.maxHeight = "40vh";
    list.style.overflowY = "auto";
    list.style.marginBottom = "12px";
    const detail = root.createDiv();
    let selected: HistoryVersion | undefined;
    let armOverwrite = false;
    let buttons:
      | { copy: HTMLButtonElement; overwrite: HTMLButtonElement }
      | undefined;
    const renderDetail = async (v: HistoryVersion) => {
      selected = v;
      armOverwrite = false;
      detail.empty();
      detail.createEl("p", { text: describe(v) });
      const pre = detail.createEl("pre", { text: "解密预览中…" });
      pre.style.maxHeight = "30vh";
      pre.style.overflow = "auto";
      pre.style.whiteSpace = "pre-wrap";
      pre.style.wordBreak = "break-word";
      const row = detail.createDiv();
      const copy = row.createEl("button", { text: "恢复为副本" });
      const overwrite = row.createEl("button", {
        text: "恢复为当前文件",
      });
      overwrite.style.marginLeft = "8px";
      buttons = { copy, overwrite };
      if (!v.blob) {
        pre.textContent = "该记录没有可恢复的正文。";
        copy.disabled = true;
        overwrite.disabled = true;
        return;
      }
      copy.onclick = () => void restore(v, "copy");
      overwrite.onclick = () => {
        if (!armOverwrite) {
          armOverwrite = true;
          overwrite.textContent = "再次点击确认覆盖当前文件";
          return;
        }
        void restore(v, "overwrite");
      };
      const token = v;
      try {
        const bytes = await this.actions.preview(v);
        if (selected !== token) return;
        let text: string;
        try {
          text = decode(bytes);
        } catch {
          text = `[二进制内容，${bytes.length} 字节]`;
        }
        pre.textContent =
          text.length > maxPreview
            ? `${text.slice(0, maxPreview)}\n…（已截断，共 ${text.length} 字符）`
            : text;
      } catch (err) {
        if (selected !== token) return;
        pre.textContent = `预览失败：${message(err)}`;
      }
    };
    const restore = async (v: HistoryVersion, mode: "overwrite" | "copy") => {
      if (!buttons) return;
      buttons.copy.disabled = true;
      buttons.overwrite.disabled = true;
      try {
        await this.actions.restore(v, mode);
        this.close();
      } catch (err) {
        new Notice(message(err));
        if (selected === v && buttons) {
          buttons.copy.disabled = false;
          buttons.overwrite.disabled = false;
          if (mode === "overwrite") {
            armOverwrite = false;
            buttons.overwrite.textContent = "恢复为当前文件";
          }
        }
      }
    };
    for (const v of this.versions.slice(0, maxRows)) {
      const item = list.createEl("button", {
        text: describe(v),
        cls: "wugan-history-item",
      });
      item.style.display = "block";
      item.style.width = "100%";
      item.style.textAlign = "left";
      item.style.marginBottom = "4px";
      item.onclick = () => {
        for (const child of Array.from(list.children))
          child.classList.remove("mod-cta");
        item.classList.add("mod-cta");
        void renderDetail(v);
      };
    }
  }
  onClose() {
    this.contentEl.empty();
  }
}
