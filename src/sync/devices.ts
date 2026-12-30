import { parse } from "valibot";
import {
  DeviceHead,
  DeviceProfile,
  DeviceRetirement,
  GcState,
} from "../core/schema";
import { decode } from "../crypto/bytes";
import {
  decodeMetadata,
  encodeMetadata,
  type MetadataType,
} from "../crypto/envelope";
import { RemoteError } from "../remote/store";
import type { SyncEngine } from "./engine";
import { headKey, heads } from "./protocol";

export const devicesRoot = "wugan/devices/";
export const retiredRoot = "wugan/retired/";
export const gcStateKey = "wugan/gc/state.json.gz.enc";
export const deviceProfileKey = (id: string) =>
  `${devicesRoot}${id}.json.gz.enc`;
export const retiredKey = (id: string) => `${retiredRoot}${id}.json.gz.enc`;
const profilePattern =
  /^wugan\/devices\/([a-zA-Z0-9_-]{1,128})\.json\.gz\.enc$/;
const retiredPattern =
  /^wugan\/retired\/([a-zA-Z0-9_-]{1,128})\.json\.gz\.enc$/;
const binary = "application/octet-stream";
export type DeviceStatus = "active" | "retired";
export type DeviceInfo = {
  deviceId: string;
  name?: string;
  platform?: string;
  lastActiveAtMs?: number;
  lastSeenAtMs?: number;
  status: DeviceStatus;
  retiredAtMs?: number;
  retiredBy?: string;
};
const platformLabels: Record<string, string> = {
  windows: "Windows 桌面",
  macos: "macOS 桌面",
  linux: "Linux 桌面",
  ios: "iOS",
  android: "Android",
};
export function platformLabel(platform?: string) {
  if (!platform) return "";
  return platformLabels[platform.toLowerCase()] ?? platform;
}
export function formatDeviceLabel(
  device: DeviceInfo | undefined,
  fallbackId: string,
  selfId?: string
) {
  const id = device?.deviceId ?? fallbackId;
  const shortId = `#${id.slice(0, 8)}`;
  if (selfId && id === selfId) {
    return device?.name
      ? `${device.name}（本机 ${shortId}）`
      : `本机 ${shortId}`;
  }
  if (device?.name) return `${device.name} ${shortId}`;
  const platform = platformLabel(device?.platform);
  if (platform) return `${platform} ${shortId}`;
  return `未知设备 ${shortId}`;
}
async function readEncrypted(
  e: SyncEngine,
  key: string,
  type: MetadataType,
  signal?: AbortSignal
): Promise<unknown> {
  const obj = await e.remote.get(key, { signal });
  if (!obj) return null;
  return decodeMetadata(
    e.session.keys.metaKey,
    e.session.vaultId,
    type,
    new Uint8Array(obj.body)
  );
}
export async function readDeviceProfile(
  e: SyncEngine,
  deviceId: string,
  signal?: AbortSignal
) {
  const raw = await readEncrypted(e, deviceProfileKey(deviceId), 6, signal);
  if (raw === null) return null;
  const profile = parse(DeviceProfile, raw);
  if (
    !profile ||
    profile.vaultId !== e.session.vaultId ||
    profile.deviceId !== deviceId
  )
    return null;
  return profile;
}
export async function readDeviceRetirement(
  e: SyncEngine,
  deviceId: string,
  signal?: AbortSignal
) {
  const raw = await readEncrypted(e, retiredKey(deviceId), 7, signal);
  if (raw === null) return null;
  const retired = parse(DeviceRetirement, raw);
  if (
    !retired ||
    retired.vaultId !== e.session.vaultId ||
    retired.deviceId !== deviceId
  )
    return null;
  return retired;
}
export async function listRetirements(e: SyncEngine, signal?: AbortSignal) {
  const out: DeviceRetirement[] = [];
  for (const obj of await e.remote.list(retiredRoot, { signal })) {
    const match = retiredPattern.exec(obj.key);
    if (!match) continue;
    try {
      const retired = await readDeviceRetirement(e, match[1], signal);
      if (retired) out.push(retired);
    } catch {}
  }
  return out;
}
export async function writeOwnProfile(
  e: SyncEngine,
  input: { name?: string; platform?: string; lastSeenAtMs?: number },
  signal?: AbortSignal
) {
  e.assertWritable();
  const name = input.name?.trim().slice(0, 64) || undefined;
  const platform = input.platform?.trim().slice(0, 32) || undefined;
  const now = Date.now();
  const profile = parse(DeviceProfile, {
    formatVersion: 1,
    vaultId: e.session.vaultId,
    deviceId: e.deviceId,
    ...(name ? { name } : {}),
    ...(platform ? { platform } : {}),
    lastSeenAtMs: input.lastSeenAtMs ?? now,
    updatedAtMs: now,
  });
  const bytes = await encodeMetadata(
    e.session.keys.metaKey,
    e.session.vaultId,
    6,
    profile
  );
  await e.remote.put(deviceProfileKey(e.deviceId), bytes.buffer, binary, {
    signal,
  });
  return profile;
}
export async function ensureOwnProfile(
  e: SyncEngine,
  platform: string,
  signal?: AbortSignal
) {
  const existing = await readDeviceProfile(e, e.deviceId, signal);
  return writeOwnProfile(e, { name: existing?.name, platform }, signal);
}
export async function updateOwnName(
  e: SyncEngine,
  name: string,
  signal?: AbortSignal
) {
  const existing = await readDeviceProfile(e, e.deviceId, signal);
  return writeOwnProfile(e, { name, platform: existing?.platform }, signal);
}
export async function retireDevice(
  e: SyncEngine,
  targetId: string,
  signal?: AbortSignal
) {
  e.assertWritable();
  if (targetId === e.deviceId) throw new Error("不能标记本机为遗失或淘汰");
  const existing = await readDeviceRetirement(e, targetId, signal);
  if (existing) return existing;
  const retirement = parse(DeviceRetirement, {
    formatVersion: 1,
    vaultId: e.session.vaultId,
    deviceId: targetId,
    retiredAtMs: Date.now(),
    retiredBy: e.deviceId,
  });
  const bytes = await encodeMetadata(
    e.session.keys.metaKey,
    e.session.vaultId,
    7,
    retirement
  );
  try {
    await e.remote.put(retiredKey(targetId), bytes.buffer, binary, {
      signal,
      createOnly: true,
    });
    return retirement;
  } catch (err) {
    if (!(err instanceof RemoteError && [409, 412].includes(err.status)))
      throw err;
    const raced = await readDeviceRetirement(e, targetId, signal);
    if (raced) return raced;
    throw err;
  }
}
export type GcStateRecord = { state: GcState; etag?: string };
export async function readGcState(
  e: SyncEngine,
  signal?: AbortSignal
): Promise<GcStateRecord> {
  const obj = await e.remote.get(gcStateKey, { signal });
  if (obj && (!obj.etag || obj.etag.startsWith("W/")))
    throw new Error("清理状态缺少强 ETag");
  if (!obj)
    return {
      state: parse(GcState, {
        formatVersion: 1,
        vaultId: e.session.vaultId,
        epoch: 0,
      }),
      etag: undefined,
    };
  const state = parse(
    GcState,
    await decodeMetadata(
      e.session.keys.metaKey,
      e.session.vaultId,
      8,
      new Uint8Array(obj.body)
    )
  );
  if (state.vaultId !== e.session.vaultId) throw new Error("Invalid GC state");
  return { state, etag: obj.etag };
}
export async function writeGcState(
  e: SyncEngine,
  state: GcState,
  etag?: string,
  signal?: AbortSignal
) {
  const bytes = await encodeMetadata(
    e.session.keys.metaKey,
    e.session.vaultId,
    8,
    state
  );
  const result = await e.remote.put(gcStateKey, bytes.buffer, binary, {
    signal,
    ...(etag ? { ifMatch: etag } : { createOnly: true }),
  });
  return result.etag;
}
export async function updateGcState(
  e: SyncEngine,
  update: (state: GcState) => GcState,
  signal?: AbortSignal
) {
  for (let attempt = 0; ; attempt++) {
    if (attempt >= 8) throw new Error("GC state update conflict");
    const current = await readGcState(e, signal);
    const next = update(current.state);
    if (JSON.stringify(next) === JSON.stringify(current.state)) return current;
    try {
      const etag = await writeGcState(e, next, current.etag, signal);
      return { state: next, etag };
    } catch (err) {
      if (err instanceof RemoteError && [409, 412].includes(err.status))
        continue;
      throw err;
    }
  }
}
export async function listDevices(
  e: SyncEngine,
  signal?: AbortSignal
): Promise<DeviceInfo[]> {
  const { remote } = e;
  const devices = new Map<string, DeviceInfo>();
  const ensure = (id: string) => {
    let info = devices.get(id);
    if (!info) {
      info = { deviceId: id, status: "active" };
      devices.set(id, info);
    }
    return info;
  };
  const headObjects = await remote.list(heads, { signal });
  for (const obj of headObjects) {
    const id = obj.key.slice(heads.length, -5);
    if (obj.key !== headKey(id)) continue;
    try {
      const res = await remote.get(obj.key, { signal, etag: obj.etag });
      if (!res) continue;
      const head = parse(
        DeviceHead,
        JSON.parse(decode(new Uint8Array(res.body)))
      );
      if (head.deviceId !== id) continue;
      const info = ensure(id);
      info.lastActiveAtMs = head.updatedAtMs;
      if (head.status === "retired") info.status = "retired";
    } catch {}
  }
  const profiles = await remote.list(devicesRoot, { signal });
  for (const obj of profiles) {
    const match = profilePattern.exec(obj.key);
    if (!match) continue;
    try {
      const profile = await readDeviceProfile(e, match[1], signal);
      if (!profile) continue;
      const info = ensure(profile.deviceId);
      if (profile.name) info.name = profile.name;
      if (profile.platform) info.platform = profile.platform;
      if (profile.lastSeenAtMs !== undefined)
        info.lastSeenAtMs = profile.lastSeenAtMs;
    } catch {}
  }
  const retirements = await remote.list(retiredRoot, { signal });
  for (const obj of retirements) {
    const match = retiredPattern.exec(obj.key);
    if (!match) continue;
    try {
      const retired = await readDeviceRetirement(e, match[1], signal);
      if (!retired) continue;
      const info = ensure(retired.deviceId);
      info.status = "retired";
      info.retiredAtMs = retired.retiredAtMs;
      info.retiredBy = retired.retiredBy;
    } catch {}
  }
  ensure(e.deviceId);
  return [...devices.values()].sort((a, b) => {
    if (a.deviceId === e.deviceId) return -1;
    if (b.deviceId === e.deviceId) return 1;
    return (
      (b.lastSeenAtMs ?? b.lastActiveAtMs ?? 0) -
        (a.lastSeenAtMs ?? a.lastActiveAtMs ?? 0) ||
      (b.lastActiveAtMs ?? 0) - (a.lastActiveAtMs ?? 0) ||
      (a.deviceId < b.deviceId ? -1 : 1)
    );
  });
}
export async function loadDeviceLabeler(e: SyncEngine, signal?: AbortSignal) {
  const devices = await listDevices(e, signal);
  const map = new Map(devices.map((item) => [item.deviceId, item]));
  return {
    devices,
    label: (deviceId: string) =>
      formatDeviceLabel(map.get(deviceId), deviceId, e.deviceId),
  };
}
