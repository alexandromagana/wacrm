import fs from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import { migrationsDir, splitStatements } from './migration-statements'

// What the database allows once every migration has run, for the gaps
// 056 closed. Like function-grants.test.ts, the migrations are replayed
// from their text, so a later one that reopens a gap fails here.
//
// Statements built inside a DO block are not seen: write foreign keys
// and policies as plain statements.

// Rows about a person, not the company: they go when the login goes.
// Any other table that cascades from auth.users loses company data.
const PERSONAL = [
  'member_presence',
  'notifications',
  'profiles',
  'push_subscriptions',
]

// Tables redeem_invitation may delete along with the personal account
// of whoever joins another one. Everything else must block the join.
const NOT_CHECKED_ON_JOIN = [
  ...PERSONAL,
  'account_invitations',
  // 041 seeded a row into every account that existed then.
  'quote_project_types',
  // Children and logs of tables that are checked.
  'ai_knowledge_chunks',
  'ai_receipt_readings',
  'ai_shadow_runs',
  'ai_usage_log',
  'automation_logs',
  'automation_pending_executions',
  'deal_stage_events',
  'deals',
  'flow_runs',
  'lifecycle_actions',
]

type ForeignKey = {
  table: string
  column: string
  references: string
  onDelete: string
}

const bare = (name: string) => name.replace(/^public\./, '')

// Splits on the commas that are not inside parentheses.
function splitList(list: string): string[] {
  const parts: string[] = []
  let depth = 0
  let current = ''
  for (const char of list) {
    if (char === '(') depth++
    if (char === ')') depth--
    if (char === ',' && depth === 0) {
      parts.push(current.trim())
      current = ''
    } else {
      current += char
    }
  }
  parts.push(current.trim())
  return parts
}

// One entry of a CREATE TABLE, or what follows ADD [COLUMN] in an ALTER
// TABLE. Returns null when it declares no foreign key.
function foreignKey(
  table: string,
  definition: string,
): [string, ForeignKey] | null {
  const match =
    /^(?:constraint (\w+) )?foreign key ?\((\w+)\) references ([\w.]+)(.*)$/.exec(
      definition,
    ) ?? /^()(\w+) .*?\breferences ([\w.]+)(.*)$/.exec(definition)
  if (!match) return null
  const [, name, column, references, rest] = match
  const onDelete =
    /\bon delete (cascade|restrict|set null|set default|no action)/.exec(rest)
  return [
    name || `${table}_${column}_fkey`,
    {
      table,
      column,
      references: bare(references),
      onDelete: onDelete?.[1] ?? 'no action',
    },
  ]
}

function applyForeignKeys(fks: Map<string, ForeignKey>, statement: string) {
  const create = /^create table (?:if not exists )?([\w.]+) ?\((.*)\)/.exec(
    statement,
  )
  if (create) {
    for (const definition of splitList(create[2])) {
      const fk = foreignKey(bare(create[1]), definition)
      if (fk && !fks.has(fk[0])) fks.set(...fk)
    }
    return
  }

  const alter = /^alter table (?:if exists )?(?:only )?([\w.]+) (.+)$/.exec(
    statement,
  )
  if (!alter) return
  for (const action of splitList(alter[2])) {
    const drop = /^drop constraint (?:if exists )?(\w+)/.exec(action)
    if (drop) fks.delete(drop[1])
    const add = /^add (?:column )?(?:if not exists )?(.+)$/.exec(action)
    const fk = add && foreignKey(bare(alter[1]), add[1])
    if (fk) fks.set(...fk)
  }
}

const migrations = fs
  .readdirSync(migrationsDir)
  .filter((file) => file.endsWith('.sql'))
  .sort()
  .map((file) => fs.readFileSync(path.join(migrationsDir, file), 'utf8'))
const statements = migrations.flatMap(splitStatements)

function replayForeignKeys(): ForeignKey[] {
  const fks = new Map<string, ForeignKey>()
  for (const statement of statements) applyForeignKeys(fks, statement)
  return [...fks.values()]
}

// The body a function ends up with: the last migration to define it.
function lastBody(name: string): string {
  const define = new RegExp(
    `create or replace function (?:public\\.)?${name}\\s*\\([\\s\\S]*?as \\$\\$([\\s\\S]*?)\\$\\$`,
    'gi',
  )
  const bodies = migrations.flatMap((sql) =>
    [...sql.matchAll(define)].map((match) => match[1]),
  )
  return bodies.at(-1) ?? ''
}

