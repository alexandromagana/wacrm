import { beforeEach, describe, expect, it, vi } from 'vitest'

// ============================================================
// Automations belong to the account, not to whoever built them.
// ============================================================

type Row = Record<string, unknown>

const h = vi.hoisted(() => ({
  caller: { userId: 'teammate', accountId: 'acct-1' },
  automations: [] as Record<string, unknown>[],
}))

vi.mock('@/lib/auth/account', async (original) => ({
  ...(await original<typeof import('@/lib/auth/account')>()),
  requireRole: async () => ({ ...h.caller, role: 'agent' }),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: {
      getUser: async () => ({ data: { user: { id: h.caller.userId } } }),
    },
  }),
}))
vi.mock('@/lib/automations/steps-tree', () => ({
  loadStepsTree: async () => [],
  replaceSteps: async () => null,
}))
vi.mock('@/lib/automations/admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      const filters: ((r: Row) => boolean)[] = []
      let op: 'select' | 'update' | 'delete' | 'insert' = 'select'
      let payload: Row = {}
      const run = () => {
        if (table !== 'automations') return []
        if (op === 'insert') {
          const row = { id: 'copy', ...payload }
          h.automations.push(row)
          return [row]
        }
        const hit = h.automations.filter((r) => filters.every((f) => f(r)))
        if (op === 'update') hit.forEach((r) => Object.assign(r, payload))
        if (op === 'delete') {
          h.automations = h.automations.filter((r) => !hit.includes(r))
        }
        return hit
      }
      const chain = {
        select: () => chain,
        insert: (p: Row) => ((op = 'insert'), (payload = p), chain),
        update: (p: Row) => ((op = 'update'), (payload = p), chain),
        delete: () => ((op = 'delete'), chain),
        eq: (column: string, value: unknown) => (
          filters.push((r) => r[column] === value), chain
        ),
        order: () => chain,
        single: async () => ({ data: run()[0] ?? null, error: null }),
        maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
        then: (resolve: (v: unknown) => unknown) =>
          Promise.resolve({ data: run(), error: null }).then(resolve),
      }
      return chain
    },
  }),
}))

import { DELETE, GET, PATCH } from './route'
import { POST as duplicate } from './duplicate/route'

const params = { params: Promise.resolve({ id: 'auto-1' }) }
const request = (body?: unknown) =>
  new Request('http://crm.test/api/automations/auto-1', {
    method: 'POST',
    body: body === undefined ? undefined : JSON.stringify(body),
  })

beforeEach(() => {
  h.caller = { userId: 'teammate', accountId: 'acct-1' }
  h.automations = [
    {
      id: 'auto-1',
      account_id: 'acct-1',
      user_id: 'author',
      name: 'Seguimiento',
      is_active: false,
      trigger_type: 'tag_added',
      trigger_config: {},
    },
  ]
})

describe('automations — a teammate who did not build it', () => {
  it('opens it', async () => {
    expect((await GET(request(), params)).status).toBe(200)
  })

  it('edits it', async () => {
    const res = await PATCH(request({ name: 'Seguimiento 48 h' }), params)
    expect(res.status).toBe(200)
    expect(h.automations[0].name).toBe('Seguimiento 48 h')
  })

  it('duplicates it', async () => {
    expect((await duplicate(request(), params)).status).toBe(201)
    expect(h.automations).toHaveLength(2)
  })

  it('deletes it for real', async () => {
    expect((await DELETE(request(), params)).status).toBe(200)
    expect(h.automations).toHaveLength(0)
  })
})

describe('automations — the author, once in another account', () => {
  beforeEach(() => {
    h.caller = { userId: 'author', accountId: 'acct-2' }
  })

  it('no longer opens, edits or copies it', async () => {
    expect((await GET(request(), params)).status).toBe(404)
    expect((await PATCH(request({ name: 'x' }), params)).status).toBe(404)
    expect((await duplicate(request(), params)).status).toBe(404)
  })

  it('is told when there was nothing to delete', async () => {
    expect((await DELETE(request(), params)).status).toBe(404)
    expect(h.automations).toHaveLength(1)
  })
})
