# 无感同步（wugan-sync）真实 OSS 黑盒测试指引

> 适用版本：wugan-sync 0.4.x+ · 协议基线：`docs/design.md` · 工程约束：`AGENTS.md`
> 来源：Gemini（Neon / 任务模式）2027-01-02 两轮方案评审（基线 `main@cb2305c`）；已按仓库源码与 `docs/oss-blackbox/` 逐项核对。
> 历史证据：[真实 OSS 黑盒验收记录](../oss-blackbox/README.md)（2027-01-02，基线 `68e1cbb`，仅覆盖 v1 + 真实 OSS）。

## 1. 适用范围与边界

### 1.1 覆盖目标

本指引用于 **Windows 桌面端（NTFS 大小写不敏感）+ 真实阿里云 OSS** 的黑盒验收，专门捕捉自动化单测（内存盘 / `fake-indexeddb` / 本地 Mock HTTP）无法覆盖的真实环境问题：

- Windows NTFS 大小写不敏感与 Obsidian 文件事件/重命名竞态；
- Electron / Obsidian 宿主生命周期（正常退出、进程树强杀、SecretStorage 持久化、同 Profile 多 Vault 隔离）；
- 真实阿里云 OSS 协议细节（`x-oss-forbid-overwrite`、`AppendObject` 位置并发、桶版本控制核验、公网时序）；
- 独立只读导出工具 `dist/export.mjs` 与双端磁盘的三方字节 SHA-256 一致性；
- 引擎级真实 OSS 组合实验（多端并发重命名、跨平台配置目录隔离、离线等长同 mtime 恢复）。

### 1.2 明确边界（Non-Goals）

- **严禁执行远端 DELETE 或真实云端清扫**：遵循 `AGENTS.md` 与 `docs/design.md` §6.7/§16.1，正式版常规云端清理仅开放只读预览；本指引全程禁止发出任何 `DELETE` 或 S3 批量删除（`POST ?delete`）请求。
- **绝不进入默认 `pnpm test` 或 CI**：本指引为发版前与高危修复后的手动黑盒验收门禁。
- **当前未覆盖范围**：iOS/Android 真机后台挂起、万级文件长时压测、密钥纪元撤销后的真实旧纪元手动清扫（需专项审批）。
- **历史验证范围说明**：`docs/oss-blackbox/`（2027-01-02，基线 `68e1cbb`）仅实测了 **v1 单口令 + 真实 OSS**。本指引中涉及 **v2（2SKD）默认建库与 v1→v2 原地升级（BB-14）** 的条目为**待补未验证场景**，其通过判据依据 `docs/design.md` §15 编写，尚未在真实 OSS 跑通。

## 2. 环境与安全前置

### 2.1 软硬件要求

- **OS**：Windows 10/11（NTFS 默认大小写不敏感；不可用 Linux ext4 或区分大小写内存盘替代 BB-01/BB-02）。
- **Obsidian**：1.7.2+（报告中记录实际版本号，如 `1.16.2.0`）。
- **工具链**：PowerShell 7（`pwsh`）、Node.js 22+、pnpm；仓库已执行 `pnpm install`、`pnpm build`、`pnpm build:export`。
- **基线记录**：执行前记录 `git rev-parse HEAD` 与 `git status --short`；工作区有未提交改动时报告必须标注 `dirty`。

### 2.2 专用测试账号与 `.wugan-oss-test.local.env`

1. **最小权限 RAM 子账号**：使用独立测试桶并限定 `wg-qa-*` 前缀，允许 `GetObject`、`PutObject`、`ListObjects`、`GetBucketVersioning`，**显式拒绝 `oss:DeleteObject` 与 `oss:DeleteMultipleObjects`**。
2. **桶版本控制**：新建/升级 v2（2SKD）测试要求桶版本控制为 `disabled`（见 `docs/design.md` §15.4）；切勿在测试中途修改共享桶属性。
3. **凭据文件安全**：
   - 推荐放在仓库外路径（如 `$env:LOCALAPPDATA\wugan-blackbox\.wugan-oss-test.local.env`）；若因复用历史脚本临时置于仓库根目录，**必须先确认 `.gitignore` 已包含 `.wugan-oss-test.local.env` 与 `*.local.env`**。
   - 文件格式（禁止提交、禁止截图露出）：

     ```dotenv
     ENDPOINT=https://oss-cn-example.aliyuncs.com
     REGION=cn-example
     BUCKET=your-dedicated-test-bucket
     ACCESS_KEY_ID=LTAIxxxxxxxx
     ACCESS_KEY_SECRET=xxxxxxxx
     ```

