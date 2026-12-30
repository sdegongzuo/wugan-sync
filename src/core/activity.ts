export type SyncActivityDirection = "push" | "pull";
export type SyncActivityAction = "create" | "update" | "rename" | "delete";

export interface SyncActivityChange {
  direction: SyncActivityDirection;
  action: SyncActivityAction;
  path: string;
  from?: string;
}

export type ActivityLevel = "info" | "warn" | "error";

export interface ActivityEntry {
  atMs: number;
  level: ActivityLevel;
  summary: string;
  detail?: string;
  paths?: string[];
  changes?: SyncActivityChange[];
  omittedChanges?: number;
}

export const ACTIVITY_LOG_LIMIT = 100;
export const ACTIVITY_CHANGES_LIMIT = 50;
export const ACTIVITY_PATHS_LIMIT = 50;

export function compactActivityChanges(
  changes: SyncActivityChange[]
): SyncActivityChange[] {
  const out: SyncActivityChange[] = [];
  for (const item of changes) {
    if (item.action === "rename") {
      out.push({ ...item });
      continue;
    }
    const idx = out.findIndex(
      (prev) =>
        prev.direction === item.direction &&
        prev.action !== "rename" &&
        prev.path === item.path
    );
    if (idx < 0) {
      out.push({ ...item });
      continue;
    }
    const prev = out[idx];
    if (item.action === "update" && prev.action === "create") continue;
    if (item.action === "update" && prev.action === "update") continue;
    out.splice(idx, 1);
    out.push({ ...item });
  }
  return out;
}

export function trimActivityEntry(entry: ActivityEntry): ActivityEntry {
  const next: ActivityEntry = {
    atMs: entry.atMs,
    level: entry.level,
    summary: entry.summary,
  };
  if (entry.detail) next.detail = entry.detail;
  if (entry.paths?.length)
    next.paths = entry.paths.slice(0, ACTIVITY_PATHS_LIMIT);
  if (entry.changes?.length) {
    const kept = entry.changes.slice(0, ACTIVITY_CHANGES_LIMIT);
    const omitted =
      (entry.omittedChanges ?? 0) +
      Math.max(0, entry.changes.length - kept.length);
    next.changes = kept;
    if (omitted > 0) next.omittedChanges = omitted;
  } else if (entry.omittedChanges && entry.omittedChanges > 0) {
    next.omittedChanges = entry.omittedChanges;
  }
  return next;
}

function parseChange(raw: unknown): SyncActivityChange | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  if (r.direction !== "push" && r.direction !== "pull") return undefined;
  if (
    r.action !== "create" &&
    r.action !== "update" &&
    r.action !== "rename" &&
    r.action !== "delete"
  )
    return undefined;
  if (typeof r.path !== "string" || !r.path) return undefined;
  if (r.from !== undefined && (typeof r.from !== "string" || !r.from))
    return undefined;
  return r.from
    ? { direction: r.direction, action: r.action, path: r.path, from: r.from }
    : { direction: r.direction, action: r.action, path: r.path };
}

export function parseActivityLog(
  raw: unknown,
  limit = ACTIVITY_LOG_LIMIT
): ActivityEntry[] {
  if (!Array.isArray(raw)) return [];
  const items: ActivityEntry[] = [];
  for (const row of raw) {
    if (typeof row !== "object" || row === null) continue;
    const r = row as Record<string, unknown>;
    if (typeof r.atMs !== "number" || !Number.isFinite(r.atMs)) continue;
    if (r.level !== "info" && r.level !== "warn" && r.level !== "error")
      continue;
    if (typeof r.summary !== "string" || !r.summary) continue;
    const entry: ActivityEntry = {
      atMs: r.atMs,
      level: r.level,
      summary: r.summary,
    };
    if (typeof r.detail === "string" && r.detail) entry.detail = r.detail;
    if (Array.isArray(r.paths)) {
      const paths = r.paths.filter(
        (p): p is string => typeof p === "string" && p.length > 0
      );
      if (paths.length) entry.paths = paths;
    }
    if (Array.isArray(r.changes)) {
      const changes = r.changes
        .map(parseChange)
        .filter((item): item is SyncActivityChange => item !== undefined);
      if (changes.length) entry.changes = changes;
    }
    if (
      typeof r.omittedChanges === "number" &&
      Number.isInteger(r.omittedChanges) &&
      r.omittedChanges > 0
    )
      entry.omittedChanges = r.omittedChanges;
    items.push(trimActivityEntry(entry));
  }
  return items.length > limit ? items.slice(items.length - limit) : items;
}
