import { describe, expect, it } from 'vitest'
import { unstable_getResponseFromNextConfig } from 'next/experimental/testing/server'

import nextConfig from '../../../../next.config'

// next.config.ts marks every page `public, s-maxage=300`, and Next lets
// that win over a Cache-Control set by the route itself. So the rule that
// keeps these two out of shared caches has to live in the config: the
// callback answers with the session cookies, and the reset page shows the
// form or not depending on a cookie.
const cacheControl = async (path: string) =>
  (
    await unstable_getResponseFromNextConfig({
      url: `https://app.test${path}`,
      nextConfig,
    })
  ).headers.get('cache-control')

describe('Cache-Control of the password reset routes', () => {
  it.each([
    '/auth/callback?code=abc&next=/reset-password',
    '/reset-password',
    '/reset-password?error=expired',
  ])('keeps %s out of shared caches', async (path) => {
    expect(await cacheControl(path)).toBe('private, no-store')
  })

  it('leaves the public rule on the other pages', async () => {
    expect(await cacheControl('/login')).toContain('s-maxage=300')
  })
})
