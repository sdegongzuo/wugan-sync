import type { OutboxEntry } from "../core/schema";
import type { KeyWrapV2Entry } from "../core/schema-v2";
import { type Bytes, concat, randomUUID, sha256, utf8 } from "../crypto/bytes";
import type { AdmissionCursorMeta, StateStore } from "../local/state-store";
import {
  bucketVersioningFailureMessage,
  checkAbort,
  isAppendPositionConflict,
  isStrongEtag,
  probeRemoteBucketVersioning,
  RemoteError,
  type RemoteStore,
} from "../remote/store";
import {
  ADMISSION_BOOTSTRAP_MAX_BYTES,
  ADMISSION_HARD_LIMIT,
  ADMISSION_NORMAL_LIMIT,
  AdmissionCorruptError,
  type AdmissionState,
  admissionChainOriginHex,
  admitHashKey,
  buildAdmissionRow,
  computeAdmissionState,
  type EffectiveIntent,
  EpochFrozenError,
  MAX_ADMISSION_LINE_BYTES,
  type ParsedAdmissionLine,
  verifyAdmissionBytes,
} from "./admission";
import {
  expandAdmissionLines,
  uploadInitialAdmitsManifest,
} from "./admission-manifest";
import type { SyncEngine } from "./engine";
import {
  ADMISSION_BOOTSTRAP_LOCK_KEY,
  admissionKeyFor,
  commitKeyFor,
} from "./epoch-ns";
import { orderCommits } from "./fold";
import { listHeadRefs, readHeads, supportsHeadLog } from "./head-store";
import { commitKey, readCommit } from "./protocol";
import {
  isFloorSnapshot,
  loadSnapshot,
  snapshotsRootFor,
} from "./snapshot-manager";
import type { VaultSession } from "./vault";
import {
  assertWrapLogAppendCapacity,
  keyWrapV2LogPath,
  readEffectiveV2,
} from "./vault-v2";

export type AdmissionContext = {
  readonly remote: RemoteStore;
  readonly state: StateStore;
  readonly session: VaultSession;
};

export class AdmissionNotInitializedError extends Error {
  constructor() {
    super("远端尚未初始化 admission 发布准入日志");
    this.name = "AdmissionNotInitializedError";
  }
}

export class AdmissionBootstrapConfirmationRequiredError extends Error {
  constructor() {
    super(
      "启用安全发布准入前需确认：所有仍在使用的旧版本客户端已升级或已停止写入，且远端无未决发布（一次性迁移确认）"
    );
    this.name = "AdmissionBootstrapConfirmationRequiredError";
  }
}

export class AdmissionBootstrapInProgressError extends Error {
  constructor(message = "admission 初始化迁移正在进行中，稍后自动恢复或重试") {
    super(message);
    this.name = "AdmissionBootstrapInProgressError";
  }
}

export class AdmissionBootstrapTooLargeError extends Error {
  constructor(size: number) {
    super(
      `初始 admission 数据 ${size} 字节超过单次写入预算 ${ADMISSION_BOOTSTRAP_MAX_BYTES} 字节，已拒绝在创建永久迁移锁前初始化；请先在旧客户端整理仓库或生成快照`
    );
    this.name = "AdmissionBootstrapTooLargeError";
  }
}

export type AdmissionReadResult = {
  state: AdmissionState;
  lines: ParsedAdmissionLine[];
  fromFull: boolean;
};

type CacheEntry = {
  epochId?: string;
  etag?: string;
  lines: ParsedAdmissionLine[];
  state: AdmissionState;
};
const cacheByState = new WeakMap<object, CacheEntry>();
const activeSet = new WeakSet<object>();

export function clearAdmissionCache(state?: StateStore) {
  if (state) cacheByState.delete(state);
}

export function admissionCursorOf(st: AdmissionState): AdmissionCursorMeta {
  return {
    offset: st.lastOffset,
    lastLineSha256: st.lastLineSha256,
    bootstrapLineSha256: st.bootstrapLineSha256,
    epochKey: `${st.epoch}:${st.epochId ?? "root"}`,
  };
}

export async function admissionCursorMapKey(
  state: StateStore,
  session: Pick<VaultSession, "vaultId" | "epoch" | "epochId">,
  epochOverride?: number,
  epochIdOverride?: string | null
): Promise<string> {
  const pin = await state.getV2VaultPin();
  const genesis =
    pin && pin.vaultId === session.vaultId ? pin.genesisSha256 : "no-genesis";
  const epoch = epochOverride ?? session.epoch ?? 1;
  const epochId =
    epochIdOverride !== undefined
      ? (epochIdOverride ?? undefined)
      : session.epochId;
  return `${session.vaultId}:${genesis}:${epoch}:${epochId ?? "root"}`;
}

async function readSavedCursor(
  ctx: AdmissionContext
): Promise<AdmissionCursorMeta | undefined> {
  const map = await ctx.state.getAdmissionCursors();
  const key = await admissionCursorMapKey(ctx.state, ctx.session);
  const epKey = `${ctx.session.epoch ?? 1}:${ctx.session.epochId ?? "root"}`;
  const candidates: AdmissionCursorMeta[] = [];
  if (map[key]) candidates.push(map[key]);
  const legacy =
    await ctx.state.getMeta<AdmissionCursorMeta>("admissionCursor");
  if (legacy && (legacy.epochKey === undefined || legacy.epochKey === epKey))
    candidates.push(legacy);
  if (!candidates.length) return undefined;
  return candidates.reduce((a, b) => (b.offset > a.offset ? b : a));
}

async function cursorPutFor(ctx: AdmissionContext, st: AdmissionState) {
  return {
    mapKey: await admissionCursorMapKey(
      ctx.state,
      ctx.session,
      st.epoch,
      st.epochId
    ),
    cursor: admissionCursorOf(st),
  };
}

const asBytes = (u: Uint8Array): Bytes => u as Bytes;

function epochParams(session: VaultSession) {
  const epochId = session.epochId;
  const epoch = epochId !== undefined ? session.epoch : (session.epoch ?? 1);
  if (epoch === undefined || !Number.isSafeInteger(epoch) || epoch < 1)
    throw new Error("Session 缺少有效 epoch 序号");
  return { epoch, epochId };
}

function requireAuthKey(session: VaultSession): CryptoKey {
  if (!session.authKey)
    throw new Error("缺少当前纪元 authKey，无法校验 admission MAC");
  return session.authKey;
}

