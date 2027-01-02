import { parse } from "valibot";
import { DeviceHead, OssHeadLogEntry } from "../core/schema";
import { decode } from "../crypto/bytes";
import type { HeadLogCacheEntry, StateStore } from "../local/state-store";
import {
  checkAbort,
  isAppendPositionConflict,
  isStrongEtag,
  RemoteError,
  type RemoteStore,
} from "../remote/store";
import { headLogsRootFor } from "./epoch-ns";
import { headKey, headsFor } from "./protocol";

export const headLogs = "wugan/heads-log/";
export let HEAD_LOG_ROTATE_BYTES = 4 * 1024 * 1024;
export const HEAD_LOG_MAX_LINE_BYTES = 1024;
export function setHeadLogRotateBytesForTest(bytes: number) {
  HEAD_LOG_ROTATE_BYTES = bytes;
}
const legacyHeadPattern = /^wugan\/heads\/([a-zA-Z0-9_-]{1,128})\.json$/;

export type HeadLegacyMode = "none" | "when-empty" | "missing";

export type HeadRef = {
  deviceId: string;
  key: string;
  etag: string;
  size: number;
  modifiedAtMs: number;
  gen?: number;
  legacy: boolean;
};

export type ReadHead = {
  head: DeviceHead;
  ref: HeadRef;
  etag: string;
  size: number;
  gen?: number;
  offset?: number;
};

export type HeadContext = {
  readonly remote: RemoteStore;
  readonly state: StateStore;
  readonly epochId?: string;
};

export function headLogKey(deviceId: string, gen: number, epochId?: string) {
  if (!Number.isSafeInteger(gen) || gen < 1 || gen > 999999)
    throw new RangeError("Invalid head log generation");
  return `${headLogsRootFor(epochId)}${deviceId}.${String(gen).padStart(6, "0")}.ndjson`;
}

const headLogSuffixPattern = /^([a-zA-Z0-9_-]{1,128})\.(\d{6})\.ndjson$/;
export function parseHeadLogKey(key: string, epochId?: string) {
  const root = headLogsRootFor(epochId);
  if (!key.startsWith(root)) return null;
  const match = headLogSuffixPattern.exec(key.slice(root.length));
  if (!match) return null;
  const gen = Number(match[2]);
  if (gen < 1) return null;
  return { deviceId: match[1], gen };
}

export function parseLegacyHeadKey(key: string) {
  return legacyHeadPattern.exec(key)?.[1] ?? null;
}

export function supportsHeadLog(remote: RemoteStore) {
  return (
    remote.supportsAppendObject === true &&
    typeof remote.getRange === "function"
  );
}

function legacyRef(
  deviceId: string,
  obj: {
    key: string;
    etag: string;
    size: number;
    modifiedAtMs: number;
  }
): HeadRef {
  return { deviceId, ...obj, legacy: true };
}

async function listLegacyRefs(
  remote: RemoteStore,
  signal?: AbortSignal,
  epochId?: string
): Promise<HeadRef[]> {
  if (epochId) throw new Error("Epoch >= 2 requires head logs");
  const out: HeadRef[] = [];
  for (const obj of await remote.list(headsFor(epochId), { signal })) {
    const deviceId = parseLegacyHeadKey(obj.key);
    if (!deviceId) continue;
    out.push(legacyRef(deviceId, obj));
  }
  return out;
}

