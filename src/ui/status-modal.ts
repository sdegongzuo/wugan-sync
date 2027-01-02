import {
  type App,
  type ButtonComponent,
  Modal,
  Notice,
  Platform,
  Setting,
} from "obsidian";
import {
  formatBytes,
  formatCount,
  progressBytesText,
  progressHeadline,
  progressPercent,
  progressSpeedEtaText,
  type SyncProgress,
  transferStateLabel,
} from "../core/progress";
import type { ConflictEntry } from "../core/schema";
import type { Bytes } from "../crypto/bytes";
import { from64 } from "../crypto/keys";
import type { AttachmentOverview } from "../sync/attachments";
import { remoteOverwritePlan } from "../sync/conflicts";
import { formatDeviceLabel } from "../sync/devices";
import {
  type RetainedRecordConfirmation,
  type RetainedUnrecoveredRecord,
  retainedConfirmationFor,
} from "../sync/epoch-join-guard";
import {
  base64ByteLength,
  buildRetainedExportBundle,
  decodeUtf8Strict,
  type RetainedExportIntegrityIssue,
  type RetainedExportRecord,
  retainedMaterialPayloadSync,
} from "../sync/retained-export";
import type { DiagnosticRow } from "./diagnostics";
import { exportText } from "./export-actions";
import {
  type ActivityEntry,
  type ClassifiedError,
  formatClock,
  formatLogTime,
  formatRelative,
  message,
  type SyncActivityChange,
} from "./messages";
import type { StatusViewHost } from "./status-view";

export type StatusTone =
  "ok" | "syncing" | "pending" | "warn" | "error" | "muted";

export interface StatusSnapshot {
  locked: boolean;
  syncing?: boolean;
  paused?: boolean;
  progress?: SyncProgress;
  tone?: StatusTone;
  stateText: string;
  stateTitle: string;
  provider: string;
  remote: string;
  lastSync?: { atMs: number; pushed: number; pulled: number };
  conflicts: ConflictEntry[];
  retained?: RetainedHeldGroup[];
  archives?: RetainedHeldGroup[];
  deviceId?: string;
  label?: (deviceId: string) => string;
  issue?: ClassifiedError;
  log: ActivityEntry[];
}

export interface RetainedHeldGroup {
  path: string;
  localPresent?: boolean;
  remotePresent?: boolean;
  records: RetainedUnrecoveredRecord[];
}

export interface StatusActions {
  diagnostics: () => Promise<DiagnosticRow[]>;
  allowFile: (path: string) => Promise<void>;
  prioritize: (path: string) => void;
  overwriteFile: (path: string) => Promise<void>;
  sync: () => void;
  pauseSync?: (durationMs?: number) => void;
  resumeSync?: () => void;
  attachments?: () => Promise<AttachmentOverview>;
  downloadAttachment?: (
    path: string,
    opts?: { openAfter?: boolean; pin?: boolean }
  ) => Promise<void>;
  evictAttachment?: (path: string) => Promise<void>;
  pinAttachment?: (path: string, pinned: boolean) => Promise<void>;
  pinFolder?: (folderPath: string, pinned: boolean) => Promise<void>;
  openSettings: () => void;
  lock: () => void;
  unlock: () => void;
  openFile: (path: string) => void;
  clearLog?: () => void;
  resolveConflict: (entryId: string) => void;
  overwriteConflict: (entryId: string) => Promise<void>;
  overwriteAllConflicts: (entryIds: string[]) => void;
  resolveRetained: (
    path: string,
    action: "keep-local" | "take-remote",
    confirmRecords: RetainedRecordConfirmation[]
  ) => Promise<void>;
  clearArchives?: (
    confirm: RetainedRecordConfirmation[],
    paths: string[]
  ) => Promise<void>;
  loadRetainedBytes?: (
    record: RetainedUnrecoveredRecord,
    role: "inline" | "copy"
  ) => Promise<Bytes | undefined>;
  openDevices?: () => void;
}

const actionLabel: Record<NonNullable<ClassifiedError["action"]>, string> = {
  "open-settings": "前往设置",
  unlock: "重新解锁",
  retry: "重试",
};

function clearTimers(list: number[]) {
  for (const timer of list) window.clearTimeout(timer);
  list.length = 0;
}

function conflictSignature(s: StatusSnapshot) {
  return s.conflicts
    .map((item) => {
      const who =
        item.other.deviceId === s.deviceId
          ? "self"
          : (s.label?.(item.other.deviceId) ?? item.other.deviceId);
      return `${item.id}:${item.path}:${item.mode}:${item.other.createdAtMs}:${who}`;
    })
    .join("|");
}

function groupSignature(groups: RetainedHeldGroup[]) {
  return groups
    .map(
      (group) =>
        `${group.path}:${group.localPresent ? 1 : 0}:${group.remotePresent ? 1 : 0}:${group.records
          .map(
            (r) =>
              `${r.txId}:${r.sourceKind ?? ""}:${r.recordedAtMs}:${r.deleted ? 1 : 0}:${r.contentDigest ?? ""}:${r.inlineByteLength ?? r.inlineBytesBase64?.length ?? 0}:${r.copyByteLength ?? r.copyInlineBase64?.length ?? 0}`
          )
          .join(",")}`
    )
    .join("|");
}
function retainedSignature(s: StatusSnapshot) {
  return `${groupSignature(s.retained ?? [])}#${groupSignature(s.archives ?? [])}`;
}

export {
  buildRetainedExportBundle,
  type RetainedExportBundle,
  type RetainedExportIntegrityIssue,
  type RetainedExportRecord,
} from "../sync/retained-export";

function previewInlineBytes(b64?: string) {
  if (b64 === undefined || b64.length > 16384) return "";
  try {
    const bytes = from64(b64);
    const decoded = decodeUtf8Strict(bytes);
    if (decoded === null) return "";
    let cleaned = "";
    for (const ch of decoded) {
      const code = ch.charCodeAt(0);
      cleaned += code < 0x20 || code === 0x7f ? " " : ch;
    }
    const text = cleaned.replace(/\s+/g, " ").trim();
    return text.length > 80 ? `${text.slice(0, 80)}…` : text;
  } catch {
    return "";
  }
}
function retainedRecordLine(r: RetainedUnrecoveredRecord, index: number) {
  const parts = [`记录 #${index + 1}`];
  const size = r.inlineByteLength ?? base64ByteLength(r.inlineBytesBase64);
  if (r.deleted) parts.push("删除意图");
  else if (size !== null) parts.push(`保全内容 ${size} 字节`);
  else parts.push("无字节记录");
  const copySize = r.copyByteLength ?? base64ByteLength(r.copyInlineBase64);
  if (copySize !== null) parts.push(`另存副本 ${copySize} 字节`);
  if (r.copyPath) parts.push(`副本路径：${r.copyPath}`);
  parts.push(`来源：${r.sourceKind ?? "未标注"}`);
  parts.push(`时间：${formatClock(r.recordedAtMs)}`);
  if (r.unrecovered) parts.push("字节未恢复");
  const preview = previewInlineBytes(r.inlineBytesBase64);
  if (preview) parts.push(`预览：${preview}`);
  return parts.join(" · ");
}

