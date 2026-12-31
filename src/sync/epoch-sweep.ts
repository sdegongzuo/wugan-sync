import { canonicalJson } from "../core/canonical";
import type { BlobRef, Op } from "../core/schema";
import { unpackFile } from "../crypto/blob";
import { type Bytes, sha256, utf8 } from "../crypto/bytes";
import type { StateStore } from "../local/state-store";
import { checkAbort, type RemoteStore } from "../remote/store";
import { readAdmission } from "./admission-io";
import {
  getEpochFreshInitMarker,
  getEpochJoinMarker,
  getEpochReadyForSync,
  isReadyForSession,
} from "./epoch-join-guard";

async function assertSweepLocalReady(
  state: StateStore,
  session: VaultSession
): Promise<void> {
  if (await getEpochJoinMarker(state))
    throw new EpochSweepGateError("本地存在未完成的纪元加入（join），拒绝清扫");
  if (await getEpochFreshInitMarker(state))
    throw new EpochSweepGateError(
      "本地存在未完成的新纪元空库初始化（fresh marker），拒绝清扫"
    );
  if (!isReadyForSession(await getEpochReadyForSync(state), session))
    throw new EpochSweepGateError(
      "本机尚未完成当前纪元 ready 核对（epochReadyForSync 四元组不匹配），拒绝清扫"
    );
}

import {
  admissionKeyFor,
  blobKeyFor,
  blobRootFor,
  commitKeyFor,
  commitsRootFor,
  devicesRootFor,
  headLogsRootFor,
  headsRootFor,
  retiredRootFor,
  rootRecordKeyFor,
  snapshotsRootFor,
} from "./epoch-ns";
import {
  compareCodePoint,
  loadEpochTreeAtFrontier,
  verifyAndDecodeEpochRoot,
} from "./epoch-root";
import { readCommit, required } from "./protocol";
import type { VaultSession } from "./vault";
import {
  authenticateEpoch,
  readEffectiveV2,
  v2EffectiveEpoch,
  verifiedSourceAdmission,
} from "./vault-v2";

export const EPOCH_SWEEP_META_KEY = "epochSweepTx";
export const SWEEP_BATCH_MAX_KEYS = 50;

export class EpochSweepGateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EpochSweepGateError";
  }
}

export class EpochSweepResidualError extends EpochSweepGateError {
  constructor(readonly extraKeys: string[]) {
    super(
      "旧纪元前缀出现计划外的新增残留对象，需重新生成清扫计划并经用户再次确认"
    );
    this.name = "EpochSweepResidualError";
  }
}

export type EpochSweepCertificate = {
  verifiedAtMs: number;
  currentEpoch: number;
  currentEpochId?: string;
  rootRecordSha256?: string;
  admittedFrontierHash: string;
  currentTreeSha256: string;
  verifiedCommitCount: number;
  verifiedBlobCount: number;
  commitListSha256: string;
};

export type EpochSweepTx = {
  v: 1;
  sweepId: string;
  retiredEpoch: number;
  retiredEpochId?: string;
  retiredPrefixWhitelist: string[];
  candidateKeys: string[];
  planSha256: string;
  cursorIndex: number;
  deletedCount: number;
  deletedKeysHashChain: string;
  status: "active" | "completed";
  createdAtMs: number;
  updatedAtMs: number;
  certificate: EpochSweepCertificate;
};

export function epoch1SweepWhitelist(): string[] {
  return [
    blobRootFor(),
    commitsRootFor(),
    snapshotsRootFor(),
    headsRootFor(),
    headLogsRootFor(),
    devicesRootFor(),
    retiredRootFor(),
    "wugan/gc/",
  ];
}

