import { expect, test, vi } from "vitest";
import { CHUNK_SIZE } from "../src/core/schema";
import { type Bytes, decode, sha256, utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { RemoteError, withTimeout } from "../src/remote/store";
import { WebDavStore } from "../src/remote/webdav-store";
import { SyncEngine } from "../src/sync/engine";
import { createEnvelopeKeysOnly } from "./helpers/v2-fixture";

const davConfig = {
  endpoint: "https://dav.example/files/",
  root: "vault",
  accessKeyId: "user",
  secretAccessKey: "pw",
};

test("chunked upload interruption persists uploadedIndices and resumes without re-uploading completed chunks", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const remote = new FakeRemoteStore();
  const state = await StateStore.open(`fault-chunk-${crypto.randomUUID()}`);
  const big = new Uint8Array(CHUNK_SIZE + 1024);
  for (let i = 0; i < big.length; i += 4096) big[i] = (i / 4096) & 255;

  const origPut = remote.put.bind(remote);
  const uploadedKeys: string[] = [];
  let blobPuts = 0;
  let failNext = true;
  let firstChunkDone!: () => void;
  const firstDone = new Promise<void>((r) => {
    firstChunkDone = r;
  });
  remote.put = async (key, body, contentType, options) => {
    if (key.includes("/blobs/")) {
      const idx = ++blobPuts;
      if (failNext && idx === 2) {
        await firstDone;
        await new Promise((r) => setTimeout(r, 15));
        failNext = false;
        throw new Error("connection dropped mid-upload");
      }
      const res = await origPut(key, body, contentType, options);
      uploadedKeys.push(key);
      if (idx === 1) firstChunkDone();
      return res;
    }
    return origPut(key, body, contentType, options);
  };

  try {
    const engine = await SyncEngine.open(remote, state, session, {
      async apply() {},
      async read(path) {
        return path === "big.bin" ? { data: big, mtimeMs: 100 } : null;
      },
    });
    await expect(engine.push("big.bin", big, 100)).rejects.toThrow(
      "connection dropped"
    );
    const outbox = await state.outbox();
    expect(outbox).toHaveLength(1);
    expect(outbox[0].blobs[0].uploadedIndices).toEqual([0]);
    const firstChunkKey = uploadedKeys[0];
    expect(firstChunkKey).toBeTruthy();

    // Retry via recover(): must NOT re-upload chunk #0
    uploadedKeys.length = 0;
    await engine.recover();
    expect(await state.outbox()).toEqual([]);
    expect(uploadedKeys).not.toContain(firstChunkKey);
    // Only chunk #1 + manifest remain to upload
    expect(uploadedKeys).toHaveLength(2);

    // Pull on second device verifies deterministic blobId & exact bytes
    const stateB = await StateStore.open(
      `fault-chunk-b-${crypto.randomUUID()}`
    );
    const filesB = new Map<string, Bytes>();
    try {
      const reader = await SyncEngine.open(remote, stateB, session, {
        async apply(op, data) {
          if (op.kind === "put" && data) filesB.set(op.path, data);
        },
      });
      await reader.pull();
      expect(await sha256(filesB.get("big.bin") ?? utf8(""))).toBe(
        await sha256(big)
      );
    } finally {
      stateB.close();
    }
  } finally {
    state.close();
  }
});

