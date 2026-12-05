/**
 * Story 13.24 auto-advance: which item the panel opens after a review.
 * Story 13.29: why a milestone stays out of the public link.
 */
import { describe, expect, it } from 'vitest'
import { byMeetingMoment, nextPendingId, publicLinkExclusion } from '../../lib/items'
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

// Story 13.26
describe('byMeetingMoment', () => {
  const at = (id: string, timestamp: string | undefined, created_at = '2026-02-06T11:00:00') => item({ id, timestamp, created_at, source: S1 })

  it('orders by timestamp (HH:MM:SS, H:MM:SS or M:SS), earliest first', () => {
    const list = [at('c', '01:02:00'), at('a', '0:45'), at('b', '0:12:05')]
    expect([...list].sort(byMeetingMoment).map((i) => i.id)).toEqual(['a', 'b', 'c'])
  })

  it('puts items without a timestamp last, by created_at then id', () => {
    const list = [at('z', undefined), at('y', '', '2026-02-06T11:00:05'), at('x', 'n/a'), at('w', '00:00:10'), at('v', undefined)]
    expect([...list].sort(byMeetingMoment).map((i) => i.id)).toEqual(['w', 'v', 'x', 'z', 'y'])
  })

  it('breaks equal timestamps by created_at, then id', () => {
    const list = [at('b', '00:05:00'), at('a', '00:05:00'), at('c', '00:05:00', '2026-02-06T10:59:00')]
    expect([...list].sort(byMeetingMoment).map((i) => i.id)).toEqual(['c', 'a', 'b'])
  })

  it('ignores the milestone and review state', () => {
    const [first, second] = [at('a', '00:01:00'), at('b', '00:02:00')]
    const toggled = [{ ...second, is_milestone: true }, { ...first, review_status: 'rejected' as const }]
    expect(toggled.sort(byMeetingMoment).map((i) => i.id)).toEqual(['a', 'b'])
  })
})

describe('publicLinkExclusion', () => {
  const shared = { ...S1, visibility: 'shared' as const }
  const internal = { ...S1, visibility: 'internal' as const }

  it('is null for an approved item of a shared meeting', () => {
    expect(publicLinkExclusion(item({ source: shared, review_status: 'approved' }))).toBeNull()
  })

  it('treats a missing review status as approved', () => {
    expect(publicLinkExclusion(item({ source: shared, review_status: undefined }))).toBeNull()
  })

  it('flags an internal meeting (and a meeting without visibility, the default)', () => {
    expect(publicLinkExclusion(item({ source: internal }))).toBe('internal_meeting')
    expect(publicLinkExclusion(item({ source: S1 }))).toBe('internal_meeting')
  })

  it('flags a pending item of a shared meeting', () => {
    expect(publicLinkExclusion(item({ source: shared, review_status: 'pending' }))).toBe('pending')
  })

  it('names the meeting first when both block', () => {
    expect(publicLinkExclusion(item({ source: internal, review_status: 'pending' }))).toBe('internal_meeting')
  })

  it('flags an item without a meeting, even when pending', () => {
    expect(publicLinkExclusion(item({ source: null }))).toBe('no_meeting')
    expect(publicLinkExclusion(item({ source: null, review_status: 'pending' }))).toBe('no_meeting')
  })
})
