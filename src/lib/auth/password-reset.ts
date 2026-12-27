import {
  isAuthSessionMissingError,
  type AuthError,
} from '@supabase/supabase-js'

// Same minimum as Settings > Password.
export const MIN_PASSWORD = 8

// Set by /auth/callback when the code came from a recovery email, and
// read by /reset-password before it shows the form. Settings asks for
// the current password before changing it; without this marker, any open
// session could skip that by typing /reset-password. It carries no
// secret, and the page clears it once the password is saved.
export const RECOVERY_COOKIE = 'password_recovery'
export const RECOVERY_COOKIE_PATH = '/reset-password'
export const RECOVERY_COOKIE_MAX_AGE = 15 * 60

const CALLBACK_FALLBACK = '/dashboard'
const CALLBACK_PATHS: readonly string[] = ['/reset-password', CALLBACK_FALLBACK]

// Where /auth/callback may send the browser. `next` arrives in a URL
// anyone can write, so it has to match a listed path exactly: comparing
// prefixes or parsing it would let `//evil.test` and its variants in.
export function resolveCallbackPath(next: string | null): string {
  return next !== null && CALLBACK_PATHS.includes(next)
    ? next
    : CALLBACK_FALLBACK
}

const LINK_PROBLEMS = ['expired', 'browser', 'invalid'] as const
export type LinkProblem = (typeof LINK_PROBLEMS)[number]

// Reads back the `error` that /auth/callback puts in the page's URL.
export function linkProblemFromParam(value: string | string[]): LinkProblem {
  return LINK_PROBLEMS.find((problem) => problem === value) ?? 'invalid'
}

export function linkProblemFromCode(
  code: string | null | undefined,
): LinkProblem {
  switch (code) {
    case 'otp_expired':
    case 'flow_state_expired':
    case 'flow_state_not_found':
      return 'expired'
    // The verifier lives in a cookie of the browser that asked for the
    // link, so another browser or device cannot finish the exchange.
    case 'pkce_code_verifier_not_found':
    case 'bad_code_verifier':
      return 'browser'
    default:
      return 'invalid'
  }
}

export function checkNewPassword(
  password: string,
  confirmation: string,
): 'tooShort' | 'mismatch' | null {
  if (password.length < MIN_PASSWORD) return 'tooShort'
  if (password !== confirmation) return 'mismatch'
  return null
}

export function updateProblem(
  error: AuthError,
): 'samePassword' | 'weakPassword' | 'sessionEnded' | 'unknown' {
  if (isAuthSessionMissingError(error)) return 'sessionEnded'
  if (error.code === 'same_password') return 'samePassword'
  if (error.code === 'weak_password') return 'weakPassword'
  return 'unknown'
}