function assertCursorPinnedOn(
  lines: readonly ParsedAdmissionLine[],
  st: AdmissionState,
  saved: AdmissionCursorMeta | undefined
) {
  if (!saved) return;
  if (
    saved.epochKey !== undefined &&
    saved.epochKey !== `${st.epoch}:${st.epochId ?? "root"}`
  )
    return;
  if (st.totalBytes < saved.offset)
    throw new AdmissionCorruptError(
      "远端 admission 长度小于本地已确认游标（回退）"
    );
  if (st.bootstrapLineSha256 !== saved.bootstrapLineSha256)
    throw new AdmissionCorruptError(
      "远端 admission bootstrap 首行哈希与本地钉扎不符"
    );
  if (saved.offset === st.totalBytes) {
    if (
      st.lastLineSha256 !== saved.lastLineSha256 &&
      saved.offset === st.lastOffset
    )
      throw new AdmissionCorruptError("admission 尾部哈希与本地游标不符");
    return;
  }
  const boundary = lines.find((l) => l.offset + l.byteLength === saved.offset);
  if (!boundary || boundary.lineSha256 !== saved.lastLineSha256)
    throw new AdmissionCorruptError(
      "admission 在已钉扎 offset 处的链哈希与本地不符"
    );
}

async function fullRead(
  ctx: AdmissionContext,
  opts: { signal?: AbortSignal } = {}
): Promise<AdmissionReadResult> {
  const key = admissionKeyFor(ctx.session.epochId);
  const obj = await ctx.remote.get(key, { signal: opts.signal });
  if (!obj) throw new AdmissionNotInitializedError();
  const bytes = asBytes(new Uint8Array(obj.body));
  if (bytes.byteLength > ADMISSION_HARD_LIMIT)
    throw new AdmissionCorruptError("admission 日志超过 32 MiB 硬上限");
  const { epoch, epochId } = epochParams(ctx.session);
  const authKey = requireAuthKey(ctx.session);
  const lines = await verifyAdmissionBytes(bytes, authKey, {
    expectedEpoch: epoch,
    expectedEpochId: epochId,
  });
  const logical = await expandAdmissionLines(ctx.remote, lines, opts.signal, {
    bypassCache: true,
  });
  const st = computeAdmissionState(logical);
  const saved = await readSavedCursor(ctx);
  assertCursorPinnedOn(lines, st, saved);
  cacheByState.set(ctx.state, {
    epochId,
    etag: isStrongEtag(obj.etag) ? obj.etag : undefined,
    lines: logical,
    state: st,
  });
  if (await ctx.state.getMeta<boolean>("admissionEnabled"))
    activeSet.add(ctx.state);
  return { state: st, lines: logical, fromFull: true };
}

export async function readAdmission(
  ctx: AdmissionContext,
  opts: { full?: boolean; signal?: AbortSignal } = {}
): Promise<AdmissionReadResult> {
  checkAbort(opts.signal);
  const key = admissionKeyFor(ctx.session.epochId);
  const { epoch, epochId } = epochParams(ctx.session);
  const saved = await readSavedCursor(ctx);
  if (opts.full) return fullRead(ctx, opts);
  const cached = cacheByState.get(ctx.state);
  const canIncremental =
    cached &&
    cached.epochId === epochId &&
    (!saved || saved.offset <= cached.state.lastOffset) &&
    ctx.remote.getRange;
  if (!canIncremental) return fullRead(ctx, opts);
  if (typeof ctx.remote.getRange !== "function") return fullRead(ctx, opts);
  const range = await ctx.remote.getRange(key, cached.state.lastOffset, {
    signal: opts.signal,
    ...(isStrongEtag(cached.etag) ? { ifNoneMatch: cached.etag } : {}),
  });
  if (!range) {
    cacheByState.delete(ctx.state);
    throw new AdmissionCorruptError("已初始化的 admission 日志在远端消失");
  }
  if (range.status === 304) {
    // 1. 仅在服务端回传匹配的强 ETag 且追加位置/长度未偏离游标时复用已校验缓存
    if (!isStrongEtag(cached.etag) || range.etag !== cached.etag)
      throw new AdmissionCorruptError("admission 304 ETag 与已校验缓存不符");
    if (
      range.nextAppendPosition !== undefined &&
      range.nextAppendPosition !== cached.state.lastOffset
    )
      throw new AdmissionCorruptError("admission 304 追加位置与已读游标不符");
    if (
      range.totalSize !== undefined &&
      range.totalSize !== cached.state.lastOffset
    )
      throw new AdmissionCorruptError("admission 304 长度与已读游标不符");
    assertCursorPinnedOn(cached.lines, cached.state, saved);
    return { state: cached.state, lines: cached.lines, fromFull: false };
  }
  if (range.rangeStart !== cached.state.lastOffset) {
    if (range.rangeStart === 0 && range.status === 200) {
      if (range.bytes.byteLength > ADMISSION_HARD_LIMIT)
        throw new AdmissionCorruptError("admission 日志超过 32 MiB 硬上限");
      const lines = await verifyAdmissionBytes(
        asBytes(range.bytes),
        requireAuthKey(ctx.session),
        {
          expectedEpoch: epoch,
          expectedEpochId: epochId,
        }
      );
      const logical = await expandAdmissionLines(
        ctx.remote,
        lines,
        opts.signal,
        { bypassCache: true }
      );
      const st = computeAdmissionState(logical);
      assertCursorPinnedOn(lines, st, saved);
      cacheByState.set(ctx.state, {
        epochId,
        etag: isStrongEtag(range.etag) ? range.etag : undefined,
        lines: logical,
        state: st,
      });
      return { state: st, lines: logical, fromFull: true };
    }
    throw new AdmissionCorruptError("admission getRange 返回了非预期偏移");
  }
  if (range.totalSize < cached.state.lastOffset)
    throw new AdmissionCorruptError("admission 日志长度回退（小于已读游标）");
  if (range.bytes.byteLength === 0) {
    assertCursorPinnedOn(cached.lines, cached.state, saved);
    return { state: cached.state, lines: cached.lines, fromFull: false };
  }
  if (range.bytes[range.bytes.length - 1] !== 0x0a)
    throw new AdmissionCorruptError(
      "admission 增量尾部不完整（存在未换行残尾）"
    );
  const authKey = requireAuthKey(ctx.session);
  const tail = await verifyAdmissionBytes(asBytes(range.bytes), authKey, {
    expectedEpoch: epoch,
    expectedEpochId: epochId,
    startOffset: cached.state.lastOffset,
    expectedFirstPrevSha256: cached.state.lastLineSha256,
  });
  const merged = [...cached.lines, ...tail];
  const st = computeAdmissionState(merged);
  assertCursorPinnedOn(merged, st, saved);
  cacheByState.set(ctx.state, {
    epochId,
    etag: isStrongEtag(range.etag) ? range.etag : undefined,
    lines: merged,
    state: st,
  });
  return { state: st, lines: merged, fromFull: false };
}

export async function probeAdmission(
  ctx: AdmissionContext,
  opts: { full?: boolean; signal?: AbortSignal } = {}
): Promise<AdmissionReadResult | null> {
  try {
    return await readAdmission(ctx, opts);
  } catch (err) {
    if (err instanceof AdmissionNotInitializedError) return null;
    throw err;
  }
}

