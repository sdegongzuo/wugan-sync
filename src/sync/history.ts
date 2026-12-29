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
export type HistoryQuery = { offset?: number; limit?: number };
type IndexedCommit = {
  deviceId: string;
  seq: number;
  createdAtMs: number;
  ops: Op[];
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
export async function pathHistory(
  engine: SyncEngine,
  input: string,
  signal?: AbortSignal,
  query: HistoryQuery = {}
): Promise<HistoryVersion[]> {
  const target = normalizeSyncPath(input).path;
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
  items.sort(
    (a, b) =>
      b.seq - a.seq ||
      (a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0)
  );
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
  const out: HistoryVersion[] = [];
  for (const c of decoded) {
    for (const op of c.ops) {
      if (op.kind === "put") {
        if (op.path !== target) continue;
        out.push({
          path: op.path,
          deviceId: c.deviceId,
          seq: c.seq,
          createdAtMs: c.createdAtMs,
          kind: "put",
          blob: op.blob,
          mtimeMs: op.mtimeMs,
        });
      } else if (op.kind === "rename") {
        if (op.from !== target && op.to !== target) continue;
        out.push({
          path: target,
          deviceId: c.deviceId,
          seq: c.seq,
          createdAtMs: c.createdAtMs,
          kind: "rename",
          blob: op.baseBlob,
          from: op.from,
          to: op.to,
        });
      } else {
        if (op.path !== target) continue;
        out.push({
          path: op.path,
          deviceId: c.deviceId,
          seq: c.seq,
          createdAtMs: c.createdAtMs,
          kind: "delete",
          blob: op.baseBlob,
        });
      }
    }
  }
  out.sort(
    (a, b) =>
      b.createdAtMs - a.createdAtMs ||
      (a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0) ||
      b.seq - a.seq
  );
  const offset = query.offset ?? 0;
  if (query.limit === undefined) return out.slice(offset);
  return out.slice(offset, offset + query.limit);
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
