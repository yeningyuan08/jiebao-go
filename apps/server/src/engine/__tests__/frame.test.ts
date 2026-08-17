import type { Color } from '@jiebao/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  KatagoQueryError,
  PendingHub,
  TimeoutError,
  createAvailability,
  encodeQuery,
  parseLine,
} from '../katago.js'
import {
  playQuery,
  reviewQuery,
  scoringQuery,
  toBlackScoreLead,
  toBlackWinrate,
  variationQuery,
  visitsForLevel,
} from '../queries.js'

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('帧编解码', () => {
  it('encode 输出单行且可被 parseLine 还原', () => {
    const line = encodeQuery('q1', { moves: [['B', 'Q16']], maxVisits: 5, boardXSize: 19 })
    expect(line).not.toContain('\n')
    expect(parseLine(line)).toMatchObject({
      id: 'q1',
      maxVisits: 5,
      boardXSize: 19,
      moves: [['B', 'Q16']],
    })
  })

  it('parseLine 跳过非 JSON 行（启动 banner/日志）', () => {
    expect(parseLine('2026-08-17+0800: Analysis Engine starting...')).toBeNull()
    expect(parseLine('')).toBeNull()
    expect(parseLine('Metal backend: MPSGraph initialized')).toBeNull()
  })

  it('parseLine 坏 JSON 返回 null 并告警', () => {
    const warn = vi.fn()
    expect(parseLine('{"id": "q1",', warn)).toBeNull()
    expect(warn).toHaveBeenCalledTimes(1)
    // 告警不影响正常行
    expect(parseLine('{"id":"ok"}', warn)).toMatchObject({ id: 'ok' })
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('encodeQuery payload 自带 id 不会覆盖帧 id（帧 id 恒胜出）', () => {
    const line = encodeQuery('q1', { id: 'evil', x: 1 })
    expect(parseLine(line)).toMatchObject({ id: 'q1', x: 1 })
    expect(parseLine(line)).not.toMatchObject({ id: 'evil' })
  })
})

describe('createAvailability（M1 Minor 3）', () => {
  it('reject 无消费者时不会产生未处理拒绝（no-op catch 兜底）', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (err: unknown) => unhandled.push(err)
    process.on('unhandledRejection', onUnhandled)
    try {
      const a = createAvailability()
      a.reject(new Error('引擎启动失败'))
      // 未处理拒绝在下一个宏任务抛出，等一拍
      await new Promise((r) => setTimeout(r, 0))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})

describe('PendingHub 分派', () => {
  it('按 id 路由到正确 pending（乱序响应）', async () => {
    const hub = new PendingHub()
    const a = deferred<Record<string, unknown>>()
    const b = deferred<Record<string, unknown>>()
    hub.add('a', 5000, { x: 1 }, a.resolve, a.reject)
    hub.add('b', 5000, { x: 2 }, b.resolve, b.reject)
    // 先回 b 再回 a
    expect(hub.handle({ id: 'b', value: 2 })).toBe(true)
    expect(hub.handle({ id: 'a', value: 1 })).toBe(true)
    await expect(b.promise).resolves.toEqual({ id: 'b', value: 2 })
    await expect(a.promise).resolves.toEqual({ id: 'a', value: 1 })
    expect(hub.size).toBe(0)
  })

  it('未知 id 响应返回 false', () => {
    const hub = new PendingHub()
    expect(hub.handle({ id: 'zzz' })).toBe(false)
  })

  it('错误响应 → reject KatagoQueryError 且携带 field', async () => {
    const hub = new PendingHub()
    const d = deferred<Record<string, unknown>>()
    hub.add('e1', 5000, {}, d.resolve, d.reject)
    hub.handle({ id: 'e1', error: 'Could not parse board location: Z1', field: 'moves' })
    const err = (await d.promise.catch((e) => e)) as KatagoQueryError
    expect(err).toBeInstanceOf(KatagoQueryError)
    expect(err.field).toBe('moves')
    expect(err.message).toContain('Z1')
  })

  it('超时 → reject TimeoutError 并清理 pending', async () => {
    vi.useFakeTimers()
    const hub = new PendingHub()
    const d = deferred<Record<string, unknown>>()
    const caught = d.promise.catch((e) => e)
    hub.add('t1', 100, {}, d.resolve, d.reject)
    await vi.advanceTimersByTimeAsync(101)
    const err = (await caught) as TimeoutError
    expect(err).toBeInstanceOf(TimeoutError)
    expect(err.message).toContain('t1')
    expect(hub.size).toBe(0)
  })

  it('暂停计时后重发条目保留 id 与 payload 并重新计时（推进 timers 验证真正触发 TimeoutError）', async () => {
    vi.useFakeTimers()
    const hub = new PendingHub()
    const a = deferred<Record<string, unknown>>()
    const b = deferred<Record<string, unknown>>()
    const caughtA = a.promise.catch((e) => e)
    const caughtB = b.promise.catch((e) => e)
    hub.add('a', 10000, { p: 1 }, a.resolve, a.reject)
    hub.add('b', 10000, { p: 2 }, b.resolve, b.reject)
    hub.pauseTimers()
    const entries = hub.resendEntries()
    expect(entries.map((e) => e.id).sort()).toEqual(['a', 'b'])
    expect(entries.map((e) => e.payload)).toEqual([{ p: 1 }, { p: 2 }])
    // 重新计时：旧超时已清除，新计时下不会立刻超时
    expect(hub.size).toBe(2)
    // 推进到重发后的超时点：两个条目都应触发 TimeoutError 并清理
    await vi.advanceTimersByTimeAsync(10001)
    const errA = (await caughtA) as Error
    const errB = (await caughtB) as Error
    expect(errA).toBeInstanceOf(TimeoutError)
    expect(errA.message).toContain('超时')
    expect(errB).toBeInstanceOf(TimeoutError)
    expect(errB.message).toContain('超时')
    expect(hub.size).toBe(0)
  })

  it('resendEntries 跳过预热标记条目（崩溃时旧预热不重发、失败回调不触发）', async () => {
    vi.useFakeTimers()
    const hub = new PendingHub()
    const d = deferred<Record<string, unknown>>()
    const caught = d.promise.catch((e) => e)
    const warmupFail = vi.fn()
    hub.add('warmup1', 5000, {}, () => {}, warmupFail, true)
    hub.add('q1', 5000, { x: 1 }, d.resolve, d.reject)
    hub.pauseTimers()
    const entries = hub.resendEntries()
    expect(entries).toHaveLength(1)
    expect(entries[0]!.id).toBe('q1')
    // 旧预热条目直接移除，不再计时——推进后其失败回调不触发
    expect(hub.size).toBe(1)
    await vi.advanceTimersByTimeAsync(5001)
    expect(warmupFail).not.toHaveBeenCalled()
    // 普通条目重新计时正常：推进到超时点触发 TimeoutError 并清理
    expect(await caught).toBeInstanceOf(TimeoutError)
    expect(hub.size).toBe(0)
  })

  it('rejectAll 以原因拒绝所有 in-flight', async () => {
    vi.useFakeTimers()
    const hub = new PendingHub()
    const d = deferred<Record<string, unknown>>()
    hub.add('c1', 10000, {}, d.resolve, d.reject)
    hub.rejectAll('引擎已关闭')
    const err = (await d.promise.catch((e) => e)) as Error
    expect(err.message).toContain('引擎已关闭')
    expect(hub.size).toBe(0)
  })
})

describe('PendingHub 多帧分派（M6）', () => {
  it('isDuringSearch 中间帧不结算（跳过），最终帧才结算', async () => {
    const hub = new PendingHub()
    const d = deferred<Record<string, unknown>>()
    hub.add('m1', 5000, {}, d.resolve, d.reject)
    expect(hub.handle({ id: 'm1', isDuringSearch: true, moveInfos: [] })).toBe(true)
    expect(hub.size).toBe(1) // 中间帧：已匹配但不结算
    expect(hub.handle({ id: 'm1', isDuringSearch: false, value: 42 })).toBe(true)
    expect(hub.size).toBe(0)
    await expect(d.promise).resolves.toMatchObject({ value: 42 })
  })

  it('addFrames 收集每局面一帧（乱序到达），凑齐 expected 后 resolve 帧数组', async () => {
    const hub = new PendingHub()
    const d = deferred<Array<Record<string, unknown>>>()
    hub.addFrames('f1', 5000, 3, { analyzeTurns: [0, 1, 2] }, d.resolve, d.reject)
    expect(hub.handle({ id: 'f1', turnNumber: 1, isDuringSearch: false, moveInfos: [] })).toBe(true)
    expect(hub.handle({ id: 'f1', turnNumber: 2, isDuringSearch: false, moveInfos: [] })).toBe(true)
    expect(hub.size).toBe(1) // 还差一帧
    expect(hub.handle({ id: 'f1', turnNumber: 0, isDuringSearch: false, moveInfos: [] })).toBe(true)
    expect(hub.size).toBe(0)
    const frames = await d.promise
    expect(frames.map((f) => f.turnNumber)).toEqual([1, 2, 0])
  })

  it('addFrames 中间帧（isDuringSearch）跳过不计入', async () => {
    const hub = new PendingHub()
    const d = deferred<Array<Record<string, unknown>>>()
    hub.addFrames('f2', 5000, 2, { analyzeTurns: [0, 1] }, d.resolve, d.reject)
    expect(hub.handle({ id: 'f2', isDuringSearch: true })).toBe(true)
    expect(hub.handle({ id: 'f2', turnNumber: 0, isDuringSearch: false, moveInfos: [] })).toBe(true)
    expect(hub.size).toBe(1)
    expect(hub.handle({ id: 'f2', turnNumber: 1, isDuringSearch: false, moveInfos: [] })).toBe(true)
    expect(hub.size).toBe(0)
    expect((await d.promise).map((f) => f.turnNumber)).toEqual([0, 1])
  })

  it('addFrames 错误帧立即 reject（含 field）', async () => {
    const hub = new PendingHub()
    const d = deferred<Array<Record<string, unknown>>>()
    hub.addFrames('f3', 5000, 3, { analyzeTurns: [0, 1, 2] }, d.resolve, d.reject)
    hub.handle({ id: 'f3', error: 'Invalid turn number: 9', field: 'analyzeTurns' })
    const err = (await d.promise.catch((e) => e)) as KatagoQueryError
    expect(err).toBeInstanceOf(KatagoQueryError)
    expect(err.field).toBe('analyzeTurns')
    expect(hub.size).toBe(0)
  })

  it('addFrames 暂停计时后重发：已收集帧清空（新进程重发全部帧）', async () => {
    vi.useFakeTimers()
    const hub = new PendingHub()
    const d = deferred<Array<Record<string, unknown>>>()
    hub.addFrames('f4', 10000, 2, { analyzeTurns: [0, 1] }, d.resolve, d.reject)
    hub.handle({ id: 'f4', turnNumber: 0, isDuringSearch: false, moveInfos: [] })
    hub.pauseTimers()
    const entries = hub.resendEntries()
    expect(entries).toHaveLength(1)
    expect(entries[0]!.payload).toEqual({ analyzeTurns: [0, 1] })
    // 重发后重新收集（旧帧作废）
    hub.handle({ id: 'f4', turnNumber: 0, isDuringSearch: false, moveInfos: [] })
    expect(hub.size).toBe(1)
    hub.handle({ id: 'f4', turnNumber: 1, isDuringSearch: false, moveInfos: [] })
    expect(hub.size).toBe(0)
    expect((await d.promise).map((f) => f.turnNumber)).toEqual([0, 1])
    hub.rejectAll('结束')
    vi.useRealTimers()
  })
})

describe('查询构造器', () => {
  const moves: Array<[Color, string]> = [
    ['B', 'Q16'],
    ['W', 'D4'],
    ['B', 'pass'],
  ]

  it('playQuery 分析当前局面（空盘 turn 0），pass 归一化为 pass 字样，不含 ownership', () => {
    const q = playQuery({ size: 19, moves: [], rules: 'chinese', komi: 7.5, maxVisits: 50 })
    expect(q.analyzeTurns).toEqual([0])
    expect(q.maxVisits).toBe(50)
    expect(q.analysisPVLen).toBe(12)
    expect(q).not.toHaveProperty('includeOwnership')
    expect(q.boardXSize).toBe(19)
    expect(q.boardYSize).toBe(19)

    const q2 = playQuery({ size: 19, moves, rules: 'chinese', komi: 7.5, maxVisits: 50 })
    expect(q2.analyzeTurns).toEqual([3])
    expect(q2.moves).toEqual([
      ['B', 'Q16'],
      ['W', 'D4'],
      ['B', 'pass'], // KataGo 1.17 拒绝空串，必须保留 pass 字样
    ])
  })

  it('playQuery 让子局附加 initialStones/initialPlayer/komi 0.5/whiteHandicapBonus', () => {
    const q = playQuery({
      size: 9,
      moves: [],
      rules: 'chinese',
      komi: 7.5,
      maxVisits: 20,
      initialStones: [['B', 'C3']],
    })
    expect(q.initialStones).toEqual([['B', 'C3']])
    expect(q.initialPlayer).toBe('W')
    expect(q.komi).toBe(0.5)
    expect(q.whiteHandicapBonus).toBe('N')
  })

  it('reviewQuery 携带 turns/includeOwnership/默认 250 visits/reportDuringSearchEvery 上限（单帧）', () => {
    const q = reviewQuery({ size: 19, moves, rules: 'japanese', komi: 6.5, turns: [0, 1, 2] })
    expect(q.analyzeTurns).toEqual([0, 1, 2])
    expect(q.maxVisits).toBe(250)
    expect(q.includeOwnership).toBe(true)
    expect(q.analysisPVLen).toBe(8)
    expect(q.rules).toBe('japanese')
    // KataGo 1.17.2 校验 0.001..1e6；取上限值避免搜索中间帧（多 turn 查询每局面一帧）
    expect(q.reportDuringSearchEvery).toBe(1_000_000)
  })

  it('reviewQuery 让子局附加 initialStones/initialPlayer/komi 0.5/whiteHandicapBonus（同 playQuery）', () => {
    const q = reviewQuery({
      size: 9,
      moves: [],
      rules: 'chinese',
      komi: 7.5,
      turns: [0, 1],
      initialStones: [['B', 'C3'], ['B', 'G7']],
    })
    expect(q.analyzeTurns).toEqual([0, 1])
    expect(q.initialStones).toEqual([['B', 'C3'], ['B', 'G7']])
    expect(q.initialPlayer).toBe('W')
    expect(q.komi).toBe(0.5)
    expect(q.whiteHandicapBonus).toBe('N')
  })

  it('reviewQuery 无摆子不附加让子字段（komi 按传入口径）', () => {
    const q = reviewQuery({ size: 9, moves: [], rules: 'chinese', komi: 7.5, turns: [0] })
    expect(q).not.toHaveProperty('initialStones')
    expect(q).not.toHaveProperty('initialPlayer')
    expect(q).not.toHaveProperty('whiteHandicapBonus')
    expect(q.komi).toBe(7.5)
  })

  it('variationQuery avoidMoves 编码为 KataGo dict 格式（player/moves/untilDepth）', () => {
    const q = variationQuery({
      size: 19,
      moves,
      rules: 'chinese',
      komi: 7.5,
      turn: 2,
      avoidMoves: [['B', 'R4'], ['W', 'R17']],
    })
    expect(q.analyzeTurns).toEqual([2])
    expect(q.maxVisits).toBe(200)
    expect(q.includeOwnership).toBe(true)
    // KataGo 1.17.2：avoidMoves 为 {player, moves:[], untilDepth} 字典列表（元组格式被拒）
    expect(q.avoidMoves).toEqual([
      { player: 'B', moves: ['R4'], untilDepth: 1 },
      { player: 'W', moves: ['R17'], untilDepth: 1 },
    ])
    expect(q.reportDuringSearchEvery).toBe(0.3)
  })

  it('variationQuery reportEvery 原样透传为 reportDuringSearchEvery（0 会被 KataGo 1.17.2 拒绝，单帧用大值）', () => {
    const q = variationQuery({
      size: 19,
      moves,
      rules: 'chinese',
      komi: 7.5,
      turn: 2,
      avoidMoves: [['B', 'R4']],
      reportEvery: 0,
    })
    expect(q.reportDuringSearchEvery).toBe(0)
  })

  it('variationQuery 让子局附加 initialStones/initialPlayer/komi 0.5/whiteHandicapBonus', () => {
    const q = variationQuery({
      size: 9,
      moves: [],
      rules: 'chinese',
      komi: 7.5,
      turn: 1,
      avoidMoves: [],
      initialStones: [['B', 'C3']],
      initialPlayer: 'W',
    })
    expect(q.initialStones).toEqual([['B', 'C3']])
    expect(q.initialPlayer).toBe('W')
    expect(q.komi).toBe(0.5)
    expect(q.whiteHandicapBonus).toBe('N')
  })

  it('scoringQuery 500 visits + ownership + PVLen 1', () => {
    const q = scoringQuery({ size: 19, moves, rules: 'chinese', komi: 7.5, maxVisits: 500 })
    expect(q.analyzeTurns).toEqual([3])
    expect(q.maxVisits).toBe(500)
    expect(q.includeOwnership).toBe(true)
    expect(q.analysisPVLen).toBe(1)
  })

  it('scoringQuery maxVisits 参数真正生效（调用方传值不被硬编码覆盖；缺省 500）', () => {
    const q = scoringQuery({ size: 19, moves, rules: 'chinese', komi: 7.5, maxVisits: 300 })
    expect(q.maxVisits).toBe(300)
    const q2 = scoringQuery({ size: 19, moves, rules: 'chinese', komi: 7.5 })
    expect(q2.maxVisits).toBe(500)
  })

  it('四个构造器让子局强制 initialPlayer W（显式传 B 被忽略）', () => {
    const stones: Array<[Color, string]> = [['B', 'C3']]
    expect(playQuery({ size: 9, moves: [], rules: 'chinese', komi: 7.5, maxVisits: 20, initialStones: stones, initialPlayer: 'B' }).initialPlayer).toBe('W')
    expect(reviewQuery({ size: 9, moves: [], rules: 'chinese', komi: 7.5, turns: [0], initialStones: stones, initialPlayer: 'B' }).initialPlayer).toBe('W')
    expect(variationQuery({ size: 9, moves: [], rules: 'chinese', komi: 7.5, turn: 0, avoidMoves: [], initialStones: stones, initialPlayer: 'B' }).initialPlayer).toBe('W')
    expect(scoringQuery({ size: 9, moves: [], rules: 'chinese', komi: 7.5, initialStones: stones, initialPlayer: 'B' }).initialPlayer).toBe('W')
  })

  it('非让子局不设 initialPlayer 键（显式传 B 也不设）', () => {
    const q = playQuery({ size: 9, moves: [], rules: 'chinese', komi: 7.5, maxVisits: 20, initialPlayer: 'B' })
    expect(q).not.toHaveProperty('initialPlayer')
    expect(q).not.toHaveProperty('initialStones')
  })

  it('toBlackWinrate 行棋方视角 → 黑视角', () => {
    expect(toBlackWinrate('B', 0.6)).toBe(0.6)
    expect(toBlackWinrate('W', 0.6)).toBeCloseTo(0.4)
  })

  it('toBlackScoreLead 行棋方视角 → 黑视角（M-3）', () => {
    expect(toBlackScoreLead('B', 2.5)).toBe(2.5)
    expect(toBlackScoreLead('W', 2.5)).toBe(-2.5)
    expect(toBlackScoreLead('W', -3.5)).toBe(3.5)
  })

  it('visitsForLevel 映射难度档位；custom 需显式 visits', () => {
    expect(visitsForLevel('beginner')).toBe(2) // 乱战档（1 visit 实测无 moveInfos）
    expect(visitsForLevel('amateur')).toBe(15)
    expect(visitsForLevel('pro')).toBe(50)
    expect(visitsForLevel('strongest')).toBe(150)
    expect(visitsForLevel('custom', 77)).toBe(77)
    expect(() => visitsForLevel('custom')).toThrow(Error)
  })
})