export async function isAdmissionActive(
  ctx: AdmissionContext,
  signal?: AbortSignal
): Promise<boolean> {
  if (ctx.session.epochId !== undefined) return true;
  if (ctx.session.protocolVersion !== 2 || !ctx.session.authKey) return false;
  if (activeSet.has(ctx.state)) return true;
  const flag = await ctx.state.getMeta<boolean>("admissionEnabled");
  if (flag) {
    activeSet.add(ctx.state);
    return true;
  }
  const existing = await ctx.remote.head(admissionKeyFor(), signal);
  if (existing) {
    const r = await readAdmission(ctx, { signal, full: true });
    await ctx.state.commit({
      metaPut: { admissionEnabled: true },
      metaDelete: ["admissionCursor"],
      admissionCursorPut: await cursorPutFor(ctx, r.state),
    });
    activeSet.add(ctx.state);
    return true;
  }
  return false;
}

// 锁存在但 admission 尚未建成时，任何设备都可机械完成已获 C8 授权的 bootstrap 收敛
export async function convergeEpoch1BootstrapIfLocked(
  ctx: AdmissionContext,
  signal?: AbortSignal
): Promise<boolean> {
  if (ctx.session.epochId !== undefined) return false;
  if (await isAdmissionActive(ctx, signal)) return true;
  const lock = await ctx.remote.head(ADMISSION_BOOTSTRAP_LOCK_KEY, signal);
  if (!lock) return false;
  await bootstrapEpoch1Admission(ctx, {
    confirmedByUser: true,
    signal,
  });
  return isAdmissionActive(ctx, signal);
}

async function assertOssWritePreconditions(
  ctx: AdmissionContext,
  opts: {
    allowUnknownVersioning?: boolean;
    strictVersioning?: boolean;
    signal?: AbortSignal;
  }
) {
  if (!supportsHeadLog(ctx.remote) || !ctx.remote.appendObject)
    throw new Error("admission 需要支持 AppendObject 与 getRange 的远端存储");
  if (opts.strictVersioning) {
    const probe = await probeRemoteBucketVersioning(ctx.remote, opts.signal);
    if (!probe) throw new Error("无法核实桶版本控制状态，拒绝关键撤销写入");
    const v = probe.state;
    if (v !== "disabled") {
      const detail = probe.failure
        ? bucketVersioningFailureMessage(
            probe.failure,
            probe.httpStatus,
            probe.errorCode
          )
        : `桶版本控制状态为 ${v}`;
      throw new Error(`${detail}，撤销与 bootstrap 要求版控严格 disabled`);
    }
  } else if (
    typeof ctx.remote.bucketVersioning === "function" ||
    typeof ctx.remote.probeBucketVersioning === "function"
  ) {
    const probe = await probeRemoteBucketVersioning(ctx.remote, opts.signal);
    const v = probe?.state ?? "unknown";
    const unknownAllowed =
      v === "unknown" &&
      opts.allowUnknownVersioning === true &&
      (!probe?.failure || probe.failure === "permission-denied");
    if (v !== "disabled" && !unknownAllowed) {
      const detail = probe?.failure
        ? bucketVersioningFailureMessage(
            probe.failure,
            probe.httpStatus,
            probe.errorCode
          )
        : `桶版本控制状态为 ${v}`;
      throw new Error(`${detail}，admission 迁移与写入要求版控 disabled`);
    }
  }
}

