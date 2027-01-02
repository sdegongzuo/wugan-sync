import { expect, test, vi } from "vitest";
import { gzip, sha256, utf8 } from "../src/crypto/bytes";
import {
  CredentialPersistError,
  type SecretStore,
  StateStore,
} from "../src/local/state-store";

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
    "blame",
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
  const tombstone = (await rawMeta(appId, "credentials")) as Record<
    string,
    unknown
  >;
  expect(tombstone.v).toBe(1);
  expect(tombstone.secretAccessKey).toBeUndefined();
  expect(
    ((await rawMeta(appId, "credKey")) as { extractable?: boolean } | undefined)
      ?.extractable
  ).toBe(false);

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
  expect(
    ((await rawMeta("VaultA", "credentials")) as { v?: number } | undefined)?.v
  ).toBe(1);
  expect(
    (
      (await rawMeta("VaultA", "credKey")) as
        | { extractable?: boolean }
        | undefined
    )?.extractable
  ).toBe(false);
  await a.setCredentials(null);
  expect(await a.getCredentials()).toBeUndefined();
  expect(secrets.map.size).toBe(1);
  expect(JSON.parse([...secrets.map.values()][0]).deleted).toBe(true);
  a.close();
  b.close();
  secrets.map.clear();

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
  expect(
    ((await rawMeta(legacyId, "credentials")) as { v?: number } | undefined)?.v
  ).toBe(1);
  expect(
    (
      (await rawMeta(legacyId, "credKey")) as
        | { extractable?: boolean }
        | undefined
    )?.extractable
  ).toBe(false);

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

async function secretIdFor(appId: string) {
  return `wugan-sync-${(await sha256(utf8(appId))).slice(0, 16)}-creds`;
}
async function v2SecretIdFor(appId: string) {
  return `wugan-sync-${(await sha256(utf8(appId))).slice(0, 16)}-v2sk`;
}

test("credential dual-write heals lost SecretStorage and resolves newest bundle by rev", async () => {
  const appId = "cred-self-heal";
  const secrets = memorySecrets();
  const a = await StateStore.open(appId, undefined, secrets);
  await a.setCredentials({ accessKeyId: "ak1", secretAccessKey: "sk1" });
  a.close();
  const id = await secretIdFor(appId);
  const first = JSON.parse(secrets.map.get(id)!) as Record<string, unknown>;
  expect(first.v).toBe(2);
  expect(first.rev).toBe(1);
  secrets.map.delete(id);

  const b = await StateStore.open(appId, undefined, secrets);
  expect(await b.getCredentials()).toEqual({
    accessKeyId: "ak1",
    secretAccessKey: "sk1",
  });
  expect(JSON.parse(secrets.map.get(id)!).rev).toBe(1);

  await b.setCredentials({ accessKeyId: "ak2", secretAccessKey: "sk2" });
  secrets.map.set(
    id,
    JSON.stringify({
      v: 2,
      rev: 1,
      updatedAtMs: 0,
      accessKeyId: "stale",
      secretAccessKey: "stale",
    })
  );
  expect(await b.getCredentials()).toEqual({
    accessKeyId: "ak2",
    secretAccessKey: "sk2",
  });
  expect(JSON.parse(secrets.map.get(id)!).accessKeyId).toBe("ak2");

  secrets.map.set(
    id,
    JSON.stringify({
      v: 2,
      rev: 99,
      updatedAtMs: 10,
      accessKeyId: "ak3",
      secretAccessKey: "sk3",
    })
  );
  expect(await b.getCredentials()).toEqual({
    accessKeyId: "ak3",
    secretAccessKey: "sk3",
  });
  b.close();
  const c = await StateStore.open(appId);
  expect(await c.getCredentials()).toEqual({
    accessKeyId: "ak3",
    secretAccessKey: "sk3",
  });
  c.close();
});

