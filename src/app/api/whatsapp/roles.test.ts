import { beforeEach, describe, expect, it, vi } from 'vitest'

// ============================================================
// Who may write through the WhatsApp routes.
//
// These routes talk to Meta with the account's own token, so row level
// security never gets a say: a viewer blocked from inserting a message
// row could still have the message sent. One table, so a new route that
// forgets its check is a missing line here rather than a missing test.
// ============================================================

const h = vi.hoisted(() => ({ role: 'viewer' as string, fetch: vi.fn() }))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: {
      getUser: async () => ({ data: { user: { id: 'user-1' } }, error: null }),
    },
    from: (table: string) => {
      const row =
        table === 'profiles'
          ? { account_id: 'acct-1', account_role: h.role }
          : table === 'accounts'
            ? { id: 'acct-1', name: 'Gama' }
            : null
      const chain: Record<string, unknown> = {
        then: (resolve: (v: unknown) => unknown) =>
          Promise.resolve({ data: row, error: null }).then(resolve),
      }
      for (const method of [
        'select', 'eq', 'neq', 'in', 'is', 'order', 'limit',
        'insert', 'update', 'upsert', 'delete',
      ]) {
        chain[method] = () => chain
      }
      for (const method of ['single', 'maybeSingle']) {
        chain[method] = async () => ({ data: row, error: null })
      }
      return chain
    },
  }),
}))

import * as send from './send/route'
import * as react from './react/route'
import * as broadcast from './broadcast/route'
import * as config from './config/route'
import * as submit from './templates/submit/route'
import * as sync from './templates/sync/route'
import * as template from './templates/[id]/route'

const request = (method = 'POST') =>
  new Request('http://crm.test/api/whatsapp', {
    method,
    body: method === 'DELETE' ? undefined : JSON.stringify({}),
    headers: { 'content-type': 'application/json' },
  })
const params = { params: Promise.resolve({ id: 'template-1' }) }

const AGENT_ROUTES: [string, () => Promise<Response>][] = [
  ['send a message', () => send.POST(request())],
  ['react to a message', () => react.POST(request())],
  ['send a broadcast', () => broadcast.POST(request())],
]
const ADMIN_ROUTES: [string, () => Promise<Response>][] = [
  ['save the WhatsApp connection', () => config.POST(request())],
  ['remove the WhatsApp connection', () => config.DELETE()],
  ['submit a template', () => submit.POST(request())],
  ['sync templates', () => sync.POST()],
  ['edit a template', () => template.PATCH(request('PATCH'), params)],
  ['delete a template', () => template.DELETE(request('DELETE'), params)],
]

beforeEach(() => {
  h.fetch.mockResolvedValue(new Response('{}', { status: 200 }))
  vi.stubGlobal('fetch', h.fetch)
})

describe('whatsapp routes — roles', () => {
  it.each([...AGENT_ROUTES, ...ADMIN_ROUTES])(
    'does not let a viewer %s',
    async (_name, call) => {
      h.role = 'viewer'
      expect((await call()).status).toBe(403)
      expect(h.fetch).not.toHaveBeenCalled()
    },
  )

  it.each(ADMIN_ROUTES)('does not let an agent %s', async (_name, call) => {
    h.role = 'agent'
    expect((await call()).status).toBe(403)
    expect(h.fetch).not.toHaveBeenCalled()
  })

  it.each(AGENT_ROUTES)('lets an agent %s', async (_name, call) => {
    h.role = 'agent'
    // Past the gate and into the route's own validation of an empty body.
    expect((await call()).status).not.toBe(403)
  })
})