function bytesToB64(bytes: Bytes): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}
function b64ToBytes(s: string): Bytes {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

type BootstrapLockRecord = {
  v: 1;
  vaultId: string;
  bootstrapId: string;
  initialBytesSha256?: string;
  initialBytesLength?: number;
  startedByDeviceId: string;
  startedAtMs: number;
};

async function readBootstrapLock(
  remote: RemoteStore,
  signal?: AbortSignal
): Promise<BootstrapLockRecord | null> {
  const obj = await remote.get(ADMISSION_BOOTSTRAP_LOCK_KEY, { signal });
  if (!obj) return null;
  try {
    const p = JSON.parse(
      new TextDecoder().decode(obj.body)
    ) as BootstrapLockRecord;
    if (p?.v !== 1 || typeof p.vaultId !== "string") throw new Error("bad");
    return p;
  } catch {
    throw new AdmissionCorruptError(
      "admission-bootstrap.lock 格式损坏，拒绝继续"
    );
  }
}

const ADMISSION_BOOTSTRAP_INLINE_MAX_BYTES = 2 * 1024 * 1024;

async function scanInitialHeadAdmits(
  ctx: AdmissionContext,
  signal?: AbortSignal
): Promise<{
  baseFloors: Record<string, number>;
  initialAdmits: Array<{
    deviceId: string;
    seq: number;
    commitSha256: string;
  }>;
}> {
  const { remote, state, session } = ctx;
  const headRefs = await listHeadRefs(
    { remote, state },
    { signal, legacy: "missing" }
  );
  const heads = (await readHeads({ remote, state }, headRefs, signal)).map(
    (h) => h.head
  );
  for (const h of heads) {
    if (h.status === "retired" && h.latestSeq === 0) continue;
    if (h.minRetainedSeq > h.latestSeq + 1)
      throw new Error("Head minRetainedSeq 不合法，拒绝 bootstrap");
  }
  const baseFloors: Record<string, number> = {};
  const initialCommits = [] as Awaited<ReturnType<typeof readCommit>>[];
  const initialAdmits: Array<{
    deviceId: string;
    seq: number;
    commitSha256: string;
  }> = [];
  for (const h of [...heads].sort((a, b) =>
    a.deviceId < b.deviceId ? -1 : 1
  )) {
    if (h.status === "retired" && h.latestSeq === 0 && !h.minRetainedSeq)
      continue;
    const floor = h.minRetainedSeq - 1;
    baseFloors[h.deviceId] = Math.max(0, floor);
    for (let seq = Math.max(1, h.minRetainedSeq); seq <= h.latestSeq; seq++) {
      checkAbort(signal);
      const ck = commitKey(h.deviceId, seq);
      const obj = await remote.get(ck, { signal });
      if (!obj) throw new Error(`bootstrap 缺少连续 commit 对象 ${ck}`);
      const raw = new Uint8Array(obj.body);
      const commitSha256 = await sha256(raw);
      initialCommits.push(await readCommit(session, raw, h.deviceId, seq));
      initialAdmits.push({ deviceId: h.deviceId, seq, commitSha256 });
    }
  }
  const floorSeen: Record<string, number> = { ...baseFloors };
  try {
    orderCommits(initialCommits, floorSeen);
  } catch (err) {
    throw new Error(`初始 commit 因果闭包校验失败：${String(err)}`);
  }
  if (Object.values(baseFloors).some((v) => v > 0)) {
    const candidates = [] as Awaited<ReturnType<typeof loadSnapshot>>[];
    for (const obj of await remote.list(snapshotsRootFor(), { signal })) {
      try {
        candidates.push(
          await loadSnapshot(
            { remote, session } as unknown as SyncEngine,
            obj,
            signal
          )
        );
      } catch {}
    }
    const ok = candidates.some((snap) => isFloorSnapshot(snap, baseFloors));
    if (!ok)
      throw new Error(
        "存在已归档旧 commit，但缺少覆盖 floor 的快照，拒绝 bootstrap"
      );
  }
  return { baseFloors, initialAdmits };
}

export async function bootstrapEpoch1Admission(
  ctx: AdmissionContext,
  args: {
    confirmedByUser: boolean;
    allowUnknownVersioning?: boolean;
    strictVersioning?: boolean;
    signal?: AbortSignal;
  }
): Promise<{ state: AdmissionState; alreadyInitialized: boolean }> {
  const { remote, state, session } = ctx;
  if (session.epochId !== undefined)
    throw new Error("bootstrapEpoch1Admission 仅用于 epoch 1 首次迁移");
  const existing = await probeAdmission(ctx, {
    full: true,
    signal: args.signal,
  });
  if (existing) {
    await state.commit({
      metaPut: { admissionEnabled: true },
      metaDelete: ["admissionCursor", "pendingAdmissionBootstrap"],
      admissionCursorPut: await cursorPutFor(ctx, existing.state),
    });
    activeSet.add(state);
    return { state: existing.state, alreadyInitialized: true };
  }

  let lock = await readBootstrapLock(remote, args.signal);
  if (lock && lock.vaultId !== session.vaultId)
    throw new AdmissionCorruptError(
      "admission-bootstrap.lock vaultId 与本仓库不符"
    );
  if (!lock) {
    const approved =
      args.confirmedByUser ||
      (await state.getMeta<number>("admissionC8ConfirmedAtMs")) !== undefined;
    if (!approved) throw new AdmissionBootstrapConfirmationRequiredError();
    await assertOssWritePreconditions(ctx, {
      allowUnknownVersioning: args.allowUnknownVersioning,
      strictVersioning: args.strictVersioning,
      signal: args.signal,
    });
    // 锁前预检仅验证输入可读与因果闭包（超限由锁后外部清单确定性承载，不产生死锁）
    await scanInitialHeadAdmits(ctx, args.signal);
    await state.commit({
      metaPut: { admissionC8ConfirmedAtMs: Date.now() },
    });
    const lockBody: BootstrapLockRecord = {
      v: 1,
      vaultId: session.vaultId,
      bootstrapId: randomUUID(),
      startedByDeviceId: await state.deviceId(),
      startedAtMs: Date.now(),
    };
    try {
      await remote.put(
        ADMISSION_BOOTSTRAP_LOCK_KEY,
        utf8(JSON.stringify(lockBody)).buffer as ArrayBuffer,
        "application/json",
        { signal: args.signal, createOnly: true }
      );
    } catch (err) {
      if (
        !(
          err instanceof RemoteError &&
          (err.status === 409 || err.status === 412)
        )
      )
        throw err;
    }
    lock = await readBootstrapLock(remote, args.signal);
    if (!lock || lock.vaultId !== session.vaultId)
      throw new AdmissionBootstrapInProgressError(
        "迁移锁创建结果未确认，请稍后重试"
      );
  }

  // 关键：永久锁已存在（OSS 强一致），锁后重取受屏障保护的权威 Head/commit 输入；
  // 任何设备均可执行（不依赖本机 savedPending），appendObject(0) 胜者为准。
  const scan = await scanInitialHeadAdmits(ctx, args.signal);
  const prev0 = await admissionChainOriginHex();
  const authKey = requireAuthKey(session);
  const inlineParts: Bytes[] = [];
  let prev = prev0;
  const pushRow = async (
    fields: Record<string, unknown>,
    into: Bytes[]
  ): Promise<void> => {
    const { bytes } = await buildAdmissionRow(authKey, prev, fields, {
      epoch: 1,
      epochId: null,
      opId: randomUUID(),
      ts: Date.now(),
    });
    into.push(bytes);
    prev = await sha256(bytes);
  };
  let inlineOverflow = false;
  try {
    await pushRow(
      {
        type: "bootstrap",
        mode: "epoch1-migration",
        baseFloors: scan.baseFloors,
      },
      inlineParts
    );
    for (const a of scan.initialAdmits) {
      await pushRow(
        {
          type: "admit",
          deviceId: a.deviceId,
          seq: a.seq,
          commitKey: commitKey(a.deviceId, a.seq),
          commitSha256: a.commitSha256,
        },
        inlineParts
      );
    }
  } catch (err) {
    if (!(err instanceof AdmissionCorruptError)) throw err;
    inlineOverflow = true;
  }
  let initialBytes = concat(...inlineParts);
  if (
    inlineOverflow ||
    initialBytes.byteLength > ADMISSION_BOOTSTRAP_INLINE_MAX_BYTES
  ) {
    const manifestRef = await uploadInitialAdmitsManifest(
      remote,
      scan.initialAdmits.map((a) => ({
        deviceId: a.deviceId,
        seq: a.seq,
        commitKey: commitKey(a.deviceId, a.seq),
        commitSha256: a.commitSha256,
      })),
      args.signal,
      scan.baseFloors
    );
    prev = prev0;
    const single: Bytes[] = [];
    await pushRow(
      {
        type: "bootstrap",
        mode: "epoch1-migration",
        baseFloors: {},
        initialAdmitsManifest: manifestRef,
      },
      single
    );
    initialBytes = concat(...single);
  }
  await assertOssWritePreconditions(ctx, {
    allowUnknownVersioning: args.allowUnknownVersioning,
    strictVersioning: args.strictVersioning,
    signal: args.signal,
  });
  const append = remote.appendObject?.bind(remote);
  if (!append) throw new Error("远端缺少 appendObject");
  try {
    await append(
      admissionKeyFor(),
      0,
      initialBytes,
      "application/octet-stream",
      { signal: args.signal }
    );
  } catch (err) {
    if (err instanceof RemoteError && err.code === "ObjectNotAppendable") {
      throw new AdmissionCorruptError(
        "admission key 已被普通不可追加对象占用（PutObject 创建的 Normal 对象），fail-closed 拒绝覆盖或删除重建"
      );
    }
    const probe = await probeAdmission(ctx, {
      full: true,
      signal: args.signal,
    }).catch(() => null);
    if (!probe) {
      if (args.signal?.aborted) checkAbort(args.signal);
      if (!isAppendPositionConflict(err) && !ambiguousNetError(err)) throw err;
      throw new AdmissionBootstrapInProgressError(
        "admission 初始创建并发冲突或结果未知，稍后重试收敛"
      );
    }
  }
  let verified: AdmissionReadResult;
  try {
    verified = await fullRead(ctx, { signal: args.signal });
  } catch (err) {
    if (err instanceof AdmissionNotInitializedError)
      throw new AdmissionBootstrapInProgressError(
        "admission 初始内容尚未完整可见"
      );
    throw err;
  }
  await state.commit({
    metaPut: { admissionEnabled: true },
    metaDelete: ["admissionCursor", "pendingAdmissionBootstrap"],
    admissionCursorPut: await cursorPutFor(ctx, verified.state),
  });
  activeSet.add(state);
  return { state: verified.state, alreadyInitialized: false };
}

async function _assertOssPreconditionTail(
  ctx: AdmissionContext,
  args: { allowUnknownVersioning?: boolean; signal?: AbortSignal }
) {
  await assertOssWritePreconditions(ctx, args);
}

export async function ensureAdmissionForWrite(
  ctx: AdmissionContext,
  opts: { signal?: AbortSignal } = {}
): Promise<boolean> {
  if (ctx.session.epochId !== undefined) {
    await readAdmission(ctx, { signal: opts.signal });
    return true;
  }
  if (ctx.session.protocolVersion !== 2 || !ctx.session.authKey) return false;
  if (!supportsHeadLog(ctx.remote)) return false;
  if (await isAdmissionActive(ctx, opts.signal)) {
    await readAdmission(ctx, { signal: opts.signal });
    return true;
  }
  const lock = await ctx.remote.head(ADMISSION_BOOTSTRAP_LOCK_KEY, opts.signal);
  if (lock) {
    const converged = await convergeEpoch1BootstrapIfLocked(
      ctx,
      opts.signal
    ).catch((err) => {
      if (opts.signal?.aborted) checkAbort(opts.signal);
      throw err;
    });
    if (!converged) throw new AdmissionBootstrapInProgressError();
    await readAdmission(ctx, { signal: opts.signal });
    return true;
  }
  return false;
}

// UI 在用户明确确认 C8 后调用的一次性迁移入口
export async function confirmAndBootstrapAdmission(
  ctx: AdmissionContext,
  opts: { allowUnknownVersioning?: boolean; signal?: AbortSignal } = {}
): Promise<{ state: AdmissionState; alreadyInitialized: boolean }> {
  return bootstrapEpoch1Admission(ctx, {
    confirmedByUser: true,
    allowUnknownVersioning: opts.allowUnknownVersioning,
    signal: opts.signal,
  });
}

function concatBodies(parts: Bytes[]): Bytes {
  return parts.length === 1 ? parts[0] : concat(...parts);
}

async function casAppendAdmission(
  ctx: AdmissionContext,
  opts: {
    signal?: AbortSignal;
    fullFirst?: boolean;
    build?: (
      st: AdmissionState
    ) =>
      | Promise<Record<string, unknown>[] | null>
      | Record<string, unknown>[]
      | null;
    fixedBody?: { offset: number; body: Bytes };
    normalAdmitsOnly?: boolean;
  }
): Promise<AdmissionState> {
  const { remote, session } = ctx;
  const append = remote.appendObject?.bind(remote);
  if (!append || typeof remote.getRange !== "function")
    throw new Error("admission 追加需要 AppendObject 与 getRange");
  const key = admissionKeyFor(session.epochId);
  const authKey = requireAuthKey(session);
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 10; attempt++) {
    checkAbort(opts.signal);
    const cur = await readAdmission(ctx, {
      signal: opts.signal,
      ...(opts.fullFirst && attempt === 1 ? { full: true } : {}),
    });
    let body: Bytes;
    if (opts.fixedBody) {
      if (cur.state.lastOffset > opts.fixedBody.offset) return cur.state;
      if (cur.state.lastOffset !== opts.fixedBody.offset)
        throw new AdmissionBootstrapInProgressError(
          "固定字节追加的目标位置尚未就绪"
        );
      body = opts.fixedBody.body;
    } else {
      const fieldsList = opts.build ? await opts.build(cur.state) : null;
      if (!fieldsList || fieldsList.length === 0) return cur.state;
      let prevSha = cur.state.lastLineSha256;
      const parts: Bytes[] = [];
      for (const fields of fieldsList) {
        const { bytes } = await buildAdmissionRow(authKey, prevSha, fields, {
          epoch: cur.state.epoch,
          epochId: cur.state.epochId,
          opId: randomUUID(),
          ts: Date.now(),
        });
        parts.push(bytes);
        prevSha = await sha256(bytes);
      }
      body = concatBodies(parts);
    }
    if (cur.state.lastOffset + body.byteLength > ADMISSION_HARD_LIMIT)
      throw new Error("admission 日志已达 32 MiB 硬上限，拒绝追加");
    if (
      opts.normalAdmitsOnly &&
      cur.state.lastOffset + body.byteLength > ADMISSION_NORMAL_LIMIT
    )
      throw new Error(
        "admission 普通 admit 已达 24 MiB 预留边界，请切换纪元后继续写入"
      );
    try {
      await append(
        key,
        opts.fixedBody ? opts.fixedBody.offset : cur.state.lastOffset,
        body,
        "application/octet-stream",
        {
          signal: opts.signal,
        }
      );
      return (await readAdmission(ctx, { signal: opts.signal })).state;
    } catch (err) {
      lastErr = err;
      if (opts.signal?.aborted) checkAbort(opts.signal);
      if (
        err instanceof RemoteError &&
        (err.code === "ObjectNotAppendable" || err.code === "FileAlreadyExists")
      )
        throw new AdmissionCorruptError(
          "admission 对象不可追加（疑似被覆盖），fail-closed 停止"
        );
      try {
        const probed = await readAdmission(ctx, { signal: opts.signal });
        // 若 opId 已落账或位置已被他人推进，下一轮循环重读状态机决定
        if (
          probed.state.lastOffset !== cur.state.lastOffset ||
          isAppendPositionConflict(err)
        )
          continue;
      } catch {
        if (opts.signal?.aborted) checkAbort(opts.signal);
      }
      if (!isAppendPositionConflict(err) && !ambiguousNetError(err)) throw err;
    }
  }
  throw lastErr ?? new Error("admission 追加冲突重试耗尽");
}

