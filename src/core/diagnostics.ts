export type DiagnosticEventKind =
  "sync-ok" | "sync-fail" | "probe" | "conflict";
export type DiagnosticStage =
  | "init"
  | "probe"
  | "sync"
  | "scan"
  | "push"
  | "pull"
  | "apply"
  | "recover"
  | "unlock"
  | "conflict";
export type DiagnosticProvider = "s3" | "r2" | "oss" | "webdav";
export type DiagnosticPlatform = "desktop" | "mobile";
export type DiagnosticVaultMode = "v1" | "v2" | "unknown";
export type DiagnosticRemoteState = "empty" | "existing" | "unrelated";
export type DiagnosticVersioning =
  "enabled" | "suspended" | "disabled" | "unknown";
export type DiagnosticListCapability = "ok" | "denied" | "error";
export type DiagnosticHeadCapability = "ok" | "not-needed" | "denied" | "error";
export type DiagnosticVersioningCapability =
  "ok" | "denied" | "error" | "not-applicable";

export interface DiagnosticCapabilities {
  list: DiagnosticListCapability;
  head: DiagnosticHeadCapability;
  putIfMatch: boolean;
  appendObject: boolean;
  versioning?: DiagnosticVersioningCapability;
}

export interface DiagnosticEvent {
  atMs: number;
  kind: DiagnosticEventKind;
  stage?: DiagnosticStage;
  provider?: DiagnosticProvider;
  platform?: DiagnosticPlatform;
  vaultMode?: DiagnosticVaultMode;
  durationMs?: number;
  pushed?: number;
  pulled?: number;
  mergedCount?: number;
  conflictCount?: number;
  errorCode?: string;
  httpStatus?: number;
  remoteState?: DiagnosticRemoteState;
  clockSkewMs?: number;
  versioning?: DiagnosticVersioning;
  capabilities?: DiagnosticCapabilities;
}

export interface DiagnosticSummaryRollup {
  lastOkAtMs?: number;
  lastFailAtMs?: number;
  lastProbeAtMs?: number;
  consecutiveFailures: number;
  avgDurationMs?: number;
  latestClockSkewMs?: number;
  latestRemoteState?: DiagnosticRemoteState;
  latestVersioning?: DiagnosticVersioning;
  latestCapabilities?: DiagnosticCapabilities;
  latestProbeStatus?: "ok" | "error";
  latestErrorCode?: string;
  latestErrorStatus?: number;
}

export interface DiagnosticSummaryExport {
  schema: "wugan-diag-v1";
  exportedAtMs: number;
  platform: DiagnosticPlatform;
  provider?: DiagnosticProvider;
  appVersion?: string;
  vaultMode?: DiagnosticVaultMode;
  summary: DiagnosticSummaryRollup;
  counts: {
    total: number;
    syncOk: number;
    syncFail: number;
    probe: number;
    conflict: number;
    pushed: number;
    pulled: number;
    errorCodes: Record<string, number>;
  };
  recent: DiagnosticEvent[];
}

export const DIAGNOSTIC_LOG_LIMIT = 100;

const VALID_KINDS = new Set<string>([
  "sync-ok",
  "sync-fail",
  "probe",
  "conflict",
]);
const VALID_STAGES = new Set<string>([
  "init",
  "probe",
  "sync",
  "scan",
  "push",
  "pull",
  "apply",
  "recover",
  "unlock",
  "conflict",
]);
const VALID_PROVIDERS = new Set<string>(["s3", "r2", "oss", "webdav"]);
const VALID_PLATFORMS = new Set<string>(["desktop", "mobile"]);
const VALID_VAULT_MODES = new Set<string>(["v1", "v2", "unknown"]);
const VALID_REMOTE_STATES = new Set<string>(["empty", "existing", "unrelated"]);
const VALID_VERSIONING = new Set<string>([
  "enabled",
  "suspended",
  "disabled",
  "unknown",
]);
const VALID_LIST_CAP = new Set<string>(["ok", "denied", "error"]);
const VALID_HEAD_CAP = new Set<string>(["ok", "not-needed", "denied", "error"]);
const VALID_VER_CAP = new Set<string>([
  "ok",
  "denied",
  "error",
  "not-applicable",
]);
const SAFE_ERROR_CODE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const SAFE_APP_VERSION = /^[0-9][0-9A-Za-z._-]{0,31}$/;

function finiteNonNegInt(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 0
    ? value
    : undefined;
}

function finiteInt(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isInteger(value)
    ? value
    : undefined;
}

export function sanitizeErrorCode(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().toLowerCase();
  if (!SAFE_ERROR_CODE.test(normalized) || normalized.includes("http"))
    return undefined;
  return normalized;
}