4. **隐私与脱敏**：每次测试随机生成口令且不留存；测试用 Obsidian Profile 含真实凭据，**严禁随证据归档**，结束后立即删除或移入回收站；截图与日志落盘前核查无 AK/SK、无 Secret Key（`WGN1-...`）/ Recovery Key（`WGR1-...`）明文、无本机敏感路径。

### 2.3 传输层硬护栏与用量基准

所有直接访问真实 OSS 的测试脚本必须在传输层包裹硬护栏（参考 `docs/oss-blackbox/cfg/deep.js.txt:14-16`）：

- **方法白名单**：仅允许 `HEAD`、`GET`、`PUT`、`POST`；遇 `DELETE` 或 `?delete` 立即抛 `HARNESS_GUARD_ERROR`；
- **前缀锁定**：除 `GET /?versioning` 与 `GET /?list-type=2&prefix=<root>/` 外，所有请求路径必须严格位于本次随机前缀 `wg-qa-<batch>/<case>/<rand8>/` 下；
- **熔断上限**：单次引擎场景请求数上限 `<= 400`（三端/长场景 `<= 750`），单次下行上限 `<= 3 MiB`（大文件分片组放宽至 `<= 15 MiB`）。
- **已记录实测用量参考（`docs/oss-blackbox/`，不含费用账单承诺）**：
  - 本轮三个引擎组（`cfg` + `conf` + `rec`）：共 3,302 次请求，响应体 1,275,306 字节；
  - 首轮引擎组：共 2,495 次请求，响应体 968,202 字节；
  - 两轮累计留存 OSS 对象：880 个，总计 8,686,534 字节（见 `docs/oss-blackbox/ui/inventory.txt`）；
  - 桌面端、CLI 导出与新增 BB-14（v2）完整一轮的合计请求数与账单费用：**待实测（非承诺）**，以实际 `inventory.txt` 与 OSS 账单为准。

## 3. 测试矩阵（14 项场景）

优先级：`P0` = 发版阻塞（数据安全/死锁/隔离突破）；`P1` = 高优核心回归；`P2` = 辅助与只读核验。

### 3.1 高优缺陷回归组（对应 `docs/oss-blackbox/` 6 项发现）

#### BB-01｜仅大小写不同目标的并发重命名（Windows 阻塞回归）

- **优先级**：P0（发现 01） · **通道**：Windows 桌面 UI · **预计耗时**：2 分钟
- **前置**：全新隔离 Profile + 双空库 A/B，独立 OSS 前缀，已同步基线 `甲.md`（`甲`）与 `乙.md`（`乙`）。
- **步骤**：
  1. A 将 `甲.md` 改名为 `Shared.md`，B 将 `乙.md` 改名为 `shared.md`。
  2. 两端并发同步（第 1 轮），再依次同步 2 轮（第 2、3 轮）。
  3. A 新建 `checkA.md`（`alive`），B 新建 `checkB.md`（`alive`），两端再各同步 2 轮。
  4. **对照**：另起前缀，仅 A 将已同步的 `Shared.md` 单端改名为 `shared.md`，追加 `checkA.md`/`checkB.md` 同步。
- **通过 / 失败判据**：
  - **通过**：按 `docs/design.md:371-372`，一方保留原名，另一方自动落盘 `<stem>.case-conflict-<deviceId>.md` 并推回远端；无持续 `Destination file already exists!` 报错；`checkA.md` 与 `checkB.md` 双端互通。
  - **失败**：任一端第 2 轮起仍报 `Destination file already exists!`，或 `checkA.md`/`checkB.md` 无法互传。
- **必采证据**：各轮状态栏与通知日志、进程退出后 `readdir` 真实目录项与 SHA-256、两端状态栏截图、独立 CLI 导出目录枚举。
- **防假阳性 / 假阴性**：Windows NTFS 按固定路径读 `Shared.md` 与 `shared.md` 会命中同一文件，**必须以目录枚举与正文 SHA-256 判通**；不得用区分大小写内存盘替代。

#### BB-02｜大小写碰撞后独立 CLI 导出完整性

