import { parse } from "valibot";
import { Commit, DeviceHead, type Op, OutboxEntry } from "../core/schema";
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
type Change = Edit | Exclude<Op, { kind: "put" }>;
const binary = "application/octet-stream";
export async function publish(
  engine: SyncEngine,
  change: Change,
  signal?: AbortSignal
) {
  const {
    state,
    deviceId,
    session: { keys, vaultId },
  } = engine;
  if ((await state.outbox()).length)
    throw new Error("Recover outbox before pushing");
  const seen = (await state.getSeen()) ?? {};
  const seq = (seen[deviceId] ?? 0) + 1;
  const createdAtMs = Date.now();
  const blobs: OutboxEntry["blobs"] = [];
  let op: Op;
  let source: Bytes | undefined;
  if ("data" in change) {
    const { path, mtimeMs } = change;
    source = change.data.slice();
    const draft = await createFileDraft(source);
    const targetBlobIds: string[] = [];
    const blob = await packFile(
      keys,
      vaultId,
      source,
      draft,
      async ({ blobId }) => {
        checkAbort(signal);
        targetBlobIds.push(blobId);
      }
    );
    blobs.push({
      ...draft,
      path,
      targetBlobIds,
      kind: blob.kind,
      uploadedIndices: [],
    });
    op = {
      kind: "put",
      path,
      mtimeMs,
      blob,
      baseBlob: state.files.get(path)?.blob,
    };
  } else {
    const prior = state.files.get(paths(change)[0]);
    if (!prior || (change.kind === "rename" && state.files.has(change.to)))
      throw new Error("Invalid structural change");
    op = { ...change, baseBlob: prior.blob };
  }
  if (paths(op).some((p) => p.toLowerCase().split("/")[0] === ".obsidian"))
    throw new Error("Excluded path");
  const c = parse(Commit, {
    formatVersion: 1,
    deviceId,
    seq,
    seen,
    vaultId,
    createdAtMs,
    ops: [op],
  });
  const commitBytes = await encodeMetadata(keys.metaKey, vaultId, 4, c);
  const row: OutboxEntry = {
    state: "Preparing",
    seq,
    createdAtMs,
    blobs,
    commitBytes,
    commitBytesSha256: await sha256(commitBytes),
  };
  await state.commit({ outbox: [row] });
  await advance(engine, row, c, commitBytes, source, signal);
  return c;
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
    if (!row.commitBytes) throw new Error("Missing frozen commit");
    const bytes = new Uint8Array(row.commitBytes);
    if ((await sha256(bytes)) !== row.commitBytesSha256)
      throw new Error("Invalid frozen commit");
    const c = await readCommit(session, bytes, deviceId, row.seq);
    if (row.seq !== ((await state.getSeen())?.[deviceId] ?? 0) + 1)
      throw new Error("Unexpected outbox sequence");
    const exists = await verify(engine, row, signal);
    if (
      !exists &&
      ["CommitUploaded", "HeadUploaded", "Ack"].includes(row.state)
    )
      throw new Error("Missing remote commit");
    let data: Bytes | undefined;
    if (
      !exists &&
      row.blobs.length &&
      Date.now() - row.createdAtMs >= 30 * 86400000
    ) {
      row.state = "Preparing";
      for (const blob of row.blobs) blob.uploadedIndices = [];
    }
    if (row.state === "Preparing" && row.blobs.length) {
      if (!disk.read) throw new Error("Recovery requires local file access");
      const draft = row.blobs[0];
      const edit = await disk.read(draft.path);
      if (!edit || (await sha256(edit.data)) !== draft.plainSha256) {
        if (exists) throw new Error("Unexpected remote commit");
        await state.commit({ removeOutbox: [row.seq] });
        if (edit) await publish(engine, { path: draft.path, ...edit }, signal);
        continue;
      }
      data = edit.data;
    }
    await advance(engine, row, c, bytes, data, signal);
  }
}
async function advance(
  engine: SyncEngine,
  row: OutboxEntry,
  c: Commit,
  bytes: Bytes,
  source: Bytes | undefined,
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
  if (row.state === "Preparing") {
    if (row.blobs.length) {
      if (!source) throw new Error("Missing source");
      const draft = row.blobs[0];
      let index = 0;
      await packFile(keys, vaultId, source, draft, async (obj) => {
        const i = index++;
        if (obj.blobId !== draft.targetBlobIds[i])
          throw new Error("Non-deterministic object");
        if (draft.uploadedIndices.includes(i)) return;
        await remote.put(blobKey(obj.blobId), obj.bytes.buffer, binary, {
          signal,
          chunk: obj.bytes[4] === 2,
        });
        draft.uploadedIndices.push(i);
        await persist("Preparing");
      });
    }
    await persist("BlobsUploaded");
  }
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
  await state.commit({
    ...updates(state, c),
    seen: { ...(await state.getSeen()), [deviceId]: seq },
    headEtags: { ...(await state.getHeadEtags()), [deviceId]: etag },
    removeOutbox: [seq],
  });
}
