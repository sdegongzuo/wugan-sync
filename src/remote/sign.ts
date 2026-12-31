import { type Bytes, sha256, utf8 } from "../crypto/bytes";
export type Config = {
  provider: "s3" | "oss" | "r2";
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  root?: string;
  virtualHost?: boolean;
  mobile?: boolean;
};
type Fields = Record<string, string>;
const encodePart = (s: string) =>
  encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
async function hmac(key: Bytes, data: string) {
  const k = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, utf8(data)));
}
export function validPath(key: string) {
  if (
    key.startsWith("/") ||
    key.includes("\\") ||
    key.split("/").some((p) => p === "." || p === "..") ||
    /\p{Cc}/u.test(key)
  )
    throw new Error("Invalid object path");
  return key;
}
export async function sign(
  config: Config,
  method: string,
  key: string,
  query: Fields,
  extra: Fields,
  payload: string,
  now = new Date()
) {
  const { bucket, region, endpoint, secretAccessKey, accessKeyId } = config;
  const oss = config.provider === "oss";
  const hostStyle = oss || config.virtualHost;
  const url = new URL(endpoint);
  const localHttp =
    url.hostname === "localhost" ||
    url.hostname === "127.0.0.1" ||
    url.hostname === "[::1]";
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    !(url.protocol === "https:" || (url.protocol === "http:" && localHttp)) ||
    !/^([a-z0-9][a-z0-9.-]*)$/.test(bucket) ||
    !region ||
    !accessKeyId ||
    !secretAccessKey
  )
    throw new Error("Invalid storage configuration");
  if (hostStyle) url.hostname = `${bucket}.${url.hostname}`;
  const path = `/${validPath(key).split("/").map(encodePart).join("/")}`;
  const bucketPath = `/${bucket}${path}`;
  const params = Object.keys(query)
    .sort()
    .map((k) =>
      oss && !query[k]
        ? encodePart(k)
        : `${encodePart(k)}=${encodePart(query[k])}`
    )
    .join("&");
  const time = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const day = time.slice(0, 8);
  const prefix = oss ? "x-oss" : "x-amz";
  const headers: Fields = {};
  for (const [k, v] of Object.entries(extra)) headers[k.toLowerCase()] = v;
  headers[`${prefix}-date`] = time;
  headers[`${prefix}-content-sha256`] = payload;
  const fields: Fields = { ...headers, host: url.host };
  // 1. accept-encoding 常被 HTTP 栈改写（如 identity, identity），OSS V4 不纳入签名头，请求头照常发送。
  const names = Object.keys(fields)
    .filter((k) => !oss || k !== "accept-encoding")
    .sort();
  const signed = names
    .filter(
      (k) =>
        !oss ||
        !(k.startsWith("x-oss-") || k === "content-type" || k === "content-md5")
    )
    .join(";");
  const canonical = names
    .map((k) => `${k}:${fields[k].trim().replace(/\s+/g, " ")}\n`)
    .join("");
  const request = [
    method,
    oss || !hostStyle ? bucketPath : path,
    params,
    canonical,
    signed,
    payload,
  ].join("\n");
  const algorithm = oss ? "OSS4-HMAC-SHA256" : "AWS4-HMAC-SHA256";
  const scope = [
    day,
    region,
    oss ? "oss" : "s3",
    oss ? "aliyun_v4_request" : "aws4_request",
  ];
  const stringToSign = [
    algorithm,
    time,
    scope.join("/"),
    await sha256(utf8(request)),
  ].join("\n");
  let secret = utf8((oss ? "aliyun_v4" : "AWS4") + secretAccessKey);
  for (const item of scope) secret = await hmac(secret, item);
  const signature = Array.from(await hmac(secret, stringToSign), (b) =>
    b.toString(16).padStart(2, "0")
  ).join("");
  headers.authorization = `${algorithm} Credential=${accessKeyId}/${scope.join("/")}, ${oss ? "AdditionalHeaders" : "SignedHeaders"}=${signed}, Signature=${signature}`;
  return {
    url:
      url.origin +
      (hostStyle ? path : bucketPath) +
      (params ? `?${params}` : ""),
    headers,
  };
}
