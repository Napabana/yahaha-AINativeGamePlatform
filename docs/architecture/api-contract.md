# Yahaha HTTP 与 Bundle 接口契约 · G6 候选

## 通用约定

业务 API 前缀为 `/api/v1`，下列路径表省略该前缀。JSON 使用 UTF-8 和 camelCase，ID 为 UUID，时间为 UTC ISO 8601，大小以字节计，SHA-256 使用小写十六进制。输入拒绝未知字段。默认成功状态为 200。错误格式为 `{error:{code,message,requestId,details?}}`。响应带 `X-Request-Id`，`details` 仅含可公开字段路径或限制值。

`S` 要求 `yh_session` Cookie，`O` 同时检查所有权，`P` 可匿名访问。业务写操作要求 `Origin` 精确匹配 `APP_ORIGIN`。会话和 API 响应使用 `Cache-Control: no-store`。身份和对象 key 由服务端决定。

| 状态 | 错误码与处理 |
| --- | --- |
| 400 | `INVALID_INPUT`、`WEAK_PASSWORD`、`INVALID_CURSOR`。按字段或分页提示修正。 |
| 401 | `AUTH_REQUIRED`、`INVALID_CREDENTIALS`。登录失败统一提示邮箱或密码错误。 |
| 403 | `BAD_ORIGIN`。写请求来源不匹配。 |
| 404 | `NOT_FOUND`。资源不存在、未公开或属于其他账号时返回相同错误。 |
| 409 | `EMAIL_EXISTS`、`IDEMPOTENCY_CONFLICT`、`UPLOAD_NOT_READY`、`UPLOAD_MISMATCH`、`TASK_NOT_READY`、`VERSION_CONFLICT`。 |
| 413 / 415 / 422 | `PAYLOAD_TOO_LARGE` / `UNSUPPORTED_MEDIA` / `INVALID_IMAGE`、`INVALID_RULES`、`INVALID_VIDEO`。 |
| 429 | `RATE_LIMIT`、`QUEUE_FULL`、`ACTIVE_TASK_EXISTS`。附 `Retry-After` 秒数。 |
| 502 | `ARTIFACT_UNAVAILABLE`、`ARTIFACT_INTEGRITY`。对象缺失、不可读或校验失败。 |
| 503 | `STORAGE_UNAVAILABLE`、`MODEL_UNAVAILABLE`、`SERVICE_NOT_READY`、`MEDIA_UNAVAILABLE`。依赖不可用。 |
| 500 | `INTERNAL_ERROR`。客户端显示通用提示和请求 ID。 |

创建任务、保留上传和发布均要求 `Idempotency-Key`，长度为 16–128 个 ASCII 字符，使用 `[A-Za-z0-9._-]`。服务端按账号和操作查找记录，摘要覆盖相关路径参数和规范化请求。成功提交与幂等记录共用 SQLite 事务。24 小时内同请求重放返回原状态及响应。摘要不同返回 409，临时依赖失败不消耗键。发布的版本唯一约束持续有效。

## 页面和健康检查 · 无 API 前缀

| 主机 | GET 路径 | 用途 |
| --- | --- | --- |
| app | `/`、`/auth`、`/play/:gameId` | Home、认证、访客 Play 壳。Play 壳通过 API 查询状态。 |
| app | `/create`、`/create/tasks/:taskId/preview` | 登录后可取页面壳，且后续任务 API 验证 owner。无会话跳转到 `/auth`。 |
| app | `/runtime-config.json`、`/create/runtime-config.json` | `{runtimeOrigin}`，供公开 Play 和 owner 预览。 |
| app、Runtime | `/health/live` | `{status:"ok"}`，进程存活。 |
| app | `/health/ready` | `{status:"ok"}` 或 503，检查迁移和 S3。 |
| app | `/health/generation` | `{status:"ok"}` 或 503，另检查模型运行配置及 secret，无推理请求。 |
| Runtime | `/v1/` | 可信 Runtime 壳，在允许的父 origin 内嵌入。 |

## 会话

认证成功返回的 `user` 为 `{id,email,displayName}`。

| Method / path | 权限 | 输入与输出 |
| --- | --- | --- |
| `POST /auth/register` | P + Origin | `{email,password,displayName}` → `201 {user}`，设置会话。邮箱最长 254 字符，密码 12–128 字符，昵称 1–32 字符。 |
| `POST /auth/login` | P + Origin | `{email,password}` → `{user}`，轮换会话。 |
| `GET /auth/me` | S | `{user}`。 |
| `POST /auth/logout` | Cookie 可选 + Origin | 空体 → `204`，删除指定会话并清除 Cookie，重复退出仍返回 204。 |