export async function listHeadRefs(
  e: HeadContext,
  options: { signal?: AbortSignal; legacy?: HeadLegacyMode | boolean } = {}
): Promise<HeadRef[]> {
  const { signal } = options;
  const legacy = e.epochId ? false : (options.legacy ?? false);
  const { remote } = e;
  if (!supportsHeadLog(remote))
    return listLegacyRefs(remote, signal, e.epochId);
  const byDevice = new Map<string, HeadRef>();
  for (const obj of await remote.list(headLogsRootFor(e.epochId), { signal })) {
    const parsed = parseHeadLogKey(obj.key, e.epochId);
    if (!parsed) continue;
    const current = byDevice.get(parsed.deviceId);
    if (current && (current.gen ?? 0) >= parsed.gen) continue;
    byDevice.set(parsed.deviceId, {
      deviceId: parsed.deviceId,
      ...obj,
      gen: parsed.gen,
      legacy: false,
    });
  }
  const fallback = legacy === "when-empty" || legacy === "missing";
  if (fallback && (legacy === "missing" || byDevice.size === 0)) {
    for (const ref of await listLegacyRefs(remote, signal, e.epochId)) {
      if (legacy === "missing" && byDevice.has(ref.deviceId)) continue;
      byDevice.set(ref.deviceId, {
        ...ref,
        legacy: true,
      });
    }
  }
  return [...byDevice.values()].sort((a, b) => a.key.localeCompare(b.key));
}

function parseEntries(
  bytes: Uint8Array,
  options: {
    deviceId: string;
    dropFragment: boolean;
    previous?: DeviceHead;
  }
) {
  let offset = 0;
  if (options.dropFragment) {
    const first = bytes.indexOf(0x0a);
    if (first < 0) throw new Error("Head 日志尾部不完整");
    offset = first + 1;
  }
  let previous = options.previous;
  let last: OssHeadLogEntry | undefined;
  while (offset < bytes.length) {
    const end = bytes.indexOf(0x0a, offset);
    if (end < 0) throw new Error("Head 日志行未以换行结尾");
    const line = bytes.subarray(offset, end);
    if (line.byteLength === 0 || line.byteLength > HEAD_LOG_MAX_LINE_BYTES)
      throw new Error("Head 日志行无效");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(line);
    const entry = parse(OssHeadLogEntry, JSON.parse(text));
    if (entry.head.deviceId !== options.deviceId)
      throw new Error("Head 日志设备身份不一致");
    if (previous) {
      if (
        entry.head.latestSeq < previous.latestSeq ||
        entry.head.minRetainedSeq < previous.minRetainedSeq
      )
        throw new Error("Head 日志进度回退");
      if (previous.status === "retired" && entry.head.status !== "retired")
        throw new Error("Head 日志状态回退");
    }
    last = entry;
    previous = entry.head;
    offset = end + 1;
  }
  if (!last) throw new Error("Head 日志缺少完整记录");
  return { last, consumed: offset };
}

async function saveCache(
  e: HeadContext,
  deviceId: string,
  entry: HeadLogCacheEntry
) {
  await e.state.updateHeadLogCache(deviceId, entry);
}

