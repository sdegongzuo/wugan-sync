import type {
  Commit,
  ConflictEntry,
  ConflictVersion,
  Op,
} from "../core/schema";
import { type Seen, versionCovered } from "../core/vector";
import type { AdmissionState } from "./admission";
import { applyCommit } from "./apply";
import { conflictId } from "./conflicts";
import type { SyncEngine } from "./engine";
import { type EpochTreeFile, loadEpochTreeAtFrontier } from "./epoch-root";
import { sameLogicalRow } from "./logical-reduce";
import { paths } from "./protocol";

type VersionGroup = { path: string; versions: EpochTreeFile[] };

// 21-1 增量中删除者未覆盖已消费前沿时，单行 lastCommit 无法证明没有其他存活写入。
export async function planSurvivors(
  engine: SyncEngine,
  ordered: Commit[],
  folded: Map<Commit, Op[]>,
  seen: Seen,
  admissionState: AdmissionState,
  signal?: AbortSignal
) {
  const candidates = new Map<string, Commit>();
  const touched = new Map<string, Commit>();
  const cursor = { ...seen };
  const tracked = new Set(
    [...engine.state.conflicts.values()]
      .filter((x) => x.mode === "converged")
      .map((x) => x.path)
  );
  for (const c of ordered) {
    const concurrent = Object.entries(cursor).some(
      ([id, n]) => n > 0 && !versionCovered(c, id, n)
    );
    cursor[c.deviceId] = c.seq;
    for (const op of c.ops)
      for (const path of paths(op))
        if (concurrent || touched.has(path) || tracked.has(path))
          touched.set(path, c);
    if (!concurrent) continue;
    for (const op of c.ops)
      if (op.kind !== "put")
        candidates.set(op.kind === "rename" ? op.from : op.path, c);
  }
  const restorations = new Map<Commit, EpochTreeFile[]>();
  const conflicts = new Map<Commit, VersionGroup[]>();
  if (!touched.size) return { restorations, conflicts };
  const { remote, state, session } = engine;
  const tree = await loadEpochTreeAtFrontier({
    remote,
    state,
    session,
    signal,
    admissionState,
    allowFrozen: true,
  });
  for (const [path, c] of touched) {
    const versions = tree.livePuts.get(path) ?? [];
    if (!versions.length && tree.unresolvedConcurrentPaths.includes(path))
      continue;
    const groups = conflicts.get(c) ?? [];
    groups.push({ path, versions });
    conflicts.set(c, groups);
  }
  const protectedSources = new Set<string>();
  for (const [path, c] of candidates) {
    const winner = tree.files.get(path);
    if (
      !winner ||
      (seen[winner.lastCommit.deviceId] ?? 0) < winner.lastCommit.seq
    )
      continue;
    const rows = restorations.get(c) ?? [];
    rows.push(winner);
    restorations.set(c, rows);
    protectedSources.add(path);
  }
  if (protectedSources.size)
    for (const [commit, ops] of folded) {
      const next: Op[] = [];
      for (const op of ops) {
        if (op.kind === "delete" && protectedSources.has(op.path)) continue;
        if (op.kind === "rename" && protectedSources.has(op.from)) {
          const blob = op.baseBlob ?? state.files.get(op.from)?.blob;
          if (!blob) throw Error("重命名缺少已认证的源版本");
          next.push({
            kind: "put",
            path: op.to,
            blob,
            mtimeMs: tree.files.get(op.to)?.mtimeMs ?? commit.createdAtMs,
          });
        } else next.push(op);
      }
      folded.set(commit, next);
    }
  return { restorations, conflicts };
}