## 上传与任务

| Method / path | 权限 | 输入与输出 |
| --- | --- | --- |
| `POST /uploads` | S | `{filename,mimeType,size,sha256}` → `201 {artifactId,uploadUrl,expiresAt}`。摘要以原文件字节计算，文件名最长 128 字符。 |
| `PUT /uploads/:artifactId/content` | O | 原文件字节 → `204`。`Content-Type` 和 `Content-Length` 必须匹配声明，服务端还验证 SHA-256。 |
| `POST /uploads/:artifactId/complete` | O | 空体 → `{artifact:{id,mimeType,size,sha256,width,height,status:"ready"}}`。回读验证已存对象，重复调用返回同一记录。未上传返回 409，已过期且未完成返回 404。 |
| `POST /tasks` | S | `{prompt,assets:[{artifactId,usage}],references?:[{artifactId,usage}]}` → `202 {taskId,status:"pending"}`，带 `Location: /api/v1/tasks/:taskId`。 |
| `GET /tasks/:taskId` | O | `Task`。 |
| `GET /tasks/:taskId/steps` | O | `{steps:Step[]}`，按 `runAttempt,seq` 升序。 |

上传预留有效 30 分钟。`uploadUrl` 是绑定本人会话和预留 ID 的同源相对地址。服务端按 ID 串行化 PUT，存储成功后标为 staged。S3 PUT 成功后中断时，重传会按照存储格式的摘要核验已有对象。

| 用途 | 文件扩展名 | `mimeType` | 文件大小 | `complete` 字段 |
| --- | --- | --- | --- | --- |
| 渲染图片 | `.png`、`.jpg`、`.jpeg` | `image/png`、`image/jpeg` | 每张 5 MiB | 规范化 PNG 的 MIME、大小、摘要、宽高 |
| 私密规则 | `.txt`、`.json` | `text/plain`、`application/json` | 64 KiB | 原始规则 MIME、大小和摘要，宽高为 `null` |
| 私密视频 | `.mp4` | `video/mp4` | 16 MiB，0.2–10 秒 | MIME 为 `video/mp4`，大小和摘要对应私密帧记录，宽高为 `null` |

扩展名大小写不敏感。规则要求严格 UTF-8，JSON 还须通过语法检查。视频解码与抽帧限额见 [Create 多模态附件](create-multimodal.md)。

`prompt` 去首尾空白后应为 5–2,000 字符。`assets` 为 0–3 张图片。`references` 可省略，最多包含一份规则和一条视频。所有 ID 去重，`usage` 为 1–120 字符。任务只接受本人已确认的附件。前端每秒轮询，终态停止，网络故障退避至 10 秒，并提供手动刷新。

```ts
interface Task {
  id: string; status: 'pending' | 'running' | 'succeeded' | 'failed';
  currentStep: Role | null; attempt: number;
  createdAt: string; updatedAt: string; finishedAt: string | null;
  error: { code: string; message: string } | null;
  result: { gameId: string; versionId: string; previewUrl: string } | null;
}
type Role = 'planner' | 'generator' | 'validator' | 'repair' | 'artifact';
interface Step {
  runAttempt: number; seq: number; role: Role;
  status: 'running' | 'succeeded' | 'failed'; summary: string;
  startedAt: string; finishedAt: string | null; errorCode: string | null;
}
```

任务终态错误含 `QUEUE_TIMEOUT`、`TASK_TIMEOUT`、`WORKER_INTERRUPTED`、`MODEL_TIMEOUT`、`MODEL_FAILED`、`SPEC_INVALID`、`BUNDLE_INVALID`、`STORE_FAILED`、`PERCEPTION_INVALID` 或 `ASSET_NOT_VISIBLE`。查询失败任务仍返回 200。新幂等键可创建新任务。带附件的感知步骤使用 `planner` 角色并通过摘要区分。审计保存摘要、调用指标及可用 usage，owner API 返回步骤摘要。规则、视频帧和感知数据没有公开资源路径。

## 草稿、发布和访客播放

