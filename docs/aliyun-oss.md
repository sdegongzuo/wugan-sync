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

- `oss:ListObjects` 用于列出远端对象，`oss:GetObject` 用于读取与 HEAD，`oss:PutObject` 用于上传与创建初始化文件。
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

- 首次连接空 Bucket 或空前缀时，插件会创建加密仓库 `wugan/vault.json`，并把当前库作为基线开始上传。
- 口令用于端到端加密，**遗失后无法恢复**，请妥善保存。
- 目标前缀下已有其它数据时，插件不会强行覆盖已有仓库；请核对 Bucket、区域与前缀是否填错。

## 5. 连接其他设备

在其他设备上安装插件后，填写**相同的服务地址、区域、存储桶与前缀**，输入各自的 AccessKey，再使用**相同的同步口令**解锁。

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

- `wugan/vault.json`：仓库初始元数据与加密后的主密钥（创建后不再覆盖）。
- `wugan/vault-meta.ndjson`：OSS 改密追加日志（包含最新 `keyVersion` 与包裹后的主密钥）。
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
| 解锁提示口令错误                  | 口令不正确。请确认大小写与输入法；口令无法找回，只能使用正确口令。                                                                                                                                     |
| 提示「需确认 OSS 版本控制」       | 无法核实桶版本控制状态。请在 OSS 控制台核对并授予 `oss:GetBucketVersioning`，并在解锁时按提示明确确认风险后继续。                                                                                      |
| 状态显示「OSS 只读」              | 桶版本控制已开启或已暂停，防覆盖保护无效。插件已暂停云端写入，可查看、拉取与恢复本地副本；请更换未开启版本控制的桶或迁移后端。                                                                         |
| 提示「同步游标回退」              | 远端 Head 低于本地已确认进度（旧日志迁移异常或日志被外部改写）。OSS 发起设备会向自己最新一代日志追加 `heal` 记录并回读校验；其他设备保持本地状态并等待修复，日志被删除或覆盖为非追加对象时会保守报错。 |
| 改密提示结果未知/无法确认结果     | 改密请求超时或读取远端失败，插件不会自动重放；已发出的请求仍可能迟到写入。请保留本次新旧两套口令，不要立即换另一新口令重试，稍后锁定并重新解锁验证口令是否生效。                                       |
| 手机端无法连接                    | Endpoint 使用了内网地址。移动端请使用外网 Endpoint。                                                                                                                                                   |
| 上传大文件失败                    | 检查网络与 OSS 账户状态；插件按 4 MiB 分片上传并自动重试，无需开启 S3 分片上传。                                                                                                                       |

插件通过 Obsidian 的 `requestUrl` 访问 OSS，不需要为 Bucket 配置 CORS 规则。
