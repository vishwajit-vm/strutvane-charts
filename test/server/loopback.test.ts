/** `isLocalRequest`: a request forwarded by a reverse proxy on this computer is never local. */
import { describe, expect, test } from 'vitest'
import { isLocalRequest } from '../../src/server/loopback.ts'

describe('isLocalRequest', () => {
  const url = 'http://localhost:3000/api/_charts/manifest'

  test('a loopback request with no proxy header is local', () => {
    expect(isLocalRequest(new Request(url), '127.0.0.1')).toBe(true)
  })

  test.each([
    ['forwarded', 'for=203.0.113.9'],
    ['x-forwarded-for', '203.0.113.9'],
    ['x-real-ip', '203.0.113.9'],
  ])('a request carrying %s is not local, even from a loopback peer', (name, value) => {
    expect(isLocalRequest(new Request(url, { headers: { [name]: value } }), '127.0.0.1')).toBe(
      false,
    )
  })
})