- **优先级**：P0（发现 02） · **通道**：Windows 桌面 UI + `dist/export.mjs` · **预计耗时**：2 分钟
- **前置**：完成 BB-01 并发大小写碰撞（包含 1 组同时触发 + 1 组 B 先操作、A 延迟 240 ms）。
- **步骤**：
  1. 对同一前缀连续 3 次运行 `node dist/export.mjs` 导出到 3 个全新空目录 `export-0/1/2`。
  2. 只读列举该前缀下 `wugan/heads/` 与 `wugan/commits/` 的键名与字节数。
- **通过 / 失败判据**：
  - **通过**：3 次导出结果一致，且每次导出均同时包含内容 `甲` 与 `乙`，SHA-256 与基准一致。
  - **失败**：任一次导出仅产出 1 份内容，或 3 次结果不一致。
- **必采证据**：CLI 输出摘要、3 个导出目录递归枚举及 SHA-256、远端 `heads/` 与 `commits/` 只读清单。
- **防假阳性 / 假阴性**：禁止只按预期路径 `Shared.md`/`shared.md` 检查导出目录，必须全量枚举并按正文哈希核对两份内容。

#### BB-03｜异源并发改名为完全同名（双端“当前版”一致与裁决）

- **优先级**：P0（发现 03） · **通道**：桌面 UI（2 分钟）+ 引擎组抽跑（3 分钟）
- **前置**：A、B 已同步 `甲.md`（`甲`）、`乙.md`（`乙`）。
- **步骤**：
  1. A 将 `甲.md` 改名为 `共同目标.md`，B 将 `乙.md` 改名为 `共同目标.md`。
  2. 并行触发双端同步，随后再同步 2 轮。
  3. 两端分别打开冲突对比弹窗并截图，记录绿色“当前版”与“另一版”。
  4. B 端点击「上下拼接」（引擎组覆盖「保留当前 / 采用另一版 / 自定义合并 / 另存副本」及错时同步），双端再同步并执行独立导出或空库 Z 接入。
- **通过 / 失败判据**：
  - **通过**：按 `docs/design.md:361`，裁决前双端工作文件正文一致，两端弹窗“当前版”一致；裁决后 A、B、导出/空库 Z 全部收敛且冲突清零。
  - **失败**：两端均显示推拉为 0，但 A 正文为 `乙`、B 正文为 `甲`，两端弹窗“当前版”相反。
- **必采证据**：裁决前双端磁盘正文、A/B 冲突弹窗截图、裁决后三方 SHA-256。
- **防假阳性 / 假阴性**：必须在**裁决前**断言 `A.正文 === B.正文` 且 `A.当前版 === B.当前版`，不能只看裁决后收敛。

#### BB-04｜冷启动离线等长同 mtime 编辑检出

- **优先级**：P0（发现 04） · **通道**：桌面 UI（2 分钟）+ 引擎对照（1 分钟）
- **前置**：A、B 已同步 `same.md`（`old`）与 `newtime.md`（`old`），`background: false`。
- **步骤**：
  1. 正常退出 Obsidian（退出码 0，分别测先关 A 与先关 B）。
  2. 离线改写 A 盘：`same.md` 改为 `new` 并还原 `mtime` 为原值；`newtime.md` 改为 `new` 保持新 `mtime`。
  3. 重启双库，在 `restart+4s`、`restart+10s`、`restart+65s` 采样状态栏与磁盘；`restart+10s` 后立即执行独立 CLI 导出（`OSS 0`）。
  4. 若未同步，手动触发 A 再触发 B，再执行 CLI 导出（`OSS 1`）。
- **通过 / 失败判据**：
  - **通过**：重启后状态栏首次报“✓ 已同步”时，`OSS 0` 与 B 端已获得 `same.md = new`、`newtime.md = new`。
  - **失败**：状态栏显示“✓ 已同步”，但 `OSS 0` 仍为 `old/new`，需额外手动同步才补推。
- **必采证据**：改写前后精确 `mtimeMs`、3 个时间点采样、`OSS 0` 与 `OSS 1` 导出结果。
- **防假阳性 / 假阴性**：`OSS 0` 必须在任何手动触发之前完成，避免掩盖冷启动漏检。

#### BB-05｜非默认配置目录跨端关闭开关隔离

