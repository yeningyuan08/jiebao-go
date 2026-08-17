export type Color = 'B' | 'W'

/** 0 起索引，左上角为原点，x 向右 y 向下 */
export type Point = { x: number; y: number }

/** point 为 null 表示 pass */
export type Move = { color: Color; point: Point | null }

export type Phase = 'setup' | 'playing' | 'scoring' | 'review'

export type Difficulty = 'beginner' | 'amateur' | 'pro' | 'strongest' | 'custom'

export type Ruleset = 'chinese' | 'japanese'

export interface GameConfig {
  boardSize: 9 | 13 | 19
  komi: number
  rules: Ruleset
  /** 人类执子颜色 */
  playerColor: Color
  engineLevel: Difficulty
  /** 让子/摆子 */
  initialStones: Array<{ color: Color; point: Point }>
  /** 首手方：服务端按执子+摆子派生（无摆子黑先；摆子局对手先行），客户端所传值被覆盖 */
  firstPlayer: Color
}