const LOG_PAGE_SIZE = 20;
const INLINE_CHANGES_MAX = 5;
const INLINE_CHANGES_PREVIEW = 3;

const actionText: Record<SyncActivityChange["action"], string> = {
  create: "新增",
  update: "更新",
  rename: "重命名",
  delete: "删除",
};

function changeTag(change: SyncActivityChange) {
  const arrow = change.direction === "push" ? "↑" : "↓";
  return `${arrow} ${actionText[change.action]}`;
}

function changeSignature(change: SyncActivityChange) {
  return `${change.direction}:${change.action}:${change.from ?? ""}>${change.path}`;
}

function logSignature(entries: ActivityEntry[], limit: number) {
  return `${entries.length}#${limit}|${entries
    .slice(0, limit)
    .map(
      (entry) =>
        `${entry.atMs}:${entry.level}:${entry.summary}:${entry.detail ?? ""}:${entry.paths?.join(",") ?? ""}:${entry.changes?.map(changeSignature).join(";") ?? ""}:${entry.omittedChanges ?? 0}`
    )
    .join("|")}`;
}

export class ConfirmOverwriteModal extends Modal {
  private confirmed = false;
  private cancelled = false;
  constructor(
    app: App,
    private config: {
      title: string;
      description: string;
      sources?: string[];
      paths: string[];
      details?: string[];
      confirmText: string;
      onConfirm: () => void;
      onCancel?: () => void;
    }
  ) {
    super(app);
  }
  onOpen() {
    const c = this.config;
    const root = this.contentEl;
    this.setTitle(c.title);
    root.createEl("p", { text: c.description });
    if (c.sources?.length) {
      root.createEl("p", {
        text: `来源设备：${c.sources.join("、")}`,
        cls: "wugan-log-detail",
      });
    }
    if (c.paths.length) {
      const list = root.createEl("ul", { cls: "wugan-overwrite-preview-list" });
      for (const path of c.paths.slice(0, 10))
        list.createEl("li", { text: path });
      if (c.paths.length > 10)
        list.createEl("li", { text: `… 等共 ${c.paths.length} 个文件` });
    }
    if (c.details?.length) {
      const list = root.createEl("ul", { cls: "wugan-overwrite-preview-list" });
      for (const line of c.details) list.createEl("li", { text: line });
    }
    new Setting(root)
      .addButton((b) =>
        b.setButtonText("取消").onClick(() => {
          this.close();
        })
      )
      .addButton((b) =>
        b
          .setButtonText(c.confirmText)
          .setWarning()
          .onClick(() => {
            if (this.confirmed) return;
            this.confirmed = true;
            this.close();
            c.onConfirm();
          })
      );
  }
  onClose() {
    this.contentEl.empty();
    if (!this.confirmed && !this.cancelled) {
      this.cancelled = true;
      this.config.onCancel?.();
    }
  }
}

// 11-15 完整查看并导出保全/归档材料，不再受 80 字预览限制
export class RetainedMaterialModal extends Modal {
  private closed = false;
  constructor(
    app: App,
    private config: {
      title: string;
      path: string;
      records: RetainedUnrecoveredRecord[];
      loadBytes?: (
        record: RetainedUnrecoveredRecord,
        role: "inline" | "copy"
      ) => Promise<Bytes | undefined>;
    }
  ) {
    super(app);
  }
  onOpen() {
    const c = this.config;
    this.closed = false;
    this.setTitle(c.title);
    const root = this.contentEl;
    root.createEl("p", {
      text: `路径：${c.path}（共 ${c.records.length} 条记录）`,
    });
    const renderPayloads = (
      payloads: RetainedExportRecord[],
      issues: RetainedExportIntegrityIssue[] = []
    ) => {
      if (issues.length) {
        root.createEl("p", {
          cls: "wugan-notice-warn",
          text: `完整性警告：发现 ${issues.length} 项材料字节缺失或校验异常（${issues[0].detail}），无法保证完整导出，请勿清理归档。`,
        });
      }
      for (const [index, payload] of payloads.entries()) {
        root.createEl("h4", {
          text: `记录 #${index + 1} · 来源：${payload.sourceKind ?? "未标注"} · 身份：${payload.confirmation.key} · 摘要：${payload.confirmation.digest}`,
        });
        const body =
          payload.inlineText !== null
            ? payload.inlineText
            : payload.inlineBytesBase64 !== null
              ? `（二进制内容，${payload.inlineByteLength ?? 0} 字节${payload.inlineSha256 ? `，SHA-256: ${payload.inlineSha256}` : ""}）`
              : payload.inlineByteLength !== null
                ? `（字节缺失或无法读取，预期 ${payload.inlineByteLength} 字节）`
                : payload.deleted
                  ? "（删除意图，无内联字节）"
                  : "（无内联字节）";
        root.createEl("pre", { text: body });
        if (
          payload.copyText !== null ||
          payload.copyInlineBase64 !== null ||
          payload.copyByteLength !== null ||
          payload.copyPath
        )
          root.createEl("pre", {
            text: `副本${payload.copyPath ? `（${payload.copyPath}）` : ""}：${
              payload.copyText !== null
                ? payload.copyText
                : payload.copyInlineBase64 !== null
                  ? `（二进制内容，${payload.copyByteLength ?? 0} 字节${payload.copySha256 ? `，SHA-256: ${payload.copySha256}` : ""}）`
                  : payload.copyByteLength !== null
                    ? `（字节缺失或无法读取，预期 ${payload.copyByteLength} 字节）`
                    : "（无字节）"
            }`,
          });
        if (payload.rawEntries.length)
          root.createEl("pre", {
            text: `原始条目：${JSON.stringify(payload.rawEntries)}`,
          });
      }
      new Setting(root)
        .addButton((b) =>
          b.setButtonText("导出全部材料").onClick(() => {
            void buildRetainedExportBundle(c.path, c.records, c.loadBytes).then(
              (bundle) => {
                if (!bundle.complete) {
                  new Notice(
                    `无法完整导出：发现 ${bundle.integrityIssues.length} 项材料字节缺失或校验失败（${bundle.integrityIssues[0]?.detail ?? "未知异常"}），请勿清理归档`
                  );
                  return;
                }
                const safePath = c.path.replace(/[^\w.\-\u4e00-\u9fa5]+/g, "_");
                return exportText(
                  JSON.stringify(bundle, null, 2),
                  `wugan-retained-${safePath || "records"}.json`,
                  Platform.isMobile
                ).then((result) => {
                  new Notice(
                    result === "cancelled"
                      ? "已取消"
                      : result === "manual"
                        ? "导出失败"
                        : result === "copied"
                          ? "已复制到剪贴板"
                          : "已导出，请确认保存位置"
                  );
                });
              }
            );
          })
        )
        .addButton((b) =>
          b.setButtonText("关闭").onClick(() => {
            this.close();
          })
        );
    };
    const needsLazyLoad =
      !!c.loadBytes &&
      c.records.some(
        (r) =>
          (r.inlineBytesBase64 === undefined &&
            r.inlineBytes === undefined &&
            !!r.inlineBytesKey) ||
          (r.copyInlineBase64 === undefined &&
            r.copyInlineBytes === undefined &&
            !!r.copyInlineBytesKey)
      );
    if (!needsLazyLoad) {
      renderPayloads(c.records.map(retainedMaterialPayloadSync));
      return;
    }
    const loadingEl = root.createEl("p", { text: "正在按需读取保全内容…" });
    void buildRetainedExportBundle(c.path, c.records, c.loadBytes).then(
      (bundle) => {
        if (this.closed) return;
        if (typeof loadingEl.remove === "function") loadingEl.remove();
        else loadingEl.setText("");
        renderPayloads(bundle.records, bundle.integrityIssues);
      },
      (err) => {
        if (this.closed) return;
        loadingEl.setText(`读取保全内容失败：${message(err)}`);
      }
    );
  }
  onClose() {
    this.closed = true;
    this.contentEl.empty();
  }
}