- **优先级**：P0（发现 05） · **通道**：引擎组真实 OSS · **预计耗时**：1.5 分钟
- **前置**：桌面端配置目录 `.custom`（开启配置同步），移动端配置目录 `.obsidian`（显式 `syncObsidianConfig: false`）。
- **步骤**：
  1. 桌面端写入 `.custom/app.json`、`community-plugins.json`、两个插件 `data.json`、一个插件本体 `main.js`，以及永久排除样本（`workspace.json`、`plugins/wugan-sync/data.json`、隐藏文件/目录）并推送。
  2. 移动端拉取，枚举本地全量文件树。
  3. 桌面端更新 `.custom/app.json` 与 `alpha/data.json` 再推，移动端再拉。
  4. **对照**：源端目录改为 `.obsidian-alt`，重复步骤 1–3。
- **通过 / 失败判据**：
  - **通过**：按 `docs/design.md:481-482`，关闭配置同步的移动端全盘收到 **0 个** `.custom/**` 或 `.obsidian-alt/**` 文件；永久排除项不上传。
  - **失败**：移动端非活动目录落盘任何桌面配置或插件文件。
- **必采证据**：每轮全盘文件清单（不以 `pulled` 摘要代替）、请求与字节统计。
- **防假阳性 / 假阴性**：必须枚举 Vault 根目录全部点目录，不能只检查活动 `.obsidian/`。

#### BB-06｜同 Profile 双库强退后凭据持久化与提示准确性

- **优先级**：P1（发现 06） · **通道**：Windows 桌面 UI · **预计耗时**：3 分钟
- **前置**：全新隔离 Profile + 双空库 A/B；含 4 组子场景：①先配 A 后配 B 强退；②先配 B 后配 A 强退；③正常退出对照；④双独立 Profile 各开一库强退对照。
- **步骤**：
  1. 完成 A、B 解锁与基线同步，确认退出前两端 `credentials`（SecretStorage 存在性布尔值）均为 `true`。
  2. 等待 5 秒（可选加测 20 秒），仅终止本次子进程树（强退退出码非 0；对照组正常关闭退出码 0）。
  3. 重启后读取两端 `credentials`、状态栏文案、提示弹窗，并执行手动同步。
- **通过 / 失败判据**：
  - **通过**：重启后两端凭据可读并正常同步；若宿主确有凭据丢失，提示必须指向“凭据缺失/请重新解锁”，而非误报“需确认 OSS 版本控制”。
  - **失败**：后配置的库 `credentials === false` 且状态栏误报“需确认 OSS 版本控制”。
- **必采证据**：退出前后 `credentials` 布尔值、状态栏完整文本与截图、进程退出码。
- **防假阳性 / 假阴性**：严禁打印凭据明文；确认无残留旧进程锁死 Profile。

### 3.2 核心主流程与边界回归组

#### BB-07｜常规主流程 10 步端到端回归

- **优先级**：P0 · **通道**：桌面 UI（真实 OSS） · **预计耗时**：2 分钟
- **前置**：全新 Profile + 双空库，最新 `main.js` 与 `dist/export.mjs`。
- **步骤**：依序执行双库 `appId` 隔离启动 → 真实 UI 导入/测试连接/解锁/加密配置跨库迁移 → 中文与嵌套路径 + 大附件同步 + 焦点自动对齐 → CodeMirror 连续输入与 IME 组合保护 → 硬冲突弹窗收敛 → 在线改密（旧+新口令）与旧口令失效校验 → 历史/回收站/设备/只读清理预览 → 凭据隔离校验 → `dist/export.mjs` 三方 SHA-256 校验 → 文件菜单忽略、诊断面板单文件放行与批量删除恢复。
- **通过 / 失败判据**：10 步全 `PASS`，零未捕获异常，三方 SHA-256 一致，改密后旧口令被拒。
- **必采证据**：10 步标准输出、三方 SHA-256 清单、无报错状态栏截图。
- **防假阳性 / 假阴性**：按钮文案不匹配须归类为 `HARNESS_ERROR`（退出码 3），不可与产品失败混记。

#### BB-08｜多端并发冲突与四类裁决（含 Delete vs. Modify）

