import { describe, expect, it } from 'vitest'
import type { Move, MoveAnalysis } from '@jiebao/shared'
import { buildGamePrompt, buildMovePrompt, buildSystemPrompt } from '../prompt.js'

// ---------- 测试数据 ----------

function analysis(over: Partial<MoveAnalysis>): MoveAnalysis {
  return {
    moveNumber: 0,
    move: { color: 'B', point: { x: 15, y: 3 } },
    winrateFromBlackBefore: 0.5,
    winrateFromBlackAfter: 0.5,
    scoreLead: 0,
    topMoves: [],
    ...over,
  }
}

function top(move: Move, winrateFromBlack: number): MoveAnalysis['topMoves'][number] {
  return { move, winrateFromBlack, scoreLead: 0, pv: [] }
}

/** 全盘数据：0=初始局面（move 为 null），1-3 为实战手 */
function gameAnalyses(): MoveAnalysis[] {
  return [
    analysis({ moveNumber: 0, move: null }),
    analysis({
      moveNumber: 1,
      move: { color: 'B', point: { x: 15, y: 3 } }, // Q16
      winrateFromBlackBefore: 0.5,
      winrateFromBlackAfter: 0.556,
      scoreLead: 2.5,
      topMoves: [top({ color: 'B', point: { x: 16, y: 15 } }, 0.6)], // R4
    }),
    analysis({
      moveNumber: 2,
      move: { color: 'W', point: { x: 3, y: 15 } }, // D4
      winrateFromBlackBefore: 0.556,
      winrateFromBlackAfter: 0.45,
      scoreLead: -2.5,
      topMoves: [],
    }),
    analysis({
      moveNumber: 3,
      move: { color: 'B', point: null }, // pass
      winrateFromBlackBefore: 0.45,
      winrateFromBlackAfter: 0.45,
      scoreLead: 0,
      topMoves: [],
    }),
  ]
}

const GAME_INFO = { boardSize: 19, rules: 'chinese' as const, komi: 7.5, playerColor: 'B' as const }

// ---------- buildSystemPrompt ----------

describe('buildSystemPrompt（洁宝人设 + 反幻觉铁律）', () => {
  it('人设与受众逐字在场', () => {
    const p = buildSystemPrompt()
    expect(p).toContain('洁宝')
    expect(p).toContain('职业九段')
    expect(p).toContain('业余 5 级')
    expect(p).toContain('5 段')
  })

  it('讲解结构：先总评，再关键处，最后逐手点评', () => {
    expect(buildSystemPrompt()).toContain('先总评，再关键处，最后逐手点评')
  })

  it('反幻觉铁律逐字在场', () => {
    const p = buildSystemPrompt()
    expect(p).toContain('只依据喂入的棋谱与引擎数据讲解')
    expect(p).toContain('绝不编造')
    expect(p).toContain('只引用数据中出现的数字')
    expect(p).toContain('只论棋')
    expect(p).toContain('不评判棋手')
    expect(p).toContain('保持谦逊')
    expect(p).toContain('中文')
    expect(p).toContain('Markdown')
  })
})

// ---------- buildGamePrompt ----------

