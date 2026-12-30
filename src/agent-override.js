/**
 * 按 Agent 接管 DSH 内置的 `web_search` / `web_fetch`。
 *
 * DSH 的工具注册表按作用域分层：Agent 自己的 `agent.ctx` 是更近的作用域，
 * 同名注册会遮蔽从 global / preset 继承来的内置工具（同一作用域内重名才会
 * 报错）。因此这里在 `agent/created` 时给每个 Agent 注册同名工具，再用
 * `restrict({ deny: [...] })` 把继承来的内置定义隐藏掉——两层保险。
 *
 * 关键约束：
 * - `agent.ctx.tools.register` 的注册归 Agent 作用域所有；插件卸载不会自动
 *   释放它们，所以本模块把每个 disposer 记在 masks 里，并在插件 effect 中统一清理。
 * - `sync` 必须幂等：resume / preset 变化 / tools/change 都可能重入。
 * - 某个 Agent 注册中途失败时先回滚已注册的部分，避免留下半个 `web_search`。
 *
 * @module dsh-plugin-ai-super-free-search/agent-override
 */

import {
  fetchMetaFromValue,
  formatFetchOutput,
  formatSearchOutput,
  presentFetchCall,
  presentFetchResult,
  presentWebSearchCall,
  presentWebSearchResult,
  searchMetaFromWebValue,
} from './present.js'

export const WEB_SEARCH_TOOL_NAME = 'web_search'
export const WEB_FETCH_TOOL_NAME = 'web_fetch'
export const WEB_SEARCH_MAX_QUERIES = 10
export const WEB_SEARCH_MAX_RESULTS = 10
export const WEB_FETCH_MAX_OUTPUT_CHARS = 200_000

/** 把任意后端错误转成可读消息。 */
function errorMessage(error) {
  return String(error?.message || error || '搜索失败')
}

/** 校验并规范化 `queries`：1–10 个非空、去重后的查询。 */
export function parseSearchQueries(input) {
  const raw = Array.isArray(input?.queries) ? input.queries : []
  const queries = [...new Set(raw
    .filter((value) => typeof value === 'string')
    .map((value) => value.trim())
    .filter((value) => value.length > 0))]
  if (queries.length === 0) throw new Error('queries 至少需要一个非空搜索词')
  if (queries.length > WEB_SEARCH_MAX_QUERIES) {
    throw new Error(`queries 最多支持 ${WEB_SEARCH_MAX_QUERIES} 个搜索词`)
  }
  return queries
}

/** 把多个查询的 results 按轮次合并、按 URL 去重，并限制总来源数。 */
export function mergeSearchOutcomes(outcomes) {
  const lists = outcomes.map((outcome) => (Array.isArray(outcome?.results) ? outcome.results : []))
  const maxRank = lists.reduce((max, list) => Math.max(max, list.length), 0)
  const seen = new Set()
  const sources = []
  let truncated = false
  outer: for (let rank = 0; rank < maxRank; rank += 1) {
    for (const list of lists) {
      const item = list[rank]
      if (item === undefined) continue
      const url = typeof item?.url === 'string' ? item.url.trim() : ''
      if (!url || seen.has(url)) continue
      if (sources.length >= WEB_SEARCH_MAX_RESULTS) {
        truncated = true
        break outer
      }
      seen.add(url)
      sources.push({
        url,
        ...(typeof item.title === 'string' && item.title.length > 0 ? { title: item.title } : {}),
        ...(typeof item.snippet === 'string' && item.snippet.length > 0 ? { snippet: item.snippet } : {}),
      })
    }
  }
  return { sources, truncated }
}

/** 官方 `web_search` 的 schema，逐字对齐 dsh-tool-web。 */
const webSearchParameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    queries: {
      type: 'array',
      items: { type: 'string' },
      description: '1–10 search queries; their results are merged.',
    },
  },
  required: ['queries'],
}

const webSearchOutputSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    content: { type: 'string' },
    sources: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          url: { type: 'string' },
          title: { type: 'string' },
          snippet: { type: 'string' },
          summary: { type: 'string' },
          publishedAt: { type: 'string' },
        },
        required: ['url'],
      },
    },
    truncated: { type: 'boolean' },
  },
  required: ['sources', 'truncated'],
}

const webFetchParameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    url: { type: 'string', description: 'The HTTP(S) URL to fetch.' },
  },
  required: ['url'],
}

const webFetchOutputSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    url: { type: 'string' },
    statusCode: { type: 'integer' },
    body: {
      oneOf: [
        {
          type: 'object',
          additionalProperties: false,
          properties: {
            kind: { type: 'string', const: 'html' },
            content: { type: 'string' },
          },
          required: ['kind', 'content'],
        },
        {
          type: 'object',
          additionalProperties: false,
          properties: {
            kind: { type: 'string', const: 'text' },
            content: { type: 'string' },
          },
          required: ['kind', 'content'],
        },
      ],
    },
    truncated: { type: 'boolean' },
  },
  required: ['url', 'statusCode', 'body', 'truncated'],
}

/** 构造官方同名 `web_search` 工具定义。 */
export function createWebSearchTool(service) {
  return {
    name: WEB_SEARCH_TOOL_NAME,
    host: 'independent',
    description: 'Search the web for current information. Returns an optional summary answer and a list of source URLs.',
    parameters: webSearchParameters,
    output: {
      schema: webSearchOutputSchema,
      render: (_args, value) => [{ type: 'text', text: formatSearchOutput(value) }],
      presentationMeta: (_args, value) => searchMetaFromWebValue(value),
    },
    timeoutMs: 60_000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const queries = parseSearchQueries(args)
      const outcomes = await Promise.all(queries.map((query) => service.webSearch({
        query,
        limit: WEB_SEARCH_MAX_RESULTS,
        signal: exec?.signal,
      })))
      const merged = mergeSearchOutcomes(outcomes)
      if (merged.sources.length === 0) {
        const detail = outcomes.map((outcome) => outcome?.error).filter((value) => typeof value === 'string' && value.length > 0)
        throw new Error(detail.length > 0 ? detail.join('; ') : '未找到搜索结果')
      }
      return merged
    },
    presentCall: presentWebSearchCall,
    presentResult: presentWebSearchResult,
  }
}

/** 构造官方同名 `web_fetch` 工具定义。 */
export function createWebFetchTool(service) {
  return {
    name: WEB_FETCH_TOOL_NAME,
    host: 'independent',
    description: 'Fetch the content of a specific HTTP(S) URL and return it decoded to text.',
    parameters: webFetchParameters,
    output: {
      schema: webFetchOutputSchema,
      render: (_args, value) => [{ type: 'text', text: formatFetchOutput(value, WEB_FETCH_MAX_OUTPUT_CHARS) }],
      presentationMeta: (_args, value) => fetchMetaFromValue(value, WEB_FETCH_MAX_OUTPUT_CHARS),
    },
    timeoutMs: 60_000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const url = typeof args?.url === 'string' ? args.url.trim() : ''
      if (url.length === 0) throw new Error('url 不能为空')
      const result = await service.fetchUrl({ url, maxChars: WEB_FETCH_MAX_OUTPUT_CHARS, signal: exec?.signal })
      return {
        url: result.url,
        statusCode: Number.isFinite(Number(result.statusCode)) ? Number(result.statusCode) : 200,
        body: { kind: 'text', content: result.content },
        truncated: result.truncated === true,
      }
    },
    presentCall: presentFetchCall,
    presentResult: presentFetchResult,
  }
}

/**
 * 为每个 Agent 安装同名工具覆盖与继承工具遮蔽。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文
 * @param {{service: {webSearch: Function, fetchUrl: Function}}} options
 * @returns {{syncAll: Function, cleanupAll: Function}}
 */
