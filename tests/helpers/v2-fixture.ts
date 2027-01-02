import { type Bytes, random } from "../../src/crypto/bytes";
import { deriveMasterKeys, type Keys } from "../../src/crypto/keys";
import { StateStore } from "../../src/local/state-store";
import { FakeRemoteStore } from "../../src/remote/fake-store";
import type { VaultSession } from "../../src/sync/vault";
import {
  commitPreparedVaultV2,
  prepareVaultV2Draft,
  unlockVaultV2,
} from "../../src/sync/vault-v2";

const IDB_STORES = [
  "meta",
  "files",
  "pending",
  "outbox",
  "textBaseCache",
] as const;
const APP_ID_BOUND_META_KEYS = new Set([
  "epochCutoverDraftBoxV2",
  "epochJoinTxBox",
  "epochJoinSupersededBox",
  "credKey",
  "credentials",
  "pendingV2InitBox",
]);
const REKEYABLE_V2_SK_KEYS = new Set(["v2SecretKeyBox", "v2SkKey"]);

type StoredObj = {
  body: Bytes;
  etag: string;
  size: number;
  modifiedAtMs: number;
  contentType?: string;
  appendable: boolean;
};

type FakeRemoteInternals = {
  objects: Map<string, StoredObj>;
  revision: number;
  supportsPutIfMatch?: boolean;
  supportsAppendObject?: boolean;
  forceFullRange?: boolean;
};

export type FakeRemoteSnapshot = {
  objects: Array<[string, StoredObj]>;
  revision: number;
  supportsPutIfMatch?: boolean;
  supportsAppendObject?: boolean;
  forceFullRange?: boolean;
};

export function snapshotFakeRemote(
  remote: FakeRemoteStore
): FakeRemoteSnapshot {
  const internal = remote as unknown as FakeRemoteInternals;
  return {
    objects: [...internal.objects.entries()].map(([k, v]) => [
      k,
      { ...v, body: v.body.slice(0) },
    ]),
    revision: internal.revision,
    supportsPutIfMatch: internal.supportsPutIfMatch,
    supportsAppendObject: internal.supportsAppendObject,
    forceFullRange: internal.forceFullRange,
  };
}

export function restoreFakeRemote<T extends FakeRemoteStore = FakeRemoteStore>(
  snapshot: FakeRemoteSnapshot,
  createTarget: () => T = () => new FakeRemoteStore() as T
): T {
  const remote = createTarget();
  const internal = remote as unknown as FakeRemoteInternals;
  internal.objects = new Map(
    snapshot.objects.map(([k, v]) => [k, { ...v, body: v.body.slice(0) }])
  );
  internal.revision = snapshot.revision;
  if (snapshot.supportsPutIfMatch !== undefined)
    internal.supportsPutIfMatch = snapshot.supportsPutIfMatch;
  if (snapshot.supportsAppendObject !== undefined)
    internal.supportsAppendObject = snapshot.supportsAppendObject;
  if (snapshot.forceFullRange !== undefined)
    internal.forceFullRange = snapshot.forceFullRange;
  return remote;
}

export type StateStoreSnapshot = {
  meta: Array<[IDBValidKey, unknown]>;
  tables: Record<Exclude<(typeof IDB_STORES)[number], "meta">, unknown[]>;
  v2Secret?: {
    encoded: string;
    pin: { vaultId: string; genesisSha256: string };
  };
};

function openIdb(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error("IDB transaction aborted"));
  });
}

function reqResult<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function snapshotStateStore(
  state: StateStore
): Promise<StateStoreSnapshot> {
  let v2Secret: StateStoreSnapshot["v2Secret"];
  const db = await openIdb(`wugan-sync-${state.vaultAppId}`);
  try {
    const tx = db.transaction([...IDB_STORES], "readonly");
    const metaStore = tx.objectStore("meta");
    const keys = await reqResult(metaStore.getAllKeys());
    const meta: Array<[IDBValidKey, unknown]> = [];
    let hasV2SkBox = false;
    let v2Pin: { vaultId: string; genesisSha256: string } | undefined;
    for (const k of keys) {
      if (typeof k === "string" && APP_ID_BOUND_META_KEYS.has(k)) {
        throw new Error(
          `拒绝跨 appId 快照包含 appId 绑定记录的 StateStore（命中键: ${k}）`
        );
      }
      if (typeof k === "string" && REKEYABLE_V2_SK_KEYS.has(k)) {
        if (k === "v2SecretKeyBox") hasV2SkBox = true;
        continue;
      }
      const val = await reqResult(metaStore.get(k));
      if (k === "v2VaultPin" && val && typeof val === "object") {
        const p = val as { vaultId?: string; genesisSha256?: string };
        if (p.vaultId && p.genesisSha256) {
          v2Pin = { vaultId: p.vaultId, genesisSha256: p.genesisSha256 };
        }
      }
      meta.push([k, structuredClone(val)]);
    }
    const tables: StateStoreSnapshot["tables"] = {
      files: structuredClone(await reqResult(tx.objectStore("files").getAll())),
      pending: structuredClone(
        await reqResult(tx.objectStore("pending").getAll())
      ),
      outbox: structuredClone(
        await reqResult(tx.objectStore("outbox").getAll())
      ),
      textBaseCache: structuredClone(
        await reqResult(tx.objectStore("textBaseCache").getAll())
      ),
    };
    await txDone(tx);
    if (hasV2SkBox && v2Pin) {
      const encoded = await state.getV2SecretKey(v2Pin);
      if (encoded) v2Secret = { encoded, pin: v2Pin };
    }
    return { meta, tables, ...(v2Secret ? { v2Secret } : {}) };
  } finally {
    db.close();
  }
}

