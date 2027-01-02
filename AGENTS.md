# 无感同步（wugan-sync）

## 目标

让用户在 Obsidian 桌面端和移动端之间自动同步笔记与附件。同步全程端到端加密，保护未保存的编辑，遇到冲突或中断时保留可恢复的数据。

区分目标和手段。选择实现方案时，以用户实际获得的同步效果和数据安全为准。

## 决策

架构与协议细节以 [设计文档](docs/design.md) 为唯一事实来源。

### 同步行为

- 支持从空库开始。默认开启 `.obsidian` 配置与插件同步（显式关闭的老配置保留原值），永久排除 `workspace*.json` 与 `plugins/wugan-sync/**`；基础配置（`app.json`、`appearance.json`、`hotkeys.json`、`core-plugins.json`、`snippets/`、`themes/`）双端共用，`community-plugins.json` 与 `plugins/`（含本体与 `data.json`）通过 `<configDir>/.platform/<desktop|mobile>/...` 按端自动隔离，关闭全量插件分组后仍支持逐插件授权 `data.json`。
- 桌面窗口隐藏后，本地变更仍触发同步，无变更时不轮询。移动端进入后台时温和中止同步，回到前台后检查远端变化。
- 并发修改优先于删除，无法安全合并时保留双方版本。批量删除和修改默认需要确认。
- 正式版云端清理仅开放存储分析与只读预览，禁止常规/自动后台云端清扫与任何未激活候选前缀删除；唯一例外是密钥纪元撤销后用户手动确认且通过 `PreSweepRecheck` 的已退役旧纪元固定前缀清扫。
- 密钥纪元切钥/加入边界遵循 `docs/design.md` 16.1 的 C8-1、C8-2 与 C-BOUND-1/2/3：只约束 0.4.0+ 本插件客户端；裸 Head 写者未确认迁移锁不存在不清 Outbox；同 Vault 单实例但实例内仍靠 CAS/事务/owner；切钥发起本机须 C7 全净 + 磁盘可信扫描同步干净（C7 为只读核验，绝不自动 pull/push 删除差异，由用户显式普通同步处理）；只有严格 fresh 空库可免三方 join，跨纪元未完成 `epochReadyForSync` 或有 join/fresh marker 时普通同步与写入口一律拒绝（内部显式 permit 除外）；远端有效纪元已变或本机 pin 更高时旧会话 push/pull 同样拒绝。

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
8. 任何手动清扫实现都必须扫描全部现存 commit 并逐一验证属于当前纪元，在生成计划、恢复执行、每一批 DELETE（每批 ≤50 key）前及最终完成前通过 `PreSweepRecheck` 复核（桶版本控制严格为 `disabled`、`认证根根快照 ∪ T_now ∪ R 并发冲突 ∪ 本地冲突` 新纪元 `BlobRef` 全部分片真实下载核验、根初始 commit 与 admission bootstrap 双承诺一致且密文哈希匹配）。唯一允许的远端 DELETE 是已激活且已被后续认证纪元取代的旧纪元固定前缀；绝不删除未激活候选前缀，`EpochSweepTx` 以普通 JSON 持久化固定候选清单、游标与删除哈希链，新增残留须由用户重新确认新 `planSha256`（文案不得宣称外部迟到写入已清除）。
9. 仅在必要时写注释，并为注释编号。
10. 使用 Node.js 22+ 和 pnpm，插件兼容 Obsidian 1.7.2 及以上版本。交付前须通过 `pnpm typecheck && pnpm check && pnpm check:tests && pnpm test && pnpm build`；改动网络层/WebDAV/v1→v2/导出 CLI 时追加 `pnpm test:e2e:http`（默认 `pnpm test` 仅跑 L1，L4 黑盒永不进入默认 `pnpm test` 或 CI）。
11. UI 严禁直接赋值 `el.style.*`（社区审核 `obsidianmd/no-static-styles-assignment` 报 Error），统一改用 CSS 类、`setCssProps` 或 `setCssStyles`。若 `pnpm check` 退出码非 0 却被输出过滤隐藏详情，用 `rtk bypass pnpm exec biome check --diagnostic-level=error .` 定位。改动默认建库或核心弹窗流程时，发版前需跑 `pnpm test:e2e:obsidian`（v1 已停止常规同步与新建，WebDAV 默认不声明 `supportsPutIfMatch`，桌面 E2E 仅验预置 v2 只读拉取与拒绝写入）。
12. **测试防劣化约定**（由 `scripts/check-test-hygiene.mjs` / `pnpm check:tests` 与 CI 守卫）：
    - 新夹具一律复用 `tests/helpers/v2-fixture.ts`（纯信封用 `createEnvelopeKeysOnly()`，进 `SyncEngine` 用 `createV2VaultSnapshot()` 或 `beforeAll` 单次种子），**禁止**反复调 v1 `connect()` 触发 `delay(500)`；禁止私建 `class FakeEl`/`MockEl` 或本地 `memDisk`/`textDisk`/`auditMemDisk`（统一复用 `tests/helpers/obsidian-dom.ts` 与 `tests/helpers/mem-disk.ts`）。
    - 强制真 600k 清单（10 个密码学/升级/E2E 文件 + `epoch-cutover-real-kdf.test.ts`）严禁 mock `src/crypto/pbkdf2`；凡启用 `fast-kdf` 的测试文件必须保留 `afterAll(() => expect(kdfMock.calls).toBeGreaterThan(0))` 探针。
    - 禁止新建 `dot-review-round*.test.ts`、禁止遗留 `console.log`、非真 600k/E2E 文件超时上限 `30_000`；单文件超过 ~1200 行或单跑 `> 15s` 时按主题拆分保持并行，CI L1 软预算为总计 `45s` / 单文件 `15s`。
13. **完成任务后自动提交并推送**：每个独立任务通过必要门禁后，自动执行 `git commit` 与 `git push`（仅暂存本任务相关改动，不得混入工作区无关或并发会话的未验证修改、构建产物外的临时文件）。