export class StatusPanel {
  private conflictTimers: number[] = [];
  private diagTimers: number[] = [];
  private overviewEl: HTMLElement;
  private progressEl: HTMLElement;
  private issueEl: HTMLElement;
  private conflictsEl: HTMLElement;
  private attachmentsEl: HTMLElement;
  private diagnosticsEl: HTMLElement;
  private logEl: HTMLElement;
  private stateTextEl?: HTMLElement;
  private overviewKey?: string;
  private conflictKey?: string;
  private logKey?: string;
  private logLimit = LOG_PAGE_SIZE;
  private diagSummaryEl?: HTMLElement;
  private attachSummaryEl?: HTMLElement;
  private diagBadgeRev = 0;
  private prevSyncing = false;
  private snapshot: StatusSnapshot;

  constructor(
    private app: App,
    root: HTMLElement,
    initial: StatusSnapshot,
    private actions: StatusActions,
    private options?: { onDismiss?: () => void; compact?: boolean }
  ) {
    this.snapshot = initial;
    this.overviewEl = root.createDiv({
      cls: options?.compact ? "wugan-pane-section" : undefined,
    });
    this.progressEl = root.createDiv({
      cls: options?.compact ? "wugan-pane-section" : undefined,
    });
    this.issueEl = root.createDiv({
      cls: options?.compact ? "wugan-pane-section" : undefined,
    });
    this.conflictsEl = root.createDiv({
      cls: options?.compact ? "wugan-pane-section" : undefined,
    });
    this.attachmentsEl = root.createDiv({
      cls: options?.compact ? "wugan-pane-section" : undefined,
    });
    this.diagnosticsEl = root.createDiv({
      cls: options?.compact ? "wugan-pane-section" : undefined,
    });
    this.logEl = root.createDiv({
      cls: options?.compact ? "wugan-pane-section" : undefined,
    });
    this.mountAttachments();
    this.mountDiagnostics();
    this.prevSyncing = !!initial.syncing;
    this.update(initial);
    if (!initial.locked && !initial.syncing) void this.refreshDiagCount();
  }

  private dismiss() {
    this.options?.onDismiss?.();
  }

  private armButton(
    timers: number[],
    b: ButtonComponent,
    idleText: string,
    confirmText: string,
    run: () => Promise<void>,
    busyCheck?: () => boolean
  ) {
    let armed = false;
    let timer: number | undefined;
    const reset = () => {
      armed = false;
      if (timer !== undefined) {
        window.clearTimeout(timer);
        timer = undefined;
      }
      b.setButtonText(idleText);
      b.buttonEl.removeClass("mod-warning");
    };
    b.setButtonText(idleText).onClick(async () => {
      if (busyCheck?.()) return;
      if (!armed) {
        armed = true;
        b.setButtonText(confirmText);
        b.setWarning();
        timer = window.setTimeout(reset, 4000);
        timers.push(timer);
        return;
      }
      reset();
      await run();
    });
  }

  update(next: StatusSnapshot) {
    const finishedSync = this.prevSyncing && !next.syncing;
    this.prevSyncing = !!next.syncing;
    this.snapshot = next;
    const nextOverviewKey = `${next.locked}:${!!next.syncing}:${!!next.paused}:${next.tone ?? ""}:${next.stateText}:${next.provider}:${next.remote}:${next.lastSync?.atMs ?? 0}:${next.lastSync?.pushed ?? 0}:${next.lastSync?.pulled ?? 0}`;
    if (nextOverviewKey !== this.overviewKey) {
      this.overviewKey = nextOverviewKey;
      this.renderOverview(next);
    }
    this.renderProgress(next);
    this.renderIssue(next);
    const nextConflictKey = `${conflictSignature(next)}#${retainedSignature(next)}`;
    if (nextConflictKey !== this.conflictKey) {
      this.conflictKey = nextConflictKey;
      this.renderConflicts(next);
    }
    const nextLogKey = logSignature(next.log, this.logLimit);
    if (nextLogKey !== this.logKey) {
      this.logKey = nextLogKey;
      this.renderLog(next);
    }
    if (finishedSync && !next.locked) void this.refreshDiagCount();
  }

