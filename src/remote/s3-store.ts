import { md5 } from "@noble/hashes/legacy.js";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import type { RequestUrlParam, RequestUrlResponse } from "obsidian";
import { CHUNK_SIZE } from "../core/schema";
import { decode, sha256, utf8 } from "../crypto/bytes";
import { base64 } from "../crypto/keys";
import { Lane } from "./lane";
import { type Config, sign, validPath } from "./sign";
import {
  checkAbort,
  type Options,
  type PutOptions,
  RemoteError,
  type RemoteObject,
  type RemoteStore,
  retry,
} from "./store";

type Response = Pick<RequestUrlResponse, "status" | "headers" | "arrayBuffer">;
export type Transport = (req: RequestUrlParam) => Promise<Response>;
type Fields = Record<string, string>;
type Request = Options & {
  query?: Fields;
  headers?: Fields;
  body?: ArrayBuffer;
};
function xml(response: Response) {
  const text = decode(new Uint8Array(response.arrayBuffer));
  if (/<!DOCTYPE/i.test(text) || XMLValidator.validate(text) !== true)
    throw new Error("Invalid XML response");
  return new XMLParser({
    parseTagValue: false,
    trimValues: false,
    isArray: (k) => k === "Contents",
  }).parse(text);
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
      /^wugan\/(heads\/|snapshots\/|vault\.json$)/.test(key) ||
      query.prefix?.startsWith(`${this.prefix}wugan/heads/`)
    )
      headers["cache-control"] = "no-cache";
    return retry(async () => {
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
          response = await this.send({ ...signed, method, body, throw: false });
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
    }, signal);
  }
  async list(
    prefix: string,
    { signal, startAfter }: Options & { startAfter?: string } = {}
  ) {
    const query: Fields = {
      "list-type": "2",
      prefix: this.prefix + validPath(prefix),
    };
    if (startAfter) query["start-after"] = this.prefix + validPath(startAfter);
    const out: RemoteObject[] = [];
    const tokens = new Set<string>();
    for (;;) {
      const page = xml(
        await this.request("GET", "", { query, signal })
      ).ListBucketResult;
      if (!page || !["true", "false"].includes(page.IsTruncated))
        throw new Error("Invalid list response");
      for (const obj of page.Contents ?? []) {
        if (
          !obj.Key?.startsWith(query.prefix) ||
          !obj.ETag ||
          !Number.isSafeInteger(Number(obj.Size)) ||
          !Number.isFinite(Date.parse(obj.LastModified))
        )
          throw new Error("Invalid list entry");
        out.push({
          key: validPath(obj.Key.slice(this.prefix.length)),
          etag: obj.ETag,
          size: Number(obj.Size),
          modifiedAtMs: Date.parse(obj.LastModified),
        });
      }
      if (page.IsTruncated === "false") return out;
      const token = page.NextContinuationToken;
      if (!token || tokens.has(token))
        throw new Error("Invalid continuation token");
      tokens.add(token);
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
    return (
      r && { ...info(key, r, r.arrayBuffer.byteLength), body: r.arrayBuffer }
    );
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
      if (!result.DeleteResult || result.DeleteResult.Error)
        throw new Error("Batch delete incomplete");
    }
  }
}
