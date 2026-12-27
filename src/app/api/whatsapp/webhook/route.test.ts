import crypto from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// ============================================================
// The webhook end to end, over an in-memory stand-in for the database.
//
// What is worth pinning here is what one delivery does to the rows the
// next one reads — a repeat, a late status, a sticker landing on top of
// a question — so the double keeps rows and applies filters instead of
// returning canned answers per query.
// ============================================================

type Row = Record<string, unknown>

const h = vi.hoisted(() => {
  type R = Record<string, unknown>
  const tables: Record<string, R[]> = {}
  let nextId = 0

  class Query {
    private op: 'select' | 'insert' | 'update' | 'upsert' = 'select'
    private payload: R = {}
    private filters: ((r: R) => boolean)[] = []
    private sort: { column: string; ascending: boolean } | null = null
    private max = Infinity
    private one = false
    private counting = false
    constructor(private table: string) {}
    private get rows() {
      return (tables[this.table] ??= [])
    }
    select(_columns?: string, options?: { count?: string }) {
      if (options?.count) this.counting = true
      return this
    }
    insert(payload: R) {
      this.op = 'insert'
      this.payload = payload
      return this
    }
    upsert(payload: R) {
      this.op = 'upsert'
      this.payload = payload
      return this
    }
    update(payload: R) {
      this.op = 'update'
      this.payload = payload
      return this
    }
    private where(test: (r: R) => boolean) {
      this.filters.push(test)
      return this
    }
    eq(column: string, value: unknown) {
      return this.where((r) => r[column] === value)
    }
    is(column: string, value: unknown) {
      return this.where((r) => (r[column] ?? null) === value)
    }
    in(column: string, values: unknown[]) {
      return this.where((r) => values.includes(r[column]))
    }
    like(column: string, pattern: string) {
      const suffix = pattern.replace(/^%/, '')
      return this.where((r) => String(r[column] ?? '').endsWith(suffix))
    }
    gte(column: string, value: string) {
      return this.where((r) => String(r[column]) >= value)
    }
    gt(column: string, value: string) {
      return this.where((r) => String(r[column]) > value)
    }
    order(column: string, options?: { ascending?: boolean }) {
      this.sort ??= { column, ascending: options?.ascending !== false }
      return this
    }
    limit(n: number) {
      this.max = n
      return this
    }
    single() {
      this.one = true
      return this
    }
    maybeSingle() {
      this.one = true
      return this
    }
    private run() {
      if (this.op === 'insert' || this.op === 'upsert') {
        const row: R = { id: `${this.table}-${++nextId}`, ...this.payload }
        if (this.table === 'contacts') {
          row.phone_normalized = String(row.phone).replace(/\D/g, '')
        }
        this.rows.push(row)
        return { data: this.one ? row : [row], error: null, count: null }
      }
      let found = this.rows.filter((r) => this.filters.every((f) => f(r)))
      if (this.op === 'update') {
        found.forEach((r) => Object.assign(r, this.payload))
      }
      const sort = this.sort
      if (sort) {
        found = [...found].sort(
          (a, b) =>
            String(a[sort.column]).localeCompare(String(b[sort.column])) *
            (sort.ascending ? 1 : -1),
        )
      }
      const count = this.counting ? found.length : null
      found = found.slice(0, this.max)
      return { data: this.one ? (found[0] ?? null) : found, error: null, count }
    }
    then(resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) {
      return Promise.resolve()
        .then(() => this.run())
        .then(resolve, reject)
    }
  }

  return {
    tables,
    client: {
      from: (table: string) => new Query(table),
      rpc: async () => ({ data: true, error: null }),
    },
    background: [] as (() => Promise<void>)[],
    dispatchInboundToAiReply: vi.fn(),
  }
})

vi.mock('next/server', async (original) => ({
  ...(await original<typeof import('next/server')>()),
  after: (work: () => Promise<void>) => {
    h.background.push(work)
  },
}))
vi.mock('@supabase/supabase-js', () => ({ createClient: () => h.client }))
vi.mock('@/lib/ai/auto-reply', () => ({
  dispatchInboundToAiReply: h.dispatchInboundToAiReply,
}))
vi.mock('@/lib/push/send', () => ({
  sendPushToAccount: vi.fn(),
  sendPushToUser: vi.fn(),
}))
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: vi.fn() }))
vi.mock('@/lib/automations/engine', () => ({
  runAutomationsForTrigger: vi.fn(async () => {}),
}))
vi.mock('@/lib/flows/engine', () => ({
  dispatchInboundToFlows: vi.fn(async () => ({ consumed: false })),
}))
vi.mock('@/lib/storage/inbound-media', () => ({
  archiveInboundMedia: vi.fn(async () => true),
}))
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (s: string) => s,
  encrypt: (s: string) => s,
  isLegacyFormat: () => false,
}))
vi.mock('@/lib/whatsapp/meta-api', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/meta-api')>()),
  getMediaUrl: vi.fn(async () => ({ url: 'https://media.test/x' })),
}))

const SECRET = 'webhook-test-secret'
const PHONE = '5219981234567'

const { POST } = await (async () => {
  process.env.META_APP_SECRET = SECRET
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://db.test'
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-test'
  return import('./route')
})()

