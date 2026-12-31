export type SyncProgressPhase = "probe" | "pull" | "push" | "snapshot";

export type SyncTransferState =
  "transferring" | "retrying" | "paused" | "resuming";

export interface SyncProgress {
  phase: SyncProgressPhase;
  transferState?: SyncTransferState;
  done?: number;
  total?: number;
  bytesDone?: number;
  bytesTotal?: number;
  speedBps?: number;
  etaSeconds?: number;
  currentFile?: string;
  chunkDone?: number;
  chunkTotal?: number;
  resumedChunks?: number;
  retryInSeconds?: number;
  retryAttempt?: number;
  detail?: string;
}

const countFormatter = new Intl.NumberFormat("en-US");

export function formatCount(value: number): string {
  return countFormatter.format(Math.max(0, Math.round(value)));
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const kb = 1024;
  const mb = kb * 1024;
  const gb = mb * 1024;
  if (bytes >= gb)
    return `${(bytes / gb).toFixed(bytes >= 100 * gb ? 0 : 1)} GB`;
  if (bytes >= mb)
    return `${(bytes / mb).toFixed(bytes >= 100 * mb ? 0 : 1)} MB`;
  if (bytes >= kb)
    return `${(bytes / kb).toFixed(bytes >= 100 * kb ? 0 : 1)} KB`;
  return `${Math.round(bytes)} B`;
}

export function formatSpeed(bps: number): string {
  return `${formatBytes(bps)}/s`;
}

export function formatEta(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "";
  const s = Math.ceil(seconds);
  if (s <= 1) return "不到 1 秒";
  if (s < 120) return `${s} 秒`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return remS > 0 ? `${m} 分 ${remS} 秒` : `${m} 分钟`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM > 0 ? `${h} 小时 ${remM} 分` : `${h} 小时`;
}

export function progressPercent(progress: SyncProgress): number {
  if (progress.bytesTotal !== undefined && progress.bytesTotal > 0) {
    const done = Math.max(0, progress.bytesDone ?? 0);
    return Math.min(
      100,
      Math.max(0, Math.round((done / progress.bytesTotal) * 100))
    );
  }
  if (progress.total !== undefined && progress.total > 0) {
    const done = Math.max(0, progress.done ?? 0);
    return Math.min(
      100,
      Math.max(0, Math.round((done / progress.total) * 100))
    );
  }
  return 0;
}

export function formatProgressBar(percent: number, width = 16): string {
  const clamped = Math.min(100, Math.max(0, percent));
  const filled = Math.round((clamped / 100) * width);
  return `${"█".repeat(filled)}${"░".repeat(Math.max(0, width - filled))}`;
}

export function transferStateLabel(state: SyncTransferState): string {
  switch (state) {
    case "resuming":
      return "断点续传";
    case "retrying":
      return "等待重试";
    case "paused":
      return "已暂停";
    default:
      return "正在传输";
  }
}

export function progressHeadline(progress: SyncProgress): string {
  const state = progress.transferState ?? "transferring";
  if (state === "retrying") {
    const secs =
      progress.retryInSeconds !== undefined && progress.retryInSeconds > 0
        ? ` · ${Math.ceil(progress.retryInSeconds)} 秒后重试`
        : " · 即将自动重试";
    const attempt =
      progress.retryAttempt && progress.retryAttempt > 1
        ? `（第 ${progress.retryAttempt} 次）`
        : "";
    return `等待重试${secs}${attempt}`;
  }
  if (state === "paused") {
    if (progress.total !== undefined && progress.total > 0)
      return `已暂停 · ${formatCount(progress.done ?? 0)} / ${formatCount(progress.total)} 个文件`;
    return "已暂停";
  }
  const verb =
    progress.phase === "pull"
      ? "正在下载"
      : progress.phase === "push"
        ? "正在上传"
        : progress.phase === "snapshot"
          ? "正在生成快照"
          : "正在检查远端";
  const prefix = state === "resuming" ? "断点续传 · " : "";
  if (progress.total !== undefined && progress.total > 0)
    return `${prefix}${verb} · ${formatCount(progress.done ?? 0)} / ${formatCount(progress.total)} 个文件`;
  return `${prefix}${verb}`;
}

export function progressBytesText(progress: SyncProgress): string | undefined {
  if (progress.bytesTotal === undefined || progress.bytesTotal <= 0)
    return undefined;
  return `已传输 ${formatBytes(progress.bytesDone ?? 0)} / ${formatBytes(progress.bytesTotal)}`;
}

