import { parse } from "valibot";
import {
  type CommitBlame,
  extractFileBlame,
  isBlameTextPath,
} from "../core/blame";
import { canonicalJson } from "../core/canonical";
import { type BlobRef, Commit } from "../core/schema";
import {
  type EpochRootRecord,
  EpochRootRecord as EpochRootRecordSchema,
} from "../core/schema-v2";
import { versionCovered } from "../core/vector";
import { unpackFile } from "../crypto/blob";
import { type Bytes, decode, sha256, utf8 } from "../crypto/bytes";
import { decodeMetadata, encodeMetadata } from "../crypto/envelope";
import { base64 } from "../crypto/keys";
import type { BlameCurRecord, StateStore } from "../local/state-store";
import type { RemoteStore } from "../remote/store";
import { checkAbort } from "../remote/store";
import { type AdmissionState, admitHashKey } from "./admission";
import { readAdmission } from "./admission-io";
import { applyCommit } from "./apply";
import {
  applyBlameOpsToL1,
  buildSnapshotBlameCurOps,
  clearBlameL1,
} from "./blame";
import type { SyncEngine } from "./engine";
import { commitKeyFor, rootRecordKeyFor } from "./epoch-ns";
import {
  type FoldFile,
  type FoldResult,
  foldCommitsWithOrigins,
  orderCommits,
} from "./fold";
import {
  applyCommitMeta,
  applyLogicalOps,
  type CommitRef,
  deleteApplies,
} from "./logical-reduce";
import { blobKey, readCommit, required } from "./protocol";
import {
  isFloorSnapshot,
  loadSnapshot,
  parseSnapshotWithGracefulBlame,
  type Snapshot,
  snapshotObjectKey,
  snapshotsRootFor,
} from "./snapshot-manager";
import type { VaultSession } from "./vault";

export class EpochTreeConflictError extends Error {
  readonly paths: string[];
  constructor(paths: string[]) {
    super(
      `密钥纪元构建树存在未收敛并发修改（${paths.slice(0, 5).join(", ")}${paths.length > 5 ? " 等" : ""}），已中止在激活前`
    );
    this.name = "EpochTreeConflictError";
    this.paths = paths;
  }
}

export function compareCodePoint(a: string, b: string): number {
  const aa = Array.from(a);
  const bb = Array.from(b);
  const n = Math.min(aa.length, bb.length);
  for (let i = 0; i < n; i++) {
    const ca = aa[i].codePointAt(0) ?? 0;
    const cb = bb[i].codePointAt(0) ?? 0;
    if (ca !== cb) return ca - cb;
  }
  return aa.length - bb.length;
}

export type EpochTreeFile = {
  path: string;
  blob: import("../core/schema").BlobRef;
  mtimeMs: number;
  lastCommit: CommitRef;
  contentCommit?: CommitRef;
};

// 27-1 从认证根/基线快照初始化精确 blame 映射，仅纳入与存活文件 plainSha256 绑定的条目。
export function initEpochBlameMap(
  files: readonly EpochTreeFile[],
  blame?: CommitBlame
): Map<string, BlameCurRecord> {
  const map = new Map<string, BlameCurRecord>();
  if (!blame) return map;
  for (const f of files) {
    if (!isBlameTextPath(f.path)) continue;
    const compact = extractFileBlame(blame, f.path);
    if (!compact) continue;
    const cc = f.contentCommit
      ? { ...f.contentCommit }
      : { ...f.lastCommit, path: f.path };
    map.set(f.path, {
      blobSha256: f.blob.plainSha256,
      contentCommit: { ...cc, ...(cc.path ? {} : { path: f.path }) },
      blame: compact,
    });
  }
  return map;
}