  private renderProgress(s: StatusSnapshot) {
    this.progressEl.empty();
    const p = s.progress;
    if (!p || s.locked) {
      this.progressEl.addClass("is-hidden");
      return;
    }
    this.progressEl.removeClass("is-hidden");
    const transferState =
      p.transferState ?? (s.paused ? "paused" : "transferring");
    const card = this.progressEl.createDiv({
      cls: `wugan-progress-card wugan-progress-${transferState}`,
    });
    const head = card.createDiv({ cls: "wugan-progress-head" });
    head.createEl("span", {
      text: progressHeadline({ ...p, transferState }),
      cls: "wugan-progress-headline",
    });
    head.createEl("span", {
      text: transferStateLabel(transferState),
      cls: `wugan-progress-tag wugan-progress-tag-${transferState}`,
    });

    const showBar =
      (p.bytesTotal !== undefined && p.bytesTotal > 0) ||
      (p.total !== undefined && p.total > 0);
    if (showBar) {
      const pct = progressPercent(p);
      const barRow = card.createDiv({ cls: "wugan-progress-bar-row" });
      const bar = barRow.createDiv({ cls: "wugan-progress-bar" });
      const fill = bar.createDiv({ cls: "wugan-progress-fill" });
      if (typeof fill.setCssProps === "function")
        fill.setCssProps({ "--wugan-progress": `${pct}%` });
      barRow.createEl("span", {
        text: `${pct}%`,
        cls: "wugan-progress-percent",
      });
    }

    const bytesLine = progressBytesText(p);
    if (bytesLine)
      card.createDiv({ text: bytesLine, cls: "wugan-progress-meta" });

    const speedEta = progressSpeedEtaText(p);
    if (speedEta)
      card.createDiv({ text: speedEta, cls: "wugan-progress-meta" });

    if (p.resumedChunks && p.resumedChunks > 0) {
      card.createDiv({
        text: `已保留并跳过 ${formatCount(p.resumedChunks)} 个已上传分片，正在续传剩余分片`,
        cls: "wugan-progress-meta",
      });
    }

    if (p.currentFile) {
      const fileBox = card.createDiv({ cls: "wugan-progress-file" });
      fileBox.createDiv({ text: `当前文件：${p.currentFile}` });
      if (p.chunkTotal !== undefined && p.chunkTotal > 1) {
        fileBox.createDiv({
          text: `分片进度：${formatCount(p.chunkDone ?? 0)} / ${formatCount(p.chunkTotal)}`,
          cls: "wugan-progress-meta",
        });
      }
    }

    if (p.detail)
      card.createDiv({ text: p.detail, cls: "wugan-progress-meta" });

    const a = this.actions;
    if (a.pauseSync || a.resumeSync) {
      const actionsRow = card.createDiv({ cls: "wugan-progress-actions" });
      if (transferState === "paused") {
        if (a.resumeSync) {
          const btn = actionsRow.createEl("button", {
            text: "继续同步（断点续传）",
            cls: "mod-cta",
          });
          btn.addEventListener("click", () => a.resumeSync?.());
        }
      } else if (a.pauseSync) {
        const btn = actionsRow.createEl("button", {
          text: transferState === "retrying" ? "暂停自动重试" : "暂停",
        });
        btn.addEventListener("click", () => a.pauseSync?.());
        const btn30m = actionsRow.createEl("button", { text: "暂停 30m" });
        btn30m.addEventListener("click", () => a.pauseSync?.(30 * 60_000));
        const btn2h = actionsRow.createEl("button", { text: "暂停 2h" });
        btn2h.addEventListener("click", () => a.pauseSync?.(2 * 60 * 60_000));
      }
    }
  }

