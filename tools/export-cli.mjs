import "fake-indexeddb/auto";
import { randomUUID } from "node:crypto";
import {
  access,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { S3Store } from "../src/remote/s3-store";
import { WebDavStore } from "../src/remote/webdav-store";
import { DEFAULT_EXPORT_CONFIG_DIR, exportToSink } from "./export.ts";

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

function parseArgs(argv) {
  const positional = [];
  let verifyOnly = false;
  let includeConfig = false;
  let configDir = DEFAULT_EXPORT_CONFIG_DIR;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--verify-only") verifyOnly = true;
    else if (arg === "--include-config") includeConfig = true;
    else if (arg === "--config-dir") {
      const value = argv[++i];
      if (!value) throw new Error("--config-dir 缺少目录名");
      configDir = value;
    } else if (arg.startsWith("--")) {
      throw new Error(`未知参数：${arg}`);
    } else positional.push(arg);
  }
  return {
    configPath: positional[0],
    destination: positional[1],
    verifyOnly,
    includeConfig,
    configDir,
  };
}

function safeJoin(root, relPath) {
  const target = resolve(root, relPath);
  if (target !== root && !target.startsWith(`${root}${sep}`))
    throw new Error("Unsafe export path");
  return target;
}

async function createDiskSink(root) {
  const ensureParent = async (target) => {
    const parent = dirname(target);
    if (parent !== root) await mkdir(parent, { recursive: true, mode: 0o700 });
  };
  return {
    async read(relPath) {
      const target = safeJoin(root, relPath);
      try {
        const [data, info] = await Promise.all([
          readFile(target),
          stat(target),
        ]);
        return { data: new Uint8Array(data), mtimeMs: info.mtimeMs };
      } catch (e) {
        if (e && e.code === "ENOENT") return null;
        throw e;
      }
    },
    async write(relPath, data, mtimeMs) {
      const target = safeJoin(root, relPath);
      await ensureParent(target);
      await writeFile(target, data, { mode: 0o600 });
      await utimes(target, new Date(), new Date(mtimeMs));
    },
    async rename(from, to) {
      const src = safeJoin(root, from);
      const dst = safeJoin(root, to);
      await ensureParent(dst);
      await rename(src, dst);
    },
    async remove(relPath) {
      const target = safeJoin(root, relPath);
      await rm(target, { force: true });
    },
  };
}

async function ensureNotExists(path) {
  try {
    await access(path);
    throw new Error(`目标路径已存在：${path}`);
  } catch (e) {
    if (e && e.code === "ENOENT") return;
    throw e;
  }
}

async function main() {
  const { configPath, destination, verifyOnly, includeConfig, configDir } =
    parseArgs(process.argv.slice(2));
  const {
    WUGAN_USER: accessKeyId,
    WUGAN_SECRET: secretAccessKey,
    WUGAN_PASSWORD: password,
    WUGAN_SECRET_KEY: secretKeyText,
  } = process.env;
  if (
    !configPath ||
    (!verifyOnly && !destination) ||
    !accessKeyId ||
    !secretAccessKey ||
    !password
  )
    throw new Error(
      "用法 node dist/export.mjs [--verify-only] [--include-config] [--config-dir 目录名] data.json [新目录]，需设置 WUGAN_USER、WUGAN_SECRET 和 WUGAN_PASSWORD（2SKD v2 仓库另需 WUGAN_SECRET_KEY）"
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
  const exportOptions = {
    ...(secretKeyText ? { secretKeyText } : {}),
    includeConfig,
    configDir,
  };

  if (verifyOnly) {
    const summary = await exportToSink(
      remote,
      password,
      {
        async write() {},
        async rename() {},
        async remove() {},
      },
      exportOptions
    );
    const extra = summary.skippedConfigCount
      ? `（跳过 ${summary.skippedConfigCount} 个 .obsidian 配置）`
      : includeConfig && summary.exportedConfigCount
        ? `（含 ${summary.exportedConfigCount} 个 .obsidian 配置）`
        : "";
    console.log(`校验通过：共 ${summary.exportedCount} 个文件${extra}`);
    return;
  }

  const output = resolve(destination);
  await ensureNotExists(output);
  const parent = dirname(output);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const tmpDir = join(
    parent,
    `.wugan-export-${process.pid}-${randomUUID()}.tmp`
  );
  await mkdir(tmpDir, { mode: 0o700 });
  let committed = false;
  try {
    const sink = await createDiskSink(tmpDir);
    const summary = await exportToSink(remote, password, sink, exportOptions);
    await ensureNotExists(output);
    await rename(tmpDir, output);
    committed = true;
    const notes = [];
    if (includeConfig && summary.exportedConfigCount)
      notes.push(
        `含 ${summary.exportedConfigCount} 个配置已隔离到 ${configDir}/`
      );
    if (summary.skippedConfigCount)
      notes.push(
        `已跳过 ${summary.skippedConfigCount} 个 .obsidian 配置（如需一并导出请加 --include-config）`
      );
    console.log(
      `已导出 ${summary.exportedCount} 个文件到 ${output}${notes.length ? `（${notes.join("；")}）` : ""}`
    );
  } finally {
    if (!committed) await rm(tmpDir, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