// 27-2 与 foldCommitsWithOrigins 严格同源地应用折叠后的正文、contentCommit 与精确 blameMap，
// 确保并发 put/rename 下正文与归属共用唯一因果源。
function applyFoldedTree(args: {
  ordered: readonly Commit[];
  foldedResult: FoldResult;
  baseRows: Map<string, EpochTreeFile>;
  baseBlame?: ReadonlyMap<string, BlameCurRecord>;
  trackLivePuts?: boolean;
}): {
  files: Map<string, EpochTreeFile>;
  blameMap: Map<string, BlameCurRecord>;
  livePuts: Map<string, EpochTreeFile[]>;
  survivingPuts: Map<string, Map<string, BlobRef>>;
} {
  const { ordered, foldedResult, baseRows } = args;
  const blameMap = new Map<string, BlameCurRecord>();
  if (args.baseBlame) {
    for (const [p, entry] of args.baseBlame) {
      const row = baseRows.get(p);
      if (row && row.blob.plainSha256 === entry.blobSha256) {
        blameMap.set(p, {
          blobSha256: entry.blobSha256,
          contentCommit: { ...entry.contentCommit },
          blame: entry.blame,
        });
      }
    }
  }
  const livePuts = new Map<string, EpochTreeFile[]>();
  const survivingPuts = new Map<string, Map<string, BlobRef>>();
  for (const c of ordered) {
    const ops = foldedResult.folded.get(c) ?? [];
    const origins = foldedResult.origins.get(c) ?? [];
    const meta = applyCommitMeta(c);
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      const origin = origins[i];
      if (args.trackLivePuts && op.kind === "put") {
        const versions = livePuts.get(op.path) ?? [];
        versions.push({
          path: op.path,
          blob: op.blob,
          mtimeMs: op.mtimeMs,
          lastCommit: {
            deviceId: c.deviceId,
            seq: c.seq,
            createdAtMs: c.createdAtMs,
          },
        });
        livePuts.set(op.path, versions);
        const m = survivingPuts.get(op.path) ?? new Map<string, BlobRef>();
        m.set(
          op.blob.kind === "single" ? op.blob.blobId : op.blob.manifestBlobId,
          op.blob
        );
        survivingPuts.set(op.path, m);
      }
      if (op.kind === "put") {
        applyLogicalOps(baseRows, meta, [op], (r) => r);
        const row = baseRows.get(op.path);
        if (row && origin && origin.blobSha256 === op.blob.plainSha256) {
          if (origin.contentCommit) {
            row.contentCommit = { ...origin.contentCommit };
          } else {
            delete row.contentCommit;
          }
          if (
            isBlameTextPath(op.path) &&
            origin.blame &&
            origin.contentCommit
          ) {
            blameMap.set(op.path, {
              blobSha256: op.blob.plainSha256,
              contentCommit: { ...origin.contentCommit },
              blame: origin.blame,
            });
          } else {
            blameMap.delete(op.path);
          }
        } else {
          if (row) delete row.contentCommit;
          blameMap.delete(op.path);
        }
      } else if (op.kind === "delete") {
        if (deleteApplies(baseRows.get(op.path), op.baseBlob, meta)) {
          blameMap.delete(op.path);
        }
        applyLogicalOps(baseRows, meta, [op], (r) => r);
      } else {
        blameMap.delete(op.from);
        applyLogicalOps(baseRows, meta, [op], (r) => r);
        const row = baseRows.get(op.to);
        if (row && origin && origin.blobSha256 === row.blob.plainSha256) {
          if (origin.contentCommit) {
            row.contentCommit = { ...origin.contentCommit };
          } else {
            delete row.contentCommit;
          }
          if (isBlameTextPath(op.to) && origin.blame && origin.contentCommit) {
            blameMap.set(op.to, {
              blobSha256: row.blob.plainSha256,
              contentCommit: { ...origin.contentCommit },
              blame: origin.blame,
            });
          } else {
            blameMap.delete(op.to);
          }
        } else {
          if (row) delete row.contentCommit;
          blameMap.delete(op.to);
        }
      }
    }
  }
  return { files: baseRows, blameMap, livePuts, survivingPuts };
}

export async function computeFilesManifestSha256(
  rows: readonly Pick<EpochTreeFile, "path" | "blob" | "mtimeMs">[]
): Promise<string> {
  const sorted = [...rows].sort((a, b) => compareCodePoint(a.path, b.path));
  const arr = sorted.map((r) => [
    r.path,
    r.blob.plainSha256,
    r.blob.plainSize,
    r.mtimeMs,
  ]);
  return sha256(utf8(canonicalJson(arr)));
}

function rootTagPayload(
  rootWithoutTag: Omit<EpochRootRecord, "authTag">
): Bytes {
  return utf8(canonicalJson(rootWithoutTag));
}

export async function computeRootAuthTag(
  authKey: CryptoKey,
  rootWithoutTag: Omit<EpochRootRecord, "authTag">
): Promise<string> {
  const sig = await crypto.subtle.sign(
    "HMAC",
    authKey,
    rootTagPayload(rootWithoutTag)
  );
  return base64(new Uint8Array(sig));
}

export async function verifyRootAuthTag(
  authKey: CryptoKey,
  root: EpochRootRecord
): Promise<void> {
  const { authTag: _tag, ...rest } = root;
  const expect = await computeRootAuthTag(authKey, rest);
  if (expect !== root.authTag) throw new Error("root.json authTag 校验失败");
}

