import { describe, expect, it } from 'vitest'
import { DIFFICULTIES } from '../src/protocol.js'
import type { ClientMessage, ServerMessage } from '../src/protocol.js'
import type { MoveAnalysis } from '../src/game-tree.js'

describe('DIFFICULTIES 难度档位', () => {
  it('覆盖四档非 custom 难度且包含 label 与 maxVisits', () => {
    expect(Object.keys(DIFFICULTIES)).toEqual(['beginner', 'amateur', 'pro', 'strongest'])
    for (const key of Object.keys(DIFFICULTIES) as Array<keyof typeof DIFFICULTIES>) {
      expect(DIFFICULTIES[key].label).toBeTruthy()
      expect(DIFFICULTIES[key].maxVisits).toBeGreaterThan(0)
    }
  })

  it('maxVisits 随档位递增', () => {
    const visits = Object.values(DIFFICULTIES).map((d) => d.maxVisits)
    expect(visits).toEqual([...visits].sort((a, b) => a - b))
    expect(DIFFICULTIES.strongest.maxVisits).toBe(150)
    // 入门乱战档：2 是 KataGo 1.17.2 实测最低可用值（1 visit 返回空 moveInfos）
    expect(DIFFICULTIES.beginner.maxVisits).toBe(2)
  })
})

// M8 协议扩展：类型级断言（编译即验证，缺字段/多余字段为类型错误）
describe('M8 协议扩展（review.request mode / review.comments / MoveAnalysis.move 可空）', () => {
  it('review.request 可选 mode（缺省 full，旧实现兼容）', () => {
    const quick: ClientMessage = { type: 'review.request', mode: 'quick' }
    const full: ClientMessage = { type: 'review.request', mode: 'full' }
    const legacy: ClientMessage = { type: 'review.request' }
    expect([quick, full, legacy]).toHaveLength(3)
  })

  it('review.comments 补发消息（moveComments 键为手数）', () => {
    const msg: ServerMessage = { type: 'review.comments', moveComments: { 1: '好手', 7: '缓手' } }
    expect(msg.moveComments[1]).toBe('好手')
  })

  it('MoveAnalysis.move 可为 null（moveNumber=0 初始局面）', () => {
    const ma: MoveAnalysis = {
      moveNumber: 0,
      move: null,
      winrateFromBlackBefore: 0.5,
      winrateFromBlackAfter: 0.5,
      scoreLead: 0,
      topMoves: [],
    }
    expect(ma.move).toBeNull()
  })
})
