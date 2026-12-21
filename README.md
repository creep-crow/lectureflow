# LectureFlow · 全英课堂听讲助手

LectureFlow 用麦克风收听英文课堂，实时显示英文原文和中文译文。你可以边听边记笔记，课后回看双语记录、导出 Markdown，或让支持 MCP 的 AI 助手整理课堂重点。

[下载最新版](https://github.com/creep-crow/lectureflow/releases/latest) · [安装与升级](docs/LOCAL.md) · [使用说明](docs/USER_GUIDE.md) · [连接 AI 助手](docs/MCP.md)

## 安装与启动

从下载页取回对应的压缩包和 `SHA256SUMS.txt`，按[校验说明](docs/LOCAL.md)核对文件后，完整解压到可写目录。

| 系统 | 下载文件 | 在解压目录中启动 |
| --- | --- | --- |
| Windows 10 / 11 | `lectureflow-vX.Y.Z.zip` | 双击 `start.cmd` |
| macOS / Linux | `lectureflow-vX.Y.Z.tar.gz` | 运行 `bash start.sh` |

首次启动需要联网。脚本会准备 Node.js 和 npm、安装依赖、构建应用并初始化本地数据库。浏览器默认打开 [本地课堂](http://127.0.0.1:5173/)，无需登录 ChatGPT。听讲时保持启动窗口开启，结束后按 `Ctrl+C` 停止后台。

只想提前安装时，在启动命令后加 `--prepare-only`。下载默认使用 npmmirror，Node.js 另有华为云备用镜像。更换下载源、端口和修复安装的方法见[本地运行指南](docs/LOCAL.md)。

## 开始第一堂课

1. 打开 [Google AI Studio](https://aistudio.google.com/)，用 Google 账号登录，进入 [API Keys](https://aistudio.google.com/api-keys)。
2. 选择项目并创建或复制 API Key。只使用免费层级时，请核对项目的 Billing Tier 为 Free Tier。可用模型、配额和费用以服务商控制台为准。
3. 在 LectureFlow 的“连接设置”中填写 Gemini API Key，选择麦克风。实时模式默认使用 `gemini-3.5-transcribe-live`。需要分段转写时，可在“高级设置”中将“转写方式”改为“兼容分段”。
4. 选择 DeepSeek 或 OpenAI 兼容的翻译接口，填写对应的密钥和模型。可以获取模型列表，也可以手填模型 ID。点击“保存并应用”，再点“开始听讲”并允许浏览器使用麦克风。若从开始听讲时的提示进入设置，直接点“保存并开始听讲”。

**翻译接口单独计费。** 一个接口可配置最多 16 枚支持相同模型的密钥，用换行、逗号或分号分隔。并发可设为 1–6，实际并发不超过密钥数。多枚密钥可能共用同一账户的配额。润色也会消耗翻译额度。

本地版默认允许 `api.deepseek.com` 和 `api.openai.com`。使用自定义 HTTPS 接口时，在根目录的 `.env` 中填写所有要用的可信域名，重启后台后再到网页设置接口地址。下面的配置保留了两个官方接口，并添加了一个自有网关。

```dotenv
TRANSLATION_ALLOWED_HOSTS=api.deepseek.com,api.openai.com,gateway.example.com
```

将示例中的 `gateway.example.com` 换成你的实际域名。详见[自定义翻译接口域名](docs/LOCAL.md#自定义翻译接口域名)。

## 听讲、笔记与回看

| 场景 | 操作与预期结果 |
| --- | --- |
| 跟读双语字幕 | 英文定稿后先显示中文初译，再结合上下文整理相邻片段。向上翻看时暂停跟随，点“回到最新”继续跟读。 |
| 网络中断 | 实时模式会尝试恢复会话，未发出的音频在内存中最多缓存约一分钟。长时间断网仍可能缺失语音。 |
| 麦克风暂停或断开 | 检查设备和浏览器权限，按提示点“恢复采集”或重新选择麦克风。 |
| 记笔记 | 停笔后自动保存。若另一窗口已经修改笔记，页面会把本地草稿附在最新内容后，请整理后再次保存。 |
| 下课与续录 | 停止听讲后等待尾句、翻译和同步完成。点“继续听讲”沿用原课堂和时间进度，下一门课可新建课堂。 |
| 回看与导出 | 在“课堂记录”中按标题搜索、重命名或导出 Markdown。长课堂会分批加载，若只读到部分内容，可重试加载完整记录，或先导出带有部分内容提示的文件。误删的课堂可从回收站恢复。 |

若页面提示登录过期，请点“重新连接登录”。遇到同步失败时，保持页面开启，先导出备份，再点“重试同步”。个别格式异常的片段会进入隔离区，其他片段仍可保存。逐条检查隔离记录后再决定是否移除。

## 用 AI 助手整理课堂

1. 启动并保留本地后台，在网页中打开“连接总结助手”，选择 Codex、Claude、Cursor、VS Code / Copilot 或通用 MCP 客户端。
2. 复制生成的 JSON 或 TOML 配置，只合并 `lectureflow` 条目。也可双击 `mcp-config.cmd` 或运行 `bash start.sh --export-mcp-configs` 导出全部配置。更换安装路径或端口后需重新生成。
3. 在客户端发送网页提供的总结请求，或使用 `summarize_classroom` 模板。允许写入时，助手可将分析追加到“课堂总结”，个人笔记单独保留。只需在聊天中查看结果时，选用“只读连接”。

总结由你在客户端发起，模型和登录由客户端提供。本地 MCP 服务本身无需 OpenAI API Key。ChatGPT 网页版无法直接启动本地 stdio 服务，可上传导出的 Markdown 进行分析。多个客户端共用时，请先单独启动网页后台。详见 [MCP 接入说明](docs/MCP.md)。

## 数据、用量与备份

- 取得课堂录音许可后再开启麦克风。音频会发给 Gemini，原文和有限的双语上下文会发给所选翻译服务。使用 AI 总结时，连接的客户端可读取授权范围内的课堂和笔记。
- 本地数据库位于 `.wrangler/state`，保存转写、译文、笔记、分析和服务用量记录。应用不持久保存原始录音。
- 要核对单堂课的用量，打开该课堂的详情页，将地址中的 `/records/` 替换为 `/api/usage?classroomId=`，保留末尾的课堂 ID。返回的 JSON 包含按接口和模型汇总的统计。部分服务不返回完整用量，实际费用以服务商账单为准。
- 浏览器在 localStorage 中明文保存你填写的连接参数和密钥，可在“连接设置”中清除。也可在本机 `.env` 中配置 `GEMINI_API_KEY` 和 `DEEPSEEK_API_KEY`。不要分享这些文件或浏览器配置。
- 浏览器使用 IndexedDB 暂存未同步的片段和笔记草稿。恢复时需使用同一浏览器配置、地址和端口。清理站点数据、禁用存储或使用隐私窗口都可能使草稿无法恢复。关闭页面前请确认同步完成。

**升级前**先停止听讲，确认同步完成，关闭 MCP 客户端并退出后台。备份 `.wrangler/state` 和 `.env`，再将新版程序文件复制到原目录，保留 `.env`、`.wrangler` 与 `.sites-runtime`。再次启动时脚本会应用待执行的数据库迁移。自行部署到远程 D1 时，先备份，再按 [drizzle](drizzle/) 中的编号依次应用尚未执行的迁移。

清理本地运行环境可双击 `uninstall.cmd` 或运行 `bash uninstall.sh`。卸载脚本保留源码、课堂数据库、密钥和备份。更多说明见[部署指南](docs/DEPLOYMENT.md)、[架构说明](docs/ARCHITECTURE.md)与[第三方许可](THIRD_PARTY_NOTICES.md)。
