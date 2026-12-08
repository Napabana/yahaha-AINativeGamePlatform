# Create 多模态附件

Create 支持在同一个任务中提交提示词和以下附件。请为每个文件说明用途。需要展示给玩家的图片应放入图片栏。规则和视频作为私密参考资料使用。

| 栏位 | 数量 | 格式与上限 | 用途 |
| --- | --- | --- | --- |
| 渲染图片 | 0–3 张 | PNG 或 JPEG，每张 5 MiB | 例如玩家角色、障碍物或背景。游戏包使用规范化 PNG。 |
| 私密规则 | 0–1 份 | UTF-8 TXT 或有效 UTF-8 JSON，64 KiB | 例如计分、移动限制和胜负条件。 |
| 私密参考视频 | 0–1 条 | MP4，16 MiB，0.2–10 秒，最长边 1920 像素且像素总数不超过 1920×1080，最高平均 60 帧/秒 | 例如镜头运动、动作节奏和转向。 |

同一账号先预留、上传并确认每份附件。已成功确认的文件可留在当前表单中，失败项支持单独重传或移除。上传提交后，作者可在任务步骤中查看识别、规划、构建和回放进度。中英文界面沿用昼夜主题。

## 处理与发布

服务端校验原始长度和 SHA-256。隔离的媒体服务通过私有 Unix socket 接收 MP4，抽取按播放顺序排列的最多三张 JPEG 帧，并记录实际时间戳。服务使用无网络、只读根文件系统及有限的 CPU、内存、进程数和处理时间。对象存储保留帧记录，视频原件在处理结束后清除。Compose 等待媒体 socket 就绪后启动 app。FFmpeg 默认固定为 Debian 包 `7:5.1.8-0+deb12u1`，宿主构建时需要验证对应软件源仍提供该版本。

公司 Responses 的 Pi 感知角色收到已核验的图片预览和视频帧字节。每张视觉输入不超过 96 KiB，合计最多六张。规划、覆盖检查和代码角色收到结构化文字。规则作为不受信任的创作资料处理。模型调用使用 `store: false`，审计记录保存摘要、用量及状态。结构化结果按权限保留在任务 checkpoint 中。感知 checkpoint 的指纹绑定来源和视觉字节摘要。升级前创建的任务继续使用原有 checkpoint 语义。

游戏包只收录供渲染的规范化游戏图片及现有格式允许的产物。私密原始对象、帧记录和感知结果没有公开资源路径。生成、恢复及发布检查较长的私密观察是否被逐字复制。这项检查覆盖规范化后的直接复制，生成玩法仍可能体现源资料的内容。作者应在发布前预览作品。

每张渲染图片各进行一次隔离回放。回放保留同样的游戏代码和种子，将待测图替换为同尺寸透明 PNG，然后对齐起始或结束画面。有证据表明两张进度画面来自同一步时也可比较。要求至少 24 个像素有一个颜色通道改变至少 16 个等级。未达到门槛会进入有限修复，最终失败时显示 `ASSET_NOT_VISIBLE`。证据绑定实际构建摘要，发布使用通过验证的原始构建。

## 宿主本地验收

使用既有宿主启动器载入公司模型及对象存储配置。为生成回归准备两条旧版演示作品。宿主记录每个命令的退出码和输出，再记录候选提交 SHA 与独立审查编号。

```powershell
Set-Location .
docker compose config --quiet
docker compose build app create-media browser-qa
docker compose up -d --wait --wait-timeout 150
docker compose exec -T app node scripts/product/seed-demos.mjs
docker compose exec -T app node --test src/create-multimodal.test.js src/create-privacy.test.js
docker compose exec -T create-media node --test src/create-media.e2e.js
docker compose exec -T app npm test
docker compose exec -T app npm run test:api
docker compose exec -T app npm run test:browser-qa
docker compose exec -T app npm run test:generation
```

固定验收输入由宿主执行。

- 三轨铁路跑酷。记录三路换轨、跳跃、滑铲、收集、碰撞、胜负与三张渲染图的逐图证据。
- 青绿色 27 号摩托。使用图片、规则及参考视频。检查号码、颜色、渐变转向与实际游戏反馈。核对抽帧时间顺序及公开游戏包。
- 灯塔与狗的海边邮递。检查可辨认的狗、灯塔、邮递流程及第二账号从首页打开同一发布版本。

复测时检查双语昼夜界面、键盘和触控、逐文件失败与重试。在模型调用结束后的 checkpoint 边界重启并记录恢复。公开清单和资源请求应仅包含发布允许的文件。测试、固定输入复测、独立 Gate Review 和发布均为 `NOT RUN`。
