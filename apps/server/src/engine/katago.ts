import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createInterface } from 'node:readline'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'

export interface KatagoOptions {
  /** katago 可执行文件（跨平台解析结果；默认 'katago'） */
  binary?: string
  modelPath: string
  configPath: string
  /** 经 -override-config 传入，每项一个参数 */
  overrideConfig?: Record<string, string | number>
  /** 默认 5000 */
  playTimeoutMs?: number
  /** 默认 120000 */
  analysisTimeoutMs?: number
  /** 引擎日志（全部打到 stderr） */
  log?: (line: string) => void
}

export interface KatagoResponse {
  id?: string
  error?: string
  field?: string
  [key: string]: unknown
}

/** 引擎错误响应（含 field，供上层透传 UI 提示"此手违反规则"） */
export class KatagoQueryError extends Error {
  readonly field?: string
  constructor(message: string, field?: string) {
    super(message)
    this.name = 'KatagoQueryError'
    this.field = field
  }
}

export class TimeoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TimeoutError'
  }
}

// ---------- 帧编解码（纯函数，可单测） ----------

/** 查询帧：单行 JSON（禁止多行/缩进）；帧 id 恒胜出（payload 自带 id 不覆盖） */
export function encodeQuery(id: string, payload: Record<string, unknown>): string {
  return JSON.stringify({ ...payload, id })
}

/** 响应帧解析：非 `{` 开头行跳过（启动 banner/警告）；坏 JSON 返回 null 并告警 */
export function parseLine(line: string, warn?: (msg: string) => void): KatagoResponse | null {
  if (!line.startsWith('{')) return null
  try {
    return JSON.parse(line) as KatagoResponse
  } catch {
    warn?.(`无法解析引擎输出: ${line.slice(0, 120)}`)
    return null
  }
}

// ---------- pending 分派 ----------

interface PendingEntry {
  resolve: (msg: KatagoResponse) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
  payload: Record<string, unknown>
  timeoutMs: number
  /** 预热查询标记：崩溃时不得当普通查询重发（其失败回调会误杀健康进程） */
  warmup?: boolean
  /** 多帧模式：多 turn 查询每局面一帧，凑齐 expected 后 resolve 帧数组 */
  frames?: { list: KatagoResponse[]; expected: number; resolve: (frames: KatagoResponse[]) => void }
}

/**
 * in-flight 查询集：Map<id, entry>，每查询独立超时。
 * 崩溃恢复时 pauseTimers() 暂停计时、resendEntries() 重新计时并返回待重发条目。
 */
export class PendingHub {
  private pending = new Map<string, PendingEntry>()

  get size(): number {
    return this.pending.size
  }

  add(
    id: string,
    timeoutMs: number,
    payload: Record<string, unknown>,
    resolve: (msg: KatagoResponse) => void,
    reject: (err: Error) => void,
    warmup = false,
  ): void {
    const timer = setTimeout(() => {
      this.pending.delete(id)
      reject(new TimeoutError(`查询 ${id} 超时 (${timeoutMs}ms)`))
    }, timeoutMs)
    this.pending.set(id, { resolve, reject, timer, payload, timeoutMs, warmup })
  }

  /** 多帧查询（多 turn 每局面一帧）：收集 expected 帧后 resolve 帧数组 */
  addFrames(
    id: string,
    timeoutMs: number,
    expected: number,
    payload: Record<string, unknown>,
    resolve: (frames: KatagoResponse[]) => void,
    reject: (err: Error) => void,
  ): void {
    const entry: PendingEntry = {
      resolve: () => {},
      reject,
      timer: setTimeout(() => {
        this.pending.delete(id)
        reject(new TimeoutError(`查询 ${id} 超时 (${timeoutMs}ms)`))
      }, timeoutMs),
      payload,
      timeoutMs,
      frames: { list: [], expected, resolve },
    }
    this.pending.set(id, entry)
  }

  /** 响应路由：命中 id → 结算并返回 true；未命中 → false。isDuringSearch 中间帧跳过不结算 */
  handle(msg: KatagoResponse): boolean {
    const id = msg.id
    if (!id) return false
    const entry = this.pending.get(id)
    if (!entry) return false
    if (msg.error !== undefined) {
      this.pending.delete(id)
      clearTimeout(entry.timer)
      entry.reject(new KatagoQueryError(`KataGo 查询错误: ${msg.error}`, msg.field))
      return true
    }
    if (msg.isDuringSearch === true) return true // 搜索中间帧：已匹配但不结算
    if (entry.frames) {
      entry.frames.list.push(msg)
      if (entry.frames.list.length >= entry.frames.expected) {
        this.pending.delete(id)
        clearTimeout(entry.timer)
        entry.frames.resolve(entry.frames.list)
      }
      return true
    }
    this.pending.delete(id)
    clearTimeout(entry.timer)
    entry.resolve(msg)
    return true
  }

  rejectOne(id: string, err: unknown): void {
    const entry = this.pending.get(id)
    if (!entry) return
    this.pending.delete(id)
    clearTimeout(entry.timer)
    entry.reject(err instanceof Error ? err : new Error(String(err)))
  }

