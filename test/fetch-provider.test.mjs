import test from 'node:test'
import assert from 'node:assert/strict'

import { WebError } from '@deepseek-ai/dsh-web'
import { createJinaFetchProvider, JINA_FETCH_PROVIDER_ID } from '../lib/fetch-provider.js'

test('uses the stable jina provider id and is always locally available', () => {
  const provider = createJinaFetchProvider({ async fetchUrl() {} })
  assert.equal(provider.id, JINA_FETCH_PROVIDER_ID)
  assert.equal(provider.id, 'jina')
  assert.equal(provider.available(), true)
})

test('maps service.fetchUrl result to the WebFetchResult contract', async () => {
  const calls = []
  const provider = createJinaFetchProvider({
    async fetchUrl(args) {
      calls.push(args)
      return { url: 'https://example.com/final', statusCode: 201, content: '# body', truncated: true, extraction: 'jina' }
    },
  })
  const result = await provider.fetch({ url: 'https://example.com/' })
  assert.deepEqual(calls, [{ url: 'https://example.com/', maxChars: 200_000, signal: undefined }])
  assert.deepEqual(result, {
    url: 'https://example.com/final',
    statusCode: 201,
    body: { kind: 'text', content: '# body' },
    truncated: true,
  })
})

test('wraps service failures as WEB_PROVIDER_ERROR', async () => {
  const provider = createJinaFetchProvider({
    async fetchUrl() { throw new Error('network down') },
  })
  await assert.rejects(
    () => provider.fetch({ url: 'https://example.com/' }),
    (error) => error instanceof WebError && error.code === 'WEB_PROVIDER_ERROR' && /network down/.test(error.message),
  )
})

test('empty content is a provider error rather than a successful empty fetch', async () => {
  const provider = createJinaFetchProvider({
    async fetchUrl() { return { url: 'https://example.com/', statusCode: 200, content: '', truncated: false } },
  })
  await assert.rejects(
    () => provider.fetch({ url: 'https://example.com/' }),
    (error) => error instanceof WebError && error.code === 'WEB_PROVIDER_ERROR',
  )
})
