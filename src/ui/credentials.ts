export type Credentials = {
  accessKeyId: string;
  secretAccessKey: string;
};
export type Keychain = {
  getSecret(id: string): string | null;
  setSecret(id: string, value: string): void;
};
export type CredentialRefs = Credentials;
export function resolveCredentials(
  store: Keychain | undefined,
  refs: CredentialRefs,
  fallback: Credentials
): Credentials {
  const read = (key: keyof Credentials) => {
    if (store) {
      try {
        const value = store.getSecret(refs[key]);
        if (value) return value;
      } catch {}
    }
    return fallback[key] ?? "";
  };
  return {
    accessKeyId: read("accessKeyId"),
    secretAccessKey: read("secretAccessKey"),
  };
}
export function writeCredential(
  store: Keychain | undefined,
  id: string,
  value: string
) {
  if (!store) return;
  try {
    if (store.getSecret(id) !== value) store.setSecret(id, value);
  } catch {}
}
