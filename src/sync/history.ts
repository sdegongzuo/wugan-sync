import { normalizeSyncPath } from "../core/path";
import type { BlobRef, Op } from "../core/schema";
import { unpackFile } from "../crypto/blob";
import { type Bytes, sha256 } from "../crypto/bytes";
import { checkAbort } from "../remote/store";
import type { SyncEngine } from "./engine";
import { blobKey, readCommit, required } from "./protocol";

const commitsRoot = "wugan/commits/";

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
  ops: Op[];
};
type TimelineEvent = HistoryVersion & {
  identity: number;
  order: number;
  restorable: boolean;
};
const commitPattern =
  /^wugan\/commits\/([a-zA-Z0-9_-]+)\/(\d{12})\.json\.gz\.enc$/;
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
  const list = await engine.remote.list(commitsRoot, { signal });
  const items: { deviceId: string; seq: number; key: string; etag: string }[] =
    [];
  for (const obj of list) {
    const match = commitPattern.exec(obj.key);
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
          ops: c.ops,
        };
        cache.set(item.key, { etag: item.etag, commit });
        return commit;
      })
    );
    for (const c of loaded) decoded.push(c);
  }
  return decoded.sort(
    (a, b) =>
      a.createdAtMs - b.createdAtMs ||
      (a.deviceId === b.deviceId ? 0 : a.deviceId < b.deviceId ? -1 : 1) ||
      a.seq - b.seq
  );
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
  return unpackFile(engine.session.keys, engine.session.vaultId, blob, (hash) =>
    required(engine.remote, blobKey(hash), signal)
  );
}
async function taken(engine: SyncEngine, name: string) {
  const fold = name.toLowerCase();
  if (engine.state.files.has(name)) return true;
  for (const row of engine.state.files.values())
    if (row.foldPath === fold) return true;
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
export async function restoreVersion(
  engine: SyncEngine,
  input: string,
  version: HistoryVersion,
  mode: "overwrite" | "copy",
  signal?: AbortSignal
) {
  if (!version.blob) throw new Error("该版本没有可恢复的正文");
  const path = normalizeSyncPath(input).path;
  const data = await readVersion(engine, version.blob, signal);
  checkAbort(signal);
  const target =
    mode === "copy" ? await availableRestorePath(engine, path) : path;
  const mtimeMs = Date.now();
  let expected: string | null = null;
  if (mode === "overwrite") {
    const current = await engine.disk.read?.(path);
    expected = current ? await sha256(current.data) : null;
  }
  checkAbort(signal);
  await engine.disk.apply(
    { kind: "put", path: target, blob: version.blob, mtimeMs },
    data,
    expected
  );
  await engine.push(target, data, mtimeMs, signal);
  return target;
}
