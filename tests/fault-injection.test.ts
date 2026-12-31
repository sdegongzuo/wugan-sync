import { expect, test, vi } from "vitest";
import { CHUNK_SIZE } from "../src/core/schema";
import { type Bytes, decode, sha256, utf8 } from "../src/crypto/bytes";
import { createVault } from "../src/crypto/keys";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { RemoteError, withTimeout } from "../src/remote/store";
import { WebDavStore } from "../src/remote/webdav-store";
import { SyncEngine } from "../src/sync/engine";

const davConfig = {
  endpoint: "https://dav.example/files/",
  root: "vault",
  accessKeyId: "user",
  secretAccessKey: "pw",
};

test("chunked upload interruption persists uploadedIndices and resumes without re-uploading completed chunks", async () => {
  const { keys, meta } = await createVault("pw");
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

test("apply disk-write interruption does not advance seen and re-pull converges cleanly", async () => {
  const { keys, meta } = await createVault("pw");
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

test("withTimeout rejects hanging WebDAV request with RemoteError(408)", async () => {
  await expect(
    withTimeout(() => new Promise<never>(() => {}), 25)
  ).rejects.toMatchObject({ status: 408, code: "Timeout" });
});

test("WebDAV handles 408 timeout, 429 retry/exhaustion and invalid XML anomalies", async () => {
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
  } finally {
    vi.useRealTimers();
  }

  // 4. Truncated / malformed XML in PROPFIND 207 rejects cleanly
  const davBadXml = new WebDavStore(davConfig, async () => ({
    status: 207,
    headers: {},
    arrayBuffer: utf8("<d:multistatus><d:response><broken").buffer,
  }));
  await expect(davBadXml.list("wugan/")).rejects.toThrow(
    "Invalid WebDAV response"
  );
});
