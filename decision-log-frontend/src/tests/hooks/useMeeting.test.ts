/**
 * Story 13.22: the recording URL. S3 returns a presigned absolute URL, local storage a
 * signed path under /api that the API origin serves.
 */
import { describe, expect, it, vi } from 'vitest'
import { recordingSrc } from '../../hooks/useMeeting'

vi.mock('../../services/api', () => ({ default: { defaults: { baseURL: 'https://api.promem.test/api' } } }))

describe('recordingSrc', () => {
  it('uses an absolute presigned URL as is', () => {
    const url = 'https://promem-recordings.s3.sa-east-1.amazonaws.com/rec/s1.mp4?X-Amz-Signature=abc'
    expect(recordingSrc({ type: 'file', url })).toBe(url)
  })

  it('accepts http and any letter case', () => {
    expect(recordingSrc({ type: 'file', url: 'HTTP://minio.local/rec/s1.mp4' })).toBe('HTTP://minio.local/rec/s1.mp4')
  })

  it('prefixes the API origin to a relative signed path', () => {
    expect(recordingSrc({ type: 'file', url: '/api/sources/s1/recording?expires=1&sig=x' })).toBe(
      'https://api.promem.test/api/sources/s1/recording?expires=1&sig=x',
    )
  })

  it('leaves external links alone', () => {
    expect(recordingSrc({ type: 'external', url: 'https://fathom.video/share/abc' })).toBe('https://fathom.video/share/abc')
  })
})