describe('buildGamePrompt（全盘）', () => {
  it('对局信息：大小/规则/贴目随规则区分单位（chinese 子 / japanese 目）/人类执子/点目结果文案', () => {
    const p = buildGamePrompt({ ...GAME_INFO, result: '黑胜 3.5 子', analyses: gameAnalyses() })
    expect(p).toContain('19 路')
    expect(p).toContain('中国规则')
    expect(p).toContain('贴 7.5 子')
    expect(p).not.toContain('贴 7.5 目')
    expect(p).toContain('人类执子：黑')
    expect(p).toContain('点目结果：黑胜 3.5 子')

    const pj = buildGamePrompt({
      ...GAME_INFO,
      rules: 'japanese',
      komi: 6.5,
      result: '黑胜 3.5 目',
      analyses: gameAnalyses(),
    })
    expect(pj).toContain('贴 6.5 目')
    expect(pj).not.toContain('贴 6.5 子')
  })

  it('无点目结果时不出现结果行', () => {
    const p = buildGamePrompt({ ...GAME_INFO, analyses: gameAnalyses() })
    expect(p).not.toContain('点目结果')
  })

  it('逐手数据：胜率四舍五入百分比、目差一位小数黑视角、坐标 pointToLabel、pass 为虚手', () => {
    const p = buildGamePrompt({ ...GAME_INFO, analyses: gameAnalyses() })
    expect(p).toContain('第 1 手（黑 Q16）：黑胜率 50% → 56%，黑好 2.5 目；KataGo 首选 R4（黑胜率 60%）')
    expect(p).toContain('第 2 手（白 D4）：黑胜率 56% → 45%，白好 2.5 目；无候选')
    expect(p).toContain('第 3 手（黑 虚手）：黑胜率 45% → 45%，均势；无候选')
  })

  it('初始局面（moveNumber 0）不列入逐手数据', () => {
    const p = buildGamePrompt({ ...GAME_INFO, analyses: gameAnalyses() })
    expect(p).not.toContain('第 0 手')
  })

  it('关键处：首选与本手不同且胜率差 ≥3% 才列出，数字全部来自数据', () => {
    const p = buildGamePrompt({ ...GAME_INFO, analyses: gameAnalyses() })
    expect(p).toContain('第 1 手：实战 Q16 后黑胜率 56%；KataGo 首选 R4（黑胜率 60%）')

    // 第 2 手无候选 → 不出现在关键处
    const lines = p.split('\n').filter((l) => l.startsWith('- 第 '))
    expect(lines.filter((l) => l.includes('D4'))).toHaveLength(1) // 仅逐手数据一行
  })

  it('只引用喂入数字：不在数据中的胜率不出现', () => {
    const p = buildGamePrompt({ ...GAME_INFO, analyses: gameAnalyses() })
    expect(p).not.toContain('51%')
    expect(p).not.toContain('58%')
    expect(p).toContain('50%') // 0.5 → 50%
    expect(p).toContain('56%') // 0.556 → 56%
  })

  it('要求 JSON 输出（summary/turningPoints/moveComments）且重申数字铁律', () => {
    const p = buildGamePrompt({ ...GAME_INFO, analyses: gameAnalyses() })
    expect(p).toContain('"summary"')
    expect(p).toContain('"turningPoints"')
    expect(p).toContain('"moveComments"')
    expect(p).toContain('{"moveNumber": 1, "reason":')
    expect(p).toContain('{"moveNumber": 1, "comment":')
    expect(p).toContain('以上数据以外的数字不得出现在讲解中')
  })
})

// ---------- buildMovePrompt ----------

describe('buildMovePrompt（本手）', () => {
  const moveInfo = {
    boardSize: 9,
    rules: 'chinese' as const,
    komi: 7.5,
    playerColor: 'W' as const,
    moveNumber: 5,
    move: { color: 'B', point: { x: 2, y: 2 } } as Move, // C7
    analysis: analysis({
      moveNumber: 5,
      move: { color: 'B', point: { x: 2, y: 2 } },
      winrateFromBlackBefore: 0.55,
      winrateFromBlackAfter: 0.45,
      scoreLead: 2.5,
      topMoves: [
        top({ color: 'B', point: { x: 3, y: 1 } }, 0.51), // D8
        top({ color: 'B', point: { x: 4, y: 2 } }, 0.5), // E7
      ],
    }),
    nextAnalyses: [
      analysis({ moveNumber: 6, move: { color: 'W', point: { x: 3, y: 5 } }, winrateFromBlackAfter: 0.48 }),
      analysis({ moveNumber: 7, move: { color: 'B', point: { x: 5, y: 2 } }, winrateFromBlackAfter: 0.5 }),
    ],
  }

  it('聚焦该手：前后胜率、AI 首选、变着候选', () => {
    const p = buildMovePrompt(moveInfo)
    expect(p).toContain('本手数据（第 5 手，黑 C7）')
    expect(p).toContain('落子前黑胜率 55%')
    expect(p).toContain('落子后黑胜率 45%')
    expect(p).toContain('黑好 2.5 目')
    expect(p).toContain('KataGo 首选：D8（黑胜率 51%）')
    expect(p).toContain('其他候选：E7（黑胜率 50%）')
  })

  it('后续走向：后几手数据与胜率（数字来自数据）', () => {
    const p = buildMovePrompt(moveInfo)
    expect(p).toContain('第 6 手（白 D4）：落子后黑胜率 48%')
    expect(p).toContain('第 7 手（黑 F7）：落子后黑胜率 50%')
    expect(p).not.toContain('49%')
  })

  it('要求 3-6 句自然语言纯文本输出', () => {
    const p = buildMovePrompt(moveInfo)
    expect(p).toContain('3-6 句')
    expect(p).toContain('纯文本')
    expect(p).toContain('以上数据以外的数字不得出现在讲解中')
  })

  it('无候选时标注无候选，无后续手时不出现后续走向', () => {
    const noTop = { ...moveInfo, analysis: analysis({ ...moveInfo.analysis, topMoves: [] }), nextAnalyses: [] }
    const p = buildMovePrompt(noTop)
    expect(p).toContain('无候选')
    expect(p).not.toContain('后续走向')
  })
})
