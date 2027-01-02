import { absenceReason } from "../core/attachments";
import type {
  Commit,
  ConflictEntry,
  ConflictVersion,
  Op,
} from "../core/schema";
import { type Seen, versionCovered } from "../core/vector";
import { sha256 } from "../crypto/bytes";
import type { BlameCurRecord } from "../local/state-store";
import type { AdmissionState } from "./admission";
import { applyCommit } from "./apply";
import { conflictId } from "./conflicts";
import type { Disk, SyncEngine } from "./engine";
import { type EpochTreeFile, loadEpochTreeAtFrontier } from "./epoch-root";
import type { FoldedOpOrigin } from "./fold";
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
  const destructive = new Set<string>();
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
    for (const op of c.ops)
      if (op.kind !== "put")
        destructive.add(op.kind === "rename" ? op.from : op.path);
  }
  const restorations = new Map<Commit, EpochTreeFile[]>();
  const conflicts = new Map<Commit, VersionGroup[]>();
  const blameMap = new Map<string, BlameCurRecord>();
  if (!touched.size) return { restorations, conflicts, blameMap };
  const { remote, state, session } = engine;
  const tree = await loadEpochTreeAtFrontier({
    remote,
    state,
    session,
    signal,
    admissionState,
    allowFrozen: true,
  });
  for (const [p, entry] of tree.blameMap) blameMap.set(p, entry);
  for (const [path, c] of touched) {
    const versions = tree.livePuts.get(path) ?? [];
    if (!versions.length && tree.unresolvedConcurrentPaths.includes(path))
      continue;
    const groups = conflicts.get(c) ?? [];
    groups.push({ path, versions });
    conflicts.set(c, groups);
  }
  const protectedSources = new Set<string>();
  const planned = new Set<string>();
  for (const [path, c] of touched) {
    const winner = tree.files.get(path);
    if (!winner) continue;
    const live = tree.livePuts.get(path);
    if (
      (live?.length === 1 && !tree.unresolvedConcurrentPaths.includes(path)) ||
      (live?.length && destructive.has(path))
    ) {
      planned.add(path);
    } else if (
      !destructive.has(path) ||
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
        if (op.kind === "put" && planned.has(op.path)) continue;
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
  return { restorations, conflicts, blameMap };
}

// 21-2 存活行沿用原作者和版本；物化结果、缺盘凭据、已覆盖的冲突与触发提交的 seen 一次落账。
export async function applySurvivors(
  engine: SyncEngine,
  rows: EpochTreeFile[],
  staged: Disk | undefined,
  applied: Awaited<ReturnType<typeof applyCommit>>,
  held: Set<string>,
  signal?: AbortSignal,
  blameMap?: ReadonlyMap<string, BlameCurRecord>
) {
  const { state } = engine;
  const scope = {
    exact: true,
    skipped: applied.scopeSkipped ?? (await state.getScopeSkipped()),
    caseAliases: applied.caseAliases ?? (await state.getCaseAliases()),
    attachments: applied.attachmentState ?? (await state.getAttachmentState()),
  };
  for (const row of rows) {
    const { path, blob, mtimeMs, lastCommit } = row;
    const prior = state.files.get(path);
    if (held.has(path)) {
      if (!sameLogicalRow(prior, row)) applied.files.push(row);
      continue;
    }
    const blameEntry = blameMap?.get(path);
    const hasExactBlame =
      !!blameEntry && blameEntry.blobSha256 === blob.plainSha256;
    const survivorOrigins = blameMap
      ? new Map<string, FoldedOpOrigin>([
          [
            path,
            {
              blobSha256: blob.plainSha256,
              ...(row.contentCommit
                ? { contentCommit: row.contentCommit }
                : hasExactBlame
                  ? { contentCommit: blameEntry.contentCommit }
                  : {}),
              ...(hasExactBlame ? { blame: blameEntry.blame } : {}),
            },
          ],
        ])
      : undefined;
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
      scope,
      staged,
      survivorOrigins
    );
    if (part.scopeSkipped)
      applied.scopeSkipped = scope.skipped = part.scopeSkipped;
    if (part.caseAliases)
      applied.caseAliases = scope.caseAliases = part.caseAliases;
    if (part.attachmentState)
      applied.attachmentState = scope.attachments = part.attachmentState;
    if (part.conflicts.some((x) => x.path === path && x.mode === "local-held"))
      applied.files.push(row);
    else applied.files.push(...part.files);
    applied.pending.push(...part.pending);
    applied.changes.push(...part.changes);
    applied.conflicts.push(...part.conflicts);
    if (part.conflictInlineBytes) {
      applied.conflictInlineBytes ??= {};
      for (const [id, bytes] of Object.entries(part.conflictInlineBytes))
        applied.conflictInlineBytes[id] = {
          ...applied.conflictInlineBytes[id],
          ...bytes,
        };
    }
    applied.removeConflicts.push(...part.removeConflicts);
    applied.merged.push(...part.merged);
    applied.dirtyPaths.push(...part.dirtyPaths);
    if (part.blameOps?.length) {
      applied.blameOps ??= [];
      applied.blameOps.push(...part.blameOps);
    }
  }
}

