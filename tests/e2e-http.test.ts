import { execFile } from "node:child_process";
import {
  access,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { RequestUrlParam } from "obsidian";
import { parse } from "valibot";
import { expect, test } from "vitest";
import {
  startLocalS3Server,
  startLocalWebDavServer,
} from "../scripts/e2e/servers.mjs";
import { CHUNK_SIZE, type Op } from "../src/core/schema";
import { type Bytes, decode, sha256, utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { S3Store } from "../src/remote/s3-store";
import { WebDavStore } from "../src/remote/webdav-store";
import { Cycle } from "../src/sync/cycle";
import { SyncEngine } from "../src/sync/engine";
import { connect } from "../src/sync/vault";
import {
  assertNoMixedGenesis,
  changeVaultPasswordV2,
  commitPreparedV1ToV2Upgrade,
  commitPreparedVaultV2,
  prepareV1ToV2UpgradeDraft,
  prepareVaultV2Draft,
  unlockVaultV2,
  vaultV2GenesisPath,
} from "../src/sync/vault-v2";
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

    const { draft: draftA } = await prepareVaultV2Draft({
      state: stateA,
      password: "pw-initial",
      updateMode: "if-match-object",
      deviceId: "http-s3-dev-a",
    });
    const sessionA = (
      await commitPreparedVaultV2({
        remote: remoteA,
        state: stateA,
        password: "pw-initial",
      })
    ).session;
    const sessionB = (
      await unlockVaultV2({
        remote: remoteB,
        state: stateB,
        password: "pw-initial",
        secretKeyText: draftA.secretKeyEncoded,
      })
    ).session;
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
    expect(probeMethods.every((m) => m === "GET" || m === "HEAD")).toBe(true);

    await expect(
      remoteA.put(
        vaultV2GenesisPath,
        utf8("{}").buffer,
        "application/json",
        { createOnly: true }
      )
    ).rejects.toMatchObject({ status: 412 });
    await changeVaultPasswordV2({
      remote: remoteA,
      state: stateA,
      password: "pw-initial",
      newPassword: "pw-next",
    });
    await expect(
      unlockVaultV2({
        remote: remoteB,
        state: stateB,
        password: "pw-initial",
        secretKeyText: draftA.secretKeyEncoded,
      })
    ).rejects.toThrow();
    const reopened = (
      await unlockVaultV2({
        remote: remoteB,
        state: stateB,
        password: "pw-next",
        secretKeyText: draftA.secretKeyEncoded,
      })
    ).session;
    expect(reopened.vaultId).toBe(sessionA.vaultId);

    const exportScript = resolve("dist/export.mjs");
    await access(exportScript).catch(() => {
      throw new Error("缺少 dist/export.mjs，请先运行 pnpm build:export");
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
        WUGAN_SECRET_KEY: draftA.secretKeyEncoded,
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
  const st = await StateStore.open(`http-s3-nocreate-${crypto.randomUUID()}`);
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
    await prepareVaultV2Draft({
      state: st,
      password: "pw",
      updateMode: "if-match-object",
      deviceId: "no-create-dev",
    });
    await expect(
      commitPreparedVaultV2({ remote, state: st, password: "pw" })
    ).rejects.toThrow(/原子创建|createOnly|不支持|501|NotImplemented/);
    expect(server.objects.size).toBe(0);
  } finally {
    st.close();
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
    const seedRemoteA = Object.create(remoteA) as WebDavStore & {
      supportsPutIfMatch?: boolean;
    };
    seedRemoteA.supportsPutIfMatch = true;
    const { draft: davDraft } = await prepareVaultV2Draft({
      state: stateA,
      password: "dav-pw",
      updateMode: "if-match-object",
      deviceId: "http-dav-dev-a",
    });
    const sessionA = (
      await commitPreparedVaultV2({
        remote: seedRemoteA,
        state: stateA,
        password: "dav-pw",
      })
    ).session;
    const sessionB = (
      await unlockVaultV2({
        remote: remoteB,
        state: stateB,
        password: "dav-pw",
        secretKeyText: davDraft.secretKeyEncoded,
      })
    ).session;
    await expect(
      changeVaultPasswordV2({
        remote: remoteA,
        state: stateA,
        password: "dav-pw",
        newPassword: "dav-pw-next",
      })
    ).rejects.toThrow(/If-Match|只读/);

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
    const restored = await restoreFiles(remoteB, "dav-pw", {
      secretKeyText: davDraft.secretKeyEncoded,
    });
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

test("local HTTP S3 end-to-end two-device v1 to v2 in-place upgrade with large file and offline edit", async () => {
  const server = await startLocalS3Server({ maxKeys: 4 });
  const stateA = await StateStore.open(`http-up-a-${crypto.randomUUID()}`);
  const stateB = await StateStore.open(`http-up-b-${crypto.randomUUID()}`);
  try {
    const config = {
      provider: "s3" as const,
      endpoint: server.endpoint,
      bucket: server.bucket,
      region: server.region,
      root: "vault/upgrade",
      accessKeyId: server.accessKeyId,
      secretAccessKey: server.secretAccessKey,
    };
    const remoteA = new S3Store(config, httpTransport);
    const remoteB = new S3Store(config, httpTransport);
    const signal = new AbortController().signal;

    // 1. 先以 v1 建库并同步中文笔记与 >4 MiB 大分片附件
    const sessionA1 = await connect(remoteA, "pw-v1");
    const sessionB1 = await connect(remoteB, "pw-v1");
    expect(sessionA1.protocolVersion).toBe(1);
    expect(sessionB1.vaultId).toBe(sessionA1.vaultId);
    await stateA.commit({ vaultId: sessionA1.vaultId });
    await stateA.setKeys(sessionA1.keys);
    await stateA.setProtocolVersion(1);
    await stateB.commit({ vaultId: sessionB1.vaultId });
    await stateB.setKeys(sessionB1.keys);
    await stateB.setProtocolVersion(1);

    const filesA = new Map<string, Bytes>();
    const filesB = new Map<string, Bytes>();
    const diskA = memoryDisk(filesA);
    const diskB = memoryDisk(filesB);
    const engineA1 = await SyncEngine.open(remoteA, stateA, sessionA1, diskA);
    const engineB1 = await SyncEngine.open(remoteB, stateB, sessionB1, diskB);
    const cycleA1 = new Cycle(engineA1, diskA);
    const cycleB1 = new Cycle(engineB1, diskB);

    const big = new Uint8Array(CHUNK_SIZE + 1024);
    for (let i = 0; i < big.length; i += 4096) big[i] = (i / 4096) & 255;
    filesA.set("目录/老库笔记.md", utf8("初始正文\n"));
    filesA.set("附件/大图.bin", big);
    await cycleA1.run(signal);
    await cycleB1.run(signal);
    expect(filesB.get("目录/老库笔记.md")).toEqual(
      filesA.get("目录/老库笔记.md")
    );
    expect(await sha256(filesB.get("附件/大图.bin") ?? utf8(""))).toBe(
      await sha256(big)
    );

    // 2. 设备 A 离线编辑，设备 B 原地升级为 v2（If-None-Match: *）
    filesA.set("目录/A离线.md", utf8("升级前 A 离线新增"));
    cycleA1.notify("目录/A离线.md");

    const { draft } = await prepareV1ToV2UpgradeDraft({
      remote: remoteB,
      state: stateB,
      password: "pw-v1",
      updateMode: "if-match-object",
      targetKey: "s3://upgrade",
      signal,
    });
    const upgradedB = await commitPreparedV1ToV2Upgrade({
      remote: remoteB,
      state: stateB,
      password: "pw-v1",
      signal,
    });
    await stateB.setKeys(upgradedB.session.keys);
    await stateB.setProtocolVersion(2);

    // 3. 原 vault.json 保留且旧 v1 客户端拒绝连接
    expect(await remoteB.head("wugan/vault.json", signal)).not.toBeNull();
    await expect(
      assertNoMixedGenesis(remoteB, signal)
    ).resolves.toBeUndefined();
    await expect(connect(remoteA, "pw-v1", signal)).rejects.toThrow(
      "vault-v2.json"
    );

    // 4. 设备 B 在 v2 下继续同步新文件
    const engineB2 = await SyncEngine.open(
      remoteB,
      stateB,
      upgradedB.session,
      diskB
    );
    const cycleB2 = new Cycle(engineB2, diskB);
    filesB.set("目录/B升级后.md", utf8("B 在 v2 新增"));
    cycleB2.notify("目录/B升级后.md");
    await cycleB2.run(signal);

    // 5. 设备 A 使用原口令 + 新 Secret Key 解锁接入，不清空本地状态
    const unlockedA = await unlockVaultV2({
      remote: remoteA,
      state: stateA,
      password: "pw-v1",
      secretKeyText: draft.secretKeyEncoded,
      signal,
    });
    expect(unlockedA.session.vaultId).toBe(sessionA1.vaultId);
    expect(unlockedA.session.protocolVersion).toBe(2);
    await stateA.setKeys(unlockedA.session.keys);
    await stateA.setProtocolVersion(2);

    const engineA2 = await SyncEngine.open(
      remoteA,
      stateA,
      unlockedA.session,
      diskA
    );
    const cycleA2 = new Cycle(engineA2, diskA);
    await cycleA2.run(signal);
    await cycleB2.run(signal);

    // 6. 校验双端字节一致 & 升级后可正常 v2 在线改密
    expect(await sha256(filesA.get("目录/B升级后.md") ?? utf8(""))).toBe(
      await sha256(utf8("B 在 v2 新增"))
    );
    expect(await sha256(filesB.get("目录/A离线.md") ?? utf8(""))).toBe(
      await sha256(utf8("升级前 A 离线新增"))
    );
    expect(await sha256(filesA.get("附件/大图.bin") ?? utf8(""))).toBe(
      await sha256(big)
    );
    expect(await sha256(filesB.get("附件/大图.bin") ?? utf8(""))).toBe(
      await sha256(big)
    );

    const rekeyed = await changeVaultPasswordV2({
      remote: remoteB,
      state: stateB,
      password: "pw-v1",
      newPassword: "pw-v2-new",
      signal,
    });
    expect(rekeyed.keyVersion).toBe(2);
    await expect(
      unlockVaultV2({
        remote: remoteA,
        state: stateA,
        password: "pw-v1",
        secretKeyText: draft.secretKeyEncoded,
        signal,
      })
    ).rejects.toThrow();
    const reUnlockA = await unlockVaultV2({
      remote: remoteA,
      state: stateA,
      password: "pw-v2-new",
      secretKeyText: draft.secretKeyEncoded,
      signal,
    });
    expect(reUnlockA.session.keyVersion).toBe(2);
    const exportedV2 = await restoreFiles(remoteB, "pw-v2-new", {
      secretKeyText: draft.secretKeyEncoded,
    });
    expect(
      await sha256(exportedV2.get("目录/A离线.md")?.data ?? utf8(""))
    ).toBe(await sha256(utf8("升级前 A 离线新增")));
    expect(
      await sha256(exportedV2.get("附件/大图.bin")?.data ?? utf8(""))
    ).toBe(await sha256(big));
  } finally {
    stateA.close();
    stateB.close();
    await server.close();
  }
}, 45000);

async function exportDirFiles(root: string, dir = root): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await exportDirFiles(root, full)));
    else out.push(relative(root, full).replace(/\\/g, "/"));
  }
  return out.sort();
}

