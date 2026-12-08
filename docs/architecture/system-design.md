# Yahaha 系统设计

当前 Create 流程生成模块化 JavaScript 游戏。玩家从公开版本描述获取实际 Bundle，浏览器在独立 origin 的 iframe 中运行游戏。历史版本也支持声明式场景。本页后半部保留初版实现记录。

## 组件与信任边界

```mermaid
flowchart LR
  U[创作者 / 玩家 / 管理员] --> A[Fastify 与 Web 页面]
  A --> D[(SQLite)]
  A --> O[(私有 MinIO)]
  A --> W[任务租约与工作器]
  W --> M[Pi SDK / 公司 Responses API]
  W --> Q[隔离 Chromium 试玩]
  W --> F[隔离媒体处理]
  W --> O
  W --> D
  U --> R[独立 Runtime origin]
  A -->|校验版本与对象后返回文件| U
  U -->|经过校验的游戏文件| R
```

Fastify 同时托管浏览器 UI 与业务 API，可用同一会话处理创作和管理。SQLite 负责事务、所有权、额度与检查点，适合单机演示。MinIO 实现 S3 接口，将图片与游戏包从数据库分离。Chromium 检查实际渲染和输入效果。浏览器 QA 与媒体服务各自关闭容器网络，通过 Unix socket 与应用通信。公司模型凭证只挂载给 app。[部署配置](../../compose.yaml)

## 从创意到草稿

1. 创作者提交玩法文本、图片及其用途，可附规则文档或视频参考。任务持有附件引用。服务端验证所有权和输入，并在适用时提取图片和私有参考资料的观察结果。
2. 规划角色生成玩法、输入、结局和可重放的检查用例。覆盖审查对照原始需求，返回遗漏及修订要求。下一轮收到上版草稿和逐项意见。结构错误也会反馈给规划器。
3. 生成角色输出游戏模块。平台组装可信入口、控制描述和素材。QA 加载实际文件，模拟操作，对比操作前后及省略输入时的画面。要求上传素材可见时还要逐图验证。可修复失败带着诊断和候选代码返回生成角色。
4. QA 通过后预留游戏与版本 ID，上传并读回校验，随后以事务提交草稿与文件索引。作者可预览，再明确选择发布。首页只列已发布游戏。
5. 任务保存阶段、输入输出摘要和检查点。续跑验证原输入与已保存产物，重用已确认的步骤。页面显示失败阶段、可执行操作及规划遗漏，管理员可查看角色、尝试次数、父子事件和失败证据。模型结果不确定时，界面提示再次请求可能产生费用。

[生成工作器](../../src/v2-generation.js) · [角色输入输出](../../src/v2-role-contract.js) · [浏览器 QA](../../src/v2-qa-worker.js) · [所有者任务视图](../../src/task-inputs.js)

## 接口、数据和产物协议

| 操作 | 持久化及边界 |
| --- | --- |
| 登录、注册、第三方首次登录与绑定 | 受保护操作使用会话并校验请求来源。绑定以当前登录身份发起。管理员入口再次验证权限。 |
| POST /api/v1/tasks | 创建任务，记录所有者、玩法和附件。幂等处理保护重复提交。 |
| GET /api/v1/tasks/:taskId，POST …/retry | 取回进度和失败原因，恢复符合条件的检查点。请求者须拥有任务。 |
| GET /api/v1/tasks/:taskId/preview | 返回私有草稿版本描述和 Bundle 入口。 |
| GET /api/v1/games | 列出公开游戏。Play 根据版本描述加载对应 manifest 和文件，并记录游玩事件。 |
| 管理端 | 通过后台表格检索账号、游戏、任务轨迹、文件状态及运行指标，权限由服务端验证。 |

generation_tasks 关联原输入、task_assets、task_references；trace_events 和 generation_checkpoints 记录执行；games 和 game_versions 表达作品与版本；bundle_artifacts 将版本映射到私有对象键、MIME 类型、字节数及 SHA-256；publish_records 记录发布。发布指针和已提交版本共同决定公开可见性。[数据迁移](../../src/migrations) · [创建与预览 API](../../src/create-api.js)

