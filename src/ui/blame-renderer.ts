import { type App, Modal } from "obsidian";
import {
  BLAME_FLAG_CROSS_EPOCH,
  BLAME_FLAG_MERGED,
  BLAME_FLAG_RESOLVED,
  BLAME_FLAG_UNKNOWN,
  type BlameFlag,
  type LineOrigin,
  splitLines,
} from "../core/blame";

export const BLAME_SEMANTIC_HINT =
  "每行内容的来源设备（最后编辑该行的设备；恢复历史版本时保留原版作者；自动合并新拼出的行标注为合并设备改写）";

const MAX_BLAME_DOM_ROWS = 1500;
const PALETTE_SIZE = 8;

export function blameDeviceColorIndex(deviceId: string): number {
  if (!deviceId) return -1;
  let hash = 2166136261;
  for (let i = 0; i < deviceId.length; i++) {
    hash ^= deviceId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash) % PALETTE_SIZE;
}

export function blameColorClass(origin: LineOrigin): string {
  if (origin.flag === BLAME_FLAG_UNKNOWN || !origin.deviceId) {
    return "wugan-blame-color-unknown";
  }
  return `wugan-blame-color-${blameDeviceColorIndex(origin.deviceId)}`;
}

export function formatBlameShortDate(tsSec: number): string {
  if (!tsSec || tsSec <= 0) return "--";
  const d = new Date(tsSec * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function formatBlameFullTime(tsSec: number): string {
  if (!tsSec || tsSec <= 0) return "未知时间";
  const d = new Date(tsSec * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function formatBlameRelativeTime(
  tsSec: number,
  nowMs = Date.now()
): string {
  if (!tsSec || tsSec <= 0) return "未知时间";
  const diffSec = Math.max(0, Math.floor(nowMs / 1000) - tsSec);
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}小时前`;
  const days = Math.floor(diffSec / 86400);
  if (days < 30) return `${days}天前`;
  return formatBlameShortDate(tsSec);
}

export function blameFlagBadge(flag: BlameFlag, estimated = false): string {
  const prefix = estimated ? "~" : "";
  if (flag === BLAME_FLAG_MERGED) return `${prefix}合`;
  if (flag === BLAME_FLAG_RESOLVED) return `${prefix}裁`;
  if (flag === BLAME_FLAG_CROSS_EPOCH) return `${prefix}跨`;
  if (flag === BLAME_FLAG_UNKNOWN) return `${prefix}?`;
  return prefix;
}

export function blameFlagText(flag: BlameFlag, epoch?: string): string {
  if (flag === BLAME_FLAG_MERGED) return "自动合并新拼/改写";
  if (flag === BLAME_FLAG_RESOLVED) return "人工冲突裁决改写";
  if (flag === BLAME_FLAG_CROSS_EPOCH)
    return `跨纪元继承（纪元 ${epoch ?? "旧"}，不支持当前纪元跳转）`;
  if (flag === BLAME_FLAG_UNKNOWN)
    return "早期历史 / 超长折叠 / 未知（不支持跳转）";
  return "常规编辑";
}

export function sameBlameRun(a: LineOrigin, b: LineOrigin): boolean {
  return (
    a.deviceId === b.deviceId &&
    a.seq === b.seq &&
    a.flag === b.flag &&
    (a.epoch ?? "") === (b.epoch ?? "")
  );
}

export function canJumpToHistory(origin: LineOrigin): boolean {
  return (
    origin.flag !== BLAME_FLAG_CROSS_EPOCH &&
    origin.flag !== BLAME_FLAG_UNKNOWN &&
    origin.seq >= 1 &&
    Boolean(origin.deviceId)
  );
}

export function describeBlameOrigin(
  origin: LineOrigin,
  label: (deviceId: string) => string,
  estimated = false
): string {
  if (origin.flag === BLAME_FLAG_UNKNOWN || !origin.deviceId) {
    return `${estimated ? "~推算 · " : ""}未知 / 早期历史`;
  }
  const who = label(origin.deviceId);
  if (origin.seq === 0) {
    return `${who} · 未保存`;
  }
  const when = formatBlameRelativeTime(origin.tsSec);
  const badge = blameFlagBadge(origin.flag, estimated);
  return `${who} · ${when}${badge ? ` [${badge}]` : ""}`;
}

export type BlameRenderOptions = {
  text: string;
  origins?: LineOrigin[];
  estimated?: boolean;
  label: (deviceId: string) => string;
  onJump?: (target: { deviceId: string; seq: number }) => void;
  onEstimate?: (
    signal: AbortSignal,
    onProgress: (done: number, total: number) => void
  ) => Promise<{ origins: LineOrigin[]; estimated: boolean } | undefined>;
  showHint?: boolean;
};

export function renderBlamePanel(
  container: HTMLElement,
  opts: BlameRenderOptions
): () => void {
  container.empty();
  container.addClass("wugan-blame-panel");
  let activeController: AbortController | undefined;

  if (opts.showHint !== false) {
    container.createEl("p", {
      text: BLAME_SEMANTIC_HINT,
      cls: "wugan-blame-hint",
    });
  }

  const drawRows = (origins: LineOrigin[], estimated: boolean) => {
    const lines = splitLines(opts.text);
    if (origins.length !== lines.length) {
      container.createEl("p", {
        text: "该版本的归属行数与正文不一致，已安全跳过展示。",
        cls: "wugan-blame-empty",
      });
      return;
    }
    if (estimated) {
      container.createDiv({
        text: "~ 以下结果为基于最近历史血缘链的本地推算（仅作参考，未写回云端）。",
        cls: "wugan-blame-estimated-banner",
      });
    }
    const listEl = container.createDiv({ cls: "wugan-blame-rows" });
    const count = Math.min(lines.length, MAX_BLAME_DOM_ROWS);
    let prev: LineOrigin | undefined;
    for (let i = 0; i < count; i++) {
      const origin = origins[i];
      const lineText = lines[i];
      const continued = prev !== undefined && sameBlameRun(prev, origin);
      prev = origin;

      const row = listEl.createDiv({
        cls: `wugan-blame-row ${blameColorClass(origin)}${continued ? " is-continued" : ""}`,
      });
      const meta = row.createDiv({ cls: "wugan-blame-meta" });
      meta.createSpan({
        text: String(i + 1),
        cls: "wugan-blame-lineno",
      });
      if (!continued) {
        const who =
          origin.flag === BLAME_FLAG_UNKNOWN || !origin.deviceId
            ? "未知"
            : opts.label(origin.deviceId);
        const date = formatBlameShortDate(origin.tsSec);
        const badge = blameFlagBadge(origin.flag, estimated);
        const labelText = badge ? `${who} ${date} ${badge}` : `${who} ${date}`;
        const metaBtn =
          canJumpToHistory(origin) && opts.onJump
            ? meta.createEl("button", {
                text: labelText,
                cls: "wugan-blame-origin-btn",
              })
            : meta.createSpan({
                text: labelText,
                cls: "wugan-blame-origin-text",
              });
        metaBtn.title = `${who} · ${formatBlameFullTime(origin.tsSec)} · ${origin.seq > 0 ? `#${origin.seq}` : "未提交"} · ${blameFlagText(origin.flag, origin.epoch)}`;
        if (metaBtn instanceof HTMLButtonElement && opts.onJump) {
          metaBtn.onclick = () =>
            opts.onJump?.({ deviceId: origin.deviceId, seq: origin.seq });
        }
      }
      row.createSpan({
        text: lineText || " ",
        cls: "wugan-blame-code",
      });
    }
    if (lines.length > MAX_BLAME_DOM_ROWS) {
      container.createDiv({
        text: `文档共 ${lines.length} 行，为保持流畅已仅展示前 ${MAX_BLAME_DOM_ROWS} 行。`,
        cls: "wugan-blame-truncated",
      });
    }
  };

  if (opts.origins) {
    drawRows(opts.origins, opts.estimated === true);
    return () => activeController?.abort();
  }

  const emptyBox = container.createDiv({ cls: "wugan-blame-missing" });
  emptyBox.createEl("p", {
    text: "该版本生成于行归属启用之前（或因体积预算被裁剪），暂无内嵌记录。",
  });
  if (opts.onEstimate) {
    const estimateFn = opts.onEstimate;
    const status = emptyBox.createEl("p", { cls: "wugan-blame-status" });
    const actions = emptyBox.createDiv({ cls: "wugan-blame-actions" });
    const startBtn = actions.createEl("button", {
      text: "基于最近历史推算（最多回溯 15 版）",
      cls: "mod-cta",
    });
    const cancelBtn = actions.createEl("button", {
      text: "取消推算",
      cls: "is-hidden",
    });
    startBtn.onclick = () => {
      activeController = new AbortController();
      const ctrl = activeController;
      startBtn.disabled = true;
      cancelBtn.removeClass("is-hidden");
      status.setText("正在沿血缘链回溯推算…");
      void estimateFn(ctrl.signal, (done, total) => {
        if (!ctrl.signal.aborted) {
          status.setText(`正在推算（第 ${done}/${total} 步）…`);
        }
      })
        .then((res) => {
          if (ctrl.signal.aborted) return;
          if (!res) {
            status.setText(
              "未能推算出归属（可能缺少可读历史版本或文件过大）。"
            );
            startBtn.disabled = false;
            cancelBtn.addClass("is-hidden");
            return;
          }
          emptyBox.remove();
          drawRows(res.origins, res.estimated);
        })
        .catch(() => {
          if (ctrl.signal.aborted) return;
          status.setText("推算已中断或失败。");
          startBtn.disabled = false;
          cancelBtn.addClass("is-hidden");
        });
    };
    cancelBtn.onclick = () => {
      activeController?.abort();
      status.setText("已取消推算。");
      startBtn.disabled = false;
      cancelBtn.addClass("is-hidden");
    };
  }
  return () => activeController?.abort();
}

export class BlameModal extends Modal {
  private disposePanel?: () => void;
  constructor(
    app: App,
    private titleText: string,
    private options: BlameRenderOptions
  ) {
    super(app);
  }
  onOpen() {
    this.setTitle(`行级设备归属 · ${this.titleText}`);
    this.modalEl.addClass("wugan-blame-modal");
    this.disposePanel = renderBlamePanel(this.contentEl, this.options);
  }
  onClose() {
    this.disposePanel?.();
    this.disposePanel = undefined;
    this.contentEl.empty();
  }
}
