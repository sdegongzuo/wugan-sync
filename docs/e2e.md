# 本地端到端（E2E）实测指南

本仓库固化了两层零外部服务依赖的本地端到端实测体系，均在本地回环地址（`127.0.0.1:<随机空闲端口>`）运行真实 HTTP 服务端，不依赖 Docker、MinIO 或真实云账号。

## 1. 一键运行命令

```bash
# 仅跑真实本地 HTTP（S3 + WebDAV + export CLI）协议级 E2E（CI 默认必跑）
pnpm test:e2e:http

# 跑真实 Obsidian 桌面端隔离双库 12 项全流程 E2E（需本机已安装 Obsidian）
pnpm test:e2e:obsidian

# 独立截图验收，产物见 .e2e-visual/index.html
pnpm test:e2e:visual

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
  11. 社区插件配置按本机勾选同步：未勾选不接收、勾选后补拉对应 `plugins/<id>/data.json`，插件本体程序文件不传输。
  12. 真实 Obsidian WebDAV 后端（`requestUrl` -> `WebDavStore`）双库加密同步与全程零未捕获异常校验。

## 3. 验收边界

0.2.4 回归基线包含 33 个测试文件 282 项单元/仿真测试和 12 项桌面双库实测。OSS 条件写失败后的提交恢复、隐藏文件并发写入、恢复中断后剩余文件重新确认、移动端分片并发上限、3 设备并发收敛与退休轮换由仿真测试覆盖。

第 3 步「切窗焦点自动对齐」依赖测试窗口 `!document.hidden`（`scheduler.ts` 焦点同步条件）。E2E 启动参数已带 `--disable-features=CalculateNativeWinOcclusion` 避免窗口重叠遮挡被误判为隐藏；运行期间仍请不要最小化测试窗口。

### 3.1 1.0 GA（生产可用）硬门槛

显示「✓ 已同步」不等于数据一致。GA 硬门槛是以下三者以真实文件字节 SHA-256 完全一致，且无未解释的 `conflicts` 与 `.trash` 残留：所有在线设备本地文件、同步元数据（`state.files`/`seen`/冲突收件箱）、云端最新有效快照与独立只读导出目录。

### 3.2 正式发布前实机人工验收清单

| 验收项           | 操作动作                                                                 | 通过标准                                  |
| ---------------- | ------------------------------------------------------------------------ | ----------------------------------------- |
| 客户端与后端覆盖 | Windows、macOS、iOS、Android；至少 1 个真实 S3/OSS/R2 与 1 个真实 WebDAV | 全部关键项通过                            |
| 冷启动中途接入   | 500+ 笔记本地库接入同内容云端库                                          | 无假冲突、无重复上传、全端字节一致        |
| 打字与中文 IME   | 双端同时打开长文档，一端连续拼音输入、另一端触发同步                     | 无卡顿、跳光标、IME 打断或丢字            |
| 移动端切后台恢复 | 大文件或编辑中途锁屏/切后台再回前台                                      | 无挂死闪退，回前台 <1s 探针续传           |
| 弱网与断网续传   | 飞行模式编辑与改名多篇笔记后恢复联网                                     | 无致命错，联网自动补齐且字节一致          |
| 大附件与批量导入 | 一次导入 20 张图片 + 1 个 >15 MiB PDF 跨桌面与手机                       | 分片续传成功、移动端无 OOM、哈希一致      |
| 配置迁移与改密   | 桌面加密导出配置 → 移动端导入解锁；在线改密双端重连                      | 表单正常、旧口令失效、新口令恢复          |
| 配置与凭据边界   | 勾选/取消第三方插件 `data.json` 同步；检查本机 `data.json`               | 未勾选不外传，自身 `data.json` 零敏感字段 |

## 4. 一键视觉截图 E2E 验收

运行 `pnpm test:e2e:visual` 后打开 [.e2e-visual/index.html](../.e2e-visual/index.html)，点击缩略图查看原始 PNG。可用 `pnpm test:e2e:visual --out D:/Temp/wugan-visual` 指定专用目录。重复运行会覆盖同名截图和索引，比较版本时请分目录保存。默认目录已由 Git 忽略。

脚本 `scripts/e2e/visual-e2e.mjs` 默认构建插件，可加 `--skip-build` 复用 main.js。它复用第 2 节的隔离双库和本地 S3，单独运行，不包含在全量测试中。索引在所有步骤通过后写入，失败时以终端错误为准。

| 截图  | 审阅要点                                                                                                             |
| ----- | -------------------------------------------------------------------------------------------------------------------- |
| 01–02 | 桌面状态弹窗和侧边栏中的推送新增、更新、重命名、删除与拉取新增。忽略文件后跳过计数增加 1，空闲检查显示「已是最新」。 |
| 03–04 | 8 条变更默认显示 3 条，展开其余 5 项后检查长文件名。                                                                 |
| 05–06 | 重载插件后保留记录，首批 20 条，点击「显示更多」可见早期记录。                                                       |
| 07–09 | 手机竖屏抽屉、最近动态、长路径换行及清空后的空状态。                                                                 |

CDP 通过 `Page.captureScreenshot` 截取桌面容器和手机整窗。手机使用 Obsidian `app.emulateMobile(true)` 和 390 × 844 的 2 倍像素视口。脚本检查关键文案和交互，手机路径溢出时会保存第 8 张截图并报错。排版仍需看图确认，锁屏、后台挂起、软键盘和弱网重连按 3.2 节真机抽检。