export function sanitizeAppVersion(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return SAFE_APP_VERSION.test(trimmed) ? trimmed : undefined;
}

function sanitizeCapabilities(
  raw: unknown
): DiagnosticCapabilities | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.list !== "string" || !VALID_LIST_CAP.has(r.list))
    return undefined;
  if (typeof r.head !== "string" || !VALID_HEAD_CAP.has(r.head))
    return undefined;
  if (typeof r.putIfMatch !== "boolean" || typeof r.appendObject !== "boolean")
    return undefined;
  const clean: DiagnosticCapabilities = {
    list: r.list as DiagnosticListCapability,
    head: r.head as DiagnosticHeadCapability,
    putIfMatch: r.putIfMatch,
    appendObject: r.appendObject,
  };
  if (typeof r.versioning === "string" && VALID_VER_CAP.has(r.versioning))
    clean.versioning = r.versioning as DiagnosticVersioningCapability;
  return clean;
}

// 1. 只保留白名单匿名字段，丢弃路径、路径哈希、原始错误文本、凭据与端点
export function sanitizeDiagnosticEvent(
  raw: unknown
): DiagnosticEvent | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.atMs !== "number" || !Number.isFinite(r.atMs)) return undefined;
  if (typeof r.kind !== "string" || !VALID_KINDS.has(r.kind)) return undefined;
  const event: DiagnosticEvent = {
    atMs: Math.trunc(r.atMs),
    kind: r.kind as DiagnosticEventKind,
  };
  if (typeof r.stage === "string" && VALID_STAGES.has(r.stage))
    event.stage = r.stage as DiagnosticStage;
  if (typeof r.provider === "string" && VALID_PROVIDERS.has(r.provider))
    event.provider = r.provider as DiagnosticProvider;
  if (typeof r.platform === "string" && VALID_PLATFORMS.has(r.platform))
    event.platform = r.platform as DiagnosticPlatform;
  if (typeof r.vaultMode === "string" && VALID_VAULT_MODES.has(r.vaultMode))
    event.vaultMode = r.vaultMode as DiagnosticVaultMode;
  const durationMs = finiteNonNegInt(r.durationMs);
  if (durationMs !== undefined) event.durationMs = durationMs;
  const pushed = finiteNonNegInt(r.pushed);
  if (pushed !== undefined) event.pushed = pushed;
  const pulled = finiteNonNegInt(r.pulled);
  if (pulled !== undefined) event.pulled = pulled;
  const mergedCount = finiteNonNegInt(r.mergedCount);
  if (mergedCount !== undefined) event.mergedCount = mergedCount;
  const conflictCount = finiteNonNegInt(r.conflictCount);
  if (conflictCount !== undefined) event.conflictCount = conflictCount;
  const errorCode = sanitizeErrorCode(r.errorCode);
  if (errorCode !== undefined) event.errorCode = errorCode;
  const httpStatus = finiteNonNegInt(r.httpStatus);
  if (httpStatus !== undefined && httpStatus >= 100 && httpStatus <= 599)
    event.httpStatus = httpStatus;
  if (
    typeof r.remoteState === "string" &&
    VALID_REMOTE_STATES.has(r.remoteState)
  )
    event.remoteState = r.remoteState as DiagnosticRemoteState;
  const clockSkewMs = finiteInt(r.clockSkewMs);
  if (clockSkewMs !== undefined) event.clockSkewMs = clockSkewMs;
  if (typeof r.versioning === "string" && VALID_VERSIONING.has(r.versioning))
    event.versioning = r.versioning as DiagnosticVersioning;
  const capabilities = sanitizeCapabilities(r.capabilities);
  if (capabilities !== undefined) event.capabilities = capabilities;
  return event;
}

export function parseDiagnosticLog(
  raw: unknown,
  limit = DIAGNOSTIC_LOG_LIMIT
): DiagnosticEvent[] {
  if (!Array.isArray(raw)) return [];
  const items: DiagnosticEvent[] = [];
  for (const row of raw) {
    const clean = sanitizeDiagnosticEvent(row);
    if (clean) items.push(clean);
  }
  return items.length > limit ? items.slice(items.length - limit) : items;
}

export class DiagnosticLog {
  private items: DiagnosticEvent[] = [];
  constructor(private limit = DIAGNOSTIC_LOG_LIMIT) {}
  load(entries: DiagnosticEvent[]) {
    const merged = [
      ...entries
        .map((entry) => sanitizeDiagnosticEvent(entry))
        .filter((item): item is DiagnosticEvent => item !== undefined),
      ...this.items,
    ];
    this.items =
      merged.length > this.limit
        ? merged.slice(merged.length - this.limit)
        : merged;
  }
  add(entry: Omit<DiagnosticEvent, "atMs"> & { atMs?: number }) {
    const clean = sanitizeDiagnosticEvent({
      ...entry,
      atMs: entry.atMs ?? Date.now(),
    });
    if (!clean) return;
    this.items.push(clean);
    if (this.items.length > this.limit)
      this.items.splice(0, this.items.length - this.limit);
  }
  list() {
    return [...this.items].reverse();
  }
  snapshot() {
    return [...this.items];
  }
  clear() {
    this.items = [];
  }
}

