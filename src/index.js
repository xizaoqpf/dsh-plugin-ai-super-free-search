import { createSearchService } from './search.js'
import { createWebSearchProvider } from './provider.js'
import { createJinaFetchProvider } from './fetch-provider.js'
import { installAgentOverrides } from './agent-override.js'

export const name = 'dsh-plugin-ai-super-free-search'
export const inject = ['tools']

/**
 * 面板把这些引用存进 DSH 的 credentials 服务（密钥永不落配置文件），
 * 而搜索链路读的是环境变量 —— 官方契约是「凭据服务优先、环境变量兜底」。
 * 这里把两者接起来。⚠ 必须与 src/client.js 里的 REFS 保持一致。
 */
const CREDENTIAL_REFS = [
  'TINYFISH_API_KEY',
  'TINYFISH_SEARCH_BASE_URL',
  'ANYSEARCH_API_KEY',
  'ANYSEARCH_BASE_URL',
  'ANYSEARCH_ZONE',
  'ANYSEARCH_LANGUAGE',
  'DSH_JINA_API_KEY',
  'DSH_SEARCH_ENGINE',
  'DSH_JINA_PROXY_ENABLED',
  'DSH_JINA_PROXY_URL',
]

export function apply(ctx) {
  // 可选注入：部署里没有 credentials 服务时仍然只提供工具（退回纯环境变量）。
  // 用 inject 而非硬依赖，与下面注入 web 的写法保持一致。
  let credentials
  ctx.inject?.(['credentials'], (credentialsCtx) => {
    credentials = credentialsCtx.credentials
  })

  /**
   * 拉取凭据服务里的同名值。单个引用读取失败不影响其它引用；
   * 读不到（或服务未挂载）时返回 undefined，由 process.env 兜底。
   */
  const resolveEnv = async () => {
    if (credentials === undefined) return undefined
    const stored = {}
    for (const ref of CREDENTIAL_REFS) {
      try {
        const resolved = await credentials.resolve(ref)
        const value = resolved?.value
        if (typeof value === 'string' && value.trim() !== '') stored[ref] = value
      } catch { /* 忽略单个引用的读取失败 */ }
    }
    return stored
  }

  const service = createSearchService({ resolveEnv })

  // 关键整合：把免费搜索链路注册成 DSH 的 WebSearchProvider / WebFetchProvider。
  // 配合 profile 里 `web.searchProvider: tinyfish`，内置的 `web_search` 工具
  // 本身就会改走免费 HTTP 通道 —— 模型行为零改变，官方 DeepSeek 的
  // 付费搜索通道（每次 = 一次完整 Messages 调用 + 服务端检索工具）被彻底绕开。
  // 用 inject 而非硬依赖：部署里没有 web 服务时本插件仍然只提供工具，不报错。
  // `?.` 同时让只 mock 了 tools 的测试桩也能装载。
  ctx.inject?.(['web'], (webCtx) => {
    webCtx.web.registerSearchProvider(createWebSearchProvider(service))
    webCtx.web.registerFetchProvider(createJinaFetchProvider(service))
  })

  // 唯一的模型入口：为每个 Agent 注册同名 web_search / web_fetch 并遮蔽内置定义。
  // 不再额外注册 ai_super_search_* 工具，避免同一能力重复注入上下文。
  // provider 接管保留作二道防线，即使某类 preset 没有 web 工具也不会退化为付费通道。
  installAgentOverrides(ctx, { service })

  ctx.effect(() => () => { void service.close() }, 'ai-super-free-search: close')
}
