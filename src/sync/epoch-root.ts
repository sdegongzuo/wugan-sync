import { parse } from "valibot";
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
import type { StateStore } from "../local/state-store";
import type { RemoteStore } from "../remote/store";
import { checkAbort } from "../remote/store";
import { type AdmissionState, admitHashKey } from "./admission";
import { readAdmission } from "./admission-io";
import { applyCommit } from "./apply";
import type { SyncEngine } from "./engine";
import { commitKeyFor, rootRecordKeyFor } from "./epoch-ns";
import { type FoldFile, foldCommits, orderCommits } from "./fold";
import { blobKey, readCommit, required } from "./protocol";
import {
  type Snapshot,
  SnapshotSchema,
  snapshotObjectKey,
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
  lastCommit: { deviceId: string; seq: number; createdAtMs?: number };
};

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
  const snapshot = parse(
    SnapshotSchema,
    await decodeMetadata(
      args.metaKey,
      args.vaultId,
      5,
      snapshotBytes,
      args.epochId
    )
  ) as Snapshot;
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
  const snap = parse(
    SnapshotSchema,
    await decodeMetadata(args.metaKey, args.vaultId, 5, bytes, args.epochId)
  ) as Snapshot;
  if (snap.epochId !== args.epochId) throw new Error("快照 epochId 不符");
  return { ...snap, contentHash: args.snapshotSha256 };
}

export function foldTreeFromCommits(args: {
  commits: Commit[];
  baseFiles: ReadonlyMap<string, EpochTreeFile>;
  baseSeen: Record<string, number>;
  fromEpochId?: string;
}): { files: Map<string, EpochTreeFile>; ordered: Commit[] } {
  const ordered = orderCommits(args.commits, { ...args.baseSeen });
  const touched = new Map<string, Commit[]>();
  for (const c of ordered) {
    const paths = new Set<string>();
    for (const op of c.ops) {
      if (op.kind === "put" || op.kind === "delete") paths.add(op.path);
      else {
        paths.add(op.from);
        paths.add(op.to);
      }
      const b =
        op.kind === "put"
          ? op.blob
          : op.kind === "delete"
            ? op.baseBlob
            : undefined;
      if (b && (b.epochId ?? undefined) !== (args.fromEpochId ?? undefined))
        throw new Error("commit 引用了跨命名空间的 BlobRef");
    }
    for (const p of paths) {
      const arr = touched.get(p) ?? [];
      arr.push(c);
      touched.set(p, arr);
    }
  }
  const conflictPaths: string[] = [];
  for (const [p, cs] of touched) {
    const tips = cs.filter(
      (c) => !cs.some((o) => o !== c && versionCovered(o, c.deviceId, c.seq))
    );
    if (tips.length > 1) conflictPaths.push(p);
  }
  if (conflictPaths.length) throw new EpochTreeConflictError(conflictPaths);
  const baseMap = new Map<string, FoldFile>();
  for (const [p, row] of args.baseFiles) baseMap.set(p, row);
  const folded = foldCommits(ordered, baseMap);
  const out = new Map<string, EpochTreeFile>();
  for (const [p, r] of args.baseFiles) out.set(p, { ...r, blob: r.blob });
  for (const c of ordered) {
    for (const op of folded.get(c) ?? []) {
      const lastCommit = {
        deviceId: c.deviceId,
        seq: c.seq,
        createdAtMs: c.createdAtMs,
      };
      if (op.kind === "put")
        out.set(op.path, {
          path: op.path,
          blob: op.blob,
          mtimeMs: op.mtimeMs,
          lastCommit,
        });
      else if (op.kind === "delete") out.delete(op.path);
      else {
        const prev = out.get(op.from);
        out.delete(op.from);
        if (prev)
          out.set(op.to, {
            path: op.to,
            blob: prev.blob,
            mtimeMs: prev.mtimeMs,
            lastCommit,
          });
      }
    }
  }
  return { files: out, ordered };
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
      (hash) => required(args.remote, blobKey(hash, args.epochId), args.signal),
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
  const target = new Map(picked.files.map((f) => [f.path, f]));
  const files: EpochTreeFile[] = [];
  const removeFiles: string[] = [];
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
      signal
    );
    if (next && appliedRes.files.length) files.push(next);
    removeFiles.push(...appliedRes.removeFiles);
    if (appliedRes.conflicts.length)
      await state.commit({ conflicts: appliedRes.conflicts });
    if (appliedRes.removeConflicts.length)
      await state.commit({ removeConflicts: appliedRes.removeConflicts });
  }
  checkAbort(signal);
  await state.commit({
    files,
    removeFiles,
    replaceFiles: true,
    seen: { ...picked.seen },
    headEtags: {},
    metaPut: {
      appliedRootSha256: session.rootRecordSha256,
      admissionEnabled: true,
    },
  });
  return true;
}