function ambiguousNetError(err: unknown): boolean {
  if (!(err instanceof RemoteError)) return err instanceof TypeError;
  return [408, 500, 502, 503, 504].includes(err.status);
}

export async function admitOutboxCommit(
  e: SyncEngine,
  row: OutboxEntry,
  signal?: AbortSignal
): Promise<{ cursor: AdmissionCursorMeta; state: AdmissionState }> {
  const { session } = e;
  const commitSha256 = row.commitBytesSha256;
  if (!commitSha256) throw new Error("Outbox 缺少 commitBytesSha256");
  const deviceId = e.deviceId;
  const ck = commitKeyFor(deviceId, row.seq, session.epochId);
  await casAppendAdmission(e, {
    signal,
    normalAdmitsOnly: true,
    build: async (s) => {
      const curSeq = s.admittedSeq[deviceId] ?? 0;
      if (curSeq >= row.seq) {
        const h = s.admittedHashes.get(admitHashKey(deviceId, row.seq));
        if (h !== commitSha256)
          throw new AdmissionCorruptError(
            "admission 已有同设备同序号但不同哈希的 admit（分叉）"
          );
        return null;
      }
      if (s.status !== "PUBLISHING") throw new EpochFrozenError(s.status);
      // 每次 CAS 重读后的有效前缀上验证因果依赖与序号连续性；未就绪则本轮暂缓、保留 Outbox
      if (curSeq + 1 !== row.seq) return null;
      if (!row.commitBytes)
        throw new Error("Outbox 缺少已冻结 commitBytes，拒绝 admit");
      const rawCommit = new Uint8Array(row.commitBytes);
      if ((await sha256(rawCommit)) !== commitSha256)
        throw new Error("Outbox commitBytes 哈希与记录不符");
      const commit = await readCommit(session, rawCommit, deviceId, row.seq);
      const causalReady = Object.entries(commit.seen).every(
        ([d, n]) => (s.admittedSeq[d] ?? 0) >= n
      );
      if (!causalReady) return null;
      return [
        {
          type: "admit",
          deviceId,
          seq: row.seq,
          commitKey: ck,
          commitSha256,
        },
      ];
    },
  });
  const final = await readAdmission(e, { signal });
  const fs2 = final.state;
  if (
    (fs2.admittedSeq[deviceId] ?? 0) < row.seq ||
    fs2.admittedHashes.get(admitHashKey(deviceId, row.seq)) !== commitSha256
  ) {
    if (fs2.status !== "PUBLISHING")
      throw new EpochFrozenError(
        fs2.status,
        "Outbox commit 未能在冻结前进入 admission 有效前缀，保留 Outbox 待重试"
      );
    throw new Error(
      "Outbox admit 因果依赖未就绪或未在 frontier 生效，保留 Outbox 待重试"
    );
  }
  return { cursor: admissionCursorOf(fs2), state: fs2 };
}

