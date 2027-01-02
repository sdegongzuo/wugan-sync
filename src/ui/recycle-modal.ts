import { type App, Modal, Notice } from "obsidian";
import { decode } from "../crypto/bytes";
import { formatDeviceLabel } from "../sync/devices";
import type { DeletedQuery, DeletedRecord } from "../sync/history";
import { message } from "./settings";

export type RecycleActions = {
  query: (query: DeletedQuery, signal: AbortSignal) => Promise<DeletedRecord[]>;
  preview: (record: DeletedRecord) => Promise<Uint8Array<ArrayBuffer>>;
  restore: (record: DeletedRecord, mode: "overwrite" | "copy") => Promise<void>;
  exists: (path: string) => Promise<boolean>;
  label?: (deviceId: string) => string;
};
const maxRows = 200;
const maxPreview = 50000;
function formatTime(ms: number) {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function dayStart(value: string) {
  if (!value) return undefined;
  const [y, m, d] = value.split("-").map(Number);
  if (!y || !m || !d) return undefined;
  return new Date(y, m - 1, d).getTime();
}
function dayEnd(value: string) {
  if (!value) return undefined;
  const [y, m, d] = value.split("-").map(Number);
  if (!y || !m || !d) return undefined;
  return new Date(y, m - 1, d, 23, 59, 59, 999).getTime();
}
function tryText(bytes: Uint8Array<ArrayBuffer>) {
  try {
    return decode(bytes);
  } catch {
    return undefined;
  }
}
export class RecycleModal extends Modal {
  private pathInput?: HTMLInputElement;
  private fromInput?: HTMLInputElement;
  private toInput?: HTMLInputElement;
  private listEl?: HTMLElement;
  private detailEl?: HTMLElement;
  private infoEl?: HTMLElement;
  private records: DeletedRecord[] = [];
  private shownLimit = maxRows;
  private selected?: DeletedRecord;
  private loading = false;
  private searchController?: AbortController;
  constructor(
    app: App,
    private actions: RecycleActions
  ) {
    super(app);
  }
  private describe(record: DeletedRecord) {
    const who = this.actions.label
      ? this.actions.label(record.deviceId)
      : formatDeviceLabel(undefined, record.deviceId);
    const size = record.blob ? ` · ${record.blob.plainSize} 字节` : "";
    return `${record.path} · ${formatTime(record.createdAtMs)} 删除 · ${who} · #${record.seq}${size}`;
  }
  private async search() {
    if (this.loading) return;
    this.loading = true;
    const controller = new AbortController();
    this.searchController = controller;
    this.detailEl?.empty();
    this.selected = undefined;
    this.listEl?.empty();
    this.listEl?.createEl("p", { text: "正在扫描云端删除记录…" });
    const query: DeletedQuery = {};
    const path = this.pathInput?.value.trim();
    if (path) query.path = path;
    const fromMs = dayStart(this.fromInput?.value ?? "");
    const toMs = dayEnd(this.toInput?.value ?? "");
    if (fromMs !== undefined) query.fromMs = fromMs;
    if (toMs !== undefined) query.toMs = toMs;
    try {
      const records = await this.actions.query(query, controller.signal);
      if (controller.signal.aborted) return;
      this.records = records;
    } catch (err) {
      if (controller.signal.aborted) return;
      this.records = [];
      if (this.listEl) {
        this.listEl.empty();
        this.listEl.createEl("p", {
          text: `扫描失败：${message(err)}`,
          cls: "wugan-conflict-error",
        });
      }
      this.loading = false;
      return;
    } finally {
      if (this.searchController === controller)
        this.searchController = undefined;
    }
    this.loading = false;
    if (this.infoEl)
      this.infoEl.textContent = this.records.length
        ? `共找到 ${this.records.length} 条删除记录，按删除时间倒序${this.records.length > maxRows ? `（仅显示最近 ${maxRows} 条）` : ""}。点击一条可预览并恢复。`
        : "未找到匹配的云端删除记录。";
    this.renderList();
  }
  private renderList() {
    const list = this.listEl;
    if (!list) return;
    list.empty();
    const shown = this.records.slice(0, this.shownLimit);
    if (this.infoEl && this.records.length) {
      this.infoEl.textContent =
        this.records.length > shown.length
          ? `已显示前 ${shown.length} / 共 ${this.records.length} 条删除记录，按删除时间倒序。点击一条可预览并恢复。`
          : `共找到 ${this.records.length} 条删除记录，按删除时间倒序。点击一条可预览并恢复。`;
    }
    for (const record of shown) {
      const item = list.createEl("button", {
        text: this.describe(record),
        cls: "wugan-history-item",
      });
      item.onclick = () => {
        for (const child of Array.from(list.children))
          child.classList.remove("mod-cta");
        item.classList.add("mod-cta");
        void this.renderDetail(record);
      };
    }
    if (this.records.length > shown.length) {
      const more = list.createEl("button", {
        text: `加载更多（剩余 ${this.records.length - shown.length} 条）`,
        cls: "wugan-history-item",
      });
      more.onclick = () => {
        this.shownLimit += maxRows;
        this.renderList();
      };
    }
  }
  private async renderDetail(record: DeletedRecord) {
    const detail = this.detailEl;
    if (!detail) return;
    this.selected = record;
    detail.empty();
    const meta = this.actions.label
      ? this.actions.label(record.deviceId)
      : formatDeviceLabel(undefined, record.deviceId);
    detail.createEl("p", {
      text: `原路径：${record.path} · 删除时间：${formatTime(record.createdAtMs)} · 删除设备：${meta} · #${record.seq}`,
    });
    const panel = detail.createDiv({
      text: "解密预览中…",
      cls: "wugan-history-preview",
    });
    const row = detail.createDiv();
    const original = row.createEl("button", {
      text: "恢复为原路径",
      cls: "mod-cta",
    });
    const copy = row.createEl("button", { text: "恢复为副本" });
    if (!record.blob || !record.restorable) {
      panel.textContent = "该删除记录缺少可恢复的正文对象。";
      original.disabled = true;
      copy.disabled = true;
      return;
    }
    let armed = false;
    let busy = false;
    const run = async (mode: "overwrite" | "copy") => {
      if (busy) return;
      busy = true;
      original.disabled = true;
      copy.disabled = true;
      try {
        await this.actions.restore(record, mode);
        this.close();
      } catch (err) {
        new Notice(message(err));
        busy = false;
        original.disabled = false;
        copy.disabled = false;
        if (mode === "overwrite") {
          armed = false;
          original.textContent = "恢复为原路径";
        }
      }
    };
    original.onclick = async () => {
      if (!armed) {
        let exists = false;
        try {
          exists = await this.actions.exists(record.path);
        } catch {
          exists = true;
        }
        if (this.selected !== record) return;
        if (exists) {
          armed = true;
          original.textContent = "原路径已有文件，再次点击确认覆盖";
          return;
        }
      }
      void run("overwrite");
    };
    copy.onclick = () => void run("copy");
    try {
      const bytes = await this.actions.preview(record);
      if (this.selected !== record) return;
      const text = tryText(bytes);
      if (text === undefined) {
        panel.textContent = `[二进制内容，${bytes.length} 字节]`;
      } else {
        panel.textContent =
          text.length > maxPreview
            ? `${text.slice(0, maxPreview)}\n…（已截断，共 ${text.length} 字符）`
            : text;
      }
    } catch (err) {
      if (this.selected !== record) return;
      panel.textContent = `预览失败：${message(err)}`;
    }
  }
  onOpen() {
    this.loading = false;
    this.setTitle("云端已删除文件");
    const root = this.contentEl;
    const filters = root.createDiv({ cls: "wugan-recycle-filters" });
    const pathField = filters.createEl("label", { text: "路径搜索" });
    this.pathInput = pathField.createEl("input", {
      type: "search",
      attr: { placeholder: "输入路径或文件名片段" },
    });
    const fromField = filters.createEl("label", { text: "删除起始日期" });
    this.fromInput = fromField.createEl("input", { type: "date" });
    const toField = filters.createEl("label", { text: "删除结束日期" });
    this.toInput = toField.createEl("input", { type: "date" });
    const searchBtn = filters.createEl("button", {
      text: "搜索",
      cls: "mod-cta",
    });
    searchBtn.onclick = () => void this.search();
    const reset = filters.createEl("button", { text: "重置筛选" });
    reset.onclick = () => {
      if (this.loading) return;
      if (this.pathInput) this.pathInput.value = "";
      if (this.fromInput) this.fromInput.value = "";
      if (this.toInput) this.toInput.value = "";
      void this.search();
    };
    for (const input of [this.pathInput, this.fromInput, this.toInput])
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.isComposing) void this.search();
      });
    this.infoEl = root.createEl("p");
    const body = root.createDiv({ cls: "wugan-recycle-body" });
    this.listEl = body.createDiv({ cls: "wugan-history-list" });
    this.detailEl = body.createDiv({ cls: "wugan-recycle-detail" });
    void this.search();
  }
  onClose() {
    this.searchController?.abort();
    this.selected = undefined;
    this.contentEl.empty();
  }
}
