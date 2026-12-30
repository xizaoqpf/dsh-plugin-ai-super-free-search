import test from 'node:test'
import assert from 'node:assert/strict'

import {
  WEB_FETCH_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
  createWebFetchTool,
  createWebSearchTool,
  installAgentOverrides,
  mergeSearchOutcomes,
  parseSearchQueries,
} from '../lib/agent-override.js'

/** 极简 Agent 桩：tools.register 同作用域重名会抛错，和 DSH 行为一致。 */
function makeAgent(id, onChange = () => {}) {
  const registered = []
  const restrictions = []
  const disposed = []
  const tools = {
    register(tool) {
      if (registered.some((item) => item.name === tool.name)) {
        throw new Error(`tool "${tool.name}" is already registered in this scope`)
      }
      registered.push(tool)
      onChange()
      return () => { disposed.push(`tool:${tool.name}`) }
    },
    restrict(filter) {
      restrictions.push(filter)
      onChange()
      return () => { disposed.push('restrict') }
    },
  }
  return { id, ctx: { tools }, registered, restrictions, disposed }
}

/** 极简 Cordis ctx 桩。 */
function makeCtx(agents) {
  const listeners = new Map()
  const effects = []
  return {
    agents,
    listeners,
    effects,
    get(name) {
      return name === 'agents' ? { list: () => agents } : undefined
    },
    on(event, listener) {
      listeners.set(event, listener)
      return () => { listeners.delete(event) }
    },
    effect(effect) {
      const cleanup = effect()
      if (typeof cleanup === 'function') effects.push(cleanup)
    },
    logger: { warn() {} },
    runCleanups() { for (const cleanup of effects) cleanup() },
  }
}

const service = {
  async webSearch() { return { results: [] } },
  async fetchUrl() { return { url: 'https://example.com/', statusCode: 200, content: 'ok', truncated: false } },
}

test('existing agents each receive one web_search / web_fetch and a deny restriction', () => {
  const first = makeAgent('a')
  const second = makeAgent('b')
  const h = makeCtx([first, second])
  installAgentOverrides(h, { service })

  for (const agent of [first, second]) {
    assert.deepEqual(agent.registered.map((tool) => tool.name), [WEB_SEARCH_TOOL_NAME, WEB_FETCH_TOOL_NAME])
    assert.deepEqual(agent.restrictions, [{ deny: [WEB_SEARCH_TOOL_NAME, WEB_FETCH_TOOL_NAME] }])
  }
  h.runCleanups()
})

test('agent/created is idempotent and agent/disposed cleans its own registrations', () => {
  const h = makeCtx([])
  installAgentOverrides(h, { service })
  const agent = makeAgent('new')

  h.listeners.get('agent/created')({ agent })
  h.listeners.get('agent/created')({ agent })
  assert.equal(agent.registered.filter((tool) => tool.name === WEB_SEARCH_TOOL_NAME).length, 1)
  assert.equal(agent.registered.filter((tool) => tool.name === WEB_FETCH_TOOL_NAME).length, 1)

  h.listeners.get('agent/disposed')({ agent })
  assert.deepEqual(agent.disposed.sort(), ['restrict', 'tool:web_fetch', 'tool:web_search'])
})

test('plugin unload releases every agent registration and restriction', () => {
  const first = makeAgent('a')
  const second = makeAgent('b')
  const h = makeCtx([first, second])
  installAgentOverrides(h, { service })
  h.runCleanups()
  assert.equal(first.disposed.length, 3)
  assert.equal(second.disposed.length, 3)
})

test('工具写操作触发 tools/change 时不会重入（timeline 同款监听者）', () => {
  const h = makeCtx([])
  // 模拟真实 Cordis：register/restrict 之后其他监听者会同步收到 tools/change。
  const agent = makeAgent('reentrant', () => {
    for (const listener of [h.listeners.get('tools/change')]) listener?.()
  })
  installAgentOverrides(h, { service })
  h.listeners.get('agent/created')({ agent })

  assert.equal(agent.registered.length, 2)
  assert.equal(agent.restrictions.length, 1)
  assert.equal(agent.disposed.length, 0)
  h.runCleanups()
  assert.equal(agent.disposed.length, 3)
})

