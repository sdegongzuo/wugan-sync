import type { RequestUrlParam } from "obsidian";
import { expect, test } from "vitest";
import { sha256, utf8 } from "../src/crypto/bytes";
import { Lane } from "../src/remote/lane";
import { S3Store } from "../src/remote/s3-store";
import { sign } from "../src/remote/sign";

const config = {
  bucket: "examplebucket",
  provider: "s3" as const,
  endpoint: "https://s3.amazonaws.com",
  region: "us-east-1",
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
};
const response = (status = 200, text = "") => ({
  status,
  headers: { ETag: '"abc"' },
  arrayBuffer: utf8(text).buffer,
});

test("OSS mutable metadata PUT does not replay on timeout", async () => {
  for (const key of ["wugan/vault.json", "wugan/heads/device.json"]) {
    let calls = 0;
    const remote = new S3Store({ ...config, provider: "oss" }, async () => {
      calls++;
      return response(408);
    });
    await expect(
      remote.put(key, new ArrayBuffer(0), "application/json", {
        ifMatch: "tag",
      })
    ).rejects.toMatchObject({ status: 408 });
    expect(calls).toBe(1);
  }
});

test("S3 get rejects a changed ETag response despite If-Match", async () => {
  const store = new S3Store(config, async () => ({
    status: 200,
    headers: { ETag: '"new"' },
    arrayBuffer: utf8("data").buffer,
  }));
  await expect(store.get("k", { etag: '"old"' })).rejects.toMatchObject({
    status: 412,
  });
  const match = new S3Store(config, async () => ({
    status: 200,
    headers: { ETag: '"old"' },
    arrayBuffer: utf8("data").buffer,
  }));
  expect(await match.get("k", { etag: '"old"' })).toMatchObject({
    etag: '"old"',
  });
});
test("OSS non-content writes do not replay 429/503", async () => {
  for (const status of [429, 503]) {
    for (const key of ["wugan/vault.json", "wugan/heads/device.json"]) {
      let calls = 0;
      const remote = new S3Store({ ...config, provider: "oss" }, async () => {
        calls++;
        return response(status);
      });
      await expect(
        remote.put(key, new ArrayBuffer(0), "application/json")
      ).rejects.toMatchObject({ status });
      expect(calls).toBe(1);
    }
  }
});

test("S3 mutable writes keep 429/503 retries while OSS content writes still retry", async () => {
  let s3Calls = 0;
  const s3 = new S3Store(config, async () =>
    response(++s3Calls === 1 ? 503 : 200)
  );
  await s3.put("wugan/vault.json", new ArrayBuffer(0), "application/json");
  expect(s3Calls).toBe(2);
  let ossCalls = 0;
  const oss = new S3Store({ ...config, provider: "oss" }, async () =>
    response(++ossCalls === 1 ? 503 : 200)
  );
  await oss.put(
    `wugan/blobs/${"a".repeat(64)}`,
    new ArrayBuffer(0),
    "application/octet-stream"
  );
  expect(ossCalls).toBe(2);
});

test("content addressed PUT retains timeout retries", async () => {
  let calls = 0;
  const remote = new S3Store({ ...config, provider: "oss" }, async () =>
    response(++calls === 1 ? 408 : 200)
  );
  await remote.put(
    `wugan/blobs/${"a".repeat(64)}`,
    new ArrayBuffer(0),
    "application/octet-stream"
  );
  expect(calls).toBe(2);
});