V2 manifest 声明 web-game-v2、入口、版本和文件清单。宿主页校验版本、路径、MIME、长度和摘要，游戏在 sandbox="allow-scripts" 的独立 iframe 中运行。沙箱、可信入口、签名清单与版本绑定共同限制生成程序可访问的资源。原始私有规则文档只参与生成。公开交付使用通过检查的游戏文件。[V2 协议](../../src/web/v2-contract.js) · [生成与校验](../../src/v2-artifact.js) · [Play](../../src/web/play-client.js)

## 已知运行边界

单机 SQLite、一个工作器和依赖外部模型影响并发与完成时间。回放能验证已编写的场景，游戏平衡、美术表现和未覆盖的玩法分支仍需人工试玩。OAuth 真站授权需要部署方配置；本地使用可控提供方验证首次登录、绑定与冲突。API 故障、租约中断、损坏的检查点及配额耗尽分别显示对应状态。恢复时保留原始失败记录。

---

## 历史设计记录 · 初版 G6

以下记录描述初版 DSL 游戏、当时的阶段与运行预算。当前 V2 流程和数据格式见上文。


G0 设计由 REV-0003 批准。G3–G6 候选由宿主按实际 Git 对象验收。需求范围、接口和次日命令见 [PRD](../requirements/prd.md)、[HTTP 与 Bundle 契约](api-contract.md)、[最终验收清单](../requirements/acceptance.md)和[分阶段验收](../requirements/delivery.md)。

## 部署与选型

```mermaid
flowchart LR
  B[浏览器 Home / Create / Play] --> A[app · Fastify API 与静态页面]
  A --> D[(SQLite · 持久卷)]
  A --> O[(MinIO · 私有 S3)]
  A --> W[应用内异步工作器]
  W --> M[公司 Responses API]
  B --> R[独立站点 Runtime iframe]
  B -. 通过 MessagePort 发送已验证的场景与 PNG .-> R
```

| 决策 | 原因与代价 |
| --- | --- |
| Node.js 22、Fastify、原生 ES modules、Canvas 2D | 页面和 API 同源，工作器和浏览器共用场景 Schema。新增页面应同步更新显式路由、镜像 `COPY` 和构建白名单。 |
| `node:sqlite`、SQL 顺序迁移 | 单节点单副本，启用外键、WAL 和 busy timeout。数据库事务只做 SQL。多副本和持续写入压力需要重新评估 PostgreSQL。 |
| MinIO 与 AWS SDK | 通过真实 HTTP 读写私有桶。迁移到其他 S3 兼容服务需复核 endpoint、签名、条件写入、权限和读取校验。应用代理统一授权，消耗应用带宽。 |
| 应用内工作器和公司 Responses API | SQLite 持久化任务与租约，同一进程一次认领一个任务。连通性、配额、时延和输出质量影响生成。 |
| 声明式游戏 Bundle 与独立 Runtime | 可信 Canvas 引擎解释 JSON 数据。生成效果受 DSL 的可表达范围限制。 |
| Compose、`node --test` 和 Playwright Chromium | 单测、确定性夹具、真实存储、真实生成和浏览器分别提供证据。 |

Compose 包含 `app`、`objects`、`runtime`、一次性 `storage-init` 和按需 `storage-test`。SQLite 与对象使用独立持久卷。app 以非 root 身份连接后端网络和出站网络。MinIO 只连接后端网络。Runtime 不连接后端网络。仅 app 和 Runtime 向宿主开放环回端口，默认主机名分别为 `localhost:8080` 与 `127.0.0.1:8081`。公开部署采用两个 HTTPS 主机名。宿主配置真实公司网关及 app secret mount，公开示例保留占位值。真实启动与脱敏说明见 [README](../../README.md)。