- **优先级**：P1 · **通道**：引擎组真实 OSS · **预计耗时**：2 分钟
- **前置**：独立前缀，模拟设备 A/B/C + 空白设备 Z。
- **步骤**：覆盖重叠编辑、三端同删/不同内容覆盖、Delete vs. Modify、Rename vs. Modify，以及「保留当前 / 采用另一版 / 自定义合并 / 另存副本」四类裁决。
- **通过 / 失败判据**：零静默丢字；Modify 胜过 Delete；活跃编辑器不插入 `<<<<<<<`；不自动向目录写入冲突副本文件（仅用户主动点击「另存副本」时按 `src/sync/conflict-resolver.ts:488-495` 的 `<原名> (冲突 MMDD-HHmm).<ext>` 生成，连续另存自动避重）；裁决后全端含空库 Z 一致且冲突清零。
- **必采证据**：各轮推拉与冲突计数、四端最终文件与正文哈希。
- **防假阳性 / 假阴性**：必须接入全新空库 Z 从零回放验证远端真实收敛。

#### BB-09｜大于 4 MiB 附件分片上传与三方一致性

- **优先级**：P1 · **通道**：桌面 UI（可并入 BB-07 第 3 步） · **预计耗时**：1 分钟
- **前置**：构造 `4 MiB + 1 KiB`（`4,195,328 B`）非全零确定性二进制文件（参考 `scripts/e2e/obsidian-e2e.mjs:771-774`）。
- **步骤**：A 写入并同步 → B 拉取 → `dist/export.mjs` 导出 → 只读列举远端 `wugan/blobs/` 对应分片大小并比对三方 SHA-256。
- **通过 / 失败判据**：三方 SHA-256 逐字节一致；按 `AGENTS.md:37` 与 `src/crypto/envelope.ts:70-78`，单次 `requestUrl` 负载与单个加密分片信封大小严格 `<= 4 MiB + 34 B`（18B 头 + 密文 + 16B tag），零 S3 Multipart 请求。
- **必采证据**：三方 SHA-256、远端分片对象字节数清单。
- **防假阳性 / 假阴性**：禁止用全零字节文件（会掩盖分片错序或截断）。

#### BB-10｜同目录配置分组与逐插件 `data.json` 授权隔离

- **优先级**：P1 · **通道**：引擎组真实 OSS · **预计耗时**：1 分钟
- **前置**：桌面与移动均用 `.obsidian`，测“全量插件分组开启”与“关闭全量插件分组 + 仅授权插件 `alpha`”。
- **步骤**：验证明文/加密配置导入保留分组且**不携带**本机逐插件授权；关闭全量插件分组后同时改写 `alpha/data.json`、`beta/data.json`、`alpha/main.js`，核对仅推 `alpha/data.json`。
- **通过 / 失败判据**：按 `<configDir>/.platform/<desktop|mobile>/...` 严格隔离；未授权插件数据与本体不上传；`workspace*.json` 与 `plugins/wugan-sync/**` 永不上传。
- **必采证据**：两端本地全量文件清单与内容标记。
- **防假阳性 / 假阴性**：确保导入测试前目标端授权为空，防止预置状态掩盖问题。

#### BB-11｜凭据隔离与多 Vault `appId` 隔离硬门禁

- **优先级**：P0 · **通道**：桌面 UI（可并入 BB-07 第 8 步） · **预计耗时**：30 秒
- **前置**：同 Profile 下 A、B 两库均已解锁并同步。
- **步骤**：读取 A、B 的 `.obsidian/plugins/wugan-sync/data.json` 全文并枚举 IndexedDB 数据库名。
- **通过 / 失败判据**：`data.json` 全文零 `accessKeyId`、`secretAccessKey`、`deviceId`、口令、Secret Key / Recovery Key、`contentKey`/`metaKey`；IndexedDB 严格按 `wugan-sync-${app.appId}` 隔离。
- **必采证据**：`data.json` 脱敏键清单与正则零命中结果、IndexedDB 库名列表。
- **防假阳性 / 假阴性**：扫描完整原始 JSON 字符串（含嵌套对象），而非只查顶层键。

#### BB-12｜冷启动正常退出与删除/编辑并发恢复对照

- **优先级**：P1 · **通道**：桌面 UI + 引擎组 · **预计耗时**：2 分钟
- **前置**：与 BB-04/BB-06 共享基线。
- **步骤**：正常退出后做 mtime 推进的离线编辑并重启核对自动同步；引擎组验证“B 先删 + A 离线等长改写后冷启动”时 A 本地新版是否保全。
- **通过 / 失败判据**：mtime 推进的离线编辑首轮自动推送；并发删除场景本机新版绝不被静默删除或覆盖。
- **必采证据**：退出码、首轮推拉日志、两端磁盘内容。
- **防假阳性 / 假阴性**：分别记录“本机未丢字”与“全网已收敛”，不得混为一谈。