test("credential tombstone prevents stale SecretStorage resurrection", async () => {
  const appId = "cred-tombstone";
  const secrets = memorySecrets();
  const a = await StateStore.open(appId, undefined, secrets);
  await a.setCredentials({ accessKeyId: "ak-old", secretAccessKey: "sk-old" });
  const id = await secretIdFor(appId);
  const staleSecret = JSON.stringify({
    accessKeyId: "ak-old",
    secretAccessKey: "sk-old",
  });
  await a.setCredentials(null);
  secrets.map.set(id, staleSecret);
  expect(await a.getCredentials()).toBeUndefined();
  expect(JSON.parse(secrets.map.get(id)!).deleted).toBe(true);
  a.close();

  const b = await StateStore.open(appId, undefined, secrets);
  secrets.map.set(id, staleSecret);
  expect(await b.getCredentials()).toBeUndefined();
  expect(JSON.parse(secrets.map.get(id)!).deleted).toBe(true);
  b.close();
});

test("credential writes fall back to SecretStorage and raise CredentialPersistError when both fail", async () => {
  const appId = "cred-idb-fail";
  const secrets = memorySecrets();
  const a = await StateStore.open(appId, undefined, secrets);
  const put = vi
    .spyOn(IDBObjectStore.prototype, "put")
    .mockImplementationOnce(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
  try {
    await a.setCredentials({
      accessKeyId: "ak-fallback",
      secretAccessKey: "sk-fallback",
    });
  } finally {
    put.mockRestore();
  }
  const id = await secretIdFor(appId);
  expect(JSON.parse(secrets.map.get(id)!).accessKeyId).toBe("ak-fallback");
  a.close();
  const reopened = await StateStore.open(appId, undefined, secrets);
  expect(await reopened.getCredentials()).toEqual({
    accessKeyId: "ak-fallback",
    secretAccessKey: "sk-fallback",
  });
  reopened.close();

  const both = await StateStore.open("cred-both-fail", undefined, secrets);
  const putBoth = vi
    .spyOn(IDBObjectStore.prototype, "put")
    .mockImplementationOnce(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
  const setSecret = vi.spyOn(secrets, "setSecret").mockImplementation(() => {
    throw new Error("keychain unavailable");
  });
  try {
    await expect(
      both.setCredentials({ accessKeyId: "ak", secretAccessKey: "sk" })
    ).rejects.toBeInstanceOf(CredentialPersistError);
  } finally {
    putBoth.mockRestore();
    setSecret.mockRestore();
  }
  both.close();

  const secretThrows = memorySecrets();
  const setThrows = vi
    .spyOn(secretThrows, "setSecret")
    .mockImplementation(() => {
      throw new Error("keychain unavailable");
    });
  const idbOnly = await StateStore.open(
    "cred-secret-throw",
    undefined,
    secretThrows
  );
  try {
    await expect(
      idbOnly.setCredentials({
        accessKeyId: "ak-idb",
        secretAccessKey: "sk-idb",
      })
    ).resolves.toBeUndefined();
    expect(await idbOnly.getCredentials()).toEqual({
      accessKeyId: "ak-idb",
      secretAccessKey: "sk-idb",
    });
  } finally {
    setThrows.mockRestore();
  }
  idbOnly.close();
  const idbOnlyReopen = await StateStore.open("cred-secret-throw");
  expect(await idbOnlyReopen.getCredentials()).toEqual({
    accessKeyId: "ak-idb",
    secretAccessKey: "sk-idb",
  });
  idbOnlyReopen.close();
});

test("legacy SecretStorage and per-field credentials migrate without mixing sources", async () => {
  const appId = "cred-legacy-priority";
  const secrets = memorySecrets();
  const id = await secretIdFor(appId);
  secrets.map.set(
    id,
    JSON.stringify({ accessKeyId: "secret-ak", secretAccessKey: "secret-sk" })
  );
  const seed = await StateStore.open(appId);
  seed.close();
  await putRawMeta(appId, "credentials", {
    accessKeyId: "idb-ak",
    secretAccessKey: "idb-sk",
  });
  const priority = await StateStore.open(appId, undefined, secrets);
  expect(await priority.getCredentials()).toEqual({
    accessKeyId: "secret-ak",
    secretAccessKey: "secret-sk",
  });
  expect(JSON.parse(secrets.map.get(id)!).v).toBe(2);
  const rawBox = (await rawMeta(appId, "credentials")) as Record<
    string,
    unknown
  >;
  expect(rawBox.v).toBe(1);
  expect(rawBox.secretAccessKey).toBeUndefined();
  priority.close();

  const fields = memorySecrets();
  const fieldApp = "Legacy Vault";
  fields.map.set("wugan-legacyvault-access-key-id", "pair-ak");
  fields.map.set("wugan-legacyvault-secret-access-key", "pair-sk");
  const fromFields = await StateStore.open(fieldApp, undefined, fields);
  expect(await fromFields.getCredentials()).toEqual({
    accessKeyId: "pair-ak",
    secretAccessKey: "pair-sk",
  });
  const fieldId = await secretIdFor(fieldApp);
  expect(JSON.parse(fields.map.get(fieldId)!).accessKeyId).toBe("pair-ak");
  fromFields.close();

  const partial = memorySecrets();
  partial.map.set("wugan-partialvault-access-key-id", "only-ak");
  const partialState = await StateStore.open(
    "PartialVault",
    undefined,
    partial
  );
  expect(await partialState.getCredentials()).toBeUndefined();
  partialState.close();
});

test("v2 secret key dual-writes, heals and survives unbind tombstones", async () => {
  const appId = "v2sk-dual";
  const pin = { vaultId: "vault-1", genesisSha256: "a".repeat(64) };
  const secrets = memorySecrets();
  const a = await StateStore.open(appId, undefined, secrets);
  await a.setV2SecretKey("encoded-1", pin);
  const id = await v2SecretIdFor(appId);
  const first = JSON.parse(secrets.map.get(id)!) as Record<string, unknown>;
  expect(first.v).toBe(2);
  expect(first.encoded).toBe("encoded-1");
  expect(await rawMeta(appId, "v2SecretKeyBox")).toBeDefined();
  const savedSecret = secrets.map.get(id)!;
  secrets.map.delete(id);
  expect(await a.getV2SecretKey(pin)).toBe("encoded-1");
  expect(JSON.parse(secrets.map.get(id)!).encoded).toBe("encoded-1");
  await a.setV2SecretKey("encoded-2", pin);
  a.close();

  const b = await StateStore.open(appId);
  expect(await b.getV2SecretKey(pin)).toBe("encoded-2");
  b.close();

  const c = await StateStore.open(appId, undefined, secrets);
  await c.unbindRemote();
  expect(JSON.parse(secrets.map.get(id)!).deleted).toBe(true);
  c.close();

  secrets.map.set(id, savedSecret);
  const d = await StateStore.open(appId, undefined, secrets);
  expect(await d.getV2SecretKey(pin)).toBeUndefined();
  expect(JSON.parse(secrets.map.get(id)!).deleted).toBe(true);
  d.close();
});

test("migrateConfigPaths removes legacy rows without forging unconfirmed canonical baselines, migrates retained held paths, and blocks on in-flight transactions", async () => {
  const appId = `config-paths-migrate-${crypto.randomUUID()}`;
  const state = await StateStore.open(appId);
  const row = (path: string) => ({ ...file, path });
  const version = (deviceId: string) => ({
    deviceId,
    createdAtMs: 1,
    plainSha256: hash,
    plainSize: 1,
  });
  const retainedBytes = new Uint8Array([0x01, 0x02, 0xfe, 0xff]);
  await state.commit({
    files: [
      row(".custom/app.json"),
      row(".custom/community-plugins.json"),
      row(".custom/plugins/alpha/main.js"),
      row(".custom/.platform/mobile/plugins/beta/data.json"),
      row(".obsidian/hotkeys.json"),
      row(".notes/app.json"),
    ],
    pending: [
      {
        opId: "p1",
        op: { kind: "delete", path: ".custom/appearance.json" },
        retries: 0,
        createdAtMs: 1,
      },
      {
        opId: "p1b",
        op: {
          kind: "delete",
          path: ".custom/hotkeys.json",
          baseBlob: file.blob,
        },
        retries: 0,
        createdAtMs: 1,
      },
      {
        opId: "p2",
        op: { kind: "delete", path: ".notes/keep.md" },
        retries: 0,
        createdAtMs: 1,
      },
    ],
    conflicts: [
      {
        id: "c1",
        path: ".custom/app.json",
        kind: "edit",
        mode: "local-held",
        current: version("d1"),
        other: version("d2"),
        detectedAtMs: 1,
      },
    ],
    metaPut: {
      retainedUnrecoveredConflicts: [
        {
          path: ".custom/app.json",
          copyPath: ".custom/plugins/alpha/data.json",
          txId: "tx-ret-1",
          recordedAtMs: 10,
          rawEntries: ['{"path":".custom/app.json"}'],
          inlineBytes: retainedBytes,
          sourceKind: "partial-conflict-other",
          unrecovered: false,
        },
      ],
    },
    addDirtyPaths: [".custom/app.json", ".notes/app.json"],
  });

  // 存在未完成 PULL_PLAN 时必须阻断迁移且不写迁移完成标记
  await state.commit({ metaPut: { admissionPullPlanV1: { v: 1 } } });
  await expect(state.migrateConfigPaths(".custom", "desktop")).rejects.toThrow(
    "拉取物化计划"
  );
  expect(state.files.has(".custom/app.json")).toBe(true);
  await state.commit({ metaDelete: ["admissionPullPlanV1"] });

  const migrated = await state.migrateConfigPaths(".custom", "desktop");
  expect(migrated).toBeGreaterThan(0);
  // 绝不伪造未经远端确认的规范路径基线：只保留已有真实规范行与无关笔记行
  expect([...state.files.keys()].sort()).toEqual(
    [".notes/app.json", ".obsidian/hotkeys.json"].sort()
  );
  expect(await state.getConflicts()).toEqual([
    expect.objectContaining({ id: "c1", path: ".obsidian/app.json" }),
  ]);
  // retainedUnrecovered held 路径同步迁移至规范路径，且旁键字节完好无损
  const retainedAfter = state.getRetainedUnrecovered();
  expect(retainedAfter).toHaveLength(1);
  expect(retainedAfter[0].path).toBe(".obsidian/app.json");
  expect(retainedAfter[0].copyPath).toBe(
    ".obsidian/.platform/desktop/plugins/alpha/data.json"
  );
  expect(await state.readRetainedBytes(retainedAfter[0], "inline")).toEqual(
    retainedBytes
  );
  // 仅当远端已确认存在规范基线（.obsidian/hotkeys.json）且 baseBlob 一致时保留映射后的 delete pending；
  // 未确认的 .custom/appearance.json delete 不得盲目变成对 .obsidian/appearance.json 的删除
  const pending = (await state.pending()).sort((a, b) =>
    a.opId.localeCompare(b.opId)
  );
  expect(pending.map((row) => row.op)).toEqual([
    {
      kind: "delete",
      path: ".obsidian/hotkeys.json",
      baseBlob: file.blob,
    },
    { kind: "delete", path: ".notes/keep.md" },
  ]);
  const dirty = await state.getDirtyPaths();
  for (const path of [
    ".obsidian/app.json",
    ".obsidian/appearance.json",
    ".obsidian/hotkeys.json",
    ".obsidian/.platform/desktop/community-plugins.json",
    ".obsidian/.platform/desktop/plugins/alpha/main.js",
    ".obsidian/.platform/mobile/plugins/beta/data.json",
    ".notes/app.json",
  ])
    expect(dirty).toContain(path);
  expect(dirty.some((path) => path.startsWith(".custom/"))).toBe(false);
  expect(await state.getMeta<string[]>("legacyConfigPrefixes")).toContain(
    ".custom"
  );
  expect(await state.migrateConfigPaths(".custom", "desktop")).toBe(0);
  state.close();

  const reopened = await StateStore.open(appId);
  expect([...reopened.files.keys()].sort()).toEqual(
    [".notes/app.json", ".obsidian/hotkeys.json"].sort()
  );
  expect(reopened.getRetainedUnrecovered()[0]?.path).toBe(".obsidian/app.json");
  expect(
    await reopened.readRetainedBytes(
      reopened.getRetainedUnrecovered()[0]!,
      "inline"
    )
  ).toEqual(retainedBytes);
  reopened.close();
});

test("R2 P1-1: migrateConfigPaths rejects legacy pending rename/delete whose baseBlob mismatches canonical version and retains held intent", async () => {
  const appId = `config-pending-mismatch-${crypto.randomUUID()}`;
  const state = await StateStore.open(appId);
  const hashA = "a".repeat(64);
  const hashB = "b".repeat(64);
  const blobA = {
    kind: "single" as const,
    blobId: hashA,
    plainSha256: hashA,
    plainSize: 10,
    cipherSize: 44,
  };
  const blobB = {
    kind: "single" as const,
    blobId: hashB,
    plainSha256: hashB,
    plainSize: 12,
    cipherSize: 46,
  };
  await state.commit({
    files: [
      { ...file, path: ".custom/app.json", blob: blobA },
      { ...file, path: ".obsidian/app.json", blob: blobB },
      { ...file, path: ".obsidian/hotkeys.json", blob: blobB },
    ],
    pending: [
      {
        opId: "rename-mismatch",
        op: {
          kind: "rename",
          from: ".custom/app.json",
          to: ".custom/app-backup.json",
          baseBlob: blobA,
        },
        retries: 0,
        createdAtMs: 1,
      },
      {
        opId: "delete-no-base",
        op: {
          kind: "delete",
          path: ".custom/hotkeys.json",
        },
        retries: 0,
        createdAtMs: 2,
      },
    ],
  });

  await state.migrateConfigPaths(".custom", "desktop");
  // 旧版本 A 的 rename 与无 baseBlob 的 delete 均不得被自动授权施加到规范路径版本 B
  expect(await state.pending()).toEqual([]);
  expect(state.files.get(".obsidian/app.json")?.blob.plainSha256).toBe(hashB);
  expect(state.files.get(".obsidian/hotkeys.json")?.blob.plainSha256).toBe(
    hashB
  );
  const retained = state.getRetainedUnrecovered();
  expect(retained).toHaveLength(2);
  expect(
    retained.every((r) => r.sourceKind === "legacy-config-pending-mismatch")
  ).toBe(true);
  expect(retained.map((r) => r.path).sort()).toEqual([
    ".obsidian/app.json",
    ".obsidian/hotkeys.json",
  ]);
  const dirty = await state.getDirtyPaths();
  expect(dirty).toContain(".obsidian/app.json");
  expect(dirty).toContain(".obsidian/app-backup.json");
  expect(dirty).toContain(".obsidian/hotkeys.json");
  state.close();
});

test("R3 P1-1: migrateConfigPaths strictly requires op.baseBlob and refuses legacyRow fallback even when legacyRow matches canonical hash", async () => {
  const appId = `config-pending-strict-base-${crypto.randomUUID()}`;
  const state = await StateStore.open(appId);
  const hashA = "a".repeat(64);
  const blobA = {
    kind: "single" as const,
    blobId: hashA,
    plainSha256: hashA,
    plainSize: 10,
    cipherSize: 44,
  };
  await state.commit({
    files: [
      { ...file, path: ".custom/app.json", blob: blobA },
      { ...file, path: ".obsidian/app.json", blob: blobA },
    ],
    pending: [
      {
        opId: "rename-missing-base",
        op: {
          kind: "rename",
          from: ".custom/app.json",
          to: ".custom/app-renamed.json",
        },
        retries: 0,
        createdAtMs: 1,
      },
      {
        opId: "delete-missing-base",
        op: {
          kind: "delete",
          path: ".custom/app.json",
        },
        retries: 0,
        createdAtMs: 2,
      },
    ],
  });

  await state.migrateConfigPaths(".custom", "desktop");
  // 即使 legacyRow 与 canonicalRow 同为 hashA，无 op.baseBlob 的旧 pending 也绝不得借 legacyRow 自动续命
  expect(await state.pending()).toEqual([]);
  const retained = state
    .getRetainedUnrecovered()
    .filter((r) => r.sourceKind === "legacy-config-pending-mismatch");
  expect(retained).toHaveLength(2);
  expect(retained.every((r) => r.path === ".obsidian/app.json")).toBe(true);
  state.close();
});
