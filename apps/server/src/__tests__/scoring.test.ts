import { describe, expect, it, vi } from 'vitest'
import { Board } from '@jiebao/shared'
import type { Color, Point, ScoringResult } from '@jiebao/shared'
import type { ScoringContext } from '../game/scoring.js'
import {
  applyDeadAndCompute,
  computeScoring,
  resultFromEngineResponse,
  withDeadToggled,
} from '../game/scoring.js'

// ---------- 假引擎响应（手造 ownership，不依赖真实进程） ----------

/** rootInfo 片段：scoreLead 为"轮到行棋方"视角，ownership 为 size² 数组 */
function scoringResp(over: { scoreLead: number; ownership?: number[] | null }): Record<string, unknown> {
  const rootInfo: Record<string, unknown> = { scoreLead: over.scoreLead }
  if (over.ownership != null) rootInfo.ownership = over.ownership
  return { rootInfo }
}

/** 9×9 均势定型局面：白占左上 3×3（眼 (1,1)），黑占右下 3×3（眼 (7,7)）；ownership 对应区域 ±1 */
function evenPosition(moves: ScoringContext['moves'] = [{ color: 'W', point: null }]): {
  ctx: ScoringContext
  ownership: number[]
} {
  const stones: Array<{ color: Color; point: Point }> = []
  for (let y = 0; y < 3; y++) {
    for (let x = 0; x < 3; x++) {
      if (x === 1 && y === 1) continue
      stones.push({ color: 'W', point: { x, y } })
    }
  }
  for (let y = 6; y < 9; y++) {
    for (let x = 6; x < 9; x++) {
      if (x === 7 && y === 7) continue
      stones.push({ color: 'B', point: { x, y } })
    }
  }
  const ownership = new Array<number>(81).fill(0)
  for (let y = 0; y < 3; y++) for (let x = 0; x < 3; x++) ownership[y * 9 + x] = -1
  for (let y = 6; y < 9; y++) for (let x = 6; x < 9; x++) ownership[y * 9 + x] = 1
  return {
    ctx: {
      size: 9,
      moves,
      rules: 'chinese',
      komi: 7.5,
      captures: { B: 0, W: 0 },
      initialStones: stones,
    },
    ownership,
  }
}

/** 9×9 黑大胜局面：黑围中腹 3×3 环（白一子被困 (4,4)），ownership 全 +1 */
function deadStoneCtx(): { ctx: ScoringContext; ownership: number[] } {
  const stones: Array<{ color: Color; point: Point }> = []
  for (let y = 3; y <= 5; y++) {
    for (let x = 3; x <= 5; x++) {
      if (x === 4 && y === 4) continue
      stones.push({ color: 'B', point: { x, y } })
    }
  }
  stones.push({ color: 'W', point: { x: 4, y: 4 } })
  return {
    ctx: {
      size: 9,
      moves: [{ color: 'B', point: null }], // 黑 pass → 轮到白（自评视角）
      rules: 'chinese',
      komi: 7.5,
      captures: { B: 0, W: 0 },
      initialStones: stones,
    },
    ownership: new Array<number>(81).fill(1),
  }
}

// ============ resultFromEngineResponse ============

