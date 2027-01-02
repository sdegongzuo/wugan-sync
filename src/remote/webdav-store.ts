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
  private readonly listConcurrency: number;
  private readonly listLane: Lane;
  private readonly knownDirs = new Set<string>();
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
    this.listConcurrency = config.mobile ? 2 : 4;
    this.listLane = new Lane(this.listConcurrency);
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
  private async listDir(
    dir: string,
    rootDir: string,
    prefix: string,
    startAfter: string,
    signal: AbortSignal,
    visited: Set<string>,
    out: RemoteObject[]
  ): Promise<string[]> {
    const path = this.root + dir;
    const url = this.base + encode(path);
    const response = await this.listLane.run(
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
      if (dir === rootDir) return [];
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
    const subdirs: string[] = [];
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
      if (collection) subdirs.push(`${key}/`);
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
    return subdirs;
  }
  async list(
    prefix: string,
    {
      signal,
      startAfter = "",
      maxKeys,
      unordered = false,
    }: Options & {
      startAfter?: string;
      maxKeys?: number;
      unordered?: boolean;
    } = {}
  ) {
    validPath(prefix);
    checkAbort(signal);
    if (
      maxKeys !== undefined &&
      (!Number.isSafeInteger(maxKeys) || maxKeys < 1)
    ) {
      throw new RangeError("Invalid maxKeys");
    }
    const rootDir = prefix.slice(0, prefix.lastIndexOf("/") + 1);
    const todo: string[] = [rootDir];
    const out: RemoteObject[] = [];
    const visited = new Set<string>();
    const localAbort = new AbortController();
    const onExternalAbort = () => localAbort.abort();
    signal?.addEventListener("abort", onExternalAbort, { once: true });

    let hasError = false;
    let firstError: unknown;
    let earlyStop = false;
    const inFlight = new Set<Promise<void>>();

    const insertTodoSorted = (dir: string) => {
      // 8 startAfter 下界剪枝：非 startAfter 前缀且字典序小于 startAfter 的子树不可能产生 > startAfter 的 key
      if (startAfter && !startAfter.startsWith(dir) && dir < startAfter) return;
      if (
        maxKeys !== undefined &&
        !unordered &&
        out.length >= maxKeys &&
        dir > out[maxKeys - 1].key
      ) {
        return;
      }
      let lo = 0;
      let hi = todo.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (todo[mid] < dir) lo = mid + 1;
        else hi = mid;
      }
      todo.splice(lo, 0, dir);
    };

    const acceptObject = (item: RemoteObject) => {
      if (maxKeys === undefined) {
        out.push(item);
        return;
      }
      if (unordered) {
        if (out.length < maxKeys) out.push(item);
        if (out.length >= maxKeys && !earlyStop) {
          earlyStop = true;
          todo.length = 0;
          localAbort.abort();
        }
        return;
      }
      // 9 有界候选集合（内存严格 <= maxKeys）：仅保留当前字典序最小的 maxKeys 个对象
      if (out.length >= maxKeys && item.key >= out[maxKeys - 1].key) return;
      let lo = 0;
      let hi = out.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (out[mid].key < item.key) lo = mid + 1;
        else hi = mid;
      }
      out.splice(lo, 0, item);
      if (out.length > maxKeys) out.pop();
    };

    const pruneTodoByCutoff = () => {
      if (maxKeys === undefined || unordered || out.length < maxKeys) return;
      const cutoff = out[maxKeys - 1].key;
      while (todo.length > 0 && todo[todo.length - 1] > cutoff) {
        todo.pop();
      }
    };

    // 7 独立有界 listLane 并发遍历（保持 Depth:1）；存在性探测早停，有序分页按字典序剪枝并限制候选内存 <= maxKeys
    try {
      while (
        !hasError &&
        !earlyStop &&
        (todo.length > 0 || inFlight.size > 0)
      ) {
        pruneTodoByCutoff();
        while (
          !hasError &&
          !earlyStop &&
          todo.length > 0 &&
          inFlight.size < this.listConcurrency
        ) {
          if (
            maxKeys !== undefined &&
            !unordered &&
            out.length >= maxKeys &&
            todo[0] > out[maxKeys - 1].key
          ) {
            todo.length = 0;
            break;
          }
          const dir = todo.shift() ?? "";
          const dirOut: RemoteObject[] = [];
          let p: Promise<void>;
          p = this.listDir(
            dir,
            rootDir,
            prefix,
            startAfter,
            localAbort.signal,
            visited,
            dirOut
          )
            .then((subdirs) => {
              if (hasError || earlyStop) return;
              for (const item of dirOut) {
                acceptObject(item);
                if (earlyStop) break;
              }
              if (earlyStop) return;
              pruneTodoByCutoff();
              for (const sub of subdirs) insertTodoSorted(sub);
            })
            .catch((err) => {
              if (earlyStop && !signal?.aborted) return;
              if (!hasError) {
                hasError = true;
                firstError = err;
                localAbort.abort();
              }
            })
            .finally(() => {
              inFlight.delete(p);
            });
          inFlight.add(p);
        }
        if (inFlight.size > 0) await Promise.race(inFlight);
      }
      if (inFlight.size > 0) await Promise.allSettled(inFlight);
      if (signal?.aborted) checkAbort(signal);
      if (hasError) throw firstError;
      if (maxKeys === undefined) {
        out.sort((a, b) => (a.key < b.key ? -1 : 1));
        return out;
      }
      return out.slice(0, maxKeys);
    } finally {
      signal?.removeEventListener("abort", onExternalAbort);
    }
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
  async get(
    key: string,
    { signal, etag, chunk }: Options & { etag?: string; chunk?: boolean } = {}
  ) {
    return (chunk ? this.chunks : this.small).run(async () => {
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
  // 8 会话级 MKCOL 缓存：遇外部删除(409/404/403)时清空缓存并从首段逐级回退一次
  private async ensureDirs(path: string, signal?: AbortSignal) {
    const dirs: string[] = [];
    let cur = "";
    for (const part of path.split("/").slice(0, -1)) {
      cur += `${part}/`;
      dirs.push(cur);
    }
    const createAll = async (skipKnown: boolean) => {
      for (const dir of dirs) {
        if (skipKnown && this.knownDirs.has(dir)) continue;
        if (!(await this.request("MKCOL", dir, signal)))
          throw new RemoteError(404);
        this.knownDirs.add(dir);
      }
    };
    const hasCached = dirs.some((d) => this.knownDirs.has(d));
    try {
      await createAll(hasCached);
    } catch (e) {
      if (
        hasCached &&
        e instanceof RemoteError &&
        (e.status === 409 || e.status === 404 || e.status === 403)
      ) {
        this.knownDirs.clear();
        await createAll(false);
        return;
      }
      throw e;
    }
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
        await this.ensureDirs(path, signal);
        try {
          result = await write();
        } catch (e) {
          if (e instanceof RemoteError && e.status === 409) {
            this.knownDirs.clear();
          }
          throw e;
        }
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
