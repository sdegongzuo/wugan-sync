import type { RequestUrlParam } from "obsidian";
import { describe, expect, test } from "vitest";
import type { DeviceHead } from "../src/core/schema";
import { utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { S3Store } from "../src/remote/s3-store";
import { sign } from "../src/remote/sign";
import {
  isAppendPositionConflict,
  RemoteError,
  type RemoteStore,
  requestRetryPolicy,
} from "../src/remote/store";
import { type Disk, SyncEngine } from "../src/sync/engine";
import {
  appendHeadLog,
  encodeHeadLogEntry,
  headLogs,
  listHeadRefs,
  readLogTailEntry,
} from "../src/sync/head-store";
import { headKey } from "../src/sync/protocol";
import {
  changeVaultPassword,
  connect,
  vaultMetaLogPath,
} from "../src/sync/vault";

type SimObj = {
  body: Uint8Array;
  etag: string;
  appendable: boolean;
  modifiedAt: string;
};

function xmlEsc(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function httpRes(
  status: number,
  body: Uint8Array | string = "",
  headers: Record<string, string> = {}
) {
  const bytes = typeof body === "string" ? utf8(body) : body;
  const buf = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buf).set(bytes);
  return {
    status,
    headers: { "content-length": String(bytes.byteLength), ...headers },
    arrayBuffer: buf,
  };
}

function ossError(
  status: number,
  code: string,
  headers: Record<string, string> = {}
) {
  return httpRes(
    status,
    `<Error><Code>${code}</Code><Message>sim</Message></Error>`,
    headers
  );
}

class OssSim {
  objects = new Map<string, SimObj>();
  calls: RequestUrlParam[] = [];
  private rev = 0;
  omitNextHeader = false;
  omitEtag = false;
  forceFullRange = false;
  beforeAppendCommit?: (args: {
    key: string;
    position: number;
  }) => Promise<void> | void;

  private infoHeaders(obj: SimObj, includeNext?: number) {
    const h: Record<string, string> = {
      "last-modified": obj.modifiedAt,
      "content-length": String(obj.body.byteLength),
    };
    if (!this.omitEtag) h.etag = obj.etag;
    if (includeNext !== undefined && !this.omitNextHeader)
      h["x-oss-next-append-position"] = String(includeNext);
    return h;
  }

  transport = async (req: RequestUrlParam) => {
    this.calls.push(req);
    const u = new URL(req.url);
    const key = decodeURIComponent(u.pathname.replace(/^\//, ""));
    const bodyBytes: Uint8Array =
      typeof req.body === "string"
        ? utf8(req.body)
        : req.body instanceof ArrayBuffer
          ? new Uint8Array(req.body)
          : new Uint8Array(0);

    if (req.method === "GET" && u.searchParams.has("versioning"))
      return httpRes(
        200,
        '<VersioningConfiguration xmlns="http://doc.oss.aliyuncs.com"/>'
      );

    if (req.method === "GET" && u.searchParams.get("list-type") === "2") {
      const prefix = u.searchParams.get("prefix") ?? "";
      const startAfter = u.searchParams.get("start-after") ?? "";
      const maxKeys = Number(u.searchParams.get("max-keys") ?? "1000");
      const keys = [...this.objects.keys()]
        .filter((k) => k.startsWith(prefix) && k > startAfter)
        .sort()
        .slice(0, maxKeys);
      const rows: string[] = [];
      for (const k of keys) {
        const o = this.objects.get(k);
        if (!o) continue;
        rows.push(
          `<Contents><Key>${xmlEsc(k)}</Key><ETag>${xmlEsc(o.etag)}</ETag><Size>${o.body.byteLength}</Size><LastModified>${o.modifiedAt}</LastModified></Contents>`
        );
      }
      const contents = rows.join("");
      return httpRes(
        200,
        `<ListBucketResult><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`,
        { "content-type": "application/xml" }
      );
    }

    if (req.method === "POST" && u.searchParams.has("append")) {
      const position = Number(u.searchParams.get("position"));
      await this.beforeAppendCommit?.({ key, position });
      const existing = this.objects.get(key);
      if (existing && !existing.appendable)
        return ossError(409, "ObjectNotAppendable", {
          "x-oss-next-append-position": String(existing.body.byteLength),
        });
      if ((existing?.body.byteLength ?? 0) !== position)
        return ossError(409, "PositionNotEqualToLength", {
          "x-oss-next-append-position": String(existing?.body.byteLength ?? 0),
        });
      const merged = new Uint8Array(
        (existing?.body.byteLength ?? 0) + bodyBytes.byteLength
      );
      if (existing) merged.set(existing.body, 0);
      merged.set(bodyBytes, existing?.body.byteLength ?? 0);
      const meta: SimObj = {
        body: merged,
        etag: `"sim-${++this.rev}"`,
        appendable: true,
        modifiedAt: new Date().toISOString(),
      };
      this.objects.set(key, meta);
      return httpRes(200, "", this.infoHeaders(meta, meta.body.byteLength));
    }

    if (req.method === "HEAD") {
      const obj = this.objects.get(key);
      if (!obj) return ossError(404, "NoSuchKey");
      return httpRes(200, "", this.infoHeaders(obj));
    }

    if (req.method === "GET") {
      const obj = this.objects.get(key);
      if (!obj) return ossError(404, "NoSuchKey");
      const range = req.headers?.range;
      if (range) {
        const m = /^bytes=(\d+)-$/.exec(range);
        if (!m) return ossError(400, "InvalidRange");
        const start = Number(m[1]);
        const size = obj.body.byteLength;
        if (this.forceFullRange || start >= size) {
          const h = this.infoHeaders(obj);
          if (this.omitEtag) h.etag = obj.etag;
          return httpRes(200, obj.body, h);
        }
        const slice = obj.body.slice(start);
        const h: Record<string, string> = {
          "content-range": `bytes ${start}-${size - 1}/${size}`,
          "content-length": String(slice.byteLength),
          "last-modified": obj.modifiedAt,
          etag: obj.etag,
        };
        return httpRes(206, slice, h);
      }
      return httpRes(200, obj.body, this.infoHeaders(obj));
    }

    if (req.method === "PUT") {
      if (
        req.headers?.["x-oss-forbid-overwrite"] === "true" &&
        this.objects.has(key)
      )
        return ossError(409, "FileAlreadyExists");
      const meta: SimObj = {
        body: bodyBytes,
        etag: `"sim-${++this.rev}"`,
        appendable: false,
        modifiedAt: new Date().toISOString(),
      };
      this.objects.set(key, meta);
      return httpRes(200, "", { etag: meta.etag });
    }

    if (req.method === "DELETE") {
      this.objects.delete(key);
      return httpRes(204);
    }

    throw new Error(`Unhandled sim request ${req.method} ${req.url}`);
  };
}

const ossConfig = {
  bucket: "examplebucket",
  provider: "oss" as const,
  endpoint: "https://oss-cn-hangzhou.aliyuncs.com",
  region: "cn-hangzhou",
  accessKeyId: "LTAI5tExampleKeyId1234",
  secretAccessKey: "ExampleSecretAccessKey1234567890abcd",
};

function ossStore(sim: OssSim, root?: string) {
  return new S3Store(
    { ...ossConfig, ...(root ? { root } : {}) },
    sim.transport
  );
}

function isoFromOssDate(date: string) {
  return date.replace(
    /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/,
    "$1-$2-$3T$4:$5:$6Z"
  );
}

describe("S3Store OSS adapter request tests", () => {
  test("appendObject signs append & position query and key headers with OSS4-HMAC-SHA256 under root", async () => {
    const calls: RequestUrlParam[] = [];
    const store = new S3Store(
      { ...ossConfig, root: "team/笔记" },
      async (req) => {
        calls.push(req);
        return httpRes(200, "", {
          etag: '"e-append"',
          "x-oss-next-append-position": "257",
        });
      }
    );
    const body = utf8("hello-append");
    const res = await store.appendObject(
      "wugan/heads-log/devA.000001.ndjson",
      128,
      body,
      "application/octet-stream"
    );
    expect(res).toEqual({ etag: '"e-append"', nextAppendPosition: 257 });
    expect(calls).toHaveLength(1);
    const req = calls[0];
    expect(req.method).toBe("POST");
    expect(req.url).toBe(
      "https://examplebucket.oss-cn-hangzhou.aliyuncs.com/team/%E7%AC%94%E8%AE%B0/wugan/heads-log/devA.000001.ndjson?append&position=128"
    );
    const h = req.headers as Record<string, string>;
    expect(h["content-type"]).toBe("application/octet-stream");
    expect(h["accept-encoding"]).toBe("identity");
    expect(h["cache-control"]).toBe("no-cache");
    expect(h["x-oss-content-sha256"]).toBe("UNSIGNED-PAYLOAD");
    expect(h.authorization).toMatch(/^OSS4-HMAC-SHA256 Credential=/);

    const date = new Date(isoFromOssDate(h["x-oss-date"]));
    const extra = {
      "content-type": "application/octet-stream",
      "accept-encoding": "identity",
      "cache-control": "no-cache",
    };
    const reSigned = await sign(
      { ...ossConfig, root: "team/笔记" },
      "POST",
      "team/笔记/wugan/heads-log/devA.000001.ndjson",
      { append: "", position: "128" },
      extra,
      "UNSIGNED-PAYLOAD",
      date
    );
    expect(reSigned.url).toBe(req.url);
    expect(reSigned.headers.authorization).toBe(h.authorization);
    const otherPos = await sign(
      ossConfig,
      "POST",
      "wugan/heads-log/devA.000001.ndjson",
      { append: "", position: "129" },
      extra,
      "UNSIGNED-PAYLOAD",
      date
    );
    expect(otherPos.headers.authorization).not.toBe(h.authorization);

    const vStore = new S3Store(ossConfig, async (req) => {
      calls.push(req);
      return httpRes(200, "", {
        etag: '"v"',
        "x-oss-next-append-position": "99",
      });
    });
    await vStore.appendObject(
      vaultMetaLogPath,
      99,
      body,
      "application/octet-stream"
    );
    expect((calls[1].headers as Record<string, string>)["cache-control"]).toBe(
      "no-cache"
    );
  });

  test("appendObject 200 header handling never fabricates next position from HEAD size", async () => {
    let mode: "full" | "no-next" | "no-etag" | "neither" = "full";
    const reqs: RequestUrlParam[] = [];
    const store = new S3Store(ossConfig, async (req) => {
      reqs.push(req);
      if (req.method === "HEAD") {
        return httpRes(200, "", {
          etag: '"head-etag"',
          "content-length": "9999",
        });
      }
      const h: Record<string, string> = {};
      if (mode !== "no-etag" && mode !== "neither") h.etag = '"etag-1"';
      if (mode === "full" || mode === "no-etag")
        h["x-oss-next-append-position"] = "42";
      return httpRes(200, "", h);
    });
    expect(
      await store.appendObject(
        "wugan/vault-meta.ndjson",
        20,
        utf8("abc"),
        "application/octet-stream"
      )
    ).toEqual({
      etag: '"etag-1"',
      nextAppendPosition: 42,
    });
    mode = "no-next";
    expect(
      await store.appendObject(
        "wugan/vault-meta.ndjson",
        20,
        utf8("abc"),
        "application/octet-stream"
      )
    ).toEqual({
      etag: '"etag-1"',
      nextAppendPosition: undefined,
    });
    expect(reqs).toHaveLength(2);

    mode = "no-etag";
    expect(
      await store.appendObject(
        "wugan/vault-meta.ndjson",
        20,
        utf8("abc"),
        "application/octet-stream"
      )
    ).toEqual({
      etag: '"head-etag"',
      nextAppendPosition: 42,
    });
    mode = "neither";
    expect(
      await store.appendObject(
        "wugan/vault-meta.ndjson",
        20,
        utf8("abc"),
        "application/octet-stream"
      )
    ).toEqual({
      etag: '"head-etag"',
      nextAppendPosition: undefined,
    });
  });

  test("appendObject 409 codes/headers and unsafe append retry policy classification", async () => {
    let status = 409;
    let code = "PositionNotEqualToLength";
    let calls = 0;
    const store = new S3Store(ossConfig, async () => {
      calls++;
      return ossError(status, code, { "x-oss-next-append-position": "512" });
    });
    const body = utf8("x");
    const pErr = await store
      .appendObject(
        "wugan/k.000001.ndjson",
        10,
        body,
        "application/octet-stream"
      )
      .catch((e) => e);
    expect(pErr).toBeInstanceOf(RemoteError);
    expect(pErr.status).toBe(409);
    expect(pErr.code).toBe("PositionNotEqualToLength");
    expect(pErr.headers["x-oss-next-append-position"]).toBe("512");
    expect(isAppendPositionConflict(pErr)).toBe(true);
    expect(calls).toBe(1);

    code = "ObjectNotAppendable";
    const naErr = await store
      .appendObject(
        "wugan/k.000001.ndjson",
        10,
        body,
        "application/octet-stream"
      )
      .catch((e) => e);
    expect(naErr.code).toBe("ObjectNotAppendable");
    expect(isAppendPositionConflict(naErr)).toBe(false);

    code = "OtherConflict";
    const oErr = await store
      .appendObject(
        "wugan/k.000001.ndjson",
        10,
        body,
        "application/octet-stream"
      )
      .catch((e) => e);
    expect(isAppendPositionConflict(oErr)).toBe(false);

    status = 412;
    const cErr = await store
      .appendObject(
        "wugan/k.000001.ndjson",
        10,
        body,
        "application/octet-stream"
      )
      .catch((e) => e);
    expect(isAppendPositionConflict(cErr)).toBe(false);

    status = 408;
    code = "";
    const before = calls;
    await expect(
      store.appendObject(
        "wugan/k.000001.ndjson",
        10,
        body,
        "application/octet-stream"
      )
    ).rejects.toMatchObject({ status: 408 });
    expect(calls - before).toBe(1);

    status = 500;
    await expect(
      store.appendObject(
        "wugan/k.000001.ndjson",
        10,
        body,
        "application/octet-stream"
      )
    ).rejects.toMatchObject({ status: 500 });
    expect(calls - before).toBe(2);
    expect(
      requestRetryPolicy("POST", "wugan/k.000001.ndjson", true, true)
    ).toBe("append");
  });

  test("getRange signs Range and validates Content-Range, 200 fallback and 404", async () => {
    let mode:
      | "206"
      | "bad-total"
      | "bad-len"
      | "missing-cr"
      | "200"
      | "404"
      | "nobucket" = "206";
    const reqs: RequestUrlParam[] = [];
    const full = utf8("0123456789abcdefghijklmnopqrstuvwxyz");
    const store = new S3Store(ossConfig, async (req) => {
      reqs.push(req);
      if (mode === "404") return ossError(404, "NoSuchKey");
      if (mode === "nobucket") return ossError(404, "NoSuchBucket");
      if (mode === "200") return httpRes(200, full, { etag: '"r1"' });
      const slice = full.slice(10);
      const cr =
        mode === "bad-total"
          ? "bytes 10-35/37"
          : mode === "bad-len"
            ? "bytes 10-35/36"
            : "bytes 10-35/36";
      return httpRes(206, mode === "bad-len" ? slice.slice(0, 5) : slice, {
        etag: '"r1"',
        ...(mode === "missing-cr" ? {} : { "content-range": cr }),
      });
    });
    const ok = await store.getRange("wugan/heads-log/a.000001.ndjson", 10);
    expect(ok).toMatchObject({
      status: 206,
      rangeStart: 10,
      rangeEnd: 35,
      totalSize: 36,
    });
    expect(ok?.bytes.byteLength).toBe(26);
    const req = reqs[0];
    const h = req.headers as Record<string, string>;
    expect(h.range).toBe("bytes=10-");
    expect(h["accept-encoding"]).toBe("identity");
    const reSigned = await sign(
      ossConfig,
      "GET",
      "wugan/heads-log/a.000001.ndjson",
      {},
      {
        range: "bytes=10-",
        "accept-encoding": "identity",
        "cache-control": "no-cache",
      },
      "UNSIGNED-PAYLOAD",
      new Date(isoFromOssDate(h["x-oss-date"]))
    );
    expect(reSigned.headers.authorization).toBe(h.authorization);

    for (const m of ["bad-total", "bad-len", "missing-cr"] as const) {
      mode = m;
      await expect(
        store.getRange("wugan/heads-log/a.000001.ndjson", 10)
      ).rejects.toThrow("Content-Range");
    }
    mode = "200";
    expect(
      await store.getRange("wugan/heads-log/a.000001.ndjson", 10)
    ).toMatchObject({
      status: 200,
      rangeStart: 0,
      rangeEnd: 35,
      totalSize: 36,
    });
    mode = "404";
    expect(
      await store.getRange("wugan/heads-log/a.000001.ndjson", 10)
    ).toBeNull();
    mode = "nobucket";
    await expect(
      store.getRange("wugan/heads-log/a.000001.ndjson", 10)
    ).rejects.toMatchObject({
      status: 404,
      code: "NoSuchBucket",
    });
  });

  test("getRange supports conditional If-None-Match 304 and rejects weak/mismatched ETags", async () => {
    let mode:
      | "304-ok"
      | "304-no-next"
      | "304-bad-next-alpha"
      | "304-bad-next-neg"
      | "304-bad-next-empty"
      | "304-multi-etag"
      | "304-missing-etag"
      | "304-weak-etag"
      | "304-mismatch-etag"
      | "206-tail" = "304-ok";
    const reqs: RequestUrlParam[] = [];
    const full = utf8("0123456789abcdef");
    const store = new S3Store(ossConfig, async (req) => {
      reqs.push(req);
      if (mode === "304-ok") {
        return httpRes(304, "", {
          etag: '"r1"',
          "x-oss-next-append-position": "16",
        });
      }
      if (mode === "304-no-next") {
        return httpRes(304, "", { etag: '"r1"' });
      }
      if (mode === "304-bad-next-alpha") {
        return httpRes(304, "", {
          etag: '"r1"',
          "x-oss-next-append-position": "16abc",
        });
      }
      if (mode === "304-bad-next-neg") {
        return httpRes(304, "", {
          etag: '"r1"',
          "x-oss-next-append-position": "-1",
        });
      }
      if (mode === "304-bad-next-empty") {
        return httpRes(304, "", {
          etag: '"r1"',
          "x-oss-next-append-position": "",
        });
      }
      if (mode === "304-multi-etag") {
        return httpRes(304, "", { etag: '"r1", "r2"' });
      }
      if (mode === "304-missing-etag") return httpRes(304, "");
      if (mode === "304-weak-etag") return httpRes(304, "", { etag: 'W/"r1"' });
      if (mode === "304-mismatch-etag")
        return httpRes(304, "", { etag: '"r2"' });
      const tail = full.slice(10);
      return httpRes(206, tail, {
        etag: '"r2"',
        "content-range": "bytes 10-15/16",
      });
    });

    const ok304 = await store.getRange("wugan/admission.ndjson", 16, {
      ifNoneMatch: '"r1"',
    });
    expect(ok304).toMatchObject({
      status: 304,
      etag: '"r1"',
      rangeStart: 16,
      rangeEnd: 15,
      totalSize: 16,
      nextAppendPosition: 16,
    });
    expect(ok304?.bytes.byteLength).toBe(0);
    const h = reqs[0].headers as Record<string, string>;
    expect(h["if-none-match"]).toBe('"r1"');
    const reSigned = await sign(
      ossConfig,
      "GET",
      "wugan/admission.ndjson",
      {},
      {
        range: "bytes=16-",
        "accept-encoding": "identity",
        "if-none-match": '"r1"',
        "cache-control": "no-cache",
      },
      "UNSIGNED-PAYLOAD",
      new Date(isoFromOssDate(h["x-oss-date"]))
    );
    expect(reSigned.headers.authorization).toBe(h.authorization);

    // 1. 弱 ETag 不发送 If-None-Match，且未携带条件头的 304 在请求层即被拒绝
    await expect(
      store.getRange("wugan/admission.ndjson", 16, { ifNoneMatch: 'W/"r1"' })
    ).rejects.toMatchObject({ status: 304 });
    expect((reqs[1].headers as Record<string, string>)["if-none-match"]).toBe(
      undefined
    );

    await expect(
      store.getRange("wugan/admission.ndjson", 16)
    ).rejects.toMatchObject({ status: 304 });

    for (const m of [
      "304-missing-etag",
      "304-weak-etag",
      "304-mismatch-etag",
      "304-multi-etag",
    ] as const) {
      mode = m;
      await expect(
        store.getRange("wugan/admission.ndjson", 16, { ifNoneMatch: '"r1"' })
      ).rejects.toThrow("Invalid 304 ETag");
    }

    // 2. 区分缺失 next-append-position（允许，返回 undefined）与非法值（拒绝）
    mode = "304-no-next";
    const okNoNext = await store.getRange("wugan/admission.ndjson", 16, {
      ifNoneMatch: '"r1"',
    });
    expect(okNoNext?.status).toBe(304);
    if (okNoNext?.status === 304) {
      expect(okNoNext.nextAppendPosition).toBeUndefined();
    }

    for (const m of [
      "304-bad-next-alpha",
      "304-bad-next-neg",
      "304-bad-next-empty",
    ] as const) {
      mode = m;
      await expect(
        store.getRange("wugan/admission.ndjson", 16, { ifNoneMatch: '"r1"' })
      ).rejects.toThrow("Invalid x-oss-next-append-position");
    }

    // 3. 非单个合法强实体标签（无引号、多标签、通配符、空白）不发送 If-None-Match
    mode = "304-ok";
    for (const badTag of ["r1", '""', "*", '"r1", "r2"', '"r 1"']) {
      await expect(
        store.getRange("wugan/admission.ndjson", 16, { ifNoneMatch: badTag })
      ).rejects.toMatchObject({ status: 304 });
      const lastH = reqs[reqs.length - 1].headers as Record<string, string>;
      expect(lastH["if-none-match"]).toBeUndefined();
    }

    mode = "206-tail";
    const grown = await store.getRange("wugan/admission.ndjson", 10, {
      ifNoneMatch: '"r1"',
    });
    expect(grown).toMatchObject({
      status: 206,
      etag: '"r2"',
      rangeStart: 10,
      rangeEnd: 15,
      totalSize: 16,
    });
    expect(grown?.bytes.byteLength).toBe(6);
  });
});

describe("S3Store + OSS protocol integration simulations", () => {
  test("appendHeadLog works over S3Store when x-oss-next-append-position is omitted", async () => {
    const sim = new OssSim();
    sim.omitNextHeader = true;
    const remote = ossStore(sim);
    const state = await StateStore.open(`s3-no-next-${crypto.randomUUID()}`);
    const e = { remote, state };
    const h = (seq: number): DeviceHead => ({
      formatVersion: 1,
      deviceId: "devA",
      latestSeq: seq,
      minRetainedSeq: 1,
      updatedAtMs: 1000 + seq,
    });
    for (let seq = 1; seq <= 3; seq++) {
      const out = await appendHeadLog(
        e,
        "devA",
        {
          head: h(seq),
          kind: "publish",
          opId: `op-${String(seq).padStart(5, "0")}`,
        },
        { allowCreate: seq === 1 }
      );
      expect(out.status).toBe("appended");
    }
    const refs = await listHeadRefs(e);
    expect(refs).toHaveLength(1);
    expect((await readLogTailEntry(e, refs[0])).head.latestSeq).toBe(3);
    state.close();
  });

  test("late HTTP append arriving after newer seq gets 409 and never leaves 1->3->2", async () => {
    const sim = new OssSim();
    const s3A = ossStore(sim);
    const s3B = ossStore(sim);
    const stateA = await StateStore.open(`late-s3-a-${crypto.randomUUID()}`);
    const stateB = await StateStore.open(`late-s3-b-${crypto.randomUUID()}`);
    const eA = { remote: s3A, state: stateA };
    const eB = { remote: s3B, state: stateB };
    const head = (seq: number): DeviceHead => ({
      formatVersion: 1,
      deviceId: "devA",
      latestSeq: seq,
      minRetainedSeq: 1,
      updatedAtMs: 1000 + seq,
    });
    await appendHeadLog(
      eA,
      "devA",
      { head: head(1), kind: "publish", opId: "op-00001" },
      { allowCreate: true }
    );

    let gateResolve!: () => void;
    let arrivedResolve!: () => void;
    const gate = new Promise<void>((r) => {
      gateResolve = r;
    });
    const arrived = new Promise<void>((r) => {
      arrivedResolve = r;
    });
    let holdFirst = true;
    sim.beforeAppendCommit = async () => {
      if (holdFirst) {
        holdFirst = false;
        arrivedResolve();
        await gate;
      }
    };

    const delayed = appendHeadLog(eA, "devA", {
      head: head(2),
      kind: "publish",
      opId: "op-00002",
    });
    await arrived;
    const winner = await appendHeadLog(eB, "devA", {
      head: head(3),
      kind: "publish",
      opId: "op-00003",
    });
    expect(winner.status).toBe("appended");
    gateResolve();
    await expect(delayed).rejects.toThrow("远端 Head 领先于 Outbox");

    const ref = (await listHeadRefs(eA))[0];
    expect((await readLogTailEntry(eA, ref)).head.latestSeq).toBe(3);
    const raw = new TextDecoder().decode(
      sim.objects.get(`${headLogs}devA.000001.ndjson`)?.body
    );
    const seqs = raw
      .trimEnd()
      .split("\n")
      .map((l) => JSON.parse(l).head.latestSeq as number);
    expect(seqs).toEqual([1, 3]);
    stateA.close();
    stateB.close();
  });

  test("legacy S3Store normal object at head log key is never overwritten by append", async () => {
    const sim = new OssSim();
    const remote = ossStore(sim);
    const state = await StateStore.open(`s3-normal-${crypto.randomUUID()}`);
    const line = encodeHeadLogEntry({
      v: 1,
      head: {
        formatVersion: 1,
        deviceId: "devA",
        latestSeq: 1,
        minRetainedSeq: 1,
        updatedAtMs: 1,
      },
      kind: "publish",
      opId: "op-normal-0001",
    });
    await remote.put(
      `${headLogs}devA.000001.ndjson`,
      line.buffer.slice(0) as ArrayBuffer,
      "application/octet-stream"
    );
    await expect(
      appendHeadLog(
        { remote, state },
        "devA",
        {
          head: {
            formatVersion: 1,
            deviceId: "devA",
            latestSeq: 2,
            minRetainedSeq: 1,
            updatedAtMs: 2,
          },
          kind: "publish",
          opId: "op-normal-0002",
        },
        { allowCreate: true }
      )
    ).rejects.toThrow("不可追加");
    expect(sim.objects.get(`${headLogs}devA.000001.ndjson`)?.appendable).toBe(
      false
    );
    state.close();
  });

  test("dual-device legacy OSS upgrade over real S3Store transport migrates and converges", async () => {
    const sim = new OssSim();
    const s3A = ossStore(sim);
    const legacyView = (s3: S3Store): RemoteStore => ({
      supportsPutIfMatch: false,
      list: s3.list.bind(s3),
      head: s3.head.bind(s3),
      get: s3.get.bind(s3),
      put: s3.put.bind(s3),
      delete: s3.delete.bind(s3),
    });
    const legacy = legacyView(s3A);
    const sessA = await connect(legacy, "pw");
    const stA = await StateStore.open(`s3up-a-${crypto.randomUUID()}`);
    const stB = await StateStore.open(`s3up-b-${crypto.randomUUID()}`);
    const mkDisk = () => {
      const files = new Map<string, Uint8Array>();
      const disk: Disk = {
        async apply(op, data) {
          if (op.kind === "put" && data) files.set(op.path, data);
          if (op.kind === "delete") files.delete(op.path);
        },
      };
      return { files, disk };
    };
    const da = mkDisk();
    const db = mkDisk();
    const engLegacyA = await SyncEngine.open(legacy, stA, sessA, da.disk);
    const sessB = await connect(legacy, "pw");
    const engLegacyB = await SyncEngine.open(
      legacyView(ossStore(sim)),
      stB,
      sessB,
      db.disk
    );
    await engLegacyA.push("from-a.md", utf8("a1"), 1);
    await engLegacyB.push("from-b.md", utf8("b1"), 2);
    expect(sim.objects.has(headKey(engLegacyA.deviceId))).toBe(true);
    expect(sim.objects.has(headKey(engLegacyB.deviceId))).toBe(true);

    const engNewA = await SyncEngine.open(s3A, stA, sessA, da.disk);
    const engNewB = await SyncEngine.open(ossStore(sim), stB, sessB, db.disk);
    await Promise.all([engNewA.pull(), engNewB.pull()]);
    expect(await stA.isOssHeadLogMigrated()).toBe(true);
    expect(await stB.isOssHeadLogMigrated()).toBe(true);
    expect(da.files.get("from-b.md")).toEqual(utf8("b1"));
    expect(db.files.get("from-a.md")).toEqual(utf8("a1"));

    await Promise.all([
      engNewA.push("more-a.md", utf8("a2"), 3),
      engNewB.push("more-b.md", utf8("b2"), 4),
    ]);
    await engNewA.pull();
    await engNewB.pull();
    expect(da.files.get("more-b.md")).toEqual(utf8("b2"));
    expect(db.files.get("more-a.md")).toEqual(utf8("a2"));
    const allLogs = (await s3A.list(headLogs)).map((o) => o.key);
    expect(allLogs).toHaveLength(2);
    stA.close();
    stB.close();
  }, 20000);

  test("concurrent OSS password change over real S3Store position CAS admits exactly one", async () => {
    const sim = new OssSim();
    const s3A = ossStore(sim);
    const s3B = ossStore(sim);
    const sessA = await connect(s3A, "old-pass");
    const sessB = await connect(s3B, "old-pass");
    const baseEtag = sim.objects.get("wugan/vault.json")?.etag;

    let inside = 0;
    let releaseBoth!: () => void;
    const gate = new Promise<void>((r) => {
      releaseBoth = r;
    });
    let bothIn!: () => void;
    const ready = new Promise<void>((r) => {
      bothIn = r;
    });
    sim.beforeAppendCommit = async ({ key }) => {
      if (key !== vaultMetaLogPath) return;
      inside++;
      if (inside === 2) bothIn();
      await gate;
    };
    const pA = changeVaultPassword(s3A, sessA, "old-pass", "winner-or-a");
    const pB = changeVaultPassword(s3B, sessB, "old-pass", "winner-or-b");
    await ready;
    releaseBoth();
    const settled = await Promise.allSettled([pA, pB]);
    expect(settled.filter((s) => s.status === "fulfilled")).toHaveLength(1);
    const rej = settled.find((s) => s.status === "rejected");
    if (rej?.status === "rejected")
      expect(String(rej.reason)).toContain("其他设备刚修改了口令");
    expect(sim.objects.get("wugan/vault.json")?.etag).toBe(baseEtag);
    const logObj = sim.objects.get(vaultMetaLogPath);
    const lines = new TextDecoder().decode(logObj?.body).trimEnd().split("\n");
    expect(lines).toHaveLength(1);
    const triedA = await connect(s3A, "winner-or-a").then(
      () => true,
      () => false
    );
    const triedB = await connect(s3A, "winner-or-b").then(
      () => true,
      () => false
    );
    expect([triedA, triedB].filter(Boolean)).toHaveLength(1);
  }, 20000);
});

describe("OSS V4 accept-encoding 不纳入签名头（真实 HTTP 栈改写免疫）", () => {
  test("签名不受 accept-encoding 改写/缺省影响，仍保护 range 与 cache-control，发送头保留 accept-encoding", async () => {
    const at = new Date("2026-12-31T05:00:00.000Z");
    const mk = (extra: Record<string, string>) =>
      sign(
        ossConfig,
        "GET",
        "wugan/heads-log/a.000001.ndjson",
        {},
        extra,
        "UNSIGNED-PAYLOAD",
        at
      );
    const base = await mk({ range: "bytes=10-", "cache-control": "no-cache" });
    const withIdentity = await mk({
      range: "bytes=10-",
      "cache-control": "no-cache",
      "accept-encoding": "identity",
    });
    const withMerged = await mk({
      range: "bytes=10-",
      "cache-control": "no-cache",
      "accept-encoding": "identity, identity",
    });
    expect(withIdentity.headers["accept-encoding"]).toBe("identity");
    expect(withIdentity.headers.authorization).toBe(base.headers.authorization);
    expect(withMerged.headers.authorization).toBe(base.headers.authorization);
    const auth = withIdentity.headers.authorization;
    const additional = /AdditionalHeaders=([^,]+)/.exec(auth)?.[1] ?? "";
    expect(additional.split(";")).toEqual(["cache-control", "host", "range"]);
    const diffRange = await mk({
      range: "bytes=11-",
      "cache-control": "no-cache",
      "accept-encoding": "identity",
    });
    expect(diffRange.headers.authorization).not.toBe(
      base.headers.authorization
    );
  });

  test("OSS DELETE sets explicit content-type to avoid Android requestUrl form-urlencoded injection", async () => {
    const sim = new OssSim();
    const seen: Array<Record<string, string>> = [];
    const store = new S3Store(ossConfig, async (req) => {
      if (req.method === "DELETE") seen.push(req.headers ?? {});
      return sim.transport(req);
    });
    await store.put(
      "wugan/blobs/del-check",
      new Uint8Array([1]).buffer,
      "application/octet-stream"
    );
    await store.delete("wugan/blobs/del-check");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.["content-type"]).toBe("application/octet-stream");
  });
});
