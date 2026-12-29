import { expect, test } from "vitest";
import { CHUNK_SIZE } from "../src/core/schema";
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
