import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/e2e-http.test.ts", "tests/webdav.test.ts"],
    exclude: [],
    setupFiles: ["fake-indexeddb/auto", "./tests/setup.ts"],
  },
});
