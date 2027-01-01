import type { BlobRef, Commit, Op } from "../core/schema";
import { versionCovered } from "../core/vector";

import { deleteApplies } from "./logical-reduce";
export interface FoldFile {
  blob: BlobRef;
  mtimeMs: number;
  lastCommit: { deviceId: string; seq: number };
}
interface Effect {
  path: string;
  kind: "put" | "delete";
  blob?: BlobRef;
  mtimeMs?: number;
  emitBase?: BlobRef;
  descendantBase?: BlobRef;
  commit: Commit;
  order: number;
  opIndex: number;
}
interface Token {
  op: Op;
  commit: Commit;
  order: number;
  effects: Effect[];
}
function sameBlob(a?: BlobRef, b?: BlobRef) {
  return a === b || (!!a && !!b && a.plainSha256 === b.plainSha256);
}
function coveredByCommit(c: Commit, row: FoldFile | undefined) {
  return (
    !!row && versionCovered(c, row.lastCommit.deviceId, row.lastCommit.seq)
  );
}
function effectAfter(later: Effect, earlier: Effect) {
  if (later.order === earlier.order) return later.opIndex > earlier.opIndex;
  return versionCovered(
    later.commit,
    earlier.commit.deviceId,
    earlier.commit.seq
  );
}
function commonBase(effects: Effect[]) {
  if (!effects.length) return undefined;
  const first = effects[0].descendantBase;
  return effects.every((e) => sameBlob(e.descendantBase, first))
    ? first
    : undefined;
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
  const histories = new Map<string, Effect[]>();
  const tokensByOrder: Token[][] = queue.map(() => []);
  function causalEffects(path: string, order: number, opIndex: number) {
    return (histories.get(path) ?? []).filter((prev) =>
      prev.order === order
        ? prev.opIndex < opIndex
        : versionCovered(queue[order], prev.commit.deviceId, prev.commit.seq)
    );
  }
  function causalTips(path: string, order: number, opIndex: number) {
    const causal = causalEffects(path, order, opIndex);
    return causal.filter(
      (a) => !causal.some((b) => b !== a && effectAfter(b, a))
    );
  }
  function causalContent(path: string, order: number, opIndex: number) {
    const tips = causalTips(path, order, opIndex).sort(
      (a, b) => b.order - a.order || b.opIndex - a.opIndex
    );
    if (tips.length) {
      const latest = tips[0];
      return {
        blob: latest.kind === "put" ? latest.blob : undefined,
        mtimeMs: latest.mtimeMs,
      };
    }
    const row = files.get(path);
    const commit = queue[order];
    return row && coveredByCommit(commit, row)
      ? { blob: row.blob, mtimeMs: row.mtimeMs }
      : {};
  }
  function addEffect(
    token: Token,
    effect: Omit<Effect, "emitBase" | "descendantBase">,
    ownBase: BlobRef | undefined,
    creationFallback: boolean
  ) {
    const ancestors = causalEffects(effect.path, effect.order, effect.opIndex);
    const emitBase = ancestors.length ? commonBase(ancestors) : ownBase;
    const descendantBase =
      emitBase ??
      (creationFallback && effect.kind === "put" ? effect.blob : undefined);
    const created: Effect = {
      ...effect,
      emitBase,
      descendantBase,
    };
    const history = histories.get(effect.path) ?? [];
    history.push(created);
    histories.set(effect.path, history);
    token.effects.push(created);
    return created;
  }
  for (let order = 0; order < queue.length; order++) {
    const commit = queue[order];
    for (let opIndex = 0; opIndex < commit.ops.length; opIndex++) {
      const op = commit.ops[opIndex];
      const token: Token = { op, commit, order, effects: [] };
      tokensByOrder[order].push(token);
      if (op.kind === "put") {
        addEffect(
          token,
          {
            path: op.path,
            kind: "put",
            blob: op.blob,
            mtimeMs: op.mtimeMs,
            commit,
            order,
            opIndex,
          },
          op.baseBlob,
          !op.baseBlob
        );
      } else if (op.kind === "delete") {
        const fallback = !op.baseBlob
          ? causalContent(op.path, order, opIndex).blob
          : undefined;
        addEffect(
          token,
          { path: op.path, kind: "delete", commit, order, opIndex },
          op.baseBlob ?? fallback,
          false
        );
      } else {
        const source = causalContent(op.from, order, opIndex);
        const sourceBlob = op.baseBlob ?? source.blob;
        addEffect(
          token,
          { path: op.from, kind: "delete", commit, order, opIndex },
          sourceBlob,
          false
        );
        if (!sourceBlob) continue;
        const mtimeMs =
          sameBlob(source.blob, sourceBlob) && source.mtimeMs !== undefined
            ? source.mtimeMs
            : commit.createdAtMs;
        addEffect(
          token,
          {
            path: op.to,
            kind: "put",
            blob: sourceBlob,
            mtimeMs,
            commit,
            order,
            opIndex,
          },
          undefined,
          false
        );
      }
    }
  }
  function survived(effect: Effect) {
    const history = histories.get(effect.path) ?? [];
    return !history.some(
      (other) => other !== effect && effectAfter(other, effect)
    );
  }
  function effectiveBase(effect: Effect) {
    const row = files.get(effect.path);
    return row && coveredByCommit(effect.commit, row)
      ? row.blob
      : effect.emitBase;
  }
  function deleteFor(effect: Effect): Op | undefined {
    if (
      !survived(effect) ||
      survivingEffectsOn(effect.path).some((other) => other.kind === "put")
    )
      return undefined;
    const baseBlob = effectiveBase(effect);
    if (!deleteApplies(files.get(effect.path), baseBlob, effect.commit))
      return undefined;
    return {
      kind: "delete",
      path: effect.path,
      ...(baseBlob ? { baseBlob } : {}),
    };
  }
  function putFor(effect: Effect): Op {
    const baseBlob = effectiveBase(effect);
    return {
      kind: "put",
      path: effect.path,
      blob: effect.blob as BlobRef,
      mtimeMs: effect.mtimeMs ?? effect.commit.createdAtMs,
      ...(baseBlob ? { baseBlob } : {}),
    };
  }
  function survivingEffectsOn(path: string) {
    return (histories.get(path) ?? []).filter(survived);
  }
  const folded = new Map<Commit, Op[]>();
  for (let order = 0; order < queue.length; order++) {
    const commit = queue[order];
    const ops: Op[] = [];
    for (const token of tokensByOrder[order]) {
      const op = token.op;
      if (op.kind === "put" || op.kind === "delete") {
        const effect = token.effects[0];
        if (!effect) continue;
        if (op.kind === "delete") {
          const emitted = deleteFor(effect);
          if (emitted) ops.push(emitted);
        } else if (survived(effect)) {
          ops.push(putFor(effect));
        }
        continue;
      }
      const deleteEffect = token.effects.find((e) => e.path === op.from);
      const putEffect = token.effects.find(
        (e) => e.path === op.to && e.kind === "put"
      );
      const deleteSurvives = !!deleteEffect && survived(deleteEffect);
      const putSurvives = !!putEffect && survived(putEffect);
      if (!deleteEffect && !putEffect) continue;
      if (deleteSurvives && putSurvives && deleteEffect && putEffect) {
        const fromRow = files.get(op.from);
        const sourceUnchanged =
          !!fromRow &&
          coveredByCommit(commit, fromRow) &&
          sameBlob(fromRow.blob, putEffect.blob);
        const pureMove =
          sourceUnchanged &&
          survivingEffectsOn(op.from).length === 1 &&
          survivingEffectsOn(op.to).length === 1;
        if (pureMove) {
          const toRow = files.get(op.to);
          if (toRow && coveredByCommit(commit, toRow))
            ops.push({ kind: "delete", path: op.to, baseBlob: toRow.blob });
          const baseBlob = effectiveBase(deleteEffect);
          ops.push({
            kind: "rename",
            from: op.from,
            to: op.to,
            ...(baseBlob ? { baseBlob } : {}),
          });
          continue;
        }
        const del = deleteFor(deleteEffect);
        if (del) ops.push(del);
        ops.push(putFor(putEffect));
        continue;
      }
      if (deleteSurvives && deleteEffect) {
        const del = deleteFor(deleteEffect);
        if (del) ops.push(del);
      }
      if (putSurvives && putEffect) ops.push(putFor(putEffect));
    }
    folded.set(commit, ops);
  }
  return folded;
}