export function sweepWhitelistFor(
  retiredEpoch: number,
  retiredEpochId?: string
): string[] {
  if (!Number.isSafeInteger(retiredEpoch) || retiredEpoch < 1)
    throw new EpochSweepGateError("非法退役纪元序号");
  if (retiredEpoch === 1) return epoch1SweepWhitelist();
  if (
    !retiredEpochId ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(retiredEpochId) ||
    retiredEpochId in Object.prototype
  )
    throw new EpochSweepGateError("退役纪元缺少合法 epochId");
  return [`wugan/e/${retiredEpochId}/`];
}

export function sweepKeepKeysFor(
  retiredEpoch: number,
  retiredEpochId?: string
): Set<string> {
  if (retiredEpoch === 1 || !retiredEpochId) return new Set();
  return new Set([
    rootRecordKeyFor(retiredEpochId),
    admissionKeyFor(retiredEpochId),
  ]);
}

const NEVER_DELETE_GLOBAL = new Set([
  "vault.json",
  "vault-meta.ndjson",
  "vault-v2.json",
  "key-wrap-v2.ndjson",
  "wugan/admission.ndjson",
  "wugan/admission-bootstrap.lock",
]);

export function isSweepKeyAllowed(
  key: string,
  retiredEpoch: number,
  retiredEpochId: string | undefined,
  currentEpochId?: string
): boolean {
  if (NEVER_DELETE_GLOBAL.has(key)) return false;
  if (currentEpochId && key.startsWith(`wugan/e/${currentEpochId}/`))
    return false;
  if (key.startsWith("wugan/e/")) {
    if (retiredEpoch === 1 || !retiredEpochId) return false;
    if (!key.startsWith(`wugan/e/${retiredEpochId}/`)) return false;
    return !sweepKeepKeysFor(retiredEpoch, retiredEpochId).has(key);
  }
  if (key.startsWith("wugan/admission")) return false;
  const whitelist = sweepWhitelistFor(retiredEpoch, retiredEpochId);
  const prefixesOk = whitelist.some((p) => key.startsWith(p));
  if (!prefixesOk) return false;
  return !sweepKeepKeysFor(retiredEpoch, retiredEpochId).has(key);
}

export async function getEpochSweepTx(
  state: StateStore
): Promise<EpochSweepTx | null> {
  return (await state.getMeta<EpochSweepTx>(EPOCH_SWEEP_META_KEY)) ?? null;
}

function hashChainStep(prev: string, keys: readonly string[]): Promise<string> {
  return sha256(utf8(`${prev}\n${keys.join("\n")}`));
}

function assertBlobEpoch(blob: BlobRef, session: VaultSession) {
  if ((blob.epochId ?? undefined) !== (session.epochId ?? undefined))
    throw new EpochSweepGateError(
      `发现跨纪元或未带当前纪元标记的 BlobRef（epochId=${blob.epochId ?? "none"}），拒绝清扫`
    );
}

function opBlobs(op: Op): BlobRef[] {
  const out: BlobRef[] = [];
  if (op.kind === "put") out.push(op.blob);
  if (op.baseBlob) out.push(op.baseBlob);
  return out;
}

async function assertBucketDisabled(
  remote: RemoteStore,
  signal?: AbortSignal
): Promise<void> {
  checkAbort(signal);
  if (typeof remote.bucketVersioning !== "function")
    throw new EpochSweepGateError(
      "远端不支持 bucketVersioning 查询，拒绝执行手动清扫"
    );
  let v: string | undefined;
  try {
    v = await remote.bucketVersioning(signal);
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new EpochSweepGateError("查询桶版本控制状态失败，立即停止清扫");
  }
  if (v !== "disabled")
    throw new EpochSweepGateError(
      `桶版本控制状态非严格 disabled（实际 ${String(v ?? "null")}），停止清扫`
    );
}

async function collectCandidateKeys(
  remote: RemoteStore,
  retiredEpoch: number,
  retiredEpochId: string | undefined,
  currentEpochId: string | undefined,
  signal?: AbortSignal
): Promise<string[]> {
  const found = new Set<string>();
  for (const prefix of sweepWhitelistFor(retiredEpoch, retiredEpochId)) {
    for (const obj of await remote.list(prefix, { signal })) {
      checkAbort(signal);
      if (
        isSweepKeyAllowed(obj.key, retiredEpoch, retiredEpochId, currentEpochId)
      )
        found.add(obj.key);
    }
  }
  return [...found].sort(compareCodePoint);
}