#### BB-13｜云端历史、回收站、设备管理与只读清理预览

- **优先级**：P2 · **通道**：桌面 UI（可并入 BB-07 第 7 步） · **预计耗时**：1 分钟
- **前置**：测试库已有至少 1 次文件修改与 1 次删除历史。
- **步骤**：依次打开云端历史、回收站、设备管理、存储分析与只读清理预览（**严禁触发真实删除**）。
- **通过 / 失败判据**：四面板均正常渲染无报错；清理预览期间传输层 `DELETE = 0`。
- **必采证据**：面板加载日志或截图、传输层方法计数。
- **防假阳性 / 假阴性**：前置必须有真实历史与删除记录，避免空状态假通过。

#### BB-14｜v2（2SKD）默认新建与 v1→v2 原地无损升级【待补未验证场景】

- **优先级**：P0 · **通道**：桌面 UI + `dist/export.mjs` · **预计耗时**：3 分钟
- **来源与状态声明**：`docs/oss-blackbox/` 历史记录仅测过 v1；本项为待补场景，以下预期与判据引自 `docs/design.md` §15（L627-L643、L677-L681），尚未经真实 OSS 实测确认。
- **前置**：OSS 测试桶版本控制为 **`disabled`**；两个独立前缀：前缀 1 为空，前缀 2 为已同步 2 篇笔记 + 1 个附件的 v1 老库。
- **步骤**：
  1. **默认新建 v2**：空前缀走 UI 默认建库，完成恢复卡确认与 Secret Key 末组回填，核对远端生成 `wugan/vault-v2.json`（无 `vault.json`）；B 端凭口令 + SK 加入双向同步；以 `WUGAN_SECRET_KEY` 运行 `dist/export.mjs` 只读导出比对 SHA-256。
  2. **v1→v2 原地升级**：在前缀 2 的 v1 库执行「升级老库到 v2（2SKD）」，完成恢复卡确认；只读列举远端核对保留 `vault.json` 且新增 `vault-v2.json`、业务 blob 对象数零重传；B 端用原口令 + 新 SK 接续同步；验证旧 v1 入口拒绝写入已升级库。
- **预期通过 / 失败判据**：新建与升级后三方 SHA-256 一致；升级零业务数据重传；旧 v1 写被 fail-closed 拒绝；`data.json` 零 SK/RK 泄漏。
- **必采证据**：`wugan/` 顶层只读列举、升级前后对象数对比、CLI 导出哈希、打码后的恢复卡流程截图。
- **防假阳性 / 假阴性**：归档前务必清除 `WGN1-...` / `WGR1-...` 明文；若测试桶版本控制非 `disabled`，应标记 `ENV_BLOCKED` 而非 `PRODUCT_FAIL`。

## 4. 缺陷分级与报告模板

- **S0（阻断发版）**：静默丢字/误覆盖、凭据或密钥落盘 `data.json`/明文日志、出现未授权远端 `DELETE`、关闭开关仍跨目录写入（BB-05）、碰撞阻塞无关文件（BB-01）。
- **S1（高优须决策）**：需额外人工操作才恢复的一致性偏差（BB-03/BB-04）、独立导出漏文件（BB-02）、强退丢凭据且报错误导（BB-06）。
- **S2（中）**：非阻断文案偏差、次要面板刷新延迟。
- **S3（低）**：纯视觉微瑕。

```markdown
## [BB-XX] <现象标题> · 级别：S0/S1/S2 · 状态：待修/已复测关闭

- **基线**：commit `<full-sha>`（clean/dirty）· 插件 `<ver>` · Obsidian `<ver>` · OS `Windows 11 NTFS` · 协议 `v1/v2`
- **OSS 前缀**：`wg-qa-<batch>/<case>/<rand8>`（仅只读列举，DELETE=0）
- **复现率**：`N / M`
- **步骤**：1. ... 2. ...
- **预期（引用 `docs/design.md` 行号）**：...
- **实际（磁盘 / UI / 导出三方）**：...
- **判定与归因边界**：`PRODUCT_FAIL`（已排除 `HARNESS_ERROR`）；尚未证明事项：...
- **证据**：日志 `logs/<case>.txt`（L?-L?）· 快照 `files.txt`（L?-L?）· 截图 `shots/<case>.png`
- **用量**：请求 `N` · 上行 `X B` · 下行 `Y B` · 写入对象 `Z`
```

## 5. 临时环境搭建与脚本归因规范（PowerShell 7）