export function progressSpeedEtaText(
  progress: SyncProgress
): string | undefined {
  const parts: string[] = [];
  if (progress.speedBps !== undefined && progress.speedBps > 0)
    parts.push(`当前速度 ${formatSpeed(progress.speedBps)}`);
  if (
    progress.etaSeconds !== undefined &&
    Number.isFinite(progress.etaSeconds) &&
    progress.etaSeconds > 0
  )
    parts.push(`预计剩余 ${formatEta(progress.etaSeconds)}`);
  return parts.length ? parts.join(" · ") : undefined;
}

export function progressStatusBarText(progress: SyncProgress): string {
  const state = progress.transferState ?? "transferring";
  if (state === "retrying") {
    return progress.retryInSeconds && progress.retryInSeconds > 0
      ? `↻ ${Math.ceil(progress.retryInSeconds)}s 后重试`
      : "↻ 等待重试";
  }
  if (state === "paused") return "⏸ 已暂停";
  const prefix = state === "resuming" ? "↻ 续传 " : "⟳ ";
  if (progress.phase === "pull") {
    if (progress.total)
      return `${prefix}下载 ${formatCount(progress.done ?? 0)}/${formatCount(progress.total)}`;
    return `${prefix}拉取中`;
  }
  if (progress.phase === "push" && progress.total)
    return `${prefix}上传 ${formatCount(progress.done ?? 0)}/${formatCount(progress.total)}`;
  if (progress.phase === "snapshot") return `${prefix}快照中`;
  return `${prefix}同步中`;
}

export class SpeedMeter {
  private lastAtMs?: number;
  private lastBytes = 0;
  private smoothedBps?: number;
  private readonly alpha: number;
  private readonly minIntervalMs: number;

  constructor(options?: { alpha?: number; minIntervalMs?: number }) {
    this.alpha = options?.alpha ?? 0.35;
    this.minIntervalMs = options?.minIntervalMs ?? 120;
  }

  reset(initialBytes = 0, nowMs = Date.now()) {
    this.lastAtMs = nowMs;
    this.lastBytes = Math.max(0, initialBytes);
    this.smoothedBps = undefined;
  }

  sample(
    bytesDone: number,
    bytesTotal?: number,
    nowMs = Date.now()
  ): { speedBps?: number; etaSeconds?: number } {
    const safeBytes = Math.max(0, bytesDone);
    if (this.lastAtMs === undefined) {
      this.lastAtMs = nowMs;
      this.lastBytes = safeBytes;
      return {};
    }
    const elapsedMs = nowMs - this.lastAtMs;
    const delta = safeBytes - this.lastBytes;
    if (delta < 0) {
      this.lastAtMs = nowMs;
      this.lastBytes = safeBytes;
      return {
        speedBps: this.smoothedBps,
        etaSeconds: this.eta(safeBytes, bytesTotal),
      };
    }
    if (elapsedMs >= this.minIntervalMs && delta > 0) {
      const instant = (delta * 1000) / elapsedMs;
      this.smoothedBps =
        this.smoothedBps === undefined
          ? instant
          : this.alpha * instant + (1 - this.alpha) * this.smoothedBps;
      this.lastAtMs = nowMs;
      this.lastBytes = safeBytes;
    }
    return {
      speedBps: this.smoothedBps,
      etaSeconds: this.eta(safeBytes, bytesTotal),
    };
  }

  private eta(bytesDone: number, bytesTotal?: number): number | undefined {
    if (
      bytesTotal === undefined ||
      bytesTotal <= bytesDone ||
      !this.smoothedBps ||
      this.smoothedBps <= 0
    )
      return undefined;
    return Math.ceil((bytesTotal - bytesDone) / this.smoothedBps);
  }
}

export class ProgressThrottler {
  private lastEmitAt = -Infinity;
  private lastKey = "";

  constructor(private minIntervalMs = 100) {}

  shouldEmit(progress: SyncProgress, nowMs = Date.now()): boolean {
    const key = `${progress.phase}:${progress.transferState ?? "transferring"}:${progress.currentFile ?? ""}:${progress.done ?? ""}/${progress.total ?? ""}`;
    if (key !== this.lastKey) {
      this.lastKey = key;
      this.lastEmitAt = nowMs;
      return true;
    }
    const chunkComplete =
      progress.chunkTotal !== undefined &&
      progress.chunkDone !== undefined &&
      progress.chunkDone >= progress.chunkTotal;
    if (chunkComplete || nowMs - this.lastEmitAt >= this.minIntervalMs) {
      this.lastEmitAt = nowMs;
      return true;
    }
    return false;
  }

  reset() {
    this.lastEmitAt = -Infinity;
    this.lastKey = "";
  }
}