  private mountAttachments() {
    const a = this.actions;
    if (!a.attachments) {
      this.attachmentsEl.addClass("is-hidden");
      return;
    }
    const details = this.attachmentsEl.createEl("details", {
      cls: this.options?.compact ? "wugan-pane-details" : undefined,
    });
    this.attachSummaryEl = details.createEl("summary", {
      text: "大附件与本地空间",
    });
    const panel = details.createDiv();
    let revision = 0;
    const refresh = async () => {
      const current = ++revision;
      panel.empty();
      panel.setText("正在读取附件状态…");
      try {
        const overview = await a.attachments?.();
        if (!overview || current !== revision || !details.isConnected) return;
        const summaryParts: string[] = [];
        if (overview.notDownloaded.length)
          summaryParts.push(`尚未下载 ${overview.notDownloaded.length}`);
        if (overview.evicted.length)
          summaryParts.push(`已释放 ${overview.evicted.length}`);
        if (overview.pinnedFiles.length || overview.pinnedFolders.length)
          summaryParts.push(
            `离线保留 ${overview.pinnedFiles.length + overview.pinnedFolders.length}`
          );
        this.attachSummaryEl?.setText(
          summaryParts.length
            ? `大附件与本地空间（${summaryParts.join(" · ")}）`
            : "大附件与本地空间"
        );
        panel.empty();
        panel.createEl("p", {
          text: "状态说明：「尚未下载」指超出移动端上限暂未落盘；「已释放」指主动释放本地空间并保留云端副本（不会误删云端）；「主动删除」才会同步删除云端文件。",
          cls: "wugan-attach-legend",
        });
        new Setting(panel)
          .setName(
            `尚未下载 ${overview.notDownloaded.length}（${formatBytes(overview.totalNotDownloadedBytes)}） · 已释放 ${overview.evicted.length}（${formatBytes(overview.totalEvictedBytes)}）`
          )
          .addButton((b) => b.setButtonText("刷新").onClick(refresh));

        if (overview.pinnedFolders.length) {
          panel.createEl("p", {
            text: `离线保留目录（${overview.pinnedFolders.length}）`,
            cls: "wugan-attach-group-title",
          });
          for (const folder of overview.pinnedFolders) {
            const row = new Setting(panel)
              .setName(folder)
              .setDesc("已离线保留 · 此目录下附件不受移动端体积上限限制");
            row.settingEl.addClass("wugan-conflict-item");
            if (a.pinFolder)
              row.addButton((b) =>
                b.setButtonText("取消目录保留").onClick(async () => {
                  b.setDisabled(true);
                  await a.pinFolder?.(folder, false);
                  await refresh();
                })
              );
          }
        }

        const renderItems = (
          title: string,
          items: typeof overview.notDownloaded,
          badgeText: string,
          badgeCls: string
        ) => {
          if (!items.length) return;
          const groupTitle = panel.createEl("p", {
            text: `${title}（${items.length}）`,
            cls: "wugan-attach-group-title",
          });
          const listWrap = panel.createDiv();
          let limit = 50;
          const draw = () => {
            listWrap.empty();
            const shown = items.slice(0, limit);
            groupTitle.setText(
              items.length > shown.length
                ? `${title}（已显示前 ${shown.length} / 共 ${items.length} 条）`
                : `${title}（${items.length}）`
            );
            for (const item of shown) {
              const row = new Setting(listWrap).setName(item.path);
              row.settingEl.addClass("wugan-conflict-item");
              row.descEl.createEl("span", {
                text: badgeText,
                cls: `wugan-attach-badge ${badgeCls}`,
              });
              row.descEl.createEl("span", {
                text: formatBytes(item.size),
              });
              if (!item.localExists && a.downloadAttachment) {
                row.addButton((b) =>
                  b
                    .setButtonText("下载并打开")
                    .setCta()
                    .onClick(async () => {
                      b.setDisabled(true);
                      try {
                        await a.downloadAttachment?.(item.path, {
                          openAfter: true,
                        });
                        await refresh();
                      } catch {
                        b.setDisabled(false);
                      }
                    })
                );
              }
              if (item.localExists && a.evictAttachment) {
                row.addButton((b) =>
                  b.setButtonText("释放本地空间").onClick(async () => {
                    b.setDisabled(true);
                    try {
                      await a.evictAttachment?.(item.path);
                      await refresh();
                    } catch {
                      b.setDisabled(false);
                    }
                  })
                );
              }
              if (a.pinAttachment) {
                row.addButton((b) =>
                  b
                    .setButtonText(item.pinned ? "取消保留" : "离线保留")
                    .onClick(async () => {
                      b.setDisabled(true);
                      try {
                        await a.pinAttachment?.(item.path, !item.pinned);
                        await refresh();
                      } catch {
                        b.setDisabled(false);
                      }
                    })
                );
              }
            }
            if (items.length > shown.length) {
              new Setting(listWrap).addButton((b) =>
                b
                  .setButtonText(
                    `加载更多（剩余 ${items.length - shown.length} 条）`
                  )
                  .onClick(() => {
                    limit += 50;
                    draw();
                  })
              );
            }
          };
          draw();
        };

        renderItems(
          "尚未下载",
          overview.notDownloaded,
          "尚未下载",
          "wugan-attach-badge-not-downloaded"
        );
        renderItems(
          "已释放本地空间",
          overview.evicted,
          "已释放（云端已保留）",
          "wugan-attach-badge-evicted"
        );
        renderItems(
          "离线保留文件",
          overview.pinnedFiles.filter((f) => f.localExists),
          "已离线保留",
          "wugan-attach-badge-pinned"
        );
      } catch {
        if (current === revision) panel.setText("读取失败，请重新展开重试");
      }
    };
    details.ontoggle = () => {
      if (details.open) void refresh();
    };
  }

  private updateDiagSummary(count: number) {
    if (!this.diagSummaryEl) return;
    this.diagSummaryEl.setText(
      count > 0 ? `未同步 / 已跳过（${count}）` : "未同步 / 已跳过"
    );
  }

  private async refreshDiagCount() {
    const current = ++this.diagBadgeRev;
    try {
      const rows = await this.actions.diagnostics();
      if (current !== this.diagBadgeRev || !this.diagSummaryEl?.isConnected)
        return;
      this.updateDiagSummary(rows.length);
    } catch {}
  }

  private renderOverview(s: StatusSnapshot) {
    const a = this.actions;
    this.overviewEl.empty();
    const last = s.lastSync;
    const lastText = last
      ? last.pushed === 0 && last.pulled === 0
        ? `上次检查：${formatRelative(last.atMs)}（${formatClock(last.atMs)}）· 已是最新`
        : `上次同步：${formatRelative(last.atMs)}（${formatClock(last.atMs)}）· 推送 ${last.pushed} / 拉取 ${last.pulled}`
      : "上次同步：尚未同步";

    if (this.options?.compact) {
      const card = this.overviewEl.createDiv({ cls: "wugan-pane-card" });
      const badge = card.createDiv({
        text: s.stateText,
        cls: `wugan-pane-badge wugan-tone-${s.tone ?? "ok"}`,
      });
      if (s.stateTitle) badge.title = s.stateTitle;
      this.stateTextEl = badge;
      card.createDiv({ text: lastText, cls: "wugan-pane-meta" });
      card.createDiv({
        text: `远端：${s.provider} · ${s.remote}`,
        cls: "wugan-pane-meta",
      });

      const bar = this.overviewEl.createDiv({ cls: "wugan-pane-actions" });
      const syncBtn = bar.createEl("button", {
        text: s.syncing ? "同步中…" : "立即同步",
        cls: "mod-cta",
      });
      syncBtn.disabled = !!s.syncing;
      syncBtn.addEventListener("click", () => {
        this.dismiss();
        a.sync();
      });

      const settingsBtn = bar.createEl("button", { text: "打开设置" });
      settingsBtn.addEventListener("click", () => {
        this.dismiss();
        a.openSettings();
      });

      const lockBtn = bar.createEl("button", {
        text: s.locked ? "解锁" : "锁定",
      });
      lockBtn.addEventListener("click", () => {
        this.dismiss();
        if (s.locked) a.unlock();
        else a.lock();
      });

      if (a.openDevices) {
        const devicesBtn = bar.createEl("button", { text: "管理设备" });
        devicesBtn.addEventListener("click", () => {
          this.dismiss();
          a.openDevices?.();
        });
      }
      return;
    }

    const overview = this.overviewEl.createDiv();
    const stateLine = overview.createEl("p", {
      text: `当前状态：${s.stateText}`,
    });
    stateLine.addClass("wugan-strong");
    if (s.stateTitle) stateLine.title = s.stateTitle;
    this.stateTextEl = stateLine;
    overview.createEl("p", { text: `远端：${s.provider} · ${s.remote}` });
    overview.createEl("p", { text: lastText });
    new Setting(this.overviewEl)
      .addButton((b) =>
        b
          .setButtonText("立即同步")
          .setCta()
          .onClick(() => {
            this.dismiss();
            a.sync();
          })
      )
      .addButton((b) =>
        b.setButtonText("打开设置").onClick(() => {
          this.dismiss();
          a.openSettings();
        })
      )
      .addButton((b) =>
        b.setButtonText(s.locked ? "解锁" : "锁定").onClick(() => {
          this.dismiss();
          if (s.locked) a.unlock();
          else a.lock();
        })
      )
      .addButton((b) =>
        b.setButtonText("管理设备").onClick(() => {
          this.dismiss();
          a.openDevices?.();
        })
      );
  }