  /** 以原因拒绝所有 in-flight（close/引擎不可用） */
  rejectAll(reason: string): void {
    const err = new Error(reason)
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(err)
      this.pending.delete(id)
    }
  }

  /** 崩溃时暂停计时（等待重启重发） */
  pauseTimers(): void {
    for (const entry of this.pending.values()) clearTimeout(entry.timer)
  }

  /** 重启后重新计时，返回待重发条目（保留原 id 与 payload）；多帧已收集帧作废（新进程重发全部帧） */
  resendEntries(): Array<{ id: string; payload: Record<string, unknown>; timeoutMs: number }> {
    const entries: Array<{ id: string; payload: Record<string, unknown>; timeoutMs: number }> = []
    for (const [id, entry] of this.pending) {
      // 预热条目不重发：新进程会发自己的预热，旧预热失败回调会误杀健康进程
      if (entry.warmup) {
        this.pending.delete(id)
        continue
      }
      entry.timer = setTimeout(() => {
        this.pending.delete(id)
        entry.reject(new TimeoutError(`查询 ${id} 超时 (${entry.timeoutMs}ms)`))
      }, entry.timeoutMs)
      if (entry.frames) entry.frames.list = []
      entries.push({ id, payload: entry.payload, timeoutMs: entry.timeoutMs })
    }
    return entries
  }
}

// ---------- KatagoProcess ----------

/** 预热查询：空盘 1 visit */
const WARMUP_PAYLOAD: Record<string, unknown> = {
  moves: [],
  rules: 'chinese',
  komi: 7.5,
  boardXSize: 19,
  boardYSize: 19,
  analyzeTurns: [0],
  maxVisits: 1,
}

const MAX_RESTART_FAILURES = 3
const MAX_BACKOFF_MS = 30000

/**
 * 创建 availability promise（一次启动的可用性），创建后立即挂 no-op catch：
 * 崩溃窗口内 reject 时若无人消费，Node ≥15 会把未处理拒绝当进程错误，可能退出进程。
 */
export function createAvailability(): {
  promise: Promise<void>
  resolve: () => void
  reject: (err: Error) => void
} {
  let resolve!: () => void
  let reject!: (err: Error) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  promise.catch(() => {})
  return { promise, resolve, reject }
}

export class KatagoProcess extends EventEmitter {
  private readonly opts: Required<KatagoOptions>
  private proc: ChildProcessWithoutNullStreams | null = null
  private hub = new PendingHub()
  private seq = 0
  private closed = false
  private consecutiveFailures = 0
  private restartTimer: NodeJS.Timeout | null = null
  /** 当前一次启动（spawn+预热）的可用性；崩溃后会换成新 promise */
  private availability: Promise<void>
  private resolveAvailability!: () => void
  private rejectAvailability!: (err: Error) => void

  constructor(opts: KatagoOptions) {
    super()
    this.opts = {
      binary: 'katago',
      playTimeoutMs: 5000,
      analysisTimeoutMs: 120000,
      log: () => {},
      overrideConfig: {},
      ...opts,
    }
    const avail = createAvailability()
    this.availability = avail.promise
    this.resolveAvailability = avail.resolve
    this.rejectAvailability = avail.reject
    this.attempt()
  }

  /** 进程 spawn + 模型加载 + 1-visit 空盘预热完成后 resolve */
  ready(): Promise<void> {
    return this.availability
  }

