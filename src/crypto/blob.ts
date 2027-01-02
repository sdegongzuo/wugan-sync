import { parse } from "valibot";
import { runBatch } from "../core/concurrency";
import { BlobRef, CHUNK_SIZE, ChunkManifest } from "../core/schema";
import { type Bytes, decode, random, sha256, utf8 } from "./bytes";
import { aadVaultId, nonce, open, seal } from "./envelope";
import { base64, from64, type Keys } from "./keys";

export type StoredObject = { blobId: string; bytes: Bytes; index?: number };
export type FileDraft = { fileSeedBase64: string; plainSha256: string };
export type BlobProgress = {
  chunkDone: number;
  chunkTotal: number;
  bytesDone: number;
  bytesTotal: number;
  resumed?: boolean;
};
export async function createFileDraft(
  data: Bytes,
  knownPlainSha256?: string
): Promise<FileDraft> {
  return {
    fileSeedBase64: base64(random(16)),
    plainSha256: knownPlainSha256 ?? (await sha256(data)),
  };
}

export async function packFile(
  keys: Keys,
  id: string,
  source: Bytes,
  draft: FileDraft,
  emit: (obj: StoredObject) => Promise<void>,
  width: 2 | 4 = 4,
  epochId?: string,
  verifiedPlainSha256?: string,
  onProgress?: (progress: BlobProgress) => void,
  skipChunks?: ReadonlyMap<number, string>
): Promise<BlobRef> {
  const aid = epochId ? aadVaultId(id, epochId) : id;
  const data = source;
  const plainSize = data.length;
  const { fileSeedBase64, plainSha256: expected } = draft;
  const seed = from64(fileSeedBase64);
  const plainSha256 = verifiedPlainSha256 ?? (await sha256(data));
  if (base64(seed) !== fileSeedBase64 || plainSha256 !== expected)
    throw new Error("Stale file draft");
  async function store(bytes: Bytes, index: number) {
    const blobId = await sha256(bytes);
    await emit({ blobId, bytes, index });
    return blobId;
  }
  if (plainSize <= CHUNK_SIZE) {
    const bytes = await seal(
      keys.contentKey,
      aid,
      { type: 1 },
      data,
      await nonce(seed, aid, "single")
    );
    const blobId = await store(bytes, 0);
    onProgress?.({
      chunkDone: 1,
      chunkTotal: 1,
      bytesDone: plainSize,
      bytesTotal: plainSize,
    });
    return {
      kind: "single",
      plainSize,
      plainSha256,
      cipherSize: bytes.length,
      ...(epochId ? { epochId } : {}),
      blobId,
    };
  }
  const manifestNonce = await nonce(seed, aid, "manifest");
  const total = Math.ceil(plainSize / CHUNK_SIZE);
  const chunks: ChunkManifest["chunks"] = [];
  let completedChunks = 0;
  let completedBytes = 0;
  for (let start = 0; start < total; start += width) {
    const pending: Promise<{
      index: number;
      bytes: Bytes;
      blobId: string;
      plainSize: number;
    }>[] = [];
    for (let offset = 0; offset < Math.min(width, total - start); offset++) {
      const index = start + offset;
      const part = data.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE);
      const reusedBlobId = skipChunks?.get(index);
      if (reusedBlobId) {
        // 1. 已上传分片沿用登记的 blobId，cipherSize 等于明文 + 18B 信封头 + 16B GCM tag。
        chunks.push({
          index,
          blobId: reusedBlobId,
          plainSize: part.length,
          cipherSize: part.length + 34,
        });
        completedChunks++;
        completedBytes += part.length;
        continue;
      }
      pending.push(
        (async () => {
          const bytes = await seal(
            keys.contentKey,
            aid,
            { type: 2, manifestNonce, index, total },
            part,
            await nonce(seed, aid, index)
          );
          return {
            index,
            bytes,
            blobId: await sha256(bytes),
            plainSize: part.length,
          };
        })()
      );
    }
    if (!pending.length) continue;
    const batch = await runBatch(pending);
    await runBatch(
      batch.map(async ({ index, blobId, bytes, plainSize: partSize }) => {
        await emit({ blobId, bytes, index });
        completedChunks++;
        completedBytes += partSize;
        onProgress?.({
          chunkDone: completedChunks,
          chunkTotal: total,
          bytesDone: completedBytes,
          bytesTotal: plainSize,
        });
      })
    );
    for (const { index, blobId, plainSize: partSize, bytes } of batch)
      chunks.push({
        index,
        blobId,
        plainSize: partSize,
        cipherSize: bytes.length,
      });
  }
  chunks.sort((a, b) => a.index - b.index);
  const manifest: ChunkManifest = {
    formatVersion: 1,
    plainSha256,
    plainSize,
    chunks,
  };
  const bytes = await seal(
    keys.metaKey,
    aid,
    { type: 3 },
    utf8(JSON.stringify(manifest)),
    manifestNonce
  );
  return {
    kind: "chunked",
    manifestBlobId: await store(bytes, total),
    plainSize,
    plainSha256,
    ...(epochId ? { epochId } : {}),
    chunkSize: CHUNK_SIZE,
    chunkCount: total,
  };
}