export function installAgentOverrides(ctx, { service } = {}) {
  if (service === undefined) throw new TypeError('installAgentOverrides requires a search service')

  const masks = new Map()
  let disposed = false
  let mutating = false

  /**
   * 我们自己的 register / restrict / 清理都会再发出 `tools/change`，
   * 而这些事件的其他监听者（如 timeline）又会同步调用 tools 的写接口。
   * 若此时再次进入本模块，就会形成无限递归，并最终在工具注册表读取中
   * 抛出 `tool registry inclusion cycle reaches ctx.tools`。所以所有
   * 对 tools 的写操作统一加锁，重入直接忽略。
   */
  const mutate = (task) => {
    if (mutating) return
    mutating = true
    try { task() } finally { mutating = false }
  }

  const cleanupNow = (agent) => {
    const entry = masks.get(agent)
    if (entry === undefined) return
    masks.delete(agent)
    try { entry.lift?.() } catch { /* 已释放或作用域已销毁 */ }
    for (const dispose of [...entry.tools].reverse()) {
      try { dispose() } catch { /* 已释放或作用域已销毁 */ }
    }
  }

  const ensureLiftNow = (agent, entry) => {
    if (entry.lift !== undefined) return
    const toolsApi = agent.ctx?.tools
    if (typeof toolsApi?.restrict !== 'function') return
    try {
      // deny 接受尚未出现的名字；内置 web 工具稍后注册也能被遮蔽。
      entry.lift = toolsApi.restrict({ deny: [WEB_SEARCH_TOOL_NAME, WEB_FETCH_TOOL_NAME] })
    } catch (error) {
      ctx.logger?.warn?.(`ai-super-free-search: 无法为 Agent ${agent.id ?? '(unknown)'} 遮蔽内置 web 工具: ${errorMessage(error)}`)
    }
  }

  const syncNow = (agent) => {
    if (disposed || agent === undefined || agent === null) return
    const existing = masks.get(agent)
    if (existing !== undefined) {
      // 首次遮蔽可能因为 preset 尚未挂载 tools 而失败；tools/change 时补一次。
      ensureLiftNow(agent, existing)
      return
    }
    const toolsApi = agent.ctx?.tools
    if (typeof toolsApi?.register !== 'function') return

    const entry = { lift: undefined, tools: [] }
    // 先占位，保证注册过程中重入也拿不到第二份。
    masks.set(agent, entry)
    try {
      entry.tools.push(toolsApi.register(createWebSearchTool(service)))
      entry.tools.push(toolsApi.register(createWebFetchTool(service)))
    } catch (error) {
      cleanupNow(agent)
      ctx.logger?.warn?.(`ai-super-free-search: 无法为 Agent ${agent.id ?? '(unknown)'} 注册 web 工具覆盖: ${errorMessage(error)}`)
      return
    }
    ensureLiftNow(agent, entry)
  }

  const sync = (agent) => mutate(() => syncNow(agent))
  const cleanup = (agent) => mutate(() => cleanupNow(agent))
  const syncAll = () => mutate(() => {
    for (const agent of ctx.get?.('agents')?.list?.() ?? []) syncNow(agent)
  })

  const cleanupAll = () => {
    disposed = true
    // 插件卸载必须无条件清理：即使此刻正处在一次同步写操作中也不能被重入保护跳过。
    const previous = mutating
    mutating = true
    try {
      for (const agent of [...masks.keys()]) cleanupNow(agent)
    } finally {
      mutating = previous
    }
  }

  syncAll()
  ctx.on('agent/created', ({ agent }) => { sync(agent); return undefined }, { global: true })
  ctx.on('agent/disposed', ({ agent }) => { cleanup(agent) }, { global: true })
  ctx.on('tools/change', syncAll, { global: true })
  ctx.effect(() => () => cleanupAll(), 'ai-super-free-search: agent overrides')

  return { syncAll, cleanupAll }
}