export function serializeRootRecord(root: EpochRootRecord): Bytes {
  return utf8(canonicalJson(parse(EpochRootRecordSchema, root)));
}

export async function freezeProof(state: AdmissionState) {
  const freeze = state.activeFreeze;
  if (!freeze || !state.frozenCommitHashes || !state.frozenFrontier)
    throw Error("缺少冻结前缀");
  const commits = [...state.frozenCommitHashes].map(([key, hash]) => {
    const split = key.lastIndexOf(":");
    const deviceId = key.slice(0, split);
    const seq = Number(key.slice(split + 1));
    return {
      deviceId,
      seq,
      commitKey: commitKeyFor(deviceId, seq, state.epochId ?? undefined),
      commitSha256: hash,
    };
  });
  commits.sort(
    (a, b) => compareCodePoint(a.deviceId, b.deviceId) || a.seq - b.seq
  );
  return {
    offset: freeze.offset,
    lineSha256: freeze.lineSha256,
    commitHashesSha256: await sha256(
      utf8("wugan:source-freeze:v2\n" + canonicalJson(commits))
    ),
  };
}

export async function assertFreezeProof(
  root: EpochRootRecord,
  state: AdmissionState
) {
  const freeze = state.activeFreeze;
  if (
    !root.sourceFreeze ||
    !freeze ||
    root.fromEpoch !== state.epoch ||
    root.fromEpochId !== state.epochId ||
    root.epoch !== freeze.targetEpoch ||
    root.epochId !== freeze.targetEpochId ||
    root.rotationId !== freeze.rotationId ||
    canonicalJson(root.frozenFrontier) !==
      canonicalJson(state.frozenFrontier) ||
    canonicalJson(root.sourceFreeze) !== canonicalJson(await freezeProof(state))
  )
    throw Error("认证根与源 admission 冻结前缀不符，已保留现场");
}

export async function buildAndEncodeInitialCommit(args: {
  metaKey: CryptoKey;
  vaultId: string;
  epochId: string;
  deviceId: string;
  createdAtMs: number;
}): Promise<{ key: string; commit: Commit; bytes: Bytes; sha256: string }> {
  const commit = parse(Commit, {
    formatVersion: 1,
    vaultId: args.vaultId,
    epochId: args.epochId,
    deviceId: args.deviceId,
    seq: 1,
    seen: {},
    createdAtMs: args.createdAtMs,
    ops: [],
  });
  const bytes = await encodeMetadata(
    args.metaKey,
    args.vaultId,
    4,
    commit,
    args.epochId
  );
  return {
    key: commitKeyFor(args.deviceId, 1, args.epochId),
    commit,
    bytes,
    sha256: await sha256(bytes),
  };
}

export async function putImmutableVerified(
  remote: RemoteStore,
  key: string,
  bytes: Bytes,
  contentType = "application/octet-stream",
  signal?: AbortSignal
): Promise<string> {
  const expected = await sha256(bytes);
  const existing = await remote.get(key, { signal });
  if (existing) {
    if ((await sha256(new Uint8Array(existing.body))) !== expected)
      throw new Error(`不可变对象 ${key} 已存在但内容哈希不符`);
    return expected;
  }
  try {
    await remote.put(key, bytes.buffer as ArrayBuffer, contentType, {
      createOnly: true,
      signal,
    });
  } catch (err) {
    const afterConflict = await remote.get(key, { signal });
    if (
      afterConflict &&
      (await sha256(new Uint8Array(afterConflict.body))) === expected
    )
      return expected;
    throw err;
  }
  const back = await remote.get(key, { signal });
  if (!back || (await sha256(new Uint8Array(back.body))) !== expected)
    throw new Error(`不可变对象 ${key} 上传后回读哈希不符`);
  return expected;
}

export type VerifiedEpochRoot = {
  root: EpochRootRecord;
  rootBytes: Bytes;
  snapshot: Snapshot;
  snapshotBytes: Bytes;
};