export async function freezeAdmission(
  ctx: AdmissionContext,
  args: {
    rotationId: string;
    targetEpoch: number;
    targetEpochId: string;
    fixedRow?: { offset: number; bytes: Bytes };
    signal?: AbortSignal;
  }
): Promise<AdmissionState> {
  await readAdmission(ctx, { full: true, signal: args.signal });
  await casAppendAdmission(ctx, {
    signal: args.signal,
    fullFirst: true,
    ...(args.fixedRow
      ? {
          fixedBody: {
            offset: args.fixedRow.offset,
            body: args.fixedRow.bytes,
          },
        }
      : {
          build: (s: AdmissionState) => {
            if (
              s.status === "FROZEN" &&
              s.activeFreeze?.rotationId === args.rotationId
            )
              return null;
            if (s.status !== "PUBLISHING")
              throw new EpochFrozenError(
                s.status,
                "已有其他密钥撤销正在冻结或提交，本次发起退出"
              );
            return [
              {
                type: "freeze",
                rotationId: args.rotationId,
                targetEpoch: args.targetEpoch,
                targetEpochId: args.targetEpochId,
              },
            ];
          },
        }),
  });
  const after = (await readAdmission(ctx, { full: true, signal: args.signal }))
    .state;
  if (
    after.status !== "FROZEN" ||
    after.activeFreeze?.rotationId !== args.rotationId
  )
    throw new EpochFrozenError(
      after.status === "PUBLISHING" ? "FROZEN" : after.status,
      "本机 freeze 未生效（被其他发起者先冻结）"
    );
  return after;
}

export async function openAdmission(
  ctx: AdmissionContext,
  args: { rotationId: string; reason?: string; signal?: AbortSignal }
): Promise<{ opened: boolean; state: AdmissionState }> {
  await readAdmission(ctx, { full: true, signal: args.signal });
  await casAppendAdmission(ctx, {
    signal: args.signal,
    fullFirst: true,
    build: (s) => {
      if (s.status === "COMMITTING") return null;
      if (s.status === "PUBLISHING") return null;
      if (s.activeFreeze?.rotationId !== args.rotationId) return null;
      return [
        {
          type: "open",
          rotationId: args.rotationId,
          ...(args.reason ? { reason: args.reason.slice(0, 180) } : {}),
        },
      ];
    },
  });
  const after = (await readAdmission(ctx, { full: true, signal: args.signal }))
    .state;
  return { opened: after.status === "PUBLISHING", state: after };
}

export type CommitIntentCandidate = {
  targetEpoch: number;
  targetEpochId: string;
  rootRecordSha256: string;
  rootRecordKey: string;
  candidateKey: string;
  candidateLineSha256: string;
  expectedKeyWrapPosition: number;
  sourceKeyWrapByteLength: number;
  sourceKeyWrapLogSha256: string;
};

export async function commitIntentAdmission(
  ctx: AdmissionContext,
  args: {
    rotationId: string;
    candidate: CommitIntentCandidate;
    candidateLineBytesLength: number;
    sourceWrapRows: number;
    signal?: AbortSignal;
  }
): Promise<AdmissionState> {
  assertWrapLogAppendCapacity(
    args.candidate.expectedKeyWrapPosition,
    args.sourceWrapRows,
    args.candidateLineBytesLength
  );
  if (args.sourceWrapRows + 10 > 10000)
    throw new Error(
      "key-wrap 日志剩余行数不足 10 行安全余量，禁止进入 COMMITTING"
    );
  if (
    args.candidate.expectedKeyWrapPosition !==
    args.candidate.sourceKeyWrapByteLength
  )
    throw new Error("expectedKeyWrapPosition 必须等于源 key-wrap 当前字节长度");
  await readAdmission(ctx, { full: true, signal: args.signal });
  await casAppendAdmission(ctx, {
    signal: args.signal,
    fullFirst: true,
    build: async (s) => {
      if (s.activeFreeze?.rotationId !== args.rotationId)
        throw new EpochFrozenError(
          "COMMITTING",
          "当前 admission 冻结不属于本次轮换"
        );
      // 铁证核验：直接读取真实 key-wrap 原始字节并核对候选绑定的前缀哈希
      const rawObj = await ctx.remote.get(keyWrapV2LogPath, {
        signal: args.signal,
      });
      const raw = rawObj
        ? (new Uint8Array(rawObj.body) as Bytes)
        : new Uint8Array(0);
      if (raw.byteLength < args.candidate.expectedKeyWrapPosition)
        throw new AdmissionCorruptError(
          "key-wrap 日志长度小于候选位置（回退）"
        );
      const [fullSha, prefixSha] = await Promise.all([
        sha256(raw),
        sha256(raw.slice(0, args.candidate.expectedKeyWrapPosition)),
      ]);
      if (
        fullSha !== args.candidate.sourceKeyWrapLogSha256 &&
        prefixSha !== args.candidate.sourceKeyWrapLogSha256
      )
        throw new AdmissionCorruptError(
          "候选 sourceKeyWrapLogSha256 与当前真实 key-wrap 前缀哈希不符"
        );
      const histMatch = s.intents.some(
        (i) =>
          i.rotationId === args.rotationId &&
          i.candidateLineSha256 === args.candidate.candidateLineSha256 &&
          i.expectedKeyWrapPosition ===
            args.candidate.expectedKeyWrapPosition &&
          i.targetEpochId === args.candidate.targetEpochId &&
          i.rootRecordSha256 === args.candidate.rootRecordSha256
      );
      if (histMatch) return null;
      if (s.status === "COMMITTING") {
        const prev = s.lastIntent;
        if (!prev)
          throw new AdmissionCorruptError("COMMITTING 缺少上一条有效 intent");
        const pos = prev.expectedKeyWrapPosition;
        if (pos >= raw.byteLength)
          throw new Error(
            "上一条 intent 的 key-wrap 争议位置仍空缺，禁止创建 revision+1"
          );
        let end = pos;
        while (end < raw.byteLength && raw[end] !== 0x0a) end++;
        if (end >= raw.byteLength)
          throw new AdmissionCorruptError(
            "争议位置存在残缺行，拒绝重包 revision+1"
          );
        const occLineSha = await sha256(raw.subarray(pos, end + 1));
        if (
          occLineSha === args.candidate.candidateLineSha256 ||
          occLineSha === prev.candidateLineSha256
        )
          return null;
        if (args.candidate.expectedKeyWrapPosition !== raw.byteLength)
          throw new AdmissionCorruptError(
            "revision+1 新候选未绑定当前真实 key-wrap 尾部位置"
          );
        return [
          {
            type: "commit-intent",
            rotationId: args.rotationId,
            revision: s.lastRevision + 1,
            ...args.candidate,
          },
        ];
      }
      if (s.status !== "FROZEN")
        throw new EpochFrozenError(
          "FROZEN",
          "admission 未处于 FROZEN，不能提交 commit-intent"
        );
      if (
        args.candidate.expectedKeyWrapPosition < 0 ||
        args.candidate.expectedKeyWrapPosition > raw.byteLength
      )
        throw new Error("初始 commit-intent 位置超出当前 key-wrap 有效尾部");
      return [
        {
          type: "commit-intent",
          rotationId: args.rotationId,
          revision: 1,
          ...args.candidate,
        },
      ];
    },
  });
  const after = (await readAdmission(ctx, { full: true, signal: args.signal }))
    .state;
  if (
    after.status !== "COMMITTING" ||
    !after.intents.some(
      (i) =>
        i.candidateLineSha256 === args.candidate.candidateLineSha256 &&
        i.expectedKeyWrapPosition === args.candidate.expectedKeyWrapPosition
    )
  )
    throw new Error("commit-intent 未生效");
  return after;
}

