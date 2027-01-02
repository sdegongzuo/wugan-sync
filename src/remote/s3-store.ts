import { md5 } from "@noble/hashes/legacy.js";
import type { RequestUrlParam, RequestUrlResponse } from "obsidian";
import { CHUNK_SIZE } from "../core/schema";
import { decode, sha256, utf8 } from "../crypto/bytes";
import { base64 } from "../crypto/keys";
import { Lane } from "./lane";
import { type Config, sign, validPath } from "./sign";
import {
  type AppendResult,
  type BucketVersioning,
  type BucketVersioningProbe,
  checkAbort,
  classifyBucketVersioningFailure,
  isStrongEtag,
  isTransientNetworkMessage,
  type Options,
  type PutOptions,
  type RangeGetOptions,
  type RangeGetResult,
  RemoteError,
  type RemoteObject,
  type RemoteStore,
  requestRetryPolicy,
  retry,
  withTimeout,
} from "./store";
import { isRecord, parseXml, xmlText } from "./xml";

export {
  classifyBucketVersioningFailure,
  probeRemoteBucketVersioning,
} from "./store";

type Response = Pick<RequestUrlResponse, "status" | "headers" | "arrayBuffer">;
export type Transport = (req: RequestUrlParam) => Promise<Response>;
type Fields = Record<string, string>;
type Request = Options & {
  query?: Fields;
  headers?: Fields;
  body?: ArrayBuffer;
  append?: boolean;
  allowNotModified?: boolean;
  retryHint?: "frozen-idempotent";
};
const CONTROL_KEY_RE =
  /^wugan\/(e\/[a-zA-Z0-9_-]{1,128}\/)?(heads\/|heads-log\/|snapshots\/|gc\/|retired\/|devices\/|admission\.ndjson$|root\.json$)|^wugan\/(vault\.json$|vault-meta\.ndjson$|vault-v2\.json$|key-wrap-v2\.json$|key-wrap-v2\.ndjson$|admission\.ndjson$|admission-bootstrap\.lock$)/;
