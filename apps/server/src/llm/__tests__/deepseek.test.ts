import { describe, expect, it, vi } from 'vitest'
import { parseSSE, streamChat } from '../deepseek.js'
import type { ChatMessage, ChatOptions } from '../deepseek.js'

// ---------- 测试替身：SSE 流 ----------

const encoder = new TextEncoder()

function sseStream(chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c))
      controller.close()
    },
  })
}

async function collect(gen: AsyncGenerator<{ delta?: string; done?: boolean }>): Promise<
  Array<{ delta?: string; done?: boolean }>
> {
  const out: Array<{ delta?: string; done?: boolean }> = []
  for await (const evt of gen) out.push(evt)
  return out
}

/** data 帧（choices[0].delta.content） */
function frame(content: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`
}

async function collectChat(iterable: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = []
  for await (const d of iterable) out.push(d)
  return out
}

// ---------- parseSSE ----------

describe('parseSSE', () => {
  it('正常流：逐 delta 产出，[DONE] 结束', async () => {
    const events = await collect(
      parseSSE(sseStream([frame('你'), frame('好'), 'data: [DONE]\n\n'])),
    )
    expect(events).toEqual([{ delta: '你' }, { delta: '好' }, { done: true }])
  })

  it('坏行跳过：非 data 前缀 / 坏 JSON / 无 choices / 空 delta 均不产出', async () => {
    const events = await collect(
      parseSSE(
        sseStream([
          ': keep-alive\n\n',
          'data: {不是合法 JSON\n\n',
          'event: message\ndata: {"choices":[]}\n\n',
          'data: {"choices":[{"delta":{"content":""}}]}\n\n',
          'data: {"choices":[{"delta":{}}]}\n\n',
          frame('有效'),
          'data: [DONE]\n\n',
        ]),
      ),
    )
    expect(events).toEqual([{ delta: '有效' }, { done: true }])
  })

  it('错误帧 throw，信息可读且不含 API key', async () => {
    const gen = parseSSE(sseStream(['data: {"error":{"message":"Insufficient Balance","type":"insufficient_balance"}}\n\n']))
    await expect(collect(gen)).rejects.toThrow('DeepSeek API 错误: Insufficient Balance')
  })

  it('多行 data 拼接（JSON 跨行还原）', async () => {
    const events = await collect(
      parseSSE(sseStream(['data: {"choices": [\n', 'data: {"delta": {"content": "多行帧"}}\n', 'data: ]}\n\n'])),
    )
    expect(events).toEqual([{ delta: '多行帧' }])
  })

  it('CRLF 换行与 data: 后无空格均兼容', async () => {
    const events = await collect(
      parseSSE(sseStream(['data:{"choices":[{"delta":{"content":"a"}}]}\r\n\r\n', frame('b')])),
    )
    expect(events).toEqual([{ delta: 'a' }, { delta: 'b' }])
  })

  it('跨 chunk 拆分的帧正确还原', async () => {
    const events = await collect(
      parseSSE(sseStream(['data: {"choices":[{"delta":{"con', 'tent":"跨块"}}]}\n\n'])),
    )
    expect(events).toEqual([{ delta: '跨块' }])
  })

  it('流末尾无空行分隔的残帧仍解析', async () => {
    const events = await collect(parseSSE(sseStream([frame('结尾')])))
    expect(events).toEqual([{ delta: '结尾' }])
  })
})

// ---------- streamChat ----------

const MESSAGES: ChatMessage[] = [
  { role: 'system', content: '系统' },
  { role: 'user', content: '用户' },
]

function okFetch(body: string): typeof fetch {
  return vi.fn(async () => new Response(body, { status: 200 })) as unknown as typeof fetch
}

function baseOpts(over: Partial<ChatOptions> = {}): ChatOptions {
  return {
    apiKey: 'sk-test-secret-1234',
    model: 'deepseek-v4-flash',
    temperature: 0.7,
    responseFormat: 'json_object',
    baseURL: 'http://mock.local',
    ...over,
  }
}

describe('streamChat', () => {
  it('200 → 逐 delta 产出；请求头/体正确（含 response_format 与 Bearer）', async () => {
    const fetchImpl = vi.fn(async () => new Response(sseStream([frame('你'), frame('好'), 'data: [DONE]\n\n']), { status: 200 }))
    const deltas = await collectChat(
      await streamChat({ ...baseOpts(), fetchImpl: fetchImpl as unknown as typeof fetch }, MESSAGES),
    )
    expect(deltas).toEqual(['你', '好'])
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('http://mock.local/chat/completions')
    const headers = init.headers as Record<string, string>
    expect(headers.authorization).toBe('Bearer sk-test-secret-1234')
    const body = JSON.parse(init.body as string) as Record<string, unknown>
    expect(body).toMatchObject({
      model: 'deepseek-v4-flash',
      stream: true,
      temperature: 0.7,
      response_format: { type: 'json_object' },
    })
    expect(body.messages).toEqual(MESSAGES)
  })

  it('5xx 重试 1 次后成功；两次 5xx 抛可读错误', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response('', { status: 500 }))
      .mockResolvedValueOnce(new Response(sseStream([frame('重试成功')]), { status: 200 }))
    const deltas = await collectChat(
      await streamChat({ ...baseOpts(), fetchImpl: fetchImpl as unknown as typeof fetch }, MESSAGES),
    )
    expect(deltas).toEqual(['重试成功'])
    expect(fetchImpl).toHaveBeenCalledTimes(2)

    const failImpl = vi.fn().mockResolvedValue(new Response('', { status: 503 }))
    await expect(
      streamChat({ ...baseOpts(), fetchImpl: failImpl as unknown as typeof fetch }, MESSAGES),
    ).rejects.toThrow('DeepSeek API 错误: HTTP 503')
    expect(failImpl).toHaveBeenCalledTimes(2) // 首发 + 重试 1 次
  })

  it('4xx 不重试（401 无重试意义），错误不含 API key', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('', { status: 401 }))
    const err = (await streamChat({
      ...baseOpts(),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }, MESSAGES).catch((e: Error) => e)) as Error
    expect(err).toBeInstanceOf(Error)
    expect(err.message).toContain('DeepSeek API 错误: HTTP 401')
    expect(err.message).not.toContain('sk-test-secret-1234')
    expect(fetchImpl).toHaveBeenCalledTimes(1) // 4xx 不重试
  })

  it('连接错误重试 1 次；abort 中断不重试', async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(new Response(sseStream([frame('重连成功')]), { status: 200 }))
    const deltas = await collectChat(
      await streamChat({ ...baseOpts(), fetchImpl: fetchImpl as unknown as typeof fetch }, MESSAGES),
    )
    expect(deltas).toEqual(['重连成功'])
    expect(fetchImpl).toHaveBeenCalledTimes(2)

    const controller = new AbortController()
    controller.abort()
    const abortFetch = vi.fn().mockRejectedValue(new DOMException('The operation was aborted.', 'AbortError'))
    await expect(
      streamChat(
        { ...baseOpts(), fetchImpl: abortFetch as unknown as typeof fetch, signal: controller.signal },
        MESSAGES,
      ),
    ).rejects.toThrow('The operation was aborted')
    expect(abortFetch).toHaveBeenCalledTimes(1) // abort 不重试
  })

  it('abort 信号透传给 fetch；迭代中 abort → AbortError 终止', async () => {
    const controller = new AbortController()
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      expect(init.signal).toBe(controller.signal)
      const body = new ReadableStream<Uint8Array>({
        async pull(c) {
          // 挂起直到 abort，随后报错终止流
          await new Promise<void>((r) => init.signal!.addEventListener('abort', () => r(), { once: true }))
          c.error(new DOMException('The operation was aborted.', 'AbortError'))
        },
      })
      return new Response(body, { status: 200 })
    })
    const iterable = await streamChat({ ...baseOpts(), fetchImpl: fetchImpl as unknown as typeof fetch, signal: controller.signal }, MESSAGES)
    const iterating = collectChat(iterable)
    controller.abort()
    await expect(iterating).rejects.toThrow('The operation was aborted')
  })

  it('默认 baseURL 为 api.deepseek.com；DEEPSEEK_BASE_URL 环境变量覆盖；opts 优先', async () => {
    const fetchImpl = vi.fn(async () => new Response(sseStream([frame('x')]), { status: 200 }))
    const capture = () => (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[0]
    await collectChat(await streamChat({ ...baseOpts(), baseURL: undefined, fetchImpl: fetchImpl as unknown as typeof fetch }, MESSAGES))
    expect(capture()).toBe('https://api.deepseek.com/chat/completions')

    const prev = process.env.DEEPSEEK_BASE_URL
    process.env.DEEPSEEK_BASE_URL = 'http://127.0.0.1:3901'
    fetchImpl.mockClear()
    await collectChat(await streamChat({ ...baseOpts(), baseURL: undefined, fetchImpl: fetchImpl as unknown as typeof fetch }, MESSAGES))
    expect(capture()).toBe('http://127.0.0.1:3901/chat/completions')
    if (prev === undefined) delete process.env.DEEPSEEK_BASE_URL
    else process.env.DEEPSEEK_BASE_URL = prev
  })

  it('M-2：空闲超时——idleTimeoutMs 内无 delta → 抛可读超时错误（并中止底层流）', async () => {
    const never = new ReadableStream<Uint8Array>({ start() {} }) // 永不产出
    const fetchImpl = vi.fn(async () => new Response(never, { status: 200 })) as unknown as typeof fetch
    const iterable = await streamChat({ ...baseOpts(), idleTimeoutMs: 20, fetchImpl }, MESSAGES)
    await expect(collectChat(iterable)).rejects.toThrow(/超时/)
  })

  it('M-2：delta 持续到达重置空闲计时（总时长超 idleTimeoutMs 仍正常收全）', async () => {
    const slow = new ReadableStream<Uint8Array>({
      async start(controller) {
        for (const chunk of [frame('一'), frame('二'), 'data: [DONE]\n\n']) {
          controller.enqueue(encoder.encode(chunk))
          await new Promise((r) => setTimeout(r, 15))
        }
        controller.close()
      },
    })
    const fetchImpl = vi.fn(async () => new Response(slow, { status: 200 })) as unknown as typeof fetch
    const iterable = await streamChat({ ...baseOpts(), idleTimeoutMs: 25, fetchImpl }, MESSAGES)
    expect(await collectChat(iterable)).toEqual(['一', '二'])
  })
})