## 入口、角色与数据模型

| 使用方 | 入口、读取与权限 |
| --- | --- |
| 访客 | `/` 从 SQLite 查询已发布作品，按 `(publishedAt, id)` 倒序游标分页。卡片展示封面、标题、作者、简介、标签和发布时间。`/play/:gameId` 只通过公开 API 解析当前发布版本。访客无需账号行。 |
| 创作者 | `/auth` 进入邮箱会话，`/create` 和预览页面要求登录。任务、素材及草稿 API 按 owner 查找。除公开的当前版本外，其他账号与不存在的资源统一返回 404。 |
| 维护者 | 通过宿主只读证据命令核对任务、版本、发布和对象。后台、公开内容审核和完整指标系统尚待实现。 |

Web 静态资源位于 `src/web/`，由 `src/web.js` 枚举路由。Runtime `/v1/` 由 `src/runtime.js` 生成。app 与 Runtime 镜像分别复制所需文件。Docker 构建上下文只允许产品代码、明确的脚本、迁移与测试。应用未挂载 `public/` 目录。

邮箱去除首尾空白并小写。密码使用异步 scrypt、随机盐及固定成本参数，验证采用常量时间比较。会话由 32 字节随机值标识，数据库保存 SHA-256 摘要。注册、登录时轮换，服务端过期 7 天，退出删除。Cookie 为 host-only、HttpOnly、SameSite=Lax、Path=/，HTTPS 加 Secure。业务写接口验证精确 Origin。登录按 IP 与邮箱限流，上传按账号限额和文件上限约束。

UUID 用 TEXT，时间用 UTC ISO 8601，SHA-256 用小写十六进制。所有权与版本指针使用复合外键，状态与长度使用 CHECK。JSON 游戏数据受共享 Schema 约束。

| 表 | 关键字段、关系与约束 |
| --- | --- |
| `users`、`sessions` | 邮箱唯一，会话摘要作主键并引用用户，索引覆盖用户和过期时间。 |
| `artifacts` | 素材按 `(id,owner_id)` 匹配。对象索引保存 bucket、key、MIME、长度和摘要。状态为 reserved、staged、ready。 |
| `generation_tasks`、`task_assets` | 保存任务输入、状态、错误、尝试次数、租约和总截止时间。素材以 `(task_id,artifact_id)` 唯一，两侧均用 owner 参与复合外键。入队只接受 ready 素材。 |
| `agent_steps` | `(task_id,run_attempt,seq)` 唯一。保存角色、状态、受限的 JSON 输入输出、摘要、错误码与时间。任务 API 返回摘要。 |
| `games`、`game_versions`、`bundle_artifacts` | 游戏包含 owner 与唯一来源任务，版本号在游戏内唯一。发布指针绑定本游戏，版本对象按版本与路径索引。 |
| `publish_records`、`idempotency_keys` | 按版本保存唯一发布记录。幂等请求按 `(owner_id,operation,key)` 唯一，并以请求摘要判定有效重放。 |

### Google / GitHub OAuth 设计

两种设计均属题目必交，真实接通任一属于加分。当前 Demo 支持邮箱认证。拟增加 `oauth_identities(provider,subject,user_id FK,created_at)`，以 `(provider,subject)` 为主键并索引 `user_id`。供应方适配器将身份映射到稳定 `subject` 和已验证邮箱。首次登录可创建无本地密码账户，迁移时放宽 `password_hash`。遇到同邮箱账号时先登录既有账号并重新验证，再主动绑定。

| 供应方 | 配置与回调验证 |
| --- | --- |
| Google | 服务端 Client ID/Secret、精确回调 URL、`openid email profile`。授权码交换后校验 ID Token 签名、发行者、audience、过期时间和 nonce，以 `sub` 标识身份，检查 `email_verified`。 |
| GitHub | 服务端 Client ID/Secret、精确回调 URL、`read:user user:email`。授权码交换后向受信 API 查询用户 ID 与已验证邮箱，以稳定用户 ID 标识身份。 |

