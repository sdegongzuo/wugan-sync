import { expect, test } from "vitest";
import manifest from "../manifest.json";
import pkg from "../package.json";
import versions from "../versions.json";

test("release compatibility", () => {
  expect(manifest.version).toBe(pkg.version);
  expect(manifest.minAppVersion).toBe("1.5.0");
  expect(versions).toMatchObject({ [pkg.version]: manifest.minAppVersion });
  expect(manifest.isDesktopOnly).toBe(false);
});