export async function restoreStateStore(
  snapshot: StateStoreSnapshot,
  newAppId: string
): Promise<StateStore> {
  const init = await StateStore.open(newAppId);
  init.close();
  const db = await openIdb(`wugan-sync-${newAppId}`);
  try {
    const tx = db.transaction([...IDB_STORES], "readwrite");
    const metaStore = tx.objectStore("meta");
    metaStore.clear();
    for (const [k, v] of snapshot.meta) {
      metaStore.put(structuredClone(v), k);
    }
    for (const table of [
      "files",
      "pending",
      "outbox",
      "textBaseCache",
    ] as const) {
      const store = tx.objectStore(table);
      store.clear();
      for (const row of snapshot.tables[table]) {
        store.put(structuredClone(row));
      }
    }
    await txDone(tx);
  } finally {
    db.close();
  }
  const restored = await StateStore.open(newAppId);
  if (snapshot.v2Secret) {
    await restored.setV2SecretKey(
      snapshot.v2Secret.encoded,
      snapshot.v2Secret.pin
    );
  }
  return restored;
}

export function cloneVaultSession<T extends VaultSession>(session: T): T {
  return structuredClone(session);
}

export async function createEnvelopeKeysOnly(): Promise<Keys> {
  const master = random(32);
  try {
    return await deriveMasterKeys(master);
  } finally {
    master.fill(0);
  }
}

export type V2VaultSnapshot = {
  password: string;
  secretKeyEncoded: string;
  recoveryKeyEncoded: string | null;
  remote: FakeRemoteSnapshot;
  state: StateStoreSnapshot;
  session: VaultSession & { protocolVersion: 2 };
  clone: (appId?: string) => Promise<{
    remote: FakeRemoteStore;
    state: StateStore;
    session: VaultSession & { protocolVersion: 2 };
    password: string;
    secretKeyEncoded: string;
    recoveryKeyEncoded: string | null;
  }>;
};

export async function createV2VaultSnapshot(options?: {
  password?: string;
  updateMode?: "if-match-object" | "oss-append-log";
}): Promise<V2VaultSnapshot> {
  const password = options?.password ?? "pw-fixture-v2";
  const updateMode = options?.updateMode ?? "if-match-object";
  const remote = new FakeRemoteStore();
  if (updateMode === "oss-append-log") {
    remote.supportsAppendObject = true;
  } else {
    remote.supportsPutIfMatch = true;
  }
  const seedId = `fixture-seed-${crypto.randomUUID()}`;
  const state = await StateStore.open(seedId);
  try {
    const prep = await prepareVaultV2Draft({
      state,
      password,
      updateMode,
    });
    await commitPreparedVaultV2({
      remote,
      state,
      password,
    });
    const unlocked = await unlockVaultV2({
      remote,
      state,
      password,
      secretKeyText: prep.draft.secretKeyEncoded,
    });
    const remoteSnap = snapshotFakeRemote(remote);
    const stateSnap = await snapshotStateStore(state);
    const sessionSnap = cloneVaultSession(unlocked.session);
    return {
      password,
      secretKeyEncoded: prep.draft.secretKeyEncoded,
      recoveryKeyEncoded: prep.draft.recoveryKeyEncoded,
      remote: remoteSnap,
      state: stateSnap,
      session: sessionSnap,
      async clone(appId = `fixture-${crypto.randomUUID()}`) {
        return {
          remote: restoreFakeRemote(remoteSnap),
          state: await restoreStateStore(stateSnap, appId),
          session: cloneVaultSession(sessionSnap),
          password,
          secretKeyEncoded: prep.draft.secretKeyEncoded,
          recoveryKeyEncoded: prep.draft.recoveryKeyEncoded,
        };
      },
    };
  } finally {
    state.close();
  }
}