服务端生成一次性 state 和短期事务，绑定发起浏览器、供应方和登录或绑定意图。供应方支持时采用 PKCE S256，Google 事务另存 nonce。回调校验并消费事务后由服务端换码。绑定时还要校验原会话，成功后沿用会话轮换。身份流程只需长期保存身份字段。接入第三方时注册适配器与回调，沿用身份唯一键、会话和绑定规则，补回调与冲突测试。

## 产品工作流与公司模型

开发 Writer 是 Pi，独立 Reviewer 是个人 Codex App。Pi 和产品后端分别使用宿主批准的公司 `gpt-6.2-sol` 运行时路径。独立 Reviewer 按候选 SHA 核对证据。

应用使用短状态机复用 SQLite 的任务、步骤和租约。LangGraph 适合需要更多分支、检查点或人工审批的工作流。OpenClaw、Hermes 或 Pi 若作为产品工作流框架，需要额外约束其工具、会话和部署边界。本方案将模型调用限定于结构化数据生成，由应用执行确定性验证与实际存储。

`src/model.js` 从 app secret mount 或后端进程环境读取 key，向宿主配置的 `/v1/responses` 发送服务端请求。每个模型步骤有 85 秒时限和 2048 个输出 token 上限，请求与响应有独立字节限制。请求设置 `store:false`、`stream:false`，拒绝重定向。网关明确拒绝结构化格式时，可在同一步预算内改用提示携带 Schema。真实响应 ID 和可用 usage 存在步骤输出，远端故障映射到固定可读消息。

| 角色 | 输入与输出 | 失败处理 |
| --- | --- | --- |
| Planner | 创意、素材 ID、用途与尺寸、玩法词表生成 GameSpec | 规格校验不通过进入失败终态。 |
| Generator | 规格、创意、素材槽位生成声明式游戏设置 | 候选交 Validator。 |
| Validator | 规格、设置、素材白名单编译并检查场景 | 校验字段、边界、重叠、可达性及所有选中素材的角色绑定。 |
| Repair | 候选、校验错误、规格和素材槽位生成修订 | 最多一次，由同一 Validator 复验。 |
| Artifact | 根据通过的场景和实际 PNG 生成签名 Bundle、版本对象与草稿 | 对象写入并读回校验后，才提交任务成功事务。 |

创意和素材说明按不可信数据处理。公司网关接收文本和图片元数据，应用负责对象存储与权限。PNG 字节从 MinIO 校验后复制到 Bundle。引擎支持收集、到达出口和限时生存，创意是否准确还需人工试玩。

队列最多 10 个活跃任务，每账号最多 1 个。最长排队 10 分钟，认领后总预算 300 秒。租约 45 秒，每 15 秒刷新，并以当前 token 更新。过期最多再认领一次，保留原截止时间。旧执行遗留的 running step 转为 failed。停止时中止活动请求。每次执行使用单独的候选版本 UUID，只有当前租约持有者能提交成功、草稿和索引。暂时性对象写入故障在预算内重试一次。终态失败后可使用新幂等键提交新任务。

## Bundle、发布与样例来源