describe('resultFromEngineResponse', () => {
  it('手造 ownership → 中日结果与手算一致（白胜 7.5）', () => {
    const { ctx, ownership } = evenPosition()
    const result = resultFromEngineResponse(scoringResp({ scoreLead: -7.5, ownership }), ctx, [])
    // 中国数子：黑 8 子 + 眼 1 = 9；白 8 + 1 = 9；9 − 9 − 7.5 = −7.5
    expect(result.chinese).toMatchObject({ black: 9, white: 9, result: '白胜 7.5 子' })
    // 日本数目：双方各 1 目空
    expect(result.japanese).toMatchObject({ black: 1, white: 1, result: '白胜 7.5 目' })
    expect(result.ownership).toBeInstanceOf(Float32Array)
    expect(result.ownership.length).toBe(81)
    expect(result.ownership[7 * 9 + 7]).toBeCloseTo(1)
    expect(result.ownership[0]).toBeCloseTo(-1)
    expect(result.dead).toEqual([])
  })

  it('符号方向（转交第 4 条）：自评是"轮到行棋方"视角 → 归一化黑视角', () => {
    // 局面黑视角差 = −7.5。最后一手是黑（轮到白）：白视角自评应为 +7.5 → 归一化后 −7.5
    const { ctx, ownership } = evenPosition([
      { color: 'W', point: null },
      { color: 'B', point: null },
    ])
    const result = resultFromEngineResponse(scoringResp({ scoreLead: 7.5, ownership }), ctx, [])
    expect(result.engineScoreLead).toBe(-7.5)
    expect(result.chinese.black - result.chinese.white - result.chinese.komi).toBe(-7.5)
    expect(result.discrepancy).toBe(false) // 方向一致 → 无差异
  })

  it('符号方向：最后一手是白（轮到黑）时自评原样为黑视角', () => {
    const { ctx, ownership } = evenPosition()
    const result = resultFromEngineResponse(scoringResp({ scoreLead: -7.5, ownership }), ctx, [])
    expect(result.engineScoreLead).toBe(-7.5)
    expect(result.chinese.black - result.chinese.white - result.chinese.komi).toBe(-7.5)
    expect(result.discrepancy).toBe(false)
  })

  it('discrepancy 阈值：|差| > 3.5 → true，= 3.5 → false（M8 放宽防引擎自评随机性）', () => {
    const { ctx, ownership } = evenPosition()
    const over = (lead: number) =>
      resultFromEngineResponse(scoringResp({ scoreLead: lead, ownership }), ctx, [])

    expect(over(-7.5).discrepancy).toBe(false) // 差 0
    expect(over(-4.5).discrepancy).toBe(false) // 差 3.0
    expect(over(-4.0).discrepancy).toBe(false) // 差恰好 3.5
    expect(over(-3.99).discrepancy).toBe(true) // 差 3.51
    expect(over(0).discrepancy).toBe(true) // 差 7.5
    expect(over(0).engineScoreLead).toBe(0)
  })

  it('双活/中立：|ownership| < 0.05 视为中立（回归确认）', () => {
    const { ctx } = evenPosition()
    const ownership = new Array<number>(81).fill(0.03)
    const result = resultFromEngineResponse(scoringResp({ scoreLead: -7.5, ownership }), ctx, [])
    // 中立点不计地：黑 8 子、白 8 子 → 白胜 7.5
    expect(result.chinese).toMatchObject({ black: 8, white: 8, result: '白胜 7.5 子' })
    expect(result.japanese).toMatchObject({ black: 0, white: 0, result: '白胜 7.5 目' })
    expect(result.ownership[0]).toBeCloseTo(0.03)
  })

  it('缺 ownership / 缺 rootInfo → 全 0 防御不崩', () => {
    const { ctx } = evenPosition()
    const noOwnership = resultFromEngineResponse(scoringResp({ scoreLead: 0, ownership: null }), ctx, [])
    expect(noOwnership.ownership).toBeInstanceOf(Float32Array)
    expect(noOwnership.ownership.every((v) => v === 0)).toBe(true)
    expect(noOwnership.engineScoreLead).toBe(0)
    expect(noOwnership.chinese.result).toBe('白胜 7.5 子') // 仅数子：8 对 8

    const noRoot = resultFromEngineResponse({}, ctx, [])
    expect(noRoot.ownership.length).toBe(81)
    expect(noRoot.engineScoreLead).toBe(0)
  })
})

// ============ withDeadToggled ============

describe('withDeadToggled', () => {
  const board = Board.fromStones(9, [
    { color: 'B', point: { x: 1, y: 1 } },
    { color: 'B', point: { x: 2, y: 2 } },
  ])

  it('不在 dead → 加入（新数组，原数组不变）', () => {
    const original: Point[] = [{ x: 1, y: 1 }]
    const next = withDeadToggled(original, { x: 2, y: 2 }, board)
    expect(next).toEqual([
      { x: 1, y: 1 },
      { x: 2, y: 2 },
    ])
    expect(original).toHaveLength(1)
  })

  it('在 dead → 移除', () => {
    const next = withDeadToggled(
      [
        { x: 1, y: 1 },
        { x: 2, y: 2 },
      ],
      { x: 1, y: 1 },
      board,
    )
    expect(next).toEqual([{ x: 2, y: 2 }])
  })

  it('空点 → null（忽略）', () => {
    expect(withDeadToggled([], { x: 5, y: 5 }, board)).toBeNull()
  })
})

// ============ applyDeadAndCompute ============