const VERIFIED_EPOCH_BINDINGS_META_KEY = "verifiedEpochBindings";
const VERIFIED_EPOCH_BINDINGS_LIMIT = 64;
const verifiedEpochBindingMemCache = new Map<string, EffectiveIntent>();

export function clearVerifiedEpochBindingCache(): void {
  verifiedEpochBindingMemCache.clear();
}

async function computeEpochRotateProofKey(args: {
  vaultId: string;
  genesisSha256: string;
  sourceEpoch: number;
  sourceEpochId?: string;
  row: KeyWrapV2Entry;
  positionInWrap: number;
  sourcePrefixSha256: string;
  candidateLineSha256: string;
  cursorAnchor: string;
}): Promise<string> {
  return sha256(
    utf8(
      `${args.vaultId}|${args.genesisSha256}|${args.sourceEpoch}|${args.sourceEpochId ?? "root"}|${args.row.epoch}|${args.row.epochId}|${args.positionInWrap}|${args.sourcePrefixSha256}|${args.candidateLineSha256}|${args.row.rootRecordSha256}|${args.cursorAnchor}`
    )
  );
}

export async function verifyEpochRotateAdmissionBinding(args: {
  remote: RemoteStore;
  sourceAuthKey?: CryptoKey;
  sourceEpoch: number;
  sourceEpochId?: string;
  row: KeyWrapV2Entry;
  rawCandidateLineWithNl: Bytes;
  positionInWrap: number;
  sourceWrapPrefixBytes: Bytes;
  signal?: AbortSignal;
  state?: StateStore;
  bypassProofCache?: boolean;
}): Promise<EffectiveIntent> {
  // 12. Cryptographically pinned proof cache for immutable historical epoch-rotate bindings.
  // Defaults to fail-closed (bypassProofCache = true); only explicit cached-restore callers opt in.
  const bypass = args.bypassProofCache !== false;
  let proofKey: string | undefined;
  let genesisForCache: string | undefined;
  if (args.state && args.row.rootRecordSha256 && args.row.epochId) {
    const pin = await args.state.getV2VaultPin();
    if (pin?.genesisSha256) {
      genesisForCache = pin.genesisSha256;
      const mapKey = `${args.row.vaultId}:${pin.genesisSha256}:${args.sourceEpoch}:${args.sourceEpochId ?? "root"}`;
      const savedCursor = (await args.state.getAdmissionCursors())[mapKey];
      const cursorAnchor = savedCursor
        ? await sha256(utf8(JSON.stringify(savedCursor)))
        : "no-cursor";
      const sourcePrefixSha256 = await sha256(args.sourceWrapPrefixBytes);
      const candidateLineSha256 = await sha256(args.rawCandidateLineWithNl);
      proofKey = await computeEpochRotateProofKey({
        vaultId: args.row.vaultId,
        genesisSha256: pin.genesisSha256,
        sourceEpoch: args.sourceEpoch,
        ...(args.sourceEpochId !== undefined
          ? { sourceEpochId: args.sourceEpochId }
          : {}),
        row: args.row,
        positionInWrap: args.positionInWrap,
        sourcePrefixSha256,
        candidateLineSha256,
        cursorAnchor,
      });
      if (!bypass) {
        const memHit = verifiedEpochBindingMemCache.get(proofKey);
        if (memHit) return memHit;
        const stored = await args.state.getMeta<
          Record<string, EffectiveIntent>
        >(VERIFIED_EPOCH_BINDINGS_META_KEY);
        const persisted =
          stored && typeof stored === "object" && !Array.isArray(stored)
            ? stored[proofKey]
            : undefined;
        if (
          persisted &&
          persisted.targetEpochId === args.row.epochId &&
          persisted.targetEpoch === args.row.epoch &&
          persisted.rootRecordSha256 === args.row.rootRecordSha256 &&
          persisted.rootRecordKey === args.row.rootRecordKey &&
          persisted.candidateLineSha256 === candidateLineSha256 &&
          persisted.expectedKeyWrapPosition === args.positionInWrap &&
          persisted.sourceKeyWrapByteLength === args.positionInWrap &&
          persisted.sourceKeyWrapLogSha256 === sourcePrefixSha256
        ) {
          verifiedEpochBindingMemCache.set(proofKey, persisted);
          return persisted;
        }
      }
    }
  }
  const lines = await readFullAdmissionDirect(
    args.remote,
    admissionKeyFor(args.sourceEpochId),
    args.sourceAuthKey,
    args.sourceEpoch,
    args.sourceEpochId,
    args.signal
  );
  if (args.state) {
    const pin = await args.state.getV2VaultPin();
    const genesis = pin ? pin.genesisSha256 : "no-genesis";
    const mapKey = `${args.row.vaultId}:${genesis}:${args.sourceEpoch}:${args.sourceEpochId ?? "root"}`;
    const saved = (await args.state.getAdmissionCursors())[mapKey];
    if (saved) assertCursorPinnedOn(lines, computeAdmissionState(lines), saved);
  }
  const matched = await matchIntentBinding(lines, args);
  if (args.state && proofKey && genesisForCache) {
    verifiedEpochBindingMemCache.set(proofKey, matched);
    if (verifiedEpochBindingMemCache.size > VERIFIED_EPOCH_BINDINGS_LIMIT) {
      const oldest = verifiedEpochBindingMemCache.keys().next().value;
      if (oldest !== undefined) verifiedEpochBindingMemCache.delete(oldest);
    }
    const existing =
      (await args.state.getMeta<Record<string, EffectiveIntent>>(
        VERIFIED_EPOCH_BINDINGS_META_KEY
      )) ?? {};
    const next: Record<string, EffectiveIntent> = {
      ...existing,
      [proofKey]: matched,
    };
    const keys = Object.keys(next);
    if (keys.length > VERIFIED_EPOCH_BINDINGS_LIMIT) {
      for (const oldKey of keys.slice(
        0,
        keys.length - VERIFIED_EPOCH_BINDINGS_LIMIT
      )) {
        delete next[oldKey];
      }
    }
    await args.state.commit({
      metaPut: { [VERIFIED_EPOCH_BINDINGS_META_KEY]: next },
    });
  }
  return matched;
}

