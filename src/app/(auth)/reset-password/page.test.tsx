import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextIntlClientProvider } from 'next-intl'
import { renderToStaticMarkup } from 'react-dom/server'

import messages from '../../../../messages/en.json'

let jar: Set<string>

vi.mock('next/headers', () => ({
  cookies: async () => ({ has: (name: string) => jar.has(name) }),
}))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({}) }))
// Next turns a static .png import into this shape; Vite gives a string.
vi.mock('../../../../public/gama-energia-icon.png', () => ({
  default: { src: '/gama-energia-icon.png', width: 48, height: 48 },
}))

const { default: ResetPasswordPage } = await import('./page')

const t = messages.ResetPassword

async function render(params: Record<string, string | string[]> = {}) {
  const page = await ResetPasswordPage({
    searchParams: Promise.resolve(params),
  })
  // Apostrophes come out of React escaped.
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={messages}>
      {page}
    </NextIntlClientProvider>,
  ).replaceAll('&#x27;', "'")
}

beforeEach(() => {
  jar = new Set()
})

describe('/reset-password', () => {
  it('asks for the new password twice after a recovery link', async () => {
    jar.add('password_recovery')

    const html = await render()

    expect(html).toContain(t.newPassword)
    expect(html).toContain(t.confirmPassword)
    expect(html.match(/type="password"/g)).toHaveLength(2)
  })

  it('shows no form to someone who did not come from a link', async () => {
    const html = await render()

    expect(html).not.toContain('<form')
    expect(html).toContain(t.problemExpired)
  })

  it.each([
    ['expired', t.problemExpired],
    ['browser', t.problemBrowser],
    ['invalid', t.problemInvalid],
    ['anything-else', t.problemInvalid],
    [['expired', 'browser'], t.problemInvalid],
  ])('explains error=%s and offers a new link', async (error, text) => {
    jar.add('password_recovery')

    const html = await render({ error })

    expect(html).not.toContain('<form')
    expect(html).toContain(text)
    expect(html).toContain('href="/forgot-password"')
  })
})
