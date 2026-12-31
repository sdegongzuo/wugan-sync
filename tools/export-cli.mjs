import "fake-indexeddb/auto";
import { mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { S3Store } from "../src/remote/s3-store";
import { WebDavStore } from "../src/remote/webdav-store";
import { restoreFiles } from "./export.ts";

async function send({ method, url, headers, body }) {
  if (!["GET", "HEAD", "PROPFIND"].includes(method))
    throw new Error("Read-only export");
  const r = await fetch(url, { method, headers, body, redirect: "error" });
  return {
    status: r.status,
    headers: Object.fromEntries(r.headers),
    arrayBuffer: await r.arrayBuffer(),
  };
}
async function main() {
  const [configPath, destination] = process.argv.slice(2);
  const {
    WUGAN_USER: accessKeyId,
    WUGAN_SECRET: secretAccessKey,
    WUGAN_PASSWORD: password,
    WUGAN_SECRET_KEY: secretKeyText,
  } = process.env;
  if (
    !configPath ||
    !destination ||
    !accessKeyId ||
    !secretAccessKey ||
    !password
  )
    throw new Error(
      "用法 node dist/export.mjs data.json 新目录，需设置 WUGAN_USER、WUGAN_SECRET 和 WUGAN_PASSWORD（2SKD v2 仓库另需 WUGAN_SECRET_KEY）"
    );
  const config = {
    ...JSON.parse(await readFile(configPath, "utf8")),
    accessKeyId,
    secretAccessKey,
  };
  if (!["webdav", "s3", "r2", "oss"].includes(config.provider))
    throw new Error("未知服务商");
  const remote =
    config.provider === "webdav"
      ? new WebDavStore(config, send)
      : new S3Store(config, send);
  const files = await restoreFiles(
    remote,
    password,
    secretKeyText ? { secretKeyText } : undefined
  );
  const output = resolve(destination);
  await mkdir(output, { mode: 0o700 });
  const dirs = new Set();
  for (const [path, file] of files) {
    const parts = path.split("/");
    let dir = output;
    for (const part of parts.slice(0, -1)) {
      dir = join(dir, part);
      if (!dirs.has(dir)) {
        await mkdir(dir, { mode: 0o700 });
        dirs.add(dir);
      }
    }
    const target = join(output, path);
    await writeFile(target, file.data, { flag: "wx", mode: 0o600 });
    await utimes(target, new Date(), new Date(file.mtimeMs));
  }
  console.log(`已导出 ${files.size} 个文件到 ${output}`);
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