export async function loadEpochTreeAtFrontier(args: {
  remote: RemoteStore;
  state: StateStore;
  session: VaultSession;
  signal?: AbortSignal;
}): Promise<{
  files: Map<string, EpochTreeFile>;
  concurrentConflicts: { path: string; blobs: BlobRef[] }[];
  frontier: Record<string, number>;
  rootSnapshotSeen: Record<string, number>;
  rootSnapshotCreatedAtMs: number;
  rootCreatedAtMs: number;
  rootNewDeviceId: string;
  rootRotationId: string;
  rootFrozenFrontier: Record<string, number>;
  rootFromEpochId: string | null;
}> {
  const { session, remote, state, signal } = args;
  if (!session.epochId || !session.rootRecordSha256 || !session.epoch)
    throw new Error("当前会话缺少新纪元 root 锚定信息，无法计算 R");
  const verified = await verifyAndDecodeEpochRoot({
    remote,
    metaKey: session.keys.metaKey,
    ...(session.authKey ? { authKey: session.authKey } : {}),
    vaultId: session.vaultId,
    epoch: session.epoch,
    epochId: session.epochId,
    ...(session.rootRecordKey ? { rootRecordKey: session.rootRecordKey } : {}),
    rootRecordSha256: session.rootRecordSha256,
    signal,
  });
  const adm = await readAdmission({ remote, state, session }, { signal });
  if (adm.state.status !== "PUBLISHING")
    throw new Error(
      "目标新纪元 admission 不在 PUBLISHING，拒绝在不明确 frontier 下 join"
    );
  const frontier: Record<string, number> = { ...adm.state.admittedSeq };
  const baseSeen: Record<string, number> = { ...verified.snapshot.seen };
  const commits: Commit[] = [];
  for (const d of Object.keys(frontier).sort()) {
    const to = frontier[d] ?? 0;
    for (
      let start = Math.max(baseSeen[d] ?? 0, adm.state.floorSeq[d] ?? 0) + 1;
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
            const expectedHash = adm.state.admittedHashes.get(
              admitHashKey(d, n)
            );
            if (!expectedHash || (await sha256(raw)) !== expectedHash)
              throw new Error(`新纪元 admitted commit 密文哈希不符: ${ck}`);
            return readCommit(session, raw, d, n);
          })()
        );
      }
      commits.push(...(await Promise.all(jobs)));
    }
  }
  const baseMap = new Map<string, FoldFile>();
  const baseRows = new Map<string, EpochTreeFile>();
  for (const f of verified.snapshot.files) {
    const row: EpochTreeFile = {
      path: f.path,
      blob: f.blob,
      mtimeMs: f.mtimeMs,
      lastCommit: { ...f.lastCommit },
    };
    baseMap.set(row.path, {
      blob: row.blob,
      mtimeMs: row.mtimeMs,
      lastCommit: row.lastCommit,
    });
    baseRows.set(row.path, row);
  }
  const ordered = orderCommits(commits, { ...baseSeen });
  const folded = foldCommits(ordered, baseMap);
  const survivingPuts = new Map<string, Map<string, BlobRef>>();
  for (const c of ordered) {
    for (const op of folded.get(c) ?? []) {
      if (op.kind === "put") {
        const m = survivingPuts.get(op.path) ?? new Map<string, BlobRef>();
        m.set(
          op.blob.kind === "single" ? op.blob.blobId : op.blob.manifestBlobId,
          op.blob
        );
        survivingPuts.set(op.path, m);
      }
      const lastCommit = {
        deviceId: c.deviceId,
        seq: c.seq,
        createdAtMs: c.createdAtMs,
      };
      if (op.kind === "put")
        baseRows.set(op.path, {
          path: op.path,
          blob: op.blob,
          mtimeMs: op.mtimeMs,
          lastCommit,
        });
      else if (op.kind === "delete") {
        const cur = baseRows.get(op.path);
        if (!cur || cur.blob.plainSha256 === (op.baseBlob?.plainSha256 ?? null))
          baseRows.delete(op.path);
      } else {
        const prev = baseRows.get(op.from);
        baseRows.delete(op.from);
        if (prev)
          baseRows.set(op.to, {
            path: op.to,
            blob: prev.blob,
            mtimeMs: prev.mtimeMs,
            lastCommit,
          });
      }
    }
  }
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
    concurrentConflicts,
    frontier,
    rootSnapshotSeen: baseSeen,
    rootSnapshotCreatedAtMs: verified.snapshot.createdAtMs,
    rootCreatedAtMs: verified.root.createdAtMs,
    rootNewDeviceId: verified.root.createdByDeviceId,
    rootRotationId: verified.root.rotationId,
    rootFrozenFrontier: { ...verified.root.frozenFrontier },
    rootFromEpochId: verified.root.fromEpochId,
  };
}
