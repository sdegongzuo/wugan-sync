import type { OutboxEntry } from "../core/schema";
import type { KeyWrapV2Entry } from "../core/schema-v2";
import { type Bytes, concat, randomUUID, sha256, utf8 } from "../crypto/bytes";
import type { AdmissionCursorMeta, StateStore } from "../local/state-store";
import {
  checkAbort,
  isAppendPositionConflict,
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
import type { SyncEngine } from "./engine";
import {
  ADMISSION_BOOTSTRAP_LOCK_KEY,
  admissionKeyFor,
  commitKeyFor,
} from "./epoch-ns";
import { orderCommits } from "./fold";
import { listHeadRefs, readHeads, supportsHeadLog } from "./head-store";
import { commitKey, readCommit } from "./protocol";
import { loadSnapshot, snapshotsRootFor } from "./snapshot-manager";
import type { VaultSession } from "./vault";
import { assertWrapLogAppendCapacity } from "./vault-v2";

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
  const st = computeAdmissionState(lines);
  const saved = await ctx.state.getMeta<AdmissionCursorMeta>("admissionCursor");
  assertCursorPinnedOn(lines, st, saved);
  cacheByState.set(ctx.state, { epochId, lines, state: st });
  if (await ctx.state.getMeta<boolean>("admissionEnabled"))
    activeSet.add(ctx.state);
  return { state: st, lines, fromFull: true };
}

export async function readAdmission(
  ctx: AdmissionContext,
  opts: { full?: boolean; signal?: AbortSignal } = {}
): Promise<AdmissionReadResult> {
  checkAbort(opts.signal);
  const key = admissionKeyFor(ctx.session.epochId);
  const { epoch, epochId } = epochParams(ctx.session);
  const saved = await ctx.state.getMeta<AdmissionCursorMeta>("admissionCursor");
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
  });
  if (!range) {
    cacheByState.delete(ctx.state);
    throw new AdmissionCorruptError("已初始化的 admission 日志在远端消失");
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
      const st = computeAdmissionState(lines);
      assertCursorPinnedOn(lines, st, saved);
      cacheByState.set(ctx.state, { epochId, lines, state: st });
      return { state: st, lines, fromFull: true };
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
  cacheByState.set(ctx.state, { epochId, lines: merged, state: st });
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
    await readAdmission(ctx, { signal, full: true });
    await ctx.state.commit({
      metaPut: {
        admissionEnabled: true,
        admissionCursor: admissionCursorOf((await readAdmission(ctx)).state),
      },
    });
    activeSet.add(ctx.state);
    return true;
  }
  return false;
}

async function assertOssWritePreconditions(
  ctx: AdmissionContext,
  opts: { allowUnknownVersioning?: boolean; signal?: AbortSignal }
) {
  if (!supportsHeadLog(ctx.remote) || !ctx.remote.appendObject)
    throw new Error("admission 需要支持 AppendObject 与 getRange 的远端存储");
  if (typeof ctx.remote.bucketVersioning === "function") {
    const v = (await ctx.remote.bucketVersioning(opts.signal)) ?? "unknown";
    if (v !== "disabled" && !(v === "unknown" && opts.allowUnknownVersioning))
      throw new Error(
        `桶版本控制状态为 ${v}，admission 迁移与写入要求版控 disabled`
      );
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
  initialBytesSha256: string;
  initialBytesLength: number;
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
    if (p?.v !== 1 || typeof p.initialBytesSha256 !== "string")
      throw new Error("bad");
    return p;
  } catch {
    throw new AdmissionCorruptError(
      "admission-bootstrap.lock 格式损坏，拒绝继续"
    );
  }
}

