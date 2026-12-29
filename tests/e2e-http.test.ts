import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import { build } from "esbuild";
import type { RequestUrlParam } from "obsidian";
import { parse } from "valibot";
import { expect, test } from "vitest";
import {
  startLocalS3Server,
  startLocalWebDavServer,
} from "../scripts/e2e/servers.mjs";
import { CHUNK_SIZE, type Op, VaultMeta } from "../src/core/schema";
import { type Bytes, decode, sha256, utf8 } from "../src/crypto/bytes";
import { rekeyMasterKey } from "../src/crypto/keys";
import { StateStore } from "../src/local/state-store";
import { S3Store } from "../src/remote/s3-store";
import { WebDavStore } from "../src/remote/webdav-store";
import { Cycle } from "../src/sync/cycle";
import { SyncEngine } from "../src/sync/engine";
import { connect } from "../src/sync/vault";
import { restoreFiles } from "../tools/export";

const execFileAsync = promisify(execFile);

async function httpTransport(req: RequestUrlParam) {
  const response = await fetch(req.url, {
    method: req.method ?? "GET",
    headers: req.headers,
    body: req.body,
    redirect: "error",
  });
  const headers: Record<string, string> = {};
  for (const [k, v] of response.headers) headers[k] = v;
  return {
    status: response.status,
    headers,
    arrayBuffer: await response.arrayBuffer(),
  };
}

function memoryDisk(files: Map<string, Bytes>) {
  return {
    list: () =>
      [...files].map(([path, data]) => ({
        path,
        size: data.byteLength,
        mtimeMs: 1_700_000_000_000,
      })),
    async read(path: string) {
      const data = files.get(path);
      return data ? { data, mtimeMs: 1_700_000_000_000 } : null;
    },
    async apply(op: Op, data?: Bytes) {
      if (op.kind === "put") {
        if (!data) throw new Error("missing content");
        files.set(op.path, data);
      } else if (op.kind === "delete") {
        files.delete(op.path);
      } else {
        const existing = files.get(op.from);
        if (!existing) throw new Error("missing source");
        files.delete(op.from);
        files.set(op.to, existing);
      }
    },
  };
}

async function listDirFiles(root: string, dir = root): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listDirFiles(root, full)));
    else out.push(relative(root, full).replace(/\\/g, "/"));
  }
  return out.sort();
}