// 21-3 同内容快路径和按需缺盘也要保留可操作的并发版本，不能只依赖磁盘冲突检测。
export async function reconcileLiveVersions(
  engine: SyncEngine,
  groups: VersionGroup[],
  applied: Awaited<ReturnType<typeof applyCommit>>,
  held: Set<string>,
  staged?: Disk
) {
  const version = (row: EpochTreeFile) => ({
    ...row.lastCommit,
    createdAtMs: row.lastCommit.createdAtMs ?? row.mtimeMs,
    blob: row.blob,
    plainSize: row.blob.plainSize,
    plainSha256: row.blob.plainSha256,
  });
  const pending = await engine.state.getResolution();
  const skipped =
    applied.scopeSkipped ?? (await engine.state.getScopeSkipped());
  const caseAliases =
    applied.caseAliases ?? (await engine.state.getCaseAliases());
  const attachments =
    applied.attachmentState ?? (await engine.state.getAttachmentState());
  for (const { path, versions: group } of groups) {
    if (
      pending?.path === path ||
      held.has(path) ||
      applied.conflicts.some((x) => x.path === path && x.mode === "local-held")
    )
      continue;
    if (group.length === 1) {
      const winner = group[0];
      const current =
        applied.files.find((f) => f.path === path) ??
        engine.state.files.get(path);
      if (
        !sameLogicalRow(current, winner) ||
        applied.removeFiles.includes(path)
      )
        throw Error("认证存活版本未安装，拒绝推进同步进度");
      const disk = staged ?? engine.disk;
      const alias = caseAliases[path];
      if (alias) {
        if (
          held.has(alias.localPath) ||
          applied.conflicts.some(
            (x) => x.path === alias.localPath && x.mode === "local-held"
          ) ||
          disk.ignored?.(alias.localPath)
        )
          continue;
        if (!disk.read) throw Error("无法核对存活版本的本地内容");
        const copyActual = await disk.read(alias.localPath);
        if (!copyActual) continue;
        const copyDigest = await sha256(copyActual.data);
        if (copyDigest !== winner.blob.plainSha256) {
          applied.conflicts.push({
            id: conflictId(alias.localPath, winner.lastCommit.deviceId, "edit"),
            path: alias.localPath,
            kind: "edit",
            mode: "local-held",
            current: {
              deviceId: engine.deviceId,
              createdAtMs: copyActual.mtimeMs,
              plainSha256: copyDigest,
              plainSize: copyActual.data.length,
            },
            other: version(winner),
            detectedAtMs: Date.now(),
          });
        }
        continue;
      }
      const reason = absenceReason(
        winner.blob,
        skipped[path],
        attachments.entries[path],
        !!disk.ignored?.(path),
        !!disk.exceedsLimit?.(winner.blob.plainSize, path)
      );
      if (reason !== "ignored") {
        if (!disk.read) throw Error("无法核对存活版本的本地内容");
        const actual = await disk.read(path);
        if (!actual && !reason) {
          // 26-9 大小写碰撞会把落败路径暂存至目标副本并写入 pending rename，按目标副本摘要核验物化证明。
          const pendingRenames = [
            ...applied.pending,
            ...(await engine.state.pending()),
          ].filter(
            (p) =>
              p.op.kind === "rename" &&
              p.op.from === path &&
              (!p.op.baseBlob ||
                p.op.baseBlob.plainSha256 === winner.blob.plainSha256)
          );
          let proved = false;
          for (const pr of pendingRenames) {
            if (pr.op.kind !== "rename") continue;
            const moved = await disk.read(pr.op.to);
            if (
              moved &&
              (await sha256(moved.data)) === winner.blob.plainSha256
            ) {
              proved = true;
              break;
            }
          }
          if (!proved) throw Error("存活版本缺少物化证明");
          continue;
        }
        if (actual) {
          const digest = await sha256(actual.data);
          if (digest !== winner.blob.plainSha256) {
            applied.conflicts.push({
              id: conflictId(path, winner.lastCommit.deviceId, "edit"),
              path,
              kind: "edit",
              mode: "local-held",
              current: {
                deviceId: engine.deviceId,
                createdAtMs: actual.mtimeMs,
                plainSha256: digest,
                plainSize: actual.data.length,
              },
              other: version(winner),
              detectedAtMs: Date.now(),
            });
            continue;
          }
        }
      }
    }
    // 22-1 仅对有明确因果身份的普通版本冲突作集合对账，保留本地保全和人工授权。
    const live = (v: ConflictVersion) =>
      group.some(
        (row) =>
          row.lastCommit.deviceId === v.deviceId &&
          row.lastCommit.seq === v.seq &&
          row.blob.plainSha256 === v.plainSha256
      );
    const selected =
      applied.files.find((f) => f.path === path) ??
      engine.state.files.get(path);
    const obsolete = (x: ConflictEntry) =>
      x.path === path &&
      x.mode === "converged" &&
      x.kind === "edit" &&
      x.current.seq !== undefined &&
      x.other.seq !== undefined &&
      (group.length < 2 ||
        !live(x.current) ||
        !live(x.other) ||
        x.current.deviceId !== selected?.lastCommit.deviceId ||
        x.current.seq !== selected?.lastCommit.seq);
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
    const current = selected;
    if (!current || !group.some((v) => sameLogicalRow(v, current)))
      throw Error("本地行未匹配存活版本，拒绝推进同步进度");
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