test.each([
  [
    '<VersioningConfiguration xmlns="http://doc.oss-cn-hangzhou.aliyuncs.com"/>',
    200,
    "disabled",
  ],
  [
    "<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>",
    200,
    "enabled",
  ],
  [
    "<VersioningConfiguration><Status>Suspended</Status></VersioningConfiguration>",
    200,
    "suspended",
  ],
  [
    "<VersioningConfiguration><Status>Other</Status></VersioningConfiguration>",
    200,
    "unknown",
  ],
  ["<VersioningConfiguration> \n  </VersioningConfiguration>", 200, "disabled"],
  [
    "<VersioningConfiguration>\n <Status>\n Enabled \n</Status>\n</VersioningConfiguration>",
    200,
    "enabled",
  ],
  [
    "<VersioningConfiguration><Status>\n Suspended \n</Status></VersioningConfiguration>",
    200,
    "suspended",
  ],
  [
    "<VersioningConfiguration><Other/></VersioningConfiguration>",
    200,
    "unknown",
  ],
  [
    "<VersioningConfiguration>unexpected</VersioningConfiguration>",
    200,
    "unknown",
  ],
  [
    "<VersioningConfiguration><Status/></VersioningConfiguration>",
    200,
    "unknown",
  ],
  ["<Other/>", 200, "unknown"],
  ["invalid", 200, "unknown"],
  ["<Error><Code>AccessDenied</Code></Error>", 403, "unknown"],
  ["<Error><Code>NotImplemented</Code></Error>", 501, "unknown"],
] as const)("OSS versioning probe %s", async (body, status, expected) => {
  const calls: RequestUrlParam[] = [];
  const oss = { ...config, provider: "oss" as const, root: "nested/prefix" };
  const store = new S3Store(oss, async (req) => {
    calls.push(req);
    return response(status, body);
  });
  expect(await store.bucketVersioning()).toBe(expected);
  expect(calls).toHaveLength(1);
  expect(calls[0].url).toBe(
    "https://examplebucket.s3.amazonaws.com/?versioning"
  );
  expect(calls[0].method).toBe("GET");
  const date = calls[0].headers?.["x-oss-date"] ?? "";
  const iso = date.replace(
    /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/,
    "$1-$2-$3T$4:$5:$6Z"
  );
  const signed = await sign(
    oss,
    "GET",
    "",
    { versioning: "" },
    { "cache-control": "no-cache" },
    "UNSIGNED-PAYLOAD",
    new Date(iso)
  );
  expect(calls[0].headers?.authorization).toBe(signed.headers.authorization);
});

test("versioning probe is OSS only and tolerates transport failures", async () => {
  let calls = 0;
  const transport = async () => {
    calls++;
    throw new Error("offline");
  };
  expect(
    await new S3Store(config, transport).bucketVersioning()
  ).toBeUndefined();
  expect(calls).toBe(0);
  expect(
    await new S3Store(
      { ...config, provider: "oss" },
      transport
    ).bucketVersioning()
  ).toBe("unknown");
});