| Method / path | 权限 | 输入与输出 |
| --- | --- | --- |
| `GET /tasks/:taskId/preview` | O | `PlayDescriptor`，仅任务成功时返回，否则 409。 |
| `POST /games/:gameId/publish` | O | `{versionId}` → `{gameId,versionId,status:"published",publishedAt,playUrl}`。同版本回放原结果，其他版本冲突时 409。 |
| `GET /games?limit=20&cursor=…` | P | `{items:GameCard[],nextCursor:string|null}`。limit 1–50，按 `(publishedAt,id)` 倒序，cursor 为两字段组成的 base64url JSON 数组。 |
| `GET /games/:gameId` | P | `GameCard`。 |
| `GET /games/:gameId/play` | P | `PlayDescriptor`，仅解析当前发布版本。 |
| `GET /games/:gameId/versions/:versionId/bundle/*` | P | `manifest.json` 或已签名的文件原始字节，限当前发布版本。 |
| `GET /preview/tasks/:taskId/versions/:versionId/bundle/*` | O | 文件原始字节，版本须与成功任务和所属游戏匹配。 |

`GameCard` 为 `{id,title,author:{displayName},description,tags,coverUrl,publishedAt,playUrl}`。`PlayDescriptor` 为 `{gameId,versionId,title,manifestUrl,bundleBaseUrl}`。`bundleBaseUrl` 以 `/bundle/` 结尾，随后拼接 `manifest.json` 得到 `manifestUrl`。`coverUrl` 使用已发布版本的 `assets/cover.png`。URL 为同源相对地址，`playUrl` 为 `/play/:gameId`，`previewUrl` 为 `/create/tasks/:taskId/preview`。对象代理核对路径、权限、版本、MIME、长度和摘要。加载遇到网络、授权、摘要或格式错误时中止，并可由退出操作取消。

## Manifest v1

`manifest.json` 必须包含以下字段，拒绝未知项。

| 字段 | 约束 |
| --- | --- |
| `schemaVersion` | `1`。 |
| `gameId`、`versionId`、`version` | 两个 UUID 与正整数版本序号。 |
| `runtime`、`entry` | `"canvas-2d-v1"` 和 `"scene.json"`。 |
| `title`、`description`、`tags` | 标题 1–64 字符，简介 1–240 字符，至多 5 个唯一标签，各 1–20 字符。 |
| `cover` | `"assets/cover.png"`。 |
| `files` | `{path,mimeType,size,sha256}[]` 按路径排序，入口和封面必需。JSON 为 `application/json`，图片为 `image/png`。大小为正整数，路径和大小上限见系统设计。 |
| `keyId`、`signature` | 已知 HMAC 密钥标识与无 padding 的 base64url 签名。签名覆盖去除 `signature` 后的规范 JSON。 |

浏览器获得服务端已验签的 manifest，再核对版本绑定、路径、MIME、上限及文件的长度和 SHA-256。入口和实际引用图片交给 Runtime，封面由主站读取。

`scene.json` Schema 在 `src/web/scene-contract.js`。核心字段为 `dslVersion:1`、`grid:{width,height,walls:[{x,y}]}`、`player:{x,y,speed,health,sprite?}`、`entities:[{id,type,x,y,sprite?}]`、`rules:{win:{kind,target?},timeLimitSec?,enemySpeed?}`、`palette:{background,wall,player,accent}` 和可选 `backgroundSprite`。坐标为零基整数，网格边长 8–64。实体种类为 `collectible`、`chaser`、`exit`。胜利种类为 `collect`、`reachExit`、`survive`。仅 `collect` 使用正整数 target，`survive` 要求时限和可达的追逐者。追逐者碰撞扣生命，归零失败。到时按胜利种类判定。速度 1–6 格/秒，生命 1–5，时限 10–180 秒，色值为 `#RRGGBB`。素材引用只接受已声明的 `assets/{uuid}.png`。共享 Validator 检查场景字段、重叠、目标可达性、实体量及胜负一致性。

## Runtime Contract

Runtime 地址为 `<RUNTIME_ORIGIN>/v1/`。父窗口传入 `init`、随机 `sessionId` 及专用 `MessagePort`，再发送 `{type:"load",sessionId,scene,images}`，其中 `images` 为 `{path,bytes:ArrayBuffer}[]`。子窗口使用相同 `sessionId` 返回 `ready`、`heartbeat`（每秒）、`ended`（含 `result:"win"|"lose"`）、`error`（含安全 `code`）或 `exit`。连续 5 秒无首帧或心跳时释放 iframe。主站也可结束会话。

部署见[系统设计](system-design.md)，执行见[分阶段验收](../requirements/delivery.md)。在 G6 候选中可用 `docker compose exec -T app node scripts/product/demo-evidence.mjs $gameId $versionId` 校验实际观察到的公开版本，第二个 UUID 可省略。宿主应分别使用浏览器公开 descriptor 的 game 与 version ID，错误版本应返回非零退出码。