export async function verifyAndDecodeEpochRoot(args: {
  remote: RemoteStore;
  metaKey: CryptoKey;
  authKey?: CryptoKey;
  vaultId: string;
  epoch: number;
  epochId: string;
  rootRecordKey?: string;
  rootRecordSha256: string;
  signal?: AbortSignal;
}): Promise<VerifiedEpochRoot> {
  const key = args.rootRecordKey ?? rootRecordKeyFor(args.epochId);
  if (key !== rootRecordKeyFor(args.epochId))
    throw new Error("rootRecordKey 与 epochId 命名空间不符");
  const robj = await args.remote.get(key, { signal: args.signal });
  if (!robj) throw new Error("认证根 root.json 不存在");
  const rootBytes = new Uint8Array(robj.body) as Bytes;
  if ((await sha256(rootBytes)) !== args.rootRecordSha256)
    throw new Error("root.json 字节哈希与锚定 rootRecordSha256 不符");
  const root = parse(
    EpochRootRecordSchema,
    JSON.parse(decode(rootBytes)) as unknown
  );
  if (
    root.vaultId !== args.vaultId ||
    root.epoch !== args.epoch ||
    root.epochId !== args.epochId
  )
    throw new Error("root.json 身份字段与当前纪元不符");
  if (args.authKey) await verifyRootAuthTag(args.authKey, root);
  const sobj = await args.remote.get(root.snapshotKey, { signal: args.signal });
  if (!sobj) throw new Error("认证根引用的根快照不存在");
  const snapshotBytes = new Uint8Array(sobj.body) as Bytes;
  if ((await sha256(snapshotBytes)) !== root.snapshotSha256)
    throw new Error("根快照密文哈希与 root.snapshotSha256 不符");
  const { snapshot: parsedSnap, blameWarning } = parseSnapshotWithGracefulBlame(
    await decodeMetadata(
      args.metaKey,
      args.vaultId,
      5,
      snapshotBytes,
      args.epochId
    )
  );
  if (blameWarning) {
    console.warn(
      `[wugan-sync] Ignored invalid root snapshot blame (${root.snapshotKey}): ${blameWarning}`
    );
  }
  const snapshot = parsedSnap as Snapshot;
  const contentHash = root.snapshotSha256;
  if (
    snapshot.vaultId !== args.vaultId ||
    snapshot.epochId !== args.epochId ||
    snapshot.baseRootSha256 !== undefined ||
    snapshotObjectKey({ ...snapshot, contentHash }) !== root.snapshotKey
  )
    throw new Error("根快照身份、命名空间或内容寻址 key 不符");
  const manifestSha = await computeFilesManifestSha256(snapshot.files);
  if (
    manifestSha !== root.filesManifestSha256 ||
    snapshot.files.length !== root.fileCount
  )
    throw new Error(
      "根快照 filesManifestSha256 或 fileCount 与 root.json 不符"
    );
  const paths = new Set<string>();
  for (const f of snapshot.files) {
    if (paths.has(f.path)) throw new Error("根快照存在重复路径");
    paths.add(f.path);
    if ((f.blob.epochId ?? undefined) !== args.epochId)
      throw new Error("根快照包含非本命名空间的 BlobRef");
  }
  return { root, rootBytes, snapshot, snapshotBytes };
}

export async function loadInitialRootSnapshot(args: {
  remote: RemoteStore;
  metaKey: CryptoKey;
  vaultId: string;
  epochId: string;
  snapshotKey: string;
  snapshotSha256: string;
}): Promise<Snapshot> {
  const obj = await args.remote.get(args.snapshotKey);
  if (!obj) throw new Error("快照对象不存在");
  const bytes = new Uint8Array(obj.body) as Bytes;
  if ((await sha256(bytes)) !== args.snapshotSha256)
    throw new Error("快照密文哈希不符");
  const { snapshot: parsedSnap, blameWarning } = parseSnapshotWithGracefulBlame(
    await decodeMetadata(args.metaKey, args.vaultId, 5, bytes, args.epochId)
  );
  if (blameWarning) {
    console.warn(
      `[wugan-sync] Ignored invalid initial snapshot blame (${args.snapshotKey}): ${blameWarning}`
    );
  }
  const snap = parsedSnap as Snapshot;
  if (snap.epochId !== args.epochId) throw new Error("快照 epochId 不符");
  return { ...snap, contentHash: args.snapshotSha256 };
}