function xml(response: Response): Record<string, unknown> {
  const text = decode(new Uint8Array(response.arrayBuffer));
  const parsed = parseXml(text, {
    parseTagValue: false,
    trimValues: false,
    isArray: (k) => k === "Contents" || k === "Deleted",
  });
  if (!isRecord(parsed)) throw new Error("Invalid XML response");
  return parsed;
}
function info(key: string, response: Response, size?: number): RemoteObject {
  const headers = new Headers(response.headers);
  const etag = headers.get("etag");
  if (!etag) throw new Error("Missing ETag");
  return {
    key,
    etag,
    size: size ?? Number(headers.get("content-length")),
    modifiedAtMs: Date.parse(headers.get("last-modified") ?? "") || Date.now(),
  };
}
function isStreamClosedError(err: unknown): boolean {
  return (
    err instanceof Error &&
    !(err instanceof RemoteError) &&
    isTransientNetworkMessage(err.message) &&
    /Stream closed|IOException/i.test(err.message)
  );
}
export class S3Store implements RemoteStore {
  async probeBucketVersioning(
    signal?: AbortSignal
  ): Promise<BucketVersioningProbe | undefined> {
    if (this.config.provider !== "oss") return;
    if (!this.config.accessKeyId || !this.config.secretAccessKey)
      return { state: "unknown", failure: "missing-credentials" };
    let response: Response;
    try {
      response = await this.request("GET", "", {
        query: { versioning: "" },
        headers: {
          "cache-control": "no-cache",
          "accept-encoding": "identity",
        },
        signal,
      });
    } catch (err) {
      checkAbort(signal);
      const failure = classifyBucketVersioningFailure(err, {
        credentialsPresent: Boolean(
          this.config.accessKeyId && this.config.secretAccessKey
        ),
      });
      return {
        state: "unknown",
        failure,
        ...(err instanceof RemoteError
          ? {
              ...(err.code ? { errorCode: err.code } : {}),
              httpStatus: err.status,
            }
          : {}),
      };
    }
    try {
      const root = xml(response).VersioningConfiguration;
      if (!isRecord(root))
        return {
          state:
            typeof root === "string" && !root.trim() ? "disabled" : "unknown",
          ...(typeof root === "string" && !root.trim()
            ? {}
            : { failure: "parse-error" as const }),
        };
      if (
        Object.keys(root).some(
          (key) =>
            key !== "Status" &&
            !(
              key === "#text" &&
              typeof root[key] === "string" &&
              !root[key].trim()
            )
        )
      )
        return { state: "unknown", failure: "parse-error" };
      if (!("Status" in root))
        return Object.keys(root).length
          ? { state: "unknown", failure: "parse-error" }
          : { state: "disabled" };
      const status = xmlText(root.Status)?.trim();
      return {
        state:
          status === "Enabled"
            ? "enabled"
            : status === "Suspended"
              ? "suspended"
              : "unknown",
        ...(status === "Enabled" || status === "Suspended"
          ? {}
          : { failure: "parse-error" as const }),
      };
    } catch {
      checkAbort(signal);
      return { state: "unknown", failure: "parse-error" };
    }
  }
  async bucketVersioning(
    signal?: AbortSignal
  ): Promise<BucketVersioning | undefined> {
    return (await this.probeBucketVersioning(signal))?.state;
  }
  get supportsPutIfMatch() {
    return this.config.provider !== "oss";
  }
  get supportsAppendObject() {
    return this.config.provider === "oss";
  }
  // 3. Three-lane separation: control (8), non-chunk data (12), and 4 MiB chunks (mobile 2 / desktop 4).
  private readonly control = new Lane(8);
  private readonly data = new Lane(12);
  private readonly chunks: Lane;
  private readonly prefix: string;
  private unsigned: boolean;
  constructor(
    private config: Config,
    private send: Transport
  ) {
    this.chunks = new Lane(config.mobile ? 2 : 4);
    this.unsigned = new URL(config.endpoint).protocol === "https:";
    const root = validPath(config.root ?? "").replace(/\/+$/, "");
    this.prefix = root ? `${root}/` : "";
  }
  private async request(method: string, key: string, options: Request = {}) {
    const { body, signal, query = {}, headers = {} } = options;
    if ((body?.byteLength ?? 0) > CHUNK_SIZE + 34)
      throw new RangeError("Payload too large");
    if (
      CONTROL_KEY_RE.test(key) ||
      query.prefix?.startsWith(`${this.prefix}wugan/`)
    )
      headers["cache-control"] = "no-cache";
    return retry(
      async () => {
        let unsigned = this.unsigned;
        for (;;) {
          const payload = unsigned
            ? "UNSIGNED-PAYLOAD"
            : await sha256(new Uint8Array(body ?? new ArrayBuffer(0)));
          const signed = await sign(
            this.config,
            method,
            key ? this.prefix + validPath(key) : "",
            query,
            headers,
            payload
          );
          checkAbort(signal);
          let response: Response;
          try {
            response = await withTimeout(
              () =>
                this.send({
                  ...signed,
                  method,
                  ...(body !== undefined ? { body } : {}),
                  throw: false,
                }),
              undefined,
              signal
            );
          } catch (e) {
            if (
              e instanceof Error &&
              /timed?\s*out|timeout/i.test(e.name + e.message)
            )
              throw new RemoteError(408);
            throw e;
          }
          checkAbort(signal);
          const status = response.status;
          if (
            (status >= 200 && status < 300) ||
            (options.allowNotModified && status === 304)
          )
            return response;
          if (
            unsigned &&
            this.config.provider !== "oss" &&
            (status === 400 || status === 403)
          ) {
            unsigned = false;
            this.unsigned = false;
            continue;
          }
          const code = /<Code>([\w.-]+)<\/Code>/.exec(
            new TextDecoder().decode(response.arrayBuffer)
          )?.[1];
          const errorHeaders = Object.fromEntries(
            new Headers(response.headers).entries()
          );
          throw new RemoteError(status, code, errorHeaders);
        }
      },
      signal,
      200,
      requestRetryPolicy(
        method,
        key,
        this.config.provider === "oss",
        options.append === true,
        options.retryHint
      )
    );
  }
  async list(
    prefix: string,
    {
      signal,
      startAfter,
      maxKeys,
    }: Options & { startAfter?: string; maxKeys?: number } = {}
  ) {
    const query: Fields = {
      "list-type": "2",
      prefix: this.prefix + validPath(prefix),
    };
    if (
      maxKeys !== undefined &&
      (!Number.isSafeInteger(maxKeys) || maxKeys < 1)
    )
      throw new RangeError("Invalid maxKeys");
    if (maxKeys !== undefined)
      query["max-keys"] = String(Math.min(maxKeys, 1000));
    else if (this.config.provider === "oss") query["max-keys"] = "1000";
    if (startAfter) query["start-after"] = this.prefix + validPath(startAfter);
    const out: RemoteObject[] = [];
    const tokens = new Set<string>();
    for (;;) {
      const page = xml(
        await this.control.run(
          () =>
            this.request("GET", "", {
              query,
              headers: { "accept-encoding": "identity" },
              signal,
            }),
          signal
        )
      ).ListBucketResult;
      if (!isRecord(page)) throw new Error("Invalid list response");
      const truncated = xmlText(page.IsTruncated);
      if (truncated !== "true" && truncated !== "false")
        throw new Error("Invalid list response");
      const contents = page.Contents ?? [];
      if (!Array.isArray(contents)) throw new Error("Invalid list response");
      for (const raw of contents) {
        if (!isRecord(raw)) throw new Error("Invalid list entry");
        const key = xmlText(raw.Key);
        const etag = xmlText(raw.ETag);
        const size = xmlText(raw.Size);
        const lastModified = xmlText(raw.LastModified);
        if (
          !key?.startsWith(query.prefix) ||
          !etag ||
          !size ||
          !Number.isSafeInteger(Number(size)) ||
          !lastModified ||
          !Number.isFinite(Date.parse(lastModified))
        )
          throw new Error("Invalid list entry");
        out.push({
          key: validPath(key.slice(this.prefix.length)),
          etag,
          size: Number(size),
          modifiedAtMs: Date.parse(lastModified),
        });
      }
      if (maxKeys !== undefined && out.length >= maxKeys)
        return out.slice(0, maxKeys);
      if (truncated === "false") return out;
      const token = xmlText(page.NextContinuationToken);
      if (!token || tokens.has(token))
        throw new Error("Invalid continuation token");
      tokens.add(token);
      if (maxKeys !== undefined)
        query["max-keys"] = String(Math.min(maxKeys - out.length, 1000));
      delete query["start-after"];
      query["continuation-token"] = token;
    }
  }
  private async lookupViaList(
    key: string,
    signal?: AbortSignal
  ): Promise<RemoteObject | null> {
    const items = await this.list(key, { signal, maxKeys: 1 });
    return items.find((o) => o.key === key) ?? null;
  }
  private async lookup(method: string, key: string, options: Request) {
    if (!key) throw new Error("Empty object key");
    try {
      return await this.request(method, key, options);
    } catch (e) {
      if (
        e instanceof RemoteError &&
        e.status === 404 &&
        e.code !== "NoSuchBucket"
      )
        return null;
      if (isStreamClosedError(e)) {
        try {
          if ((await this.lookupViaList(key, options.signal)) === null) {
            return null;
          }
        } catch {}
      }
      throw e;
    }
  }
  async head(key: string, signal?: AbortSignal) {
    if (!key) throw new Error("Empty object key");
    // 1. Android WebView/Obsidian 1.16.2 实测缺少对象的 HEAD 404 仍 100% 触发 Stream closed（4 次重试约 2.2s），移动端维持 List 探测。
    if (this.config.mobile) return this.lookupViaList(key, signal);
    const run = () =>
      this.control.run(async () => {
        const r = await this.lookup("HEAD", key, { signal });
        return r && info(key, r);
      }, signal);
    try {
      return await run();
    } catch (e) {
      if (isStreamClosedError(e)) return this.lookupViaList(key, signal);
      throw e;
    }
  }
  async get(
    key: string,
    { signal, etag, chunk }: Options & { etag?: string; chunk?: boolean } = {}
  ) {
    const run = async () => {
      const r = await this.lookup("GET", key, {
        signal,
        headers: {
          "accept-encoding": "identity",
          ...(etag ? { "if-match": etag } : {}),
        },
      });
      if (!r) return null;
      const obj = info(key, r, r.arrayBuffer.byteLength);
      if (etag && obj.etag !== etag) throw new RemoteError(412);
      return { ...obj, body: r.arrayBuffer };
    };
    const lane = chunk
      ? this.chunks
      : CONTROL_KEY_RE.test(key)
        ? this.control
        : this.data;
    return lane.run(run, signal);
  }
  async getRange(
    key: string,
    startByte: number,
    options: RangeGetOptions = {}
  ): Promise<RangeGetResult | null> {
    if (!key) throw new Error("Empty object key");
    if (!Number.isSafeInteger(startByte) || startByte < 0)
      throw new RangeError("Invalid range start");
    const ifNoneMatch = isStrongEtag(options.ifNoneMatch)
      ? options.ifNoneMatch
      : undefined;
    const r = await this.control.run(
      () =>
        this.lookup("GET", key, {
          signal: options.signal,
          allowNotModified: ifNoneMatch !== undefined,
          headers: {
            range: `bytes=${startByte}-`,
            "accept-encoding": "identity",
            ...(ifNoneMatch ? { "if-none-match": ifNoneMatch } : {}),
          },
        }),
      options.signal
    );
    if (!r) return null;
    if (r.status === 304) {
      if (!ifNoneMatch) throw new Error("Invalid range response");
      const headers = new Headers(r.headers);
      const etag = headers.get("etag");
      if (!isStrongEtag(etag) || etag !== ifNoneMatch)
        throw new Error("Invalid 304 ETag");
      const rawNext = headers.get("x-oss-next-append-position");
      let nextAppendPosition: number | undefined;
      if (rawNext !== null) {
        const trimmed = rawNext.trim();
        if (!/^\d+$/.test(trimmed))
          throw new Error("Invalid x-oss-next-append-position");
        const parsedNext = Number(trimmed);
        if (!Number.isSafeInteger(parsedNext))
          throw new Error("Invalid x-oss-next-append-position");
        nextAppendPosition = parsedNext;
      }
      return {
        status: 304,
        bytes: new Uint8Array(0),
        etag,
        rangeStart: startByte,
        rangeEnd: startByte - 1,
        ...(nextAppendPosition !== undefined
          ? { nextAppendPosition, totalSize: nextAppendPosition }
          : {}),
      };
    }
    if (r.status !== 200 && r.status !== 206)
      throw new Error("Invalid range response");
    const headers = new Headers(r.headers);
    const etag = headers.get("etag");
    if (!etag) throw new Error("Missing ETag");
    const bytes = new Uint8Array(r.arrayBuffer);
    if (r.status === 206) {
      const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(
        headers.get("content-range") ?? ""
      );
      if (!match) throw new Error("Invalid Content-Range");
      const start = Number(match[1]);
      const end = Number(match[2]);
      const total = Number(match[3]);
      if (
        ![start, end, total].every(Number.isSafeInteger) ||
        start > end ||
        end + 1 !== total ||
        end - start + 1 !== bytes.byteLength
      )
        throw new Error("Invalid Content-Range");
      return {
        status: 206,
        bytes,
        etag,
        rangeStart: start,
        rangeEnd: end,
        totalSize: total,
      };
    }
    return {
      status: 200,
      bytes,
      etag,
      rangeStart: 0,
      rangeEnd: bytes.byteLength - 1,
      totalSize: bytes.byteLength,
    };
  }
  async appendObject(
    key: string,
    position: number,
    body: Uint8Array,
    contentType: string,
    options: Options = {}
  ): Promise<AppendResult> {
    if (!this.supportsAppendObject)
      throw new Error("AppendObject is only supported on OSS");
    if (!key) throw new Error("Empty object key");
    if (!Number.isSafeInteger(position) || position < 0)
      throw new RangeError("Invalid append position");
    const payload = body.buffer.slice(
      body.byteOffset,
      body.byteOffset + body.byteLength
    ) as ArrayBuffer;
    const r = await this.request("POST", key, {
      signal: options.signal,
      body: payload,
      query: { append: "", position: String(position) },
      headers: {
        "content-type": contentType,
        "accept-encoding": "identity",
      },
      append: true,
    });
    const headers = new Headers(r.headers);
    const etag = headers.get("etag");
    const rawNext = headers.get("x-oss-next-append-position");
    const parsedNext =
      rawNext !== null && /^\d+$/.test(rawNext) ? Number(rawNext) : undefined;
    const next =
      parsedNext !== undefined && Number.isSafeInteger(parsedNext)
        ? parsedNext
        : undefined;
    if (!etag) {
      const head = await this.head(key, options.signal);
      if (!head) throw new Error("Missing appended object");
      return { etag: head.etag, nextAppendPosition: next };
    }
    return { etag, nextAppendPosition: next };
  }
  put(
    key: string,
    body: ArrayBuffer,
    contentType: string,
    options: PutOptions = {}
  ) {
    if (!key) throw new Error("Empty object key");
    const headers: Fields = { "content-type": contentType };
    if (options.createOnly) {
      if (this.config.provider === "oss")
        headers["x-oss-forbid-overwrite"] = "true";
      else headers["if-none-match"] = "*";
    }
    if (options.ifMatch) headers["if-match"] = options.ifMatch;
    const lane = options.chunk
      ? this.chunks
      : CONTROL_KEY_RE.test(key)
        ? this.control
        : this.data;
    return lane.run(async () => {
      const r = await this.request("PUT", key, {
        signal: options.signal,
        body,
        headers,
        retryHint: options.retryHint,
      });
      return info(key, r, body.byteLength);
    }, options.signal);
  }
  async delete(key: string, signal?: AbortSignal, etag?: string) {
    if (!key) throw new Error("Empty object key");
    // 2. Android Obsidian requestUrl 会对无 content-type 的 DELETE 自动注入 application/x-www-form-urlencoded，导致 OSS V4 签名不匹配。
    await this.request("DELETE", key, {
      signal,
      headers: {
        ...(etag ? { "if-match": etag } : {}),
        ...(this.config.provider === "oss"
          ? { "content-type": "application/octet-stream" }
          : {}),
      },
    });
  }
  async deleteMany(keys: string[], signal?: AbortSignal) {
    for (let i = 0; i < keys.length; i += 500) {
      const entries = keys.slice(i, i + 500).map((key) => {
        if (!key) throw new Error("Empty object key");
        const path = (this.prefix + validPath(key))
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;");
        return `<Object><Key>${path}</Key></Object>`;
      });
      const bytes = utf8(
        `<Delete><Quiet>false</Quiet>${entries.join("")}</Delete>`
      );
      const result = xml(
        await this.request("POST", "", {
          query: { delete: "" },
          headers: {
            "content-type": "application/xml",
            "content-md5": base64(md5(bytes)),
          },
          body: bytes.buffer,
          signal,
        })
      );
      const deleted = result.DeleteResult;
      if (
        !isRecord(deleted) ||
        deleted.Error ||
        !Array.isArray(deleted.Deleted)
      )
        throw new Error("Batch delete incomplete");
      const confirmed = new Set(
        deleted.Deleted.map((item) =>
          isRecord(item) ? xmlText(item.Key) : undefined
        )
      );
      if (
        keys
          .slice(i, i + 500)
          .some((key) => !confirmed.has(this.prefix + validPath(key)))
      )
        throw new Error("Batch delete incomplete");
    }
  }
}