  private renderIssue(s: StatusSnapshot) {
    this.issueEl.empty();
    if (!s.issue) {
      this.issueEl.addClass("is-hidden");
      return;
    }
    this.issueEl.removeClass("is-hidden");
    const box = this.issueEl.createDiv({
      cls: this.options?.compact ? "wugan-pane-issue" : undefined,
    });
    box.createEl("p", { text: s.issue.userMessage });
    const action = s.issue.action;
    const a = this.actions;
    new Setting(box).addButton((b) =>
      b.setButtonText(actionLabel[action ?? "retry"]).onClick(() => {
        this.dismiss();
        if (action === "open-settings") a.openSettings();
        else if (action === "unlock") a.unlock();
        else a.sync();
      })
    );
  }

  private mountDiagnostics() {
    const a = this.actions;
    const details = this.diagnosticsEl.createEl("details", {
      cls: this.options?.compact ? "wugan-pane-details" : undefined,
    });
    this.diagSummaryEl = details.createEl("summary", {
      text: "未同步 / 已跳过",
    });
    const panel = details.createDiv();
    let revision = 0;
    const refresh = async () => {
      const current = ++revision;
      clearTimers(this.diagTimers);
      panel.empty();
      panel.setText("正在检查…");
      try {
        const rows = await a.diagnostics();
        if (current !== revision || !details.isConnected) return;
        this.updateDiagSummary(rows.length);
        panel.empty();
        new Setting(panel)
          .setName(`共 ${rows.length} 项`)
          .addButton((b) => b.setButtonText("刷新").onClick(refresh));
        let offset = 0;
        const more = () => {
          for (const row of rows.slice(offset, offset + 50)) {
            const item = new Setting(panel)
              .setName(row.path)
              .setDesc(row.reason);
            item.settingEl.addClass("wugan-conflict-item");
            if (row.local)
              item.addButton((b) =>
                b.setButtonText("打开").onClick(() => {
                  this.dismiss();
                  a.openFile(row.path);
                })
              );
            if (row.download && a.downloadAttachment)
              item.addButton((b) =>
                b
                  .setButtonText("下载并打开")
                  .setCta()
                  .onClick(async () => {
                    b.setDisabled(true);
                    try {
                      await a.downloadAttachment?.(row.path, {
                        openAfter: true,
                      });
                      await refresh();
                    } catch {
                      b.setDisabled(false);
                    }
                  })
              );
            if (row.allow)
              item.addButton((b) =>
                b.setButtonText("仅放行此文件").onClick(async () => {
                  b.setDisabled(true);
                  await a.allowFile(row.path);
                  await refresh();
                })
              );
            else if (row.local && row.reason === "本地待推送")
              item.addButton((b) =>
                b.setButtonText("优先同步").onClick(() => {
                  this.dismiss();
                  a.prioritize(row.path);
                })
              );
            if (row.overwrite)
              item.addButton((b) => {
                this.armButton(
                  this.diagTimers,
                  b,
                  "用云端覆盖",
                  "确认覆盖",
                  async () => {
                    b.setDisabled(true);
                    try {
                      await a.overwriteFile(row.path);
                      await refresh();
                    } catch {
                      b.setDisabled(false);
                    }
                  }
                );
              });
          }
          offset += 50;
          if (offset < rows.length) {
            const next = new Setting(panel).addButton((b) =>
              b.setButtonText("加载更多").onClick(() => {
                next.settingEl.remove();
                more();
              })
            );
          }
        };
        more();
      } catch {
        if (current === revision) panel.setText("检查失败，请重新展开重试");
      }
    };
    details.ontoggle = () => {
      if (details.open) void refresh();
    };
  }