test("chunked upload manifest PUT failure recovers by uploading only manifest", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const remote = new FakeRemoteStore();
  const state = await StateStore.open(`fault-manifest-${crypto.randomUUID()}`);
  const big = new Uint8Array(CHUNK_SIZE + 512);
  for (let i = 0; i < big.length; i += 4096) big[i] = (i / 4096) & 255;

  const origPut = remote.put.bind(remote);
  const blobPutKeys: string[] = [];
  let blobPuts = 0;
  let failManifest = true;
  remote.put = async (key, body, contentType, options) => {
    if (key.includes("/blobs/")) {
      const idx = ++blobPuts;
      if (failManifest && idx === 3) {
        failManifest = false;
        throw new RemoteError(503, "SlowDown");
      }
      const res = await origPut(key, body, contentType, options);
      blobPutKeys.push(key);
      return res;
    }
    return origPut(key, body, contentType, options);
  };

  try {
    const engine = await SyncEngine.open(remote, state, session, {
      async apply() {},
      async read(path) {
        return path === "manifest.bin" ? { data: big, mtimeMs: 100 } : null;
      },
    });
    await expect(engine.push("manifest.bin", big, 100)).rejects.toThrow("503");
    const outbox = await state.outbox();
    expect(outbox).toHaveLength(1);
    expect(outbox[0].blobs[0].uploadedIndices).toEqual([0, 1]);
    const chunkKeys = [...blobPutKeys];
    expect(chunkKeys).toHaveLength(2);

    blobPutKeys.length = 0;
    await engine.recover();
    expect(await state.outbox()).toEqual([]);
    // Only the manifest blob should be uploaded during recover()
    expect(blobPutKeys).toHaveLength(1);
    expect(chunkKeys).not.toContain(blobPutKeys[0]);

    const stateB = await StateStore.open(
      `fault-manifest-b-${crypto.randomUUID()}`
    );
    const filesB = new Map<string, Bytes>();
    try {
      const reader = await SyncEngine.open(remote, stateB, session, {
        async apply(op, data) {
          if (op.kind === "put" && data) filesB.set(op.path, data);
        },
      });
      await reader.pull();
      expect(await sha256(filesB.get("manifest.bin") ?? utf8(""))).toBe(
        await sha256(big)
      );
    } finally {
      stateB.close();
    }
  } finally {
    state.close();
  }
});

test("apply disk-write interruption does not advance seen and re-pull converges cleanly", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const remote = new FakeRemoteStore();
  const stateA = await StateStore.open(`fault-apply-a-${crypto.randomUUID()}`);
  const stateB = await StateStore.open(`fault-apply-b-${crypto.randomUUID()}`);
  try {
    const sender = await SyncEngine.open(remote, stateA, session, {
      async apply() {},
    });
    await sender.push("a.md", utf8("alpha"), 1);
    await sender.push("b.md", utf8("beta"), 2);

    const filesB = new Map<string, string>();
    let failSecond = true;
    const receiver = await SyncEngine.open(remote, stateB, session, {
      async read(path) {
        const text = filesB.get(path);
        return text === undefined ? null : { data: utf8(text), mtimeMs: 1 };
      },
      async apply(op, data) {
        if (op.kind === "put" && op.path === "b.md" && failSecond) {
          failSecond = false;
          throw new Error("ENOSPC: disk full");
        }
        if (op.kind === "put" && data) filesB.set(op.path, decode(data));
      },
    });

    await expect(receiver.pull()).rejects.toThrow("ENOSPC");
    const seenAfterFail = (await stateB.getSeen())?.[sender.deviceId] ?? 0;
    expect(seenAfterFail).toBeLessThan(2);

    // Re-pull recovers and converges to both files
    await receiver.pull();
    expect((await stateB.getSeen())?.[sender.deviceId]).toBe(2);
    expect(filesB.get("a.md")).toBe("alpha");
    expect(filesB.get("b.md")).toBe("beta");
    expect(await stateB.pending()).toEqual([]);
  } finally {
    stateA.close();
    stateB.close();
  }
});

