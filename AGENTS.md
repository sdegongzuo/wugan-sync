# 无感同步（wugan-sync）

## 目标

让用户在 Obsidian 桌面端和移动端之间自动同步笔记与附件。同步全程端到端加密，保护未保存的编辑，遇到冲突或中断时保留可恢复的数据。

区分目标和手段。选择实现方案时，以用户实际获得的同步效果和数据安全为准。

## 决策

架构与协议细节以 [设计文档](docs/design.md) 为唯一事实来源。

### 同步行为

- 支持从空库开始。默认忽略 `.obsidian/**`，配置按平台选择，社区插件的 `data.json` 逐插件授权。
- 桌面窗口隐藏后，本地变更仍触发同步，无变更时不轮询。移动端进入后台时温和中止同步，回到前台后检查远端变化。
- 并发修改优先于删除，无法安全合并时保留双方版本。批量删除和修改默认需要确认。
- 正式版云端清理仅开放存储分析与只读预览，禁止自动后台清理和实际清扫。

### 工程约束

1. **零 Node.js / Electron 专属依赖**：`src/` 严禁引入 `fs`、`path`、`crypto`、`buffer` 等 Node 内置模块或 Electron API，仅使用标准 Web API 与 Obsidian API。路径 NFC 规范化必须调用 `canonicalPath.normalize("NFC")`（`String.prototype.normalize`），严禁引入 Node `path`。
2. **严格模块边界**：
   - `src/core/`：纯类型、错误、路径规范化、因果向量与编解码，**严禁导入 `obsidian`**。
   - `src/crypto/`：仅做 Web Crypto 加密/解密与分片编解码，**严禁接触网络或 Obsidian API**。
   - `src/remote/`：仅实现 `RemoteStore` 与 S3/OSS 适配，不包含同步业务逻辑。
   - `src/main.ts`：仅做依赖组装与 Obsidian 生命周期注册。
3. **多 Vault 隔离与凭据隔离**：
   - 所有本地存储与锁必须按 Obsidian `app.appId` 隔离（IndexedDB 库名 `wugan-sync-${app.appId}`、锁名 `wugan-sync:${app.appId}`、`localStorage` 降级前缀 `wugan-sync:${app.appId}:*`），严禁全局单库导致多 Vault 串台。
   - `deviceId`、S3 `accessKeyId`/`secretAccessKey`、以及 `extractable: false` 的派生子密钥 `contentKey`/`metaKey` **绝不能写入 `.obsidian/plugins/wugan-sync/data.json`**。
4. **加密信封与改密约束**：
   - 所有加密对象统一采用 **18B 明文头二进制信封**（`magic(4B: "WGN1") || objectType(1B) || flags(1B) || nonce(12B) || ciphertext || tag(16B)`），所有 AEAD nonce 统一 96-bit（12B），`blobId = SHA-256(完整存储对象字节)`。
   - 信封加密使用随机 32B `vaultMasterKey` + `PBKDF2-SHA256`（600k）包裹 `wrappedMasterKey` + `keyCheck`；日常仅存不可导出子密钥（老 WebView 不支持 IDB 存 `CryptoKey` 时降级内存驻留），**改密强制要求输入旧口令 + 新口令**临时解包重包后立即清零原字节。
   - v1 不引入 Argon2id WASM Worker；空桶初始化 `vault.json` 通过 `put(..., { createOnly: true })` 按 provider 映射（S3/R2 `If-None-Match: *`，阿里云 OSS `x-oss-forbid-overwrite: true`），不支持时回读校验 `vaultId` 兜底。
5. **大文件独立分片与 Outbox 幂等**：
   - 明文 `> 4 MiB` 必须拆分为独立 4 MiB 加密分片对象 + 加密 `ChunkManifest`；单次 `requestUrl` 负载严格 `<= 4 MiB + 34 B`，**不使用 S3 Multipart Upload**。
   - `OutboxEntry` 持久化 16B `fileSeedBase64`，通过 `HKDF-SHA256` 确定性派生 12B `manifestNonce` 与各 `chunkNonce(i)`，确保崩溃重启后 `blobId` 比特级一致。
6. **本地状态与兼容约束**：
   - 每个 Vault 的 IndexedDB 仅保留 5 张表（`meta`、`files`、`pending`、`outbox`、`textBaseCache`）；`textBaseCache` 仅 gzip 缓存本机 Markdown 文本基线（20–50 MiB LRU），**不缓存二进制附件，不建 `blobsMeta` 表，不维护独立 Lamport 时钟**。
   - 严禁使用正则 lookbehind（`(?<=...)`，iOS < 16.4 报错）；`Intl.Segmenter` 与 `navigator.locks` 必须做特性检测并提供降级路径（TTL 租约锁 / 标点切分）。
7. **冲突与编辑器安全**：
   - 路径强制 NFC 规范化并维护 `foldPath` 索引。v1 不同步空文件夹。
   - **绝不向活跃编辑器插入 `<<<<<<<`**；输入法组合（IME）期间绝不覆盖文档。
8. 任何手动清扫实现都必须扫描全部现存 commit，并在删除前通过 `PreSweepRecheck` 复核。
9. 仅在必要时写注释，并为注释编号。
10. 使用 Node.js 22+ 和 pnpm，插件兼容 Obsidian 1.7.2 及以上版本。交付前须通过 `pnpm typecheck && pnpm check && pnpm test && pnpm build`。
