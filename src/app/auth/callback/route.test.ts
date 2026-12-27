import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

// The real Supabase client runs here. Only its two edges are replaced:
// the cookie jar Next provides and the network call to Supabase Auth.

type Written = { value: string; options: Record<string, unknown> }
let jar: Map<string, string>
let written: Map<string, Written>

vi.mock('next/headers', () => ({
  cookies: async () => ({
    getAll: () => [...jar].map(([name, value]) => ({ name, value })),
    set: (
      name: string,
      value: string,
      options: Record<string, unknown> = {},
    ) => {
      written.set(name, { value, options })
    },
  }),
}))

const { GET } = await import('./route')

const VERIFIER = 'sb-test-auth-token-code-verifier'
const SESSION = 'sb-test-auth-token'

const fetchMock = vi.fn<typeof fetch>()

function authReplies(status: number, body: unknown) {
  fetchMock.mockImplementation(
    async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: {
          'content-type': 'application/json',
          'x-supabase-api-version': '2024-01-01',
        },
      }),
  )
}

function authAcceptsTheCode() {
  authReplies(200, {
    access_token: 'access',
    refresh_token: 'refresh',
    token_type: 'bearer',
    expires_in: 3600,
    user: { id: 'user-1', email: 'ana@example.com' },
  })
}

// The browser client stores the verifier with the flow it belongs to:
// `<verifier>/recovery` for a password reset.
function browserAskedForTheLink(stored = 'verifier/recovery') {
  jar.set(VERIFIER, JSON.stringify(stored))
}

const visit = (query: string) =>
  GET(new NextRequest(`https://app.test/auth/callback${query}`))

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://test.supabase.co')
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon-key')
  vi.stubGlobal('fetch', fetchMock)
  jar = new Map()
  written = new Map()
  fetchMock.mockReset()
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('GET /auth/callback with a good code', () => {
  beforeEach(() => {
    browserAskedForTheLink()
    authAcceptsTheCode()
  })

  it('trades the code and the verifier for a session', async () => {
    await visit('?code=abc&next=/reset-password')

    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toBe(
      'https://test.supabase.co/auth/v1/token?grant_type=pkce',
    )
    expect(JSON.parse(String(init?.body))).toEqual({
      auth_code: 'abc',
      code_verifier: 'verifier',
    })
    expect(written.get(SESSION)?.value).toBeTruthy()
  })

  it('redirects to the reset page with a relative Location', async () => {
    // Behind EasyPanel's proxy the request URL can carry the container's
    // own host, so an absolute Location could point at it.
    const res = await visit('?code=abc&next=/reset-password')

    expect(res.status).toBe(307)
    expect(res.headers.get('location')).toBe('/reset-password')
  })

  it('opens the reset page for a short while', async () => {
    await visit('?code=abc&next=/reset-password')

    expect(written.get('password_recovery')).toMatchObject({
      value: '1',
      options: { path: '/reset-password', sameSite: 'lax', maxAge: 900 },
    })
  })

  it('does not open the reset page for a code from another flow', async () => {
    browserAskedForTheLink('verifier')

    await visit('?code=abc&next=/reset-password')

    expect(written.has('password_recovery')).toBe(false)
  })

  it.each([
    'https://evil.test',
    '//evil.test',
    '/%5Cevil.test',
    '%2F%2Fevil.test',
  ])('does not follow next=%s off the site', async (next) => {
    const res = await visit(`?code=abc&next=${next}`)

    expect(res.headers.get('location')).toBe('/dashboard')
  })
})

describe('GET /auth/callback with a bad link', () => {
  it('says the link expired when Supabase sends that error back', async () => {
    const res = await visit(
      '?next=/reset-password&error=access_denied&error_code=otp_expired' +
        '&error_description=Email+link+is+invalid+or+has+expired',
    )

    expect(res.headers.get('location')).toBe('/reset-password?error=expired')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('says the link expired when the code was already used', async () => {
    browserAskedForTheLink()
    authReplies(404, {
      code: 'flow_state_not_found',
      message: 'invalid flow state, no valid flow state found',
    })

    const res = await visit('?code=used&next=/reset-password')

    expect(res.headers.get('location')).toBe('/reset-password?error=expired')
    expect(written.get(SESSION)?.value ?? '').toBe('')
    expect(written.has('password_recovery')).toBe(false)
  })

  it('says so when this browser did not ask for the link', async () => {
    const res = await visit('?code=abc&next=/reset-password')

    expect(res.headers.get('location')).toBe('/reset-password?error=browser')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('calls an unknown code invalid', async () => {
    browserAskedForTheLink()
    authReplies(400, { code: 'validation_failed', message: 'bad code' })

    const res = await visit('?code=nonsense&next=/reset-password')

    expect(res.headers.get('location')).toBe('/reset-password?error=invalid')
  })

  it('calls a link with no code invalid', async () => {
    const res = await visit('?next=/reset-password')

    expect(res.headers.get('location')).toBe('/reset-password?error=invalid')
  })
})
