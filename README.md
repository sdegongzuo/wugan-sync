# 无感同步

一个全新的 Obsidian 同步插件（开发中），不依赖 Remotely Save 的代码。

## 开发

需要 Node.js 22+ 和 pnpm。

```bash
pnpm install
pnpm dev        # 监听构建
pnpm build      # 生产构建，输出 main.js
pnpm typecheck  # TypeScript 检查
pnpm check      # Biome 检查
```

## 本地安装

构建后，把 `main.js` 和 `manifest.json` 复制到你的 vault 目录：

```
<vault>/.obsidian/plugins/wugan-sync/
```

然后在 Obsidian 的第三方插件设置中启用「无感同步」。

## 设计文档

- [无感同步：全新同步架构设计（v1）](docs/design.md)

## 待办

- 填写 `manifest.json` 和 `LICENSE` 中的作者信息
- 按 `docs/design.md` 实现 S3 兼容后端与基础同步逻辑
- 实现设置页、状态栏和端到端加密

## 许可证

MIT