describe('foreign keys', () => {
  const fks = replayForeignKeys()
  const to = (table: string) => fks.filter((fk) => fk.references === table)

  it('are found by the replay', () => {
    // Finding nothing would pass every check below.
    expect(to('auth.users').length).toBeGreaterThan(20)
    expect(to('accounts').length).toBeGreaterThan(20)
  })

  it('delete only personal rows when a login is deleted', () => {
    const cascades = to('auth.users')
      .filter((fk) => fk.onDelete === 'cascade')
      .map((fk) => fk.table)
    expect(cascades.sort()).toEqual([...PERSONAL].sort())
  })

  it('never stop a contact, or its chat and messages, from being deleted', () => {
    const blocking = ['contacts', 'conversations', 'messages']
      .flatMap(to)
      .filter((fk) => !['cascade', 'set null'].includes(fk.onDelete))
    expect(blocking).toEqual([])
  })

  it('keep the deal when its chat is deleted', () => {
    expect(fks).toContainEqual({
      table: 'deals',
      column: 'conversation_id',
      references: 'conversations',
      onDelete: 'set null',
    })
  })

  it('cover every account table that joining another account checks', () => {
    // 019 listed the tables of its day; the ones added later were
    // deleted without a word until 056. A new table goes in the
    // function or, with a reason, in the list above.
    const body = lastBody('redeem_invitation')
    const unchecked = to('accounts')
      .map((fk) => fk.table)
      .filter(
        (table) =>
          !body.includes(`FROM ${table} WHERE account_id = v_old_account_id`),
      )
    expect(unchecked.sort()).toEqual([...NOT_CHECKED_ON_JOIN].sort())
  })
})

describe('profiles', () => {
  it('have no policy that lets a signed-in user insert one', () => {
    const policies = new Map<string, string>()
    for (const statement of statements) {
      const drop =
        /^drop policy (?:if exists )?("[^"]+"|\w+) on (?:public\.)?profiles$/.exec(
          statement,
        )
      if (drop) policies.delete(drop[1])
      const create =
        /^create policy ("[^"]+"|\w+) on (?:public\.)?profiles\b(.*)$/.exec(
          statement,
        )
      if (create) {
        const command = /\bfor (all|select|insert|update|delete)\b/.exec(
          create[2],
        )
        const permissive = !/^ as restrictive\b/.test(create[2])
        if (permissive) policies.set(create[1], command?.[1] ?? 'all')
      }
    }

    expect([...policies.values()]).toContain('select')
    expect([...policies.values()]).not.toContain('insert')
    expect([...policies.values()]).not.toContain('all')
  })

  it('cannot be inserted by the API roles at all', () => {
    const last = statements
      .filter((statement) =>
        /^(?:grant|revoke) .*\b(?:insert|all)\b.* on (?:table )?(?:public\.)?profiles (?:to|from) .*\bauthenticated\b/.test(
          statement,
        ),
      )
      .at(-1)
    expect(last).toBe('revoke insert on profiles from anon, authenticated')
  })
})

describe('redeem_invitation', () => {
  const body = lastBody('redeem_invitation')

  it('takes the role from the invitation', () => {
    expect(body).toMatch(/account_role = v_inv\.role/)
  })

  it('refuses to delete an account that has other members', () => {
    const members = body.search(
      /FROM profiles\s+WHERE account_id = v_old_account_id\s+AND user_id <> v_caller_id/,
    )
    const remove = body.indexOf('DELETE FROM accounts')
    expect(members).toBeGreaterThan(-1)
    expect(remove).toBeGreaterThan(members)
  })
})

describe('accounts.owner_user_id', () => {
  it('is guarded against direct writes from the API', () => {
    const trigger = statements
      .filter((statement) =>
        /^(?:create|drop) trigger .*\benforce_account_owner_column\b/.test(
          statement,
        ),
      )
      .at(-1)
    expect(trigger).toBe(
      'create trigger enforce_account_owner_column before update on public.accounts for each row execute function public.enforce_account_owner_column()',
    )

    const body = lastBody('enforce_account_owner_column')
    expect(body).toMatch(/NEW\.owner_user_id IS DISTINCT FROM OLD\.owner_user_id/)
    expect(body).toMatch(/current_user IN \('anon', 'authenticated'\)/)
  })
})

describe('supabase/checks', () => {
  it('only read', () => {
    const dir = path.resolve(migrationsDir, '../checks')
    for (const file of fs.readdirSync(dir)) {
      const checks = splitStatements(
        fs.readFileSync(path.join(dir, file), 'utf8'),
      )
      // The SQL editor shows the result of the last statement only.
      expect(checks, file).toHaveLength(1)
      expect(checks[0], file).toMatch(/^(?:with|select)\b/)
      expect(checks[0], file).not.toMatch(
        /\b(?:insert into|update \w|delete from|alter|drop|create|truncate)\b/,
      )
    }
  })
})
