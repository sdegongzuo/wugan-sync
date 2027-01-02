import { isBlameTextPath } from "../core/blame";
import { normalizeSyncPath } from "../core/path";
import type { BlobRef, Op } from "../core/schema";
import { unpackFile } from "../crypto/blob";
import { type Bytes, decode, sha256 } from "../crypto/bytes";
import { checkAbort } from "../remote/store";
import {
  isRecordLineBlameEnabled,
  loadCommitBlame,
  stageFileBlame,
} from "./blame";
import type { SyncEngine } from "./engine";
import { commitsRootFor } from "./epoch-ns";
import { blobKey, readCommit, required } from "./protocol";

export type HistoryKind = "put" | "rename" | "delete";
export type HistoryVersion = {
  path: string;
  deviceId: string;
  seq: number;
  createdAtMs: number;
  kind: HistoryKind;
  blob?: BlobRef;
  mtimeMs?: number;
  from?: string;
  to?: string;
};
export type DeletedRecord = HistoryVersion & { restorable: boolean };
export type HistoryQuery = { offset?: number; limit?: number };
export type DeletedQuery = HistoryQuery & {
  path?: string;
  fromMs?: number;
  toMs?: number;
};
type IndexedCommit = {
  deviceId: string;
  seq: number;
  createdAtMs: number;
  seen: Record<string, number>;
  ops: Op[];
};
type TimelineEvent = HistoryVersion & {
  identity: number;
  order: number;
  restorable: boolean;
};
const relativeCommitPattern = /^([a-zA-Z0-9_-]+)\/(\d{12})\.json\.gz\.enc$/;
const batchSize = 8;
const indexCaches = new WeakMap<
  SyncEngine,
  Map<string, { etag: string; commit: IndexedCommit }>