async function readFullAdmissionDirect(
  remote: RemoteStore,
  key: string,
  authKey: CryptoKey | undefined,
  epoch: number,
  epochId: string | undefined,
  signal?: AbortSignal
): Promise<ParsedAdmissionLine[]> {
  const obj = await remote.get(key, { signal });
  if (!obj)
    throw new AdmissionCorruptError("激活绑定验证时源纪元 admission 不存在");
  const bytes = asBytes(new Uint8Array(obj.body));
  if (bytes.byteLength > ADMISSION_HARD_LIMIT)
    throw new AdmissionCorruptError("源纪元 admission 超过硬上限");
  const physical = await verifyAdmissionBytes(bytes, authKey, {
    expectedEpoch: epoch,
    expectedEpochId: epochId,
    ...(!authKey ? { allowUnverifiedMac: true } : {}),
  });
  return expandAdmissionLines(remote, physical, signal, { bypassCache: true });
}
export function matchIntentBinding(
  lines: readonly ParsedAdmissionLine[],
  args: {
    row: KeyWrapV2Entry;
    rawCandidateLineWithNl: Bytes;
    positionInWrap: number;
    sourceWrapPrefixBytes: Bytes;
  }
): Promise<EffectiveIntent> | EffectiveIntent {
  return (async () => {
    const st = computeAdmissionState(lines);
    if (!st.intents.length)
      throw new AdmissionCorruptError(
        "源 admission 没有任何有效 commit-intent"
      );
    const lineHash = await sha256(args.rawCandidateLineWithNl);
    const prefixHash = await sha256(args.sourceWrapPrefixBytes);
    for (const intent of st.intents) {
      if (
        intent.targetEpochId === args.row.epochId &&
        intent.targetEpoch === args.row.epoch &&
        intent.rootRecordSha256 === args.row.rootRecordSha256 &&
        intent.rootRecordKey === args.row.rootRecordKey &&
        intent.candidateLineSha256 === lineHash &&
        intent.expectedKeyWrapPosition === args.positionInWrap &&
        intent.sourceKeyWrapByteLength === args.positionInWrap &&
        intent.sourceKeyWrapLogSha256 === prefixHash
      ) {
        if (args.row.kind !== "epoch-rotate" || args.row.macV !== 2)
          throw new AdmissionCorruptError(
            "非 macV:2 epoch-rotate 行不得触发纪元切换绑定"
          );
        return intent;
      }
    }
    throw new AdmissionCorruptError(
      "key-wrap 的 epoch-rotate 行未匹配源 admission 的有效 commit-intent（候选哈希/位置/前缀或根哈希不符）"
    );
  })();
}

export async function readRetiredAdmission(
  ctx: AdmissionContext,
  signal?: AbortSignal
) {
  const { epoch, epochId } = epochParams(ctx.session);
  const lines = await readFullAdmissionDirect(
    ctx.remote,
    admissionKeyFor(epochId),
    ctx.session.authKey,
    epoch,
    epochId,
    signal
  );
  const state = computeAdmissionState(lines);
  assertCursorPinnedOn(lines, state, await readSavedCursor(ctx));
  return { lines, state };
}

export async function bootstrapNamespaceAdmission(
  ctx: AdmissionContext,
  args: {
    rootRecordSha256: string;
    initialDeviceId: string;
    initialCommitKey: string;
    initialCommitSha256: string;
    signal?: AbortSignal;
  }
): Promise<AdmissionState> {
  const { session, remote, state } = ctx;
  const epoch = session.epoch ?? 1;
  const epochId = session.epochId;
  if (epoch < 2 || !epochId)
    throw new Error("root-genesis bootstrap 仅用于 epoch>=2 命名空间");
  const authKey = requireAuthKey(session);
  const key = admissionKeyFor(epochId);
  const existing = await probeAdmission(ctx, {
    full: true,
    ...(args.signal ? { signal: args.signal } : {}),
  });
  if (existing) return existing.state;
  const { bytes } = await buildAdmissionRow(
    authKey,
    await admissionChainOriginHex(),
    {
      type: "bootstrap",
      mode: "root-genesis",
      baseFloors: {},
      rootRecordSha256: args.rootRecordSha256,
      initialCommit: {
        deviceId: args.initialDeviceId,
        seq: 1,
        commitKey: args.initialCommitKey,
        commitSha256: args.initialCommitSha256,
      },
    },
    { epoch, epochId, opId: randomUUID(), ts: Date.now() }
  );
  if (
    bytes.byteLength > ADMISSION_BOOTSTRAP_MAX_BYTES ||
    bytes.byteLength > MAX_ADMISSION_LINE_BYTES
  )
    throw new AdmissionBootstrapTooLargeError(bytes.byteLength);
  if (!remote.appendObject || remote.supportsAppendObject !== true)
    throw new Error("新纪元 admission 创建需要 AppendObject 能力");
  try {
    await remote.appendObject(
      key,
      0,
      bytes,
      "application/x-ndjson",
      args.signal ? { signal: args.signal } : {}
    );
  } catch (err) {
    checkAbort(args.signal);
    if (!isAppendPositionConflict(err) && !(err instanceof RemoteError))
      throw err;
  }
  const r = await readAdmission(ctx, {
    full: true,
    ...(args.signal ? { signal: args.signal } : {}),
  });
  if (r.state.admittedSeq[args.initialDeviceId] !== 1)
    throw new AdmissionCorruptError("新纪元 admission 初始 admit 未生效");
  await state.commit({
    admissionCursorPut: await cursorPutFor(ctx, r.state),
  });
  return r.state;
}
