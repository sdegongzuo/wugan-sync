import { parse } from "valibot";
import { runBatch } from "../core/concurrency";
import { BlobRef, CHUNK_SIZE, ChunkManifest } from "../core/schema";
import { type Bytes, decode, random, sha256, utf8 } from "./bytes";
import { nonce, open, seal } from "./envelope";
import { base64, from64, type Keys } from "./keys";

export type StoredObject = { blobId: string; bytes: Bytes };
export type FileDraft = { fileSeedBase64: string; plainSha256: string };
export async function createFileDraft(data: Bytes): Promise<FileDraft> {
  return {
    fileSeedBase64: base64(random(16)),
    plainSha256: await sha256(data),
  };
}

export async function packFile(
  keys: Keys,
  id: string,
  source: Bytes,
  draft: FileDraft,
  emit: (obj: StoredObject) => Promise<void>,
  width: 2 | 4 = 4
): Promise<BlobRef> {
  const data = source;
  const plainSize = data.length;
  const { fileSeedBase64, plainSha256: expected } = draft;
  const seed = from64(fileSeedBase64);
  const plainSha256 = await sha256(data);
  if (base64(seed) !== fileSeedBase64 || plainSha256 !== expected)
    throw new Error("Stale file draft");
  async function store(bytes: Bytes) {
    const blobId = await sha256(bytes);
    await emit({ blobId, bytes });
    return blobId;
  }
  if (plainSize <= CHUNK_SIZE) {
    const bytes = await seal(
      keys.contentKey,
      id,
      { type: 1 },
      data,
      await nonce(seed, id, "single")
    );
    return {
      kind: "single",
      plainSize,
      plainSha256,
      cipherSize: bytes.length,
      blobId: await store(bytes),
    };
  }
  const manifestNonce = await nonce(seed, id, "manifest");
  const total = Math.ceil(plainSize / CHUNK_SIZE);
  const chunks: ChunkManifest["chunks"] = [];
  for (let start = 0; start < total; start += width) {
    const batch = await runBatch(
      Array.from(
        { length: Math.min(width, total - start) },
        async (_, offset) => {
          const index = start + offset;
          const part = data.subarray(
            index * CHUNK_SIZE,
            (index + 1) * CHUNK_SIZE
          );
          const bytes = await seal(
            keys.contentKey,
            id,
            { type: 2, manifestNonce, index, total },
            part,
            await nonce(seed, id, index)
          );
          return {
            index,
            bytes,
            blobId: await sha256(bytes),
            plainSize: part.length,
          };
        }
      )
    );
    await runBatch(
      batch.map(async ({ blobId, bytes }) => emit({ blobId, bytes }))
    );
    for (const { index, blobId, plainSize, bytes } of batch)
      chunks.push({ index, blobId, plainSize, cipherSize: bytes.length });
  }
  const manifest: ChunkManifest = {
    formatVersion: 1,
    plainSha256,
    plainSize,
    chunks,
  };
  const bytes = await seal(
    keys.metaKey,
    id,
    { type: 3 },
    utf8(JSON.stringify(manifest)),
    manifestNonce
  );
  return {
    kind: "chunked",
    manifestBlobId: await store(bytes),
    plainSize,
    plainSha256,
    chunkSize: CHUNK_SIZE,
    chunkCount: total,
  };
}

export async function unpackFile(
  keys: Keys,
  id: string,
  input: BlobRef,
  read: (hash: string) => Promise<Bytes>,
  width: 2 | 4 = 4
) {
  const ref = parse(BlobRef, input);
  async function checked(hash: string, size?: number) {
    const bytes = await read(hash);
    if (
      (size !== undefined && bytes.length !== size) ||
      (await sha256(bytes)) !== hash
    )
      throw new Error("Stored object mismatch");
    return bytes;
  }
  let data: Bytes;
  if (ref.kind === "single") {
    data = await open(
      keys.contentKey,
      id,
      { type: 1 },
      await checked(ref.blobId, ref.cipherSize)
    );
  } else {
    const bytes = await checked(ref.manifestBlobId);
    const manifest = parse(
      ChunkManifest,
      JSON.parse(decode(await open(keys.metaKey, id, { type: 3 }, bytes)))
    );
    if (
      manifest.plainSha256 !== ref.plainSha256 ||
      manifest.plainSize !== ref.plainSize ||
      manifest.chunks.length !== ref.chunkCount
    )
      throw new Error("Manifest mismatch");
    const manifestNonce = bytes.slice(6, 18);
    data = new Uint8Array(ref.plainSize);
    for (let start = 0; start < manifest.chunks.length; start += width) {
      await runBatch(
        manifest.chunks.slice(start, start + width).map(async (c) => {
          const part = await open(
            keys.contentKey,
            id,
            { type: 2, manifestNonce, index: c.index, total: ref.chunkCount },
            await checked(c.blobId, c.cipherSize)
          );
          data.set(part, c.index * CHUNK_SIZE);
        })
      );
    }
  }
  if (data.length !== ref.plainSize || (await sha256(data)) !== ref.plainSha256)
    throw new Error("Plaintext mismatch");
  return data;
}