test("versioning probe propagates cancellation", async () => {
  const controller = new AbortController();
  const store = new S3Store({ ...config, provider: "oss" }, async () => {
    controller.abort();
    return response(200, "<VersioningConfiguration/>");
  });
  await expect(store.bucketVersioning(controller.signal)).rejects.toMatchObject(
    {
      name: "AbortError",
    }
  );
});
test("AWS GET range signing example", async () => {
  const req = await sign(
    { ...config, virtualHost: true },
    "GET",
    "test.txt",
    {},
    { range: "bytes=0-9" },
    await sha256(utf8("")),
    new Date("2013-05-24T00:00:00Z")
  );
  expect(req.headers.authorization).toContain(
    "Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"
  );
});
test("conditional S3 write and signed payload retry", async () => {
  const calls: RequestUrlParam[] = [];
  const r = new S3Store(config, async (req) => {
    calls.push(req);
    return response(calls.length === 1 ? 400 : 200);
  });
  await r.put("wugan/vault.json", utf8("a").buffer, "application/json", {
    createOnly: true,
  });
  expect(calls[0].headers).toMatchObject({
    "if-none-match": "*",
    "cache-control": "no-cache",
    "x-amz-content-sha256": "UNSIGNED-PAYLOAD",
  });
  expect(calls[1].headers?.["x-amz-content-sha256"]).toBe(
    await sha256(utf8("a"))
  );
  await expect(r.put("x", new ArrayBuffer(4194339), "binary")).rejects.toThrow(
    "Payload"
  );
});
test("sign enforces https except loopback", async () => {
  const payload = await sha256(utf8(""));
  for (const endpoint of ["http://s3.amazonaws.com", "http://192.168.1.5"])
    await expect(
      sign({ ...config, endpoint }, "GET", "x", {}, {}, payload)
    ).rejects.toThrow("Invalid storage configuration");
  for (const endpoint of [
    "http://localhost:9000",
    "http://127.0.0.1:9000",
    "http://[::1]:9000",
  ]) {
    const request = await sign(
      { ...config, endpoint },
      "GET",
      "x",
      {},
      {},
      payload
    );
    expect(request.url.startsWith(endpoint)).toBe(true);
  }
});
test("S3 put maps ifMatch to If-Match header", async () => {
  const calls: RequestUrlParam[] = [];
  const r = new S3Store(config, async (req) => {
    calls.push(req);
    return response(412);
  });
  await expect(
    r.put("wugan/vault.json", utf8("a").buffer, "application/json", {
      ifMatch: '"e1"',
    })
  ).rejects.toMatchObject({ status: 412 });
  expect(calls[0].headers?.["if-match"]).toBe('"e1"');
});
test("sign lowercases extra header names", async () => {
  const payload = await sha256(utf8(""));
  const now = new Date("2013-05-24T00:00:00Z");
  const upper = await sign(
    config,
    "GET",
    "test.txt",
    {},
    { "If-None-Match": "*", "Content-Type": "text/plain" },
    payload,
    now
  );
  const lower = await sign(
    config,
    "GET",
    "test.txt",
    {},
    { "if-none-match": "*", "content-type": "text/plain" },
    payload,
    now
  );
  expect(upper.headers).toEqual(lower.headers);
  expect(upper.headers["if-none-match"]).toBe("*");
  expect(upper.headers["Content-Type"]).toBeUndefined();
  expect(upper.headers.authorization).toBe(lower.headers.authorization);
});
test("OSS host, overwrite protection and batch error in HTTP 200", async () => {
  const calls: RequestUrlParam[] = [];
  const r = new S3Store(
    {
      ...config,
      provider: "oss",
      endpoint: "https://oss-cn-hangzhou.aliyuncs.com",
      region: "cn-hangzhou",
    },
    async (req) => {
      calls.push(req);
      return response(
        200,
        "<DeleteResult><Error><Code>Denied</Code></Error></DeleteResult>"
      );
    }
  );
  expect(r.supportsPutIfMatch).toBe(false);
  await r.put("wugan/vault.json", new ArrayBuffer(1), "application/json", {
    createOnly: true,
  });
  expect(calls[0].url).toBe(
    "https://examplebucket.oss-cn-hangzhou.aliyuncs.com/wugan/vault.json"
  );
  expect(calls[0].headers?.["x-oss-forbid-overwrite"]).toBe("true");
  expect(calls[0].headers?.authorization).toContain("OSS4-HMAC-SHA256");
  await expect(r.deleteMany(["a&b"])).rejects.toThrow("incomplete");
  expect(calls[1].headers?.["content-md5"]).toMatch(/^[A-Za-z0-9+/]{22}==$/);
});
test.each(["s3", "oss"] as const)(
  "%s listing follows continuation token under a root",
  async (provider) => {
    const urls: string[] = [];
    const r = new S3Store(
      { ...config, provider, root: "my data" },
      async (req) => {
        urls.push(req.url);
        return response(
          200,
          `<ListBucketResult><Contents><Key>my data/a/${urls.length}</Key><ETag>&quot;tag&quot;</ETag><Size>5</Size><LastModified>2026-01-01T00:00:00Z</LastModified></Contents><IsTruncated>${urls.length === 1}</IsTruncated><NextContinuationToken>A+/</NextContinuationToken></ListBucketResult>`
        );
      }
    );
    expect(
      (await r.list("a/", { startAfter: "a/0" })).map((o) => o.key)
    ).toEqual(["a/1", "a/2"]);
    expect(urls[0]).toContain("start-after=my%20data%2Fa%2F0");
    expect(urls[1]).toContain("continuation-token=A%2B%2F");
    expect(urls[1]).not.toContain("start-after");
    for (const url of urls)
      expect(new URL(url).searchParams.get("max-keys")).toBe(
        provider === "oss" ? "1000" : null
      );
  }
);
test("queued cancellation releases capacity", async () => {
  const lane = new Lane(1);
  const controller = new AbortController();
  let release = () => {};
  const first = lane.run(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      })
  );
  const second = lane.run(async () => 2, controller.signal);
  controller.abort();
  await expect(second).rejects.toMatchObject({ name: "AbortError" });
  release();
  await first;
  expect(await lane.run(async () => 3)).toBe(3);
});

