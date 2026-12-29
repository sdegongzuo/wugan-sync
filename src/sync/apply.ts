import type { BlobRef, Commit, Op } from "../core/schema";
import { compareStamp } from "../core/vector";
import { unpackFile } from "../crypto/blob";
import { type Bytes, decode, sha256, utf8 } from "../crypto/bytes";
import { checkAbort } from "../remote/store";
import { caseCollision, conflictPath, mergeText } from "./conflict-resolver";
import type { SyncEngine } from "./engine";
import { blobId, blobKey, paths, required, updates } from "./protocol";

export interface ConflictRecord {
  source: string;
  copy: string;
  atMs: number;
}
export interface PullReport {
  commits: number;
  merged: string[];
  conflicts: ConflictRecord[];
}
type Pending = { opId: string; op: Op; retries: number; createdAtMs: number };
function numbered(path: string, n: number | string) {
  const dot = path.lastIndexOf(".");
  const pos = dot > path.lastIndexOf("/") + 1 ? dot : path.length;
  return `${path.slice(0, pos)}-${n}${path.slice(pos)}`;
}
export async function applyCommit(
  engine: SyncEngine,
  c: Commit,
  signal?: AbortSignal
) {
  const { disk, state, remote, session } = engine;
  const accepted: Op[] = [];
  const pending: Pending[] = [];
  const mergedPaths = new Set<string>();
  const conflicts = new Map<string, ConflictRecord>();
  const load = (blob: BlobRef) =>
    unpackFile(session.keys, session.vaultId, blob, (hash) =>
      required(remote, blobKey(hash), signal)
    );
  async function copy(
    path: string,
    blob: BlobRef | undefined,
    bytes: Bytes,
    stamp: { deviceId: string; createdAtMs: number } = c
  ) {
    const digest = await sha256(bytes);
    const base = conflictPath(path, stamp);
    const short = digest.slice(0, 6);
    for (let n = 0; n < 2000; n++) {
      const name =
        n === 0
          ? base
          : n <= 1000
            ? numbered(base, n)
            : numbered(base, `${short}${n === 1001 ? "" : `-${n - 1001}`}`);
      const existing = await disk.read?.(name);
      if (existing) {
        if ((await sha256(existing.data)) === digest) return;
        continue;
      }
      const ref: BlobRef = blob ?? {
        kind: "single",
        blobId: digest,
        plainSha256: digest,
        plainSize: bytes.length,
        cipherSize: bytes.length,
      };
      await disk.apply(
        { kind: "put", blob: ref, path: name, mtimeMs: stamp.createdAtMs },
        bytes,
        null
      );
      return name;
    }
    throw new Error("Conflict copy exists");
  }
  function recordConflict(
    source: string,
    copyPath: string | undefined,
    atMs: number
  ) {
    if (!copyPath) return;
    const key = `${source}\u0000${copyPath}`;
    if (!conflicts.has(key))
      conflicts.set(key, { source, copy: copyPath, atMs });
  }
  async function available(path: string) {
    for (let n = 0; n < 1000; n++) {
      const name = n === 0 ? path : numbered(path, n);
      const fold = name.toLowerCase();
      if (
        !state.files.has(name) &&
        ![...state.files.values()].some((row) => row.foldPath === fold) &&
        !(await disk.read?.(name))
      )
        return name;
    }
    throw new Error("Conflict copy exists");
  }
  function queueRename(from: string, to: string, baseBlob: BlobRef) {
    pending.push({
      opId: crypto.randomUUID(),
      op: { kind: "rename", from, to, baseBlob },
      retries: 0,
      createdAtMs: Date.now(),
    });
  }
  for (const op of c.ops) {
    const touched = paths(op);
    if (touched.some((p) => p.toLowerCase().split("/")[0] === ".obsidian"))
      throw new Error("Protected local path");
    const path = touched[0];
    const prior = state.files.get(path);
    const actual = await disk.read?.(path);
    const digest = actual
      ? await sha256(actual.data)
      : disk.read
        ? null
        : undefined;
    const changed =
      digest !== undefined
        ? digest !== (op.baseBlob?.plainSha256 ?? null)
        : blobId(prior?.blob) !== blobId(op.baseBlob);
    checkAbort(signal);
    if (op.kind === "delete") {
      if (changed && digest !== null) continue;
      await disk.apply(op, undefined, digest);
    } else if (op.kind === "rename") {
      const base = op.baseBlob ?? prior?.blob;
      const targetRow = state.files.get(op.to);
      const targetActual = await disk.read?.(op.to);
      if (targetActual) {
        const targetHash = await sha256(targetActual.data);
        const keep =
          targetHash !== digest && (!base || targetHash !== base.plainSha256);
        if (keep)
          recordConflict(
            op.to,
            await copy(
              op.to,
              targetRow?.blob ?? base ?? prior?.blob,
              targetActual.data
            ),
            c.createdAtMs
          );
        await disk.apply(
          { kind: "delete", path: op.to, baseBlob: targetRow?.blob },
          undefined,
          targetHash
        );
      }
      if (actual) {
        if (changed && prior)
          recordConflict(
            path,
            await copy(path, prior.blob, actual.data),
            c.createdAtMs
          );
        await disk.apply(op, undefined, digest);
        if (prior) accepted.push(op);
        else if (base)
          accepted.push({
            kind: "put",
            path: op.to,
            blob: base,
            mtimeMs: actual.mtimeMs,
          });
        continue;
      }
      if (actual === undefined) {
        if (prior) {
          await disk.apply(op, undefined, digest);
          accepted.push(op);
        }
        continue;
      }
      if (base) {
        const bytes = await load(base);
        checkAbort(signal);
        await disk.apply(
          { kind: "put", path: op.to, blob: base, mtimeMs: c.createdAtMs },
          bytes,
          null
        );
        if (prior)
          accepted.push({ kind: "delete", path, baseBlob: prior.blob });
        accepted.push({
          kind: "put",
          path: op.to,
          blob: base,
          mtimeMs: c.createdAtMs,
        });
      }
      continue;
    } else {
      const incoming = await load(op.blob);
      checkAbort(signal);
      if (digest === op.blob.plainSha256) {
        accepted.push(op);
        continue;
      }
      const collision =
        !prior &&
        [...state.files.values()].find(
          (row) => row.foldPath === path.toLowerCase()
        );
      if (collision) {
        const decision = caseCollision(
          {
            path: collision.path,
            deviceId: collision.lastCommit.deviceId,
            createdAtMs: collision.lastCommit.createdAtMs ?? 0,
          },
          { path, ...c }
        );
        const to = await available(decision.rename.to);
        if (decision.loser.path === path) {
          await disk.apply({ ...op, path: to }, incoming, null);
          accepted.push(op);
          queueRename(path, to, op.blob);
          continue;
        }
        await disk.apply(
          { ...decision.rename, to },
          undefined,
          collision.blob.plainSha256
        );
        queueRename(collision.path, to, collision.blob);
      }
      let output = incoming;
      if (changed && actual) {
        let merged: string | undefined;
        if (
          path.toLowerCase().endsWith(".md") &&
          op.baseBlob &&
          op.baseBlob.kind === "single"
        ) {
          const id = op.baseBlob.blobId;
          const base =
            (await state.readText(id)) ?? decode(await load(op.baseBlob));
          merged = mergeText(decode(actual.data), base, decode(incoming));
        }
        if (merged === undefined) {
          const localCommitted = !!prior && digest === prior.blob.plainSha256;
          if (!localCommitted) {
            recordConflict(
              path,
              await copy(path, op.blob, incoming, c),
              c.createdAtMs
            );
            continue;
          }
          const localStamp = {
            deviceId: prior.lastCommit.deviceId,
            createdAtMs: prior.lastCommit.createdAtMs ?? 0,
          };
          if (compareStamp(localStamp, c) < 0) {
            recordConflict(
              path,
              await copy(path, prior.blob, actual.data, localStamp),
              localStamp.createdAtMs
            );
          } else {
            recordConflict(
              path,
              await copy(path, op.blob, incoming, c),
              c.createdAtMs
            );
            continue;
          }
        } else {
          output = utf8(merged);
          mergedPaths.add(path);
        }
      } else if (changed && !disk.read)
        throw new Error("Conflict requires local read");
      checkAbort(signal);
      await disk.apply(op, output, digest);
      if (path.toLowerCase().endsWith(".md") && op.blob.kind === "single")
        await state.cacheText(path, op.blob.blobId, decode(incoming));
    }
    accepted.push(op);
  }
  return {
    ...updates(state, { ...c, ops: accepted }),
    pending,
    merged: [...mergedPaths],
    conflicts: [...conflicts.values()],
  };
}
