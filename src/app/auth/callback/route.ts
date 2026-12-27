import { cookies } from 'next/headers'
import type { NextRequest } from 'next/server'

import {
  linkProblemFromCode,
  RECOVERY_COOKIE,
  RECOVERY_COOKIE_MAX_AGE,
  RECOVERY_COOKIE_PATH,
  resolveCallbackPath,
} from '@/lib/auth/password-reset'
import { createClient } from '@/lib/supabase/server'

// Where the link in the password reset email lands. Supabase has already
// checked the link and sends the browser here with either a one-time
// `code` or an `error_code`.
export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams
  const code = params.get('code')
  if (!code) return backWithProblem(params.get('error_code'))

  const supabase = await createClient()
  const { data, error } = await supabase.auth.exchangeCodeForSession(code)
  if (error) return backWithProblem(error.code)

  // `redirectType` comes from the browser's own verifier cookie, not
  // from the URL.
  if ('redirectType' in data && data.redirectType === 'recovery') {
    const cookieStore = await cookies()
    cookieStore.set(RECOVERY_COOKIE, '1', {
      path: RECOVERY_COOKIE_PATH,
      maxAge: RECOVERY_COOKIE_MAX_AGE,
      sameSite: 'lax',
    })
  }
  return redirectTo(resolveCallbackPath(params.get('next')))
}

function backWithProblem(code: string | null | undefined) {
  return redirectTo(`/reset-password?error=${linkProblemFromCode(code)}`)
}

// The Location is relative because behind a reverse proxy the request
// URL can carry the container's own host. The Cache-Control for this
// route is in next.config.ts, which overrides any set here.
function redirectTo(path: string) {
  return new Response(null, { status: 307, headers: { Location: path } })
}