test("apply delete and partial-batch interruption preserve consistency and converge on retry", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const remote = new FakeRemoteStore();
  const stateA = await StateStore.open(`fault-batch-a-${crypto.randomUUID()}`);
  const stateB = await StateStore.open(`fault-batch-b-${crypto.randomUUID()}`);
  try {
    const sender = await SyncEngine.open(remote, stateA, session, {
      async apply() {},
    });
    await sender.push("old.md", utf8("old"), 1);

    const filesB = new Map<string, string>();
    let failDelete = true;
    let failThird = true;
    const receiver = await SyncEngine.open(remote, stateB, session, {
      async read(path) {
        const text = filesB.get(path);
        return text === undefined ? null : { data: utf8(text), mtimeMs: 1 };
      },
      async apply(op, data) {
        if (op.kind === "delete" && op.path === "old.md" && failDelete) {
          failDelete = false;
          throw new Error("EACCES: unlink failed");
        }
        if (op.kind === "put" && op.path === "c.md" && failThird) {
          failThird = false;
          throw new Error("ENOSPC: disk full");
        }
        if (op.kind === "put" && data) filesB.set(op.path, decode(data));
        if (op.kind === "delete") filesB.delete(op.path);
      },
    });

    await receiver.pull();
    expect(filesB.get("old.md")).toBe("old");

    const oldRec = stateA.files.get("old.md");
    expect(oldRec).toBeTruthy();
    if (!oldRec) throw new Error("missing old.md");
    await sender.applyBatch([
      { kind: "delete", path: "old.md", baseBlob: oldRec.blob },
      { path: "x.md", data: utf8("ex"), mtimeMs: 2 },
      { path: "c.md", data: utf8("see"), mtimeMs: 3 },
    ]);

    await expect(receiver.pull()).rejects.toThrow(/EACCES|ENOSPC/);
    // Still unadvanced because commit failed during apply
    expect((await stateB.getSeen())?.[sender.deviceId]).toBe(1);

    // Retry hits second injected fault (c.md ENOSPC) or completes depending on order
    try {
      await receiver.pull();
    } catch {
      await receiver.pull();
    }
    expect((await stateB.getSeen())?.[sender.deviceId]).toBe(2);
    expect(filesB.has("old.md")).toBe(false);
    expect(filesB.get("x.md")).toBe("ex");
    expect(filesB.get("c.md")).toBe("see");
    expect(await stateB.pending()).toEqual([]);
  } finally {
    stateA.close();
    stateB.close();
  }
});

test("withTimeout rejects hanging WebDAV request with RemoteError(408)", async () => {
  await expect(
    withTimeout(() => new Promise<never>(() => {}), 25)
  ).rejects.toMatchObject({ status: 408, code: "Timeout" });
});