- 上传先保留 ID，验证长度、摘要、magic bytes、内容类型、扩展名及解码。Sharp 限制解码源为 4 MP，将最长边规范到 1024 像素，剥离元数据并将输出限制为 4 MiB PNG。封面由可信代码按场景色板和布局生成。
- 私有桶使用 `uploads/{ownerId}/{artifactId}/image.png` 和 `bundles/{gameId}/{versionId}/{path}`。对象索引保存实际 bucket、key、MIME、长度与摘要。对象条件写入接受已存在的同字节内容，检测到不同内容时失败。
- Bundle v1 固定入口 `scene.json`，使用 `dslVersion:1`。其余仅 `assets/{uuid}.png` 与 `assets/cover.png`，最多 5 个文件，合计最多 14 MiB。入口最多 64 KiB，manifest 最多 32 KiB。路径匹配精确白名单。manifest 对移除 `signature` 后的规范 JSON 使用 HMAC-SHA-256，读取时核验签名、索引摘要、版本绑定和 Schema。
- 发布先读回并验证所有对象，SQLite 事务再次检查所有权、版本和当前指针，原子写公开记录、指针及时间。草稿不会进入目录。读取时重新校验授权及文件。损坏和缺失会中止该次加载。
- `scripts/product/seed-demos.mjs` 提供两款明确标为手工的作品。它验证共享 Schema，通过同一 Bundle 签发及对象读回流程，并以固定 ID 和事务写入公开索引。复跑检查已有记录和对象完整性。第三款作品由 Create 使用真实公司生成并显式发布，可通过 `games.source_task_id` 关联任务。三个发布版本走同一个 Home/Play 与证据入口。
- S3 与 SQLite 无共享事务，部分写入可能产生无索引对象。孤立对象清点与清理工具尚未交付。维护设计拟先只读列出超过保留期且无索引、无活跃任务的候选，实际清理前重新核对。

## Play 与沙箱

浏览器先请求 descriptor 和 manifest，再经同源受控代理请求场景及实际引用的 PNG。Play 只读当前发布版本，owner 预览绑定任务和版本。响应设置 `Cache-Control: no-store` 与 `X-Content-Type-Options: nosniff`。浏览器核对 MIME、长度和 SHA-256，加载有 15 秒总截止时间和取消能力。重开会重新读取当前版本。服务端读取日志以 `requestId`、`versionId` 和路径关联网络请求与 DB 对象索引。

Runtime 仅提供可信壳和引擎。iframe 使用 `sandbox="allow-scripts"` 与 `referrerpolicy="no-referrer"`。独立主机名和 host-only Cookie 限制 Cookie 范围。Runtime CSP 使用 `default-src 'none'`、固定脚本与样式哈希、`img-src blob:`、`connect-src 'none'`、`object-src 'none'`、`base-uri 'none'`、`form-action 'none'` 和精确的 `frame-ancestors`。父站 `frame-src` 仅允许配置的 Runtime origin。权限策略禁用摄像头、麦克风及定位。

父窗口将一次性 `MessagePort` 转移给指定 iframe 的窗口对象。opaque origin 初始化用 `*`，子页面检查父 origin 与 source，之后在端口上检查消息类型、大小和会话 ID。Runtime 将 PNG 解码为位图，在 Canvas 中绘制，回传首帧、错误、心跳、胜负和退出。5 秒无首帧或心跳会释放 iframe。引擎采用定步长，最多 64×64 网格、128 个实体，每帧最多推进 4 个模拟步，会话上限 10 分钟。

## 运维与验收边界

| 观察面 | 操作与判定 |
| --- | --- |
| Docker 和依赖 | `/health/live` 检查进程，`/health/ready` 检查 SQLite 和私有桶，`/health/generation` 附加检查模型配置。真实推理由生成验收单独验证。 |
| Create | `npm run test:api` 测真实会话和上传，`npm run test:generation` 对接真实公司模型，Chromium 核对步骤、刷新、图片和草稿操作。 |
| Home 与 Play | `npm test` 含目录和种子测试，Chromium 检查真实远端播放及受控错误和胜负夹具。隔离栈中再做真实依赖中断恢复。 |
| 版本取证 | `scripts/product/demo-evidence.mjs` 只读 SQLite，核验当前发布、来源任务和版本对象。结合 Network 与 app 日志区分浏览器、API、对象存储和 Runtime 故障。 |
| 发布限制 | OAuth 为设计项。签名密钥轮换、长期内容审核、跨标签任务历史与孤立对象维护属于后续工作。真实验收、独立审查、录像与发布审批由宿主记录。 |

最终验收、录像和证据目录见[次日验收手册](../requirements/delivery.md)。
