# Yahaha · AI 游戏创作平台

描述玩法、上传图片或规则，Create 会生成游戏程序、用浏览器试玩并保存私有草稿。作者确认后发布，玩家可从首页搜索并立即加载公开版本。管理员可从管理台查看用户、游戏、额度、生成事件和检查点。

[本地游戏大厅](http://localhost:8080/) · [新版前端实录 · 3 分 32 秒](harness/handoff/video/yahaha-current-ui.mp4) · [系统设计](docs/architecture/system-design.md) · [测试与完成度](docs/delivery/acceptance.md)
## 从干净克隆启动评审栈

准备 Git、Node.js 22.19 或更新的 22.x、已运行且可从当前宿主访问的 Docker 引擎，以及支持 `docker compose up --wait` 的当前版 Compose v2。首次构建需要访问镜像仓库、npm、Debian 和 Alpine 软件包仓库。启动时宿主无需安装 npm 依赖。

在仓库根目录创建本地 `.env`。将示例 URL 和路径替换为获准网关和已有密钥文件的绝对路径。Windows 上 Docker Desktop 可用正斜线表示路径，例如 `C:/approved/path/company-model.key`。使用相同的 Compose 项目名可以复用已有卷。默认项目名是 `yahaha`，全新独立评审可设置 `COMPOSE_PROJECT_NAME=yahaha-review`。

```dotenv
COMPANY_MODEL_BASE_URL=https://company-gateway.example.invalid/v1/responses
COMPANY_MODEL_NAME=gpt-6.2-sol
COMPANY_MODEL_SECRET_PATH=/absolute/path/to/existing/company-model.key
```

由获准的启动器提供密钥文件。路径须能被 Docker 引擎挂载，并能被 app 容器内的 `node` 用户读取。`.env` 只填写文件路径。Compose 仅向 app 挂载 `/run/secrets/company_model_key`。Linux 上应使用仓库外的私有父目录，按实际 UID/GID 授予只读权限。文件型 secret 使用绑定挂载时，Compose 不重映射 `uid`、`gid` 或 `mode`。若缺少获准的网关或密钥挂载，将复现记为 `BLOCKED`。

```sh
node scripts/product/start-reviewer.mjs
```

命令调用 `src/dev-secrets.js`，在 Git 忽略的 `.local/g1-secrets/` 初始化 MinIO 和 manifest 签名配置，并保留已有的完整配置。随后通过 Compose 构建并启动服务、等待就绪、探测 app 是否已加载模型配置，再安装和校验三款游戏。模型探测是本地请求。SQLite 由 app 自动迁移。首次构建耗时另计，服务启动就绪等待上限为 150 秒。

成功后打开 `http://localhost:8080/`。Runtime 的默认地址为 `http://127.0.0.1:8081/`。如修改端口，同时调整相应的 `APP_PORT` 或 `RUNTIME_PORT` 及浏览器 origin。默认栈可使用邮箱注册与登录。Google 和 GitHub 登录在部署方显式配置相应客户端 ID 和 secret 前不可用。

### 面试官本地登录

在独立的本地评审栈完成上面的启动后，执行一次以下命令以启用三个公开演示账号。它将三款样例挂到演示创作者的「我的作品」。这些密码专用于本机面试演示。

```sh
docker compose exec -T app node scripts/product/seed-review-accounts.mjs
```

| 登录身份 | 邮箱 | 演示密码 | 可验收的操作 |
| --- | --- | --- | --- |
| 创作者（普通登录） | `creator@example.test` | `Creator-Local-2026!` | 我的作品、Create、预览、发布 |
| 玩家（普通登录） | `player@example.test` | `Player-Local-2026!` | 首页搜索、Play、点赞、收藏 |
| 管理员（登录时选择「管理员」） | `admin@example.test` | `Admin-Local-2026!` | 管理台、用户、游戏、生成任务 |

普通账号均可创建和游玩。创作者演示账号持有三款样例，玩家账号可用来验收跨账号访问和作品归属。管理员登录后可在管理台查看生成轨迹。

### 现场查看数据库与请求日志

在仓库根目录运行以下命令，直接查看当前评审栈的 SQLite 查询结果。命令打开只读连接，投影字段包括作品标题、发布版本与发布时间。

```sh
docker compose exec -T app node --disable-warning=ExperimentalWarning -e "const db=new(require('node:sqlite').DatabaseSync)(process.env.SQLITE_PATH,{readOnly:true}); console.table(db.prepare('SELECT g.title, v.version_no, r.published_at FROM publish_records r JOIN games g ON g.id=r.game_id JOIN game_versions v ON v.id=r.version_id ORDER BY r.published_at DESC').all())"
```

打开浏览器开发者工具的 **Network**，输入 `bundle/` 筛选，重新进入某款游戏。选择一个资源，在响应头中复制 `X-Request-Id`。在另一终端查看应用日志，按同一 `requestId` 核对 `bundle_read` 事件、`versionId` 和文件路径。Console 可查看页面脚本异常。Compose 可分别查看 app 和 runtime 的容器输出。

```sh
docker compose logs --follow --since=2m app runtime
```

| 作品 | 来源和玩法 |
| --- | --- |
| **风线 27** | 2.5D 山路摩托竞速，限时通过两个检查点并返回终点。 |
| **午夜便利店：谁动了最后一罐冰镇可乐？** | 查看停电记录、询问四位嫌疑人，根据线索指认拿走可乐的人。 |
| **海边邮局：小狗送信（Coastal Post）** | 先前经 Create 生成并发布。用方向键把信送到右岸的灯塔门口。走过左侧断桥会落海。 |

首次启动会为新安装的游戏打印 `created: true`。重跑应保留相同的游戏 ID、版本 ID 和发布时间，并打印 `created: false`。三款游戏均使用原有的公开版本 ID 和文件字节，并由当前安装的签名密钥签发存储 manifest。若选定的卷上已有同一公开版本，脚本校验其公开对象并保留原发布记录。版本冲突或对象校验失败会使启动命令返回非零。复用卷时应保留对应的 MinIO 和签名配置。

排查时在同一目录及配置下执行 `docker compose ps --all` 或 `docker compose logs --tail 100 app runtime objects storage-init`。`docker compose down` 保留 SQLite 与 MinIO 的命名卷。MinIO 只连接后端网络。


## 测试数据与三角色验收

| 身份 | 操作 | 检查结果 |
| --- | --- | --- |
| 玩家 | 首页搜索作品，打开详情、加载游戏、按键操作，登录后点赞或收藏 | 玩法说明、版本、大小和操作反馈；浏览器网络面板可见对应版本的 manifest、模块、图片 |
| 创作者 | 点击左侧 Create，提交文本及素材，打开任务记录，预览草稿再发布 | 原输入、附件、阶段和重试入口；另一个浏览器从首页进入刚发布的作品 |
| 管理员 | 登录时选择管理员身份，进入用户、作品与任务表格 | 受保护接口的权限、角色轨迹、检查点、失败及重试。在后台添加后续管理员，首个管理员见[引导说明](docs/admin-accounts.md) |

安装预置上述三款已通过 Create 生成并发布的 V2 游戏。每个安装独立记录玩家、点赞和游玩次数。导入包保留公开版本与文件摘要，在本地重新签名。交互和生成测试另附[文字、文档、图片、视频和混合输入](harness/fixtures/create-multimodal)。

## 技术栈与交付材料

| 评审项 | 位置和用途 |
| --- | --- |
| Demo 与启动命令 | 配置 [.env.example](.env.example) 后在仓库根目录运行 `node scripts/product/start-reviewer.mjs`，通过 Docker Compose 构建并一键启动。无需公网部署 |
| 技术栈 | 原生 Web 前端负责响应式界面，Fastify 提供 API，SQLite 保存任务与版本，MinIO 保存对象，Pi SDK 调用公司 gpt-6.2-sol，隔离 Chromium 验证玩法 |
| 系统设计 | [系统设计文档](docs/architecture/system-design.md) 涵盖架构图、核心接口、数据模型、Agent 工作流、动态加载、打包与沙箱。[项目文档技能](skills/yahaha-design/SKILL.md) 说明怎样从代码更新它 |
| 演示视频 | [MP4](harness/handoff/video/yahaha-current-ui.mp4) 当前中文深色界面，依次展示三款预置游戏、创作者登录、带图 Create、私有预览、作品发布、另一个账号从首页游玩，以及数据库和服务日志。详见[章节时间表](docs/delivery/current-ui-video.md) |
| 测试与完成度 | [37 项实施账本](docs/requirements/mvp-v2-items.md)，[最终验收记录、限制和下一周计划](docs/delivery/acceptance.md)，[浏览器与数据库实测](harness/evidence/final-public-play.json) |
| AI 协作 | [开发与监督分工、关键提示与缺陷修复](docs/delivery/ai-collaboration.md) |
| 源码仓库 | 本地 Git 随交付保留可审查的提交。GitHub 地址由提交者推送后填写 |

查看状态、运行容器内测试及停止服务：

```sh
docker compose ps --all
docker compose logs --tail=60 app runtime browser-qa
docker compose exec -T app npm test
docker compose down
```



