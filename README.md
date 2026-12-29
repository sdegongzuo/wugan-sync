# 无感同步

面向 Obsidian 1.5.0 及以上版本的加密同步插件（开发中）。支持 S3 兼容存储、R2 和阿里云 OSS。建议先在独立测试库中验证，并保留离线备份。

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

构建后，把 `main.js` 和 `manifest.json` 复制到你的 vault 目录：

```
<vault>/.obsidian/plugins/wugan-sync/
```

然后在 Obsidian 的第三方插件设置中启用「无感同步」。

## 首次连接

1. 在插件设置中选择服务商，填写服务地址、区域、桶名和可选前缀。服务地址不含桶名和路径。OSS 使用桶名子域名，区域示例为 `cn-hangzhou`，R2 使用 `auto`。
2. 在每台设备上分别填写访问凭据。点击「保存并解锁」，首次连接空桶会创建加密仓库并启动同步。请妥善保存口令，遗失后无法恢复。
3. 其他设备使用同一桶、前缀和口令接入。建议先从空库接入。使用命令面板的「立即同步」检查状态。

设备 ID、访问凭据和不可导出的派生密钥存储在按 Vault 隔离的 IndexedDB。无法持久化密钥时，重启后需重新解锁。改密需提供旧口令和新口令，不会撤销已解锁设备的访问权限。

清理仅能在桌面端手动操作。命令面板的 Dry-run 会预览候选项，输入 `DELETE` 并确认后才执行。日常同步不会自动清理远端对象。

## 设计文档

- [无感同步：全新同步架构设计（v1）](docs/design.md)

## 许可证

MIT
