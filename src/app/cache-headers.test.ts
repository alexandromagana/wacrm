import { readdirSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'
import { unstable_getResponseFromNextConfig } from 'next/experimental/testing/server'

import nextConfig from '../../next.config'

// The proxy refreshes the session on any page, so a signed-in response can
// carry the new auth cookie. A `Cache-Control` from next.config.ts beats the
// one the page sets, which leaves the config as the place to keep these
// responses out of shared caches.
const cacheControl = async (path: string) =>
  (
    await unstable_getResponseFromNextConfig({
      url: `https://app.test${path}`,
      nextConfig,
    })
  ).headers.get('cache-control')

// Read from disk so a new dashboard section fails here until it is listed.
const dashboardSections = readdirSync(
  join(import.meta.dirname, '(dashboard)'),
  { withFileTypes: true },
)
  .filter((entry) => entry.isDirectory())
  .map((entry) => `/${entry.name}`)

describe('Cache-Control of the pages', () => {
  it('finds the dashboard sections', () => {
    expect(dashboardSections).toContain('/dashboard')
    expect(dashboardSections).toContain('/quotes')
  })

  it.each([
    '/',
    ...dashboardSections,
    '/inbox?c=123',
    '/broadcasts/abc',
    '/automations/abc/edit',
    '/join/some-token',
  ])('keeps %s out of shared caches', async (path) => {
    expect(await cacheControl(path)).toBe('private, no-store')
  })

  it.each([
    '/login',
    '/signup',
    '/forgot-password',
    '/icons/icon-192.png',
    // Same prefix as a private section, but not under it.
    '/inbox-doodle.svg',
  ])('leaves %s on the public rule', async (path) => {
    expect(await cacheControl(path)).toBe(
      'public, max-age=0, s-maxage=300, stale-while-revalidate=86400',
    )
  })

  it('never lets the service worker be cached', async () => {
    expect(await cacheControl('/sw.js')).toBe(
      'no-cache, no-store, must-revalidate',
    )
  })
})
