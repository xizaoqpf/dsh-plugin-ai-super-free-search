import test from 'node:test'
import assert from 'node:assert/strict'

import { createSearchService, fetchText, isAddressBlocked, isBlockedHost, jinaProxyFromEnv, parseDdg, parseBing } from '../lib/search.js'

test('blocks local and private hosts but allows a public host', () => {
  assert.equal(isBlockedHost('localhost'), true)
  assert.equal(isBlockedHost('127.0.0.1'), true)
  assert.equal(isBlockedHost('192.168.1.10'), true)
  assert.equal(isBlockedHost('example.com'), false)
})

test('rejects private URLs before making a network request', async () => {
  const service = createSearchService()
  await assert.rejects(() => service.fetchUrl({ url: 'http://127.0.0.1:9/' }), /本地或私网地址/)
  await service.close()
})

test('benchmark net (proxy fake-ip) handling: allowed by default, blocked in strict mode', () => {
  assert.equal(isBlockedHost('198.18.0.68'), false)
  assert.equal(isAddressBlocked('198.18.0.68'), false)
  assert.equal(isAddressBlocked('198.18.0.68', { blockBenchmark: true }), true)
  assert.equal(isAddressBlocked('127.0.0.1'), true)
  assert.equal(isAddressBlocked('10.1.2.3'), true)
  assert.equal(isAddressBlocked('169.254.1.1'), true)
})

test('Jina proxy switch only enables a valid http(s) proxy URL', () => {
  assert.equal(jinaProxyFromEnv({}), '')
  assert.equal(jinaProxyFromEnv({ DSH_JINA_PROXY_ENABLED: '0', DSH_JINA_PROXY_URL: 'http://127.0.0.1:10998' }), '')
  assert.equal(jinaProxyFromEnv({ DSH_JINA_PROXY_ENABLED: '1', DSH_JINA_PROXY_URL: 'http://127.0.0.1:10998' }), 'http://127.0.0.1:10998')
})

test('fetchText attaches an undici ProxyAgent dispatcher only for a valid proxy', async (t) => {
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (_url, options) => {
    calls.push(options)
    return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } })
  }
  t.after(() => { globalThis.fetch = originalFetch })

  await fetchText('http://1.1.1.1/', { proxy: 'http://127.0.0.1:10998' })
  assert.ok(calls[0].dispatcher !== undefined, 'valid proxy should pass a dispatcher')
  await fetchText('http://1.1.1.1/', { proxy: 'file:///tmp/not-a-proxy' })
  assert.equal(calls[1].dispatcher, undefined, 'invalid proxy must not pass a dispatcher')
})

test('parses DDG lite markup with href before class and single quotes', () => {
  const html = '<a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdeepseek.com%2F&rut=abc" class=\'result-link\'>DeepSeek</a><td class=\'result-snippet\'>AI 助手</td>'
  const results = parseDdg(html, 5)
  assert.equal(results.length, 1)
  assert.equal(results[0].url, 'https://deepseek.com/')
  assert.equal(results[0].title, 'DeepSeek')
  assert.match(results[0].snippet, /AI/)
})

test('parses Bing SERP markup (b_algo blocks)', () => {
  const html = '<li class="b_algo"><h2><a href="https://example.com/page?q=1">Example Title</a></h2><div class="b_caption"><p>Some snippet text here</p></div></li>'
  const results = parseBing(html, 5)
  assert.equal(results.length, 1)
  assert.equal(results[0].url, 'https://example.com/page?q=1')
  assert.equal(results[0].title, 'Example Title')
  assert.equal(results[0].source, 'bing')
})