// 14-1 认证树与采用最新共用同一并发 tips 判定：覆盖因果的提交之外仍有多个因果 tip 即未收敛
export function unresolvedConcurrentPathsOf(
  commits: readonly Commit[]
): string[] {
  const touched = new Map<string, Commit[]>();
  for (const c of commits) {
    const ps = new Set<string>();
    for (const op of c.ops) {
      if (op.kind === "put" || op.kind === "delete") ps.add(op.path);
      else {
        ps.add(op.from);
        ps.add(op.to);
      }
    }
    for (const p of ps) {
      const arr = touched.get(p) ?? [];
      arr.push(c);
      touched.set(p, arr);
    }
  }
  const out: string[] = [];
  for (const [p, cs] of touched) {
    const tips = cs.filter(
      (c) => !cs.some((o) => o !== c && versionCovered(o, c.deviceId, c.seq))
    );
    if (tips.length <= 1) continue;
    // 22-2 纯删除收敛为空；最多一个并发写入时保留写入，内容相同也适用。重命名、复合操作及多写入仍须裁决。
    const effects = tips.flatMap((c) =>
      c.ops.filter((op) =>
        op.kind === "rename" ? op.from === p || op.to === p : op.path === p
      )
    );
    const puts = effects.filter((op) => op.kind === "put");
    if (
      effects.length === tips.length &&
      puts.length <= 1 &&
      effects.every((op) => op.kind !== "rename")
    )
      continue;
    out.push(p);
  }
  return out.sort(compareCodePoint);
}

export function foldTreeFromCommits(args: {
  commits: Commit[];
  baseFiles: ReadonlyMap<string, EpochTreeFile>;
  baseSeen: Record<string, number>;
  baseBlame?: ReadonlyMap<string, BlameCurRecord>;
  fromEpochId?: string;
}): {
  files: Map<string, EpochTreeFile>;
  blameMap: Map<string, BlameCurRecord>;
  ordered: Commit[];
} {
  const ordered = orderCommits(args.commits, { ...args.baseSeen });
  for (const c of ordered) {
    for (const op of c.ops) {
      const b =
        op.kind === "put"
          ? op.blob
          : op.kind === "delete"
            ? op.baseBlob
            : undefined;
      if (b && (b.epochId ?? undefined) !== (args.fromEpochId ?? undefined))
        throw new Error("commit 引用了跨命名空间的 BlobRef");
    }
  }
  const conflictPaths = unresolvedConcurrentPathsOf(ordered);
  if (conflictPaths.length) throw new EpochTreeConflictError(conflictPaths);
  const baseMap = new Map<string, FoldFile>();
  const out = new Map<string, EpochTreeFile>();
  for (const [p, row] of args.baseFiles) {
    const cc = row.contentCommit
      ? { ...row.contentCommit }
      : { ...row.lastCommit, path: row.path };
    const blameEntry = args.baseBlame?.get(p);
    baseMap.set(p, {
      blob: row.blob,
      mtimeMs: row.mtimeMs,
      lastCommit: { ...row.lastCommit },
      contentCommit: cc,
      ...(blameEntry && blameEntry.blobSha256 === row.blob.plainSha256
        ? { blame: blameEntry.blame }
        : {}),
    });
    out.set(p, {
      ...row,
      blob: row.blob,
      lastCommit: { ...row.lastCommit },
      contentCommit: cc,
    });
  }
  const foldedResult = foldCommitsWithOrigins(ordered, baseMap, args.baseBlame);
  // 11-4 认证树正文与归属共用 foldCommitsWithOrigins 单一因果归约结果
  const { files, blameMap } = applyFoldedTree({
    ordered,
    foldedResult,
    baseRows: out,
    baseBlame: args.baseBlame,
  });
  return { files, blameMap, ordered };
}

export async function verifyFullRemoteTree(args: {
  remote: RemoteStore;
  keys: { contentKey: CryptoKey; metaKey: CryptoKey };
  vaultId: string;
  epochId: string;
  files: readonly EpochTreeFile[];
  expectedFilesManifestSha256?: string;
  signal?: AbortSignal;
}): Promise<{ unpackedCount: number }> {
  const manifestSha = await computeFilesManifestSha256(args.files);
  if (
    args.expectedFilesManifestSha256 !== undefined &&
    manifestSha !== args.expectedFilesManifestSha256
  )
    throw new Error("远端还原树 filesManifestSha256 不符");
  const sorted = [...args.files].sort((a, b) =>
    compareCodePoint(a.path, b.path)
  );
  for (const row of sorted) {
    checkAbort(args.signal);
    if ((row.blob.epochId ?? undefined) !== args.epochId)
      throw new Error(`路径 ${row.path} 的 BlobRef epochId 不属于目标命名空间`);
    const data = await unpackFile(
      args.keys,
      args.vaultId,
      row.blob,
      (hash, chunk) =>
        required(
          args.remote,
          blobKey(hash, args.epochId),
          args.signal,
          undefined,
          chunk
        ),
      4,
      args.epochId
    );
    if (
      data.byteLength !== row.blob.plainSize ||
      (await sha256(data)) !== row.blob.plainSha256
    )
      throw new Error(`远端还原文件 ${row.path} 明文哈希或大小不符`);
  }
  return { unpackedCount: sorted.length };
}

