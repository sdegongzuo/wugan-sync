# Wugan Sync (无感同步)

Wugan Sync is an end-to-end encrypted sync plugin for Obsidian 1.5.0 and later. It supports S3-compatible storage, Cloudflare R2, Aliyun OSS, and WebDAV, with a Web Crypto binary envelope and per-vault IndexedDB state. Try it in a separate test vault first and keep an offline backup.

To install locally, build the plugin and copy `main.js`, `manifest.json`, and `styles.css` into `<vault>/.obsidian/plugins/wugan-sync/`, then enable **Wugan Sync** in Obsidian's community plugin settings.

详见下方中文说明。

面向 Obsidian 1.5.0 及以上版本的加密同步插件（开发中）。支持 S3 兼容存储、R2、阿里云 OSS 和 WebDAV。建议先在独立测试库中验证，并保留离线备份。

## 开发

需要 Node.js 22+ 和 pnpm。

```bash
pnpm install
pnpm dev        # 监听构建
pnpm build      # 生产构建，输出 main.js
pnpm typecheck  # TypeScript 检查
pnpm test       # 运行测试
pnpm check      # Biome 检查
```

## 本地安装

构建后，把 `main.js`、`manifest.json` 和 `styles.css` 复制到你的 vault 目录：

```
<vault>/.obsidian/plugins/wugan-sync/
```

然后在 Obsidian 的第三方插件设置中启用「无感同步」。

## 首次连接

1. 选择服务商。S3 类服务填写不含桶名和路径的服务地址、区域、桶名和可选前缀。OSS 使用桶名子域名，区域示例为 `cn-hangzhou`，R2 使用 `auto`。WebDAV 填已有目录的完整 HTTPS 地址、用户名、应用密码和可选前缀，要求支持条件写入和强 ETag。
2. 在每台设备上分别填写访问凭据。点击「保存并解锁」，首次连接空桶会创建加密仓库并启动同步。请妥善保存口令，遗失后无法恢复。
3. 其他设备使用同一桶、前缀和口令接入。建议先从空库接入。使用命令面板的「立即同步」检查状态。
4. 打开一篇笔记后，使用命令面板的「查看当前笔记云端历史版本」可扫描各设备提交中的历史版本，解密预览并恢复为当前文件或副本。

设备 ID、访问凭据和不可导出的派生密钥存储在按 Vault 隔离的 IndexedDB。无法持久化密钥时，重启后需重新解锁。改密需提供旧口令和新口令，不会撤销已解锁设备的访问权限。

常规构建仅支持桌面端手动清理。命令面板的 Dry-run 会预览候选项，输入 `DELETE` 并确认后才执行。日常同步不会自动清理远端对象。

## v2 实验构建

`pnpm build:v2` 将插件和清单单独输出到 `dist/v2/`，使用原插件 ID 和加密格式。建议仅在独立测试库试用。启用前先备份、更新所有设备，确认后端支持条件删除。桌面端解锁后，在设置中打开定时检查，并在「v2 自动清理」中输入 `DELETE`。授权仅保存在当前设备的当前库，默认关闭。

成功同步且无待处理变更时，每隔至少 24 小时全量扫描一次，可能增加请求费用。仅清理连续两次确认且超过 37 天的孤立对象，设备记录和提交历史仍需手动清理。出现并发变更时中止，已删除的对象无法回滚。

## 独立只读导出

运行 `pnpm build:export` 得到可独立复制的 `dist/export.mjs`，只需 Node.js 22+。准备插件的 `data.json`，先核对其中的服务地址和前缀，通过进程环境变量提供 `WUGAN_USER`（访问 ID 或 WebDAV 用户名）、`WUGAN_SECRET`（密钥或应用密码）和 `WUGAN_PASSWORD`（同步口令）。建议使用只读账号，避免将凭据写入命令历史。

```bash
node dist/export.mjs data.json ./restored-vault
```

目标目录必须尚不存在，父目录须已存在。工具在内存中解密并回放整个仓库，需预留足够内存。导出结果为明文，请保护目标目录。磁盘写入失败时可能留下部分文件，重试请用新目录。

## 设计文档

- [无感同步：全新同步架构设计（v1）](docs/design.md)

## 许可证

MIT
