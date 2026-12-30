import { md5 } from "@noble/hashes/legacy.js";
import type { RequestUrlParam, RequestUrlResponse } from "obsidian";
import { CHUNK_SIZE } from "../core/schema";
import { decode, sha256, utf8 } from "../crypto/bytes";
import { base64 } from "../crypto/keys";
import { Lane } from "./lane";
import { type Config, sign, validPath } from "./sign";
import {
  type BucketVersioning,
  checkAbort,
  type Options,
  type PutOptions,
  RemoteError,
  type RemoteObject,
  type RemoteStore,
  requestRetryPolicy,
  retry,
  withTimeout,
} from "./store";
import { isRecord, parseXml, xmlText } from "./xml";

type Response = Pick<RequestUrlResponse, "status" | "headers" | "arrayBuffer">;
export type Transport = (req: RequestUrlParam) => Promise<Response>;
type Fields = Record<string, string>;
type Request = Options & {
  query?: Fields;
  headers?: Fields;
  body?: ArrayBuffer;
};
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
export class S3Store implements RemoteStore {
  async bucketVersioning(
    signal?: AbortSignal
  ): Promise<BucketVersioning | undefined> {
    if (this.config.provider !== "oss") return;
    try {
      const response = await this.request("GET", "", {
        query: { versioning: "" },
        headers: { "cache-control": "no-cache" },
        signal,
      });
      const root = xml(response).VersioningConfiguration;
      if (!isRecord(root))
        return typeof root === "string" && !root.trim()
          ? "disabled"
          : "unknown";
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
        return "unknown";
      if (!("Status" in root))
        return Object.keys(root).length ? "unknown" : "disabled";
      const status = xmlText(root.Status)?.trim();
      return status === "Enabled"
        ? "enabled"
        : status === "Suspended"
          ? "suspended"
          : "unknown";
    } catch {
      checkAbort(signal);
      return "unknown";
    }
  }
  get supportsPutIfMatch() {
    return this.config.provider !== "oss";
  }
  private readonly small = new Lane(16);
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
      /^wugan\/(heads\/|snapshots\/|gc\/|retired\/|vault\.json$)/.test(key) ||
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
              () => this.send({ ...signed, method, body, throw: false }),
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
          if (status >= 200 && status < 300) return response;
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
          throw new RemoteError(status, code);
        }
      },
      signal,
      200,
      requestRetryPolicy(method, key, this.config.provider === "oss")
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
        await this.request("GET", "", { query, signal })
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
      throw e;
    }
  }
  async head(key: string, signal?: AbortSignal) {
    const r = await this.lookup("HEAD", key, { signal });
    return r && info(key, r);
  }
  async get(key: string, { signal, etag }: Options & { etag?: string } = {}) {
    const r = await this.lookup("GET", key, {
      signal,
      headers: etag ? { "if-match": etag } : {},
    });
    if (!r) return null;
    const obj = info(key, r, r.arrayBuffer.byteLength);
    if (etag && obj.etag !== etag) throw new RemoteError(412);
    return { ...obj, body: r.arrayBuffer };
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
    return (options.chunk ? this.chunks : this.small).run(async () => {
      const r = await this.request("PUT", key, {
        signal: options.signal,
        body,
        headers,
      });
      return info(key, r, body.byteLength);
    }, options.signal);
  }
  async delete(key: string, signal?: AbortSignal, etag?: string) {
    if (!key) throw new Error("Empty object key");
    await this.request("DELETE", key, {
      signal,
      headers: etag ? { "if-match": etag } : {},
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
