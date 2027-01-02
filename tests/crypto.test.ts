import { is } from "valibot";
import { expect, test, vi } from "vitest";
import { CHUNK_SIZE, VaultMeta } from "../src/core/schema";
import { packFile, unpackFile } from "../src/crypto/blob";
import { type Bytes, sha256, utf8 } from "../src/crypto/bytes";
import {
  decodeMetadata,
  encodeMetadata,
  nonce,
  open,
  seal,
} from "../src/crypto/envelope";
import {
  base64,
  createVault,
  from64,
  rekeyMasterKey,
  unlock,
} from "../src/crypto/keys";

const seed = new Uint8Array(16);
const key = await crypto.subtle.importKey(
  "raw",
  new Uint8Array(32),
  "AES-GCM",
  false,
  ["encrypt", "decrypt"]
);
test("fixed AES-256-GCM and HKDF vector", async () => {
  const bytes = await seal(
    key,
    "v",
    { type: 1 },
    utf8("abc"),
    await nonce(seed, "v", "single")
  );
  expect(
    Array.from(bytes, (x) => x.toString(16).padStart(2, "0")).join("")
  ).toBe(
    "57474e310100ecce4eea6e5c447f0e4b9eeb21e317f952d8f7933847524d1d4d6cceaa543e"
  );
  bytes[5] = 1;
  await expect(open(key, "v", { type: 1 }, bytes)).rejects.toThrow();
});
test("chunk AAD", async () => {
  const c = {
    type: 2 as const,
    manifestNonce: await nonce(seed, "v", "manifest"),
    index: 0,
    total: 2,
  };
  const bytes = await seal(key, "v", c, utf8("abc"), await nonce(seed, "v", 0));
  for (const change of [
    { index: 1 },
    { total: 3 },
    { manifestNonce: new Uint8Array(12) },
  ]) {
    await expect(open(key, "v", { ...c, ...change }, bytes)).rejects.toThrow();
  }
  await expect(open(key, "x", c, bytes)).rejects.toThrow();
  await expect(open(key, "v", c, bytes.slice(0, -1))).rejects.toThrow();
  for (const bad of [
    { index: -1, total: 2 },
    { index: 0.5, total: 2 },
    { index: 0, total: 1.5 },
  ])
    await expect(
      seal(key, "v", { ...c, ...bad }, utf8("abc"), await nonce(seed, "v", 0))
    ).rejects.toThrow("chunk");
});
test("rekey preserves existing compressed metadata", async () => {
  const { meta, keys } = await createVault("old", "v");
  expect(keys.contentKey.extractable).toBe(false);
  const b = await encodeMetadata(keys.metaKey, "v", 4, { text: "你好" });
  await expect(rekeyMasterKey(meta, "bad", "new")).rejects.toThrow("口令");
  const updated = await rekeyMasterKey(meta, "old", "new");
  await expect(unlock(updated, "old")).rejects.toThrow("口令");
  const next = await unlock(updated, "new");
  expect(await decodeMetadata(next.metaKey, "v", 4, b)).toEqual({
    text: "你好",
  });
}, 15000);
test("unlock honors stored kdf iterations", async () => {
  const { meta } = await createVault("pw", "v");
  expect(is(VaultMeta, meta)).toBe(true);
  if (!meta.crypto) throw new Error("Expected encrypted vault");
  const changed = {
    ...meta,
    crypto: { ...meta.crypto, params: { iterations: 1 } },
  };
  expect(is(VaultMeta, changed)).toBe(true);
  await expect(unlock(changed, "pw")).rejects.toThrow("口令");
}, 15000);
test.each([0, CHUNK_SIZE, CHUNK_SIZE + 1])("retry %i", async (size) => {
  const data = new Uint8Array(size);
  const draft = {
    fileSeedBase64: base64(seed),
    plainSha256: await sha256(data),
  };
  const keys = { contentKey: key, metaKey: key };
  const objects = new Map<string, Bytes>();
  const run = () =>
    packFile(keys, "v", data, draft, async ({ blobId, bytes }) => {
      expect(bytes.length).toBeLessThanOrEqual(CHUNK_SIZE + 34);
      objects.set(blobId, bytes);
    });
  const ref = await run();
  expect(await run()).toEqual(ref);
  expect(objects.size).toBe(size > CHUNK_SIZE ? 3 : 1);
  const read = async (id: string) => objects.get(id) ?? new Uint8Array();
  expect(await sha256(await unpackFile(keys, "v", ref, read))).toBe(
    draft.plainSha256
  );
  for (const b of objects.values()) b[0] ^= 1;
  await expect(unpackFile(keys, "v", ref, read)).rejects.toThrow();
  await expect(
    packFile(keys, "v", utf8("changed"), draft, async () => {})
  ).rejects.toThrow("Stale");
});

