import { CHUNK_SIZE } from "../core/schema";
import { decode, utf8 } from "../crypto/bytes";
import { base64 } from "../crypto/keys";
import { Lane } from "./lane";
import type { Transport } from "./s3-store";
import { type Config, validPath } from "./sign";
import {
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

const encode = (path: string) =>
  validPath(path).split("/").map(encodeURIComponent).join("/");
const quote = (etag: string | null) =>
  etag && !etag.includes('"') ? `"${etag}"` : etag;
function info(
  key: string,
  etag: string | null,
  length: string | null,
  date: string | null
): RemoteObject {
  const size = Number(length),
    modifiedAtMs = Date.parse(date ?? "");
  if (
    !etag ||
    etag.startsWith("W/") ||
    !length ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    !Number.isFinite(modifiedAtMs)
  )
    throw new Error("WebDAV 缺少有效的 ETag、长度或修改时间");
  return {
    key,
    etag: quote(etag) ?? etag,
    size,
    modifiedAtMs,
  };
}
function objectKey(key: string) {
  if (!key || key.endsWith("/") || key.includes("//"))
    throw new Error("Invalid WebDAV key");
  return validPath(key);
}
export class WebDavStore implements RemoteStore {
  private readonly small = new Lane(16);
  private readonly chunks: Lane;
  private base: string;
  private root: string;
  private auth: string;
  constructor(
    config: Pick<
      Config,
      "endpoint" | "root" | "accessKeyId" | "secretAccessKey"
    > & { mobile?: boolean },
    private send: Transport
  ) {
    this.chunks = new Lane(config.mobile ? 2 : 4);
    const url = new URL(config.endpoint);
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !(
        url.protocol === "https:" ||
        (url.protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
      )
    )
      throw new Error("WebDAV 请使用 HTTPS 地址，凭据单独填写");
    if (config.accessKeyId.includes(":"))
      throw new Error("Invalid WebDAV username");
    this.base = `${url.href.replace(/\/+$/, "")}/`;
    const root = validPath(config.root ?? "").replace(/\/+$/, "");
    this.root = root ? `${objectKey(root)}/` : "";
    this.auth =
      "Basic " +
      base64(utf8(`${config.accessKeyId}:${config.secretAccessKey}`));
  }
  private request(
    method: string,
    path: string,
    signal?: AbortSignal,
    headers: Record<string, string> = {},
    body?: ArrayBuffer
  ) {
    return retry(
      async () => {
        const r = await withTimeout(
          () =>
            this.send({
              url: this.base + encode(path),
              method,
              headers: {
                authorization: this.auth,
                "cache-control": "no-cache",
                ...headers,
              },
              body,
              throw: false,
            }),
          undefined,
          signal
        );
        checkAbort(signal);
        if (r.status === 404) return null;
        if (method === "MKCOL" && r.status === 405) return r;
        if (
          r.status < 200 ||
          r.status >= 300 ||
          (r.status === 207 && method !== "PROPFIND")
        ) {
          const errorHeaders = Object.fromEntries(
            new Headers(r.headers).entries()
          );
          throw new RemoteError(r.status, "", errorHeaders);
        }
        return r;
      },
      signal,
      200,
      requestRetryPolicy(method, path.slice(this.root.length))
    );
  }
  async list(
    prefix: string,
    {
      signal,
      startAfter = "",
      maxKeys,
    }: Options & { startAfter?: string; maxKeys?: number } = {}
  ) {
    validPath(prefix);
    const todo = [prefix.slice(0, prefix.lastIndexOf("/") + 1)];
    const out: RemoteObject[] = [];
    const visited = new Set<string>();
    while (todo.length) {
      const dir = todo.pop() ?? "";
      const path = this.root + dir;
      const url = this.base + encode(path);
      const response = await this.small.run(
        () =>
          this.request(
            "PROPFIND",
            path,
            signal,
            { depth: "1", "content-type": "application/xml" },
            utf8(
              '<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getetag/><d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>'
            ).buffer
          ),
        signal
      );
      if (!response) {
        if (dir === prefix.slice(0, prefix.lastIndexOf("/") + 1)) return [];
        throw new Error("WebDAV directory disappeared");
      }
      const body = decode(new Uint8Array(response.arrayBuffer));
      if (response.status !== 207) throw new Error("Invalid WebDAV response");
      let parsed: unknown;
      try {
        parsed = parseXml(body, {
          removeNSPrefix: true,
          parseTagValue: false,
          isArray: (k) => k === "response" || k === "propstat",
        });
      } catch {
        throw new Error("Invalid WebDAV response");
      }
      const multistatus = isRecord(parsed) ? parsed.multistatus : undefined;
      const entries = isRecord(multistatus) ? multistatus.response : undefined;
      if (!Array.isArray(entries)) throw new Error("Missing WebDAV responses");
      const parent = decodeURIComponent(new URL(url).pathname);
      let self = false;
      for (const rawItem of entries) {
        if (!isRecord(rawItem)) throw new Error("Invalid WebDAV response");
        const itemHref = xmlText(rawItem.href);
        if (!itemHref) throw new Error("Invalid WebDAV href");
        const href = new URL(itemHref, url);
        const name = decodeURIComponent(href.pathname).replace(/\/$/, "");
        if (
          href.origin !== new URL(url).origin ||
          href.search ||
          href.hash ||
          /%2f/i.test(href.pathname)
        )
          throw new Error("Invalid WebDAV path");
        const props: Record<string, unknown> = {};
        const stats = Array.isArray(rawItem.propstat) ? rawItem.propstat : [];
        for (const rawStat of stats) {
          if (!isRecord(rawStat)) throw new Error("Invalid WebDAV response");
          const status = xmlText(rawStat.status);
          if (status && /\s200\b/.test(status) && isRecord(rawStat.prop))
            for (const [propKey, propValue] of Object.entries(rawStat.prop))
              props[propKey] = propValue;
        }
        if (props.resourcetype === undefined)
          throw new Error("Missing WebDAV resource type");
        const collection =
          typeof props.resourcetype === "object" && props.resourcetype !== null
            ? "collection" in props.resourcetype
            : false;
        if (name === parent.slice(0, -1) && collection) {
          self = true;
          continue;
        }
        const part = name.slice(parent.length);
        if (!name.startsWith(parent) || part.includes("/") || !part)
          throw new Error("Unexpected WebDAV child");
        const key = objectKey(dir + part);
        if (visited.has(key)) throw new Error("Duplicate WebDAV entry");
        visited.add(key);
        if (!key.startsWith(prefix)) continue;
        if (collection) todo.push(`${key}/`);
        else if (key > startAfter)
          out.push(
            info(
              key,
              xmlText(props.getetag) ?? null,
              xmlText(props.getcontentlength) ?? null,
              xmlText(props.getlastmodified) ?? null
            )
          );
      }
      if (!self) throw new Error("Incomplete WebDAV listing");
      if (maxKeys !== undefined && out.length >= maxKeys)
        return out.slice(0, maxKeys);
    }
    return out.sort((a, b) => (a.key < b.key ? -1 : 1));
  }
  private async headRaw(key: string, signal?: AbortSignal) {
    const r = await this.request("HEAD", this.root + objectKey(key), signal);
    if (!r) return null;
    const h = new Headers(r.headers);
    return info(
      key,
      h.get("etag"),
      h.get("content-length"),
      h.get("last-modified")
    );
  }
  async head(key: string, signal?: AbortSignal) {
    return this.small.run(() => this.headRaw(key, signal), signal);
  }
  async get(key: string, { signal, etag }: Options & { etag?: string } = {}) {
    return this.small.run(async () => {
      const r = await this.request(
        "GET",
        this.root + objectKey(key),
        signal,
        etag ? { "if-match": etag } : {}
      );
      if (!r) return null;
      const h = new Headers(r.headers);
      if (etag && etag !== quote(h.get("etag"))) throw new RemoteError(412);
      return {
        ...info(
          key,
          h.get("etag"),
          String(r.arrayBuffer.byteLength),
          h.get("last-modified")
        ),
        body: r.arrayBuffer,
      };
    }, signal);
  }
  async put(
    key: string,
    body: ArrayBuffer,
    contentType: string,
    { signal, createOnly, ifMatch, chunk }: PutOptions = {}
  ) {
    if (body.byteLength > CHUNK_SIZE + 34)
      throw new RangeError("Payload too large");
    const path = this.root + objectKey(key);
    const write = () =>
      this.request(
        "PUT",
        path,
        signal,
        {
          "content-type": contentType,
          ...(createOnly ? { "if-none-match": "*" } : {}),
          ...(ifMatch ? { "if-match": ifMatch } : {}),
        },
        body
      );
    return (chunk ? this.chunks : this.small).run(async () => {
      let result: Awaited<ReturnType<typeof write>> = null;
      try {
        result = await write();
      } catch (e) {
        if (!(e instanceof RemoteError && e.status === 409)) throw e;
      }
      if (!result) {
        let dir = "";
        for (const part of path.split("/").slice(0, -1)) {
          dir += `${part}/`;
          if (!(await this.request("MKCOL", dir, signal)))
            throw new RemoteError(404);
        }
        result = await write();
      }
      if (!result) throw new RemoteError(404);
      const meta = await this.headRaw(key, signal);
      if (!meta || meta.size !== body.byteLength)
        throw new Error("WebDAV write unconfirmed");
      return meta;
    }, signal);
  }
  async delete(key: string, signal?: AbortSignal, etag?: string) {
    await this.small.run(
      () =>
        this.request(
          "DELETE",
          this.root + objectKey(key),
          signal,
          etag ? { "if-match": etag } : {}
        ),
      signal
    );
  }
}