describe('applyDeadAndCompute', () => {
  it('标记死子 → 纯函数重算（不再调引擎）；再 toggle → 恢复', () => {
    const { ctx, ownership } = deadStoneCtx()
    // 黑视角差：黑 8 子 + 72 空 = 80，白 1 → 80 − 1 − 7.5 = 71.5；白视角自评 −71.5 → 归一化 +71.5
    const prev = resultFromEngineResponse(scoringResp({ scoreLead: -71.5, ownership }), ctx, [])
    expect(prev.chinese).toMatchObject({ black: 80, white: 1 })

    const marked = applyDeadAndCompute(prev, ctx, { x: 4, y: 4 })!
    expect(marked.dead).toEqual([{ x: 4, y: 4 }])
    // 白死子腾空点归黑：黑 81、白 0
    expect(marked.chinese).toMatchObject({ black: 81, white: 0, result: '黑胜 73.5 子' })
    expect(marked.engineScoreLead).toBe(71.5) // 自评不变
    expect(marked.discrepancy).toBe(false) // |71.5 − 73.5| = 2 ≤ 3.5
    expect(marked.ownership).toBe(prev.ownership) // ownership 复用，不重算

    const restored = applyDeadAndCompute(marked, ctx, { x: 4, y: 4 })!
    expect(restored.dead).toEqual([])
    expect(restored.chinese).toMatchObject({ black: 80, white: 1 })
    expect(prev.dead).toEqual([]) // 原快照未被修改
  })

  it('空点 → null（无重算）', () => {
    const { ctx, ownership } = deadStoneCtx()
    const prev = resultFromEngineResponse(scoringResp({ scoreLead: -71.5, ownership }), ctx, [])
    expect(applyDeadAndCompute(prev, ctx, { x: 0, y: 0 })).toBeNull()
    expect(applyDeadAndCompute(prev, ctx, { x: 4, y: 4 })).not.toBeNull()
  })
})

// ============ computeScoring ============

describe('computeScoring', () => {
  it('构造查询（moves 含最新一手 → sgf/pass 归一化）并返回结果', async () => {
    const query = vi.fn(
      async (_payload: Record<string, unknown>, _timeoutMs?: number) =>
        scoringResp({
          scoreLead: -5.5,
          ownership: new Array<number>(81).fill(0),
        }) as Record<string, unknown>,
    )
    const ctx: ScoringContext = {
      size: 9,
      moves: [
        { color: 'B', point: { x: 0, y: 0 } },
        { color: 'W', point: null },
      ],
      rules: 'japanese',
      komi: 6.5,
      captures: { B: 2, W: 0 },
    }
    const result = await computeScoring({ query }, ctx)
    const payload = query.mock.calls[0]![0]
    expect(payload).toMatchObject({
      boardXSize: 9,
      boardYSize: 9,
      rules: 'japanese',
      komi: 6.5,
      analyzeTurns: [2],
      maxVisits: 500,
      includeOwnership: true,
      analysisPVLen: 1,
    })
    expect(payload.moves).toEqual([
      ['B', 'A9'],
      ['W', 'pass'],
    ])
    expect(payload.initialStones).toBeUndefined()
    // 最后一手白 → 轮到黑：自评 −5.5 原样黑视角；局面 黑1 白0 −6.5 = −5.5 一致
    expect(result.engineScoreLead).toBe(-5.5)
    expect(result.chinese.result).toBe('白胜 5.5 子')
    expect(result.discrepancy).toBe(false)
    expect(result.dead).toEqual([])
  })

  it('让子局传 initialStones + initialPlayer（komi 不被改写）', async () => {
    const query = vi.fn(
      async (_payload: Record<string, unknown>, _timeoutMs?: number) =>
        scoringResp({
          scoreLead: -7.5,
          ownership: new Array<number>(81).fill(0),
        }) as Record<string, unknown>,
    )
    const ctx: ScoringContext = {
      size: 9,
      moves: [{ color: 'W', point: null }],
      rules: 'chinese',
      komi: 7.5,
      captures: { B: 0, W: 0 },
      initialStones: [
        { color: 'B', point: { x: 6, y: 2 } },
        { color: 'B', point: { x: 2, y: 6 } },
      ],
      firstPlayer: 'W',
    }
    await computeScoring({ query }, ctx)
    const payload = query.mock.calls[0]![0]
    expect(payload.initialStones).toEqual([
      ['B', 'G7'],
      ['B', 'C3'],
    ])
    expect(payload.initialPlayer).toBe('W')
    expect(payload.komi).toBe(7.5) // 不按对弈查询覆写 0.5/让子贴补（保持与自算口径一致）
    expect(payload.whiteHandicapBonus).toBeUndefined()
  })

  it('引擎拒绝 → 原样抛错（由调用方处理）', async () => {
    const query = vi.fn(async (_payload: Record<string, unknown>, _timeoutMs?: number) => {
      throw new Error('引擎不可用')
    })
    const ctx: ScoringContext = {
      size: 9,
      moves: [],
      rules: 'chinese',
      komi: 7.5,
      captures: { B: 0, W: 0 },
    }
    await expect(computeScoring({ query }, ctx)).rejects.toThrow('引擎不可用')
  })
})
