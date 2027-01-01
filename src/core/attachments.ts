import { normalizeSyncPath } from "./path";

export type AttachmentEntryStatus = "evicted" | "cloud-only";

export type LocalAttachmentStatus =
  "pending" | "synced" | "not-downloaded" | "evicted" | "pinned" | "deleted";

export interface AttachmentEntry {
  status: AttachmentEntryStatus;
  removalPending?: true;
  plainSha256: string;
  plainSize: number;
  updatedAtMs: number;
}

export interface AttachmentState {
  entries: Record<string, AttachmentEntry>;
  pinnedFiles: string[];
  pinnedFolders: string[];
}

export function emptyAttachmentState(): AttachmentState {
  return { entries: {}, pinnedFiles: [], pinnedFolders: [] };
}

export function normalizeAttachmentFolder(folder: string): string {
  const cleaned = folder
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^\/+|\/+$/g, "");
  if (!cleaned) return "";
  return normalizeSyncPath(cleaned).foldPath;
}

export function normalizeAttachmentState(raw: unknown): AttachmentState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return emptyAttachmentState();
  const obj = raw as Record<string, unknown>;
  const entries: Record<string, AttachmentEntry> = {};
  if (
    obj.entries &&
    typeof obj.entries === "object" &&
    !Array.isArray(obj.entries)
  ) {
    for (const [rawPath, val] of Object.entries(
      obj.entries as Record<string, unknown>
    )) {
      if (!val || typeof val !== "object" || Array.isArray(val)) continue;
      const rec = val as Record<string, unknown>;
      if (rec.status !== "evicted" && rec.status !== "cloud-only") continue;
      if (
        typeof rec.plainSha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(rec.plainSha256)
      )
        continue;
      if (
        typeof rec.plainSize !== "number" ||
        !Number.isSafeInteger(rec.plainSize) ||
        rec.plainSize < 0
      )
        continue;
      const updatedAtMs =
        typeof rec.updatedAtMs === "number" && Number.isFinite(rec.updatedAtMs)
          ? rec.updatedAtMs
          : 0;
      try {
        const path = normalizeSyncPath(rawPath).path;
        entries[path] = {
          status: rec.status,
          ...(rec.status === "evicted" && rec.removalPending === true
            ? { removalPending: true as const }
            : {}),
          plainSha256: rec.plainSha256,
          plainSize: rec.plainSize,
          updatedAtMs,
        };
      } catch {}
    }
  }
  const pinnedFiles = Array.isArray(obj.pinnedFiles)
    ? [
        ...new Set(
          obj.pinnedFiles
            .filter((item): item is string => typeof item === "string")
            .flatMap((item) => {
              try {
                return [normalizeSyncPath(item).foldPath];
              } catch {
                return [];
              }
            })
        ),
      ].sort()
    : [];
  const pinnedFolders = Array.isArray(obj.pinnedFolders)
    ? [
        ...new Set(
          obj.pinnedFolders
            .filter((item): item is string => typeof item === "string")
            .flatMap((item) => {
              try {
                const fold = normalizeAttachmentFolder(item);
                return fold ? [fold] : [];
              } catch {
                return [];
              }
            })
        ),
      ].sort()
    : [];
  return { entries, pinnedFiles, pinnedFolders };
}

export function isAttachmentStateEmpty(state: AttachmentState): boolean {
  return (
    Object.keys(state.entries).length === 0 &&
    state.pinnedFiles.length === 0 &&
    state.pinnedFolders.length === 0
  );
}

export function cloneAttachmentState(state: AttachmentState): AttachmentState {
  const entries: Record<string, AttachmentEntry> = {};
  for (const [k, v] of Object.entries(state.entries)) entries[k] = { ...v };
  return {
    entries,
    pinnedFiles: [...state.pinnedFiles],
    pinnedFolders: [...state.pinnedFolders],
  };
}

export function pathMatchesFolder(
  foldPath: string,
  folderFold: string
): boolean {
  if (!folderFold) return false;
  return foldPath === folderFold || foldPath.startsWith(`${folderFold}/`);
}

export function isAttachmentFilePinned(
  state: AttachmentState,
  path: string
): boolean {
  let foldPath: string;
  try {
    foldPath = normalizeSyncPath(path).foldPath;
  } catch {
    return false;
  }
  if (state.pinnedFiles.includes(foldPath)) return true;
  return state.pinnedFolders.some((dir) => pathMatchesFolder(foldPath, dir));
}

export function isAttachmentFolderPinned(
  state: AttachmentState,
  folder: string
): boolean {
  try {
    const fold = normalizeAttachmentFolder(folder);
    return !!fold && state.pinnedFolders.includes(fold);
  } catch {
    return false;
  }
}

