export type DiagnosticEventKind =
  "sync-ok" | "sync-fail" | "probe" | "conflict";
export type DiagnosticProvider = "s3" | "r2" | "oss" | "webdav";
export type DiagnosticPlatform = "desktop" | "mobile";
export type DiagnosticRemoteState = "empty" | "existing" | "unrelated";
export type DiagnosticVersioning =
  "enabled" | "suspended" | "disabled" | "unknown";

export interface DiagnosticEvent {
  atMs: number;
  kind: DiagnosticEventKind;
  provider?: DiagnosticProvider;
  platform?: DiagnosticPlatform;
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
}

export interface DiagnosticSummaryExport {
  schema: "wugan-diag-v1";
  exportedAtMs: number;
  platform: DiagnosticPlatform;
  provider?: DiagnosticProvider;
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
const VALID_PROVIDERS = new Set<string>(["s3", "r2", "oss", "webdav"]);
const VALID_PLATFORMS = new Set<string>(["desktop", "mobile"]);
const VALID_REMOTE_STATES = new Set<string>(["empty", "existing", "unrelated"]);
const VALID_VERSIONING = new Set<string>([
  "enabled",
  "suspended",
  "disabled",
  "unknown",
]);
const SAFE_ERROR_CODE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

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
  if (typeof r.provider === "string" && VALID_PROVIDERS.has(r.provider))
    event.provider = r.provider as DiagnosticProvider;
  if (typeof r.platform === "string" && VALID_PLATFORMS.has(r.platform))
    event.platform = r.platform as DiagnosticPlatform;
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
  if (
    typeof r.errorCode === "string" &&
    SAFE_ERROR_CODE.test(r.errorCode) &&
    !r.errorCode.includes("http")
  )
    event.errorCode = r.errorCode;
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
  for (const item of recent) {
    if (item.kind === "sync-ok") {
      counts.syncOk++;
      counts.pushed += item.pushed ?? 0;
      counts.pulled += item.pulled ?? 0;
    } else if (item.kind === "sync-fail") {
      counts.syncFail++;
      const code = item.errorCode ?? "unknown";
      counts.errorCodes[code] = (counts.errorCodes[code] ?? 0) + 1;
    } else if (item.kind === "probe") {
      counts.probe++;
    } else if (item.kind === "conflict") {
      counts.conflict += item.conflictCount ?? 1;
    }
  }
  return {
    schema: "wugan-diag-v1",
    exportedAtMs: Math.trunc(meta.nowMs ?? Date.now()),
    platform: meta.platform,
    ...(meta.provider ? { provider: meta.provider } : {}),
    counts,
    recent,
  };
}