  private renderConflicts(s: StatusSnapshot) {
    clearTimers(this.conflictTimers);
    this.conflictsEl.empty();
    const retainedGroups = s.retained ?? [];
    const archiveGroups = s.archives ?? [];
    const heldPaths = new Set(retainedGroups.map((g) => g.path));
    const conflictItems = s.conflicts.filter(
      (item) => !heldPaths.has(item.path)
    );
    if (
      !conflictItems.length &&
      !retainedGroups.length &&
      !archiveGroups.length
    ) {
      this.conflictsEl.addClass("is-hidden");
      return;
    }
    this.conflictsEl.removeClass("is-hidden");
    const a = this.actions;
    const box = this.conflictsEl.createDiv();
    const remaining = [...conflictItems];
    const remainingRetained = [...retainedGroups];
    const remainingArchives = [...archiveGroups];
    // 2. Actionable inbox count excludes pure material archives (which live in a separate collapsed section).
    const totalCount = () => remaining.length + remainingRetained.length;
    let busy = false;
    let batchButton: ButtonComponent | undefined;
    const formatWho = (deviceId: string) =>
      deviceId === s.deviceId
        ? "本机旧版"
        : (s.label?.(deviceId) ??
          formatDeviceLabel(undefined, deviceId, s.deviceId));
    const header = new Setting(box)
      .setName(`冲突收件箱（${totalCount()}）`)
      .setDesc(
        "未在笔记目录生成多余文件，可逐条处理或一键全部采用云端版本；待裁决保全需明确选择保留本地或采用远端"
      );
    if (remaining.length) {
      header.addButton((b) => {
        batchButton = b;
        b.setButtonText("全部用云端覆盖")
          .setWarning()
          .onClick(() => {
            if (busy || !remaining.length) return;
            const sources = [
              ...new Set(
                remaining.map((entry) => {
                  const plan = remoteOverwritePlan(entry, s.deviceId ?? "");
                  return formatWho(plan.version.deviceId);
                })
              ),
            ];
            const paths = remaining.map((entry) => entry.path);
            const ids = remaining.map((entry) => entry.id);
            new ConfirmOverwriteModal(this.app, {
              title: "全部用云端覆盖",
              description: `即将用云端版本处理以下 ${remaining.length} 个冲突文件，本机尚未同步的改动将被直接覆盖且无法撤销。`,
              sources,
              paths,
              confirmText: "确认全部覆盖",
              onConfirm: () => {
                this.dismiss();
                a.overwriteAllConflicts(ids);
              },
            }).open();
          });
      });
    }
    header.settingEl.addClass("wugan-conflict-item");
    const updateCount = () => {
      const prefix = this.options?.compact ? "" : "当前状态：";
      const total = totalCount();
      if (!total && !remainingArchives.length) {
        box.remove();
        this.conflictsEl.addClass("is-hidden");
        if (this.snapshot.stateText.includes("冲突"))
          this.stateTextEl?.setText(`${prefix}冲突已处理`);
        return;
      }
      header.setName(`冲突收件箱（${total}）`);
      header.settingEl.toggleClass("is-hidden", total === 0);
      batchButton?.setDisabled(!remaining.length || busy);
      if (this.snapshot.stateText.includes("冲突")) {
        this.stateTextEl?.setText(
          total > 0 ? `${prefix}⚠ ${total} 个冲突` : `${prefix}冲突已处理`
        );
      }
    };
    for (const item of conflictItems) {
      const who = formatWho(item.other.deviceId);
      const modeTag =
        item.mode === "local-held" ? "保留本地待合并" : "已保留较新版";
      const plan = remoteOverwritePlan(item, s.deviceId ?? "");
      const row = new Setting(box)
        .setName(item.path)
        .setDesc(
          `${modeTag} · 另一版本来自${who} · ${formatClock(item.other.createdAtMs)}`
        )
        .addButton((b) =>
          b
            .setButtonText("对比处理")
            .setCta()
            .onClick(() => {
              if (busy) return;
              this.dismiss();
              a.resolveConflict(item.id);
            })
        )
        .addButton((b) => {
          this.armButton(
            this.conflictTimers,
            b,
            plan.changesDisk ? "用云端覆盖" : "保留云端版",
            plan.changesDisk ? "确认覆盖" : "确认保留",
            async () => {
              busy = true;
              batchButton?.setDisabled(true);
              b.setDisabled(true);
              try {
                await a.overwriteConflict(item.id);
                const idx = remaining.findIndex((c) => c.id === item.id);
                if (idx >= 0) remaining.splice(idx, 1);
                row.settingEl.remove();
                updateCount();
              } catch (err) {
                new Notice(message(err));
                b.setDisabled(false);
              } finally {
                busy = false;
                batchButton?.setDisabled(false);
              }
            },
            () => busy
          );
        })
        .addButton((b) =>
          b.setButtonText("打开笔记").onClick(() => {
            if (busy) return;
            this.dismiss();
            a.openFile(item.path);
          })
        );
      row.settingEl.addClass("wugan-conflict-item");
    }
    for (const group of retainedGroups) {
      const recordCount = group.records.length;
      const confirmRecords = group.records.map(retainedConfirmationFor);
      const stateBits = [
        "保全待裁决",
        group.localPresent ? "本机存在文件" : "本机无文件",
        group.remotePresent ? "远端存在版本" : "远端无版本",
        `${recordCount} 条待裁决记录`,
      ];
      const row = new Setting(box)
        .setName(group.path)
        .setDesc(stateBits.join(" · "));
      row.settingEl.addClass("wugan-conflict-item");
      const buttons: ButtonComponent[] = [];
      const runResolve = async (
        action: "keep-local" | "take-remote",
        confirmed: RetainedRecordConfirmation[]
      ) => {
        busy = true;
        batchButton?.setDisabled(true);
        for (const btn of buttons) btn.setDisabled(true);
        try {
          await a.resolveRetained(group.path, action, confirmed);
          const idx = remainingRetained.findIndex((g) => g.path === group.path);
          if (idx >= 0) remainingRetained.splice(idx, 1);
          row.settingEl.remove();
          updateCount();
        } catch (err) {
          new Notice(message(err));
          for (const btn of buttons) btn.setDisabled(false);
          batchButton?.setDisabled(!remaining.length);
        } finally {
          busy = false;
        }
      };
      const trigger = (action: "keep-local" | "take-remote") => {
        if (busy || recordCount <= 1) return;
        const keepLocal = action === "keep-local";
        new ConfirmOverwriteModal(this.app, {
          title: keepLocal ? "保留本地内容" : "采用远端版本",
          description: keepLocal
            ? `该路径存在 ${recordCount} 条待裁决保全记录，确认保留本机当前内容（无本机文件则保留删除意图）并放弃远端版本？`
            : `该路径存在 ${recordCount} 条待裁决保全记录，确认采用远端当前版本（远端无版本则删除本机文件）？`,
          paths: [group.path],
          details: group.records.map((r, i) => retainedRecordLine(r, i)),
          confirmText: keepLocal ? "确认保留本地" : "确认采用远端",
          onConfirm: () => {
            this.dismiss();
            void a.resolveRetained(group.path, action, confirmRecords);
          },
        }).open();
      };
      const addAction = (
        action: "keep-local" | "take-remote",
        idle: string,
        confirm: string
      ) => {
        row.addButton((b) => {
          buttons.push(b);
          if (recordCount > 1) {
            b.setButtonText(idle).onClick(() => trigger(action));
            if (action === "take-remote") b.setWarning();
            return;
          }
          this.armButton(
            this.conflictTimers,
            b,
            idle,
            confirm,
            () =>
              runResolve(action, group.records.map(retainedConfirmationFor)),
            () => busy
          );
        });
      };
      addAction("keep-local", "保留本地", "确认保留本地");
      addAction("take-remote", "采用远端", "确认采用远端");
      row.addButton((b) =>
        b.setButtonText("查看内容").onClick(() => {
          new RetainedMaterialModal(this.app, {
            title: "待裁决保全完整内容",
            path: group.path,
            records: group.records,
            loadBytes: a.loadRetainedBytes,
          }).open();
        })
      );
      if (group.localPresent)
        row.addButton((b) =>
          b.setButtonText("打开笔记").onClick(() => {
            if (busy) return;
            this.dismiss();
            a.openFile(group.path);
          })
        );
    }
    const archiveDetails = archiveGroups.length
      ? box.createEl("details", { cls: "wugan-archive-details" })
      : null;
    if (archiveDetails) {
      archiveDetails.createEl("summary", {
        text: `历史对账纯材料归档（${archiveGroups.length}）· 不阻断同步，可随时查看导出或清理`,
      });
    }
    const archiveContainer = archiveDetails ?? box;
    for (const group of archiveGroups) {
      const recordCount = group.records.length;
      const archiveConfirms = group.records.map(retainedConfirmationFor);
      const stateBits = [
        "材料归档（非待裁决）",
        group.localPresent ? "本机存在文件" : "本机无文件",
        group.remotePresent ? "远端存在版本" : "远端无版本",
        `${recordCount} 条归档记录`,
      ];
      const row = new Setting(archiveContainer)
        .setName(group.path)
        .setDesc(stateBits.join(" · "));
      row.settingEl.addClass("wugan-conflict-item");
      const archiveButtons: ButtonComponent[] = [];
      row.addButton((b) =>
        b.setButtonText("查看内容").onClick(() => {
          new RetainedMaterialModal(this.app, {
            title: "归档材料完整内容",
            path: group.path,
            records: group.records,
            loadBytes: a.loadRetainedBytes,
          }).open();
        })
      );
      if (a.clearArchives) {
        row.addButton((b) => {
          archiveButtons.push(b);
          this.armButton(
            this.conflictTimers,
            b,
            "清除归档",
            "确认清除",
            async () => {
              if (!a.clearArchives) return;
              busy = true;
              batchButton?.setDisabled(true);
              for (const btn of archiveButtons) btn.setDisabled(true);
              try {
                await a.clearArchives(archiveConfirms, [group.path]);
                const idx = remainingArchives.findIndex(
                  (g) => g.path === group.path
                );
                if (idx >= 0) remainingArchives.splice(idx, 1);
                row.settingEl.remove();
                updateCount();
              } catch (err) {
                new Notice(message(err));
                for (const btn of archiveButtons) btn.setDisabled(false);
                batchButton?.setDisabled(!remaining.length);
              } finally {
                busy = false;
              }
            },
            () => busy
          );
        });
      }
    }
  }