### 5.1 仓库外临时环境搭建

```powershell
$env:WUGAN_BB_TMP = Join-Path $env:LOCALAPPDATA ("wugan-blackbox\run-" + (Get-Date -Format "yyyyMMdd-HHmmss"))
New-Item -ItemType Directory -Force "$env:WUGAN_BB_TMP\dist", "$env:WUGAN_BB_TMP\logs", "$env:WUGAN_BB_TMP\shots" | Out-Null

pnpm build
pnpm build:export
Copy-Item main.js, manifest.json, styles.css $env:WUGAN_BB_TMP
Copy-Item dist\export.mjs "$env:WUGAN_BB_TMP\dist\export.mjs"

$env:TEMP = $env:WUGAN_BB_TMP
$env:TMP = $env:WUGAN_BB_TMP
```

### 5.2 区分“产品缺陷”与“脚本自身问题”

所有黑盒 runner 统一退出码与尾行字段：

- `0` / `PASS`：全部业务断言与三方哈希通过；
- `2` / `PRODUCT_FAIL`：UI 与传输均正常，但产品行为违背设计契约；
- `3` / `HARNESS_ERROR`：脚本异常（如按钮选择器找不到、空指针 TypeError、CDP 断连、触发传输层护栏 `HARNESS_GUARD_ERROR`）；
- `4` / `ENV_BLOCKED`：前置环境不满足（如桶版本控制未关闭、账号权限不足）。

遇到退出码 3 或 4 时不得记为产品缺陷，须先修脚本或环境再复跑。

## 6. 与 `tests/`、`scripts/e2e/` 的分工

| 层级               | 入口                     | 环境                      | 运行时机                | 职责                                           |
| ------------------ | ------------------------ | ------------------------- | ----------------------- | ---------------------------------------------- |
| L1 单元与协议仿真  | `pnpm test`              | 内存盘 + `fake-indexeddb` | 每次开发/提交与 CI      | 加密、合并、状态机、纪元与配置规则             |
| L2 本地 HTTP E2E   | `pnpm test:e2e:http`     | 本地 Mock S3/WebDAV       | CI 与改网络/协议/导出时 | 真实 HTTP 签名、条件写、WebDAV、v1→v2 本地联调 |
| L3 本地桌面 UI E2E | `pnpm test:e2e:obsidian` | 真实 Obsidian + 本地 Mock | 改建库/核心弹窗/发版前  | 真实 UI 选择器、CodeMirror/IME、凭据隔离       |
| L4 真实 OSS 黑盒   | 本指引                   | Windows NTFS + 真实 OSS   | 修 P0 缺陷后 / 发版前   | NTFS 大小写、Electron 强退、真实 OSS 协议兜底  |

## 7. 清理与成本控制

1. **本地清理**：结束测试子进程树 → 确认无残留调试端口进程 → 删除 `$env:WUGAN_BB_TMP`（含 Profile）→ 仓库根目录执行 `git status` 确认无 `.wugan-oss-test.local.env` 或未预期文件。
2. **云端回收**：每轮结束执行只读列举写入 `inventory.txt`；在阿里云 OSS 控制台为测试桶配置 Lifecycle 生命周期规则，仅针对 `wg-qa-` 前缀设置 7 天或 14 天后自动过期删除，避免测试账号持有任何 DELETE 权限。

## 8. 复跑检查清单

- [ ] 已记录 `git rev-parse HEAD`、确认工作区干净，并重新构建 `main.js` 与 `dist/export.mjs`。
- [ ] `.wugan-oss-test.local.env` 使用无 DELETE 权限专用子账号且未被 Git 追踪。
- [ ] 测试桶版本控制已核对（BB-14 要求 `disabled`）。
- [ ] 临时目录位于 `$env:LOCALAPPDATA\wugan-blackbox\...`，未触碰个人生产库。
- [ ] 传输层护栏已生效（禁 DELETE、锁随机前缀、设请求/下行熔断）。
- [ ] BB-01/BB-02 在 Windows NTFS 执行，且以 `readdir` 目录枚举 + SHA-256 判通。
- [ ] 日志已标明 `PASS / PRODUCT_FAIL / HARNESS_ERROR / ENV_BLOCKED`，归档前已脱敏（无 AK/SK、无 WGN1/WGR1 明文）。
- [ ] 已保存只读 `inventory.txt`，并删除临时 Profile 目录。