test("base64 encodes large buffers without stack overflow", () => {
  const data = new Uint8Array(256 * 1024);
  for (let i = 0; i < data.length; i++) data[i] = i & 0xff;
  const encoded = base64(data);
  expect(from64(encoded)).toEqual(data);
});

test("unpackFile uses sliding window and tags chunk reads", async () => {
  const data = new Uint8Array(CHUNK_SIZE * 4 + 17);
  data.fill(7);
  const draft = {
    fileSeedBase64: base64(seed),
    plainSha256: await sha256(data),
  };
  const keys = { contentKey: key, metaKey: key };
  const objects = new Map<string, Bytes>();
  const chunkIds: string[] = [];
  const ref = await packFile(
    keys,
    "v",
    data,
    draft,
    async ({ blobId, bytes, index }) => {
      objects.set(blobId, bytes);
      if (index !== undefined && index < 5) chunkIds[index] = blobId;
    },
    4
  );
  expect(ref.kind).toBe("chunked");
  const seenChunkFlag = new Map<string, boolean | undefined>();
  const completed: string[] = [];
  let releaseFirst = () => {};
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let othersDone = () => {};
  const allOthersCompleted = new Promise<void>((resolve) => {
    othersDone = resolve;
  });
  const pending = unpackFile(
    keys,
    "v",
    ref,
    async (hash, chunk) => {
      seenChunkFlag.set(hash, chunk);
      if (hash === chunkIds[0]) await gate;
      if (chunk) {
        completed.push(hash);
        if (completed.length === 4) othersDone();
      }
      return objects.get(hash) ?? new Uint8Array();
    },
    2
  );
  // 1. 分片 0 阻塞时，滑动窗口第 2 槽仍应继续拉完其余 4 个分片。
  await allOthersCompleted;
  expect(completed).toContain(chunkIds[1]);
  expect(completed).toContain(chunkIds[2]);
  expect(completed).toContain(chunkIds[3]);
  expect(completed).toContain(chunkIds[4]);
  expect(completed).not.toContain(chunkIds[0]);
  releaseFirst();
  const unpacked = await pending;
  expect(unpacked).toEqual(data);
  if (ref.kind === "chunked")
    expect(seenChunkFlag.get(ref.manifestBlobId)).toBe(false);
  for (const id of chunkIds) expect(seenChunkFlag.get(id)).toBe(true);
}, 30_000);

test("packFile skipChunks skips re-encrypting uploaded chunks and matches fresh manifest", async () => {
  const data = new Uint8Array(CHUNK_SIZE * 2 + 11);
  data.fill(42);
  const draft = {
    fileSeedBase64: base64(seed),
    plainSha256: await sha256(data),
  };
  const keys = { contentKey: key, metaKey: key };
  const targetBlobIds: string[] = [];
  const fullRef = await packFile(
    keys,
    "v",
    data,
    draft,
    async ({ blobId, index }) => {
      if (index !== undefined) targetBlobIds[index] = blobId;
    }
  );
  const encryptSpy = vi.spyOn(crypto.subtle, "encrypt");
  try {
    const skip = new Map<number, string>([
      [0, targetBlobIds[0]],
      [1, targetBlobIds[1]],
    ]);
    const resumedIds: (number | undefined)[] = [];
    const resumedRef = await packFile(
      keys,
      "v",
      data,
      draft,
      async ({ index }) => {
        resumedIds.push(index);
      },
      4,
      undefined,
      draft.plainSha256,
      undefined,
      skip
    );
    expect(resumedRef).toEqual(fullRef);
    // 2. 分片 0/1 跳过加密；仅加密剩余分片 2 与 manifest（共 2 次 encrypt）。
    expect(encryptSpy).toHaveBeenCalledTimes(2);
    expect(resumedIds).toEqual([2, 3]);
  } finally {
    encryptSpy.mockRestore();
  }
});
