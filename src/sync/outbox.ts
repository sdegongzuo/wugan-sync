import { parse } from "valibot";
import {
  BlobRef,
  CHUNK_SIZE,
  Commit,
  DeviceHead,
  type Op,
  OutboxEntry,
} from "../core/schema";
import { createFileDraft, packFile } from "../crypto/blob";
import { type Bytes, decode, sha256 } from "../crypto/bytes";
import { encodeMetadata } from "../crypto/envelope";
import { checkAbort, RemoteError } from "../remote/store";
import type { SyncEngine } from "./engine";
import {
  blobKey,
  commitKey,
  headBytes,
  headKey,
  paths,
  readCommit,
  updates,
} from "./protocol";

type Edit = { path: string; data: Bytes; mtimeMs: number };
export type Change = Edit | Exclude<Op, { kind: "put" }>;
const binary = "application/octet-stream";
async function freeze(engine: SyncEngine, row: OutboxEntry, ops: Op[]) {
  const {
    state,
    deviceId,
    session: { keys, vaultId },
  } = engine;
  const c = parse(Commit, {
    formatVersion: 1,
    deviceId,
    seq: row.seq,
    seen: (await state.getSeen()) ?? {},
    vaultId,
    createdAtMs: row.createdAtMs,
    ops,
  });
  const bytes = await encodeMetadata(keys.metaKey, vaultId, 4, c);
  row.commitBytes = bytes;
  row.commitBytesSha256 = await sha256(bytes);
  return { c, bytes };
}
function chunkChanges(changes: Change[]) {
  const out: Change[][] = [];
  let current: Change[] = [];
  let size = 0;
  for (const change of changes) {
    const length =
      "data" in change
        ? change.path.length
        : change.kind === "rename"
          ? change.from.length + change.to.length
          : change.path.length;
    const estimate = length * 4 + 800;
    if (
      current.length >= 256 ||
      (current.length && size + estimate > 400 * 1024)
    ) {
      out.push(current);
      current = [];
      size = 0;
    }
    current.push(change);
    size += estimate;
  }
  if (current.length) out.push(current);
  return out;
}
async function publishChunk(
  engine: SyncEngine,
  changes: Change[],
  signal?: AbortSignal
) {
  const { state, deviceId } = engine;
  if ((await state.outbox()).length)
    throw new Error("Recover outbox before pushing");
  const targets = changes.flatMap((change) =>
    "data" in change ? [change.path] : paths(change)
  );
  if (targets.some((p) => p.toLowerCase().split("/")[0] === ".obsidian"))
    throw new Error("Excluded path");
  const seen = (await state.getSeen()) ?? {};
  const seq = (seen[deviceId] ?? 0) + 1;
  const createdAtMs = Date.now();
  const blobs: OutboxEntry["blobs"] = [];
  const ops: Op[] = [];
  const sources: Bytes[] = [];
  for (const change of changes) {
    if ("data" in change) {
      const { path, mtimeMs } = change;
      const source = change.data.slice();
      const draft = await createFileDraft(source);
      sources.push(source);
      blobs.push({
        ...draft,
        path,
        targetBlobIds: [],
        kind: source.length <= CHUNK_SIZE ? "single" : "chunked",
        uploadedIndices: [],
        mtimeMs,
        baseBlob: state.files.get(path)?.blob,
      });
    } else {
      const prior = state.files.get(paths(change)[0]);
      if (!prior || (change.kind === "rename" && state.files.has(change.to)))
        throw new Error("Invalid structural change");
      ops.push({ ...change, baseBlob: prior.blob });
    }
  }
  const row: OutboxEntry = {
    state: "Preparing",
    seq,
    createdAtMs,
    blobs,
    ...(ops.length ? { ops } : {}),
  };
  await state.commit({ outbox: [row] });
  return advance(engine, row, { sources }, signal);
}
export async function publish(
  engine: SyncEngine,
  change: Change,
  signal?: AbortSignal
) {
  return publishChunk(engine, [change], signal);
}
export async function publishMany(
  engine: SyncEngine,
  changes: Change[],
  signal?: AbortSignal
) {
  const commits: Commit[] = [];
  for (const chunk of chunkChanges(changes))
    commits.push(await publishChunk(engine, chunk, signal));
  return commits;
}
async function verify(
  engine: SyncEngine,
  row: OutboxEntry,
  signal?: AbortSignal
) {
  const found = await engine.remote.get(commitKey(engine.deviceId, row.seq), {
    signal,
  });
  if (
    found &&
    (await sha256(new Uint8Array(found.body))) !== row.commitBytesSha256
  )
    throw new Error("Remote commit hash mismatch");
  return !!found;
}
export async function resume(
  engine: SyncEngine,
  signal?: AbortSignal
): Promise<void> {
  const { state, session, deviceId, disk } = engine;
  for (const item of await state.outbox()) {
    const row = parse(OutboxEntry, item);
    const bytes = row.commitBytes ? new Uint8Array(row.commitBytes) : undefined;
    if (bytes) {
      if ((await sha256(bytes)) !== row.commitBytesSha256)
        throw new Error("Invalid frozen commit");
      await readCommit(session, bytes, deviceId, row.seq);
    } else if (row.state !== "Preparing") {
      throw new Error("Missing frozen commit");
    }
    if (row.seq !== ((await state.getSeen())?.[deviceId] ?? 0) + 1)
      throw new Error("Unexpected outbox sequence");
    const exists = await verify(engine, row, signal);
    if (
      !exists &&
      ["CommitUploaded", "HeadUploaded", "Ack"].includes(row.state)
    )
      throw new Error("Missing remote commit");
    let sources: Bytes[] | undefined;
    let mtimeMs: number | undefined;
    if (
      !exists &&
      (row.blobs.length || (row.ops?.length ?? 0)) &&
      Date.now() - row.createdAtMs >= 30 * 86400000
    ) {
      row.state = "Preparing";
      for (const blob of row.blobs) blob.uploadedIndices = [];
    }
    if (row.state === "Preparing" && row.blobs.length) {
      if (!disk.read) throw new Error("Recovery requires local file access");
      const found: Bytes[] = [];
      let stale = false;
      for (const draft of row.blobs) {
        const edit = await disk.read(draft.path);
        if (!edit || (await sha256(edit.data)) !== draft.plainSha256) {
          stale = true;
          break;
        }
        if (mtimeMs === undefined) mtimeMs = edit.mtimeMs;
        found.push(edit.data);
      }
      if (stale) {
        if (exists) throw new Error("Unexpected remote commit");
        await state.commit({ removeOutbox: [row.seq] });
        const changes: Change[] = [];
        for (const draft of row.blobs) {
          const edit = await disk.read(draft.path);
          if (edit) changes.push({ path: draft.path, ...edit });
          else if (state.files.has(draft.path))
            changes.push({ kind: "delete", path: draft.path });
        }
        for (const op of row.ops ?? []) {
          if (op.kind === "put") continue;
          const prior = state.files.get(paths(op)[0]);
          if (!prior || (op.kind === "rename" && state.files.has(op.to)))
            continue;
          changes.push(op);
        }
        if (changes.length) await publishMany(engine, changes, signal);
        continue;
      }
      sources = found;
    }
    await advance(engine, row, { sources, mtimeMs }, signal);
  }
}
async function advance(
  engine: SyncEngine,
  row: OutboxEntry,
  input: { sources?: Bytes[]; mtimeMs?: number },
  signal?: AbortSignal
) {
  const {
    state,
    deviceId,
    remote,
    session: { keys, vaultId },
  } = engine;
  const seq = row.seq;
  async function persist(stage: OutboxEntry["state"]) {
    row.state = stage;
    await state.commit({ outbox: [row] });
  }
  let c: Commit | undefined;
  let bytes: Bytes | undefined;
  if (row.commitBytes) {
    bytes = new Uint8Array(row.commitBytes);
    if ((await sha256(bytes)) !== row.commitBytesSha256)
      throw new Error("Invalid frozen commit");
    c = await readCommit(engine.session, bytes, deviceId, seq);
  }
  if (row.state === "Preparing") {
    const refs: BlobRef[] = [];
    for (let b = 0; b < row.blobs.length; b++) {
      const draft = row.blobs[b];
      const source = input.sources?.[b];
      if (!source) throw new Error("Missing source");
      let index = 0;
      const blob = await packFile(keys, vaultId, source, draft, async (obj) => {
        const i = index++;
        if (i < draft.targetBlobIds.length) {
          if (obj.blobId !== draft.targetBlobIds[i])
            throw new Error("Non-deterministic object");
        } else draft.targetBlobIds.push(obj.blobId);
        if (draft.uploadedIndices.includes(i)) return;
        checkAbort(signal);
        await remote.put(blobKey(obj.blobId), obj.bytes.buffer, binary, {
          signal,
          chunk: obj.bytes[4] === 2,
        });
        draft.uploadedIndices.push(i);
        await persist("Preparing");
      });
      refs.push(blob);
    }
    if (c) {
      for (let b = 0; b < row.blobs.length; b++) {
        const draft = row.blobs[b];
        const op = c.ops.find(
          (item) => item.kind === "put" && item.path === draft.path
        );
        if (
          op?.kind !== "put" ||
          JSON.stringify(op.blob) !== JSON.stringify(parse(BlobRef, refs[b]))
        )
          throw new Error("Non-deterministic object");
      }
    } else {
      const putOps: Op[] = row.blobs.map((draft, i) => {
        const mtimeMs = draft.mtimeMs ?? input.mtimeMs;
        if (mtimeMs === undefined) throw new Error("Missing source metadata");
        return {
          kind: "put",
          path: draft.path,
          mtimeMs,
          blob: refs[i],
          baseBlob: draft.baseBlob ?? state.files.get(draft.path)?.blob,
        };
      });
      const ops = [...(row.ops ?? []), ...putOps];
      if (!ops.length) throw new Error("Missing frozen commit");
      ({ c, bytes } = await freeze(engine, row, ops));
    }
    if (!c || !bytes) throw new Error("Missing frozen commit");
    await persist("BlobsUploaded");
  }
  if (!c || !bytes) throw new Error("Missing frozen commit");
  if (row.state === "BlobsUploaded") {
    try {
      await remote.put(commitKey(deviceId, seq), bytes.buffer, binary, {
        signal,
        createOnly: true,
      });
    } catch (e) {
      if (
        !(
          e instanceof RemoteError &&
          [409, 412].includes(e.status) &&
          (await verify(engine, row, signal))
        )
      )
        throw e;
    }
    await persist("CommitUploaded");
  }
  const key = headKey(deviceId);
  const existing = await remote.get(key, { signal });
  const head =
    existing &&
    parse(DeviceHead, JSON.parse(decode(new Uint8Array(existing.body))));
  if (head && (head.deviceId !== deviceId || head.latestSeq > seq))
    throw new Error("Remote head ahead of outbox");
  let etag = existing?.etag;
  if (!head || head.latestSeq < seq) {
    etag = (
      await remote.put(
        key,
        headBytes(deviceId, seq, head?.minRetainedSeq),
        "application/json",
        { signal }
      )
    ).etag;
  }
  if (!etag) throw new Error("Missing published head");
  if (row.state === "CommitUploaded") await persist("HeadUploaded");
  if (row.state === "HeadUploaded") await persist("Ack");
  await state.commit({
    ...updates(state, c),
    seen: { ...(await state.getSeen()), [deviceId]: seq },
    headEtags: { ...(await state.getHeadEtags()), [deviceId]: etag },
    removeOutbox: [seq],
  });
  return c;
}
