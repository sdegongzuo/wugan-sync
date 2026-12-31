# 阿里云 OSS 配置引导

本文档说明如何为 Wugan Sync（无感同步）准备阿里云 OSS 存储并完成插件配置。OSS 不支持 If-Match 条件覆盖，插件通过分代 AppendObject Head 日志（`wugan/heads-log/`）和改密追加日志（`wugan/vault-meta.ndjson`）避免迟到请求覆盖较新状态。升级后已有的 OSS 仓库会自动迁移，现有历史数据与本地状态可直接续用，无需重建或重传。仍建议保留一份离线备份。

## 1. 准备工作

- 一个阿里云账号，以及开通对象存储 OSS 的权限。
- Obsidian 已安装并启用 Wugan Sync。
- 每台设备各自准备 AccessKey，插件不会在设备之间同步凭据。

## 2. 创建 Bucket

在 [OSS 控制台](https://oss.console.aliyun.com/) 选择 **Bucket 列表 → 创建 Bucket**：

| 项目         | 建议                                                                             |
| ------------ | -------------------------------------------------------------------------------- |
| Bucket 名称  | 全局唯一，仅小写字母、数字、短横线和点，且以字母或数字开头。例如 `my-wugan-sync` |
| 地域         | 选择离你常用设备近的地域，例如华东1（杭州），并记下地域 ID `cn-hangzhou`         |
| 存储类型     | 标准存储                                                                         |
| 读写权限     | 私有                                                                             |
| 阻止公共访问 | 开启                                                                             |
| 版本控制     | 必须保持未开启，已暂停也不符合要求                                               |

> **请在 OSS 控制台核对版本控制状态。** [阿里云 PutObject 文档](https://help.aliyun.com/zh/oss/developer-reference/putobject)说明，已开启或已暂停版本控制的桶会忽略 `x-oss-forbid-overwrite`，多设备同时初始化时可能互相覆盖。测试连接、解锁与首次创建仓库都会尝试检测版本控制：桶版本控制已开启或已暂停时，已有仓库只允许解锁为**只读模式**（可查看、拉取与恢复本地副本，但暂停一切云端写入）；版本控制无法核实时，新建仓库会被拒绝，已有仓库在解锁时需明确确认风险后才可继续使用。新建仓库请使用从未开启版本控制的桶。已有仓库请先备份，避免多端同时初始化，勿直接删除原桶或切换到空桶。

创建完成后记录两项信息：

- **Bucket 名称**：`my-wugan-sync`
- **外网访问 Endpoint**：形如 `https://oss-cn-hangzhou.aliyuncs.com`，**不要**包含 Bucket 名称或路径。

> 建议为新插件使用单独的 Bucket，或至少使用独立的目录前缀。首次连接要求目标位置为空，旧 remotely-save 等插件的数据不要混用同一前缀。

常见地域对应关系：

| 地域          | region           | Endpoint                                  |
| ------------- | ---------------- | ----------------------------------------- |
| 华东1（杭州） | `cn-hangzhou`    | `https://oss-cn-hangzhou.aliyuncs.com`    |
| 华东2（上海） | `cn-shanghai`    | `https://oss-cn-shanghai.aliyuncs.com`    |
| 华北2（北京） | `cn-beijing`     | `https://oss-cn-beijing.aliyuncs.com`     |
| 华南1（深圳） | `cn-shenzhen`    | `https://oss-cn-shenzhen.aliyuncs.com`    |
| 西南1（成都） | `cn-chengdu`     | `https://oss-cn-chengdu.aliyuncs.com`     |
| 中国香港      | `cn-hongkong`    | `https://oss-cn-hongkong.aliyuncs.com`    |
| 新加坡        | `ap-southeast-1` | `https://oss-ap-southeast-1.aliyuncs.com` |

以控制台显示的 **外网 Endpoint** 为准。

## 3. 创建 RAM 用户与最小权限

不要使用主账号的 AccessKey。进入 **RAM 访问控制 → 用户 → 创建用户**：

1. 勾选 **OpenAPI 调用访问**，创建 AccessKey，并立即保存 Secret（只显示一次）。
2. 为用户创建自定义权限策略，例如：

```json
{
  "Version": "1",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["oss:ListObjects", "oss:GetBucketVersioning"],
      "Resource": ["acs:oss:*:*:my-wugan-sync"]
    },
    {
      "Effect": "Allow",
      "Action": ["oss:GetObject", "oss:PutObject"],
      "Resource": ["acs:oss:*:*:my-wugan-sync/*"]
    }
  ]
}
```

3. 将该策略授权给 RAM 用户。

说明：

- `oss:ListObjects` 用于列出远端对象，`oss:GetObject` 用于读取与 HEAD，`oss:PutObject` 用于上传、创建初始化文件以及 AppendObject 追加日志（追加日志也归入 `oss:PutObject` 权限）。
- 日常同步和当前版本的只读清理预览都不需要 `oss:DeleteObject`。
- 如果把授权限定到某个目录前缀，需要同时覆盖该前缀下的对象路径。
- 插件不使用 S3 Multipart Upload，无需额外授权分片相关接口。

## 4. 填写插件设置

打开 Obsidian **设置 → Wugan Sync**，按下表填写：

| 设置项                            | 填写内容                               | 说明                                                          |
| --------------------------------- | -------------------------------------- | ------------------------------------------------------------- |
| 服务商                            | 阿里云 OSS                             | 使用阿里云 OSS V4 签名；Head 与改密使用 AppendObject 日志     |
| 服务地址（含 https://，不含桶名） | `https://oss-cn-hangzhou.aliyuncs.com` | 必须是 `https://`，不能带 Bucket 名、路径、查询参数           |
| 区域（OSS 示例 cn-hangzhou）      | `cn-hangzhou`                          | 填地域 ID，不是「华东1（杭州）」这样的显示名                  |
| 存储桶                            | `my-wugan-sync`                        | 只填 Bucket 名称                                              |
| 远端目录前缀（可选）              | 留空，或如 `wugan-sync`                | 留空时对象写到 `wugan/...`；填写后写到 `wugan-sync/wugan/...` |
| Access Key ID                     | RAM 用户的 AccessKey ID                | 仅保存在当前设备                                              |
| Secret Access Key                 | RAM 用户的 AccessKey Secret            | 仅保存在当前设备                                              |
| 定时检查远端                      | 按需开启                               | 关闭后仅手动或事件触发同步                                    |

填写后可以先点 **连接检查 → 测试连接**。插件会尝试列出一项对象，必要时再读取仓库元数据的响应头。整个检查只读，不验证上传权限。

测试连接、解锁与首次创建仓库前都会调用 [GetBucketVersioning](https://help.aliyun.com/zh/oss/developer-reference/getbucketversioning) 查询版本控制：

- 版本控制已开启或已暂停：拒绝创建新仓库；已有仓库允许解锁，但以只读模式运行，暂停一切云端写入（可查看、拉取和恢复本地副本）。
- 版本控制无法核实（例如缺少 `oss:GetBucketVersioning` 权限或接口异常）：拒绝创建新仓库；已有仓库在解锁时需在弹窗中明确确认风险后才可继续使用，该确认仅对当前目标有效，不会默认视为安全。
- 新建仓库前请先在 OSS 控制台确认版本控制为未开启，或补充该权限后重试。

OSS 后端使用分代 AppendObject Head 日志和改密追加日志：

- 每台设备的 Head 写入 `wugan/heads-log/<deviceId>.<000001..999999>.ndjson`，按 `position` 条件追加，迟到或并发的旧请求会收到 409 而不会覆盖较新的游标；单代达到 4 MiB 后切到下一代，读取时每台设备只认最大代。
- `wugan/vault.json` 在仓库创建后不再被覆盖。修改口令时追加到 `wugan/vault-meta.ndjson`，并发改密由追加位置竞争裁决，失败方会收到提示并要求重新拉取最新口令后重试。
- 旧 OSS 仓库首次升级时会自动执行迁移：保留已有 `commits/`、`blobs/`、`snapshots/` 与本地 `seen`/`files`/`outbox`，只为各设备补写 `kind:"migrate"` 日志种子，不重建仓库、不重传历史数据。
- 追加请求仅对 429 / 503 自动重试；408、其他 5xx 或网络超时不会重放，超时后先回读日志确认实际结果。

确认无误后点击 **保存并解锁**，输入同步口令：

- **默认（新建仓库密钥协议 = 2SKD 双秘密派生）**：首次连接空 Bucket 或空前缀时，插件会生成 Secret Key（`WGN1-…`）与 Recovery Key（`WGR1-…`）并弹出离线恢复卡窗口。你需要先复制/下载恢复卡并回填 Secret Key 最后一组字符确认后，插件才会创建 `wugan/vault-v2.json` 并追加式写密钥日志，随后把当前库作为基线上传。取消确认不会向远端写任何数据。
- 若在「新建仓库密钥协议」中显式选择「经典单口令 v1」，空前缀仍会创建旧的 `wugan/vault.json`（口令遗失无法恢复）。
- **2SKD 口令遗失可用恢复卡找回**：通过设置页「忘记口令恢复」输入 Recovery Key + Secret Key 与新口令即可重置。已有 v1 仓库升级到 0.4.0 后仍按 v1 协议原地工作，不会自动迁移。
- 目标前缀下已有其它数据时，插件不会强行覆盖已有仓库；请核对 Bucket、区域与前缀是否填错。

## 5. 连接其他设备

在其他设备上安装插件后，填写**相同的服务地址、区域、存储桶与前缀**，输入各自的 AccessKey：v1 仓库输入**相同的同步口令**解锁；2SKD v2 仓库在新设备首次解锁需输入**同步口令 + Secret Key**（从离线恢复卡粘贴），解锁成功后本机会加密保存 Secret Key，之后本机只需口令即可解锁。

- 建议从空的本地库开始，让新设备从远端拉取整库，避免旧同步插件留下的本地文件被当成新改动。
- 多台设备不要同时使用同一个 App 的旧同步插件写入同一 Vault。

## 6. 凭据与安全说明

- AccessKey 与同步口令的派生子密钥只保存在当前设备的 IndexedDB（按 Vault 隔离），不会写入 `.obsidian/plugins/wugan-sync/data.json`。
- `data.json` 只保存服务商、Endpoint、区域、Bucket、前缀等非敏感配置。
- Bucket 保持私有并开启阻止公共访问；建议为每台设备或每位成员使用独立的 RAM 用户，便于单独吊销。
- 更换同步口令需要输入旧口令与新口令，不会重新上传历史数据，也不会让已解锁的设备自动失效。**改密不等于撤销访问**：改密不轮换主密钥，且 OSS 的 `vault.json` 和 `vault-meta.ndjson` 会永久保留历史 `wrappedMasterKey`，知道旧口令且能读取桶对象的人仍可从历史记录解包同一主密钥并解密数据。若旧口令已泄露、需要真正撤销访问，必须轮换主密钥并重建新仓库。
- OSS 改密通过追加 `wugan/vault-meta.ndjson` 日志写入，多设备并发改密时只有一台能成功，其余会提示重新拉取并输入最新口令后重试。改密请求超时或结果不明确时，插件会回读日志并核对 `opId` 与 `keyVersion` 确认是否已生效，不会盲目重放旧请求。**超时不会取消已发出的 HTTP 请求，迟到成功仍可能占用原位置**，因此回读暂时未变时插件也会提示“原请求最终结果未知”：请保留本次新旧两套口令，不要立即换另一新口令重试，稍后锁定并重新解锁验证哪套口令已生效。

## 7. 远端对象布局与费用

同步对象都位于前缀下的 `wugan/` 目录：

- v1 仓库：`wugan/vault.json`（初始元数据，创建后不覆盖）与 `wugan/vault-meta.ndjson`（v1 改密追加日志）。
- 2SKD v2 仓库：`wugan/vault-v2.json`（不可变 2SKD 创世元数据，含 `genesisMac`）与 `wugan/key-wrap-v2.ndjson`（2SKD 密钥更新追加日志，每行含完整重包记录与 HMAC `mac`；两类创世绝不共存）。
- `wugan/heads-log/`：各设备的分代只追加 Head 日志，读取时取每台设备的最大代。
- `wugan/heads/`：旧协议设备 Head，仅用于升级迁移与只读回退，不再由新客户端覆盖。
- `wugan/commits/`：提交历史。
- `wugan/blobs/`：加密文件对象，超过 4 MiB 的文件拆分为独立分片。
- `wugan/snapshots/`：因果快照。

每次同步会产生 List、HEAD、PUT 等请求；大文件按 4 MiB 分片上传。费用按 OSS 的存储量、请求次数和流量计费，具体以阿里云账单为准。

## 8. 常见问题

| 现象                              | 可能原因与处理                                                                                                                                                                                         |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 「Invalid storage configuration」 | Endpoint 不是 `https://`、包含 Bucket 名或路径、有查询参数或多余尾部路径；或区域、Bucket、AccessKey、Secret 为空。                                                                                     |
| 403 `SignatureDoesNotMatch`       | 区域与 Endpoint 不匹配、Secret 填错、系统时间偏差过大。核对 region 是否为地域 ID。                                                                                                                     |
| 403 `InvalidAccessKeyId`          | AccessKey ID 填错或已被禁用/删除，重新创建并保存。                                                                                                                                                     |
| 403 `AccessDenied`                | RAM 用户缺少 `oss:ListObjects`、`oss:GetObject` 或 `oss:PutObject` 权限。                                                                                                                              |
| 404 `NoSuchBucket`                | Bucket 名称填错，或 Endpoint 与 Bucket 所在地域不一致。                                                                                                                                                |
| 409 `FileAlreadyExists` / 412     | 目标位置已有同名仓库对象。确认 Bucket 与前缀是否填错；如果就是已有仓库，请使用原同步口令解锁。                                                                                                         |
| 解锁提示口令错误                  | 口令不正确。请确认大小写与输入法；v1 口令无法找回；2SKD v2 可用「忘记口令恢复」（Recovery Key + Secret Key + 新口令）重置。                                                                            |
| 提示「需确认 OSS 版本控制」       | 无法核实桶版本控制状态。请在 OSS 控制台核对并授予 `oss:GetBucketVersioning`，并在解锁时按提示明确确认风险后继续。                                                                                      |
| 状态显示「OSS 只读」              | 桶版本控制已开启或已暂停，防覆盖保护无效。插件已暂停云端写入，可查看、拉取与恢复本地副本；请更换未开启版本控制的桶或迁移后端。                                                                         |
| 提示「同步游标回退」              | 远端 Head 低于本地已确认进度（旧日志迁移异常或日志被外部改写）。OSS 发起设备会向自己最新一代日志追加 `heal` 记录并回读校验；其他设备保持本地状态并等待修复，日志被删除或覆盖为非追加对象时会保守报错。 |
| 改密提示结果未知/无法确认结果     | 改密请求超时或读取远端失败，插件不会自动重放；已发出的请求仍可能迟到写入。请保留本次新旧两套口令，不要立即换另一新口令重试，稍后锁定并重新解锁验证口令是否生效。                                       |
| 手机端无法连接                    | Endpoint 使用了内网地址。移动端请使用外网 Endpoint。                                                                                                                                                   |
| 上传大文件失败                    | 检查网络与 OSS 账户状态；插件按 4 MiB 分片上传并自动重试，无需开启 S3 分片上传。                                                                                                                       |

插件通过 Obsidian 的 `requestUrl` 访问 OSS，不需要为 Bucket 配置 CORS 规则。

## 9. 2SKD 双秘密派生、最小权限与手动迁移指南

### 9.1 2SKD 是什么、不是什么

- **定位**：2SKD（双秘密密钥派生）让密钥加密密钥（KEK）同时依赖你的**同步口令**和一段随机生成的 **Secret Key**（128-bit），从而抗纯离线口令字典爆破。忘记口令时可用离线保存的 **Recovery Key**（256-bit）+ Secret Key 重置口令。**它不叫也不等同于多因素认证（MFA）**，不改变 OSS RAM 权限本身。
- **日常体验**：首台创建 2SKD 仓库的设备与已用 SK 解锁过的设备，本机已加密保存 Secret Key（优先放系统钥匙串 `SecretStore`，降级时 AES-GCM 加密存 IndexedDB，密钥 AAD 绑定仓库指纹，绝不写 `data.json` 或配置导出包），平时解锁只输口令；新设备首次加入仍需 Secret Key 建立信任。
- **恢复卡保管**：离线恢复卡同时包含 `SecretKey` 与 `RecoveryKey`（以及 `vaultId` 和创世 `genesisSha256` 指纹），属于**高权限解密材料**。请离线抄写或存到独立的密码管理器/离线介质，**不要与云存储 AccessKey/Secret 放在同一处**；若恢复卡文件随 AK 一起泄露，攻击者即可同时获得口令重置能力与 SK。创世确认弹窗要求回填 Secret Key 末组字符后才写入远端，防止“远端建了库但用户没存下 SK”的永久锁死。
- **钉扎与防降级**：首次认证后本机记录 `vaultId`、创世 SHA-256 与最小 `keyVersion`/包裹哈希钉扎，并派生独立的 HMAC 密钥认证创世和每一条密钥更新记录（绑定创世哈希，防拼接旧包裹伪造高版本）。此后发现远端创世被替换、版本回退、同版本内容分叉、v1/v2 创世共存或本地 v2 创世莫名消失（疑似被换成 v1），都会立即停止同步或拒绝连接，绝不自动回退到 v1。注意：**从未见过该仓库的全新设备首次连接属于首次认证信任（TOFU）**，防回滚能力弱于已钉扎设备，重要场景可用恢复卡上的 `genesisSha256` 交叉核对。

### 9.2 RAM 最小权限（日常同步无 DeleteObject）

本文第 3 节给出的 RAM 策略（桶级 `oss:ListObjects`、`oss:GetBucketVersioning`，对象级 `oss:GetObject`、`oss:PutObject`）**已经完全覆盖 2SKD v2 仓库的全部操作**，无需新增权限：

- `vault-v2.json` 的 `x-oss-forbid-overwrite` 创建与 `key-wrap-v2.ndjson` 的 `AppendObject` 都使用 `oss:PutObject`；读取创世/日志/ETag 使用 `oss:GetObject`。
- **日常同步、改密、恢复、轮换恢复密钥都不需要 `oss:DeleteObject`**（插件正式版也禁止后台清扫删除对象）。请保持策略中不含 `DeleteObject`：即便 RAM 密钥泄露，攻击者也不能直接删除你的远端日志或创世对象。
- 保持 Bucket 版本控制**从未开启**（开启或暂停都会导致拒绝新建仓库/只读保护）。

### 9.3 改密与密钥撤销边界（务必阅读）

- **改密（修改口令）**：会递增 `keyVersion` 并生成新的「口令 + SK」包裹（新 salt、绑定新版本号的 KEK/AAD），Recovery Key 不变。**在 Secret Key 未泄露的前提下**，改密可以让只知道旧口令的人无法再解开当前最新包裹；**但数据主密钥 DMK 本身不轮换**，OSS 日志历史行永久保留，已解锁并持有派生子密钥的设备也不会被踢下线。
- **轮换恢复密钥（Recovery Key，不等于撤销旧 RK）**：会同时用当前口令 + SK 重新生成新版本 `crypto` 包裹（保证 `keyVersion` 一致可解）并写入新 `recoveryWrap`、递增 `recoveryVersion`，旧 Recovery Key 对**最新恢复包裹**失效；但**所有后端的不可变创世 `vault-v2.json` 都永久保存创世首代 `recoveryWrap`**，OSS 的 `key-wrap-v2.ndjson` 历史行也永久保留旧 `recoveryWrap`。创世 `recoveryWrap` 直接加密同一主密钥（无需 SK），所以掌握旧 RK 且有远端读取权限的人任何时候都能解出同一 DMK——**轮换不撤销旧 RK 的解密能力**。轮换弹窗会先展示新恢复卡，**确认已备份后才会写远端**。所有三种密钥更新（改密/恢复/轮换）写入前都会复核未锁定、当前会话、本机绑定与目标前缀一致，并检查 OSS 版控（`enabled`/`suspended` 拒绝，`unknown` 必须本目标已有明确风险授权；新建创世则要求严格 `disabled`）。
- **超时/并发保护**：并发改密/恢复/轮换在同一基版本上只有一台能追加成功（OSS position CAS）。超时或 5xx 后插件回读日志并用 HMAC `authKey` 验证 `opId` 与完整包裹哈希匹配才推进本地 pin；若请求未确认生效会提示结果未知。**请保留新旧两套口令及刚生成的新恢复密钥，不要立即换另一新口令重试**，稍后锁定并用口令解锁核实。若日志出现未以换行结尾的残尾或损坏，OSS 追加对象不支持原地截断，插件会 fail-closed 并提示在新前缀/新桶重建，不会盲目续写。
- **真正撤销泄露的 Secret Key / Recovery Key / 旧口令+SK 组合 / 可疑已解锁设备**：仅靠改密或轮换 RK 不够。必须**用新的主密钥 DMK 和新的 Secret Key 在新桶或新空前缀重建一个全新 2SKD 仓库**并重新加密上传数据。

### 9.4 从 v1 老仓库手动迁移到全新 2SKD 仓库（非破坏性）

本版本不提供半自动原地迁移器，也**绝不自动删除旧前缀或旧桶中的任何对象**。请按以下步骤在本地明文基础上换新密钥重建：

1. **完整性与停写清单（「已同步」不等于拥有全部云端文件）**：先在老仓库所在设备上完成一次手动同步，确认没有未上传的 Outbox 变更、冲突收件箱已清空、无正在进行的恢复事务，并**明确盘点「已同步」状态覆盖不到的内容**：
   - **同步范围排除项**：默认或自定义忽略的目录/文件（如默认忽略 `.obsidian/**`、白名单外插件配置、手动排除规则）不会出现在同步产物中；
   - **超限附件**：超过单文件大小上限而未同步的本地/云端附件；
   - **离线设备未同步改动**：其他尚未上线同步的设备上的本地新增/修改，以及仍在使用旧库的活跃写入；
   - **未迁移的云端历史与快照**：远端旧版本历史对象、快照与已删除文件归档不随新基线自动搬迁。
     **迁移前必须做完整旧库导出并核对清单哈希**：先在**所有设备停止写入旧库**（关闭其他设备上的同步开关或退出 Obsidian，本机完成最后一次同步），然后用只读离线导出工具完整导出旧库并与文件清单哈希核对：`pnpm build:export` 生成 `dist/export.mjs` 后，准备只含连接参数的 JSON 配置（从 `data.json` 复制 `provider`/`endpoint`/`bucket`/`region`/`root` 等非敏感字段，切勿把 AK/SK 写入该 JSON），执行 `WUGAN_USER=... WUGAN_SECRET=... WUGAN_PASSWORD=<旧口令> node dist/export.mjs <配置.json> <全新导出目录>`（该导出器的网络层只允许 `GET`/`HEAD`/`PROPFIND`，绝不写远端，也不会把秘密写盘）。将导出目录与你本地库按相对路径和 SHA-256 清单逐一比对，**把排除项、超限未同步文件、其他离线设备改动和未迁移历史单独记录成清单并手工纳入备份**。
2. **解绑本地旧同步绑定**：在 **设置 → 高级：本地恢复 → 解绑远端**（操作前插件会再次检查 `assertResettable` 且未上传 Outbox 为空）确认解绑。此操作**只清理本机同步元数据、旧密钥、设备 ID 和缓存凭据，不删除本地笔记，也不删除云端任何对象**。注意插件的解绑按钮本身已有弹窗确认；如需保留连接参数用于新桶填写，请先记录 Endpoint/Region/Bucket/新前缀后再操作（解绑会把插件内连接配置重置为空，本地 `.obsidian` 外的笔记文件不受影响）。
3. **换用新目标位置**：重新填写服务商与存储连接信息（RAM AK/SK 会由你在解锁时重新输入并保存在本机），把 **远端目录前缀** 填成一个**全新的空前缀**（例如 `notes-v2/`），或者换一个全新的 OSS Bucket（仍需版本控制未开启、RAM 有 `GetBucketVersioning`）。**不要**把 2SKD 仓库建到已有 `vault.json` 或 `wugan/` 数据的前缀下——插件会拒绝非空目录初始化。
4. **创建新 2SKD 仓库并上传**：确认「新建仓库密钥协议」为 `2SKD 双秘密派生`，点击 **保存并解锁** 输入新口令，在恢复卡弹窗中离线备份并回填确认。插件会在新前缀生成全新 `vaultId`、新 DMK、新 SK 和新 `deviceId`，把本地明文重新加密上传为新基线。
5. **其他设备逐个切换**：其他设备先把本机离线未上传改动单独备份出来（不要假定它们已在旧库云端），同样解绑旧绑定后填写同一个新前缀和新口令 + 新恢复卡的 Secret Key 接入，接入后逐项核对第 1 步清单中的排除项、超限附件和离线改动都已进入新库。**切勿让两台设备在同一时间一边写旧 v1 前缀一边期望自动合并到 v2 前缀**。
6. **保留旧数据直至验收**：在新仓库多端同步验收通过、并用只读导出工具对新库再做一次导出且与第 1 步「旧库导出清单 + 人工补充清单」核对哈希一致之前，**保留旧前缀/旧桶全部对象与第 1 步旧库导出副本原样不删**；确认迁移完整后再由你在 OSS 控制台自行决定是否归档或清理旧桶。
