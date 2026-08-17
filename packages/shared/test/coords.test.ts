import { describe, expect, it } from 'vitest'
import { pointToLabel, pointToSgf, sgfToPoint } from '../src/coords.js'

describe('sgfToPoint', () => {
  it('converts Q16 on 19x19 to x=15 y=3', () => {
    expect(sgfToPoint('Q16', 19)).toEqual({ x: 15, y: 3 })
  })

  it('converts corner A19 and T1', () => {
    expect(sgfToPoint('A19', 19)).toEqual({ x: 0, y: 0 })
    expect(sgfToPoint('T1', 19)).toEqual({ x: 18, y: 18 })
  })

  it('skips the letter I in column mapping', () => {
    expect(sgfToPoint('H10', 19)).toEqual({ x: 7, y: 9 })
    expect(sgfToPoint('J10', 19)).toEqual({ x: 8, y: 9 })
  })

  it('accepts lowercase letters', () => {
    expect(sgfToPoint('q16', 19)).toEqual({ x: 15, y: 3 })
    expect(sgfToPoint('d4', 19)).toEqual({ x: 3, y: 15 })
  })

  it('maps row numbers relative to board size', () => {
    expect(sgfToPoint('A9', 9)).toEqual({ x: 0, y: 0 })
    expect(sgfToPoint('A1', 9)).toEqual({ x: 0, y: 8 })
    expect(sgfToPoint('J1', 13)).toEqual({ x: 8, y: 12 })
  })

  it('throws RangeError for out-of-range coordinates', () => {
    expect(() => sgfToPoint('I16', 19)).toThrow(RangeError) // I is skipped
    expect(() => sgfToPoint('U16', 19)).toThrow(RangeError) // beyond T
    expect(() => sgfToPoint('A0', 19)).toThrow(RangeError) // below 1
    expect(() => sgfToPoint('A20', 19)).toThrow(RangeError) // above size
    expect(() => sgfToPoint('B10', 9)).toThrow(RangeError) // column beyond 9x9
    expect(() => sgfToPoint('Q16', 9)).toThrow(RangeError)
  })

  it('throws RangeError for malformed input', () => {
    expect(() => sgfToPoint('', 19)).toThrow(RangeError)
    expect(() => sgfToPoint('16', 19)).toThrow(RangeError)
    expect(() => sgfToPoint('Q', 19)).toThrow(RangeError)
    expect(() => sgfToPoint('Qx', 19)).toThrow(RangeError)
  })
})

describe('pointToSgf', () => {
  it('converts points back to SGF coordinates', () => {
    expect(pointToSgf({ x: 15, y: 3 }, 19)).toBe('Q16')
    expect(pointToSgf({ x: 0, y: 0 }, 19)).toBe('A19')
    expect(pointToSgf({ x: 18, y: 18 }, 19)).toBe('T1')
    expect(pointToSgf({ x: 8, y: 9 }, 19)).toBe('J10')
    expect(pointToSgf({ x: 7, y: 9 }, 19)).toBe('H10')
  })

  it('round-trips with sgfToPoint across the board', () => {
    for (let x = 0; x < 19; x++) {
      for (let y = 0; y < 19; y++) {
        const sgf = pointToSgf({ x, y }, 19)
        expect(sgfToPoint(sgf, 19)).toEqual({ x, y })
      }
    }
  })

  it('throws RangeError for points outside the board', () => {
    expect(() => pointToSgf({ x: -1, y: 0 }, 19)).toThrow(RangeError)
    expect(() => pointToSgf({ x: 19, y: 0 }, 19)).toThrow(RangeError)
    expect(() => pointToSgf({ x: 0, y: 19 }, 19)).toThrow(RangeError)
    expect(() => pointToSgf({ x: 9, y: 0 }, 9)).toThrow(RangeError)
    expect(() => pointToSgf({ x: 0, y: 9 }, 9)).toThrow(RangeError)
  })
})

describe('pointToLabel', () => {
  it('returns UI label with letter and 1-based row from top', () => {
    expect(pointToLabel({ x: 15, y: 3 }, 19)).toEqual({ h: 'Q', v: 16 })
    expect(pointToLabel({ x: 0, y: 0 }, 9)).toEqual({ h: 'A', v: 9 })
    expect(pointToLabel({ x: 8, y: 8 }, 9)).toEqual({ h: 'J', v: 1 })
  })

  it('throws RangeError for non-integer or out-of-range points', () => {
    expect(() => pointToLabel({ x: 0.5, y: 0 }, 19)).toThrow(RangeError)
    expect(() => pointToLabel({ x: 0, y: 1.5 }, 19)).toThrow(RangeError)
    expect(() => pointToLabel({ x: 19, y: 0 }, 19)).toThrow(RangeError)
  })
})