export async function ensureEpochRootApplied(
  engine: SyncEngine,
  signal?: AbortSignal
): Promise<boolean> {
  const { session, state, remote } = engine;
  if (!session.epochId || !session.rootRecordSha256 || !session.rootRecordKey)
    return false;
  const applied = await state.getMeta<string>("appliedRootSha256");
  if (applied === session.rootRecordSha256) return false;
  const vr = await verifyAndDecodeEpochRoot({
    remote,
    metaKey: session.keys.metaKey,
    ...(session.authKey ? { authKey: session.authKey } : {}),
    vaultId: session.vaultId,
    epoch: session.epoch ?? 2,
    epochId: session.epochId,
    rootRecordKey: session.rootRecordKey,
    rootRecordSha256: session.rootRecordSha256,
    signal,
  });
  const picked = vr.snapshot;
  const scope = {
    skipped: await state.getScopeSkipped(),
    caseAliases: await state.getCaseAliases(),
    attachments: await state.getAttachmentState(),
  };
  const target = new Map(picked.files.map((f) => [f.path, f]));
  const files: EpochTreeFile[] = [];
  const removeFiles: string[] = [];
  const dirtyPaths = new Set<string>();
  const pending: Awaited<ReturnType<typeof applyCommit>>["pending"] = [];
  for (const path of new Set([...target.keys(), ...state.files.keys()])) {
    const current = state.files.get(path);
    const next = target.get(path);
    if (
      current &&
      (picked.seen[current.lastCommit.deviceId] ?? 0) < current.lastCommit.seq
    )
      continue;
    if (current?.blob.plainSha256 === next?.blob.plainSha256) {
      if (next) files.push(next);
      continue;
    }
    const appliedRes = await applyCommit(
      engine,
      {
        formatVersion: 1,
        vaultId: picked.vaultId,
        deviceId: picked.deviceId,
        seq: picked.seen[picked.deviceId] ?? 0,
        seen: picked.seen,
        createdAtMs: picked.createdAtMs,
        ops: [
          next
            ? {
                kind: "put",
                path,
                mtimeMs: next.mtimeMs,
                blob: next.blob,
                ...(current ? { baseBlob: current.blob } : {}),
              }
            : {
                kind: "delete",
                path,
                ...(current ? { baseBlob: current.blob } : {}),
              },
        ],
      },
      signal,
      undefined,
      scope
    );
    if (appliedRes.scopeSkipped) scope.skipped = appliedRes.scopeSkipped;
    if (appliedRes.caseAliases) scope.caseAliases = appliedRes.caseAliases;
    if (appliedRes.attachmentState)
      scope.attachments = appliedRes.attachmentState;
    for (const p of appliedRes.dirtyPaths) dirtyPaths.add(p);
    pending.push(...appliedRes.pending);
    if (next && appliedRes.files.length) files.push(next);
    removeFiles.push(...appliedRes.removeFiles);
    if (appliedRes.conflicts.length)
      await state.commit({ conflicts: appliedRes.conflicts });
    if (appliedRes.removeConflicts.length)
      await state.commit({ removeConflicts: appliedRes.removeConflicts });
  }
  const blameOps = picked.blame ? buildSnapshotBlameCurOps(picked, files) : [];
  checkAbort(signal);
  await state.commit({
    files,
    removeFiles,
    replaceFiles: true,
    clearBlame: true,
    ...(blameOps.length ? { blameOps } : {}),
    scopeSkipped: scope.skipped,
    caseAliases: scope.caseAliases,
    attachmentState: scope.attachments,
    seen: { ...picked.seen },
    headEtags: {},
    ...(pending.length ? { pending } : {}),
    ...(dirtyPaths.size ? { addDirtyPaths: [...dirtyPaths] } : {}),
    metaPut: {
      appliedRootSha256: session.rootRecordSha256,
      admissionEnabled: true,
    },
  });
  clearBlameL1(engine);
  if (blameOps.length) applyBlameOpsToL1(engine, blameOps);
  return true;
}