test("connection inspection bounds OSS listing to one page and checks vault metadata", async () => {
  const { inspectTarget } = await import("../src/sync/connectivity");
  const calls: RequestUrlParam[] = [];
  const remote = new S3Store({ ...config, provider: "oss" }, async (req) => {
    calls.push(req);
    if (req.method === "HEAD") return response();
    return response(
      200,
      "<ListBucketResult><Contents><Key>wugan/a</Key><ETag>tag</ETag><Size>1</Size><LastModified>2026-01-01T00:00:00Z</LastModified></Contents><IsTruncated>true</IsTruncated><NextContinuationToken>next</NextContinuationToken></ListBucketResult>"
    );
  });
  expect(await inspectTarget(remote)).toBe("existing");
  expect(calls.map((r) => r.method)).toEqual(["GET", "HEAD"]);
  const query = new URL(calls[0].url).searchParams;
  expect(query.get("max-keys")).toBe("1");
  expect(query.get("prefix")).toBe("wugan/");
});

test("OSS/S3 get requests accept-encoding identity to prevent gzip-stripped ETag on text objects", async () => {
  const seen: { acceptEncoding: string | null; ifMatch: string | null }[] = [];
  const remote = new S3Store({ ...config, provider: "oss" }, async (req) => {
    const h = new Headers(req.headers as Record<string, string>);
    seen.push({
      acceptEncoding: h.get("accept-encoding"),
      ifMatch: h.get("if-match"),
    });
    return response(200, '{"ok":1}');
  });
  const obj = await remote.get("wugan/e/ep1/root.json");
  expect(new Headers({ ETag: '"abc"' }).get("etag")).toBe('"abc"');
  expect(obj?.etag).toBe('"abc"');
  await remote.get("wugan/e/ep1/root.json", { etag: '"abc"' });
  expect(seen[0]).toEqual({ acceptEncoding: "identity", ifMatch: null });
  expect(seen[1]).toEqual({ acceptEncoding: "identity", ifMatch: '"abc"' });
});

test("chunked get and put share the same concurrency lane cap", async () => {
  for (const [mobile, cap] of [
    [false, 4],
    [true, 2],
  ] as const) {
    let active = 0;
    let peak = 0;
    const remote = new S3Store({ ...config, mobile }, async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 15));
      active--;
      return response(200, "x");
    });
    const body = new Uint8Array([1]).buffer;
    await Promise.all([
      ...Array.from({ length: 4 }, (_, i) =>
        remote.get(`wugan/blobs/g${i}`, { chunk: true })
      ),
      ...Array.from({ length: 4 }, (_, i) =>
        remote.put(`wugan/blobs/p${i}`, body, "application/octet-stream", {
          chunk: true,
        })
      ),
    ]);
    expect(peak).toBe(cap);
  }
});
