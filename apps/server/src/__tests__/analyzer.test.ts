import { describe, expect, it, vi } from 'vitest'
import type { Color, MoveAnalysis } from '@jiebao/shared'
import { reviewBatchTimeoutMs, runAnalysis, splitTurns } from '../review/analyzer.js'
import type { AnalyzerContext, ReviewOptions } from '../review/analyzer.js'

// ---------- 假引擎响应（手造帧，不依赖真实进程） ----------

/**
 * KataGo 多 turn 查询响应：每局面一帧（帧级 turnNumber、rootInfo 行棋方视角、moveInfos 候选列表）。
 * 帧乱序到达（KataGo 实测：重放局面前后、根帧位置不定）。
 */
function frame(
  turnNumber: number,
  root: Record<string, unknown>,
  candidates: Array<Record<string, unknown>> = [],
): Record<string, unknown> {
  return { turnNumber, isDuringSearch: false, rootInfo: root, moveInfos: candidates }
}

/** 单帧查询引擎：queryFrames 返回给定帧数组（显式参数类型，mock.calls 可安全索引） */
function framesEngine(frames: Array<Record<string, unknown>>) {
  return {
    queryFrames: vi.fn(async (_payload: Record<string, unknown>, _timeoutMs?: number) => frames),
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** 9×9：B(4,4)=E5、W(3,5)=D4 两手的对局上下文（3 局面） */
const CTX: AnalyzerContext = {
  size: 9,
  moves: [
    { color: 'B', point: { x: 4, y: 4 } },
    { color: 'W', point: { x: 3, y: 5 } },
  ],
  rules: 'chinese',
  komi: 7.5,
}

/** 单局面上下文（空谱） */
const CTX_EMPTY: AnalyzerContext = { size: 9, moves: [], rules: 'chinese', komi: 7.5 }

/** M8 两档参数：quick 100 visits/8 批、full 250 visits/4 批 */
const FULL: ReviewOptions = { maxVisits: 250, batches: 4 }
const QUICK: ReviewOptions = { maxVisits: 100, batches: 8 }

// ============ splitTurns ============

describe('splitTurns 分批边界（批数由 batchCount 决定，缺省 4）', () => {
  it('空局面 → []；单局面单批', () => {
    expect(splitTurns(0)).toEqual([])
    expect(splitTurns(1)).toEqual([[0]])
  })

  it('缺省 4 批：批大小 = ceil(n/4)，批数不超过局面数', () => {
    expect(splitTurns(3)).toEqual([[0], [1], [2]])
    expect(splitTurns(30).map((b) => b.length)).toEqual([8, 8, 8, 6])
    expect(splitTurns(31).map((b) => b.length)).toEqual([8, 8, 8, 7])
    expect(splitTurns(120).map((b) => b.length)).toEqual([30, 30, 30, 30])
    expect(splitTurns(120).flat()[119]).toBe(119)
    expect(splitTurns(121).map((b) => b.length)).toEqual([31, 31, 31, 28])
    const flat = splitTurns(121).flat()
    expect(flat[0]).toBe(0)
    expect(flat[120]).toBe(120)
    expect(splitTurns(300)).toHaveLength(4)
  })

  it('显式 8 批（快速档）：301 局面 → 8 批（38×7+35）', () => {
    expect(splitTurns(301, 8).map((b) => b.length)).toEqual([38, 38, 38, 38, 38, 38, 38, 35])
    expect(splitTurns(301, 8).flat()[300]).toBe(300)
    expect(splitTurns(3, 8)).toHaveLength(3) // 批数不超过局面数
  })
})

// ============ 复盘批超时缩放（审查 Minor 2：每局面 1.5s + 20s 余量，上限 120s） ============

describe('reviewBatchTimeoutMs 超时缩放', () => {
  it('小批随局面数缩放：1 局面 → 21500ms、3 局面 → 24500ms、10 局面 → 35000ms', () => {
    expect(reviewBatchTimeoutMs(1)).toBe(21_500)
    expect(reviewBatchTimeoutMs(3)).toBe(24_500)
    expect(reviewBatchTimeoutMs(10)).toBe(35_000)
  })

  it('30 局面满批 → 65000ms（原固定 60s 会误杀满批）', () => {
    expect(reviewBatchTimeoutMs(30)).toBe(65_000)
  })

  it('超上限封顶 240000ms（M8 提上限覆盖完整档冷跑 178s）：146 局面 239000 不封顶，147 局面起封顶', () => {
    expect(reviewBatchTimeoutMs(66)).toBe(119_000)
    expect(reviewBatchTimeoutMs(146)).toBe(239_000)
    expect(reviewBatchTimeoutMs(147)).toBe(240_000)
    expect(reviewBatchTimeoutMs(200)).toBe(240_000)
  })
})

describe('runAnalysis 批超时接线', () => {
  function ctxWith(movesCount: number): AnalyzerContext {
    return {
      size: 9,
      moves: Array.from({ length: movesCount }, (_, i) => ({
        color: (i % 2 === 0 ? 'B' : 'W') as Color,
        point: { x: i % 9, y: Math.floor(i / 9) % 9 },
      })),
      rules: 'chinese',
      komi: 7.5,
    }
  }

  it('31 局面 → 4 批（8/8/8/7），超时按累计局面缩放（含排队等待；M8 实测修正）', async () => {
    const engine = { queryFrames: vi.fn() }
    engine.queryFrames.mockImplementation(async (payload: Record<string, unknown>) =>
      (payload.analyzeTurns as number[]).map((t) => frame(t, { currentPlayer: 'B', winrate: 0.5 })),
    )
    await runAnalysis(engine, ctxWith(30), FULL, () => {}, () => {}, () => false)
    expect(engine.queryFrames).toHaveBeenCalledTimes(4)
    // 累计局面 8/16/24/31：20s + 1.5s×累计
    expect(engine.queryFrames.mock.calls.map((c) => c[1])).toEqual([32_000, 44_000, 56_000, 66_500])
  })

  it('301 局面 → 4 批（76/76/76/73），末批超时按累计封顶 240000', async () => {
    const engine = { queryFrames: vi.fn() }
    engine.queryFrames.mockImplementation(async (payload: Record<string, unknown>) =>
      (payload.analyzeTurns as number[]).map((t) => frame(t, { currentPlayer: 'B', winrate: 0.5 })),
    )
    await runAnalysis(engine, ctxWith(300), FULL, () => {}, () => {}, () => false)
    const timeouts = engine.queryFrames.mock.calls.map((c) => c[1])
    // 累计 76/152/228/301：min(240000, 20000+1500×累计)
    expect(timeouts).toEqual([134_000, 240_000, 240_000, 240_000])
  })
})

// ============ runAnalysis 单批 ============

describe('runAnalysis 单批（≤30 局面）', () => {
  it('turns=[0..moves.length]，逐局面 MoveAnalysis：黑视角归一化 + Before 链 + 查询契约', async () => {
    const engine = framesEngine([
      frame(0, { currentPlayer: 'B', winrate: 0.5, scoreLead: 0 }),
      frame(1, { currentPlayer: 'W', winrate: 0.45, scoreLead: -2 }), // W 行棋 → 黑 0.55 / +2
      frame(2, { currentPlayer: 'B', winrate: 0.62, scoreLead: 3 }), // B 行棋（末手 W 的对手）
    ])
    const batches: MoveAnalysis[][] = []
    const progresses: Array<[number, number]> = []
    const result = await runAnalysis(engine, CTX, FULL, (d, t) => progresses.push([d, t]), (b) => batches.push(b), () => false)

    // 查询契约：moves 映射 sgf、maxVisits 250；full 4 批下 3 局面 → 3 批（每批一局面）
    const q = engine.queryFrames.mock.calls[0]![0]
    expect(engine.queryFrames.mock.calls.map((c) => c[0].analyzeTurns)).toEqual([[0], [1], [2]])
    expect(q.moves).toEqual([
      ['B', 'E5'],
      ['W', 'D4'],
    ])
    expect(q.maxVisits).toBe(250)
    expect(q.includeOwnership).toBe(true)

    expect(result).toHaveLength(3)
    expect(result![0]).toMatchObject({ moveNumber: 0, move: null, scoreLead: 0 })
    expect(result![0]!.winrateFromBlackBefore).toBeCloseTo(0.5) // 无前手：Before = After
    expect(result![0]!.winrateFromBlackAfter).toBeCloseTo(0.5)
    expect(result![1]).toMatchObject({ moveNumber: 1, move: { color: 'B', point: { x: 4, y: 4 } } }) // 第 1 手
    expect(result![1]!.winrateFromBlackBefore).toBeCloseTo(0.5) // 上一局面 After
    expect(result![1]!.winrateFromBlackAfter).toBeCloseTo(0.55)
    expect(result![1]!.scoreLead).toBeCloseTo(2)
    expect(result![2]).toMatchObject({ moveNumber: 2, move: { color: 'W', point: { x: 3, y: 5 } } }) // 第 2 手（终局面）
    expect(result![2]!.winrateFromBlackBefore).toBeCloseTo(0.55)
    expect(result![2]!.winrateFromBlackAfter).toBeCloseTo(0.62)
    expect(result![2]!.scoreLead).toBeCloseTo(3)
    expect(batches).toHaveLength(3)
    expect(progresses).toEqual([
      [1, 3],
      [2, 3],
      [3, 3],
    ])
  })

  it('白行棋局面 winrate 0.55 → 黑视角 0.45（scoreLead 同翻转）', async () => {
    const engine = framesEngine([
      frame(0, { currentPlayer: 'B', winrate: 0.5, scoreLead: 0 }),
      frame(1, { currentPlayer: 'W', winrate: 0.55, scoreLead: -1.5 }),
    ])
    const result = await runAnalysis(engine, { ...CTX, moves: [CTX.moves[0]!] }, FULL, () => {}, () => {}, () => false)
    expect(result![1]!.winrateFromBlackAfter).toBeCloseTo(0.45)
    expect(result![1]!.scoreLead).toBeCloseTo(1.5)
  })

  it('t=0 行棋方取首手颜色（rootInfo.currentPlayer 是终局面行棋方，奇数手时不可用于 t=0）', async () => {
    // 3 手对局：首手 B、末手 B → 终局面行棋方 W；若误用终帧 rootInfo 会把 t=0 归一化翻错
    const ctx3: AnalyzerContext = {
      size: 9,
      moves: [
        { color: 'B', point: { x: 4, y: 4 } },
        { color: 'W', point: { x: 3, y: 5 } },
        { color: 'B', point: { x: 2, y: 2 } },
      ],
      rules: 'chinese',
      komi: 7.5,
    }
    const engine = framesEngine([
      frame(1, { currentPlayer: 'W', winrate: 0.5 }),
      frame(2, { currentPlayer: 'B', winrate: 0.5 }),
      frame(3, { currentPlayer: 'W', winrate: 0.5 }), // 终局面行棋方 W
      frame(0, { currentPlayer: 'W', winrate: 0.6 }), // 帧内 currentPlayer 只对该帧有效；t=0 行棋方按首手 B
    ])
    const result = await runAnalysis(engine, ctx3, FULL, () => {}, () => {}, () => false)
    expect(result![0]!.winrateFromBlackAfter).toBeCloseTo(0.6) // 误用终帧视角(W)会是 0.4
  })

  it('让子局：查询携带 initialStones/initialPlayer，t=0 行棋方 W（白先行）', async () => {
    const ctxH: AnalyzerContext = {
      size: 9,
      moves: [{ color: 'W', point: { x: 4, y: 4 } }],
      rules: 'chinese',
      komi: 7.5,
      initialStones: [
        { color: 'B', point: { x: 6, y: 2 } },
        { color: 'B', point: { x: 2, y: 6 } },
      ],
      initialPlayer: 'W',
    }
    const engine = framesEngine([
      frame(0, { currentPlayer: 'W', winrate: 0.4 }),
      frame(1, { currentPlayer: 'B', winrate: 0.5 }),
    ])
    const result = await runAnalysis(engine, ctxH, FULL, () => {}, () => {}, () => false)
    const q = engine.queryFrames.mock.calls[0]![0]
    expect(q.initialStones).toEqual([
      ['B', 'G7'],
      ['B', 'C3'],
    ])
    expect(q.initialPlayer).toBe('W')
    expect(q.komi).toBe(0.5)
    expect(result![0]!.winrateFromBlackAfter).toBeCloseTo(0.6) // W 视角 0.4 → 黑 0.6
  })

  it('终局面帧 moveInfos 空 → 胜率/目差取帧 rootInfo，topMoves 空', async () => {
    const engine = framesEngine([
      frame(0, { currentPlayer: 'B', winrate: 0.5, scoreLead: 0 }),
      frame(1, { currentPlayer: 'W', winrate: 0.7, scoreLead: -4 }), // 终局面：双 pass，无候选
    ])
    const result = await runAnalysis(engine, { ...CTX, moves: [CTX.moves[0]!] }, FULL, () => {}, () => {}, () => false)
    expect(result![1]).toMatchObject({ moveNumber: 1, topMoves: [] })
    expect(result![1]!.winrateFromBlackAfter).toBeCloseTo(0.3) // W 视角 0.7 → 黑 0.3
    expect(result![1]!.winrateFromBlackBefore).toBeCloseTo(0.5)
    expect(result![1]!.scoreLead).toBeCloseTo(4) // W 视角 -4 → 黑 +4
  })

  it('topMoves 截前 5：帧 moveInfos 即候选（坐标还原、黑视角归一化、pv 交替、pass 保留）', async () => {
    const candidates = [
      { move: 'E5', winrate: 0.6, scoreLead: 1, order: 0, pv: ['D4', 'pass'] },
      { move: 'D4', winrate: 0.4, scoreLead: -1, order: 1, pv: [] },
      { move: 'C3', winrate: 0.3, order: 2, pv: [] },
      { move: 'B2', winrate: 0.2, order: 3, pv: [] },
      { move: 'A1', winrate: 0.1, order: 4, pv: [] },
      { move: 'F6', winrate: 0.05, order: 5, pv: [] }, // 第 6 个应被截掉
    ]
    const engine = framesEngine([frame(0, { currentPlayer: 'B', winrate: 0.5 }, candidates)])
    const result = await runAnalysis(engine, CTX_EMPTY, FULL, () => {}, () => {}, () => false)
    const top = result![0]!.topMoves
    expect(top).toHaveLength(5)
    expect(top[0]).toMatchObject({
      move: { color: 'B', point: { x: 4, y: 4 } }, // E5
      winrateFromBlack: 0.6,
      scoreLead: 1,
      pv: [
        { color: 'W', point: { x: 3, y: 5 } }, // D4（与候选手交替）
        { color: 'B', point: null }, // pass 保留
      ],
    })
    expect(top[1]!.winrateFromBlack).toBeCloseTo(0.4)
    expect(top[4]).toMatchObject({ move: { color: 'B', point: { x: 0, y: 8 } } }) // A1
  })

  it('帧乱序到达 → 按帧级 turnNumber 对齐', async () => {
    const engine = framesEngine([
      frame(2, { currentPlayer: 'B', winrate: 0.9, scoreLead: 0 }),
      frame(0, { currentPlayer: 'B', winrate: 0.3, scoreLead: 0 }),
      frame(1, { currentPlayer: 'W', winrate: 0.5, scoreLead: 0 }),
    ])
    const result = await runAnalysis(engine, CTX, FULL, () => {}, () => {}, () => false)
    expect(result![0]!.winrateFromBlackAfter).toBeCloseTo(0.3)
    expect(result![1]!.winrateFromBlackAfter).toBeCloseTo(0.5) // W 行棋 0.5 → 黑 0.5
    expect(result![2]!.winrateFromBlackAfter).toBeCloseTo(0.9)
  })

  it('pass 手：moves 映射 pass 字样、Move 保留 point null', async () => {
    const ctxP: AnalyzerContext = { size: 9, moves: [{ color: 'B', point: null }], rules: 'chinese', komi: 7.5 }
    const engine = framesEngine([
      frame(0, { currentPlayer: 'B', winrate: 0.5 }, [{ move: 'pass', winrate: 0.5, order: 0, pv: [] }]),
      frame(1, { currentPlayer: 'W', winrate: 0.5 }),
    ])
    const result = await runAnalysis(engine, ctxP, FULL, () => {}, () => {}, () => false)
    expect(engine.queryFrames.mock.calls[0]![0].moves).toEqual([['B', 'pass']])
    expect(result![1]!.move).toEqual({ color: 'B', point: null })
  })

  it('某局面帧缺失（引擎异常）→ 占位防御不中断', async () => {
    const engine = framesEngine([
      frame(0, { currentPlayer: 'B', winrate: 0.5 }),
      frame(2, { currentPlayer: 'B', winrate: 0.5 }),
    ])
    const result = await runAnalysis(engine, CTX, FULL, () => {}, () => {}, () => false)
    expect(result![1]).toMatchObject({ winrateFromBlackAfter: 0.5, scoreLead: 0, topMoves: [] })
    expect(result![2]!.winrateFromBlackAfter).toBeCloseTo(0.5)
  })
})

// ============ runAnalysis 多批并发 ============

describe('runAnalysis 多批并发', () => {
  function ctxWith(movesCount: number): AnalyzerContext {
    return {
      size: 9,
      moves: Array.from({ length: movesCount }, (_, i) => ({
        color: (i % 2 === 0 ? 'B' : 'W') as Color,
        point: { x: i % 9, y: Math.floor(i / 9) % 9 },
      })),
      rules: 'chinese',
      komi: 7.5,
    }
  }

  function framesFor(turns: number[], winrate: number): Array<Record<string, unknown>> {
    return turns.map((t) => frame(t, { currentPlayer: 'B', winrate, scoreLead: 0 }))
  }

  it('31 局面 → 4 批查询并发发出、按批序广播、跨批 Before 正确', async () => {
    const engine = { queryFrames: vi.fn() }
    engine.queryFrames.mockImplementation(async (payload: Record<string, unknown>) => {
      const first = (payload.analyzeTurns as number[])[0]!
      if (first === 0) {
        await sleep(20) // 第一批慢：其余批查询应已发出（并发）
        expect(engine.queryFrames).toHaveBeenCalledTimes(4)
        return framesFor(Array.from({ length: 8 }, (_, i) => i), 0.5)
      }
      await sleep(5)
      return framesFor(payload.analyzeTurns as number[], 0.8) // 后续批先完成
    })
    const batches: number[][] = []
    const progresses: Array<[number, number]> = []
    const result = await runAnalysis(engine, ctxWith(30), FULL, (d, t) => progresses.push([d, t]), (b) => batches.push(b.map((m) => m.moveNumber)), () => false)

    expect(engine.queryFrames).toHaveBeenCalledTimes(4)
    expect(batches).toEqual([
      Array.from({ length: 8 }, (_, i) => i),
      Array.from({ length: 8 }, (_, i) => i + 8),
      Array.from({ length: 8 }, (_, i) => i + 16),
      [24, 25, 26, 27, 28, 29, 30],
    ]) // 按批序广播（不按完成序）
    expect(progresses).toEqual([
      [8, 31],
      [16, 31],
      [24, 31],
      [31, 31],
    ])
    expect(result).toHaveLength(31)
    expect(result![8]!.winrateFromBlackBefore).toBeCloseTo(0.5) // 跨批：取前批末局面 After
    expect(result![8]!.winrateFromBlackAfter).toBeCloseTo(0.8) // 第二批先完成，仍按批序解析
    expect(result![30]!.winrateFromBlackBefore).toBeCloseTo(0.2) // After[29]（W 行棋视角归一化）
    expect(result![30]!.winrateFromBlackAfter).toBeCloseTo(0.8)
  })

  it('quick 档：31 局面 → 8 批并发，查询 maxVisits=100', async () => {
    const engine = { queryFrames: vi.fn() }
    engine.queryFrames.mockImplementation(async (payload: Record<string, unknown>) =>
      framesFor(payload.analyzeTurns as number[], 0.5),
    )
    const result = await runAnalysis(engine, ctxWith(30), QUICK, () => {}, () => {}, () => false)
    expect(engine.queryFrames).toHaveBeenCalledTimes(8)
    expect(engine.queryFrames.mock.calls[0]![0].maxVisits).toBe(100)
    expect(result).toHaveLength(31)
    expect(result![30]!.winrateFromBlackAfter).toBeCloseTo(0.5)
  })

  it('121 局面 → 4 批并发（31/31/31/28）', async () => {
    const engine = { queryFrames: vi.fn() }
    engine.queryFrames.mockImplementation(async (payload: Record<string, unknown>) =>
      framesFor(payload.analyzeTurns as number[], 0.5),
    )
    const batches: MoveAnalysis[][] = []
    const result = await runAnalysis(engine, ctxWith(120), FULL, () => {}, (b) => batches.push(b), () => false)
    expect(engine.queryFrames).toHaveBeenCalledTimes(4)
    expect(batches.map((b) => b.length)).toEqual([31, 31, 31, 28])
    expect(result).toHaveLength(121)
    expect(result![120]!.moveNumber).toBe(120)
    expect(result![120]!.winrateFromBlackBefore).toBeCloseTo(0.5)
  })
})

// ============ isStale 中止 ============

describe('isStale 中止', () => {
  it('查询在途时 isStale 置位 → 静默返回 null，无 onBatch/onProgress', async () => {
    let stale = false
    const engine = {
      queryFrames: vi.fn(async () => {
        stale = true
        return [frame(0, { currentPlayer: 'B', winrate: 0.5 })]
      }),
    }
    const onBatch = vi.fn()
    const onProgress = vi.fn()
    const result = await runAnalysis(engine, CTX_EMPTY, FULL, onProgress, onBatch, () => stale)
    expect(result).toBeNull()
    expect(onBatch).not.toHaveBeenCalled()
    expect(onProgress).not.toHaveBeenCalled()
  })

  it('提交前已 isStale → 不发查询直接 null', async () => {
    const engine = { queryFrames: vi.fn() }
    const result = await runAnalysis(engine, CTX_EMPTY, FULL, () => {}, () => {}, () => true)
    expect(result).toBeNull()
    expect(engine.queryFrames).not.toHaveBeenCalled()
  })

  it('前批完成后 isStale → 后续批不解析不广播', async () => {
    let stale = false
    const engine = { queryFrames: vi.fn() }
    engine.queryFrames.mockImplementation(async (payload: Record<string, unknown>) => {
      const first = (payload.analyzeTurns as number[])[0]!
      if (first === 0) {
        stale = true // 第一批完成后作废
        return framesFor30()
      }
      return [frame(30, { currentPlayer: 'B', winrate: 0.5 })]
    })
    const onBatch = vi.fn()
    const ctx: AnalyzerContext = {
      size: 9,
      moves: Array.from({ length: 30 }, (_, i) => ({
        color: (i % 2 === 0 ? 'B' : 'W') as Color,
        point: { x: i % 9, y: Math.floor(i / 9) % 9 },
      })),
      rules: 'chinese',
      komi: 7.5,
    }
    const result = await runAnalysis(engine, ctx, FULL, () => {}, onBatch, () => stale)
    expect(result).toBeNull()
    expect(onBatch).not.toHaveBeenCalled()
  })

  it('中止后晚到的 queryFrames reject 被观察（不产生 unhandledRejection）', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (r: unknown) => unhandled.push(r)
    process.on('unhandledRejection', onUnhandled)
    try {
      // 注意：不能用 vi.fn 包装——vitest 会拦截 mock 返回的 promise 挂上 handler，
      // 吞掉 unhandledRejection 事件，测试便无法观察到该缺陷
      const engine = {
        queryFrames: () =>
          new Promise<Record<string, unknown>[]>((_, reject) => {
            setTimeout(() => reject(new Error('晚到失败')), 10)
          }),
      }
      let stale = false
      const run = runAnalysis(engine, CTX_EMPTY, FULL, () => {}, () => {}, () => stale)
      stale = true // 查询已发出；链式解析在微任务中检测到作废 → 不再 await 在途 reject
      const result = await run
      expect(result).toBeNull()
      await sleep(30) // 晚到 reject 已触发
      expect(unhandled).toHaveLength(0)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})

/** 30 局面帧（t=0..29，黑行棋 0.5） */
function framesFor30(): Array<Record<string, unknown>> {
  return Array.from({ length: 30 }, (_, i) =>
    frame(i, { currentPlayer: 'B', winrate: 0.5, scoreLead: 0 }),
  )
}
