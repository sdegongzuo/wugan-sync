import { type App, Modal, Notice } from "obsidian";
import type { LineOrigin } from "../core/blame";
import { decode } from "../crypto/bytes";
import { formatDeviceLabel } from "../sync/devices";
import type { HistoryVersion } from "../sync/history";
import { renderBlamePanel } from "./blame-renderer";
import { diffPreview } from "./diff-preview";
import { message } from "./settings";

export type HistoryTab = "preview" | "diff-current" | "diff-prev" | "blame";
export type HistoryModalOptions = {
  initialTarget?: { deviceId: string; seq: number };
  initialTab?: HistoryTab;
};

export type HistoryActions = {
  preview: (version: HistoryVersion) => Promise<Uint8Array<ArrayBuffer>>;
  restore: (
    version: HistoryVersion,
    mode: "overwrite" | "copy"
  ) => Promise<void>;
  current?: () => Promise<Uint8Array<ArrayBuffer> | null>;
  label?: (deviceId: string) => string;
  blame?: (
    version: HistoryVersion
  ) => Promise<{ origins: LineOrigin[]; estimated: boolean } | undefined>;
  estimateBlame?: (
    version: HistoryVersion,
    signal: AbortSignal,
    onProgress: (done: number, total: number) => void
  ) => Promise<{ origins: LineOrigin[]; estimated: boolean } | undefined>;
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
function blobTextKey(v: HistoryVersion) {
  if (!v.blob) return "";
  return v.blob.kind === "single" ? v.blob.blobId : v.blob.manifestBlobId;
}
function tryText(bytes: Uint8Array<ArrayBuffer>) {
  try {
    return decode(bytes);
  } catch {
    return undefined;
  }
}
export class HistoryModal extends Modal {
  private texts = new Map<string, Promise<string | undefined>>();
  private disposeBlamePanel?: () => void;
  constructor(
    app: App,
    private path: string,
    private versions: HistoryVersion[],
    private actions: HistoryActions,
    private options?: HistoryModalOptions
  ) {
    super(app);
  }
  private describe(v: HistoryVersion) {
    const kind =
      v.kind === "rename" && v.from && v.to
        ? `重命名 ${v.from} → ${v.to}`
        : kindLabel[v.kind];
    const size = v.blob ? ` · ${v.blob.plainSize} 字节` : "";
    const who = this.actions.label
      ? this.actions.label(v.deviceId)
      : formatDeviceLabel(undefined, v.deviceId);
    return `${formatTime(v.createdAtMs)} · ${kind} · ${who} · #${v.seq}${size}`;
  }
  private versionText(v: HistoryVersion) {
    if (!v.blob) return Promise.resolve(undefined);
    const key = blobTextKey(v);
    const hit = this.texts.get(key);
    if (hit) return hit;
    const loading = this.actions
      .preview(v)
      .then((bytes) => tryText(bytes))
      .catch(() => undefined);
    this.texts.set(key, loading);
    return loading;
  }
  onOpen() {
    this.setTitle(`云端历史版本 · ${this.path}`);
    const root = this.contentEl;
    root.createEl("p", {
      text: this.versions.length
        ? `共 ${this.versions.length} 条记录，按时间倒序${this.versions.length > maxRows ? `（仅显示最近 ${maxRows} 条）` : ""}。点击一条可解密预览、对比并恢复。`
        : "未找到该路径的云端历史版本。",
    });
    if (!this.versions.length) return;
    const list = root.createDiv({ cls: "wugan-history-list" });
    const detail = root.createDiv();
    let selected: HistoryVersion | undefined;
    let armOverwrite = false;
    let restoreButtons:
      | { copy: HTMLButtonElement; overwrite: HTMLButtonElement }
      | undefined;
    const renderDiff = (
      panel: HTMLElement,
      older: string,
      newer: string,
      hint: string
    ) => {
      panel.empty();
      if (hint) panel.createEl("p", { text: hint });
      const preview = diffPreview(older, newer);
      if (!preview.lines.length) panel.createEl("p", { text: "没有差异" });
      if (preview.coarse)
        panel.createDiv({
          text: "内容过长，差异区域按整段删除和新增展示。",
          cls: "wugan-diff-truncated",
        });
      if (preview.truncated)
        panel.createDiv({
          text: "超长行或预览内容过大，已截断显示局部内容。",
          cls: "wugan-diff-truncated",
        });
      for (const line of preview.lines) {
        const row = panel.createDiv({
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
        panel.createDiv({
          text: `已省略 ${preview.omitted} 行。`,
          cls: "wugan-diff-truncated",
        });
      }
    };
    const renderDetail = async (
      v: HistoryVersion,
      index: number,
      initialTab: HistoryTab = "preview"
    ) => {
      this.disposeBlamePanel?.();
      this.disposeBlamePanel = undefined;
      selected = v;
      armOverwrite = false;
      detail.empty();
      detail.createEl("p", { text: this.describe(v) });
      const tabs = detail.createDiv({ cls: "wugan-conflict-tabs" });
      const previewTab = tabs.createEl("button", {
        text: "全文预览",
        cls: "mod-cta",
      });
      const diffCurrentTab = tabs.createEl("button", {
        text: "与当前版对比",
      });
      const diffPrevTab = tabs.createEl("button", { text: "与上一版对比" });
      const blameTab = tabs.createEl("button", { text: "行级归属" });
      const panel = detail.createDiv({
        text: "解密预览中…",
        cls: "wugan-history-preview",
      });
      const row = detail.createDiv();
      const copy = row.createEl("button", { text: "恢复为副本" });
      const overwrite = row.createEl("button", {
        text: "恢复为当前文件",
        cls: "wugan-history-overwrite",
      });
      restoreButtons = { copy, overwrite };
      const setActive = (active: HTMLButtonElement) => {
        previewTab.classList.remove("mod-cta");
        diffCurrentTab.classList.remove("mod-cta");
        diffPrevTab.classList.remove("mod-cta");
        blameTab.classList.remove("mod-cta");
        active.classList.add("mod-cta");
      };
      if (!v.blob) {
        panel.textContent = "该记录没有可恢复的正文。";
        copy.disabled = true;
        overwrite.disabled = true;
        diffCurrentTab.disabled = true;
        diffPrevTab.disabled = true;
        blameTab.disabled = true;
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
      const showPreview = async () => {
        if (selected !== token) return;
        this.disposeBlamePanel?.();
        this.disposeBlamePanel = undefined;
        setActive(previewTab);
        panel.className = "wugan-history-preview";
        panel.textContent = "解密预览中…";
        try {
          const bytes = await this.actions.preview(v);
          if (selected !== token) return;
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
          if (selected !== token) return;
          panel.textContent = `预览失败：${message(err)}`;
        }
      };
      const showBlame = async () => {
        if (selected !== token) return;
        this.disposeBlamePanel?.();
        this.disposeBlamePanel = undefined;
        setActive(blameTab);
        panel.className = "wugan-history-blame";
        panel.textContent = "正在加载行级归属…";
        const selectedText = await this.versionText(v);
        if (selected !== token) return;
        if (selectedText === undefined) {
          panel.className = "wugan-history-preview";
          panel.textContent =
            "该版本为二进制或无法解码为文本，不支持行级归属展示。";
          return;
        }
        const resolved = this.actions.blame
          ? await this.actions.blame(v).catch(() => undefined)
          : undefined;
        if (selected !== token) return;
        const label =
          this.actions.label ??
          ((deviceId: string) => formatDeviceLabel(undefined, deviceId));
        this.disposeBlamePanel = renderBlamePanel(panel, {
          text: selectedText,
          origins: resolved?.origins,
          estimated: resolved?.estimated,
          label,
          onJump: (target) => {
            selectByTarget(target, "blame");
          },
          onEstimate: this.actions.estimateBlame
            ? (signal, onProgress) =>
                this.actions.estimateBlame!(v, signal, onProgress)
            : undefined,
        });
      };
      const showDiff = async (
        kind: "current" | "previous",
        tab: HTMLButtonElement
      ) => {
        if (selected !== token) return;
        this.disposeBlamePanel?.();
        this.disposeBlamePanel = undefined;
        setActive(tab);
        panel.className = "wugan-diff-panel";
        panel.textContent = "正在加载对比内容…";
        const selectedText = await this.versionText(v);
        if (selected !== token) return;
        if (selectedText === undefined) {
          panel.className = "wugan-history-preview";
          panel.textContent =
            "该版本为二进制或无法解码为文本，不支持逐行对比。";
          return;
        }
        try {
          if (kind === "previous") {
            const previous = this.versions[index + 1];
            if (!previous) throw new Error("没有更早的版本可供对比");
            const previousText = await this.versionText(previous);
            if (selected !== token) return;
            if (previousText === undefined)
              throw new Error("上一版本为二进制或无法解码为文本");
            renderDiff(
              panel,
              previousText,
              selectedText,
              `对比：上一版（#${previous.seq}，${formatTime(previous.createdAtMs)}）→ 当前选中版本`
            );
            return;
          }
          if (this.actions.current) {
            const currentBytes = await this.actions.current();
            if (selected !== token) return;
            if (currentBytes) {
              const currentText = tryText(currentBytes);
              if (currentText === undefined)
                throw new Error("当前文件为二进制或无法解码为文本");
              renderDiff(
                panel,
                selectedText,
                currentText,
                "对比：当前选中版本 → 磁盘当前文件"
              );
              return;
            }
          }
          const latest = this.versions[0];
          if (!latest || latest === v)
            throw new Error("当前文件不存在，且没有更新的版本可供对比");
          const latestText = await this.versionText(latest);
          if (selected !== token) return;
          if (latestText === undefined)
            throw new Error("最新版本为二进制或无法解码为文本");
          renderDiff(
            panel,
            selectedText,
            latestText,
            `当前文件不存在，改为与最新版本（#${latest.seq}，${formatTime(latest.createdAtMs)}）对比`
          );
        } catch (err) {
          panel.className = "wugan-history-preview";
          panel.textContent = `对比失败：${message(err)}`;
        }
      };
      previewTab.onclick = () => void showPreview();
      diffCurrentTab.onclick = () => void showDiff("current", diffCurrentTab);
      diffPrevTab.onclick = () => void showDiff("previous", diffPrevTab);
      blameTab.onclick = () => void showBlame();
      if (initialTab === "blame") await showBlame();
      else if (initialTab === "diff-current")
        await showDiff("current", diffCurrentTab);
      else if (initialTab === "diff-prev")
        await showDiff("previous", diffPrevTab);
      else await showPreview();
    };
    const restore = async (v: HistoryVersion, mode: "overwrite" | "copy") => {
      if (!restoreButtons) return;
      restoreButtons.copy.disabled = true;
      restoreButtons.overwrite.disabled = true;
      try {
        await this.actions.restore(v, mode);
        this.close();
      } catch (err) {
        new Notice(message(err));
        if (selected === v && restoreButtons) {
          restoreButtons.copy.disabled = false;
          restoreButtons.overwrite.disabled = false;
          if (mode === "overwrite") {
            armOverwrite = false;
            restoreButtons.overwrite.textContent = "恢复为当前文件";
          }
        }
      }
    };
    let shownLimit = maxRows;
    const buttons: HTMLButtonElement[] = [];
    const renderVersionList = () => {
      list.empty();
      buttons.length = 0;
      const shown = this.versions.slice(0, shownLimit);
      const selectItem = (index: number, tab: HistoryTab = "preview") => {
        const targetBtn = buttons[index];
        const v = shown[index];
        if (!targetBtn || !v) return;
        for (const child of Array.from(list.children))
          child.classList.remove("mod-cta");
        targetBtn.classList.add("mod-cta");
        targetBtn.scrollIntoView?.({ block: "center" });
        void renderDetail(v, index, tab);
      };
      for (let index = 0; index < shown.length; index++) {
        const v = shown[index];
        const item = list.createEl("button", {
          text: this.describe(v),
          cls: "wugan-history-item",
        });
        buttons.push(item);
        item.onclick = () => selectItem(index, "preview");
      }
      if (this.versions.length > shown.length) {
        const more = list.createEl("button", {
          text: `加载更多（已显示 ${shown.length} / 共 ${this.versions.length}）`,
          cls: "wugan-history-item",
        });
        more.onclick = () => {
          shownLimit += maxRows;
          renderVersionList();
        };
      }
      return selectItem;
    };
    const selectItem = renderVersionList();
    const selectByTarget = (
      target: { deviceId: string; seq: number },
      tab: HistoryTab = "blame"
    ) => {
      const idx = this.versions.findIndex(
        (v) => v.deviceId === target.deviceId && v.seq === target.seq
      );
      if (idx >= 0) {
        if (idx >= shownLimit) {
          shownLimit = idx + 1;
          renderVersionList()(idx, tab);
        } else {
          selectItem(idx, tab);
        }
      } else new Notice("未在最近历史列表中找到对应版本");
    };
    if (this.options?.initialTarget) {
      selectByTarget(
        this.options.initialTarget,
        this.options.initialTab ?? "preview"
      );
    } else if (this.options?.initialTab && this.versions.length > 0) {
      selectItem(0, this.options.initialTab);
    }
  }
  onClose() {
    this.disposeBlamePanel?.();
    this.disposeBlamePanel = undefined;
    this.contentEl.empty();
  }
}