export async function unpackFile(
  keys: Keys,
  id: string,
  input: BlobRef,
  read: (hash: string, chunk?: boolean) => Promise<Bytes>,
  width: 2 | 4 = 4,
  epochId?: string,
  onProgress?: (progress: BlobProgress) => void
) {
  const ref = parse(BlobRef, input);
  if ((ref.epochId ?? undefined) !== (epochId ?? undefined))
    throw new Error("Blob epoch mismatch");
  const nsEpoch = epochId ?? ref.epochId;
  const aid = nsEpoch ? aadVaultId(id, nsEpoch) : id;
  async function checked(hash: string, size?: number, chunk = false) {
    const bytes = await read(hash, chunk);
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
      aid,
      { type: 1 },
      await checked(ref.blobId, ref.cipherSize)
    );
    onProgress?.({
      chunkDone: 1,
      chunkTotal: 1,
      bytesDone: data.length,
      bytesTotal: ref.plainSize,
    });
  } else {
    const bytes = await checked(ref.manifestBlobId);
    const manifest = parse(
      ChunkManifest,
      JSON.parse(decode(await open(keys.metaKey, aid, { type: 3 }, bytes)))
    );
    if (
      manifest.plainSha256 !== ref.plainSha256 ||
      manifest.plainSize !== ref.plainSize ||
      manifest.chunks.length !== ref.chunkCount
    )
      throw new Error("Manifest mismatch");
    const manifestNonce = bytes.slice(6, 18);
    data = new Uint8Array(ref.plainSize);
    let completedChunks = 0;
    let completedBytes = 0;
    onProgress?.({
      chunkDone: 0,
      chunkTotal: ref.chunkCount,
      bytesDone: 0,
      bytesTotal: ref.plainSize,
    });
    // 2. 滑动窗口并发下载分片，避免单个慢分片阻塞整批。
    let next = 0;
    let failed = false;
    let firstError: unknown;
    const workerCount = Math.min(width, manifest.chunks.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (!failed) {
        const i = next++;
        if (i >= manifest.chunks.length) break;
        const c = manifest.chunks[i];
        try {
          const part = await open(
            keys.contentKey,
            aid,
            { type: 2, manifestNonce, index: c.index, total: ref.chunkCount },
            await checked(c.blobId, c.cipherSize, true)
          );
          data.set(part, c.index * CHUNK_SIZE);
          completedChunks++;
          completedBytes += c.plainSize;
          onProgress?.({
            chunkDone: completedChunks,
            chunkTotal: ref.chunkCount,
            bytesDone: completedBytes,
            bytesTotal: ref.plainSize,
          });
        } catch (err) {
          if (!failed) {
            failed = true;
            firstError = err;
          }
          return;
        }
      }
    });
    await Promise.allSettled(workers);
    if (failed) throw firstError;
  }
  if (data.length !== ref.plainSize || (await sha256(data)) !== ref.plainSha256)
    throw new Error("Plaintext mismatch");
  return data;
}