/** Deliver one webhook and return its background work, not yet run. */
async function deliver(value: Row): Promise<() => Promise<void>> {
  const body = JSON.stringify({
    entry: [
      {
        id: 'entry',
        changes: [
          {
            field: 'messages',
            value: {
              metadata: { phone_number_id: 'phone-1' },
              contacts: [{ profile: { name: 'Apodo WA' }, wa_id: PHONE }],
              ...value,
            },
          },
        ],
      },
    ],
  })
  const signature = crypto
    .createHmac('sha256', SECRET)
    .update(body)
    .digest('hex')
  const res = await POST(
    new Request('http://crm.test/api/whatsapp/webhook', {
      method: 'POST',
      body,
      headers: { 'x-hub-signature-256': `sha256=${signature}` },
    }),
  )
  expect(res.status).toBe(200)
  return h.background.pop()!
}

const BASE = Math.floor(Date.now() / 1000)
const text = (id: string, body: string, second = 0) => ({
  id,
  from: PHONE,
  timestamp: String(BASE + second),
  type: 'text',
  text: { body },
})

function contact(phone: string, name: string) {
  h.tables.contacts = [
    {
      id: 'contact-1',
      account_id: 'acct-1',
      phone,
      phone_normalized: phone.replace(/\D/g, ''),
      name,
    },
  ]
}

beforeEach(() => {
  for (const key of Object.keys(h.tables)) delete h.tables[key]
  h.background.length = 0
  h.dispatchInboundToAiReply.mockReset()
  process.env.AI_REPLY_DEBOUNCE_MS = '0'
  h.tables.whatsapp_config = [
    {
      id: 'config-1',
      account_id: 'acct-1',
      user_id: 'user-1',
      phone_number_id: 'phone-1',
      access_token: 'token',
    },
  ]
})

describe('whatsapp webhook — who the message belongs to', () => {
  it('finds a contact whose number was typed with spaces', async () => {
    contact('+52 1 998 123 4567', 'Arely Ramírez')
    await (await deliver({ messages: [text('m1', 'hola')] }))()

    expect(h.tables.contacts).toHaveLength(1)
    expect(h.tables.messages).toHaveLength(1)
  })

  it('keeps the name the team gave the contact', async () => {
    contact(PHONE, 'Arely Ramírez')
    await (await deliver({ messages: [text('m1', 'hola')] }))()
    expect(h.tables.contacts[0].name).toBe('Arely Ramírez')
  })

  it('takes the WhatsApp name while the contact has none of its own', async () => {
    contact(PHONE, PHONE)
    await (await deliver({ messages: [text('m1', 'hola')] }))()
    expect(h.tables.contacts[0].name).toBe('Apodo WA')
  })
})

describe('whatsapp webhook — the same thing delivered twice', () => {
  it('stores and answers a redelivered message once', async () => {
    contact(PHONE, 'Arely')
    const value = { messages: [text('m1', 'quiero cotizar')] }
    await (await deliver(value))()
    await (await deliver(value))()

    expect(h.tables.messages).toHaveLength(1)
    expect(h.tables.conversations[0].unread_count).toBe(1)
    expect(h.dispatchInboundToAiReply).toHaveBeenCalledTimes(1)
  })

  it('does not take a read message back to delivered', async () => {
    h.tables.messages = [
      { id: 'row-1', message_id: 'out-1', status: 'sent', conversation_id: 'c' },
    ]
    const status = (s: string) => ({
      statuses: [
        { id: 'out-1', status: s, timestamp: String(BASE), recipient_id: PHONE },
      ],
    })
    await (await deliver(status('read')))()
    await (await deliver(status('delivered')))()
    expect(h.tables.messages[0].status).toBe('read')
  })

  it('still records a send that failed', async () => {
    h.tables.messages = [
      { id: 'row-1', message_id: 'out-1', status: 'sent', conversation_id: 'c' },
    ]
    await (
      await deliver({
        statuses: [
          {
            id: 'out-1',
            status: 'failed',
            timestamp: String(BASE),
            recipient_id: PHONE,
            errors: [{ code: 131047, title: 'Re-engagement message' }],
          },
        ],
      })
    )()
    expect(h.tables.messages[0]).toMatchObject({
      status: 'failed',
      status_error: 'Re-engagement message',
    })
  })
})

describe('whatsapp webhook — what reaches the assistant', () => {
  it('answers a question followed by a sticker', async () => {
    process.env.AI_REPLY_DEBOUNCE_MS = '40'
    contact(PHONE, 'Arely')
    const question = (await deliver({ messages: [text('m1', '¿precio?')] }))()
    await new Promise((r) => setTimeout(r, 10))
    const sticker = (
      await deliver({
        messages: [
          {
            id: 'm2',
            from: PHONE,
            timestamp: String(BASE + 1),
            type: 'sticker',
            sticker: { id: 'sticker-1', mime_type: 'image/webp' },
          },
        ],
      })
    )()
    await Promise.all([question, sticker])

    expect(h.dispatchInboundToAiReply).toHaveBeenCalledTimes(1)
    // And the sticker is not handed over as a bill to read.
    expect(
      h.dispatchInboundToAiReply.mock.calls[0][0].receiptMediaIds,
    ).toBeUndefined()
  })

  it('says when the customer wrote, so a late delivery can be told apart', async () => {
    contact(PHONE, 'Arely')
    await (await deliver({ messages: [text('m1', 'hola')] }))()
    expect(h.dispatchInboundToAiReply.mock.calls[0][0].customerMessageAt).toBe(
      new Date(BASE * 1000).toISOString(),
    )
  })
})
