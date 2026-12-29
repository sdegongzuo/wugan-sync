import type { BlobRef, Commit, Op } from "../core/schema";

export interface FoldFile {
  blob: BlobRef;
  mtimeMs: number;
  lastCommit: { deviceId: string; seq: number; createdAtMs?: number };
}
interface ShadowFile {
  blob: BlobRef;
  mtimeMs: number;
}
interface Effect {
  path: string;
  kind: "put" | "delete";
  blob?: BlobRef;
  mtimeMs?: number;
  baseBlob?: BlobRef;
  commit: Commit;
  order: number;
  opIndex: number;
  token: string;
  renameFrom?: string;
}
interface TokenInfo {
  op: Op;
  commit: Commit;
  order: number;
  opIndex: number;
  passthrough: boolean;
  rename: boolean;
}
function coveredByCommit(c: Commit, row: FoldFile | undefined) {
  if (!row || row.lastCommit.seq <= 0) return false;
  if (row.lastCommit.deviceId === c.deviceId)
    return row.lastCommit.seq <= c.seq;
  return (c.seen[row.lastCommit.deviceId] ?? 0) >= row.lastCommit.seq;
}
function covers(later: Effect, earlier: Effect) {
  if (later.order < earlier.order) return false;
  if (later.order === earlier.order && later.opIndex <= earlier.opIndex)
    return false;
  if (later.commit.deviceId === earlier.commit.deviceId)
    return later.commit.seq >= earlier.commit.seq;
  return (
    (later.commit.seen[earlier.commit.deviceId] ?? 0) >= earlier.commit.seq
  );
}
export function orderCommits(queue: Commit[], seen: Record<string, number>) {
  const pending = [...queue];
  const ordered: Commit[] = [];
  const cursor = { ...seen };
  while (pending.length) {
    const index = pending.findIndex(
      (c) =>
        c.seq === (cursor[c.deviceId] ?? 0) + 1 &&
        Object.entries(c.seen).every(([d, n]) => (cursor[d] ?? 0) >= n)
    );
    if (index < 0) throw new Error("Missing causal dependency");
    const [c] = pending.splice(index, 1);
    ordered.push(c);
    cursor[c.deviceId] = c.seq;
  }
  return ordered;
}
export function foldCommits(
  queue: Commit[],
  files: ReadonlyMap<string, FoldFile>
) {
  const shadow = new Map<string, ShadowFile>();
  for (const [path, row] of files)
    shadow.set(path, { blob: row.blob, mtimeMs: row.mtimeMs });
  const effects = new Map<string, Effect[]>();
  const tokens = new Map<string, TokenInfo>();
  const addEffect = (effect: Effect) => {
    const current = effects.get(effect.path) ?? [];
    const kept = current.filter((prev) => !covers(effect, prev));
    if (kept.some((prev) => covers(prev, effect))) return;
    kept.push(effect);
    effects.set(effect.path, kept);
  };
  for (let order = 0; order < queue.length; order++) {
    const c = queue[order];
    for (let opIndex = 0; opIndex < c.ops.length; opIndex++) {
      const op = c.ops[opIndex];
      const token = `${order}:${opIndex}`;
      const base = { commit: c, order, opIndex, token };
      const info: TokenInfo = {
        op,
        commit: c,
        order,
        opIndex,
        passthrough: false,
        rename: op.kind === "rename",
      };
      tokens.set(token, info);
      if (op.kind === "put") {
        addEffect({
          ...base,
          path: op.path,
          kind: "put",
          blob: op.blob,
          mtimeMs: op.mtimeMs,
          baseBlob: op.baseBlob,
        });
        shadow.set(op.path, { blob: op.blob, mtimeMs: op.mtimeMs });
      } else if (op.kind === "delete") {
        addEffect({
          ...base,
          path: op.path,
          kind: "delete",
          baseBlob: op.baseBlob ?? shadow.get(op.path)?.blob,
        });
        shadow.delete(op.path);
      } else {
        const source = shadow.get(op.from);
        const blob = op.baseBlob ?? source?.blob;
        addEffect({
          ...base,
          path: op.from,
          kind: "delete",
          baseBlob: op.baseBlob ?? source?.blob,
        });
        shadow.delete(op.from);
        if (!blob) {
          info.passthrough = true;
          continue;
        }
        const mtimeMs = source?.mtimeMs ?? c.createdAtMs;
        addEffect({
          ...base,
          path: op.to,
          kind: "put",
          blob,
          mtimeMs,
          baseBlob: op.baseBlob ?? source?.blob,
          renameFrom: op.from,
        });
        shadow.set(op.to, { blob, mtimeMs });
      }
    }
  }
  const surviving = new Map<string, Effect[]>();
  for (const list of effects.values())
    for (const effect of list) {
      const arr = surviving.get(effect.token) ?? [];
      arr.push(effect);
      surviving.set(effect.token, arr);
    }
  const folded = new Map<Commit, Op[]>();
  for (let order = 0; order < queue.length; order++) {
    const c = queue[order];
    const ops: Op[] = [];
    for (let opIndex = 0; opIndex < c.ops.length; opIndex++) {
      const token = `${order}:${opIndex}`;
      const info = tokens.get(token);
      if (!info) continue;
      if (info.passthrough) {
        ops.push(info.op);
        continue;
      }
      const list = surviving.get(token) ?? [];
      const op = info.op;
      const baseFor = (path: string, fallback?: BlobRef) => {
        const row = files.get(path);
        return row && coveredByCommit(c, row) ? row.blob : fallback;
      };
      if (op.kind === "put") {
        if (list.some((e) => e.kind === "put" && e.path === op.path)) {
          const baseBlob = baseFor(op.path, op.baseBlob);
          ops.push({ ...op, ...(baseBlob ? { baseBlob } : {}) });
        }
      } else if (op.kind === "delete") {
        const effect = list.find(
          (e) => e.kind === "delete" && e.path === op.path
        );
        if (effect) {
          const baseBlob = baseFor(op.path, effect.baseBlob);
          ops.push({
            kind: "delete",
            path: op.path,
            ...(baseBlob ? { baseBlob } : {}),
          });
        }
      } else {
        const delEffect = list.find(
          (e) => e.kind === "delete" && e.path === op.from
        );
        const setEffect = list.find(
          (e) => e.kind === "put" && e.path === op.to
        );
        if (delEffect && setEffect && files.has(op.from)) {
          ops.push(op);
          continue;
        }
        if (delEffect) {
          const baseBlob = baseFor(op.from, delEffect.baseBlob);
          ops.push({
            kind: "delete",
            path: op.from,
            ...(baseBlob ? { baseBlob } : {}),
          });
        }
        if (setEffect?.blob) {
          const baseBlob = baseFor(op.to, setEffect.baseBlob);
          ops.push({
            kind: "put",
            path: op.to,
            blob: setEffect.blob,
            mtimeMs: setEffect.mtimeMs ?? c.createdAtMs,
            ...(baseBlob ? { baseBlob } : {}),
          });
        }
      }
    }
    folded.set(c, ops);
  }
  return folded;
}
