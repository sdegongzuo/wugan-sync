# Wugan Sync

Wugan Sync is an end-to-end encrypted sync plugin for Obsidian 1.7.2 and later. It supports S3-compatible storage, Cloudflare R2, Aliyun OSS, and WebDAV. It uses a Web Crypto binary envelope and per-vault IndexedDB state. Try it in a separate test vault first and keep an offline backup.

## Features

- End-to-end encrypted file sync across desktop and mobile devices. Empty folders are skipped.
- S3-compatible storage, Cloudflare R2, Aliyun OSS, and WebDAV back ends. OSS uses generation-based AppendObject head logs and a passphrase change log, and migrates existing repositories in place on upgrade.
- Deterministic chunked uploads for large files, crash-safe outbox recovery, and line-level conflict merging.
- Causal snapshots for fast catch-up, desktop-only cleanup dry-run preview, and cloud history browsing for the current note.
- Credentials, device IDs, and derived keys stay out of the plugin's `data.json`. Encrypted configuration exports include storage credentials, so protect the export and its password.

## Local installation

Build the plugin and copy `main.js`, `manifest.json`, and `styles.css` into `<vault>/.obsidian/plugins/wugan-sync/`, then enable **Wugan Sync** in Obsidian's community plugin settings.

## First connection

1. Choose a provider. For S3-compatible services, enter the endpoint without the bucket name or path, the region, the bucket, and an optional prefix. Aliyun OSS uses bucket-name subdomains with a region such as `cn-hangzhou`; it relies on AppendObject for head logs and passphrase changes. Bucket versioning is checked on connect and unlock: enabled or suspended buckets unlock read-only with no remote writes, and unknown versioning blocks new vaults and requires explicit confirmation for existing ones. R2 uses `auto`. For WebDAV, enter the full HTTPS URL of an existing directory, the username, an app password, and an optional prefix; conditional writes and strong ETags are required.
2. Enter access credentials separately on each device. Click **Save and unlock** (保存并解锁). The first connection to an empty bucket creates the encrypted vault and starts syncing. Keep your passphrase safe; it cannot be recovered if lost.
3. Connect other devices with the same bucket, prefix, and passphrase. Starting from an empty local vault is recommended. Use **Sync now** in the command palette to check status.
4. With a note open, use **View cloud history for current note** (查看当前笔记云端历史版本) to scan historical versions from device commits, decrypt and preview them, and restore them to the current file or a copy.

Changing the passphrase requires both the old and new passphrases. It does not revoke access from already-unlocked devices.

## Everyday sync and recovery

- **Check a skipped file.** Open sync status and expand **未同步 / 已跳过**. Use **仅放行此文件** to override a custom ignore rule for one path. Size limits and protected paths still apply. Right-click a file to view its cloud history, ignore it, or prioritize it for the next sync.
- **Review bulk changes.** A batch triggers review at 20 tracked edits or deletions, or at 5 or more if they exceed 20% of tracked files. New files and renames are excluded. Restoring replaces the listed local changes with the last synced versions. Closing the prompt pauses automatic sync for this session. Use **Sync now** to review again.
- **Cloud storage analysis & cleanup preview (desktop only).** Run **云端存储分析与手动清理（先预览）** to inspect storage and review cleanup candidates and retention boundaries. This release is strictly read-only: it never deletes remote objects. Back up your vault and upgrade all devices before any future release that enables cleanup execution.

All storage endpoints must use `https://` (plain `http://` is accepted only for `localhost`, `127.0.0.1`, and `[::1]` self-testing). The backend must support atomic conditional creation (`If-None-Match: *` for S3/R2/WebDAV, `x-oss-forbid-overwrite: true` for Aliyun OSS); otherwise initialization stops to avoid splitting the vault.

Passphrase changes use a conditional write (`If-Match` on the current `vault.json` ETag) and fail with a prompt to re-enter the latest passphrase when another device changed it first. Aliyun OSS never overwrites `vault.json` after creation; passphrase changes append to `wugan/vault-meta.ndjson` and concurrent changes compete on the append position, with the losing device prompted to fetch the latest passphrase and retry. If an OSS passphrase change times out, the plugin reads the log and checks `opId` / `keyVersion` to confirm the actual result instead of replaying the old request; if the state cannot be confirmed, lock and unlock again to verify.

## Privacy and vault access

Wugan Sync enumerates vault paths through Obsidian's Vault API and uses the storage adapter for hidden files. Root-level dotfiles can sync. Add sensitive paths such as `.env` to the ignore list before connecting. Syncing Obsidian configuration and plugins is enabled by default for new setups (existing configs that explicitly disabled it keep their setting): shared settings (`app.json`, `appearance.json`, `hotkeys.json`, `core-plugins.json`, `snippets/`, `themes/`) sync across platforms, while `community-plugins.json` and `plugins/` (including plugin code and `data.json`, excluding `wugan-sync`, `workspace*.json`, and dot-prefixed entries inside plugin folders) are automatically isolated per platform under `<configDir>/.platform/<desktop|mobile>/...`. Turning off the `plugins` group switches back to per-plugin `data.json` opt-in. Note that synced plugin `data.json` files may contain API keys, tokens, or local paths, and Obsidian may need a restart to load updated plugins; disable config/plugin sync or exclude specific plugin paths if you prefer not to sync them. File contents, filenames, and directory paths are encrypted locally before upload and are sent only to the storage endpoint you configure. The storage service can still observe object sizes, counts, upload times, and device IDs and sequence numbers in heads/metadata envelopes. The plugin does not collect telemetry.

