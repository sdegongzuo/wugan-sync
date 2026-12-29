import { expect, test } from "vitest";
import {
  type Keychain,
  resolveCredentials,
  writeCredential,
} from "../src/ui/credentials";

function store(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  const keychain: Keychain = {
    getSecret: (id) => map.get(id) ?? null,
    setSecret: (id, value) => {
      map.set(id, value);
    },
  };
  return { keychain, map };
}

const refs = {
  accessKeyId: "wugan-vault-access-key-id",
  secretAccessKey: "wugan-vault-secret-access-key",
};

test("credentials typed in legacy form are used even when keychain is empty", () => {
  const { keychain } = store();
  expect(
    resolveCredentials(keychain, refs, {
      accessKeyId: "typed-id",
      secretAccessKey: "typed-secret",
    })
  ).toEqual({ accessKeyId: "typed-id", secretAccessKey: "typed-secret" });
});

test("keychain values win when present and writes are persisted", () => {
  const { keychain, map } = store({
    [refs.accessKeyId]: "stored-id",
    [refs.secretAccessKey]: "stored-secret",
  });
  expect(
    resolveCredentials(keychain, refs, {
      accessKeyId: "fallback-id",
      secretAccessKey: "fallback-secret",
    })
  ).toEqual({ accessKeyId: "stored-id", secretAccessKey: "stored-secret" });
  writeCredential(keychain, refs.accessKeyId, "new-id");
  expect(map.get(refs.accessKeyId)).toBe("new-id");
  writeCredential(keychain, refs.accessKeyId, "");
  expect(map.get(refs.accessKeyId)).toBe("");
});

test("credentials work when no keychain is available", () => {
  expect(
    resolveCredentials(undefined, refs, {
      accessKeyId: "id",
      secretAccessKey: "secret",
    })
  ).toEqual({ accessKeyId: "id", secretAccessKey: "secret" });
  expect(() =>
    writeCredential(undefined, refs.accessKeyId, "id")
  ).not.toThrow();
});
