import { parse } from "valibot";
import { afterEach, expect, test, vi } from "vitest";
import { DeviceHead, OssHeadLogEntry } from "../src/core/schema";
import { utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { RemoteError } from "../src/remote/store";
import {
  appendHeadLog,
  encodeHeadLogEntry,
  headLogKey,
  listHeadRefs,
  readHeadLog,
  readLogTailEntry,
  setHeadLogRotateBytesForTest,
} from "../src/sync/head-store";

function ossRemote() {
  return Object.assign(new FakeRemoteStore(), { supportsAppendObject: true });
}

function head(
  deviceId: string,
  seq: number,
  extra: Record<string, unknown> = {}
) {
  return parse(DeviceHead, {
    formatVersion: 1,
    deviceId,
    latestSeq: seq,
    minRetainedSeq: 1,
    updatedAtMs: 1000 + seq,
    ...extra,
  });
}

function entry(
  deviceId: string,
  seq: number,
  opId = `op-${seq.toString().padStart(5, "0")}`
) {
  return {
    head: head(deviceId, seq),
    kind: "publish" as const,
    opId,
  };
}

afterEach(() => {
  setHeadLogRotateBytesForTest(4 * 1024 * 1024);
  vi.restoreAllMocks();
});

test("head log append, cache hit, incremental offset and tail read", async () => {
  const remote = ossRemote();
  const state = await StateStore.open(`head-log-${crypto.randomUUID()}`);
  const e = { remote, state };
  for (let seq = 1; seq <= 4; seq++) {
    const out = await appendHeadLog(e, "devA", entry("devA", seq), {
      allowCreate: seq === 1,
    });
    expect(out.status).toBe("appended");
  }
  const refs = await listHeadRefs(e);
  expect(refs).toHaveLength(1);
  expect(refs[0]).toMatchObject({
    deviceId: "devA",
    gen: 1,
    legacy: false,
    key: headLogKey("devA", 1),
  });
  const spy = vi.spyOn(remote, "getRange");
  const read1 = await readHeadLog(e, refs[0]);
  expect(read1.head.latestSeq).toBe(4);
  expect(read1.size).toBe(refs[0].size);
  spy.mockClear();
  const read2 = await readHeadLog(e, refs[0]);
  expect(read2.head.latestSeq).toBe(4);
  expect(spy).not.toHaveBeenCalled();

  // simulate crash before cache update: cache is behind the remote log
  const cached = (await state.getHeadLogCache())?.devA;
  expect(cached?.offset).toBeGreaterThan(0);
  const lines = [] as Uint8Array[];
  for (let seq = 1; seq <= 5; seq++) {
    lines.push(
      encodeHeadLogEntry(
        parse(OssHeadLogEntry, { ...entry("devA", seq), v: 1 })
      )
    );
  }
  const splitOffset = lines
    .slice(0, 3)
    .reduce((sum, item) => sum + item.byteLength, 0);
  await state.commit({
    headLogCache: {
      devA: {
        gen: 1,
        offset: splitOffset,
        etag: cached?.etag ?? "",
        head: head("devA", 3),
      },
    },
  });
  const obj = await remote.head(headLogKey("devA", 1));
  expect(obj?.size).toBeGreaterThan(splitOffset);
  const ref = {
    deviceId: "devA",
    key: headLogKey("devA", 1),
    etag: obj?.etag ?? "",
    size: obj?.size ?? 0,
    modifiedAtMs: obj?.modifiedAtMs ?? 0,
    gen: 1,
    legacy: false,
  };
  spy.mockClear();
  const incremental = await readHeadLog(e, ref);
  expect(incremental.head.latestSeq).toBe(4);
  expect(spy).toHaveBeenCalledTimes(1);
  expect(spy.mock.calls[0]?.[1]).toBe(splitOffset);
  const tail = await readLogTailEntry(e, ref);
  expect(tail.head.latestSeq).toBe(4);
  state.close();
});

test("head log cold tail drops partial first line and falls back on full 200", async () => {
  const remote = ossRemote();
  const state = await StateStore.open(`head-tail-${crypto.randomUUID()}`);
  const e = { remote, state };
  const lines: Uint8Array[] = [];
  for (let seq = 1; seq <= 40; seq++)
    lines.push(
      encodeHeadLogEntry(
        parse(OssHeadLogEntry, { ...entry("devA", seq), v: 1 })
      )
    );
  const full = new Uint8Array(
    lines.reduce((sum, item) => sum + item.byteLength, 0)
  );
  let offset = 0;
  for (const line of lines) {
    full.set(line, offset);
    offset += line.byteLength;
  }
  await remote.put(
    headLogKey("devA", 1),
    full.buffer.slice(0),
    "application/octet-stream"
  );
  const ref = {
    deviceId: "devA",
    key: headLogKey("devA", 1),
    etag: (await remote.head(headLogKey("devA", 1)))?.etag ?? "",
    size: full.byteLength,
    modifiedAtMs: 0,
    gen: 1,
    legacy: false,
  };
  expect(full.byteLength).toBeGreaterThan(4096);
  const read = await readHeadLog(e, ref);
  expect(read.head.latestSeq).toBe(40);
  expect(read.size).toBe(full.byteLength);

  // new state: force a 200 full-object response for the same log
  const state2 = await StateStore.open(`head-tail-200-${crypto.randomUUID()}`);
  remote.forceFullRange = true;
  const read200 = await readHeadLog({ remote, state: state2 }, ref);
  expect(read200.head.latestSeq).toBe(40);
  state.close();
  state2.close();
});

test("head log rejects mismatched range, truncated log and corrupt tail", async () => {
  const remote = ossRemote();
  const state = await StateStore.open(`head-bad-${crypto.randomUUID()}`);
  const e = { remote, state };
  await appendHeadLog(e, "devA", entry("devA", 1), { allowCreate: true });
  const ref = (await listHeadRefs(e))[0];
  const badRange = vi.spyOn(remote, "getRange").mockResolvedValueOnce({
    status: 206,
    bytes: utf8("x"),
    etag: ref.etag,
    rangeStart: 5,
    rangeEnd: 5,
    totalSize: ref.size,
  });
  const state2 = await StateStore.open(`head-bad2-${crypto.randomUUID()}`);
  await expect(readHeadLog({ remote, state: state2 }, ref)).rejects.toThrow(
    "Range 响应不一致"
  );
  badRange.mockRestore();

  // truncated object: cache says further than remote size
  await state.commit({
    headLogCache: {
      devA: {
        gen: 1,
        offset: ref.size + 10,
        etag: ref.etag,
        head: head("devA", 1),
      },
    },
  });
  const state3 = await StateStore.open(`head-bad3-${crypto.randomUUID()}`);
  // headLogCache lives in state3 only after read; seed it explicitly
  await state3.commit({
    headLogCache: {
      devA: {
        gen: 1,
        offset: ref.size + 10,
        etag: ref.etag,
        head: head("devA", 1),
      },
    },
  });
  await expect(readHeadLog({ remote, state: state3 }, ref)).rejects.toThrow(
    "截断或回退"
  );

  // corrupt tail without newline
  const key = headLogKey("devA", 2);
  await remote.put(key, utf8('{"v":1').buffer, "application/octet-stream");
  const headObj = await remote.head(key);
  const state4 = await StateStore.open(`head-bad4-${crypto.randomUUID()}`);
  await expect(
    readHeadLog(
      { remote, state: state4 },
      {
        deviceId: "devA",
        key,
        etag: headObj?.etag ?? "",
        size: headObj?.size ?? 0,
        modifiedAtMs: 0,
        gen: 2,
        legacy: false,
      }
    )
  ).rejects.toThrow("行未以换行结尾");
  state.close();
  state2.close();
  state3.close();
  state4.close();
});

test("head log rotates to next generation and ignores late old-gen appends", async () => {
  const remote = ossRemote();
  const state = await StateStore.open(`head-rotate-${crypto.randomUUID()}`);
  const e = { remote, state };
  setHeadLogRotateBytesForTest(300);
  let lastSeq = 0;
  for (let seq = 1; seq <= 4; seq++) {
    const out = await appendHeadLog(e, "devA", entry("devA", seq), {
      allowCreate: seq === 1,
    });
    expect(out.status).toBe("appended");
    if (out.status === "appended") lastSeq = out.entry.head.latestSeq;
  }
  expect(lastSeq).toBe(4);
  const refs = await listHeadRefs(e);
  expect(refs[0]?.gen).toBeGreaterThanOrEqual(2);
  const gen1Key = headLogKey("devA", 1);
  const gen1 = await remote.head(gen1Key);
  expect(gen1).not.toBeNull();
  // late append to old generation: succeeds on storage but is ignored by readers
  const stale = encodeHeadLogEntry(
    parse(OssHeadLogEntry, { ...entry("devA", 2), v: 1 })
  );
  await remote.appendObject(
    gen1Key,
    gen1?.size ?? 0,
    stale,
    "application/octet-stream"
  );
  const freshRefs = await listHeadRefs(e);
  expect(freshRefs[0]?.key).toBe(refs[0]?.key);
  const read = await readHeadLog(e, freshRefs[0]);
  expect(read.head.latestSeq).toBe(4);
  state.close();
});

test("delayed append gets 409 and detects concurrent instance divergence", async () => {
  const remote = ossRemote();
  const state = await StateStore.open(`head-race-${crypto.randomUUID()}`);
  const e = { remote, state };
  await appendHeadLog(e, "devA", entry("devA", 1), { allowCreate: true });

  let releaseFirst!: () => void;
  let firstArrived!: () => void;
  const firstReady = new Promise<void>((resolve) => {
    firstArrived = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let first = true;
  remote.appendInterceptor = async (_args, commit) => {
    if (first) {
      first = false;
      firstArrived();
      await gate;
      return commit();
    }
    return commit();
  };
  const delayed = appendHeadLog(e, "devA", entry("devA", 2));
  await firstReady;
  const winner = await appendHeadLog(e, "devA", entry("devA", 3));
  expect(winner.status).toBe("appended");
  releaseFirst();
  await expect(delayed).rejects.toThrow("远端 Head 领先于 Outbox");
  const ref = (await listHeadRefs(e))[0];
  expect((await readLogTailEntry(e, ref)).head.latestSeq).toBe(3);
  expect(await remote.head(headLogKey("devA", 2))).toBeNull();
  state.close();
});

test("same seq duplicate append conflict is idempotent", async () => {
  const remote = ossRemote();
  const state = await StateStore.open(`head-dup-${crypto.randomUUID()}`);
  const e = { remote, state };
  await appendHeadLog(e, "devA", entry("devA", 1), { allowCreate: true });
  let releaseFirst!: () => void;
  let firstArrived!: () => void;
  const firstReady = new Promise<void>((resolve) => {
    firstArrived = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let first = true;
  remote.appendInterceptor = async (_args, commit) => {
    if (first) {
      first = false;
      firstArrived();
      await gate;
      return commit();
    }
    return commit();
  };
  const a = appendHeadLog(e, "devA", entry("devA", 2));
  await firstReady;
  const b = await appendHeadLog(e, "devA", entry("devA", 2));
  expect(b.status).toBe("appended");
  releaseFirst();
  const outcome = await a;
  expect(outcome.status).toBe("conflict");
  if (outcome.status === "conflict") {
    expect(outcome.tail?.head.latestSeq).toBe(2);
  }
  const ref = (await listHeadRefs(e))[0];
  expect(await readLogTailEntry(e, ref)).toMatchObject({
    head: { latestSeq: 2 },
  });
  state.close();
});

test("normal object at log key fails with explicit non-appendable error", async () => {
  const remote = ossRemote();
  const state = await StateStore.open(`head-normal-${crypto.randomUUID()}`);
  const e = { remote, state };
  const key = headLogKey("devA", 1);
  const line = encodeHeadLogEntry(
    parse(OssHeadLogEntry, { ...entry("devA", 1), v: 1 })
  );
  await remote.put(key, line.buffer.slice(0), "application/octet-stream");
  await expect(
    appendHeadLog(e, "devA", entry("devA", 2), { allowCreate: true })
  ).rejects.toThrow("不可追加");
  state.close();
});

test("append accepts a concurrent promotion appended before readback", async () => {
  const remote = ossRemote();
  const state = await StateStore.open(`head-promote-${crypto.randomUUID()}`);
  const e = { remote, state };
  const extra = encodeHeadLogEntry(
    parse(OssHeadLogEntry, {
      v: 1,
      head: head("devA", 2),
      kind: "migrate",
      opId: "op-promote-0002",
      actorDeviceId: "devB",
    })
  );
  remote.appendInterceptor = (args, commit) => {
    const result = commit();
    remote.appendInterceptor = undefined;
    void remote.appendObject(
      args.key,
      result.nextAppendPosition ?? 0,
      extra,
      "application/octet-stream"
    );
    return result;
  };
  const out = await appendHeadLog(
    e,
    "devA",
    { ...entry("devA", 1), kind: "migrate", opId: "op-seed-0001" },
    { allowCreate: true }
  );
  expect(out.status).toBe("appended");
  const ref = (await listHeadRefs(e))[0];
  expect((await readLogTailEntry(e, ref)).head.latestSeq).toBe(2);
  state.close();
});

test("append retry policy does not replay timeouts but retries 409-free transient", async () => {
  const remote = ossRemote();
  const state = await StateStore.open(`head-retry-${crypto.randomUUID()}`);
  const e = { remote, state };
  let attempts = 0;
  remote.appendInterceptor = (_args, commit) => {
    attempts++;
    const _result = commit();
    throw new RemoteError(408, "Timeout");
  };
  await expect(
    appendHeadLog(e, "devA", entry("devA", 1), { allowCreate: true })
  ).rejects.toThrow();
  expect(attempts).toBe(1);
  state.close();
});

test("stale seq plan after higher seq already landed never forms 1 -> 3 -> 2 log", async () => {
  const remote = ossRemote();
  const state = await StateStore.open(`head-p0-${crypto.randomUUID()}`);
  const e = { remote, state };
  await appendHeadLog(e, "devA", entry("devA", 1), { allowCreate: true });
  await appendHeadLog(e, "devA", entry("devA", 3), { allowCreate: false });

  await expect(
    appendHeadLog(e, "devA", entry("devA", 2), { allowCreate: false })
  ).rejects.toThrow("远端 Head 领先于 Outbox");

  const obj = await remote.get(headLogKey("devA", 1));
  const seqs = new TextDecoder()
    .decode(new Uint8Array(obj?.body ?? new ArrayBuffer(0)))
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line).head.latestSeq as number);
  expect(seqs).toEqual([1, 3]);
  state.close();
});

test("rotation branch still enforces tail monotonicity and same-seq idempotency before opening new gen", async () => {
  const remote = ossRemote();
  const state = await StateStore.open(`head-rot-guard-${crypto.randomUUID()}`);
  const e = { remote, state };
  await appendHeadLog(e, "devA", entry("devA", 1), { allowCreate: true });
  await appendHeadLog(e, "devA", entry("devA", 3), { allowCreate: false });
  const obj1 = await remote.get(headLogKey("devA", 1));
  setHeadLogRotateBytesForTest(obj1?.size ?? 1);

  await expect(
    appendHeadLog(e, "devA", entry("devA", 2), { allowCreate: false })
  ).rejects.toThrow("远端 Head 领先于 Outbox");
  expect((await listHeadRefs(e)).map((r) => r.gen)).toEqual([1]);

  const same = await appendHeadLog(e, "devA", entry("devA", 3), {
    allowCreate: false,
  });
  expect(same.status).toBe("conflict");
  expect((await listHeadRefs(e)).map((r) => r.gen)).toEqual([1]);
  expect(await remote.get(headLogKey("devA", 2))).toBeNull();

  const next = await appendHeadLog(e, "devA", entry("devA", 4), {
    allowCreate: false,
  });
  expect(next.status).toBe("appended");
  expect((await listHeadRefs(e)).map((r) => r.gen)).toEqual([2]);
  state.close();
});

test("in-flight delayed append racing higher seq re-checks tail after 409", async () => {
  const remote = ossRemote();
  const state = await StateStore.open(`head-p0-race-${crypto.randomUUID()}`);
  const e = { remote, state };
  await appendHeadLog(e, "devA", entry("devA", 1), { allowCreate: true });

  const origAppend = remote.appendObject.bind(remote);
  let injected = false;
  remote.appendInterceptor = async (args, commit) => {
    if (!injected) {
      injected = true;
      await origAppend(
        args.key,
        args.position,
        encodeHeadLogEntry(
          parse(OssHeadLogEntry, { ...entry("devA", 3), v: 1 })
        ),
        "application/octet-stream"
      );
    }
    return commit();
  };
  await expect(appendHeadLog(e, "devA", entry("devA", 2))).rejects.toThrow(
    "远端 Head 领先于 Outbox"
  );
  const obj = await remote.get(headLogKey("devA", 1));
  const seqs = new TextDecoder()
    .decode(new Uint8Array(obj?.body ?? new ArrayBuffer(0)))
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line).head.latestSeq as number);
  expect(seqs).toEqual([1, 3]);
  state.close();
});

test("append position uses real range-read tail even when List size is stale", async () => {
  const remote = ossRemote();
  const state = await StateStore.open(`head-stale-list-${crypto.randomUUID()}`);
  const e = { remote, state };
  await appendHeadLog(e, "devA", entry("devA", 1), { allowCreate: true });
  await appendHeadLog(e, "devA", entry("devA", 2));
  const staleSize = (await listHeadRefs(e))[0].size;
  await appendHeadLog(e, "devA", entry("devA", 3));
  // Re-seed seq 1..2 fresh to compute exact size after seq 1
  const remote2 = ossRemote();
  const state2 = await StateStore.open(
    `head-stale-list2-${crypto.randomUUID()}`
  );
  const e2 = { remote: remote2, state: state2 };
  await appendHeadLog(e2, "devA", entry("devA", 1), { allowCreate: true });
  const sizeAfterOne = (await listHeadRefs(e2))[0].size;
  await appendHeadLog(e2, "devA", entry("devA", 2));
  const realRef = (await listHeadRefs(e2))[0];
  vi.spyOn(remote2, "list").mockResolvedValueOnce([
    { ...realRef, size: sizeAfterOne },
  ]);
  const out = await appendHeadLog(e2, "devA", entry("devA", 3));
  expect(out.status).toBe("appended");
  expect(staleSize).toBeGreaterThan(0);
  const obj = await remote2.get(headLogKey("devA", 1));
  const seqs = new TextDecoder()
    .decode(new Uint8Array(obj?.body ?? new ArrayBuffer(0)))
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line).head.latestSeq as number);
  expect(seqs).toEqual([1, 2, 3]);
  state.close();
  state2.close();
});

