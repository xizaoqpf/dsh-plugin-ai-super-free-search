/**
 * Jina Reader fetch provider（id: `jina`）。
 *
 * `web.fetchProvider` 切到 `jina` 后，DSH 内置的 `web_fetch` 工具（以及任何
 * 走 `ctx.web.fetch()` 的调用）都由这里接管：优先请求 `r.jina.ai` 提取正文，
 * 失败回退直连 HTML。内部复用搜索服务的 `fetchUrl`，因此 SSRF 防护、重定向、
 * 截断与 Jina 代理开关只有一份实现。
 *
 * @module dsh-plugin-ai-super-free-search/fetch-provider
 */

import { WebError } from '@deepseek-ai/dsh-web'

/** 注册到 `ctx.web` 的稳定 fetch provider id。 */
export const JINA_FETCH_PROVIDER_ID = 'jina'

/** 与 dsh-tool-web 默认值一致的输出上限。 */
export const JINA_FETCH_MAX_CHARS = 200_000

/**
 * 构造 Jina fetch provider。
 * @param {{fetchUrl: (args: {url: string, maxChars?: number, signal?: AbortSignal}) => Promise<{url: string, statusCode?: number, content: string, truncated?: boolean}>}} service
 * @returns {{id: string, title: {en: string, zh: string}, description: {en: string, zh: string}, available: () => boolean, fetch: (request: {url: string}, signal?: AbortSignal) => Promise<{url: string, statusCode: number, body: {kind: 'text', content: string}, truncated: boolean}>}}
 */
export function createJinaFetchProvider(service) {
  return {
    id: JINA_FETCH_PROVIDER_ID,
    title: { en: 'Jina Reader', zh: 'Jina Reader' },
    description: {
      en: 'Extract page content through Jina Reader, falling back to direct HTML when Jina is unavailable.',
      zh: '优先通过 Jina Reader 提取网页正文，Jina 不可用时回退直连 HTML。',
    },

    /** 本地检查，不发网络请求；Jina 失败会回退直连，因此恒可用。 */
    available() {
      return true
    },

    /**
     * 抓取一个 URL。
     * @param {{url: string}} request
     * @param {AbortSignal} [signal]
     * @returns {Promise<{url: string, statusCode: number, body: {kind: 'text', content: string}, truncated: boolean}>}
     */
    async fetch(request, signal) {
      if (signal?.aborted === true) throw new WebError('Jina 网页抓取已取消', 'WEB_ABORTED', { cause: signal.reason })
      try {
        const result = await service.fetchUrl({
          url: request?.url,
          maxChars: JINA_FETCH_MAX_CHARS,
          signal,
        })
        const content = typeof result?.content === 'string' ? result.content : ''
        if (content.length === 0) throw new WebError('Jina 网页抓取结果为空', 'WEB_PROVIDER_ERROR')
        return {
          url: String(result.url || request?.url || ''),
          statusCode: Number.isFinite(Number(result.statusCode)) ? Number(result.statusCode) : 200,
          body: { kind: 'text', content },
          truncated: result.truncated === true,
        }
      } catch (error) {
        if (signal?.aborted === true) throw new WebError('Jina 网页抓取已取消', 'WEB_ABORTED', { cause: signal.reason })
        if (error instanceof WebError) throw error
        throw new WebError(`Jina 网页抓取失败：${error?.message || String(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
      }
    },
  }
}
