import { describe, expect, it } from 'vitest'
import {
  AuthApiError,
  AuthSessionMissingError,
  AuthWeakPasswordError,
} from '@supabase/supabase-js'

import {
  checkNewPassword,
  linkProblemFromCode,
  resolveCallbackPath,
  updateProblem,
} from './password-reset'

describe('resolveCallbackPath', () => {
  it('lets the reset page through', () => {
    expect(resolveCallbackPath('/reset-password')).toBe('/reset-password')
  })

  it.each([
    ['nothing', null],
    ['an empty value', ''],
    ['another site', 'https://evil.test'],
    ['a protocol-relative URL', '//evil.test'],
    ['a backslash URL browsers read as //', '/\\evil.test'],
    ['an allowed path used as a hostname prefix', '//reset-password.evil.test'],
    ['userinfo that hides the host', 'https://app.test@evil.test/reset-password'],
    ['a script URL', 'javascript:alert(1)'],
    ['a path that climbs out of an allowed one', '/reset-password/../../evil'],
    ['an allowed path with a line break in it', '/reset-password\r\nX-Evil: 1'],
    ['an internal path that is not on the list', '/api/account/members'],
  ])('sends %s to the dashboard', (_what, next) => {
    expect(resolveCallbackPath(next)).toBe('/dashboard')
  })
})

describe('linkProblemFromCode', () => {
  it.each(['otp_expired', 'flow_state_expired', 'flow_state_not_found'])(
    'reads %s as a link that expired or was already used',
    (code) => {
      expect(linkProblemFromCode(code)).toBe('expired')
    },
  )

  it.each(['pkce_code_verifier_not_found', 'bad_code_verifier'])(
    'reads %s as a link opened in another browser',
    (code) => {
      expect(linkProblemFromCode(code)).toBe('browser')
    },
  )

  it.each([null, undefined, '', 'validation_failed'])(
    'reads %s as an invalid link',
    (code) => {
      expect(linkProblemFromCode(code)).toBe('invalid')
    },
  )
})

describe('checkNewPassword', () => {
  it('accepts a long enough password typed twice', () => {
    expect(checkNewPassword('12345678', '12345678')).toBeNull()
  })

  it('refuses one below the minimum Settings uses', () => {
    expect(checkNewPassword('1234567', '1234567')).toBe('tooShort')
  })

  it('refuses a confirmation that differs', () => {
    expect(checkNewPassword('12345678', '12345679')).toBe('mismatch')
  })
})

describe('updateProblem', () => {
  it('tells a repeated password apart', () => {
    expect(
      updateProblem(new AuthApiError('same', 422, 'same_password')),
    ).toBe('samePassword')
  })

  it('tells a weak password apart', () => {
    expect(
      updateProblem(new AuthWeakPasswordError('weak', 422, ['length'])),
    ).toBe('weakPassword')
  })

  it('tells a session that ended apart', () => {
    expect(updateProblem(new AuthSessionMissingError())).toBe('sessionEnded')
  })

  it('leaves anything else as unknown', () => {
    expect(
      updateProblem(new AuthApiError('boom', 500, 'unexpected_failure')),
    ).toBe('unknown')
  })
})