export async function bootstrapEpoch1Admission(
  ctx: AdmissionContext,
  args: {
    confirmedByUser: boolean;
    allowUnknownVersioning?: boolean;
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
      metaPut: {
        admissionEnabled: true,
        admissionCursor: admissionCursorOf(existing.state),
      },
      metaDelete: ["pendingAdmissionBootstrap"],
    });
    return { state: existing.state, alreadyInitialized: true };
  }

  const savedPending = await state.getMeta<{
    bytesBase64: string;
    sha256: string;
    length: number;
  }>("pendingAdmissionBootstrap");
  const priorLock = await readBootstrapLock(remote, args.signal);
  let initialBytes: Bytes;
  let initialSha: string;

  if (priorLock) {
    if (!savedPending)
      throw new AdmissionBootstrapInProgressError(
        "远端存在其他进程创建的迁移锁，但本机没有对应初始字节；请稍后重试或用发起迁移的设备恢复"
      );
    initialBytes = b64ToBytes(savedPending.bytesBase64);
    initialSha = await sha256(initialBytes);
    if (
      initialSha !== priorLock.initialBytesSha256 ||
      initialBytes.byteLength !== priorLock.initialBytesLength ||
      initialSha !== savedPending.sha256
    )
      throw new AdmissionCorruptError(
        "本地待恢复 bootstrap 字节与远端迁移锁承诺不符"
      );
  } else {
    const approved =
      args.confirmedByUser ||
      (await state.getMeta<number>("admissionC8ConfirmedAtMs")) !== undefined;
    if (!approved) throw new AdmissionBootstrapConfirmationRequiredError();
    await assertOssWritePreconditions(ctx, {
      allowUnknownVersioning: args.allowUnknownVersioning,
      signal: args.signal,
    });

    const headRefs = await listHeadRefs(
      { remote, state },
      { signal: args.signal, legacy: "missing" }
    );
    const heads = (
      await readHeads({ remote, state }, headRefs, args.signal)
    ).map((h) => h.head);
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
        checkAbort(args.signal);
        const ck = commitKey(h.deviceId, seq);
        const obj = await remote.get(ck, { signal: args.signal });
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
      for (const obj of await remote.list(snapshotsRootFor(), {
        signal: args.signal,
      })) {
        try {
          candidates.push(
            await loadSnapshot(
              { remote, session } as unknown as SyncEngine,
              obj,
              args.signal
            )
          );
        } catch {}
      }
      const ok = candidates.some(
        (snap) =>
          snap.guard === "strict-v1" &&
          Object.entries(baseFloors).every(([d, f]) => (snap.seen[d] ?? 0) >= f)
      );
      if (!ok)
        throw new Error(
          "存在已归档旧 commit，但缺少覆盖 floor 的快照，拒绝 bootstrap"
        );
    }

    const prev0 = await admissionChainOriginHex();
    const authKey = requireAuthKey(session);
    const builtBytes: Bytes[] = [];
    let prev = prev0;
    const pushRow = async (fields: Record<string, unknown>) => {
      const { bytes } = await buildAdmissionRow(authKey, prev, fields, {
        epoch: 1,
        epochId: null,
        opId: randomUUID(),
        ts: Date.now(),
      });
      builtBytes.push(bytes);
      prev = await sha256(bytes);
    };
    await pushRow({ type: "bootstrap", mode: "epoch1-migration", baseFloors });
    for (const a of initialAdmits) {
      await pushRow({
        type: "admit",
        deviceId: a.deviceId,
        seq: a.seq,
        commitKey: commitKey(a.deviceId, a.seq),
        commitSha256: a.commitSha256,
      });
    }
    initialBytes = concat(...builtBytes);
    if (initialBytes.byteLength > ADMISSION_BOOTSTRAP_MAX_BYTES)
      throw new AdmissionBootstrapTooLargeError(initialBytes.byteLength);
    initialSha = await sha256(initialBytes);

    await assertOssWritePreconditions(ctx, {
      allowUnknownVersioning: args.allowUnknownVersioning,
      signal: args.signal,
    });
    await state.commit({
      metaPut: {
        admissionC8ConfirmedAtMs: Date.now(),
        pendingAdmissionBootstrap: {
          bytesBase64: bytesToB64(initialBytes),
          sha256: initialSha,
          length: initialBytes.byteLength,
        },
      },
    });

    const lockBody: BootstrapLockRecord = {
      v: 1,
      vaultId: session.vaultId,
      bootstrapId: randomUUID(),
      initialBytesSha256: initialSha,
      initialBytesLength: initialBytes.byteLength,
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
        err instanceof RemoteError &&
        (err.status === 409 || err.status === 412)
      ) {
        const winner = await readBootstrapLock(remote, args.signal);
        if (!winner || winner.initialBytesSha256 !== initialSha)
          throw new AdmissionBootstrapInProgressError(
            "另一设备正在并发执行 admission 初始化，已停止本机本次迁移并稍后重读结果"
          );
      } else throw err;
    }
  }
  // 关键：必须用 appendObject(position=0) 创建 Appendable 对象，不能用 put
  const append = remote.appendObject?.bind(remote);
  if (!append) throw new Error("远端缺少 appendObject");
  await assertOssWritePreconditions(ctx, {
    allowUnknownVersioning: args.allowUnknownVersioning,
    signal: args.signal,
  });
  try {
    await append(
      admissionKeyFor(),
      0,
      initialBytes,
      "application/octet-stream",
      {
        signal: args.signal,
      }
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
    }
  }
  const verified = await fullRead(ctx, { signal: args.signal });
  const fullObj = await remote.get(admissionKeyFor(), { signal: args.signal });
  if (!fullObj || verified.state.totalBytes < initialBytes.byteLength)
    throw new AdmissionBootstrapInProgressError(
      "admission 初始内容尚未完整可见"
    );
  const firstSlice = new Uint8Array(
    fullObj.body.slice(0, initialBytes.byteLength)
  );
  if ((await sha256(firstSlice)) !== initialSha)
    throw new AdmissionCorruptError("admission 初始前缀与本次初始化字节不一致");
  await state.commit({
    metaPut: {
      admissionEnabled: true,
      admissionCursor: admissionCursorOf(verified.state),
    },
    metaDelete: ["pendingAdmissionBootstrap"],
  });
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
  if (await isAdmissionActive(ctx, opts.signal)) return true;
  const lock = await ctx.remote.head(ADMISSION_BOOTSTRAP_LOCK_KEY, opts.signal);
  if (lock) throw new AdmissionBootstrapInProgressError();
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
    build: (st: AdmissionState) => Record<string, unknown>[] | null;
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
    const fieldsList = opts.build(cur.state);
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
    const body = concatBodies(parts);
    if (cur.state.totalBytes + body.byteLength > ADMISSION_HARD_LIMIT)
      throw new Error("admission 日志已达 32 MiB 硬上限，拒绝追加");
    if (
      opts.normalAdmitsOnly &&
      cur.state.totalBytes + body.byteLength > ADMISSION_NORMAL_LIMIT
    )
      throw new Error(
        "admission 普通 admit 已达 24 MiB 预留边界，请切换纪元后继续写入"
      );
    try {
      await append(
        key,
        cur.state.lastOffset,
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
    build: (s) => {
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
      if (curSeq + 1 !== row.seq)
        throw new Error(
          `Outbox 序号 ${row.seq} 与 admission frontier ${curSeq} 不连续`
        );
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
      "Outbox admit 未在 admission frontier 生效，保留 Outbox 待重试"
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
    signal?: AbortSignal;
  }
): Promise<AdmissionState> {
  await readAdmission(ctx, { full: true, signal: args.signal });
  await casAppendAdmission(ctx, {
    signal: args.signal,
    fullFirst: true,
    build: (s) => {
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
    build: (s) => {
      if (s.activeFreeze?.rotationId !== args.rotationId)
        throw new EpochFrozenError(
          "COMMITTING",
          "当前 admission 冻结不属于本次轮换"
        );
      if (s.status === "COMMITTING") {
        const li = s.lastIntent;
        if (
          li &&
          li.targetEpochId === args.candidate.targetEpochId &&
          li.rootRecordSha256 === args.candidate.rootRecordSha256 &&
          li.candidateLineSha256 === args.candidate.candidateLineSha256 &&
          li.expectedKeyWrapPosition === args.candidate.expectedKeyWrapPosition
        )
          return null;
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
    after.lastIntent?.candidateLineSha256 !==
      args.candidate.candidateLineSha256 ||
    after.lastIntent.revision !==
      (after.intents[after.intents.length - 1]?.revision ?? 1)
  )
    throw new Error("commit-intent 未生效或与最新 revision 不符");
  return after;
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
}): Promise<EffectiveIntent> {
  const lines = await readFullAdmissionDirect(
    args.remote,
    admissionKeyFor(args.sourceEpochId),
    args.sourceAuthKey,
    args.sourceEpoch,
    args.sourceEpochId,
    args.signal
  );
  return matchIntentBinding(lines, args);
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
  return verifyAdmissionBytes(bytes, authKey, {
    expectedEpoch: epoch,
    expectedEpochId: epochId,
    ...(!authKey ? { allowUnverifiedMac: true } : {}),
  });
}

function matchIntentBinding(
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
    metaPut: { admissionCursor: admissionCursorOf(r.state) },
  });
  return r.state;
}

export async function backfillAdmissionToHeads(
  ctx: AdmissionContext,
  opts: { signal?: AbortSignal } = {}
): Promise<AdmissionState> {
  await readAdmission(ctx, { full: true, signal: opts.signal });
  for (let round = 0; round < 20; round++) {
    checkAbort(opts.signal);
    const refs = await listHeadRefs(
      {
        remote: ctx.remote,
        state: ctx.state,
        ...(ctx.session.epochId ? { epochId: ctx.session.epochId } : {}),
      },
      { legacy: "missing", signal: opts.signal }
    );
    const heads = await readHeads(
      {
        remote: ctx.remote,
        state: ctx.state,
        ...(ctx.session.epochId ? { epochId: ctx.session.epochId } : {}),
      },
      refs,
      opts.signal
    );
    const cur0 = await readAdmission(ctx, { signal: opts.signal });
    if (cur0.state.status !== "PUBLISHING") return cur0.state;
    const missing: { deviceId: string; seq: number; commitSha256: string }[] =
      [];
    for (const { head } of heads) {
      if (head.status === "retired") continue;
      const from = (cur0.state.admittedSeq[head.deviceId] ?? 0) + 1;
      for (
        let seq = from;
        seq <= head.latestSeq && missing.length < 100;
        seq++
      ) {
        const ck = commitKeyFor(head.deviceId, seq, ctx.session.epochId);
        const obj = await ctx.remote.get(ck, { signal: opts.signal });
        if (!obj) throw new Error(`Backfill commit missing: ${ck}`);
        missing.push({
          deviceId: head.deviceId,
          seq,
          commitSha256: await sha256(new Uint8Array(obj.body) as Bytes),
        });
      }
      if (missing.length >= 100) break;
    }
    if (!missing.length)
      return (await readAdmission(ctx, { full: true, signal: opts.signal }))
        .state;
    await casAppendAdmission(ctx, {
      signal: opts.signal,
      normalAdmitsOnly: true,
      build: (s) => {
        if (s.status !== "PUBLISHING") return null;
        const rows: Record<string, unknown>[] = [];
        const seqCursor = { ...s.admittedSeq };
        for (const m of missing) {
          if (m.seq !== (seqCursor[m.deviceId] ?? 0) + 1) continue;
          rows.push({
            type: "admit",
            deviceId: m.deviceId,
            seq: m.seq,
            commitKey: commitKeyFor(m.deviceId, m.seq, ctx.session.epochId),
            commitSha256: m.commitSha256,
          });
          seqCursor[m.deviceId] = m.seq;
        }
        return rows;
      },
    });
  }
  return (await readAdmission(ctx, { signal: opts.signal })).state;
}
