import { expect, test, vi } from "vitest";
import { gzip, utf8 } from "../src/crypto/bytes";
import { type SecretStore, StateStore } from "../src/local/state-store";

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

async function rawMeta(appId: string, key: string): Promise<unknown> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const r = indexedDB.open(`wugan-sync-${appId}`);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  try {
    return await new Promise<unknown>((resolve, reject) => {
      const req = db.transaction("meta").objectStore("meta").get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

async function putRawMeta(appId: string, key: string, value: unknown) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const r = indexedDB.open(`wugan-sync-${appId}`);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("meta", "readwrite");
      tx.objectStore("meta").put(value, key);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

function memorySecrets(): SecretStore & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getSecret(id) {
      if (!/^[a-z0-9-]+$/.test(id)) throw new Error("Invalid secret ID");
      return map.get(id) ?? null;
    },
    setSecret(id, secret) {
      if (!/^[a-z0-9-]+$/.test(id)) throw new Error("Invalid secret ID");
      if (secret) map.set(id, secret);
      else map.delete(id);
    },
  };
}

test("IndexedDB credentials are encrypted with non-extractable key and migrate legacy plaintext", async () => {
  const appId = "cred-encrypted";
  const s = await StateStore.open(appId);
  await s.setCredentials({ accessKeyId: "ak-1", secretAccessKey: "sk-1" });
  s.close();

  const raw = (await rawMeta(appId, "credentials")) as Record<string, unknown>;
  const key = (await rawMeta(appId, "credKey")) as CryptoKey;
  expect(raw.v).toBe(1);
  expect(raw.accessKeyId).toBeUndefined();
  expect(raw.secretAccessKey).toBeUndefined();
  expect(key.extractable).toBe(false);

  const reopened = await StateStore.open(appId);
  expect(await reopened.getCredentials()).toEqual({
    accessKeyId: "ak-1",
    secretAccessKey: "sk-1",
  });
  await reopened.setCredentials(null);
  expect(await reopened.getCredentials()).toBeUndefined();
  reopened.close();
  expect(await rawMeta(appId, "credentials")).toBeUndefined();
  expect(await rawMeta(appId, "credKey")).toBeUndefined();

  await putRawMeta(appId, "credentials", {
    accessKeyId: "legacy-ak",
    secretAccessKey: "legacy-sk",
  });
  const migrated = await StateStore.open(appId);
  expect(await migrated.getCredentials()).toEqual({
    accessKeyId: "legacy-ak",
    secretAccessKey: "legacy-sk",
  });
  migrated.close();
  const upgraded = (await rawMeta(appId, "credentials")) as Record<
    string,
    unknown
  >;
  expect(upgraded.v).toBe(1);
  expect(upgraded.secretAccessKey).toBeUndefined();
});

test("IndexedDB credentials stay in memory when CryptoKey cannot be cloned", async () => {
  const appId = "cred-clone-fallback";
  const s = await StateStore.open(appId);
  const spy = vi
    .spyOn(IDBObjectStore.prototype, "put")
    .mockImplementationOnce(() => {
      throw new DOMException("unsupported", "DataCloneError");
    });
  try {
    await s.setCredentials({ accessKeyId: "ak-fb", secretAccessKey: "sk-fb" });
  } finally {
    spy.mockRestore();
  }
  expect(await s.getCredentials()).toEqual({
    accessKeyId: "ak-fb",
    secretAccessKey: "sk-fb",
  });
  s.close();
  expect(await rawMeta(appId, "credentials")).toBeUndefined();
  expect(await rawMeta(appId, "credKey")).toBeUndefined();
  const reopened = await StateStore.open(appId);
  expect(await reopened.getCredentials()).toBeUndefined();
  reopened.close();
});

test("SecretStorage isolates vaults by appId, migrates IDB credentials, and falls back on error", async () => {
  const secrets = memorySecrets();
  const a = await StateStore.open("VaultA", undefined, secrets);
  const b = await StateStore.open("vaulta", undefined, secrets);
  await a.setCredentials({ accessKeyId: "ak-A", secretAccessKey: "sk-A" });
  expect(await b.getCredentials()).toBeUndefined();
  expect(secrets.map.size).toBe(1);
  expect(await rawMeta("VaultA", "credentials")).toBeUndefined();
  expect(await rawMeta("VaultA", "credKey")).toBeUndefined();
  await a.setCredentials(null);
  expect(await a.getCredentials()).toBeUndefined();
  expect(secrets.map.size).toBe(0);
  a.close();
  b.close();

  const legacyId = "cred-migrate-secret";
  const plainStore = await StateStore.open(legacyId);
  await plainStore.setCredentials({
    accessKeyId: "ak-old",
    secretAccessKey: "sk-old",
  });
  plainStore.close();

  const upgraded = await StateStore.open(legacyId, undefined, secrets);
  expect(await upgraded.getCredentials()).toEqual({
    accessKeyId: "ak-old",
    secretAccessKey: "sk-old",
  });
  upgraded.close();
  expect(secrets.map.size).toBe(1);
  expect(await rawMeta(legacyId, "credentials")).toBeUndefined();
  expect(await rawMeta(legacyId, "credKey")).toBeUndefined();

  const broken: SecretStore = {
    getSecret() {
      throw new Error("unavailable");
    },
    setSecret() {
      throw new Error("unavailable");
    },
  };
  const fallback = await StateStore.open("cred-secret-err", undefined, broken);
  await fallback.setCredentials({
    accessKeyId: "ak-err",
    secretAccessKey: "sk-err",
  });
  expect(await fallback.getCredentials()).toEqual({
    accessKeyId: "ak-err",
    secretAccessKey: "sk-err",
  });
  fallback.close();
  const raw = (await rawMeta("cred-secret-err", "credentials")) as Record<
    string,
    unknown
  >;
  expect(raw.v).toBe(1);
});

test("activity log persists bounded entries per vault and respects reset/unbind", async () => {
  const appA = "activity-a";
  const appB = "activity-b";
  const sA = await StateStore.open(appA);
  const sB = await StateStore.open(appB);

  const manyChanges = Array.from({ length: 65 }, (_, i) => ({
    direction: "push" as const,
    action: "create" as const,
    path: `bulk/note-${i}.md`,
  }));
  const entries = Array.from({ length: 120 }, (_, i) => ({
    atMs: 1000 + i,
    level: "info" as const,
    summary: `同步完成 ${i}`,
    ...(i === 119 ? { changes: manyChanges } : {}),
  }));
  await sA.setActivityLog(entries);
  expect(await sB.getActivityLog()).toEqual([]);
  sA.close();
  sB.close();

  const reopened = await StateStore.open(appA);
  const loaded = await reopened.getActivityLog();
  expect(loaded).toHaveLength(100);
  expect(loaded[0].summary).toBe("同步完成 20");
  expect(loaded[99].summary).toBe("同步完成 119");
  expect(loaded[99].changes).toHaveLength(50);
  expect(loaded[99].omittedChanges).toBe(15);

  await reopened.resetSyncIndex();
  expect(await reopened.getActivityLog()).toHaveLength(100);

  await reopened.unbindRemote();
  expect(await reopened.getActivityLog()).toEqual([]);
  reopened.close();

  await putRawMeta(appA, "activityLog", [
    { atMs: 10, level: "info", summary: "valid" },
    { atMs: "bad", level: "info", summary: "invalid" },
    null,
  ]);
  const sanitized = await StateStore.open(appA);
  expect(await sanitized.getActivityLog()).toEqual([
    { atMs: 10, level: "info", summary: "valid" },
  ]);
  await sanitized.setActivityLog([]);
  expect(await sanitized.getActivityLog()).toEqual([]);
  await sanitized.setLastSync({ atMs: 12345, pushed: 2, pulled: 3 });
  sanitized.close();
  expect(await rawMeta(appA, "activityLog")).toBeUndefined();

  const withLast = await StateStore.open(appA);
  expect(await withLast.getLastSync()).toEqual({
    atMs: 12345,
    pushed: 2,
    pulled: 3,
  });
  await withLast.resetSyncIndex();
  expect(await withLast.getLastSync()).toBeUndefined();
  withLast.close();
});

test("OSS risk and unknown versioning acknowledgements survive reset and clear on unbind", async () => {
  const a = await StateStore.open("oss-ack-a");
  const b = await StateStore.open("oss-ack-b");
  expect(await a.getOssRiskAck()).toBeUndefined();
  expect(await a.getOssUnknownVersioningAck()).toBeUndefined();
  await a.setOssRiskAck();
  await a.setOssUnknownVersioningAck("oss|endpoint|bucket|region|root");
  const risk = await a.getOssRiskAck();
  const unknown = await a.getOssUnknownVersioningAck();
  expect(risk?.version).toBe(1);
  expect(unknown?.target).toBe("oss|endpoint|bucket|region|root");
  expect(await b.getOssRiskAck()).toBeUndefined();
  expect(await b.getOssUnknownVersioningAck()).toBeUndefined();
  a.close();

  const reset = await StateStore.open("oss-ack-a");
  expect((await reset.getOssRiskAck())?.atMs).toBe(risk?.atMs);
  expect((await reset.getOssUnknownVersioningAck())?.target).toBe(
    unknown?.target
  );
  await reset.commit({ vaultId: "vault-1" });
  await reset.resetSyncIndex();
  expect(await reset.getOssRiskAck()).toBeDefined();
  expect(await reset.getOssUnknownVersioningAck()).toBeDefined();
  expect(await reset.getVaultId()).toBe("vault-1");
  await reset.unbindRemote();
  expect(await reset.getVaultId()).toBeUndefined();
  expect(await reset.getOssRiskAck()).toBeUndefined();
  expect(await reset.getOssUnknownVersioningAck()).toBeUndefined();
  reset.close();
  b.close();
});
