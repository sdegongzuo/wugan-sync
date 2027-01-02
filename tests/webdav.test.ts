import { expect, test } from "vitest";
import { startLocalWebDavServer } from "../scripts/e2e/servers.mjs";
import { CHUNK_SIZE } from "../src/core/schema";
import { type Bytes, decode, sha256, utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { WebDavStore } from "../src/remote/webdav-store";
import { SyncEngine } from "../src/sync/engine";
import { manualGC, prepareSweep } from "../src/sync/gc-manager";
import { executeSweep } from "../src/sync/gc-sweep";
import {
  changeVaultPasswordV2,
  commitPreparedVaultV2,
  prepareVaultV2Draft,
  unlockVaultV2,
} from "../src/sync/vault-v2";

const config = {
  endpoint: "https://dav.test/files/",
  root: "笔记",
  accessKeyId: "user",
  secretAccessKey: "pw",
};
test("DAV validates paths and abort before transport", async () => {
  const send = async () => {
    throw new Error("unexpected request");
  };
  expect(
    () => new WebDavStore({ ...config, endpoint: "http://dav.test" }, send)
  ).toThrow();
  const remote = new WebDavStore(config, send);
  await expect(remote.delete("../x")).rejects.toThrow("Invalid");
  await expect(
    remote.get("x", { signal: AbortSignal.abort() })
  ).rejects.toMatchObject({ name: "AbortError" });
});
test("DAV listing uses direct children and filters startAfter", async () => {
  const remote = new WebDavStore(config, async (req) => {
    expect(req.headers?.authorization).toBe("Basic dXNlcjpwdw==");
    expect(req.headers?.depth).toBe("1");
    const xml = ["", "b", "a", "c"]
      .map(
        (k) =>
          `<d:response><d:href>${new URL(req.url).pathname}${k}</d:href><d:propstat><d:prop><d:resourcetype>${k ? "" : "<d:collection/>"}</d:resourcetype><d:getetag>"tag"</d:getetag><d:getcontentlength>1</d:getcontentlength><d:getlastmodified>Tue, 29 Dec 2026 05:00:00 GMT</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
      )
      .join("");
    return {
      status: 207,
      headers: {},
      arrayBuffer: utf8(`<d:multistatus xmlns:d="DAV:">${xml}</d:multistatus>`)
        .buffer,
    };
  });
  expect(
    (await remote.list("wugan/", { startAfter: "wugan/a" })).map((x) => x.key)
  ).toEqual(["wugan/b", "wugan/c"]);
});
test("DAV normalizes unquoted ETags on conditional GET", async () => {
  const remote = new WebDavStore(config, async () => ({
    status: 200,
    headers: {
      etag: "abc",
      "last-modified": "Tue, 29 Dec 2026 05:00:00 GMT",
    },
    arrayBuffer: utf8("hi").buffer,
  }));
  const r = await remote.get("a", { etag: '"abc"' });
  expect(decode(new Uint8Array(r?.body ?? new ArrayBuffer(0)))).toBe("hi");
  await expect(remote.get("a", { etag: '"other"' })).rejects.toMatchObject({
    status: 412,
  });
});
const externalPort = Number(
  (import.meta as ImportMeta & { env: Record<string, string> }).env
    .VITE_TEST_DAV_PORT
);
test("WebDAV encrypted two-device sync", async () => {
  const server = externalPort
    ? null
    : await startLocalWebDavServer({
        username: config.accessKeyId,
        password: config.secretAccessKey,
      });
  const endpoint = server
    ? server.endpoint
    : `http://127.0.0.1:${externalPort}/`;
  const remote = new WebDavStore(
    { ...config, endpoint, root: `测试/${crypto.randomUUID()}` },
    async (req) => {
      const r = await fetch(req.url, {
        method: req.method,
        headers: req.headers,
        body: req.body,
        redirect: "error",
      });
      return {
        status: r.status,
        headers: Object.fromEntries(
          Array.from(["etag", "last-modified", "content-length"], (k) => [
            k,
            r.headers.get(k) ?? "",
          ])
        ),
        arrayBuffer: await r.arrayBuffer(),
      };
    }
  );
  const a = await StateStore.open("dava"),
    b = await StateStore.open("davb");
  try {
    // 1. Default WebDavStore does not declare supportsPutIfMatch; v2 create/key-write must fail closed.
    const seedRemote = Object.create(remote) as WebDavStore & {
      supportsPutIfMatch?: boolean;
    };
    seedRemote.supportsPutIfMatch = true;
    const { draft } = await prepareVaultV2Draft({
      state: a,
      password: "pw",
      updateMode: "if-match-object",
      deviceId: "dav-seed-a",
    });
    const session = (
      await commitPreparedVaultV2({
        remote: seedRemote,
        state: a,
        password: "pw",
      })
    ).session;
    const sessionB = (
      await unlockVaultV2({
        remote,
        state: b,
        password: "pw",
        secretKeyText: draft.secretKeyEncoded,
      })
    ).session;
    await expect(
      remote.put(
        "wugan/vault-v2.json",
        new ArrayBuffer(0),
        "application/json",
        {
          createOnly: true,
        }
      )
    ).rejects.toMatchObject({ status: 412 });
    await expect(
      changeVaultPasswordV2({
        remote,
        state: a,
        password: "pw",
        newPassword: "pw2",
      })
    ).rejects.toThrow(/If-Match|只读/);
    const x = await SyncEngine.open(remote, a, session, { async apply() {} });
    const files = new Map<string, Bytes>();
    const y = await SyncEngine.open(remote, b, sessionB, {
      async apply(op, data) {
        if (op.kind === "put" && data) files.set(op.path, data);
      },
    });
    await x.push("中文.md", utf8("你好"), 1);
    const big = new Uint8Array(CHUNK_SIZE + 1);
    await x.push("big.bin", big, 2);
    expect((await y.pull()).commits).toBe(2);
    expect(await sha256(files.get("big.bin") ?? utf8(""))).toBe(
      await sha256(big)
    );
    expect(files.get("中文.md")).toEqual(utf8("你好"));
    expect((await y.pull()).commits).toBe(0);
    expect((await remote.list("wugan/commits/")).length).toBe(2);
    const probe = await remote.put(
      "wugan/probe",
      utf8("test").buffer,
      "application/octet-stream"
    );
    await expect(
      remote.delete(probe.key, undefined, '"stale"')
    ).rejects.toMatchObject({ status: 412 });
    await remote.delete(probe.key, undefined, probe.etag);
    expect(await remote.head(probe.key)).toBeNull();
    if (server) {
      const key = `wugan/blobs/${"d".repeat(64)}`;
      await remote.put(key, utf8("stale").buffer, "application/octet-stream");
      for (const [path, entry] of server.files)
        if (path.endsWith(key))
          entry.lastModified = new Date(
            Date.now() - 38 * 86400000
          ).toUTCString();
      const plan = await manualGC(x, { desktop: true });
      expect(plan.blobs).toEqual([key]);
      expect((await manualGC(x, { desktop: true })).executed).toBe(false);
      const prepared = await prepareSweep(x, { desktop: true });
      await executeSweep(x, prepared.plan, prepared.epoch);
      expect(await remote.head(key)).toBeNull();
      expect(await remote.list("wugan/commits/")).toHaveLength(2);
    }
  } finally {
    a.close();
    b.close();
    await server?.close();
  }
}, 30000);
