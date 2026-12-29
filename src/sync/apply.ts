import type { BlobRef, Commit, Op } from "../core/schema";
import { unpackFile } from "../crypto/blob";
import { type Bytes, decode, sha256, utf8 } from "../crypto/bytes";
import { checkAbort } from "../remote/store";
import { caseCollision, conflictPath, mergeText } from "./conflict-resolver";
import type { SyncEngine } from "./engine";
import { blobId, blobKey, paths, required, updates } from "./protocol";
export async function applyCommit(
  engine: SyncEngine,
  c: Commit,
  signal?: AbortSignal
) {
  const { disk, state, remote, session } = engine;
  const pending = await state.pending();
  const accepted: Op[] = [];
  const extra: Op[] = [];
  const load = (blob: BlobRef) =>
    unpackFile(session.keys, session.vaultId, blob, (hash) =>
      required(remote, blobKey(hash), signal)
    );
  async function copy(path: string, blob: BlobRef, bytes: Bytes, stamp = c) {
    const name = conflictPath(path, stamp);
    const existing = await disk.read?.(name);
    if (existing && (await sha256(existing.data)) === (await sha256(bytes)))
      return;
    if (existing) throw new Error("Conflict copy exists");
    await disk.apply(
      { kind: "put", blob, path: name, mtimeMs: stamp.createdAtMs },
      bytes,
      null
    );
  }
  for (const op of c.ops) {
    const touched = paths(op);
    if (
      touched.some(
        (p) =>
          p.toLowerCase().split("/")[0] === ".obsidian" ||
          pending.some((row) => paths(row.op).includes(p))
      )
    )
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
      if (!prior || state.files.has(op.to)) throw new Error("Rename conflict");
      if (changed && actual) await copy(path, prior.blob, actual.data);
      await disk.apply(op, undefined, digest);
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
        if (decision.loser.path === path) {
          await disk.apply({ ...op, path: decision.rename.to }, incoming, null);
          accepted.push(op, decision.rename);
          continue;
        }
        await disk.apply(
          decision.rename,
          undefined,
          collision.blob.plainSha256
        );
        extra.push(decision.rename);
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
          await copy(path, op.blob, incoming);
          continue;
        }
        output = utf8(merged);
      } else if (changed && !disk.read)
        throw new Error("Conflict requires local read");
      checkAbort(signal);
      await disk.apply(op, output, digest);
      if (path.toLowerCase().endsWith(".md") && op.blob.kind === "single")
        await state.cacheText(path, op.blob.blobId, decode(incoming));
    }
    accepted.push(op);
  }
  return updates(state, { ...c, ops: [...extra, ...accepted] });
}