test("WebDAV handles 408 timeout, 429 retry/exhaustion, 401/403/412 no-retry, 502/503 retry and invalid XML", async () => {
  vi.useFakeTimers();
  try {
    // 1. 429 retry-then-succeed on GET
    let getCalls = 0;
    const dav429Ok = new WebDavStore(davConfig, async () => {
      getCalls++;
      if (getCalls < 3)
        return {
          status: 429,
          headers: {} as Record<string, string>,
          arrayBuffer: new ArrayBuffer(0),
        };
      return {
        status: 200,
        headers: {
          etag: '"e1"',
          "last-modified": "Tue, 29 Dec 2026 05:00:00 GMT",
        } as Record<string, string>,
        arrayBuffer: utf8("ok").buffer,
      };
    });
    const getPromise = dav429Ok.get("a.md");
    await vi.runAllTimersAsync();
    const got = await getPromise;
    expect(getCalls).toBe(3);
    expect(decode(new Uint8Array(got?.body ?? new ArrayBuffer(0)))).toBe("ok");

    // 2. 429 retry-exhausted on GET fails after 4 attempts
    let exhaustedCalls = 0;
    const dav429Fail = new WebDavStore(davConfig, async () => {
      exhaustedCalls++;
      return { status: 429, headers: {}, arrayBuffer: new ArrayBuffer(0) };
    });
    const failPromise = dav429Fail.get("a.md");
    const handledFail = failPromise.catch((err) => err);
    await vi.runAllTimersAsync();
    expect(await handledFail).toBeInstanceOf(RemoteError);
    expect((await handledFail).status).toBe(429);
    expect(exhaustedCalls).toBe(4);

    // 3. 408 on write (commit PUT) is NOT retried; 408 on read IS retried
    let put408Calls = 0;
    const davPut408 = new WebDavStore(davConfig, async () => {
      put408Calls++;
      return { status: 408, headers: {}, arrayBuffer: new ArrayBuffer(0) };
    });
    const putPromise = davPut408.put(
      "wugan/heads/d1.json",
      utf8("{}").buffer,
      "application/json"
    );
    const handledPut = putPromise.catch((err) => err);
    await vi.runAllTimersAsync();
    expect((await handledPut).status).toBe(408);
    expect(put408Calls).toBe(1);

    let read408Calls = 0;
    const davRead408 = new WebDavStore(davConfig, async () => {
      read408Calls++;
      if (read408Calls === 1)
        return {
          status: 408,
          headers: {} as Record<string, string>,
          arrayBuffer: new ArrayBuffer(0),
        };
      return {
        status: 200,
        headers: {
          etag: '"e2"',
          "last-modified": "Tue, 29 Dec 2026 05:00:00 GMT",
        } as Record<string, string>,
        arrayBuffer: utf8("recovered").buffer,
      };
    });
    const readPromise = davRead408.get("b.md");
    await vi.runAllTimersAsync();
    expect(read408Calls).toBe(2);
    expect(
      decode(new Uint8Array((await readPromise)?.body ?? new ArrayBuffer(0)))
    ).toBe("recovered");

    // 4. 401/403 do NOT retry and preserve Date headers
    const dateHdr = "Mon, 01 Jun 2026 12:15:00 GMT";
    for (const authStatus of [401, 403]) {
      let authCalls = 0;
      const davAuth = new WebDavStore(davConfig, async () => {
        authCalls++;
        return {
          status: authStatus,
          headers: { Date: dateHdr },
          arrayBuffer: new ArrayBuffer(0),
        };
      });
      const authErr = await davAuth.get("secret.md").catch((err) => err);
      expect(authCalls).toBe(1);
      expect(authErr).toBeInstanceOf(RemoteError);
      expect(authErr.status).toBe(authStatus);
      expect(authErr.headers.date).toBe(dateHdr);
    }

    // 5. 502 then 503 then 200 on GET retries cleanly
    let gwCalls = 0;
    const davGw = new WebDavStore(davConfig, async () => {
      gwCalls++;
      if (gwCalls === 1)
        return {
          status: 502,
          headers: {} as Record<string, string>,
          arrayBuffer: new ArrayBuffer(0),
        };
      if (gwCalls === 2)
        return {
          status: 503,
          headers: {} as Record<string, string>,
          arrayBuffer: new ArrayBuffer(0),
        };
      return {
        status: 200,
        headers: {
          etag: '"e3"',
          "last-modified": "Tue, 29 Dec 2026 05:00:00 GMT",
        },
        arrayBuffer: utf8("gw-ok").buffer,
      };
    });
    const gwPromise = davGw.get("c.md");
    await vi.runAllTimersAsync();
    expect(gwCalls).toBe(3);
    expect(
      decode(new Uint8Array((await gwPromise)?.body ?? new ArrayBuffer(0)))
    ).toBe("gw-ok");

    // 6. 412 Precondition Failed on conditional PUT does NOT retry
    let put412Calls = 0;
    const dav412 = new WebDavStore(davConfig, async () => {
      put412Calls++;
      return { status: 412, headers: {}, arrayBuffer: new ArrayBuffer(0) };
    });
    const err412 = await dav412
      .put("wugan/heads/d1.json", utf8("{}").buffer, "application/json", {
        ifMatch: '"stale"',
      })
      .catch((err) => err);
    expect(put412Calls).toBe(1);
    expect(err412).toBeInstanceOf(RemoteError);
    expect(err412.status).toBe(412);
  } finally {
    vi.useRealTimers();
  }

  // 7. Truncated / malformed XML and missing href in PROPFIND 207 reject cleanly
  const davBadXml = new WebDavStore(davConfig, async () => ({
    status: 207,
    headers: {},
    arrayBuffer: utf8("<d:multistatus><d:response><broken").buffer,
  }));
  await expect(davBadXml.list("wugan/")).rejects.toThrow(
    "Invalid WebDAV response"
  );

  const davNoHref = new WebDavStore(davConfig, async () => ({
    status: 207,
    headers: {},
    arrayBuffer: utf8(
      '<d:multistatus xmlns:d="DAV:"><d:response><d:propstat><d:status>HTTP/1.1 200 OK</d:status><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response></d:multistatus>'
    ).buffer,
  }));
  await expect(davNoHref.list("wugan/")).rejects.toThrow("Invalid WebDAV href");
});