test("append does not treat 412 or non-position 409 as retryable concurrency", async () => {
  const remote = ossRemote();
  const state = await StateStore.open(`head-409-cls-${crypto.randomUUID()}`);
  const e = { remote, state };
  await appendHeadLog(e, "devA", entry("devA", 1), { allowCreate: true });
  let calls = 0;
  remote.appendInterceptor = () => {
    calls++;
    throw new RemoteError(412, "PreconditionFailed");
  };
  await expect(
    appendHeadLog(e, "devA", entry("devA", 2))
  ).rejects.toMatchObject({
    status: 412,
  });
  expect(calls).toBe(1);

  remote.appendInterceptor = () => {
    calls++;
    throw new RemoteError(409, "Other409Code");
  };
  await expect(
    appendHeadLog(e, "devA", entry("devA", 2))
  ).rejects.toMatchObject({
    status: 409,
    code: "Other409Code",
  });
  expect(calls).toBe(2);
  state.close();
});

test("missing nextAppendPosition header verifies bytes not object length under concurrent append", async () => {
  const remote = ossRemote();
  const state = await StateStore.open(`head-no-next-${crypto.randomUUID()}`);
  const e = { remote, state };
  const extra = encodeHeadLogEntry(
    parse(OssHeadLogEntry, {
      v: 1,
      ...entry("devA", 2, "op-concurrent-0002"),
      kind: "migrate",
    })
  );
  let promoted = false;
  remote.appendInterceptor = async (args, commit) => {
    const result = commit();
    if (!promoted) {
      promoted = true;
      await remote.appendObject(
        args.key,
        result.nextAppendPosition ?? 0,
        extra,
        "application/octet-stream"
      );
    }
    return { ...result, nextAppendPosition: undefined };
  };
  const headSpy = vi.spyOn(remote, "head");
  const out = await appendHeadLog(
    e,
    "devA",
    { ...entry("devA", 1), kind: "migrate", opId: "op-first-000001" },
    { allowCreate: true }
  );
  expect(out.status).toBe("appended");
  expect(headSpy).not.toHaveBeenCalled();
  const ref = (await listHeadRefs(e))[0];
  expect((await readLogTailEntry(e, ref)).head.latestSeq).toBe(2);
  state.close();
});