  private appendChangeRow(parent: HTMLElement, change: SyncActivityChange) {
    const row = parent.createDiv({ cls: "wugan-log-change" });
    row.createEl("span", {
      text: changeTag(change),
      cls: `wugan-log-change-tag wugan-log-change-${change.direction} wugan-log-change-${change.action}`,
    });
    const label =
      change.action === "rename" && change.from
        ? `${change.from} → ${change.path}`
        : change.path;
    if (change.action === "delete") {
      row.createEl("span", {
        text: label,
        cls: "wugan-log-change-path wugan-log-change-deleted",
      });
      return;
    }
    const pathBtn = row.createEl("button", {
      text: label,
      cls: "wugan-log-change-path wugan-clickable",
    });
    pathBtn.addEventListener("click", () => {
      this.dismiss();
      this.actions.openFile(change.path);
    });
  }

  private renderLog(s: StatusSnapshot) {
    this.logEl.empty();
    const header = this.logEl.createDiv({ cls: "wugan-log-header" });
    header.createEl("p", {
      text: "最近动态",
      cls: "wugan-log-title",
    });
    if (s.log.length && this.actions.clearLog) {
      const clearBtn = header.createEl("button", {
        text: "清空",
        cls: "wugan-log-clear",
      });
      clearBtn.addEventListener("click", () => {
        this.logLimit = LOG_PAGE_SIZE;
        this.actions.clearLog?.();
      });
    }
    if (!s.log.length) {
      this.logEl.createEl("p", { text: "暂无同步记录" });
      return;
    }
    const now = Date.now();
    for (const entry of s.log.slice(0, this.logLimit)) {
      const box = this.logEl.createDiv({
        cls: `wugan-log-entry wugan-log-level-${entry.level}`,
      });
      const line = box.createEl("p", {
        text: `${formatLogTime(entry.atMs, now)} · ${entry.summary}`,
        cls: "wugan-log-line",
      });
      if (entry.changes?.length) {
        const list = box.createDiv({ cls: "wugan-log-changes" });
        const inlineCount =
          entry.changes.length <= INLINE_CHANGES_MAX
            ? entry.changes.length
            : INLINE_CHANGES_PREVIEW;
        for (const change of entry.changes.slice(0, inlineCount))
          this.appendChangeRow(list, change);
        if (entry.changes.length > inlineCount) {
          const rest = entry.changes.slice(inlineCount);
          const more = box.createEl("details", { cls: "wugan-log-more" });
          more.createEl("summary", { text: `展开其余 ${rest.length} 项` });
          const restList = more.createDiv({ cls: "wugan-log-changes" });
          for (const change of rest) this.appendChangeRow(restList, change);
        }
      }
      if (entry.omittedChanges && entry.omittedChanges > 0) {
        box.createEl("p", {
          text: `… 另有 ${entry.omittedChanges} 项未保留明细`,
          cls: "wugan-log-detail",
        });
      }
      const detail = [
        entry.detail,
        entry.paths?.length ? entry.paths.join("、") : undefined,
      ]
        .filter(Boolean)
        .join(" · ");
      if (detail) {
        line.title = detail;
        box.createEl("p", {
          text: detail,
          cls: "wugan-log-detail",
        });
      }
    }
    if (s.log.length > this.logLimit) {
      const remaining = s.log.length - this.logLimit;
      const moreBtn = this.logEl.createEl("button", {
        text: `显示更多（剩余 ${remaining} 条）`,
        cls: "wugan-log-load-more",
      });
      moreBtn.addEventListener("click", () => {
        this.logLimit += LOG_PAGE_SIZE;
        this.logKey = logSignature(this.snapshot.log, this.logLimit);
        this.renderLog(this.snapshot);
      });
    }
  }

  destroy() {
    clearTimers(this.conflictTimers);
    clearTimers(this.diagTimers);
  }
}

export class StatusModal extends Modal {
  private panel?: StatusPanel;
  private unsubscribe?: () => void;
  constructor(
    app: App,
    private host: StatusViewHost
  ) {
    super(app);
  }
  onOpen() {
    this.setTitle("无感同步状态");
    this.panel = new StatusPanel(
      this.app,
      this.contentEl,
      this.host.snapshot(),
      this.host.actions(),
      { onDismiss: () => this.close() }
    );
    this.unsubscribe = this.host.subscribe(() =>
      this.panel?.update(this.host.snapshot())
    );
    this.host.refreshDevices();
  }
  onClose() {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.panel?.destroy();
    this.panel = undefined;
    this.contentEl.empty();
  }
}
