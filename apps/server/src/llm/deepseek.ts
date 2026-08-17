export interface ChatMessage {
  role: 'system' | 'user'
  content: string
}

export interface ChatOptions {
  apiKey: string
  /** 模型名（M7 用 'deepseek-v4-flash'） */
  model: string
  /** 采样温度（M7 用 0.7） */
  temperature: number
  responseFormat: 'json_object' | 'text'
  /** 代际取消：abort 后 fetch/流读取中断（不重试） */
  signal?: AbortSignal
  /** 空闲超时（M-2）：ms 内无新 delta 中止流并抛可读超时错误；缺省 120s；单测注入短值 */
  idleTimeoutMs?: number
  /** 单测注入 */
  fetchImpl?: typeof fetch
  /** 默认 https://api.deepseek.com；DEEPSEEK_BASE_URL 环境变量覆盖（smoke 用本地 mock） */
  baseURL?: string
}

/** DeepSeek 官方 API 默认端点 */
export const DEFAULT_BASE_URL = 'https://api.deepseek.com'

/**
 * SSE 纯流解析：按行读，`data: ` 前缀行 JSON.parse（`[DONE]` 特殊）；
 * 坏行跳过；`data:` 后多行拼接；错误帧 `{"error":...}` throw（信息不含 API key）。
 */
export async function* parseSSE(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<{ delta?: string; done?: boolean }> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      // 全缓冲归一化 CRLF（跨 chunk 拆分的 \r\n 在下一轮整体归一化时修正）
      buffer = buffer.replace(/\r\n/g, '\n')
      let sep: number
      while ((sep = buffer.indexOf('\n\n')) !== -1) {
        const eventText = buffer.slice(0, sep)
        buffer = buffer.slice(sep + 2)
        const evt = parseEvent(eventText)
        if (evt) yield evt
      }
    }
    buffer += decoder.decode()
    const tail = buffer.replace(/\r\n/g, '\n')
    if (tail.trim() !== '') {
      const evt = parseEvent(tail)
      if (evt) yield evt
    }
  } finally {
    reader.releaseLock()
  }
}

/** 单个 SSE 事件文本 → {delta} / {done} / null（坏行跳过） */
function parseEvent(text: string): { delta?: string; done?: boolean } | null {
  const dataLines: string[] = []
  for (const line of text.split('\n')) {
    const l = line.endsWith('\r') ? line.slice(0, -1) : line
    if (!l.startsWith('data:')) continue
    const value = l.slice(5)
    dataLines.push(value.startsWith(' ') ? value.slice(1) : value)
  }
  if (dataLines.length === 0) return null
  const data = dataLines.join('\n')
  if (data === '[DONE]') return { done: true }
  let parsed: unknown
  try {
    parsed = JSON.parse(data)
  } catch {
    return null // 坏行跳过
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const rec = parsed as Record<string, unknown>
  if ('error' in rec && rec['error']) {
    const err = rec['error'] as Record<string, unknown>
    const message = typeof err['message'] === 'string' ? err['message'] : '未知错误'
    throw new Error(`DeepSeek API 错误: ${message}`)
  }
  const choices = rec['choices']
  if (!Array.isArray(choices) || choices.length === 0) return null
  const delta = (choices[0] as Record<string, unknown>)['delta'] as Record<string, unknown> | undefined
  const content = delta?.['content']
  if (typeof content !== 'string' || content === '') return null
  return { delta: content }
}

/** 连接层 abort（AbortError / 已 aborted 信号） */
function isAbort(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError'
}

/**
 * DeepSeek chat/completions 流式请求：逐 delta 产出（解析失败迭代时 throw）。
 * 重试 1 次（连接错误/5xx，不重试 4xx——401 无重试意义）；abort 信号透传且不重试。
 * 错误信息可读（"DeepSeek API 错误: ..."），不含 API key。
 */
export async function streamChat(
  opts: ChatOptions,
  messages: ChatMessage[],
): Promise<AsyncIterable<string>> {
  const baseURL = (opts.baseURL ?? process.env.DEEPSEEK_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, '')
  const fetchImpl = opts.fetchImpl ?? fetch
  const idleTimeoutMs = opts.idleTimeoutMs ?? 120_000

  let lastErr: unknown = null
  for (let attempt = 0; attempt <= 1; attempt++) {
    let res: Response
    try {
      res = await fetchImpl(`${baseURL}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${opts.apiKey}`,
        },
        body: JSON.stringify({
          model: opts.model,
          messages,
          stream: true,
          temperature: opts.temperature,
          response_format: { type: opts.responseFormat },
        }),
        signal: opts.signal,
      })
    } catch (err) {
      if (isAbort(err) || opts.signal?.aborted) throw err // abort 不重试
      lastErr = err // 连接错误：重试 1 次
      continue
    }
    if (res.ok) {
      if (!res.body) throw new Error('DeepSeek API 错误: 响应无内容流')
      return deltaStream(withIdleTimeout(res.body, idleTimeoutMs))
    }
    if (res.status >= 400 && res.status < 500) {
      throw new Error(`DeepSeek API 错误: HTTP ${res.status}`) // 4xx 不重试
    }
    lastErr = new Error(`DeepSeek API 错误: HTTP ${res.status}`) // 5xx：重试 1 次
  }
  throw lastErr instanceof Error ? lastErr : new Error('DeepSeek API 错误: 请求失败')
}

/**
 * 空闲超时包装（M-2）：ms 内无新 chunk → 中止底层流并让下游抛可读超时错误。
 * 每个 chunk 重置计时；源正常结束时清计时器。中止通过 pipeThrough 的 signal 传播：
 * 写入侧 abort → 读取侧以同一错误 reason 报错 → parseSSE 的 read 拒绝并释放锁。
 */
function withIdleTimeout(body: ReadableStream<Uint8Array>, ms: number): ReadableStream<Uint8Array> {
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeout = new AbortController()
  const arm = () => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timeout.abort(new Error(`DeepSeek API 错误: 响应超时（${Math.round(ms / 1000)}s 无数据）`))
    }, ms)
  }
  arm()
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        arm()
        controller.enqueue(chunk)
      },
      flush() {
        if (timer) clearTimeout(timer)
      },
    }),
    { signal: timeout.signal },
  )
}

/** parseSSE → 逐 delta 的可迭代（done 结束；空 delta 跳过） */
function deltaStream(body: ReadableStream<Uint8Array>): AsyncIterable<string> {
  const events = parseSSE(body)[Symbol.asyncIterator]()
  return {
    [Symbol.asyncIterator]() {
      return {
        async next(): Promise<IteratorResult<string>> {
          for (;;) {
            const { done, value } = await events.next()
            if (done || value.done) return { done: true, value: undefined }
            if (value.delta) return { done: false, value: value.delta }
          }
        },
      }
    },
  }
}
