# Wugan Sync

Wugan Sync is an end-to-end encrypted sync plugin for Obsidian 1.6.6 and later. It supports S3-compatible storage, Cloudflare R2, Aliyun OSS, and WebDAV. It uses a Web Crypto binary envelope and per-vault IndexedDB state. Try it in a separate test vault first and keep an offline backup.

## Features

- End-to-end encrypted file and folder sync across desktop and mobile devices.
- S3-compatible storage, Cloudflare R2, Aliyun OSS, and WebDAV back ends.
- Deterministic chunked uploads for large files, crash-safe outbox recovery, and line-level conflict merging.
- Causal snapshots for fast catch-up, desktop-only manual cleanup, and cloud history browsing for the current note.
- Credentials, device IDs, and non-extractable derived keys live in vault-isolated IndexedDB storage, never in `data.json`.

## Local installation

Build the plugin and copy `main.js`, `manifest.json`, and `styles.css` into `<vault>/.obsidian/plugins/wugan-sync/`, then enable **Wugan Sync** in Obsidian's community plugin settings.

## First connection

1. Choose a provider. For S3-compatible services, enter the endpoint without the bucket name or path, the region, the bucket, and an optional prefix. Aliyun OSS uses bucket-name subdomains with a region such as `cn-hangzhou`. R2 uses `auto`. For WebDAV, enter the full HTTPS URL of an existing directory, the username, an app password, and an optional prefix; conditional writes and strong ETags are required.
2. Enter access credentials separately on each device. Click **Save and unlock** (保存并解锁). The first connection to an empty bucket creates the encrypted vault and starts syncing. Keep your passphrase safe; it cannot be recovered if lost.
3. Connect other devices with the same bucket, prefix, and passphrase. Starting from an empty local vault is recommended. Use **Sync now** in the command palette to check status.
4. With a note open, use **View cloud history for current note** (查看当前笔记云端历史版本) to scan historical versions from device commits, decrypt and preview them, and restore them to the current file or a copy.

Changing the passphrase requires both the old and new passphrases. It does not revoke access from already-unlocked devices.

Standard builds support manual cleanup on desktop only. The command-palette dry run previews candidates, and deletion runs only after entering `DELETE`. Daily sync never deletes remote objects automatically.

## Privacy and vault access

Wugan Sync enumerates vault file paths (`vault.getFiles`) to detect local changes and synchronize files. This full enumeration is required for whole-vault sync. File contents are encrypted locally before upload and are sent only to the object storage or WebDAV endpoint you configure. The plugin does not collect telemetry and does not contact any other server.

## Experimental v2 build

`pnpm build:v2` outputs the plugin and manifest to `dist/v2/` using the same plugin ID and encryption format. Try it only in a separate test vault. Back up first, upgrade all devices, and confirm your back end supports conditional deletion. After unlocking on desktop, enable periodic checks in settings and enter `DELETE` under **v2 auto cleanup**. Authorization is stored only on the current device and vault, and is off by default.

When a sync succeeds with no pending changes, a full scan runs at most once every 24 hours and may increase request costs. It only deletes orphaned objects older than 37 days that were confirmed by two scans at least 24 hours apart. Device records and commit history still require manual cleanup. The scan aborts on concurrent changes, and deleted objects cannot be rolled back.

## Standalone read-only export

Run `pnpm build:export` to produce a standalone `dist/export.mjs` that only needs Node.js 22+. Prepare the plugin's `data.json`, verify the endpoint and prefix in it, and provide `WUGAN_USER` (access ID or WebDAV username), `WUGAN_SECRET` (secret key or app password), and `WUGAN_PASSWORD` (sync passphrase) through process environment variables. A read-only account is recommended, and avoid writing credentials into shell history.

```bash
node dist/export.mjs data.json ./restored-vault
```

The target directory must not exist yet, and its parent must exist. The tool decrypts and replays the whole vault in memory, so allow enough memory. The export is plaintext; protect the target directory. A disk write failure may leave partial files; retry with a new directory.

## Development

Requires Node.js 22+ and pnpm.

```bash
pnpm install
pnpm dev        # watch build
pnpm build      # production build, outputs main.js
pnpm typecheck  # TypeScript check
pnpm test       # run tests
pnpm check      # Biome check
```

## 中文简介

无感同步是一个面向 Obsidian 1.6.6 及以上版本的端到端加密同步插件，支持 S3 兼容存储、Cloudflare R2、阿里云 OSS 和 WebDAV。它会枚举库内文件路径以完成整库同步，文件内容在本地加密后才上传到你配置的存储服务。建议先在独立测试库中验证并保留离线备份，完整说明请参见上方英文文档。

## Design document

- [Wugan Sync architecture design (v1)](docs/design.md)
- [阿里云 OSS 配置引导](docs/aliyun-oss.md)

## License

MIT