test("apply rename interruption does not advance seen and converges cleanly on retry", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const remote = new FakeRemoteStore();
  const stateA = await StateStore.open(`fault-rename-a-${crypto.randomUUID()}`);
  const stateB = await StateStore.open(`fault-rename-b-${crypto.randomUUID()}`);
  try {
    const sender = await SyncEngine.open(remote, stateA, session, {
      async apply() {},
    });
    await sender.push("src.md", utf8("hello"), 1);

    const filesB = new Map<string, string>();
    let failRename = true;
    const receiver = await SyncEngine.open(remote, stateB, session, {
      async read(path) {
        const text = filesB.get(path);
        return text === undefined ? null : { data: utf8(text), mtimeMs: 1 };
      },
      async apply(op, data) {
        if (op.kind === "rename" && failRename) {
          failRename = false;
          throw new Error("EIO: rename failed");
        }
        if (op.kind === "put" && data) filesB.set(op.path, decode(data));
        if (op.kind === "rename") {
          const prev = filesB.get(op.from);
          if (prev !== undefined) {
            filesB.delete(op.from);
            filesB.set(op.to, prev);
          }
        }
      },
    });
    await receiver.pull();
    expect(filesB.get("src.md")).toBe("hello");

    await sender.change({ kind: "rename", from: "src.md", to: "dst.md" });
    await expect(receiver.pull()).rejects.toThrow("EIO");
    expect((await stateB.getSeen())?.[sender.deviceId]).toBe(1);
    expect(filesB.get("src.md")).toBe("hello");
    expect(filesB.has("dst.md")).toBe(false);

    await receiver.pull();
    expect((await stateB.getSeen())?.[sender.deviceId]).toBe(2);
    expect(filesB.has("src.md")).toBe(false);
    expect(filesB.get("dst.md")).toBe("hello");
    expect(await stateB.pending()).toEqual([]);
  } finally {
    stateA.close();
    stateB.close();
  }
});

test("chunked upload recovery detects changed local bytes and republishes consistent content without mixing chunks", async () => {
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const remote = new FakeRemoteStore();
  const state = await StateStore.open(`fault-corrupt-${crypto.randomUUID()}`);
  const big = new Uint8Array(CHUNK_SIZE + 256);
  const tampered = new Uint8Array(CHUNK_SIZE + 256);
  tampered[10] = 0x7f;
  tampered[CHUNK_SIZE + 10] = 0x55;

  let current = big;
  const origPut = remote.put.bind(remote);
  let blobPuts = 0;
  let failOnce = true;
  remote.put = async (key, body, contentType, options) => {
    if (key.includes("/blobs/") && ++blobPuts === 2 && failOnce) {
      failOnce = false;
      throw new Error("drop");
    }
    return origPut(key, body, contentType, options);
  };

  try {
    const engine = await SyncEngine.open(remote, state, session, {
      async apply() {},
      async read(path) {
        return path === "big.bin" ? { data: current, mtimeMs: 100 } : null;
      },
    });
    await expect(engine.push("big.bin", big, 100)).rejects.toThrow("drop");
    expect((await state.outbox()).length).toBe(1);

    // Local file changed before recovery: recover() must discard the stale draft
    // and republish the full new file without mixing chunk #0 from `big` with `tampered`.
    current = tampered;
    await engine.recover();
    expect(await state.outbox()).toEqual([]);

    const stateB = await StateStore.open(
      `fault-corrupt-b-${crypto.randomUUID()}`
    );
    const filesB = new Map<string, Bytes>();
    try {
      const reader = await SyncEngine.open(remote, stateB, session, {
        async apply(op, data) {
          if (op.kind === "put" && data) filesB.set(op.path, data);
        },
      });
      await reader.pull();
      expect(await sha256(filesB.get("big.bin") ?? utf8(""))).toBe(
        await sha256(tampered)
      );
    } finally {
      stateB.close();
    }
  } finally {
    state.close();
  }
});