// 21-2 存活行沿用原作者和版本；物化结果、缺盘凭据、已覆盖的冲突与触发提交的 seen 一次落账。
export async function applySurvivors(
  engine: SyncEngine,
  rows: EpochTreeFile[],
  applied: Awaited<ReturnType<typeof applyCommit>>,
  held: Set<string>,
  signal?: AbortSignal
) {
  const { state } = engine;
  const scope = {
    skipped: applied.scopeSkipped ?? (await state.getScopeSkipped()),
    attachments: applied.attachmentState ?? (await state.getAttachmentState()),
  };
  for (const row of rows) {
    const { path, blob, mtimeMs, lastCommit } = row;
    const prior = state.files.get(path);
    if (!sameLogicalRow(prior, row)) {
      if (held.has(path)) applied.files.push(row);
      else {
        const part = await applyCommit(
          engine,
          {
            formatVersion: 1,
            vaultId: engine.session.vaultId,
            deviceId: lastCommit.deviceId,
            seq: lastCommit.seq,
            createdAtMs: lastCommit.createdAtMs ?? mtimeMs,
            seen: {},
            ops: [
              {
                kind: "put",
                path,
                blob,
                mtimeMs,
                ...(prior ? { baseBlob: prior.blob } : {}),
              },
            ],
          },
          signal,
          undefined,
          scope
        );
        if (part.scopeSkipped)
          applied.scopeSkipped = scope.skipped = part.scopeSkipped;
        if (part.attachmentState)
          applied.attachmentState = scope.attachments = part.attachmentState;
        applied.files.push(...part.files);
        applied.pending.push(...part.pending);
        applied.changes.push(...part.changes);
        applied.conflicts.push(...part.conflicts);
        applied.removeConflicts.push(...part.removeConflicts);
        applied.merged.push(...part.merged);
      }
    }
  }
}

// 21-3 同内容快路径和按需缺盘也要保留可操作的并发版本，不能只依赖磁盘冲突检测。
export async function reconcileLiveVersions(
  engine: SyncEngine,
  groups: VersionGroup[],
  applied: Awaited<ReturnType<typeof applyCommit>>,
  held: Set<string>
) {
  const version = (row: EpochTreeFile) => ({
    ...row.lastCommit,
    createdAtMs: row.lastCommit.createdAtMs ?? row.mtimeMs,
    blob: row.blob,
    plainSize: row.blob.plainSize,
    plainSha256: row.blob.plainSha256,
  });
  const pending = await engine.state.getResolution();
  for (const { path, versions: group } of groups) {
    if (
      pending?.path === path ||
      held.has(path) ||
      applied.conflicts.some((x) => x.path === path && x.mode === "local-held")
    )
      continue;
    // 22-1 仅对有明确因果身份的普通版本冲突作集合对账，保留本地保全和人工授权。
    const live = (v: ConflictVersion) =>
      group.some(
        (row) =>
          row.lastCommit.deviceId === v.deviceId &&
          row.lastCommit.seq === v.seq &&
          row.blob.plainSha256 === v.plainSha256
      );
    const obsolete = (x: ConflictEntry) =>
      x.path === path &&
      x.mode === "converged" &&
      x.kind === "edit" &&
      x.current.seq !== undefined &&
      x.other.seq !== undefined &&
      (group.length < 2 || !live(x.current) || !live(x.other));
    applied.conflicts = applied.conflicts.filter((x) => !obsolete(x));
    for (const x of engine.state.conflicts.values()) {
      if (
        obsolete(x) &&
        !applied.conflicts.some((n) => n.id === x.id) &&
        !applied.removeConflicts.includes(x.id)
      )
        applied.removeConflicts.push(x.id);
    }
    if (group.length < 2) continue;
    const current =
      applied.files.find((f) => f.path === path) ??
      engine.state.files.get(path);
    if (!current || !group.some((v) => sameLogicalRow(v, current))) continue;
    for (const other of group) {
      if (sameLogicalRow(other, current)) continue;
      const id = conflictId(path, other.lastCommit.deviceId, "edit");
      if (applied.conflicts.some((x) => x.id === id)) continue;
      const prior = engine.state.conflicts.get(id);
      if (
        prior &&
        !applied.removeConflicts.includes(id) &&
        prior.current.deviceId === current.lastCommit.deviceId &&
        prior.current.seq === current.lastCommit.seq &&
        prior.other.seq === other.lastCommit.seq
      )
        continue;
      applied.removeConflicts = applied.removeConflicts.filter(
        (old) => old !== id
      );
      applied.conflicts.push({
        id,
        path,
        kind: "edit",
        mode: "converged",
        current: version(current),
        other: version(other),
        detectedAtMs: Date.now(),
      });
    }
  }
}