test("local HTTP S3 end-to-end sync, rekey, conditional write and export CLI", async () => {
  const server = await startLocalS3Server({ maxKeys: 2 });
  const work = await mkdtemp(join(tmpdir(), "wugan-http-s3-"));
  const stateA = await StateStore.open(`http-s3-a-${crypto.randomUUID()}`);
  const stateB = await StateStore.open(`http-s3-b-${crypto.randomUUID()}`);
  try {
    const config = {
      provider: "s3" as const,
      endpoint: server.endpoint,
      bucket: server.bucket,
      region: server.region,
      root: "vault/e2e",
      accessKeyId: server.accessKeyId,
      secretAccessKey: server.secretAccessKey,
    };
    const remoteA = new S3Store(config, httpTransport);
    const remoteB = new S3Store(config, httpTransport);

    const sessionA = await connect(remoteA, "pw-initial");
    const sessionB = await connect(remoteB, "pw-initial");
    expect(sessionA.vaultId).toBe(sessionB.vaultId);

    const filesA = new Map<string, Bytes>();
    const filesB = new Map<string, Bytes>();
    const diskA = memoryDisk(filesA);
    const diskB = memoryDisk(filesB);
    const engineA = await SyncEngine.open(remoteA, stateA, sessionA, diskA);
    const engineB = await SyncEngine.open(remoteB, stateB, sessionB, diskB);
    const cycleA = new Cycle(engineA, diskA);
    const cycleB = new Cycle(engineB, diskB);
    const signal = new AbortController().signal;

    const big = new Uint8Array(CHUNK_SIZE + 512);
    for (let i = 0; i < big.length; i += 4096) big[i] = (i / 4096) & 255;

    filesA.set(
      "日记/中文笔记.md",
      utf8("# 标题\n\n第一段正文。\n\n第二段正文。\n")
    );
    filesA.set("附件/大文件.bin", big);
    filesA.set("草稿.md", utf8("待删除"));
    const pushedA = await cycleA.run(signal);
    expect(pushedA.pushed).toBe(3);

    await cycleB.run(signal);
    expect([...filesB.keys()].sort()).toEqual([...filesA.keys()].sort());
    expect(await sha256(filesB.get("附件/大文件.bin") ?? utf8(""))).toBe(
      await sha256(big)
    );

    filesA.set(
      "日记/中文笔记.md",
      utf8("# 标题\n\n第一段由甲修改。\n\n第二段正文。\n")
    );
    filesA.delete("草稿.md");
    cycleA.notify("日记/中文笔记.md");
    cycleA.notify("草稿.md");
    filesB.set(
      "日记/中文笔记.md",
      utf8("# 标题\n\n第一段正文。\n\n第二段由乙修改。\n")
    );
    cycleB.notify("日记/中文笔记.md");
    await cycleA.run(signal);
    const mergedB = await cycleB.run(signal);
    expect(mergedB.pulled).toBeGreaterThan(0);
    const syncedA = await cycleA.run(signal);
    expect(syncedA.pulled).toBeGreaterThan(0);

    expect(decode(filesA.get("日记/中文笔记.md") ?? utf8(""))).toContain(
      "第一段由甲修改"
    );
    expect(decode(filesA.get("日记/中文笔记.md") ?? utf8(""))).toContain(
      "第二段由乙修改"
    );
    expect(filesA.get("日记/中文笔记.md")).toEqual(
      filesB.get("日记/中文笔记.md")
    );
    expect(filesB.has("草稿.md")).toBe(false);

    const reqCountBeforeProbe = server.requests.length;
    const idle = await cycleB.run(signal);
    expect(idle.pushed).toBe(0);
    expect(idle.pulled).toBe(0);
    const probeMethods = server.requests
      .slice(reqCountBeforeProbe)
      .map((r) => r.method);
    expect(probeMethods.every((m) => m === "GET")).toBe(true);

    const currentMeta = await remoteA.get("wugan/vault.json");
    if (!currentMeta) throw new Error("missing vault.json");
    const parsedMeta = parse(
      VaultMeta,
      JSON.parse(decode(new Uint8Array(currentMeta.body)))
    );
    const rekeyed = await rekeyMasterKey(parsedMeta, "pw-initial", "pw-next");
    await expect(
      remoteA.put(
        "wugan/vault.json",
        utf8(JSON.stringify(rekeyed)).buffer,
        "application/json",
        { ifMatch: '"stale-etag"' }
      )
    ).rejects.toMatchObject({ status: 412 });
    await remoteA.put(
      "wugan/vault.json",
      utf8(JSON.stringify(rekeyed)).buffer,
      "application/json",
      { ifMatch: currentMeta.etag }
    );
    await expect(connect(remoteB, "pw-initial")).rejects.toThrow();
    const reopened = await connect(remoteB, "pw-next");
    expect(reopened.vaultId).toBe(sessionA.vaultId);

    const exportScript = join(work, "export.mjs");
    await build({
      entryPoints: ["tools/export-cli.mjs"],
      platform: "node",
      format: "esm",
      bundle: true,
      target: "node22",
      outfile: exportScript,
      logLevel: "silent",
    });
    const configFile = join(work, "data.json");
    await writeFile(
      configFile,
      JSON.stringify({
        provider: "s3",
        endpoint: server.endpoint,
        bucket: server.bucket,
        region: server.region,
        root: "vault/e2e",
      })
    );
    const outDir = join(work, "exported");
    await execFileAsync(process.execPath, [exportScript, configFile, outDir], {
      env: {
        ...process.env,
        WUGAN_USER: server.accessKeyId,
        WUGAN_SECRET: server.secretAccessKey,
        WUGAN_PASSWORD: "pw-next",
      },
    });
    const exportedPaths = await listDirFiles(outDir);
    expect(exportedPaths).toEqual([...filesA.keys()].sort());
    for (const rel of exportedPaths) {
      const diskBytes = new Uint8Array(await readFile(join(outDir, rel)));
      expect(await sha256(diskBytes)).toBe(
        await sha256(filesA.get(rel) ?? utf8(""))
      );
    }
  } finally {
    stateA.close();
    stateB.close();
    await server.close();
    await rm(work, { recursive: true, force: true });
  }
}, 30000);

