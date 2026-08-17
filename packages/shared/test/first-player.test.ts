import { describe, expect, it } from 'vitest'
import { firstPlayerFor } from '../src/rules.js'

describe('firstPlayerFor（先手方派生）', () => {
  it('执黑无摆子 → 黑先（人类先手）', () => {
    expect(firstPlayerFor('B', 0)).toBe('B')
  })

  it('执白无摆子 → 黑先（洁宝先落一子）', () => {
    expect(firstPlayerFor('W', 0)).toBe('B')
  })

  it('让子局（执黑+摆子）→ 白先（洁宝先行）', () => {
    expect(firstPlayerFor('B', 2)).toBe('W')
  })

  it('自由摆子+执白 → 黑先（洁宝先行）', () => {
    expect(firstPlayerFor('W', 2)).toBe('B')
  })
})
