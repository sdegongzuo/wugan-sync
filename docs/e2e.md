# 本地端到端（E2E）实测指南

本仓库固化了两层零外部服务依赖的本地端到端实测体系，均在本地回环地址（`127.0.0.1:<随机空闲端口>`）运行真实 HTTP 服务端，不依赖 Docker、MinIO 或真实云账号。

## 1. 一键运行命令

```bash
# 仅跑真实本地 HTTP（S3 + WebDAV + export CLI）协议级 E2E（CI 默认必跑）
pnpm test:e2e:http

# 跑真实 Obsidian 桌面端隔离双库 11 项全流程 E2E（需本机已安装 Obsidian）
pnpm test:e2e:obsidian

# 跳过重新构建，直接复用当前 main.js 与 dist/export.mjs
node scripts/e2e/obsidian-e2e.mjs --skip-build

# 运行完整本地 E2E（HTTP + 真实 Obsidian 双库）
pnpm test:e2e
```

若 Obsidian 不在默认探测路径，可通过环境变量指定可执行文件：

```bash
# PowerShell
$env:OBSIDIAN_BIN = "D:\app\Obsidian\Obsidian.exe"
pnpm test:e2e:obsidian
```

## 2. 两层实测架构

### 第一层：真实 HTTP 协议级 + 导出 CLI E2E（`tests/e2e-http.test.ts`、`tests/webdav.test.ts`）

- 纳入默认 `pnpm test` 与 GitHub Actions CI（`.github/workflows/ci.yml`）。
- 复用 `scripts/e2e/servers.mjs` 内嵌的纯 Node.js 本地服务端：
  - **本地 S3 服务**：真实校验 AWS SigV4 签名与 `x-amz-content-sha256`、`If-None-Match: *` 条件创建、`If-Match` 条件更新、`ListObjectsV2` 分页（`NextContinuationToken` / `start-after`）、批量删除 `Content-MD5` 校验与强 ETag。
  - **本地 WebDAV 服务**：真实校验 Basic Auth、`MKCOL` 自动建目录、`PROPFIND Depth: 1`、`If-None-Match: *`、`If-Match` 与中文路径。
- 覆盖空桶初始化、不支持 `createOnly` 时拒绝盲写、> 4 MiB 分片同步、双端并发合并、无变更探针只读列表、并发改密 `412` 拦截，以及真实子进程执行 `dist/export.mjs` 的字节 SHA-256 一致性校验。

### 第二层：真实 Obsidian 桌面端隔离双库 E2E（`scripts/e2e/obsidian-e2e.mjs`）

- **完全隔离安全机制**：
  - 使用临时目录下的独立 `--user-data-dir` 与随机空闲 `--remote-debugging-port`，绝不触碰用户主力 Obsidian 实例与 `%APPDATA%\obsidian`。
  - 单次隔离进程同时打开 `vault-a` 与 `vault-b` 两个库（共享 `app://obsidian.md` Origin），真实验证同机多 Vault 按 `app.appId` 隔离 IndexedDB 与互斥锁。
  - 结束时（含失败路径）在 `finally` 中自动终止测试进程树、关闭本地 HTTP 服务并清理临时目录。
- **11 项全链路校验清单**：
  1. 隔离双库加载最新构建的生产 `main.js`、自动信任与 `app.appId` 隔离。
  2. 真实 UI 导入配置、「测试连接」、空库初始化解锁、加密配置导出并跨库解密导入解锁。
  3. 中文路径、嵌套目录、> 4 MiB 分片大文件同步与切窗焦点自动探针对齐。
  4. 真实 CodeMirror 编辑器中文 IME 组合保护（状态栏进入 `☁ 等待停笔`、不覆盖未提交输入）与停笔后双端无感合并。
  5. 离线并发硬冲突进入收件箱（正文绝无 `<<<<<<<`）并通过真实 `ConflictModal` 解决收敛。
  6. 真实 UI 在线改密（旧口令 + 新口令）、旧口令解锁失效与新口令无缝重连。
  7. 云端删除、历史版本、回收站与设备管理。在隔离 S3 桶中放入 38 天前的孤立对象。运行 `gc-preview`，验证占用分类、大文件排行与候选清单只读展示；当前版本不开放真实删除，弹窗没有「清理远端」或「确认永久删除」按钮，孤立对象与原有对象全部保留。
  8. 凭据隔离硬门禁：检查双库磁盘 `data.json` 零敏感字段，并校验 `indexedDB.databases()` 存在两个按 `app.appId` 隔离的独立数据库。
  9. 真实子进程运行 `dist/export.mjs`，断言 Vault A、Vault B 与导出目录全部文件字节 SHA-256 100% 一致。
  10. 在文件菜单中忽略一篇笔记，从「未同步 / 已跳过」仅放行该文件。删除 5 篇已同步测试笔记，选择「从云端恢复」，等二次确认按钮出现后再确认，逐篇核对磁盘内容。
  11. 真实 Obsidian WebDAV 后端（`requestUrl` -> `WebDavStore`）双库加密同步与全程零未捕获异常校验。

## 3. 验收边界

本次 #03B 回归通过 32 个测试文件的 271 项测试和 11 项桌面双库校验。隐藏文件并发写入、恢复中断后剩余文件重新确认、移动端分片并发上限由仿真测试覆盖。

仍需在移动设备上验证切前台后 1 秒内对齐、连续打字流畅、iOS 切后台无挂死和本机 `data.json` 零敏感字段。桌面测试使用回环服务，不覆盖真实云账号与服务商部署差异。