export async function readHeadLog(
  e: HeadContext,
  ref: HeadRef,
  signal?: AbortSignal
): Promise<ReadHead> {
  const { remote, state } = e;
  if (!remote.getRange) throw new Error("Remote store lacks range reads");
  if (ref.gen === undefined || ref.legacy)
    throw new Error("Not a head log reference");
  const cached = (await state.getHeadLogCache())?.[ref.deviceId];
  if (
    cached &&
    cached.gen === ref.gen &&
    cached.offset === ref.size &&
    cached.etag === ref.etag
  )
    return {
      head: cached.head,
      ref,
      etag: cached.etag,
      size: cached.offset,
      gen: ref.gen,
      offset: cached.offset,
    };
  if (cached && cached.gen === ref.gen && cached.offset > ref.size)
    throw new Error("Head 日志被截断或回退");
  let incremental =
    cached && cached.gen === ref.gen && cached.offset > 0 ? cached : undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    checkAbort(signal);
    const coldStart = Math.max(0, ref.size - 4096);
    let start = incremental ? incremental.offset : coldStart;
    let dropFragment = !incremental && start > 0;
    let previous = incremental?.head;
    for (;;) {
      checkAbort(signal);
      const ifNoneMatch =
        incremental &&
        start === incremental.offset &&
        ref.size === start &&
        isStrongEtag(incremental.etag)
          ? incremental.etag
          : undefined;
      const result = await remote.getRange(ref.key, start, {
        signal,
        ...(ifNoneMatch ? { ifNoneMatch } : {}),
      });
      if (!result) throw new Error("缺少 Head 日志对象");
      if (result.status === 304) {
        if (!ifNoneMatch || !incremental)
          throw new Error("Head 日志 Range 响应不一致");
        if (!isStrongEtag(result.etag) || result.etag !== ifNoneMatch)
          throw new Error("Head 日志 304 ETag 与已校验缓存不符");
        if (
          result.nextAppendPosition !== undefined &&
          result.nextAppendPosition !== start
        )
          throw new Error("Head 日志 304 追加位置与已读游标不符");
        if (result.totalSize !== undefined && result.totalSize !== start)
          throw new Error("Head 日志 304 长度与已读游标不符");
        if (ref.size !== start)
          throw new Error("Head 日志 304 长度与远端元数据不符");
        return {
          head: incremental.head,
          ref: { ...ref, etag: result.etag, size: start },
          etag: result.etag,
          size: start,
          gen: ref.gen,
          offset: start,
        };
      }
      if (result.status === 206) {
        if (
          result.rangeStart !== start ||
          result.rangeEnd - result.rangeStart + 1 !== result.bytes.byteLength
        )
          throw new Error("Head 日志 Range 响应不一致");
        if (result.totalSize < ref.size)
          throw new Error("Head 日志被截断或回退");
      } else if (result.status === 200) {
        if (result.totalSize < start) {
          const head = await remote.head(ref.key, signal);
          if (!head) throw new Error("缺少 Head 日志对象");
          if (head.size === result.totalSize)
            throw new Error("Head 日志被截断或回退");
          incremental = undefined;
          break;
        }
        start = 0;
        dropFragment = false;
        previous = undefined;
      }
      try {
        const parsed = parseEntries(result.bytes, {
          deviceId: ref.deviceId,
          dropFragment,
          previous,
        });
        const offset =
          result.status === 206 ? result.rangeEnd + 1 : result.totalSize;
        if (
          result.status === 200 &&
          parsed.consumed !== result.bytes.byteLength
        )
          throw new Error("Head 日志行未以换行结尾");
        const entry: HeadLogCacheEntry = {
          gen: ref.gen,
          offset,
          etag: result.etag,
          head: parsed.last.head,
        };
        await saveCache(e, ref.deviceId, entry);
        return {
          head: parsed.last.head,
          ref: { ...ref, etag: result.etag, size: offset },
          etag: result.etag,
          size: offset,
          gen: ref.gen,
          offset,
        };
      } catch (err) {
        if (
          !incremental &&
          dropFragment &&
          start > 0 &&
          ref.size - start < 65536 &&
          err instanceof Error &&
          (err.message === "Head 日志尾部不完整" ||
            err.message === "Head 日志缺少完整记录")
        ) {
          start = Math.max(0, ref.size - 65536);
          dropFragment = start > 0;
          continue;
        }
        throw err;
      }
    }
  }
  throw new Error("Head 日志读取失败");
}

export async function readHeadRef(
  e: HeadContext,
  ref: HeadRef,
  signal?: AbortSignal
): Promise<ReadHead> {
  if (!ref.legacy) return readHeadLog(e, ref, signal);
  const obj = await e.remote.get(ref.key, { signal, etag: ref.etag });
  if (!obj) throw new Error("Missing head");
  const head = parse(DeviceHead, JSON.parse(decode(new Uint8Array(obj.body))));
  if (
    head.deviceId !== ref.deviceId ||
    obj.key !== headKey(head.deviceId, e.epochId)
  )
    throw new Error("Invalid head");
  return {
    head,
    ref: { ...ref, etag: obj.etag, size: obj.size },
    etag: obj.etag,
    size: obj.size,
  };
}