async function computePlanSha256(
  retiredEpoch: number,
  retiredEpochId: string | undefined,
  whitelist: string[],
  candidateKeys: string[]
): Promise<string> {
  return sha256(
    utf8(
      canonicalJson({
        v: 1,
        retiredEpoch,
        retiredEpochId: retiredEpochId ?? null,
        whitelist,
        candidateKeys,
      })
    )
  );
}

function parseEpochCommitKey(
  key: string,
  prefix: string
): { deviceId: string; seq: number } {
  const suffix = ".json.gz.enc";
  if (!key.startsWith(prefix) || !key.endsWith(suffix))
    throw new EpochSweepGateError(`异常 commit key: ${key}`);
  const rest = key.slice(prefix.length, key.length - suffix.length);
  const parts = rest.split("/");
  if (parts.length !== 2 || !parts[0])
    throw new EpochSweepGateError(`异常 commit key: ${key}`);
  const seq = Number(parts[1]);
  if (!Number.isSafeInteger(seq) || seq < 1)
    throw new EpochSweepGateError(`异常 commit seq: ${key}`);
  return { deviceId: parts[0], seq };
}

export async function preSweepRecheck(args: {
  remote: RemoteStore;
  state: StateStore;
  session: VaultSession;
  retiredEpoch: number;
  retiredEpochId?: string;
  signal?: AbortSignal;
}): Promise<EpochSweepCertificate> {
  const { remote, state, session, signal } = args;
  const { retiredEpoch, retiredEpochId } = args;
  await assertBucketDisabled(remote, signal);
  await assertSweepLocalReady(state, session);
  if (!session.epochId)
    throw new EpochSweepGateError(
      "当前会话不在独立新纪元命名空间（epochId 缺失），拒绝清扫退役旧纪元"
    );

  const rawSt = await readEffectiveV2(remote, signal);
  if (!rawSt)
    throw new EpochSweepGateError("远端缺少 vault-v2.json，无法认证当前纪元");
  const auth = await authenticateEpoch({
    remote,
    state,
    st: rawSt,
    usage: "cached-restore",
    cachedKeys: session.keys,
    signal,
  });
  const st = auth.effective;
  const currentEpoch = v2EffectiveEpoch(st);
  if (currentEpoch !== (session.epoch ?? 1) || st.epochId !== session.epochId)
    throw new EpochSweepGateError("认证后的有效纪元与本机当前会话纪元不一致");
  if (st.rootRecordSha256 !== session.rootRecordSha256)
    throw new EpochSweepGateError(
      "认证根哈希与当前会话 rootRecordSha256 不一致"
    );
  if (
    !Number.isSafeInteger(retiredEpoch) ||
    retiredEpoch < 1 ||
    retiredEpoch >= currentEpoch
  )
    throw new EpochSweepGateError(
      `目标纪元 ${retiredEpoch} 不是已被当前纪元 ${currentEpoch} 取代的退役旧纪元`
    );
  if (retiredEpoch >= 2) {
    if (!retiredEpochId || retiredEpochId === st.epochId)
      throw new EpochSweepGateError("退役纪元 epochId 非法或与当前纪元相同");
    const matched = st.entries.some(
      (e) =>
        e.kind === "epoch-rotate" &&
        e.epoch === retiredEpoch &&
        e.epochId === retiredEpochId
    );
    if (!matched)
      throw new EpochSweepGateError(
        "指定 retiredEpochId 未出现在有效激活链对应纪元位置"
      );
  } else if (retiredEpochId) {
    throw new EpochSweepGateError("epoch 1 清扫不接受 epochId 参数");
  }
  await verifiedSourceAdmission({
    remote,
    state,
    session,
    signal,
    prior: {
      epoch: retiredEpoch,
      epochId: retiredEpochId,
      vaultId: session.vaultId,
    },
  });
  checkAbort(signal);

  const adm = await readAdmission(
    { remote, state, session },
    { full: true, signal }
  );
  if (adm.state.status !== "PUBLISHING")
    throw new EpochSweepGateError(
      `当前纪元 admission 处于 ${adm.state.status}（非 PUBLISHING），暂停清扫`
    );
  const frontier = { ...adm.state.admittedSeq };

  const tree = await loadEpochTreeAtFrontier({
    remote,
    state,
    session,
    signal,
  });
  if (canonicalJson(tree.frontier) !== canonicalJson(frontier))
    throw new EpochSweepGateError(
      "T_now frontier 与全量 admission frontier 不一致"
    );

  const verifiedBlobs = new Map<string, boolean>();
  const verifyBlob = async (blob: BlobRef) => {
    assertBlobEpoch(blob, session);
    const id = blob.kind === "single" ? blob.blobId : blob.manifestBlobId;
    if (verifiedBlobs.has(id)) return;
    await unpackFile(
      session.keys,
      session.vaultId,
      blob,
      (hash) => required(remote, blobKeyFor(hash, session.epochId), signal),
      4,
      session.epochId
    );
    verifiedBlobs.set(id, true);
  };
  // P1-4：认证根快照 + T_now + R 并发冲突 + 本地冲突新纪元引用并集逐分片全量核验
  const vrRoot = await verifyAndDecodeEpochRoot({
    remote,
    metaKey: session.keys.metaKey,
    ...(session.authKey ? { authKey: session.authKey } : {}),
    vaultId: session.vaultId,
    epoch: session.epoch ?? 2,
    epochId: session.epochId,
    rootRecordSha256: session.rootRecordSha256!,
    ...(session.rootRecordKey ? { rootRecordKey: session.rootRecordKey } : {}),
    signal,
  });
  for (const f of vrRoot.snapshot.files) {
    checkAbort(signal);
    await verifyBlob(f.blob);
  }
  for (const row of tree.files.values()) {
    checkAbort(signal);
    await verifyBlob(row.blob);
  }
  for (const cc of tree.concurrentConflicts) {
    for (const b of cc.blobs) await verifyBlob(b);
  }
  // 根初始 commit：密文哈希匹配 root.initialCommitSha256、匹配 admission bootstrap 承诺且可解密
  {
    const firstRow = adm.lines[0]?.row;
    if (
      firstRow?.type !== "bootstrap" ||
      !firstRow.initialCommit ||
      firstRow.initialCommit.commitSha256 !== vrRoot.root.initialCommitSha256 ||
      firstRow.initialCommit.commitKey !== vrRoot.root.initialCommitKey ||
      firstRow.initialCommit.commitKey !==
        commitKeyFor(
          firstRow.initialCommit.deviceId,
          firstRow.initialCommit.seq,
          session.epochId
        )
    )
      throw new EpochSweepGateError(
        "admission bootstrap 初始 commit 承诺与认证根不一致"
      );
    const icRaw = await required(remote, vrRoot.root.initialCommitKey, signal);
    if ((await sha256(icRaw)) !== vrRoot.root.initialCommitSha256)
      throw new EpochSweepGateError(
        "根初始 commit 密文哈希与 root.initialCommitSha256 不符"
      );
    const icCommit = await readCommit(
      session,
      icRaw,
      firstRow.initialCommit.deviceId,
      firstRow.initialCommit.seq
    );
    if (icCommit.epochId !== session.epochId)
      throw new EpochSweepGateError("根初始 commit 纪元命名空间不符");
    for (const op of icCommit.ops)
      for (const b of opBlobs(op)) await verifyBlob(b);
  }
  for (const c of state.getConflicts()) {
    checkAbort(signal);
    for (const b of [c.current.blob, c.other.blob, c.baseBlob])
      if (b && b.epochId === session.epochId) await verifyBlob(b);
  }

  const commitKeys: string[] = [];
  const commitIds = new Set<string>();
  const rootCommitsPrefix = commitsRootFor(session.epochId);
  for (const obj of await remote.list(rootCommitsPrefix, { signal })) {
    checkAbort(signal);
    const { deviceId, seq } = parseEpochCommitKey(obj.key, rootCommitsPrefix);
    const commit = await readCommit(
      session,
      await required(remote, obj.key, signal, obj.etag),
      deviceId,
      seq
    );
    if (commit.epochId !== session.epochId)
      throw new EpochSweepGateError(`commit ${obj.key} epochId 与当前纪元不符`);
    for (const op of commit.ops) {
      for (const b of opBlobs(op)) assertBlobEpoch(b, session);
    }
    commitKeys.push(obj.key);
    commitIds.add(`${commit.deviceId}:${commit.seq}`);
  }
  commitKeys.sort(compareCodePoint);
  const admittedCommitKeys: { key: string; deviceId: string; seq: number }[] =
    [];
  for (const [d, to] of Object.entries(frontier)) {
    const floor = adm.state.floorSeq[d] ?? 0;
    for (let seq = Math.max(floor, 0) + 1; seq <= to; seq++) {
      const ck = `${commitsRootFor(session.epochId)}${d}/${String(seq).padStart(12, "0")}.json.gz.enc`;
      admittedCommitKeys.push({ key: ck, deviceId: d, seq });
    }
  }
  for (const row of tree.files.values()) {
    const lc = row.lastCommit;
    const inAdmittedRange =
      (frontier[lc.deviceId] ?? 0) >= lc.seq && lc.seq > 0;
    if (!inAdmittedRange && !(lc.deviceId in frontier)) {
      // 根快照继承的 lastCommit 若指向本纪元设备但超出 frontier，必须存在于已扫描 commit
      throw new EpochSweepGateError(
        `T_now lastCommit 超出 admitted frontier: ${lc.deviceId}:${lc.seq}`
      );
    }
    if (!inAdmittedRange && !commitIds.has(`${lc.deviceId}:${lc.seq}`))
      continue;
  }
  for (const item of admittedCommitKeys) {
    checkAbort(signal);
    const raw = await required(remote, item.key, signal);
    const commit = await readCommit(session, raw, item.deviceId, item.seq);
    for (const op of commit.ops) {
      for (const b of opBlobs(op)) await verifyBlob(b);
    }
  }

  const treeManifest = [...tree.files.values()]
    .map((f) => [f.path, f.blob.plainSha256, f.blob.plainSize, f.mtimeMs])
    .sort((a, b) => compareCodePoint(String(a[0]), String(b[0])));
  return {
    verifiedAtMs: Date.now(),
    currentEpoch,
    currentEpochId: session.epochId,
    ...(st.rootRecordSha256 ? { rootRecordSha256: st.rootRecordSha256 } : {}),
    admittedFrontierHash: await sha256(utf8(canonicalJson(frontier))),
    currentTreeSha256: await sha256(utf8(canonicalJson(treeManifest))),
    verifiedCommitCount: commitKeys.length,
    verifiedBlobCount: verifiedBlobs.size,
    commitListSha256: await sha256(utf8(canonicalJson(commitKeys))),
  };
}

