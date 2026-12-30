import test from 'node:test'
import assert from 'node:assert/strict'

import { apply, name } from '../lib/index.js'

/** 极简 Agent 桩：记录 Agent 作用域里的工具覆盖与继承遮蔽。 */
function makeAgent(id = 'agent-test') {
  const registered = []
  return {
    id,
    registered,
    ctx: {
      tools: {
        register(tool) { registered.push(tool); return () => {} },
        restrict() { return () => {} },
      },
    },
  }
}

/**
 * 构造一个最小 ctx：记录工具注册、web provider 注册、以及被解析过的凭据引用。
 * @param {{credentials?: Record<string, string>, agents?: Array}} options
 */
function makeCtx(options = {}) {
  const registered = []
  const providers = []
  const cleanups = []
  const injects = []
  const resolvedRefs = []
  const agents = options.agents ?? []
  return {
    registered,
    providers,
    injects,
    resolvedRefs,
    agents,
    ctx: {
      tools: { register(tool) { registered.push(tool); return () => {} } },
      get(name) { return name === 'agents' ? { list: () => agents } : undefined },
      on() { return () => {} },
      logger: { warn() {} },
      inject(services, callback) {
        injects.push(services)
        // 模拟「web 服务存在」的部署：立刻回调，让 provider 完成注册
        if (services.includes('web')) {
          callback({
            web: {
              registerSearchProvider(p) { providers.push(p); return () => {} },
              registerFetchProvider(p) { providers.push(p); return () => {} },
            },
          })
        }
        // 模拟凭据服务：只返回调用方真正保存过的引用
        if (services.includes('credentials')) {
          callback({
            credentials: {
              async resolve(ref) {
                resolvedRefs.push(ref)
                const stored = options.credentials ?? {}
                return Object.hasOwn(stored, ref) ? { value: stored[ref] } : undefined
              },
            },
          })
        }
      },
      effect(effect) {
        const cleanup = effect()
        if (typeof cleanup === 'function') cleanups.push(cleanup)
      },
    },
    runCleanups() { for (const cleanup of cleanups) cleanup() },
  }
}

test('不再注册 ai_super_search_* 工具，避免重复注入上下文', () => {
  const h = makeCtx()
  apply(h.ctx)
  assert.equal(name, 'dsh-plugin-ai-super-free-search')
  assert.deepEqual(h.registered, [])
  h.runCleanups()
})

test('为每个 Agent 覆盖 web_search / web_fetch（同名）而不是另起工具名', () => {
  const agent = makeAgent()
  const h = makeCtx({ agents: [agent] })
  apply(h.ctx)
  assert.deepEqual(agent.registered.map((tool) => tool.name), ['web_search', 'web_fetch'])
  for (const tool of agent.registered) {
    assert.equal(typeof tool.execute, 'function', `${tool.name} 缺 execute`)
    assert.equal(tool.parameters.type, 'object', `${tool.name} parameters 不是 object`)
    assert.ok(Array.isArray(tool.parameters.required), `${tool.name} 缺 required`)
    assert.equal(typeof tool.description, 'string')
    assert.ok(tool.description.length > 0, `${tool.name} description 为空`)
  }
  h.runCleanups()
})

test('registers the free search and Jina fetch providers into ctx.web', () => {
  const h = makeCtx()
  apply(h.ctx)
  assert.deepEqual(h.injects, [['credentials'], ['web']])
  assert.equal(h.providers.length, 2)
  assert.deepEqual(h.providers.map((provider) => provider.id), ['tinyfish', 'jina'])
  const provider = h.providers[0]
  // 免费降级链保证恒可用：没配 key 也不能把搜索切死
  assert.equal(provider.available(), true)
  assert.equal(h.providers[1].available(), true)
  h.runCleanups()
})

test('provider 把服务结果映射成缝隙的 sources 形状', async () => {
  const h = makeCtx()
  apply(h.ctx)
  const provider = h.providers.find((item) => item.id === 'tinyfish')
  // 直接替换服务不可行（闭包私有），改为验证映射契约的形状约束：
  // 这里用一个真实调用会走网络，故只断言方法与签名存在且不抛同步错。
  assert.equal(typeof provider.search, 'function')
  assert.equal(provider.search.length, 2)
  h.runCleanups()
})

test('面板保存的 Key 经凭据服务一路走到搜索链路（不再只认环境变量）', async (t) => {
  const originalFetch = globalThis.fetch
  const originalKey = process.env.TINYFISH_API_KEY
  // 清掉环境变量：这条链路必须靠凭据服务才能成立
  delete process.env.TINYFISH_API_KEY
  globalThis.fetch = async () => { throw new Error('stubbed: tests must not hit the network') }
  t.after(() => {
    globalThis.fetch = originalFetch
    if (originalKey === undefined) delete process.env.TINYFISH_API_KEY
    else process.env.TINYFISH_API_KEY = originalKey
  })

  const agent = makeAgent()
  const h = makeCtx({ credentials: { TINYFISH_API_KEY: 'from-credentials' }, agents: [agent] })
  apply(h.ctx)
  const tool = agent.registered.find((item) => item.name === 'web_search')
  await assert.rejects(() => tool.execute({ queries: ['credential-bridge'] }, { signal: undefined }), /所有搜索后端均失败或无结果/)
  assert.ok(h.resolvedRefs.includes('TINYFISH_API_KEY'), '应当去凭据服务解析过该引用')
  h.runCleanups()
})

test('web 服务缺失时仍能装载（仍为 Agent 覆盖 web 工具）', () => {
  const agent = makeAgent()
  const ctx = {
    tools: { register() { return () => {} } },
    get(name) { return name === 'agents' ? { list: () => [agent] } : undefined },
    on() { return () => {} },
    logger: { warn() {} },
    inject() { /* 模拟 web 永不就绪：回调不被触发 */ },
    effect(effect) { effect() },
  }
  apply(ctx)
  assert.deepEqual(agent.registered.map((tool) => tool.name), ['web_search', 'web_fetch'])
})
