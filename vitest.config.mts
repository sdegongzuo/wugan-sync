import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    exclude: ["tests/e2e-http.test.ts", "tests/webdav.test.ts"],
    setupFiles: ["fake-indexeddb/auto", "./tests/setup.ts"],
  },
});
