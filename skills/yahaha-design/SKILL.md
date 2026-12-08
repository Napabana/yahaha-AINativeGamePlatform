---
name: yahaha-design
description: 从 Yahaha 仓库的 Compose、路由、数据库迁移和生成工作器更新系统设计文档。适用于架构或接口变化后的交付复核。
---

以仓库根目录为工作目录，更新 docs/architecture/system-design.md。先记录 git rev-parse --short HEAD，若设计来自未提交工作区要注明。

1. 从 compose.yaml 和 Dockerfile 核对进程边界、网络、端口、卷及密钥挂载。图中的每条连线都要能对应实际代码或服务定义。
2. 从 src/app.js 追踪 register 调用，再核对各模块的路由、会话和所有权检查。从 src/db.js 按实际顺序阅读 src/migrations，核对主键、版本关系和发布指针。
3. 从 src/v2-generation.js 追踪单次 Create，包括多模态识别、规划审查、代码生成、浏览器 QA、修复、签名打包及草稿提交。区别失败终止、自动修复和用户显式重试。依据 src/web 的真实入口说明公开游戏动态加载流程，并说明旧版协议如何兼容。
4. 用相对文件链接标注实现。结合实际测试记录分别列出模拟、真实网关、已发布包和未验项。保留已知问题，用 git diff 核查文字和代码的一致性。来源限于公开实现、测试和脱敏证据。环境变量只列名称和用途。