test('a failed second registration rolls the first one back', () => {
  const agent = makeAgent('broken')
  const originalRegister = agent.ctx.tools.register
  let calls = 0
  agent.ctx.tools.register = (tool) => {
    calls += 1
    if (calls === 2) throw new Error('second failed')
    return originalRegister(tool)
  }
  const h = makeCtx([agent])
  installAgentOverrides(h, { service })
  assert.deepEqual(agent.registered.map((tool) => tool.name), [WEB_SEARCH_TOOL_NAME])
  assert.deepEqual(agent.disposed, ['tool:web_search'])
  assert.equal(agent.restrictions.length, 0)
  h.runCleanups()
})

test('parseSearchQueries trims, deduplicates and rejects empty or oversized lists', () => {
  assert.deepEqual(parseSearchQueries({ queries: ['  alpha ', 'alpha', 'beta'] }), ['alpha', 'beta'])
  assert.throws(() => parseSearchQueries({ queries: [] }), /至少需要一个/)
  assert.throws(() => parseSearchQueries({ queries: Array.from({ length: 11 }, (_, i) => `q${i}`) }), /最多支持 10/)
})

test('mergeSearchOutcomes merges round-robin, deduplicates by URL and caps at 10', () => {
  const outcomes = [
    { results: [{ url: 'https://a/1' }, { url: 'https://a/2' }, { url: 'https://shared' }] },
    { results: [{ url: 'https://b/1' }, { url: 'https://shared' }] },
  ]
  const merged = mergeSearchOutcomes(outcomes)
  assert.deepEqual(merged.sources.map((source) => source.url), [
    'https://a/1', 'https://b/1', 'https://a/2', 'https://shared',
  ])
  assert.equal(merged.truncated, false)

  const many = [{ results: Array.from({ length: 8 }, (_, i) => ({ url: `https://x/${i}` })) }, { results: Array.from({ length: 8 }, (_, i) => ({ url: `https://y/${i}` })) }]
  const capped = mergeSearchOutcomes(many)
  assert.equal(capped.sources.length, 10)
  assert.equal(capped.truncated, true)
})

test('tool definitions match the official names, params and output schemas', () => {
  const search = createWebSearchTool(service)
  const fetch = createWebFetchTool(service)
  assert.equal(search.name, 'web_search')
  assert.deepEqual(search.parameters.required, ['queries'])
  assert.equal(search.parameters.properties.queries.type, 'array')
  assert.equal(search.host, 'independent')
  assert.equal(fetch.name, 'web_fetch')
  assert.deepEqual(fetch.parameters.required, ['url'])
  assert.equal(fetch.host, 'independent')
  assert.deepEqual(search.output.schema.required, ['sources', 'truncated'])
  assert.deepEqual(fetch.output.schema.required, ['url', 'statusCode', 'body', 'truncated'])
})

test('web_search executes every query and returns merged sources', async () => {
  const calls = []
  const fakeService = {
    async webSearch({ query, limit, signal }) {
      calls.push({ query, limit, signal })
      return { results: [{ url: `https://example.com/${query}`, title: query, snippet: 'snippet' }] }
    },
    async fetchUrl() { return { url: '', statusCode: 200, content: '', truncated: false } },
  }
  const tool = createWebSearchTool(fakeService)
  const value = await tool.execute({ queries: ['a', 'b'] }, { signal: new AbortController().signal })
  assert.deepEqual(calls.map((call) => call.query), ['a', 'b'])
  assert.equal(value.sources.length, 2)
  assert.equal(value.truncated, false)
})