export async function readHeads(
  e: HeadContext,
  refs: HeadRef[],
  signal?: AbortSignal
): Promise<ReadHead[]> {
  return Promise.all(refs.map((ref) => readHeadRef(e, ref, signal)));
}

export function encodeHeadLogEntry(entry: OssHeadLogEntry) {
  const parsed = parse(OssHeadLogEntry, entry);
  const line = `${JSON.stringify(parsed)}\n`;
  const bytes = new TextEncoder().encode(line);
  if (bytes.byteLength > HEAD_LOG_MAX_LINE_BYTES)
    throw new Error("Head 日志行过大");
  return bytes;
}

export type AppendOutcome =
  | {
      status: "appended";
      ref: HeadRef;
      entry: OssHeadLogEntry;
      etag: string;
      size: number;
    }
  | {
      status: "conflict";
      ref: HeadRef | null;
      tail: OssHeadLogEntry | null;
    };

export async function readLogTailEntry(
  e: HeadContext,
  ref: HeadRef,
  signal?: AbortSignal
): Promise<OssHeadLogEntry> {
  const tail = await readTailWindow(
    e.remote,
    ref.deviceId,
    ref.key,
    ref.size,
    signal
  );
  return tail.last;
}

async function readTailWindow(
  remote: RemoteStore,
  deviceId: string,
  key: string,
  sizeHint: number,
  signal?: AbortSignal
) {
  if (!remote.getRange) throw new Error("Remote store lacks range reads");
  let window = 4096;
  for (;;) {
    const start = Math.max(0, sizeHint - window);
    const result = await remote.getRange(key, start, { signal });
    if (!result) throw new Error("缺少 Head 日志对象");
    if (result.status === 304) throw new Error("Head 日志 Range 响应不一致");
    if (
      result.status === 206 &&
      (result.rangeStart !== start ||
        result.rangeEnd - result.rangeStart + 1 !== result.bytes.byteLength ||
        result.rangeEnd + 1 !== result.totalSize)
    )
      throw new Error("Head 日志 Range 响应不一致");
    const bytes = result.bytes;
    try {
      const parsed = parseEntries(bytes, {
        deviceId,
        dropFragment: result.status === 206 && start > 0,
        previous: undefined,
      });
      const baseOffset = result.status === 206 ? result.rangeStart : 0;
      const endOffset = baseOffset + parsed.consumed;
      return {
        last: parsed.last,
        endOffset,
        etag: result.etag,
      };
    } catch (err) {
      if (
        result.status === 206 &&
        start > 0 &&
        window < 65536 &&
        err instanceof Error &&
        (err.message === "Head 日志尾部不完整" ||
          err.message === "Head 日志缺少完整记录")
      ) {
        window = 65536;
        continue;
      }
      throw err;
    }
  }
}