async function recheckBatchLight(args: {
  remote: RemoteStore;
  state: StateStore;
  session: VaultSession;
  tx: EpochSweepTx;
  batchKeys: string[];
  signal?: AbortSignal;
}): Promise<void> {
  const { remote, state, session, tx, batchKeys, signal } = args;
  await assertBucketDisabled(remote, signal);
  await assertSweepLocalReady(state, session);
  const st = await readEffectiveV2(remote, signal);
  if (
    !st ||
    v2EffectiveEpoch(st) !== tx.certificate.currentEpoch ||
    st.epochId !== tx.certificate.currentEpochId
  )
    throw new EpochSweepGateError("清扫批次间当前密钥纪元已变化，停止删除");
  if (st.rootRecordSha256 !== tx.certificate.rootRecordSha256)
    throw new EpochSweepGateError("清扫批次间当前认证根哈希已变化，停止删除");
  await authenticateEpoch({
    remote,
    state,
    st,
    usage: "cached-restore",
    cachedKeys: session.keys,
    signal,
  });
  const freshCert = await preSweepRecheck({
    remote,
    state,
    session,
    retiredEpoch: tx.retiredEpoch,
    ...(tx.retiredEpochId ? { retiredEpochId: tx.retiredEpochId } : {}),
    ...(signal ? { signal } : {}),
  });
  if (
    freshCert.rootRecordSha256 !== tx.certificate.rootRecordSha256 ||
    freshCert.currentEpoch !== tx.certificate.currentEpoch ||
    freshCert.currentEpochId !== tx.certificate.currentEpochId
  )
    throw new EpochSweepGateError(
      "清扫批次间复核的认证根/纪元与计划证书不符，停止删除"
    );
  for (const key of batchKeys) {
    if (!tx.candidateKeys.includes(key))
      throw new EpochSweepGateError(`批次 key 不在固定候选清单内: ${key}`);
    if (
      !isSweepKeyAllowed(
        key,
        tx.retiredEpoch,
        tx.retiredEpochId,
        tx.certificate.currentEpochId
      )
    )
      throw new EpochSweepGateError(`批次 key 超出白名单或命中保护项: ${key}`);
  }
  checkAbort(signal);
  if (!isReadyForSession(await getEpochReadyForSync(state), session))
    throw new EpochSweepGateError("全量复核后本机 ready 状态已变化，停止删除");
  if (tx.status !== "active")
    throw new EpochSweepGateError("清扫事务不再是 active，停止删除");
  const postSt = await readEffectiveV2(remote, signal);
  if (
    !postSt ||
    v2EffectiveEpoch(postSt) !== tx.certificate.currentEpoch ||
    postSt.epochId !== tx.certificate.currentEpochId ||
    postSt.rootRecordSha256 !== tx.certificate.rootRecordSha256 ||
    v2EffectiveEpoch(postSt) !== (session.epoch ?? 1) ||
    postSt.epochId !== session.epochId
  )
    throw new EpochSweepGateError(
      "全量复核后当前密钥纪元或认证根已变化，停止删除"
    );
  await assertBucketDisabled(remote, signal);
}

