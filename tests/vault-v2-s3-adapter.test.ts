import type { RequestUrlParam } from "obsidian";
import { describe, expect, test } from "vitest";
import { utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { S3Store } from "../src/remote/s3-store";
import {
  changeVaultPasswordV2,
  commitPreparedVaultV2,
  keyWrapV2LogPath,
  keyWrapV2ObjectPath,
  prepareVaultV2Draft,
  readEffectiveV2,
  unlockVaultV2,
  vaultV2GenesisPath,
} from "../src/sync/vault-v2";

type Obj = {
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
function s3Err(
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

class BucketSim {
  objects = new Map<string, Obj>();
  calls: {
    method: string;
    key: string;
    headers: Record<string, string>;
    position?: number;
  }[] = [];
  beforePut?: (key: string) => void | Promise<void>;
  private rev = 0;

  private infoHeaders(o: Obj, next?: number) {
    const h: Record<string, string> = {
      etag: o.etag,
      "last-modified": o.modifiedAt,
    };
    if (next !== undefined) h["x-oss-next-append-position"] = String(next);
    return h;
  }

  transport = async (req: RequestUrlParam) => {
    const u = new URL(req.url);
    const p = decodeURIComponent(u.pathname);
    const idx = p.indexOf("/wugan/");
    const key = idx >= 0 ? p.slice(idx + 1) : "";
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers ?? {}))
      headers[k.toLowerCase()] = String(v);
    const bodyBytes =
      typeof req.body === "string"
        ? utf8(req.body)
        : req.body instanceof ArrayBuffer
          ? new Uint8Array(req.body)
          : new Uint8Array(0);

    if (req.method === "GET" && u.searchParams.has("versioning"))
      return httpRes(200, "<VersioningConfiguration/>");
    if (req.method === "GET" && u.searchParams.get("list-type") === "2") {
      const prefix = u.searchParams.get("prefix") ?? "";
      const rows = [...this.objects.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .sort()
        .map(
          ([k, o]) =>
            `<Contents><Key>${xmlEsc(k)}</Key><ETag>${xmlEsc(o.etag)}</ETag><Size>${o.body.byteLength}</Size><LastModified>${o.modifiedAt}</LastModified></Contents>`
        )
        .join("");
      return httpRes(
        200,
        `<ListBucketResult><IsTruncated>false</IsTruncated>${rows}</ListBucketResult>`
      );
    }
    if (req.method === "POST" && u.searchParams.has("append")) {
      const position = Number(u.searchParams.get("position"));
      this.calls.push({ method: "append", key, headers, position });
      const existing = this.objects.get(key);
      if (existing && !existing.appendable)
        return s3Err(409, "ObjectNotAppendable", {
          "x-oss-next-append-position": String(existing.body.byteLength),
        });
      if ((existing?.body.byteLength ?? 0) !== position)
        return s3Err(409, "PositionNotEqualToLength", {
          "x-oss-next-append-position": String(existing?.body.byteLength ?? 0),
        });
      const merged = new Uint8Array(
        (existing?.body.byteLength ?? 0) + bodyBytes.byteLength
      );
      if (existing) merged.set(existing.body, 0);
      merged.set(bodyBytes, existing?.body.byteLength ?? 0);
      const o: Obj = {
        body: merged,
        etag: `"s${++this.rev}"`,
        appendable: true,
        modifiedAt: new Date().toISOString(),
      };
      this.objects.set(key, o);
      return httpRes(200, "", this.infoHeaders(o, o.body.byteLength));
    }
    if (req.method === "HEAD") {
      const o = this.objects.get(key);
      return o
        ? httpRes(200, "", this.infoHeaders(o))
        : s3Err(404, "NoSuchKey");
    }
    if (req.method === "GET") {
      const o = this.objects.get(key);
      return o
        ? httpRes(200, o.body, this.infoHeaders(o))
        : s3Err(404, "NoSuchKey");
    }
    if (req.method === "PUT") {
      this.calls.push({ method: "put", key, headers });
      await this.beforePut?.(key);
      const existing = this.objects.get(key);
      if (headers["if-none-match"] === "*" && existing)
        return s3Err(412, "PreconditionFailed");
      if (headers["x-oss-forbid-overwrite"] === "true" && existing)
        return s3Err(409, "FileAlreadyExists");
      if (
        headers["if-match"] !== undefined &&
        existing?.etag !== headers["if-match"]
      )
        return s3Err(412, "PreconditionFailed");
      const o: Obj = {
        body: bodyBytes,
        etag: `"s${++this.rev}"`,
        appendable: false,
        modifiedAt: new Date().toISOString(),
      };
      this.objects.set(key, o);
      return httpRes(200, "", this.infoHeaders(o));
    }
    return s3Err(400, "BadRequest");
  };
}

const baseCfg = {
  bucket: "bucket",
  region: "us-east-1",
  accessKeyId: "AK",
  secretAccessKey: "SK",
  virtualHost: true,
};

async function openState(tag: string) {
  return StateStore.open(`s3v2-${tag}-${crypto.randomUUID()}`);
}

describe("真实 S3Store 适配层 v2 条件写与追加日志", () => {
  test("S3 if-match-object：创世 If-None-Match、首次更新 createOnly、后续 If-Match，412 冲突不推进 pin 也不盲重试", async () => {
    const sim = new BucketSim();
    const makeRemote = () =>
      new S3Store(
        { ...baseCfg, provider: "s3", endpoint: "https://s3.test" },
        sim.transport
      );
    const remote = makeRemote();
    expect(remote.supportsPutIfMatch).toBe(true);

    const stA = await openState("A");
    const { draft } = await prepareVaultV2Draft({
      state: stA,
      password: "pw1",
      updateMode: "if-match-object",
    });
    await commitPreparedVaultV2({ remote, state: stA, password: "pw1" });
    const genesisPut = sim.calls.find(
      (c) => c.method === "put" && c.key === vaultV2GenesisPath
    );
    expect(genesisPut?.headers["if-none-match"]).toBe("*");

    await changeVaultPasswordV2({
      remote,
      state: stA,
      password: "pw1",
      newPassword: "pw2",
    });
    const firstWrapPut = sim.calls.find(
      (c) => c.method === "put" && c.key === keyWrapV2ObjectPath
    );
    expect(firstWrapPut?.headers["if-none-match"]).toBe("*");

    const stBefore3 = await readEffectiveV2(remote);
    await changeVaultPasswordV2({
      remote,
      state: stA,
      password: "pw2",
      newPassword: "pw3",
    });
    const wrapPuts = sim.calls.filter(
      (c) => c.method === "put" && c.key === keyWrapV2ObjectPath
    );
    expect(wrapPuts[1]?.headers["if-match"]).toBe(stBefore3?.etag);
    expect((await readEffectiveV2(remote))?.keyVersion).toBe(3);

    const stC = await openState("C");
    const rC = makeRemote();
    await unlockVaultV2({
      remote: rC,
      state: stC,
      password: "pw3",
      secretKeyText: draft.secretKeyEncoded,
    });
    const pinBefore = await stA.getV2VaultPin();
    let injected = false;
    sim.beforePut = async (key) => {
      if (injected || key !== keyWrapV2ObjectPath) return;
      injected = true;
      await changeVaultPasswordV2({
        remote: rC,
        state: stC,
        password: "pw3",
        newPassword: "pwCompetitor",
      });
    };
    await expect(
      changeVaultPasswordV2({
        remote,
        state: stA,
        password: "pw3",
        newPassword: "pw4",
      })
    ).rejects.toThrow(/并发|其他设备/);
    expect(injected).toBe(true);
    expect((await stA.getV2VaultPin())?.minKeyVersion).toBe(
      pinBefore?.minKeyVersion ?? 0
    );
    expect((await readEffectiveV2(remote))?.keyVersion).toBe(4);

    const stB = await openState("B");
    const b = await unlockVaultV2({
      remote,
      state: stB,
      password: "pwCompetitor",
      secretKeyText: draft.secretKeyEncoded,
    });
    expect(b.session.keyVersion).toBe(4);
    stA.close();
    stB.close();
    stC.close();
  }, 30000);

  test("OSS S3Store AppendObject：key-wrap-v2.ndjson 追加与双设备并发 position CAS 只有一个成功", async () => {
    const sim = new BucketSim();
    const makeRemote = () =>
      new S3Store(
        {
          ...baseCfg,
          provider: "oss",
          endpoint: "https://oss-cn-hangzhou.aliyuncs.com",
          region: "cn-hangzhou",
        },
        sim.transport
      );
    const rA = makeRemote();
    const rB = makeRemote();
    expect(rA.supportsAppendObject).toBe(true);

    const stA = await openState("ossA");
    const { draft } = await prepareVaultV2Draft({
      state: stA,
      password: "pw1",
      updateMode: "oss-append-log",
    });
    await commitPreparedVaultV2({ remote: rA, state: stA, password: "pw1" });

    const stB = await openState("ossB");
    await unlockVaultV2({
      remote: rB,
      state: stB,
      password: "pw1",
      secretKeyText: draft.secretKeyEncoded,
    });

    const results = await Promise.allSettled([
      changeVaultPasswordV2({
        remote: rA,
        state: stA,
        password: "pw1",
        newPassword: "pwA",
      }),
      changeVaultPasswordV2({
        remote: rB,
        state: stB,
        password: "pw1",
        newPassword: "pwB",
      }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled").length).toBe(1);
    expect((await readEffectiveV2(rA))?.keyVersion).toBe(2);
    const log = await rA.get(keyWrapV2LogPath);
    const lines = new TextDecoder().decode(log?.body).trimEnd().split("\n");
    expect(lines.length).toBe(1);
    expect(
      sim.calls
        .filter((c) => c.method === "append" && c.key === keyWrapV2LogPath)
        .every((c) => c.position === 0)
    ).toBe(true);

    const winner = results[0].status === "fulfilled" ? "pwA" : "pwB";
    const stC = await openState("ossC");
    const c = await unlockVaultV2({
      remote: rA,
      state: stC,
      password: winner,
      secretKeyText: draft.secretKeyEncoded,
    });
    expect(c.session.keyVersion).toBe(2);
    stA.close();
    stB.close();
    stC.close();
  }, 30000);
});