End-to-end encryption protects data in transit and in cloud storage, not data from other plugins running inside the same unlocked Obsidian instance. Changing the sync password re-wraps the vault master key without revoking devices that have already unlocked and derived subkeys.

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
pnpm typecheck        # TypeScript check
pnpm test             # run unit tests + local HTTP S3/WebDAV E2E tests
pnpm test:e2e:http    # run local HTTP protocol + export CLI E2E only
pnpm test:e2e:obsidian # run isolated dual-vault real Obsidian desktop E2E
pnpm test:e2e         # run both E2E suites
pnpm check            # Biome check
```

## 中文简介

无感同步是一个面向 Obsidian 1.7.2 及以上版本的端到端加密同步插件，支持 S3 兼容存储、Cloudflare R2、阿里云 OSS 与 WebDAV。它会枚举库内文件路径以完成整库同步，文件内容在本地加密后才上传到你配置的存储服务。OSS 使用分代 AppendObject Head 日志与改密追加日志，升级后会自动迁移已有仓库；建议保留离线备份，完整说明请参见上方英文文档。

### 常用操作

- **迁移到新设备**　在「配置迁移」中加密导出，导入后输入同步口令。导出包含云存储凭据和同步范围规则，不包含同步口令或本机密钥。旧配置缺少的范围字段沿用本机设置。
- **排查未同步文件**　打开「无感同步状态 → 未同步 / 已跳过」查看原因。自定义忽略规则可选「仅放行此文件」，体积上限和系统保护仍生效。文件右键菜单还可查看云端历史、加入同步忽略或优先同步。
- **控制隐藏文件**　根目录点文件可能参与同步，连接前请把 `.env` 等敏感文件加入忽略列表。`.obsidian` 工作区布局（`workspace*.json`）与无感同步自身始终排除。
- **同步 Obsidian 配置与插件**　新配置默认开启「同步范围 → 同步 .obsidian 配置与插件」（已显式关闭的老配置保留原值）。基础配置（`app.json`、`appearance.json`、`hotkeys.json`、`core-plugins.json`、`snippets/`、`themes/`）在桌面与移动之间共用；`community-plugins.json` 与 `plugins/`（含插件本体与 `data.json`）自动映射到 `<configDir>/.platform/<desktop|mobile>/...` 按端隔离，两边均使用默认 `.obsidian` 时也互不覆盖。可点「选择同步配置」分别调整桌面与移动端分组；迁移配置携带两端基础选项，逐插件授权仅保存在本机。
- **社区插件**　开启 `plugins` 分组时会同步其他插件的文件与完整 `data.json`（跳过 `wugan-sync` 及插件目录内点开头文件/子目录）。关闭该分组后，可按插件单独勾选 `data.json`。`data.json` 可能包含密钥、令牌或本地路径，风险提示仅根据插件 ID 判断，不能识别或过滤所有密钥；接收插件更新后可能需要重启 Obsidian。移动端默认文本体积上限（512 KB）同样适用于 `.js`/`.css`/`.json`，体积较大的插件如需在移动端同步可调高该上限。
- **处理批量变更**　已跟踪文件的修改和删除合计达到 20 个，或至少 5 个且超过已跟踪文件的 20%，会弹出清单。选择「从云端恢复」会丢弃清单中的本地修改，按本机上次同步的版本恢复。关闭弹窗会暂停本次会话的自动同步，点击「立即同步」可重新确认。云端批量删除默认也需确认，关闭该开关后仅提醒。
- **云端存储分析与清理预览（仅桌面）**　运行「云端存储分析与手动清理（先预览）」查看空间占用、最大文件与候选清理清单。当前版本严格只读，不删除任何远端对象。
- **阿里云 OSS**　Head 写入 `wugan/heads-log/` 分代 AppendObject 日志，改密追加 `wugan/vault-meta.ndjson`；旧仓库升级后自动迁移并保留历史数据。桶版本控制开启或暂停时仅允许只读解锁，无法核实时新建仓库会被拒绝，已有仓库解锁时需明确确认风险。真实云端清理仅提供只读预览。
- **保留规则**　候选清单仅统计超过 37 天且无引用的文件对象，以及满足保留期（最近 30 天或至少 1000 条提交，且需快照覆盖）的候选历史与僵尸设备。普通同步不会自动清扫。
- **重置或换桶**　「高级 → 本地恢复」可解除隔离阻断、重置本机索引或解绑远端。重置会清空待同步队列、冲突记录和本机基线，解绑还会清除已存凭据和密钥。请先备份未同步内容。

## Documentation

- [Wugan Sync architecture design (v1)](docs/design.md)
- [阿里云 OSS 配置引导](docs/aliyun-oss.md)
- [本地端到端（E2E）实测指南](docs/e2e.md)
- [开发进度与候选功能](docs/feature-backlog.md)

## License

MIT