export function exportDiagnosticSummary(
  entries: DiagnosticEvent[],
  meta: {
    platform: DiagnosticPlatform;
    provider?: DiagnosticProvider;
    appVersion?: string;
    vaultMode?: DiagnosticVaultMode;
    nowMs?: number;
  }
): DiagnosticSummaryExport {
  const recent = parseDiagnosticLog(entries, DIAGNOSTIC_LOG_LIMIT);
  const counts: DiagnosticSummaryExport["counts"] = {
    total: recent.length,
    syncOk: 0,
    syncFail: 0,
    probe: 0,
    conflict: 0,
    pushed: 0,
    pulled: 0,
    errorCodes: {},
  };
  let lastOkAtMs: number | undefined;
  let lastFailAtMs: number | undefined;
  let lastProbeAtMs: number | undefined;
  let consecutiveFailures = 0;
  let durationSum = 0;
  let durationCount = 0;
  let latestClockSkewMs: number | undefined;
  let latestRemoteState: DiagnosticRemoteState | undefined;
  let latestVersioning: DiagnosticVersioning | undefined;
  let latestCapabilities: DiagnosticCapabilities | undefined;
  let latestProbeStatus: "ok" | "error" | undefined;
  let latestErrorCode: string | undefined;
  let latestErrorStatus: number | undefined;

  for (const item of recent) {
    if (item.kind === "sync-ok") {
      counts.syncOk++;
      counts.pushed += item.pushed ?? 0;
      counts.pulled += item.pulled ?? 0;
      lastOkAtMs = item.atMs;
      consecutiveFailures = 0;
      if (item.durationMs !== undefined) {
        durationSum += item.durationMs;
        durationCount++;
      }
    } else if (item.kind === "sync-fail") {
      counts.syncFail++;
      const code = item.errorCode ?? "unknown";
      counts.errorCodes[code] = (counts.errorCodes[code] ?? 0) + 1;
      lastFailAtMs = item.atMs;
      consecutiveFailures++;
      latestErrorCode = code;
      latestErrorStatus = item.httpStatus;
    } else if (item.kind === "probe") {
      counts.probe++;
      lastProbeAtMs = item.atMs;
      if (item.clockSkewMs !== undefined) latestClockSkewMs = item.clockSkewMs;
      if (item.remoteState !== undefined) latestRemoteState = item.remoteState;
      if (item.versioning !== undefined) latestVersioning = item.versioning;
      if (item.capabilities !== undefined)
        latestCapabilities = { ...item.capabilities };
      if (item.errorCode !== undefined) {
        latestProbeStatus = "error";
        latestErrorCode = item.errorCode;
        latestErrorStatus = item.httpStatus;
      } else {
        latestProbeStatus = "ok";
      }
    } else if (item.kind === "conflict") {
      counts.conflict += item.conflictCount ?? 1;
    }
  }

  const summary: DiagnosticSummaryRollup = {
    consecutiveFailures,
    ...(lastOkAtMs !== undefined ? { lastOkAtMs } : {}),
    ...(lastFailAtMs !== undefined ? { lastFailAtMs } : {}),
    ...(lastProbeAtMs !== undefined ? { lastProbeAtMs } : {}),
    ...(durationCount > 0
      ? { avgDurationMs: Math.round(durationSum / durationCount) }
      : {}),
    ...(latestClockSkewMs !== undefined ? { latestClockSkewMs } : {}),
    ...(latestRemoteState !== undefined ? { latestRemoteState } : {}),
    ...(latestVersioning !== undefined ? { latestVersioning } : {}),
    ...(latestCapabilities !== undefined ? { latestCapabilities } : {}),
    ...(latestProbeStatus !== undefined ? { latestProbeStatus } : {}),
    ...(latestErrorCode !== undefined ? { latestErrorCode } : {}),
    ...(latestErrorStatus !== undefined ? { latestErrorStatus } : {}),
  };

  const appVersion = sanitizeAppVersion(meta.appVersion);
  const vaultMode =
    meta.vaultMode && VALID_VAULT_MODES.has(meta.vaultMode)
      ? meta.vaultMode
      : undefined;

  return {
    schema: "wugan-diag-v1",
    exportedAtMs: Math.trunc(meta.nowMs ?? Date.now()),
    platform: meta.platform,
    ...(meta.provider ? { provider: meta.provider } : {}),
    ...(appVersion ? { appVersion } : {}),
    ...(vaultMode ? { vaultMode } : {}),
    summary,
    counts,
    recent,
  };
}

