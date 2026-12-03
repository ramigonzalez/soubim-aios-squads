/**
 * Story 13.24 auto-advance: which item the panel opens after a review.
 */
import { describe, expect, it } from 'vitest'
import { nextPendingId } from '../../lib/items'
import { item } from '../project/fixtures'

const S1 = { id: 's1', title: 'Reunião 1', type: 'meeting' as const, occurred_at: '2026-02-06T10:00:00' }
const S2 = { id: 's2', title: 'Reunião 2', type: 'meeting' as const, occurred_at: '2026-02-07T10:00:00' }

describe('nextPendingId', () => {
  const a = item({ id: 'a', source: S1, review_status: 'pending' })
  const b = item({ id: 'b', source: S1, review_status: 'approved' })
  const c = item({ id: 'c', source: S2, review_status: 'pending' })
  const d = item({ id: 'd', source: S1, review_status: 'pending' })
  const e = item({ id: 'e', source: S1, review_status: 'rejected' })
  const items = [a, b, c, d, e]
  const order = ['a', 'b', 'c', 'd', 'e']

  it('picks the next pending item of the same source, in list order', () => {
    expect(nextPendingId(order, items, a)).toBe('d')
  })

  it('wraps to the start of the list', () => {
    expect(nextPendingId(order, items, d)).toBe('a')
  })

  it('skips the current item, other sources and reviewed items', () => {
    expect(nextPendingId(order, [{ ...a, review_status: 'approved' }, b, c, d, e], d)).toBeNull()
    expect(nextPendingId(order, items, c)).toBeNull()
  })

  it('follows the given order, not the items array', () => {
    const f = item({ id: 'f', source: S1, review_status: 'pending' })
    expect(nextPendingId(['a', 'f', 'd'], [...items, f], a)).toBe('f')
  })

  it('starts from the top when the current item is not in the list', () => {
    expect(nextPendingId(['b', 'd', 'a'], items, item({ id: 'x', source: S1, review_status: 'pending' }))).toBe('d')
  })

  it('ignores ids the page has not loaded', () => {
    expect(nextPendingId(['a', 'zz', 'd'], items, a)).toBe('d')
  })
})
