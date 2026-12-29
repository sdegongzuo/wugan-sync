import { expect, test, vi } from "vitest";
import { gzip, utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";

const hash = "0".repeat(64);
const file = {
  path: "A/e\u0301.md",
  mtimeMs: 0,
  blob: {
    kind: "single" as const,
    blobId: hash,
    plainSha256: hash,
    plainSize: 0,
    cipherSize: 34,
  },
  lastCommit: { deviceId: "d", seq: 1 },
};
test("atomic files, pending, outbox and seen including abort after file write", async () => {
  const a = await StateStore.open("batch");
  await a.commit({
    files: [file],
    pending: [
      {
        opId: "p",
        op: { kind: "delete", path: "x" },
        retries: 0,
        createdAtMs: 1,
      },
    ],
    outbox: [{ seq: 1, state: "Preparing", blobs: [], createdAtMs: 0 }],
    seen: { a: 1 },
  });
  expect(a.files.get("A/é.md")?.foldPath).toBe("a/é.md");
  await expect(
    a.commit({
      removeFiles: [file.path],
      removePending: ["p"],
      outbox: [{ seq: -1, state: "Ack", blobs: [], createdAtMs: 0 }],
    })
  ).rejects.toThrow();
  expect(a.files.size).toBe(1);
  a.close();
  const b = await StateStore.open("batch");
  expect(b.files.size).toBe(1);
  expect(await b.pending()).toHaveLength(1);
  expect(await b.outbox()).toHaveLength(1);
  expect(await b.getSeen()).toEqual({ a: 1 });
  b.close();
});
test("credentials and keys isolated by appId, no extractable keys", async () => {
  const a = await StateStore.open("A");
  const b = await StateStore.open("B");
  const id = await a.deviceId();
  expect(await b.deviceId()).not.toBe(id);
  await a.setCredentials({ accessKeyId: "id", secretAccessKey: "secret" });
  expect(await b.getCredentials()).toBeUndefined();
  const key = (extractable = false) =>
    crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, extractable, [
      "encrypt",
      "decrypt",
    ]);
  const keys = { contentKey: await key(), metaKey: await key() };
  await expect(
    a.setKeys({ ...keys, metaKey: await key(true) })
  ).rejects.toThrow();
  expect(await a.setKeys(keys)).toBe("persistent");
  expect(await b.getKeys()).toBeUndefined();
  a.close();
  b.close();
  const again = await StateStore.open("A");
  expect(await again.deviceId()).toBe(id);
  expect((await again.getKeys())?.metaKey.extractable).toBe(false);
  expect((await again.getCredentials())?.secretAccessKey).toBe("secret");
  const spy = vi
    .spyOn(IDBObjectStore.prototype, "put")
    .mockImplementationOnce(() => {
      throw new DOMException("unsupported", "DataCloneError");
    });
  try {
    expect(await again.setKeys(keys)).toBe("memory");
  } finally {
    spy.mockRestore();
  }
  expect((await again.getKeys())?.metaKey).toBe(keys.metaKey);
  again.close();
  const restart = await StateStore.open("A");
  expect(await restart.getKeys()).toBeUndefined();
  restart.close();
});
test("compressed Markdown LRU promotes hits", async () => {
  const size = (await gzip(utf8("a"))).length;
  const a = await StateStore.open("cache", 2 * size);
  await a.cacheText("a.md", "a", "a");
  await a.cacheText("b.MD", "b", "b");
  expect(await a.readText("a")).toBe("a");
  await a.cacheText("c.md", "c", "c");
  await a.cacheText("x.png", "x", "x");
  expect(await a.readText("b")).toBeUndefined();
  expect(await a.readText("a")).toBe("a");
  expect(await a.readText("c")).toBe("c");
  expect(await a.readText("x")).toBeUndefined();
  a.close();
});
test("cache miss performs no IndexedDB writes", async () => {
  const a = await StateStore.open("cache-miss");
  const spy = vi.spyOn(IDBObjectStore.prototype, "put");
  try {
    expect(await a.readText("missing")).toBeUndefined();
    expect(spy).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
    a.close();
  }
});
test("memory key fallback accepts DOMException-like DataCloneError", async () => {
  const s = await StateStore.open("keys-non-error");
  const generate = () =>
    crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
  const keys = { contentKey: await generate(), metaKey: await generate() };
  const spy = vi
    .spyOn(IDBObjectStore.prototype, "put")
    .mockImplementationOnce(() => {
      throw { name: "DataCloneError" };
    });
  try {
    expect(await s.setKeys(keys)).toBe("memory");
  } finally {
    spy.mockRestore();
  }
  expect((await s.getKeys())?.metaKey).toBe(keys.metaKey);
  s.close();
});
function inspect(version?: number): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open("wugan-sync-upgrade", version);
    r.onupgradeneeded = () =>
      r.result.createObjectStore("meta").put("prior", "deviceId");
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
test("upgrade metadata-only v1 preserving identity and backup", async () => {
  (await inspect(1)).close();
  const s = await StateStore.open("upgrade");
  expect(await s.deviceId()).toBe("prior");
  s.close();
  const db = await inspect();
  expect([...Array.from(db.objectStoreNames)]).toEqual([
    "files",
    "meta",
    "outbox",
    "pending",
    "textBaseCache",
  ]);
  const tx = db.transaction(["files", "meta"]);
  expect(tx.objectStore("files").index("foldPath").unique).toBe(false);
  const backup = tx.objectStore("meta").get(["backup-v1", "deviceId"]);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
  expect(backup.result).toBe("prior");
  db.close();
});