export async function prepareEpochSweepPlan(args: {
  remote: RemoteStore;
  state: StateStore;
  session: VaultSession;
  retiredEpoch: number;
  retiredEpochId?: string;
  signal?: AbortSignal;
}): Promise<EpochSweepTx> {
  const { remote, state, session, signal } = args;
  const whitelist = sweepWhitelistFor(args.retiredEpoch, args.retiredEpochId);
  const certificate = await preSweepRecheck({
    remote,
    state,
    session,
    retiredEpoch: args.retiredEpoch,
    ...(args.retiredEpochId ? { retiredEpochId: args.retiredEpochId } : {}),
    ...(signal ? { signal } : {}),
  });
  const candidateKeys = await collectCandidateKeys(
    remote,
    args.retiredEpoch,
    args.retiredEpochId,
    certificate.currentEpochId,
    signal
  );
  const planSha256 = await computePlanSha256(
    args.retiredEpoch,
    args.retiredEpochId,
    whitelist,
    candidateKeys
  );
  const now = Date.now();
  const tx: EpochSweepTx = {
    v: 1,
    sweepId: crypto.randomUUID(),
    retiredEpoch: args.retiredEpoch,
    ...(args.retiredEpochId ? { retiredEpochId: args.retiredEpochId } : {}),
    retiredPrefixWhitelist: whitelist,
    candidateKeys,
    planSha256,
    cursorIndex: 0,
    deletedCount: 0,
    deletedKeysHashChain: await sha256(utf8("wugan-sweep-chain-v1")),
    status: "active",
    createdAtMs: now,
    updatedAtMs: now,
    certificate,
  };
  await state.commit({ metaPut: { [EPOCH_SWEEP_META_KEY]: tx } });
  return tx;
}