async function pathExists(path: string) {
  try {
    await readFile(path);
    return true;
  } catch (err) {
    return (err as { code?: string } | null)?.code === "EISDIR";
  }
}

async function runExportNode(
  args: readonly string[],
  env: Record<string, string | undefined>
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    execFile(process.execPath, args, { env }, (error, stdout, stderr) => {
      if (error) reject(error);
      else resolvePromise({ stdout, stderr });
    });
  });
}

test("dist/export.mjs subprocess E2E: --verify-only, --include-config, --config-dir and temp cleanup on failure", async () => {
  const server = await startLocalWebDavServer({
    username: "u",
    password: "p",
  });
  const work = await mkdtemp(join(tmpdir(), "wugan-export-e2e-"));
  const state = await StateStore.open(`export-e2e-${crypto.randomUUID()}`);
  try {
    const scriptPath = resolve("dist/export.mjs");
    await access(scriptPath).catch(() => {
      throw new Error("缺少 dist/export.mjs，请先运行 pnpm build:export");
    });

    const remote = new WebDavStore(
      {
        endpoint: server.endpoint,
        root: "vault",
        accessKeyId: "u",
        secretAccessKey: "p",
      },
      httpTransport
    );

    const seedRemote = Object.create(remote) as WebDavStore & {
      supportsPutIfMatch?: boolean;
    };
    seedRemote.supportsPutIfMatch = true;
    const { draft: exportDraft } = await prepareVaultV2Draft({
      state,
      password: "correct-pw",
      updateMode: "if-match-object",
      deviceId: "export-e2e-dev",
    });
    const session = (
      await commitPreparedVaultV2({
        remote: seedRemote,
        state,
        password: "correct-pw",
      })
    ).session;
    const engine = await SyncEngine.open(remote, state, session, {
      async apply() {},
    });
    await engine.push("note.md", utf8("# Hello"), 1_700_000_000_000);
    await engine.push(
      ".obsidian/plugins/foo/data.json",
      utf8('{"k":"v"}'),
      1_700_000_000_000
    );
    await engine.push(
      ".obsidian/app.json",
      utf8('{"vimMode":true}'),
      1_700_000_000_000
    );

    const cfgPath = join(work, "data.json");
    await writeFile(
      cfgPath,
      JSON.stringify({
        provider: "webdav",
        endpoint: server.endpoint,
        root: "vault",
      })
    );
    const env = {
      ...process.env,
      WUGAN_USER: "u",
      WUGAN_SECRET: "p",
      WUGAN_PASSWORD: "correct-pw",
      WUGAN_SECRET_KEY: exportDraft.secretKeyEncoded,
    };

    const verifyOut = join(work, "should-not-exist");
    const verifyRes = await runExportNode(
      [scriptPath, "--verify-only", cfgPath, verifyOut],
      env
    );
    expect(verifyRes.stdout).toMatch(/2/);
    expect(await pathExists(verifyOut)).toBe(false);

    const outDir = join(work, "restored");
    await runExportNode(
      [
        scriptPath,
        "--include-config",
        "--config-dir",
        "custom_cfg",
        cfgPath,
        outDir,
      ],
      env
    );
    const files = await exportDirFiles(outDir);
    expect(files).toEqual([
      "custom_cfg/app.json",
      "custom_cfg/plugins/foo/data.json",
      "note.md",
    ]);
    expect(
      new TextDecoder().decode(await readFile(join(outDir, "note.md")))
    ).toBe("# Hello");
    expect(await pathExists(join(outDir, ".obsidian"))).toBe(false);

    const failOut = join(work, "failed-out");
    await expect(
      execFileAsync(process.execPath, [scriptPath, cfgPath, failOut], {
        env: { ...env, WUGAN_PASSWORD: "wrong-pw" },
      })
    ).rejects.toThrow();
    expect(await pathExists(failOut)).toBe(false);
    const siblings = await readdir(work, { withFileTypes: true });
    expect(
      siblings.map((e) => e.name).filter((n) => n.startsWith(".wugan-export-"))
    ).toEqual([]);
  } finally {
    state.close();
    await server.close();
    await rm(work, { recursive: true, force: true });
  }
}, 30000);
