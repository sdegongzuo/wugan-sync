import { createHash, createHmac } from "node:crypto";
import { createServer } from "node:http";

function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

function md5Hex(data) {
  return createHash("md5").update(data).digest("hex");
}

function md5Base64(data) {
  return createHash("md5").update(data).digest("base64");
}

function hmac(key, data) {
  return createHmac("sha256", key).update(data).digest();
}

function escapeXml(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function unescapeXml(text) {
  return text
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}

function encodeRfc3986(value) {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

function verifySigV4(req, url, body, cfg) {
  const auth = req.headers.authorization;
  if (typeof auth !== "string") return false;
  const match =
    /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request,\s*SignedHeaders=([^,]+),\s*Signature=([0-9a-f]{64})$/.exec(
      auth.trim()
    );
  if (!match) return false;
  const [, keyId, day, region, signedHeaderList, signature] = match;
  if (keyId !== cfg.accessKeyId || region !== cfg.region) return false;
  const amzDate = req.headers["x-amz-date"];
  const payloadHash = req.headers["x-amz-content-sha256"];
  if (typeof amzDate !== "string" || typeof payloadHash !== "string")
    return false;
  if (payloadHash !== "UNSIGNED-PAYLOAD" && payloadHash !== sha256Hex(body))
    return false;
  const headerNames = signedHeaderList.split(";").filter(Boolean);
  const canonicalHeaders = headerNames
    .map((name) => {
      const raw = req.headers[name];
      const value = Array.isArray(raw) ? raw.join(",") : (raw ?? "");
      return `${name}:${value.trim().replace(/\s+/g, " ")}\n`;
    })
    .join("");
  const queryEntries = [...url.searchParams.entries()].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  );
  const canonicalQuery = queryEntries
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join("&");
  const canonicalRequest = [
    req.method ?? "GET",
    url.pathname,
    canonicalQuery,
    canonicalHeaders,
    signedHeaderList,
    payloadHash,
  ].join("\n");
  const scope = `${day}/${region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join("\n");
  const kDate = hmac(Buffer.from(`AWS4${cfg.secretAccessKey}`), day);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  const expected = hmac(kSigning, stringToSign).toString("hex");
  return expected === signature;
}

function normalizeEtag(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (trimmed === "*") return "*";
  return trimmed.includes('"') ? trimmed : `"${trimmed}"`;
}

function sendXml(res, status, xml, extraHeaders = {}) {
  const buf = Buffer.from(xml, "utf8");
  res.writeHead(status, {
    "content-type": "application/xml; charset=utf-8",
    "content-length": String(buf.byteLength),
    ...extraHeaders,
  });
  res.end(buf);
}

export async function startLocalS3Server(options = {}) {
  const cfg = {
    bucket: options.bucket ?? "wugan-e2e",
    region: options.region ?? "us-east-1",
    accessKeyId: options.accessKeyId ?? "test-access-key",
    secretAccessKey: options.secretAccessKey ?? "test-secret-key",
    rejectCreateOnly: options.rejectCreateOnly ?? false,
    maxKeys: options.maxKeys ?? 50,
  };
  const objects = new Map();
  const requests = [];

  const server = createServer(async (req, res) => {
    try {
      const host = req.headers.host ?? "127.0.0.1";
      const url = new URL(req.url ?? "/", `http://${host}`);
      const body = await readBody(req);
      const method = req.method ?? "GET";
      requests.push({
        method,
        path: url.pathname,
        query: url.search,
        headers: { ...req.headers },
      });

      if (!verifySigV4(req, url, body, cfg)) {
        sendXml(
          res,
          403,
          "<Error><Code>SignatureDoesNotMatch</Code><Message>Invalid signature</Message></Error>"
        );
        return;
      }

      const rawSegments = url.pathname.split("/").slice(1);
      const bucket = decodeURIComponent(rawSegments[0] ?? "");
      if (bucket !== cfg.bucket) {
        sendXml(
          res,
          404,
          "<Error><Code>NoSuchBucket</Code><Message>No such bucket</Message></Error>"
        );
        return;
      }
      const key = rawSegments.slice(1).map(decodeURIComponent).join("/");

      if (
        method === "GET" &&
        !key &&
        url.searchParams.get("list-type") === "2"
      ) {
        const prefix = url.searchParams.get("prefix") ?? "";
        const startAfter = url.searchParams.get("start-after") ?? "";
        const token = url.searchParams.get("continuation-token") ?? "";
        const cursor = token || startAfter;
        const matched = [...objects.entries()]
          .filter(([k]) => k.startsWith(prefix) && (!cursor || k > cursor))
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        const page = matched.slice(0, cfg.maxKeys);
        const truncated = matched.length > cfg.maxKeys;
        const nextToken = truncated ? page[page.length - 1][0] : "";
        const contents = page
          .map(
            ([k, entry]) =>
              `<Contents><Key>${escapeXml(k)}</Key><LastModified>${entry.lastModifiedIso}</LastModified><ETag>${escapeXml(entry.etag)}</ETag><Size>${entry.body.byteLength}</Size></Contents>`
          )
          .join("");
        const tokenXml = truncated
          ? `<NextContinuationToken>${escapeXml(nextToken)}</NextContinuationToken>`
          : "";
        sendXml(
          res,
          200,
          `<ListBucketResult><Name>${escapeXml(cfg.bucket)}</Name><IsTruncated>${truncated ? "true" : "false"}</IsTruncated>${tokenXml}${contents}</ListBucketResult>`
        );
        return;
      }

      if (method === "POST" && !key && url.searchParams.has("delete")) {
        const expectedMd5 = md5Base64(body);
        if (req.headers["content-md5"] !== expectedMd5) {
          sendXml(
            res,
            400,
            "<Error><Code>BadDigest</Code><Message>Content-MD5 mismatch</Message></Error>"
          );
          return;
        }
        const text = body.toString("utf8");
        const deleted = [];
        for (const match of text.matchAll(/<Key>([\s\S]*?)<\/Key>/g)) {
          const target = unescapeXml(match[1]);
          objects.delete(target);
          deleted.push(`<Deleted><Key>${escapeXml(target)}</Key></Deleted>`);
        }
        sendXml(res, 200, `<DeleteResult>${deleted.join("")}</DeleteResult>`);
        return;
      }

      if (!key) {
        sendXml(
          res,
          400,
          "<Error><Code>InvalidRequest</Code><Message>Missing object key</Message></Error>"
        );
        return;
      }

      if (method === "HEAD") {
        const entry = objects.get(key);
        if (!entry) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          etag: entry.etag,
          "content-length": String(entry.body.byteLength),
          "content-type": entry.contentType,
          "last-modified": entry.lastModified,
        });
        res.end();
        return;
      }

      if (method === "GET") {
        const entry = objects.get(key);
        if (!entry) {
          sendXml(
            res,
            404,
            "<Error><Code>NoSuchKey</Code><Message>No such key</Message></Error>"
          );
          return;
        }
        const ifMatch = req.headers["if-match"];
        if (ifMatch && normalizeEtag(ifMatch) !== entry.etag) {
          sendXml(
            res,
            412,
            "<Error><Code>PreconditionFailed</Code><Message>ETag mismatch</Message></Error>"
          );
          return;
        }
        res.writeHead(200, {
          etag: entry.etag,
          "content-length": String(entry.body.byteLength),
          "content-type": entry.contentType,
          "last-modified": entry.lastModified,
        });
        res.end(entry.body);
        return;
      }

      if (method === "PUT") {
        const ifNoneMatch = req.headers["if-none-match"];
        if (ifNoneMatch === "*") {
          if (cfg.rejectCreateOnly) {
            sendXml(
              res,
              501,
              "<Error><Code>NotImplemented</Code><Message>Conditional create not supported</Message></Error>"
            );
            return;
          }
          if (objects.has(key)) {
            sendXml(
              res,
              412,
              "<Error><Code>PreconditionFailed</Code><Message>Object exists</Message></Error>"
            );
            return;
          }
        }
        const ifMatch = req.headers["if-match"];
        if (ifMatch) {
          const existing = objects.get(key);
          if (!existing || normalizeEtag(ifMatch) !== existing.etag) {
            sendXml(
              res,
              412,
              "<Error><Code>PreconditionFailed</Code><Message>ETag mismatch</Message></Error>"
            );
            return;
          }
        }
        const now = new Date();
        const etag = `"${md5Hex(body)}"`;
        const entry = {
          body: Buffer.from(body),
          etag,
          contentType:
            typeof req.headers["content-type"] === "string"
              ? req.headers["content-type"]
              : "application/octet-stream",
          lastModified: now.toUTCString(),
          lastModifiedIso: now.toISOString(),
        };
        objects.set(key, entry);
        res.writeHead(200, {
          etag: entry.etag,
          "last-modified": entry.lastModified,
          "content-length": "0",
        });
        res.end();
        return;
      }

      if (method === "DELETE") {
        const ifMatch = req.headers["if-match"];
        if (ifMatch) {
          const existing = objects.get(key);
          if (!existing || normalizeEtag(ifMatch) !== existing.etag) {
            sendXml(
              res,
              412,
              "<Error><Code>PreconditionFailed</Code><Message>ETag mismatch</Message></Error>"
            );
            return;
          }
        }
        objects.delete(key);
        res.writeHead(204);
        res.end();
        return;
      }

      sendXml(
        res,
        405,
        "<Error><Code>MethodNotAllowed</Code><Message>Method not allowed</Message></Error>"
      );
    } catch (err) {
      sendXml(
        res,
        500,
        `<Error><Code>InternalError</Code><Message>${escapeXml(err instanceof Error ? err.message : String(err))}</Message></Error>`
      );
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  return {
    endpoint: `http://127.0.0.1:${port}`,
    port,
    bucket: cfg.bucket,
    region: cfg.region,
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    objects,
    requests,
    close: () =>
      new Promise((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function encodeDavPath(relPath, isDir) {
  if (!relPath) return "/";
  const encoded = relPath
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
  return isDir ? `/${encoded}/` : `/${encoded}`;
}

function parentDir(relPath) {
  const idx = relPath.lastIndexOf("/");
  return idx < 0 ? "" : relPath.slice(0, idx);
}

export async function startLocalWebDavServer(options = {}) {
  const username = options.username ?? "wugan-user";
  const password = options.password ?? "wugan-pass";
  const rejectCreateOnly = options.rejectCreateOnly ?? false;
  const expectedAuth = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
  const dirs = new Set([""]);
  const files = new Map();
  const requests = [];

  const server = createServer(async (req, res) => {
    try {
      const host = req.headers.host ?? "127.0.0.1";
      const url = new URL(req.url ?? "/", `http://${host}`);
      const body = await readBody(req);
      const method = req.method ?? "GET";
      requests.push({
        method,
        path: url.pathname,
        headers: { ...req.headers },
      });

      if (req.headers.authorization !== expectedAuth) {
        res.writeHead(401, { "www-authenticate": 'Basic realm="wugan-dav"' });
        res.end();
        return;
      }

      const rawPath = url.pathname.replace(/^\/+|\/+$/g, "");
      const relPath = rawPath
        ? rawPath.split("/").map(decodeURIComponent).join("/")
        : "";

      if (method === "MKCOL") {
        if (!relPath || dirs.has(relPath) || files.has(relPath)) {
          res.writeHead(405);
          res.end();
          return;
        }
        if (!dirs.has(parentDir(relPath))) {
          res.writeHead(409);
          res.end();
          return;
        }
        dirs.add(relPath);
        res.writeHead(201);
        res.end();
        return;
      }

      if (method === "PROPFIND") {
        if (!dirs.has(relPath)) {
          res.writeHead(404);
          res.end();
          return;
        }
        const responses = [
          `<d:response><d:href>${escapeXml(encodeDavPath(relPath, true))}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`,
        ];
        const prefix = relPath ? `${relPath}/` : "";
        for (const dir of dirs) {
          if (!dir.startsWith(prefix)) continue;
          const rest = dir.slice(prefix.length);
          if (!rest || rest.includes("/")) continue;
          responses.push(
            `<d:response><d:href>${escapeXml(encodeDavPath(dir, true))}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
          );
        }
        for (const [key, entry] of files) {
          if (!key.startsWith(prefix)) continue;
          const rest = key.slice(prefix.length);
          if (!rest || rest.includes("/")) continue;
          responses.push(
            `<d:response><d:href>${escapeXml(encodeDavPath(key, false))}</d:href><d:propstat><d:prop><d:resourcetype/><d:getetag>${escapeXml(entry.etag)}</d:getetag><d:getcontentlength>${entry.body.byteLength}</d:getcontentlength><d:getlastmodified>${escapeXml(entry.lastModified)}</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
          );
        }
        sendXml(
          res,
          207,
          `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${responses.join("")}</d:multistatus>`
        );
        return;
      }

      if (method === "HEAD") {
        const entry = files.get(relPath);
        if (!entry) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          etag: entry.etag,
          "content-length": String(entry.body.byteLength),
          "content-type": entry.contentType,
          "last-modified": entry.lastModified,
        });
        res.end();
        return;
      }

      if (method === "GET") {
        const entry = files.get(relPath);
        if (!entry) {
          res.writeHead(404);
          res.end();
          return;
        }
        const ifMatch = req.headers["if-match"];
        if (ifMatch && normalizeEtag(ifMatch) !== entry.etag) {
          res.writeHead(412);
          res.end();
          return;
        }
        res.writeHead(200, {
          etag: entry.etag,
          "content-length": String(entry.body.byteLength),
          "content-type": entry.contentType,
          "last-modified": entry.lastModified,
        });
        res.end(entry.body);
        return;
      }

      if (method === "PUT") {
        if (!relPath || dirs.has(relPath)) {
          res.writeHead(405);
          res.end();
          return;
        }
        if (!dirs.has(parentDir(relPath))) {
          res.writeHead(409);
          res.end();
          return;
        }
        if (req.headers["if-none-match"] === "*") {
          if (rejectCreateOnly) {
            res.writeHead(501);
            res.end();
            return;
          }
          if (files.has(relPath)) {
            res.writeHead(412);
            res.end();
            return;
          }
        }
        const ifMatch = req.headers["if-match"];
        if (ifMatch) {
          const existing = files.get(relPath);
          if (!existing || normalizeEtag(ifMatch) !== existing.etag) {
            res.writeHead(412);
            res.end();
            return;
          }
        }
        const existed = files.has(relPath);
        const now = new Date();
        const entry = {
          body: Buffer.from(body),
          etag: `"${md5Hex(body)}"`,
          contentType:
            typeof req.headers["content-type"] === "string"
              ? req.headers["content-type"]
              : "application/octet-stream",
          lastModified: now.toUTCString(),
        };
        files.set(relPath, entry);
        res.writeHead(existed ? 204 : 201, {
          etag: entry.etag,
          "last-modified": entry.lastModified,
        });
        res.end();
        return;
      }

      if (method === "DELETE") {
        if (files.has(relPath)) {
          const entry = files.get(relPath);
          const ifMatch = req.headers["if-match"];
          if (ifMatch && normalizeEtag(ifMatch) !== entry.etag) {
            res.writeHead(412);
            res.end();
            return;
          }
          files.delete(relPath);
          res.writeHead(204);
          res.end();
          return;
        }
        if (dirs.has(relPath) && relPath) {
          dirs.delete(relPath);
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
        return;
      }

      res.writeHead(405);
      res.end();
    } catch {
      res.writeHead(500);
      res.end();
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  return {
    endpoint: `http://127.0.0.1:${port}/`,
    port,
    username,
    password,
    files,
    dirs,
    requests,
    close: () =>
      new Promise((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