export async function runEpochSweep(args: {
  remote: RemoteStore;
  state: StateStore;
  session: VaultSession;
  planSha256: string;
  signal?: AbortSignal;
}): Promise<EpochSweepTx> {
  const { remote, state, session, planSha256, signal } = args;
  const existing = await getEpochSweepTx(state);
  if (existing?.status !== "active" || existing.planSha256 !== planSha256)
    throw new EpochSweepGateError(
      "清扫计划不存在、已完成或 planSha256 与持久化计划不符"
    );
  const tx = existing;
  const cert = await preSweepRecheck({
    remote,
    state,
    session,
    retiredEpoch: tx.retiredEpoch,
    ...(tx.retiredEpochId ? { retiredEpochId: tx.retiredEpochId } : {}),
    ...(signal ? { signal } : {}),
  });
  const live = await collectCandidateKeys(
    remote,
    tx.retiredEpoch,
    tx.retiredEpochId,
    cert.currentEpochId,
    signal
  );
  const liveSet = new Set(live);
  const plannedSet = new Set(tx.candidateKeys);
  const extra = live.filter((k) => !plannedSet.has(k));
  if (extra.length) throw new EpochSweepResidualError(extra);
  tx.certificate = cert;
  const remaining = tx.candidateKeys.filter((k) => liveSet.has(k));
  const done = new Set<string>();
  for (const k of tx.candidateKeys) if (!liveSet.has(k)) done.add(k);

  for (
    let offset = 0;
    offset < remaining.length;
    offset += SWEEP_BATCH_MAX_KEYS
  ) {
    checkAbort(signal);
    const batch = remaining.slice(offset, offset + SWEEP_BATCH_MAX_KEYS);
    await recheckBatchLight({
      remote,
      state,
      session,
      tx,
      batchKeys: batch,
      signal,
    });
    for (const key of batch) {
      checkAbort(signal);
      if (
        !isSweepKeyAllowed(
          key,
          tx.retiredEpoch,
          tx.retiredEpochId,
          cert.currentEpochId
        )
      )
        throw new EpochSweepGateError(`拒绝删除非白名单 key: ${key}`);
      await remote.delete(key, signal);
      done.add(key);
    }
    tx.deletedKeysHashChain = await hashChainStep(
      tx.deletedKeysHashChain,
      batch
    );
    tx.deletedCount = done.size;
    tx.cursorIndex = tx.candidateKeys.filter((k) => done.has(k)).length;
    tx.updatedAtMs = Date.now();
    await state.commit({ metaPut: { [EPOCH_SWEEP_META_KEY]: tx } });
  }

  tx.certificate = await preSweepRecheck({
    remote,
    state,
    session,
    retiredEpoch: tx.retiredEpoch,
    ...(tx.retiredEpochId ? { retiredEpochId: tx.retiredEpochId } : {}),
    ...(signal ? { signal } : {}),
  });
  const afterLive = await collectCandidateKeys(
    remote,
    tx.retiredEpoch,
    tx.retiredEpochId,
    tx.certificate.currentEpochId,
    signal
  );
  if (afterLive.length) throw new EpochSweepResidualError(afterLive);
  tx.status = "completed";
  tx.cursorIndex = tx.candidateKeys.length;
  tx.deletedCount = tx.candidateKeys.length;
  tx.updatedAtMs = Date.now();
  await state.commit({ metaPut: { [EPOCH_SWEEP_META_KEY]: tx } });
  return tx;
}