export async function appendHeadLog(
  e: HeadContext,
  deviceId: string,
  entry: Omit<OssHeadLogEntry, "head" | "v"> & { head: DeviceHead },
  options: {
    signal?: AbortSignal;
    allowCreate?: boolean;
    expectedTailKind?: OssHeadLogEntry["kind"];
  } = {}
): Promise<AppendOutcome> {
  const { remote, state } = e;
  const getRange = remote.getRange?.bind(remote);
  if (!supportsHeadLog(remote) || !remote.appendObject || !getRange)
    throw new Error("Remote store does not support AppendObject");
  if (entry.head.deviceId !== deviceId)
    throw new Error("Head 日志设备身份不一致");
  const parsedEntry = parse(OssHeadLogEntry, { ...entry, v: 1 });
  const bytes = encodeHeadLogEntry(parsedEntry);
  for (let attempt = 1; ; attempt++) {
    if (attempt > 8) throw new Error("Head 日志追加冲突");
    checkAbort(options.signal);
    const latest = await listHeadRefs(e, { signal: options.signal });
    const current = latest.find(
      (ref) => ref.deviceId === deviceId && !ref.legacy
    );
    if (!current && !options.allowCreate)
      throw new Error("缺少本机 Head 日志，拒绝自动重建旧身份");

    let gen = 1;
    let position = 0;
    let beforeHead: DeviceHead | undefined;
    if (current) {
      const tailWindow = await readTailWindow(
        remote,
        deviceId,
        current.key,
        current.size,
        options.signal
      );
      gen = current.gen ?? 1;
      position = tailWindow.endOffset;
      const prevHead = tailWindow.last.head;
      beforeHead = prevHead;
      const conflictRef: HeadRef = {
        ...current,
        etag: tailWindow.etag || current.etag,
        size: position,
        gen,
      };
      if (
        options.expectedTailKind &&
        tailWindow.last.kind !== options.expectedTailKind
      )
        return { status: "conflict", ref: conflictRef, tail: tailWindow.last };
      if (entry.head.latestSeq < prevHead.latestSeq)
        throw new Error("远端 Head 领先于 Outbox（同一设备存在并发实例）");
      if (
        entry.head.minRetainedSeq < prevHead.minRetainedSeq ||
        (prevHead.status === "retired" && entry.head.status !== "retired")
      )
        throw new Error("远端 Head 状态领先，拒绝追加降级记录");
      if (entry.head.latestSeq === prevHead.latestSeq)
        return { status: "conflict", ref: conflictRef, tail: tailWindow.last };
      if (
        tailWindow.endOffset >= HEAD_LOG_ROTATE_BYTES ||
        current.size >= HEAD_LOG_ROTATE_BYTES
      ) {
        gen = (current.gen ?? 1) + 1;
        position = 0;
      }
    }
    const key = headLogKey(deviceId, gen, e.epochId);
    try {
      const result = await remote.appendObject(
        key,
        position,
        bytes,
        "application/octet-stream",
        { signal: options.signal }
      );
      const confirmed = await getRange(key, position, {
        signal: options.signal,
      });
      if (!confirmed) throw new Error("Head 日志追加后缺少对象");
      if (confirmed.status === 304)
        throw new Error("Head 日志 Range 响应不一致");
      if (
        confirmed.status === 206 &&
        (confirmed.rangeStart !== position ||
          confirmed.rangeEnd - confirmed.rangeStart + 1 !==
            confirmed.bytes.byteLength)
      )
        throw new Error("Head 日志 Range 响应不一致");
      const raw =
        confirmed.status === 200
          ? confirmed.bytes.subarray(position)
          : confirmed.bytes;
      if (raw.byteLength < bytes.byteLength)
        throw new Error("Head 日志写入校验失败");
      if (!equalBytes(raw.subarray(0, bytes.byteLength), bytes))
        throw new Error("Head 日志写入校验失败");
      const tail = parseEntries(raw, {
        deviceId,
        dropFragment: false,
        previous: beforeHead,
      });
      const offset = position + tail.consumed;
      const etag = confirmed.etag || result.etag;
      if (!etag) throw new Error("Head 日志追加后缺少 ETag");
      await state.updateHeadLogCache(deviceId, {
        gen,
        offset,
        etag,
        head: tail.last.head,
      });
      const nextRef: HeadRef = {
        deviceId,
        key,
        etag,
        size: offset,
        modifiedAtMs: Date.now(),
        gen,
        legacy: false,
      };
      return {
        status: "appended",
        ref: nextRef,
        entry: parsedEntry,
        etag,
        size: offset,
      };
    } catch (err) {
      if (
        err instanceof RemoteError &&
        (err.code === "ObjectNotAppendable" || err.code === "FileAlreadyExists")
      )
        throw new Error("Head 日志对象不可追加（可能被外部覆盖），已停止同步");
      if (!isAppendPositionConflict(err)) throw err;
    }
  }
}

function equalBytes(a: Uint8Array, b: Uint8Array) {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}
