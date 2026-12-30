# Changelog

本文件记录 **dsh-plugin-ai-super-free-search**（本 fork）相对上游
[huguangyu666/dsh-plugin-ai-super-search](https://github.com/huguangyu666/dsh-plugin-ai-super-search)
的变更。版本号遵循 SemVer；格式参考 [Keep a Changelog](https://keepachangelog.com/)。

## 分叉说明

- 上游仓库：[huguangyu666/dsh-plugin-ai-super-search](https://github.com/huguangyu666/dsh-plugin-ai-super-search)（MIT）
- 本 fork：[xizaoqpf/dsh-plugin-ai-super-free-search](https://github.com/xizaoqpf/dsh-plugin-ai-super-free-search)
- 分叉基线：上游 `main` 的 `f89c679`（package 版本 `0.2.5`）
- 许可证：本 fork 采用 MITNC-1.1（`LicenseRef-MITNC-1.1`），上游 MIT 声明保留在 `NOTICE`
- 维护者：[xizaoqpf](https://github.com/xizaoqpf)

## [0.3.0] - 2026-12-30

本 fork 的首个发布版本。包名、Cordis 插件标识与设置面板标识改为
`dsh-plugin-ai-super-free-search` / `ai-super-free-search`，以便与上游同时安装时区分。

### 改名与仓库

- 包名由 `dsh-plugin-ai-super-search` 改为 `dsh-plugin-ai-super-free-search`。
- Cordis 插件 id 与设置页 section / slot / 表单 id 改为 `ai-super-free-search`
  （`settings.ai-super-free-search.item`、`ai-super-free-search-form`）。
- 错误前缀改为 `[ai-super-free-search:<code>]`；HTTP user-agent 改为
  `dsh-ai-super-free-search/0.1`。
- 版本号提升为 `0.3.0`，`repository` 指向本 fork。
- 许可证由 MIT 改为 **MITNC-1.1**（source-available，非 OSI 开源，含第 2(f) 条对
  Anthropic, Inc. 的排除）；上游 MIT 版权与许可声明保留在 `NOTICE`。
- 新增本 `CHANGELOG.md`、`NOTICE`，并在 README 中补充分叉来源、迁移步骤和许可证说明。

### 工具注册与模型上下文

- 移除四个独立工具：`ai_super_search_web_search`、`ai_super_search_fetch_url`、
  `ai_super_search_local_files`、`ai_super_search_code`，避免同一能力重复注入模型上下文。
- 改为在每个 Agent 作用域注册同名 `web_search` / `web_fetch`，并用
  `tools.restrict({ deny: ['web_search', 'web_fetch'] })` 遮蔽继承来的内置定义。
- 保留 `web.searchProvider: tinyfish` 与 `web.fetchProvider: jina` 的 provider 接管，
  作为第二层保障。
- 删除本地文件检索与代码检索能力（`searchLocalFiles` / `searchCode` 及其路径白名单、
  扩展名过滤等辅助代码）；插件只负责联网搜索与网页抓取。
- 依赖声明仍为 DSH `>= 0.1.0-rc.6`、Node `>= 22.5`。

### 抓取链路

- 新增 Jina fetch provider（`src/fetch-provider.js`，id `jina`），`web_fetch` 的正文
  提取统一复用 `fetchUrl`，保留 SSRF 防护、重定向限制与截断逻辑。
- `fetchUrl` 的返回值补充 `statusCode`；统一剥离 Jina 返回的
  `Title | URL Source | Published Time | Markdown Content:` 头部。
- 搜索与抓取支持 `AbortSignal`，取消时抛出 `请求已取消`。
- 新增与官方一致的 `web_search` / `web_fetch` 呈现钩子（官方 output、presentationMeta、
  搜索与抓取卡片），前端显示效果与官方工具一致。

### Jina 代理

- 设置页新增「使用代理访问 Jina」开关与代理地址输入，对应凭据引用
  `DSH_JINA_PROXY_ENABLED` / `DSH_JINA_PROXY_URL`。
- 仅有显式开启（`DSH_JINA_PROXY_ENABLED=1`）且地址合法时，Jina 的搜索与抓取请求
  才通过按需加载的 `undici.ProxyAgent` 走代理；其它搜索后端不受影响。
- 代理地址无效、缺少 `undici` 或未开启时自动跳过代理，不会中断搜索链路。
- 设置页通过 `credentials.describe(DSH_JINA_PROXY_URL)` 回显勾选状态；取消勾选时
  保存 `DSH_JINA_PROXY_ENABLED=0` 并 `unset` 地址；勾选但未填地址且此前未配置时会
  明确提示并中止保存。

### 修复

- 修复 Agent 级工具注册 / 遮蔽在 `tools/change` 事件中重入的问题。此前与
  `@deepseek-ai/dsh-timeline` 等同样监听 `tools/change` 的插件叠加时，新建会话会报
  `tool registry inclusion cycle reaches ctx.tools`。现在所有对 `tools` 的写操作统一
  加 `mutate` 重入锁，插件卸载时的 `cleanupAll` 例外，保证注册与限制一定释放。
- 修复设置页代理开关保存后无法回显的问题（原先勾选状态只存在组件本地 state）。
- 修复保存后残留明文输入的问题；保存成功后清空密钥与代理输入。

### 测试

- 测试总数 44 项（新增 `agent-override`、`fetch-provider` 等测试），覆盖同名工具
  注册/遮蔽/销毁/回滚、`tools/change` 重入回归、Jina provider、代理开关与
  `ProxyAgent` dispatcher、官方呈现钩子。
- 在隔离的 DSH 环境中以 `headless + @deepseek-ai/dsh-timeline` 验证：新建会话不再报
  inclusion cycle。
- 使用已保存的代理凭据对照验证：代理开启时抓取走 `jina`，关闭时回退 `direct_html`；
  搜索均走 `tinyfish`。

### 发布与分发

- npm 官方源：`dsh-plugin-ai-super-free-search@0.3.0`
- GitHub Release：`dsh-plugin-ai-super-free-search-0.3.0.tgz`