  /** 发查询并等待响应；错误响应 reject 为 KatagoQueryError，超时 reject 为 TimeoutError */
  async query(
    payload: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    await this.availability
    if (this.closed) throw new Error('引擎已关闭')
    const id = this.nextId('q')
    const t = timeoutMs ?? this.opts.playTimeoutMs
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      this.hub.add(id, t, payload, resolve, reject)
      try {
        this.writeLine(encodeQuery(id, payload))
      } catch (err) {
        this.hub.rejectOne(id, err)
      }
    })
  }

  /**
   * 多 turn 查询：KataGo 每个 analyzeTurns 局面回一帧（同 id、帧级 turnNumber、乱序到达），
   * 收集全部帧后 resolve 帧数组（isDuringSearch 中间帧跳过）。
   */
  async queryFrames(
    payload: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>[]> {
    await this.availability
    if (this.closed) throw new Error('引擎已关闭')
    const id = this.nextId('q')
    const t = timeoutMs ?? this.opts.analysisTimeoutMs
    const expected = Array.isArray(payload.analyzeTurns) ? payload.analyzeTurns.length : 1
    return new Promise<Record<string, unknown>[]>((resolve, reject) => {
      this.hub.addFrames(id, t, expected, payload, resolve, reject)
      try {
        this.writeLine(encodeQuery(id, payload))
      } catch (err) {
        this.hub.rejectOne(id, err)
      }
    })
  }

  /** stdin.end()；3 秒未退出 SIGTERM */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    if (this.restartTimer) clearTimeout(this.restartTimer)
    this.hub.rejectAll('引擎已关闭')
    // 崩溃恢复窗口内 close：让等待重启的 ready()/query() 立即失败而不是永久挂起
    this.rejectAvailability(new Error('引擎已关闭'))
    const proc = this.proc
    if (!proc || proc.exitCode !== null) return
    await new Promise<void>((resolve) => {
      const killer = setTimeout(() => {
        try {
          proc.kill('SIGTERM')
        } catch {
          // 进程已退出
        }
      }, 3000)
      proc.once('exit', () => {
        clearTimeout(killer)
        resolve()
      })
      try {
        proc.stdin.end()
      } catch {
        // stdin 已关闭
      }
    })
  }

  // ---------- 内部 ----------

  private nextId(prefix: string): string {
    return `${prefix}${++this.seq}`
  }

  private attempt(): void {
    const args = [
      'analysis',
      '-model',
      this.opts.modelPath,
      '-config',
      this.opts.configPath,
    ]
    for (const [key, value] of Object.entries(this.opts.overrideConfig)) {
      args.push('-override-config', `${key}=${value}`)
    }

    let proc: ChildProcessWithoutNullStreams
    try {
      proc = spawn(this.opts.binary, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (err) {
      this.onAttemptEnd(err instanceof Error ? err : new Error(String(err)))
      return
    }
    this.proc = proc

    // stderr 原样透传（引擎全部日志打到 stderr）
    const errRl = createInterface({ input: proc.stderr })
    errRl.on('line', (line) => this.opts.log(line))
    proc.stdin.on('error', () => {
      // 进程退出后写入会 EPIPE，由 exit 事件统一处理
    })

    // stdout 逐行解析 + 分派
    const outRl = createInterface({ input: proc.stdout })
    outRl.on('line', (line) => {
      const msg = parseLine(line, (w) => this.opts.log(`[解析] ${w}`))
      if (msg) this.hub.handle(msg)
    })

    // 'error'（spawn 失败）与 'exit' 对同一次尝试只结算一次
    let ended = false
    const endAttempt = (err: Error) => {
      if (ended) return
      ended = true
      this.proc = null
      if (this.closed) return
      this.onAttemptEnd(err)
    }
    proc.once('error', (err) => endAttempt(err))
    proc.on('exit', (code, signal) =>
      endAttempt(
        new Error(signal ? `KataGo 进程退出（信号 ${signal}）` : `KataGo 进程退出（exit code ${code}）`),
      ),
    )

    this.sendWarmup()
  }

  private sendWarmup(): void {
    const id = this.nextId('warmup')
    this.hub.add(
      id,
      this.opts.analysisTimeoutMs,
      WARMUP_PAYLOAD,
      () => this.onWarmupSuccess(),
      (err) => this.onWarmupFailure(err),
      true,
    )
    try {
      this.writeLine(encodeQuery(id, WARMUP_PAYLOAD))
    } catch (err) {
      this.onWarmupFailure(err instanceof Error ? err : new Error(String(err)))
    }
  }

  private onWarmupSuccess(): void {
    this.consecutiveFailures = 0
    this.resolveAvailability()
    // 崩溃重启后：重发所有 in-flight（保留原 id，超时重新计时）
    for (const entry of this.hub.resendEntries()) {
      try {
        this.writeLine(encodeQuery(entry.id, entry.payload))
      } catch (err) {
        this.hub.rejectOne(entry.id, err)
      }
    }
  }

  private onWarmupFailure(err: Error): void {
    // 预热失败视为本次启动失败：杀进程走 onAttemptEnd 重启流程
    this.opts.log(`[预热失败] ${err.message}`)
    try {
      this.proc?.kill('SIGTERM')
    } catch {
      // 进程已退出
    }
  }

  /** 本次启动失败：指数退避重启（1s、2s、4s…上限 30s）；连续 3 次失败 → engineError 并停止 */
  private onAttemptEnd(err: Error): void {
    // 本次尝试已失败。暂停 in-flight 计时，等待重启重发。
    this.hub.pauseTimers()
    this.consecutiveFailures += 1
    if (this.consecutiveFailures >= MAX_RESTART_FAILURES) {
      const fatal = new Error(
        `KataGo 连续 ${this.consecutiveFailures} 次启动失败，停止重试: ${err.message}`,
      )
      this.emit('engineError', fatal)
      this.rejectAvailability(fatal)
      this.hub.rejectAll(fatal.message)
      return
    }
    // 换新 availability：此后的 query/ready 等待重启完成
    const avail = createAvailability()
    this.availability = avail.promise
    this.resolveAvailability = avail.resolve
    this.rejectAvailability = avail.reject
    const delayMs = Math.min(1000 * 2 ** (this.consecutiveFailures - 1), MAX_BACKOFF_MS)
    this.emit('engineRestarting', {
      attempt: this.consecutiveFailures + 1,
      delayMs,
      reason: err.message,
    })
    this.restartTimer = setTimeout(() => this.attempt(), delayMs)
  }

  private writeLine(line: string): void {
    const proc = this.proc
    if (!proc || this.closed) throw new Error('引擎不可用')
    proc.stdin.write(line + '\n')
  }
}