export async function epochOneBase(
  remote: RemoteStore,
  session: VaultSession,
  floors: Record<string, number>,
  frontier: Record<string, number>,
  signal?: AbortSignal
) {
  // 16-1 完整历史从空树重放，只有历史被截断时才允许用可信快照补足前缀。
  if (!Object.values(floors).some((n) => n > 0)) return null;
  let best: Snapshot | null = null;
  for (const obj of await remote.list(snapshotsRootFor(undefined), {
    signal,
  })) {
    checkAbort(signal);
    try {
      const s = await loadSnapshot(
        { remote, session } as unknown as SyncEngine,
        obj,
        signal
      );
      if (!isFloorSnapshot(s, floors)) continue;
      if (
        !Object.entries(s.seen).every(
          ([d, n]) => (s.seen[d] ?? 0) <= (frontier[d] ?? 0)
        )
      )
        continue;
      if (!best || s.createdAtMs > best.createdAtMs) best = s;
    } catch (err) {
      if (signal?.aborted) throw err;
    }
  }
  if (!best)
    throw new Error(
      "epoch 1 admission floor 超出任何可信基线快照，拒绝计算逻辑树"
    );

  return best;
}

export async function loadEpochTreeAtFrontier(args: {
  remote: RemoteStore;
  state: StateStore;
  session: VaultSession;
  signal?: AbortSignal;
  // 13-3 可选绑定到本次已消费的精确认证前缀快照，不重读可能继续增长的 admission 尾部
  admissionState?: AdmissionState;
  // 14-2 允许从已认证固定冻结前沿安全归约（仅用于恢复/基线核验，join 与清扫仍须 PUBLISHING）
  allowFrozen?: boolean;
}): Promise<{
  files: Map<string, EpochTreeFile>;
  blameMap: Map<string, BlameCurRecord>;
  concurrentConflicts: { path: string; blobs: BlobRef[] }[];
  livePuts: Map<string, EpochTreeFile[]>;
  unresolvedConcurrentPaths: string[];
  frontier: Record<string, number>;
  rootSnapshotSeen: Record<string, number>;
  rootSnapshotCreatedAtMs: number;
  rootCreatedAtMs: number;
  rootNewDeviceId: string;
  rootRotationId: string;
  rootFrozenFrontier: Record<string, number>;
  rootFromEpochId: string | null;
  rootSnapshotBlame?: CommitBlame;
  rootSnapshotFiles?: readonly EpochTreeFile[];
}> {
  const { session, remote, state, signal } = args;
  const newEpoch = !!(
    session.epochId ||
    session.rootRecordSha256 ||
    (session.epoch ?? 1) >= 2
  );
  let verified:
    | Awaited<ReturnType<typeof verifyAndDecodeEpochRoot>>
    | undefined;
  if (newEpoch) {
    if (!session.epochId || !session.rootRecordSha256 || !session.epoch)
      throw new Error("当前会话缺少新纪元 root 锚定信息，无法计算 R");
    verified = await verifyAndDecodeEpochRoot({
      remote,
      metaKey: session.keys.metaKey,
      ...(session.authKey ? { authKey: session.authKey } : {}),
      vaultId: session.vaultId,
      epoch: session.epoch,
      epochId: session.epochId,
      ...(session.rootRecordKey
        ? { rootRecordKey: session.rootRecordKey }
        : {}),
      rootRecordSha256: session.rootRecordSha256,
      signal,
    });
  } else if (session.epochId || session.rootRecordSha256) {
    throw new Error("当前会话纪元信息不一致，拒绝计算逻辑树");
  }
  const admState =
    args.admissionState ??
    (await readAdmission({ remote, state, session }, { signal })).state;
  if (newEpoch) {
    if (admState.epochId !== session.epochId)
      throw new Error("admission 快照与当前密钥纪元不一致，拒绝计算逻辑树");
  } else if (admState.epoch !== 1 || admState.epochId !== null) {
    throw new Error("admission 快照与当前密钥纪元不一致，拒绝计算逻辑树");
  }
  let frontier: Record<string, number>;
  let hashes: Map<string, string>;
  if (admState.status === "PUBLISHING") {
    frontier = { ...admState.admittedSeq };
    hashes = admState.admittedHashes;
  } else if (
    args.allowFrozen &&
    (admState.status === "FROZEN" || admState.status === "COMMITTING") &&
    admState.frozenFrontier &&
    admState.frozenCommitHashes
  ) {
    // 14-2 冻结/提交切换期间固定前沿与冻结哈希仍为已认证前缀，读端可安全归约
    frontier = { ...admState.frozenFrontier };
    hashes = admState.frozenCommitHashes;
  } else {
    throw new Error(
      "目标新纪元 admission 不在 PUBLISHING，拒绝在不明确 frontier 下 join"
    );
  }
  const baseMap = new Map<string, FoldFile>();
  const baseRows = new Map<string, EpochTreeFile>();
  let initialBlameMap = new Map<string, BlameCurRecord>();
  let baseSeen: Record<string, number> = {};
  let rootSnapshotCreatedAtMs = 0;
  const addBase = (
    files: readonly EpochTreeFile[],
    createdAtMs: number,
    blame?: CommitBlame
  ) => {
    rootSnapshotCreatedAtMs = createdAtMs;
    for (const f of files) {
      const cc = f.contentCommit
        ? { ...f.contentCommit }
        : { ...f.lastCommit, path: f.path };
      const row: EpochTreeFile = {
        path: f.path,
        blob: f.blob,
        mtimeMs: f.mtimeMs,
        lastCommit: { ...f.lastCommit },
        contentCommit: cc,
      };
      baseRows.set(row.path, row);
    }
    initialBlameMap = initEpochBlameMap(files, blame);
    for (const [p, row] of baseRows) {
      const blameEntry = initialBlameMap.get(p);
      baseMap.set(p, {
        blob: row.blob,
        mtimeMs: row.mtimeMs,
        lastCommit: { ...row.lastCommit },
        ...(row.contentCommit
          ? { contentCommit: { ...row.contentCommit } }
          : {}),
        ...(blameEntry && blameEntry.blobSha256 === row.blob.plainSha256
          ? { blame: blameEntry.blame }
          : {}),
      });
    }
  };
  if (verified) {
    baseSeen = { ...verified.snapshot.seen };
    addBase(
      verified.snapshot.files,
      verified.snapshot.createdAtMs,
      verified.snapshot.blame
    );
  } else {
    const base = await epochOneBase(
      remote,
      session,
      admState.floorSeq,
      frontier,
      signal
    );
    if (base) {
      baseSeen = { ...base.seen };
      addBase(base.files, base.createdAtMs, base.blame);
    }
  }
  const commits: Commit[] = [];
  for (const d of Object.keys(frontier).sort()) {
    const to = frontier[d] ?? 0;
    for (
      let start = Math.max(baseSeen[d] ?? 0, admState.floorSeq[d] ?? 0) + 1;
      start <= to;
      start += 16
    ) {
      checkAbort(signal);
      const jobs: Promise<Commit>[] = [];
      for (let n = start; n <= to && n < start + 16; n++) {
        jobs.push(
          (async () => {
            const ck = commitKeyFor(d, n, session.epochId);
            const obj = await remote.get(ck, { signal });
            if (!obj) throw new Error(`新纪元 admitted commit 缺失: ${ck}`);
            const raw = new Uint8Array(obj.body) as Bytes;
            const expectedHash = hashes.get(admitHashKey(d, n));
            if (!expectedHash || (await sha256(raw)) !== expectedHash)
              throw new Error(`新纪元 admitted commit 密文哈希不符: ${ck}`);
            return readCommit(session, raw, d, n);
          })()
        );
      }
      commits.push(...(await Promise.all(jobs)));
    }
  }
  const ordered = orderCommits(commits, { ...baseSeen });
  const foldedResult = foldCommitsWithOrigins(
    ordered,
    baseMap,
    initialBlameMap
  );
  const { blameMap, livePuts, survivingPuts } = applyFoldedTree({
    ordered,
    foldedResult,
    baseRows,
    baseBlame: initialBlameMap,
    trackLivePuts: true,
  });
  // 并发幸存 put 不做静默覆盖：全部交给 join 生成自包含 held 冲突
  const concurrentConflicts: { path: string; blobs: BlobRef[] }[] = [];
  for (const [p, m] of [...survivingPuts.entries()].sort((a, b) =>
    compareCodePoint(a[0], b[0])
  )) {
    if (m.size > 1)
      concurrentConflicts.push({ path: p, blobs: [...m.values()] });
  }
  return {
    files: baseRows,
    blameMap,
    livePuts,
    concurrentConflicts,
    unresolvedConcurrentPaths: unresolvedConcurrentPathsOf(ordered),
    frontier,
    rootSnapshotSeen: baseSeen,
    rootSnapshotCreatedAtMs,
    rootCreatedAtMs: verified?.root.createdAtMs ?? 0,
    rootNewDeviceId: verified?.root.createdByDeviceId ?? "",
    rootRotationId: verified?.root.rotationId ?? "",
    rootFrozenFrontier: verified ? { ...verified.root.frozenFrontier } : {},
    rootFromEpochId: verified?.root.fromEpochId ?? null,
    ...(verified?.snapshot.blame
      ? {
          rootSnapshotBlame: verified.snapshot.blame,
          rootSnapshotFiles: verified.snapshot.files,
        }
      : {}),
  };
}