export function isAttachmentExactFilePinned(
  state: AttachmentState,
  path: string
): boolean {
  try {
    const foldPath = normalizeSyncPath(path).foldPath;
    return state.pinnedFiles.includes(foldPath);
  } catch {
    return false;
  }
}

export function absenceReason(
  blob: { plainSha256: string; plainSize: number },
  skip: { kind?: string } | undefined,
  entry: AttachmentEntry | undefined,
  ignored: boolean,
  oversized: boolean
) {
  if (skip?.kind !== "put" && skip?.kind !== "rename-target") return null;
  if (ignored) return "ignored";
  if (
    !entry ||
    entry.plainSha256 !== blob.plainSha256 ||
    entry.plainSize !== blob.plainSize
  )
    return null;
  if (entry.status === "evicted") return "evicted";
  return oversized ? "cloud-only" : null;
}

export function deriveAttachmentStatus(input: {
  path: string;
  localExists: boolean;
  tracked: boolean;
  state: AttachmentState;
  scopeSkipped?: boolean;
  exceedsLimit?: boolean;
}): LocalAttachmentStatus {
  const entry = input.state.entries[input.path];
  if (input.localExists) {
    if (entry || input.scopeSkipped) return "pending";
    return isAttachmentFilePinned(input.state, input.path)
      ? "pinned"
      : "synced";
  }
  if (!input.tracked) return "deleted";
  if (entry?.status === "evicted") return "evicted";
  if (entry?.status === "cloud-only") return "not-downloaded";
  if (input.scopeSkipped && input.exceedsLimit) return "not-downloaded";
  if (input.exceedsLimit) return "not-downloaded";
  return "deleted";
}

export const ATTACHMENT_STATUS_LABEL: Record<LocalAttachmentStatus, string> = {
  pending: "待核对本地内容",
  synced: "已同步",
  "not-downloaded": "尚未下载",
  evicted: "已释放本地空间",
  pinned: "已离线保留",
  deleted: "主动删除",
};

export function cleanLinkTarget(raw: string): string {
  let text = raw.trim();
  const pipe = text.indexOf("|");
  if (pipe >= 0) text = text.slice(0, pipe);
  const hash = text.indexOf("#");
  if (hash >= 0) text = text.slice(0, hash);
  text = text.trim();
  if (text.startsWith("./")) text = text.slice(2);
  try {
    text = decodeURIComponent(text);
  } catch {}
  return text.replace(/\\/g, "/").replace(/^\/+/, "").trim();
}

export function resolveCloudAttachmentLink(
  candidates: Iterable<string>,
  rawLink: string,
  sourcePath = ""
): string | undefined {
  const target = cleanLinkTarget(rawLink);
  if (!target) return undefined;
  let foldTarget: string;
  try {
    foldTarget = normalizeSyncPath(target).foldPath;
  } catch {
    return undefined;
  }
  const sourceDir = (() => {
    try {
      const normalized = normalizeSyncPath(sourcePath).foldPath;
      const slash = normalized.lastIndexOf("/");
      return slash >= 0 ? normalized.slice(0, slash) : "";
    } catch {
      return "";
    }
  })();
  let exact: string | undefined;
  const suffixMatches: string[] = [];
  const baseMatches: string[] = [];
  const isBareName = !foldTarget.includes("/");
  for (const path of candidates) {
    let fold: string;
    try {
      fold = normalizeSyncPath(path).foldPath;
    } catch {
      continue;
    }
    if (fold === foldTarget) {
      exact = path;
      break;
    }
    if (fold.endsWith(`/${foldTarget}`)) suffixMatches.push(path);
    if (isBareName) {
      const slash = fold.lastIndexOf("/");
      const base = slash >= 0 ? fold.slice(slash + 1) : fold;
      if (base === foldTarget) baseMatches.push(path);
    }
  }
  if (exact) return exact;
  const pickBest = (list: string[]) => {
    if (!list.length) return undefined;
    if (list.length === 1) return list[0];
    if (sourceDir) {
      const sibling = list.find((p) => {
        const f = normalizeSyncPath(p).foldPath;
        return f === `${sourceDir}/${foldTarget}`;
      });
      if (sibling) return sibling;
    }
    return [...list].sort((a, b) => a.length - b.length || (a < b ? -1 : 1))[0];
  };
  return pickBest(baseMatches) ?? pickBest(suffixMatches);
}

export function isAttachmentPath(path: string): boolean {
  const lower = path.toLowerCase();
  return !lower.endsWith(".md") && !lower.endsWith(".markdown");
}

export function buildAttachmentFolderPrefix(path: string): string {
  const normalized = normalizeSyncPath(path).path;
  const slash = normalized.lastIndexOf("/");
  return slash >= 0 ? normalized.slice(0, slash) : "";
}