function fmtTimeIso(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return "无";
  try {
    return new Date(ms).toISOString();
  } catch {
    return "无";
  }
}

// 2. 生成可直接粘贴反馈的纯文本脱敏摘要（严禁包含任何路径、哈希、凭据或地址）
export function formatDiagnosticText(report: DiagnosticSummaryExport): string {
  const lines: string[] = [
    `无感同步匿名诊断摘要 (${report.schema})`,
    `导出时间: ${fmtTimeIso(report.exportedAtMs)}`,
    `环境: ${report.platform}${report.provider ? ` / ${report.provider}` : ""}${report.appVersion ? ` / v${report.appVersion}` : ""}${report.vaultMode ? ` / 协议:${report.vaultMode}` : ""}`,
    `统计: 共 ${report.counts.total} 条 | 成功 ${report.counts.syncOk} | 失败 ${report.counts.syncFail} | 预检 ${report.counts.probe} | 冲突 ${report.counts.conflict} | 推送 ${report.counts.pushed} | 拉取 ${report.counts.pulled}`,
    `健康: 连续失败 ${report.summary.consecutiveFailures} | 最近成功 ${fmtTimeIso(report.summary.lastOkAtMs)} | 最近失败 ${fmtTimeIso(report.summary.lastFailAtMs)}${report.summary.avgDurationMs !== undefined ? ` | 平均耗时 ${report.summary.avgDurationMs}ms` : ""}`,
  ];
  if (
    report.summary.latestProbeStatus !== undefined ||
    report.summary.latestRemoteState !== undefined ||
    report.summary.latestVersioning !== undefined ||
    report.summary.latestClockSkewMs !== undefined ||
    report.summary.latestCapabilities !== undefined
  ) {
    const caps = report.summary.latestCapabilities;
    const capText = caps
      ? `list=${caps.list}, head=${caps.head}, putIfMatch=${caps.putIfMatch ? "yes" : "no"}, appendObject=${caps.appendObject ? "yes" : "no"}${caps.versioning ? `, versioning=${caps.versioning}` : ""}`
      : "无";
    const skewText =
      report.summary.latestClockSkewMs !== undefined
        ? `${Math.round(report.summary.latestClockSkewMs / 1000)}s`
        : "未知";
    lines.push(
      `最近预检: 结果=${report.summary.latestProbeStatus === "ok" ? "通过" : report.summary.latestProbeStatus === "error" ? "异常" : "未知"} | 状态=${report.summary.latestRemoteState ?? "未知"} | 版本控制=${report.summary.latestVersioning ?? "未知"} | 时钟偏差=${skewText} | 能力: ${capText}`
    );
  }
  if (report.summary.latestErrorCode !== undefined) {
    lines.push(
      `最近错误: ${report.summary.latestErrorCode}${report.summary.latestErrorStatus !== undefined ? ` (HTTP ${report.summary.latestErrorStatus})` : ""}`
    );
  }
  const errorEntries = Object.entries(report.counts.errorCodes).sort(
    (a, b) => b[1] - a[1]
  );
  if (errorEntries.length) {
    lines.push(
      `错误码分布: ${errorEntries.map(([code, n]) => `${code}×${n}`).join(", ")}`
    );
  }
  lines.push(
    "隐私说明: 不含文件名、路径、路径哈希、凭据、服务地址或设备/仓库 ID。"
  );
  return lines.join("\n");
}

// 3. 导出前安全自检：拦截 URL、64 位十六进制哈希、Windows 绝对路径、常见 AK/SK、认证头与敏感键名
export function findDiagnosticLeaks(text: string): string[] {
  const hits: string[] = [];
  if (/https?:\/\//i.test(text)) hits.push("url");
  if (/\b[0-9a-f]{64}\b/i.test(text)) hits.push("sha256-hex");
  if (/[A-Za-z]:\\/.test(text)) hits.push("windows-path");
  if (/\b(?:AKIA|LTAI|ASIA)[0-9A-Z]{12,}\b/.test(text)) hits.push("access-key");
  if (/\b(?:Bearer|Basic)\s+[A-Za-z0-9+/=._-]{8,}/i.test(text))
    hits.push("auth-header");
  if (
    /"(?:vaultId|deviceId|endpoint|accessKeyId|secretAccessKey|password)"\s*:/i.test(
      text
    )
  )
    hits.push("sensitive-key");
  return hits;
}