>();
function stamp(ms: number) {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
async function loadIndexedCommits(engine: SyncEngine, signal?: AbortSignal) {
  const root = commitsRootFor(engine.session.epochId);
  const list = await engine.remote.list(root, { signal });
  const items: { deviceId: string; seq: number; key: string; etag: string }[] =
    [];
  for (const obj of list) {
    if (!obj.key.startsWith(root)) continue;
    const match = relativeCommitPattern.exec(obj.key.slice(root.length));
    if (!match) continue;
    items.push({
      deviceId: match[1],
      seq: Number(match[2]),
      key: obj.key,
      etag: obj.etag,
    });
  }
  let cache = indexCaches.get(engine);
  if (!cache) {
    cache = new Map();
    indexCaches.set(engine, cache);
  }
  const live = new Set(items.map((item) => item.key));
  for (const key of cache.keys()) if (!live.has(key)) cache.delete(key);
  const decoded: IndexedCommit[] = [];
  const missing: typeof items = [];
  for (const item of items) {
    const hit = cache.get(item.key);
    if (hit && hit.etag === item.etag) decoded.push(hit.commit);
    else missing.push(item);
  }
  for (let i = 0; i < missing.length; i += batchSize) {
    checkAbort(signal);
    const loaded = await Promise.all(
      missing.slice(i, i + batchSize).map(async (item) => {
        const bytes = await required(
          engine.remote,
          item.key,
          signal,
          item.etag
        );
        const c = await readCommit(
          engine.session,
          bytes,
          item.deviceId,
          item.seq
        );
        const commit: IndexedCommit = {
          deviceId: c.deviceId,
          seq: c.seq,
          createdAtMs: c.createdAtMs,
          seen: c.seen,
          ops: c.ops,
        };
        cache.set(item.key, { etag: item.etag, commit });
        return commit;
      })
    );
    for (const c of loaded) decoded.push(c);
  }
  return causalOrder(decoded);
}
function causalOrder(commits: IndexedCommit[]) {
  const byDevice = new Map<string, number[]>();
  for (const c of commits) {
    const list = byDevice.get(c.deviceId) ?? [];
    list.push(c.seq);
    byDevice.set(c.deviceId, list);
  }
  for (const list of byDevice.values()) list.sort((a, b) => a - b);
  const keyOf = (c: IndexedCommit) => `${c.deviceId}:${c.seq}`;
  const map = new Map<string, IndexedCommit>();
  for (const c of commits) map.set(keyOf(c), c);
  const latestAtOrBefore = (deviceId: string, seq: number) => {
    const list = byDevice.get(deviceId);
    if (!list) return undefined;
    let lo = 0;
    let hi = list.length - 1;
    let found: number | undefined;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid] <= seq) {
        found = list[mid];
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return found;
  };
  const deps = new Map<string, Set<string>>();
  const dependents = new Map<string, Set<string>>();
  const edges = (from: string, to: string) => {
    if (from === to) return;
    const out = dependents.get(from) ?? new Set<string>();
    const into = deps.get(to) ?? new Set<string>();
    if (into.has(from)) return;
    into.add(from);
    out.add(to);
    dependents.set(from, out);
    deps.set(to, into);
  };
  for (const c of commits) {
    const key = keyOf(c);
    const own = latestAtOrBefore(c.deviceId, c.seq - 1);
    if (own !== undefined) edges(`${c.deviceId}:${own}`, key);
    for (const [deviceId, seq] of Object.entries(c.seen)) {
      const dep = latestAtOrBefore(deviceId, seq);
      if (dep !== undefined) edges(`${deviceId}:${dep}`, key);
    }
  }
  const tie = (a: IndexedCommit, b: IndexedCommit) =>
    a.createdAtMs - b.createdAtMs ||
    (a.deviceId === b.deviceId ? 0 : a.deviceId < b.deviceId ? -1 : 1) ||
    a.seq - b.seq;
  const heap: IndexedCommit[] = [];
  const push = (c: IndexedCommit) => {
    heap.push(c);
    let i = heap.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (tie(heap[parent], heap[i]) <= 0) break;
      [heap[parent], heap[i]] = [heap[i], heap[parent]];
      i = parent;
    }
  };
  const pop = () => {
    const first = heap[0];
    const last = heap.pop();
    if (heap.length && last) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const left = i * 2 + 1;
        const right = left + 1;
        let smallest = i;
        if (left < heap.length && tie(heap[left], heap[smallest]) < 0)
          smallest = left;
        if (right < heap.length && tie(heap[right], heap[smallest]) < 0)
          smallest = right;
        if (smallest === i) break;
        [heap[smallest], heap[i]] = [heap[i], heap[smallest]];
        i = smallest;
      }
    }
    return first;
  };
  for (const c of commits) if (!deps.get(keyOf(c))?.size) push(c);
  const ordered: IndexedCommit[] = [];
  const done = new Set<string>();
  while (heap.length) {
    const c = pop();
    const key = keyOf(c);
    if (done.has(key)) continue;
    done.add(key);
    ordered.push(c);
    for (const next of dependents.get(key) ?? []) {
      const into = deps.get(next);
      if (!into) continue;
      into.delete(key);
      if (!into.size) {
        const target = map.get(next);
        if (target) push(target);
      }
    }
  }
  if (ordered.length < commits.length) {
    const rest = commits.filter((c) => !done.has(keyOf(c))).sort(tie);
    ordered.push(...rest);
  }
  return ordered;
}
function buildTimeline(commits: IndexedCommit[]) {
  const owner = new Map<string, number>();
  const lastOwner = new Map<string, number>();
  const lastBlob = new Map<number, BlobRef>();
  const events = new Map<number, TimelineEvent[]>();
  let nextIdentity = 1;
  let order = 0;
  const push = (identity: number, event: Omit<TimelineEvent, "order">) => {
    const list = events.get(identity) ?? [];
    list.push({ ...event, order: order++ });
    events.set(identity, list);
  };
  for (const commit of commits) {
    for (const op of commit.ops) {
      if (op.kind === "put") {
        let identity = owner.get(op.path);
        if (identity === undefined) {
          identity = nextIdentity++;
          lastBlob.set(identity, op.blob);
        } else lastBlob.set(identity, op.blob);
        owner.set(op.path, identity);
        lastOwner.set(op.path, identity);
        push(identity, {
          identity,
          path: op.path,
          deviceId: commit.deviceId,
          seq: commit.seq,
          createdAtMs: commit.createdAtMs,
          kind: "put",
          blob: op.blob,
          mtimeMs: op.mtimeMs,
          restorable: true,
        });
      } else if (op.kind === "rename") {
        let identity = owner.get(op.from) ?? lastOwner.get(op.from);
        if (identity === undefined) {
          identity = nextIdentity++;
          if (op.baseBlob) lastBlob.set(identity, op.baseBlob);
        } else if (op.baseBlob && !lastBlob.has(identity))
          lastBlob.set(identity, op.baseBlob);
        owner.delete(op.from);
        owner.set(op.to, identity);
        lastOwner.set(op.to, identity);
        if (!lastOwner.has(op.from)) lastOwner.set(op.from, identity);
        const base = op.baseBlob ?? lastBlob.get(identity);
        if (base) lastBlob.set(identity, base);
        push(identity, {
          identity,
          path: op.to,
          deviceId: commit.deviceId,
          seq: commit.seq,
          createdAtMs: commit.createdAtMs,
          kind: "rename",
          blob: base,
          from: op.from,
          to: op.to,
          restorable: !!base,
        });
      } else {
        let identity = owner.get(op.path) ?? lastOwner.get(op.path);
        if (identity === undefined) identity = nextIdentity++;
        const base = op.baseBlob ?? lastBlob.get(identity);
        if (base) lastBlob.set(identity, base);
        owner.delete(op.path);
        lastOwner.set(op.path, identity);
        push(identity, {
          identity,
          path: op.path,
          deviceId: commit.deviceId,
          seq: commit.seq,
          createdAtMs: commit.createdAtMs,
          kind: "delete",
          blob: base,
          restorable: !!base,
        });
      }
    }
  }
  return { events, lastOwner };
}
function toVersion(event: TimelineEvent): HistoryVersion {
  const version: HistoryVersion = {
    path: event.path,
    deviceId: event.deviceId,
    seq: event.seq,
    createdAtMs: event.createdAtMs,
    kind: event.kind,
  };
  if (event.blob) version.blob = event.blob;
  if (event.mtimeMs !== undefined) version.mtimeMs = event.mtimeMs;
  if (event.from !== undefined) version.from = event.from;
  if (event.to !== undefined) version.to = event.to;
  return version;
}
function sortNewestFirst(a: TimelineEvent, b: TimelineEvent) {
  return (
    b.createdAtMs - a.createdAtMs ||
    (a.deviceId === b.deviceId ? 0 : a.deviceId < b.deviceId ? -1 : 1) ||
    b.seq - a.seq ||
    b.order - a.order
  );
}
export async function pathHistory(
  engine: SyncEngine,
  input: string,
  signal?: AbortSignal,
  query: HistoryQuery = {}
): Promise<HistoryVersion[]> {
  const target = normalizeSyncPath(input).path;
  const commits = await loadIndexedCommits(engine, signal);
  const timeline = buildTimeline(commits);
  const identity = timeline.lastOwner.get(target);
  if (identity === undefined) return [];
  const out = [...(timeline.events.get(identity) ?? [])].sort(sortNewestFirst);
  const offset = query.offset ?? 0;
  const versions = out.map(toVersion);
  if (query.limit === undefined) return versions.slice(offset);
  return versions.slice(offset, offset + query.limit);
}
export async function deletedHistory(
  engine: SyncEngine,
  query: DeletedQuery = {},
  signal?: AbortSignal
): Promise<DeletedRecord[]> {
  const commits = await loadIndexedCommits(engine, signal);
  const timeline = buildTimeline(commits);
  const needle = query.path?.trim().toLowerCase() ?? "";
  const all: TimelineEvent[] = [];
  for (const list of timeline.events.values())
    for (const event of list) if (event.kind === "delete") all.push(event);
  all.sort(sortNewestFirst);
  const filtered = all.filter((event) => {
    if (needle && !event.path.toLowerCase().includes(needle)) return false;
    if (query.fromMs !== undefined && event.createdAtMs < query.fromMs)
      return false;
    if (query.toMs !== undefined && event.createdAtMs > query.toMs)
      return false;
    return true;
  });
  const offset = query.offset ?? 0;
  const sliced =
    query.limit === undefined
      ? filtered.slice(offset)
      : filtered.slice(offset, offset + query.limit);
  return sliced.map((event) => ({
    ...toVersion(event),
    restorable: event.restorable,
  }));
}
export function readVersion(
  engine: SyncEngine,
  blob: BlobRef,
  signal?: AbortSignal
): Promise<Bytes> {
  return unpackFile(
    engine.session.keys,
    engine.session.vaultId,
    blob,
    (hash, chunk) =>
      required(
        engine.remote,
        blobKey(hash, engine.session.epochId),
        signal,
        undefined,
        chunk
      ),
    engine.chunkWidth,
    engine.session.epochId
  );
}
async function taken(engine: SyncEngine, name: string) {
  if (engine.state.files.has(name)) return true;
  if (engine.state.findByFoldPath(name)) return true;
  try {
    return !!(await engine.disk.read?.(name));
  } catch {
    return true;
  }
}
export async function availableRestorePath(
  engine: SyncEngine,
  input: string,
  nowMs = Date.now()
) {
  const path = normalizeSyncPath(input).path;
  const slash = path.lastIndexOf("/");
  const dot = path.lastIndexOf(".");
  const pos = dot > slash + 1 ? dot : path.length;
  const stem = path.slice(0, pos);
  const ext = path.slice(pos);
  const base = `${stem}-恢复-${stamp(nowMs)}`;
  for (let n = 0; n < 1000; n++) {
    const name = `${base}${n ? `-${n}` : ""}${ext}`;
    if (!(await taken(engine, name))) return name;
  }
  throw new Error("无法生成恢复副本文件名");
}
async function currentHash(engine: SyncEngine, path: string) {
  const current = await engine.disk.read?.(path);
  return current ? await sha256(current.data) : null;
}
export async function restoreVersion(
  engine: SyncEngine,
  input: string,
  version: HistoryVersion,
  mode: "overwrite" | "copy",
  signal?: AbortSignal
) {
  if (!version.blob) throw new Error("该版本没有可恢复的正文");
  const blob = version.blob;
  const path = normalizeSyncPath(input).path;
  const guardResolution = async () => {
    if (await engine.state.getResolution())
      throw new Error("存在未完成的冲突解决操作，请先重试原冲突");
  };
  const guardScope = async (target: string, size?: number) => {
    if (engine.disk.ignored?.(target)) throw new Error("当前文件不在同步范围");
    if (engine.disk.exceedsLimit?.(size ?? blob.plainSize, target))
      throw new Error("文件超过当前同步大小上限");
    const known = await engine.disk.size?.(target);
    if (
      known !== null &&
      known !== undefined &&
      engine.disk.exceedsLimit?.(known, target)
    )
      throw new Error("文件超过当前同步大小上限");
  };
  await guardResolution();
  const target =
    mode === "copy" ? await availableRestorePath(engine, path) : path;
  await guardScope(target);
  let expected: string | null = null;
  if (mode === "overwrite") expected = await currentHash(engine, target);
  checkAbort(signal);
  const data = await readVersion(engine, blob, signal);
  checkAbort(signal);
  await guardResolution();
  await guardScope(target, data.length);
  if (mode === "overwrite") {
    if ((await currentHash(engine, target)) !== expected)
      throw new Error("目标文件在恢复期间已变化，已取消恢复");
  } else if (await taken(engine, target)) {
    throw new Error("目标文件在恢复期间已创建，已取消恢复");
  }
  checkAbort(signal);
  const mtimeMs = Date.now();
  // 2. Stage original version author attribution for both overwrite and copy restore modes; never block restore on failure.
  if (isRecordLineBlameEnabled(engine) && isBlameTextPath(target)) {
    try {
      const originBlame = await loadCommitBlame(
        engine,
        version.deviceId,
        version.seq,
        version.path,
        { signal, timeoutMs: 2000 }
      );
      if (originBlame) {
        const text = decode(data);
        const plainSha = await sha256(data);
        await stageFileBlame(
          engine,
          target,
          text,
          plainSha,
          originBlame.origins
        );
      }
    } catch {}
  }
  await engine.disk.apply(
    { kind: "put", path: target, blob, mtimeMs },
    data,
    expected
  );
  if (!engine.writeBlockedReason)
    await engine.push(target, data, mtimeMs, signal);
  return target;
}
