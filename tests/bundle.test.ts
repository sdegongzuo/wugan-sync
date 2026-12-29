import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { expect, test } from "vitest";

function stubRequire() {
  function Dummy() {
    return undefined;
  }
  return new Proxy(Dummy, {
    get: (_target, key) => {
      if (key === "__esModule") return true;
      if (typeof key === "symbol") return undefined;
      return new Proxy(Dummy, {
        get: () => () => undefined,
        apply: () => undefined,
      });
    },
    apply: () => undefined,
    construct: () => new Proxy({}, { get: () => () => undefined }),
  });
}
test("production bundle loads in a VM without Buffer", async () => {
  const result = await build({
    entryPoints: ["src/main.ts"],
    bundle: true,
    write: false,
    format: "cjs",
    target: "es2020",
    external: [
      "obsidian",
      "electron",
      "fs",
      "tls",
      "net",
      "http",
      "https",
      "vm",
    ],
    define: { __WUGAN_V2__: "false" },
    treeShaking: true,
    minify: true,
    logLevel: "silent",
  });
  const code = result.outputFiles?.[0]?.text;
  if (!code) throw new Error("Missing bundle output");
  const module = { exports: {} as Record<string, unknown> };
  const sandbox: Record<string, unknown> = {
    module,
    exports: module.exports,
    require: () => stubRequire(),
    console,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
    DataView,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    crypto: globalThis.crypto,
  };
  expect(runInNewContext("typeof Buffer", sandbox)).toBe("undefined");
  runInNewContext(code, sandbox, { filename: "main.js" });
  expect(typeof module.exports.default).toBe("function");
});