test("concurrent readHeadLog cache updates for different devices do not overwrite each other", async () => {
  const remote = ossRemote();
  const writer = await StateStore.open(`head-cache-w-${crypto.randomUUID()}`);
  for (const id of ["devA", "devB", "devC"])
    await appendHeadLog({ remote, state: writer }, id, entry(id, 1), {
      allowCreate: true,
    });
  writer.close();

  const reader = await StateStore.open(`head-cache-r-${crypto.randomUUID()}`);
  const refs = await listHeadRefs({ remote, state: reader });
  await Promise.all(
    refs.map((ref) => readHeadLog({ remote, state: reader }, ref))
  );
  const cache = await reader.getHeadLogCache();
  expect(Object.keys(cache ?? {}).sort()).toEqual(["devA", "devB", "devC"]);
  for (const ref of refs) {
    const cached = cache?.[ref.deviceId];
    expect(cached?.offset).toBe(ref.size);
    expect(cached?.head.latestSeq).toBe(1);
  }
  reader.close();
});

test("readHeadLog sends strong ETag ifNoneMatch and validates 304 fail-closed", async () => {
  const remote = ossRemote();
  const state = await StateStore.open(`head-304-${crypto.randomUUID()}`);
  const e = { remote, state };
  await appendHeadLog(e, "devA", entry("devA", 1), { allowCreate: true });
  const ref = (await listHeadRefs(e))[0];
  await readHeadLog(e, ref);

  // Ref with weak/different ETag bypasses local short-circuit and triggers conditional GET -> 304
  const spy = vi.spyOn(remote, "getRange");
  const verified = await readHeadLog(e, { ...ref, etag: `W/${ref.etag}` });
  expect(spy).toHaveBeenCalledTimes(1);
  expect(spy.mock.calls[0]?.[1]).toBe(ref.size);
  expect(spy.mock.calls[0]?.[2]?.ifNoneMatch).toBe(ref.etag);
  expect(verified.head.latestSeq).toBe(1);
  expect(verified.etag).toBe(ref.etag);
  expect(verified.size).toBe(ref.size);

  // Fail-closed: mismatched ETag on 304
  spy.mockResolvedValueOnce({
    status: 304,
    bytes: new Uint8Array(0),
    etag: '"different-etag"',
    rangeStart: ref.size,
    rangeEnd: ref.size - 1,
    totalSize: ref.size,
    nextAppendPosition: ref.size,
  });
  await expect(readHeadLog(e, { ...ref, etag: "" })).rejects.toThrow(
    "304 ETag"
  );

  // Fail-closed: mismatched nextAppendPosition on 304
  spy.mockResolvedValueOnce({
    status: 304,
    bytes: new Uint8Array(0),
    etag: ref.etag,
    rangeStart: ref.size,
    rangeEnd: ref.size - 1,
    totalSize: ref.size,
    nextAppendPosition: ref.size + 10,
  });
  await expect(readHeadLog(e, { ...ref, etag: "" })).rejects.toThrow(
    "304 追加位置"
  );

  // Fail-closed: when ref.size > cached offset, ifNoneMatch is NOT sent and unexpected 304 is rejected
  spy.mockResolvedValueOnce({
    status: 304,
    bytes: new Uint8Array(0),
    etag: ref.etag,
    rangeStart: ref.size,
    rangeEnd: ref.size - 1,
    totalSize: ref.size,
    nextAppendPosition: ref.size,
  });
  await expect(
    readHeadLog(e, { ...ref, etag: "", size: ref.size + 20 })
  ).rejects.toThrow("Range 响应不一致");
  const lastCall = spy.mock.calls[spy.mock.calls.length - 1];
  expect(lastCall?.[2]?.ifNoneMatch).toBeUndefined();

  // Fail-closed: unexpected 304 without ifNoneMatch (cold read)
  const coldState = await StateStore.open(
    `head-304-cold-${crypto.randomUUID()}`
  );
  spy.mockResolvedValueOnce({
    status: 304,
    bytes: new Uint8Array(0),
    etag: ref.etag,
    rangeStart: 0,
    rangeEnd: -1,
    totalSize: ref.size,
  });
  await expect(readHeadLog({ remote, state: coldState }, ref)).rejects.toThrow(
    "Range 响应不一致"
  );
  coldState.close();
  state.close();
});
