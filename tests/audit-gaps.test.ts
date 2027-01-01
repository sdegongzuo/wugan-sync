import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { build } from "esbuild";
import { expect, test } from "vitest";
import { startLocalWebDavServer } from "../scripts/e2e/servers.mjs";
import { utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { toArrayBuffer } from "../src/local/vault-adapter";
import { WebDavStore } from "../src/remote/webdav-store";
import { SyncEngine } from "../src/sync/engine";
import { Scheduler } from "../src/sync/scheduler";
import { connect } from "../src/sync/vault";

function runNode(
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

async function exists(path: string) {
  try {
    await readFile(path);
    return true;
  } catch (err) {
    return (err as { code?: string } | null)?.code === "EISDIR";
  }
}

test("toArrayBuffer reuses full buffer and copies offset subarray views", () => {
  const full = new Uint8Array([1, 2, 3, 4]);
  const fullBuf = toArrayBuffer(full);
  expect(fullBuf).toBe(full.buffer);

  const sub = full.subarray(1, 3);
  const subBuf = toArrayBuffer(sub);
  expect(subBuf).not.toBe(sub.buffer);
  expect(Array.from(new Uint8Array(subBuf))).toEqual([2, 3]);
});

test("Scheduler.now(manualHooks) during active now() waits for replay and fires onSuccess", async () => {
  const state = await StateStore.open(`sched-now-${crypto.randomUUID()}`);
  let runs = 0;
  let releaseFirst!: () => void;
  let firstStarted!: () => void;
  let replayFinished!: () => void;
  const firstStartPromise = new Promise<void>((r) => {
    firstStarted = r;
  });
  const firstGate = new Promise<void>((r) => {
    releaseFirst = r;
  });
  const replayDonePromise = new Promise<void>((r) => {
    replayFinished = r;
  });

  const scheduler = new Scheduler(
    `sched-now-${crypto.randomUUID()}`,
    state,
    async () => {
      runs++;
      if (runs === 1) {
        firstStarted();
        await firstGate;
      } else {
        replayFinished();
      }
    },
    () => {},
    false,
    false
  );

  try {
    const p1 = scheduler.now();
    await firstStartPromise;

    let p2Settled = false;
    let onSuccessCalls = 0;
    const p2 = scheduler
      .now({
        manual: true,
        onSuccess: () => {
          onSuccessCalls++;
        },
      })
      .then(() => {
        p2Settled = true;
      });

    // While first now() is still active, p2 must not settle or call onSuccess
    await Promise.resolve();
    await Promise.resolve();
    expect(p2Settled).toBe(false);
    expect(onSuccessCalls).toBe(0);

    releaseFirst();
    await Promise.all([p1, replayDonePromise, p2]);
    expect(runs).toBe(2);
    expect(p2Settled).toBe(true);
    expect(onSuccessCalls).toBe(1);
  } finally {
    await scheduler.stop();
    state.close();
  }
});

test("dist/export.mjs subprocess E2E: --verify-only, --include-config, --config-dir and temp cleanup on failure", async () => {
  const server = await startLocalWebDavServer({
    username: "u",
    password: "p",
  });
  const work = await mkdtemp(join(tmpdir(), "wugan-export-e2e-"));
  const state = await StateStore.open(`export-e2e-${crypto.randomUUID()}`);
  try {
    const bundlePath = join("dist", "export.mjs");
    const scriptPath = (await exists(bundlePath))
      ? bundlePath
      : join(work, "export.mjs");
    if (scriptPath !== bundlePath) {
      await build({
        entryPoints: ["tools/export-cli.mjs"],
        platform: "node",
        format: "esm",
        bundle: true,
        target: "node22",
        outfile: scriptPath,
      });
    }

    const remote = new WebDavStore(
      {
        endpoint: server.endpoint,
        root: "vault",
        accessKeyId: "u",
        secretAccessKey: "p",
      },
      async (req) => {
        const r = await fetch(req.url, {
          method: req.method,
          headers: req.headers,
          body: req.body,
          redirect: "error",
        });
        return {
          status: r.status,
          headers: Object.fromEntries(r.headers),
          arrayBuffer: await r.arrayBuffer(),
        };
      }
    );

    const session = await connect(remote, "correct-pw");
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
    };

    // 1. --verify-only exits 0, reports skipped .obsidian config, creates no output dir
    const verifyOut = join(work, "should-not-exist");
    const verifyRes = await runNode(
      [scriptPath, "--verify-only", cfgPath, verifyOut],
      env
    );
    expect(verifyRes.stdout).toMatch(/2/);
    expect(await exists(verifyOut)).toBe(false);

    // 2. --include-config --config-dir isolates config and never creates .obsidian
    const outDir = join(work, "restored");
    await runNode(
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
    const files = await listDirFiles(outDir);
    expect(files).toEqual([
      "custom_cfg/app.json",
      "custom_cfg/plugins/foo/data.json",
      "note.md",
    ]);
    expect(
      new TextDecoder().decode(await readFile(join(outDir, "note.md")))
    ).toBe("# Hello");
    expect(await exists(join(outDir, ".obsidian"))).toBe(false);

    // 3. Forced failure (wrong password) leaves no destination and no temp sibling dirs
    const failOut = join(work, "failed-out");
    await expect(
      runNode([scriptPath, cfgPath, failOut], {
        ...env,
        WUGAN_PASSWORD: "wrong-pw",
      })
    ).rejects.toThrow();
    expect(await exists(failOut)).toBe(false);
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