test("local HTTP S3 rejects blind initialization when createOnly is unsupported", async () => {
  const server = await startLocalS3Server({ rejectCreateOnly: true });
  try {
    const remote = new S3Store(
      {
        provider: "s3",
        endpoint: server.endpoint,
        bucket: server.bucket,
        region: server.region,
        accessKeyId: server.accessKeyId,
        secretAccessKey: server.secretAccessKey,
      },
      httpTransport
    );
    await expect(connect(remote, "pw")).rejects.toThrow(
      /原子创建|createOnly|不支持/
    );
    expect(server.objects.size).toBe(0);
  } finally {
    await server.close();
  }
}, 15000);

test("local HTTP WebDAV end-to-end two-device convergence and read-only restore", async () => {
  const server = await startLocalWebDavServer();
  const stateA = await StateStore.open(`http-dav-a-${crypto.randomUUID()}`);
  const stateB = await StateStore.open(`http-dav-b-${crypto.randomUUID()}`);
  try {
    const config = {
      endpoint: server.endpoint,
      root: "同步目录/e2e",
      accessKeyId: server.username,
      secretAccessKey: server.password,
    };
    const remoteA = new WebDavStore(config, httpTransport);
    const remoteB = new WebDavStore(config, httpTransport);
    const sessionA = await connect(remoteA, "dav-pw");
    const sessionB = await connect(remoteB, "dav-pw");

    const filesA = new Map<string, Bytes>();
    const filesB = new Map<string, Bytes>();
    const diskA = memoryDisk(filesA);
    const diskB = memoryDisk(filesB);
    const engineA = await SyncEngine.open(remoteA, stateA, sessionA, diskA);
    const engineB = await SyncEngine.open(remoteB, stateB, sessionB, diskB);
    const cycleA = new Cycle(engineA, diskA);
    const cycleB = new Cycle(engineB, diskB);
    const signal = new AbortController().signal;

    filesA.set("目录/笔记.md", utf8("第一行\n\n第二行\n"));
    await cycleA.run(signal);
    await cycleB.run(signal);
    expect(filesB.get("目录/笔记.md")).toEqual(filesA.get("目录/笔记.md"));

    filesA.set("目录/笔记.md", utf8("第一行-A\n\n第二行\n"));
    cycleA.notify("目录/笔记.md");
    filesB.set("目录/笔记.md", utf8("第一行\n\n第二行-B\n"));
    cycleB.notify("目录/笔记.md");
    await cycleA.run(signal);
    const pullB = await cycleB.run(signal);
    expect(pullB.pulled).toBeGreaterThan(0);
    const pullA = await cycleA.run(signal);
    expect(pullA.pulled).toBeGreaterThan(0);

    expect(filesA.get("目录/笔记.md")).toEqual(filesB.get("目录/笔记.md"));
    const restored = await restoreFiles(remoteB, "dav-pw");
    expect([...restored.keys()]).toEqual(["目录/笔记.md"]);
    expect(await sha256(restored.get("目录/笔记.md")?.data ?? utf8(""))).toBe(
      await sha256(filesA.get("目录/笔记.md") ?? utf8(""))
    );
  } finally {
    stateA.close();
    stateB.close();
    await server.close();
  }
}, 30000);
