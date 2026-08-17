import type { Point } from './types.js'

const LETTERS = 'ABCDEFGHJKLMNOPQRST' // 19 个字母，跳过 I

/** SGF 列字母 → x 索引（A-H 为 0-7，J-T 为 8-18），非法返回 -1 */
function columnToX(letter: string): number {
  if (letter.length !== 1) return -1
  const code = letter.toUpperCase().charCodeAt(0)
  if (code >= 65 && code <= 72) return code - 65 // A-H
  if (code >= 74 && code <= 84) return code - 66 // J-T（跳过 I=73）
  return -1
}

/**
 * SGF 坐标字符串 → Point（小写兼容；A-T 跳过 I；行号 size..1 对应 y 0..size-1）
 * 非法坐标抛出 RangeError
 */
export function sgfToPoint(sgf: string, size: number): Point {
  const m = /^([A-Za-z])([0-9]+)$/.exec(sgf)
  if (!m) throw new RangeError(`非法 SGF 坐标: "${sgf}"`)
  const x = columnToX(m[1]!)
  const row = Number(m[2])
  const y = size - row
  if (x < 0 || x >= size) throw new RangeError(`SGF 坐标越界: "${sgf}"`)
  if (row < 1 || row > size || y < 0 || y >= size) {
    throw new RangeError(`SGF 坐标越界: "${sgf}"`)
  }
  return { x, y }
}

/** Point → SGF 坐标字符串，越界抛出 RangeError */
export function pointToSgf(p: Point, size: number): string {
  if (!Number.isInteger(p.x) || !Number.isInteger(p.y)) {
    throw new RangeError(`非法坐标: (${p.x}, ${p.y})`)
  }
  if (p.x < 0 || p.x >= size || p.y < 0 || p.y >= size) {
    throw new RangeError(`坐标越界: (${p.x}, ${p.y})，棋盘大小 ${size}`)
  }
  return LETTERS[p.x]! + String(size - p.y)
}

/** UI 标注：{h: 列字母, v: 自上而下的 1 起行号} */
export function pointToLabel(p: Point, size: number): { h: string; v: number } {
  if (!Number.isInteger(p.x) || !Number.isInteger(p.y)) {
    throw new RangeError(`非法坐标: (${p.x}, ${p.y})`)
  }
  if (p.x < 0 || p.x >= size || p.y < 0 || p.y >= size) {
    throw new RangeError(`坐标越界: (${p.x}, ${p.y})，棋盘大小 ${size}`)
  }
  return { h: LETTERS[p.x]!, v: size - p.y }
}
