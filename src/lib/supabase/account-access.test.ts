import fs from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import { migrationsDir, splitStatements } from './migration-statements'

// What the database allows once every migration has run, for the gaps
// 056 to 059 closed. Like function-grants.test.ts, the migrations are replayed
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

// Links between two tables that have an account_id each, where the
// foreign key does not compare them. A new link carries the account, or
// goes here with a reason.
const LINKS_WITHOUT_ACCOUNT = [
  // Checked by a trigger.
  'deals.assigned_to',
  'deals.pipeline_id',
  // Its text and its account are its own; nothing is read through the
  // document.
  'ai_knowledge_chunks.document_id',
  // Written by the server only.
  'ai_receipt_readings.contact_id',
  'ai_receipt_readings.conversation_id',
  'ai_shadow_runs.conversation_id',
  'ai_usage_log.conversation_id',
  'automation_logs.automation_id',
  'automation_logs.contact_id',
  'automation_pending_executions.automation_id',
  'automation_pending_executions.contact_id',
  'automation_pending_executions.log_id',
  'deal_stage_events.deal_id',
  'flow_runs.contact_id',
  'flow_runs.conversation_id',
  'flow_runs.flow_id',
  'lifecycle_actions.contact_id',
  'lifecycle_actions.conversation_id',
  'lifecycle_actions.deal_id',
  'notifications.contact_id',
  'notifications.conversation_id',
]

type ForeignKey = {
  table: string
  // The linking one. In a key that carries the account, account_id comes
  // second.
  column: string
  withAccount: boolean
  references: string
  onDelete: string
}

// Encrypted or hashed, and still nobody's business: only the server reads
// them, with the service role.
const SECRETS: Record<string, string[]> = {
  whatsapp_config: ['access_token', 'verify_token'],
  ai_configs: ['api_key', 'embeddings_api_key'],
  webhook_endpoints: ['secret'],
  api_keys: ['key_hash'],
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
    /^(?:constraint (\w+) )?foreign key ?\((\w+)(?:, ?\w+)*\) references ([\w.]+)(.*)$/.exec(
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
      withAccount: /^[^(]*\((\w+), ?account_id\) references [\w.]+ ?\(id, ?account_id\)/.test(
        definition,
      ),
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

// The last statement to create or drop a trigger.
function lastTrigger(name: string): string | undefined {
  const trigger = new RegExp(`^(?:create|drop) trigger .*\\b${name}\\b`)
  return statements.filter((statement) => trigger.test(statement)).at(-1)
}

// splitStatements blanks out strings: read the roles from the source.
function triggerSource(name: string): string | undefined {
  const trigger = new RegExp(`CREATE TRIGGER ${name}\\b[^;]*;`, 'gi')
  return migrations.flatMap((sql) => sql.match(trigger) ?? []).at(-1)
}

// Every statement that grants or revokes a privilege to signed-in users.
function grants(privilege: string, table: string): string[] {
  const grant = new RegExp(
    `^(?:grant|revoke) .*\\b(?:${privilege}|all)\\b.* on (?:table )?(?:public\\.)?${table} (?:to|from) .*\\bauthenticated\\b`,
  )
  return statements.filter((statement) => grant.test(statement))
}

const lastGrant = (privilege: string, table: string) =>
  grants(privilege, table).at(-1)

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
      withAccount: true,
      references: 'conversations',
      onDelete: 'set null',
    })
  })

  it('carry the account wherever both rows have one', () => {
    const accountTables = new Set(to('accounts').map((fk) => fk.table))
    const loose = fks
      .filter(
        (fk) =>
          accountTables.has(fk.table) &&
          accountTables.has(fk.references) &&
          !fk.withAccount,
      )
      .map((fk) => `${fk.table}.${fk.column}`)
    expect(loose.sort()).toEqual([...LINKS_WITHOUT_ACCOUNT].sort())
  })

  it('clear only the link when a key that carries the account is set null', () => {
    // A bare SET NULL would clear account_id too, which is NOT NULL: the
    // contact could not be deleted.
    const composite = statements.flatMap(
      (statement) =>
        statement.match(
          /foreign key ?\(\w+, ?account_id\) references [^()]+\([^()]*\) on delete (?:cascade|set null(?: ?\(\w+\))?)/g,
        ) ?? [],
    )
    expect(composite).toHaveLength(fks.filter((fk) => fk.withAccount).length)
    for (const key of composite) {
      const column = /foreign key ?\((\w+)/.exec(key)?.[1]
      expect(key).toMatch(
        new RegExp(`on delete (?:cascade|set null ?\\(${column}\\))$`),
      )
    }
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
    expect(lastGrant('insert', 'profiles')).toBe(
      'revoke insert on profiles from anon, authenticated',
    )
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

  it('refuses an invitation whose author is no longer an admin', () => {
    const author = body.search(
      /IF NOT EXISTS \(\s+SELECT 1 FROM profiles\s+WHERE user_id = v_inv\.created_by_user_id\s+AND account_id = v_inv\.account_id\s+AND account_role IN \('owner', 'admin'\)\s+\) THEN\s+RAISE EXCEPTION/,
    )
    const join = body.indexOf('UPDATE profiles')
    expect(author).toBeGreaterThan(-1)
    expect(join).toBeGreaterThan(author)
  })
})

describe('account_invitations', () => {
  it('cannot be edited by the API roles', () => {
    expect(lastGrant('update', 'account_invitations')).toBe(
      'revoke update on account_invitations from anon, authenticated',
    )
  })

  it('keep the token hash out of reach of the API roles', () => {
    const [revoke, grant] = grants('select', 'account_invitations').slice(-2)
    expect(revoke).toBe(
      'revoke select on account_invitations from anon, authenticated',
    )
    expect(grant).toMatch(
      /^grant select \([^)]+\) on account_invitations to authenticated$/,
    )
    expect(grant).not.toContain('token_hash')
  })

  it('are signed by the database, not by the client', () => {
    expect(lastTrigger('sign_account_invitation')).toBe(
      'create trigger sign_account_invitation before insert on public.account_invitations for each row execute function public.sign_account_invitation()',
    )
    const body = lastBody('sign_account_invitation')
    expect(body).toMatch(/current_user IN \('anon', 'authenticated'\)/)
    expect(body).toMatch(/NEW\.created_by_user_id := auth\.uid\(\)/)
  })

  it('are voided when their author loses the admin role', () => {
    expect(lastTrigger('void_invitations_of_former_admin')).toMatch(
      /^create trigger \w+ after update on public\.profiles for each row when/,
    )
    const source = triggerSource('void_invitations_of_former_admin')
    expect(source).toMatch(/OLD\.account_role IN \('owner', 'admin'\)/)
    expect(source).toMatch(/NEW\.account_id IS DISTINCT FROM OLD\.account_id/)
    expect(source).toMatch(/NEW\.account_role NOT IN \('owner', 'admin'\)/)

    const body = lastBody('void_invitations_of_former_admin')
    expect(body).toMatch(/DELETE FROM account_invitations/)
    expect(body).toMatch(/created_by_user_id = OLD\.user_id/)
    // The used ones are the record of who came in.
    expect(body).toMatch(/accepted_at IS NULL/)
  })
})

describe('api_keys and webhook_endpoints', () => {
  it('stop when their author loses the admin role', () => {
    expect(lastTrigger('stop_access_of_former_admin')).toMatch(
      /^create trigger \w+ after update on public\.profiles for each row when/,
    )
    // The same moment that voids their invitations.
    const when = (source?: string) =>
      /WHEN \(([\s\S]*)\)\s+EXECUTE/.exec(source ?? '')?.[1]
    expect(when(triggerSource('stop_access_of_former_admin'))).toBe(
      when(triggerSource('void_invitations_of_former_admin')),
    )

    const body = lastBody('stop_access_of_former_admin')
    expect(body).toMatch(/UPDATE api_keys\s+SET revoked_at = NOW\(\)/)
    expect(body).toMatch(/UPDATE webhook_endpoints\s+SET is_active = FALSE/)
    expect(body.match(/created_by = OLD\.user_id/g)).toHaveLength(2)
  })

  it.each(['api_keys', 'webhook_endpoints'])(
    'stop when the login of their author is deleted: %s',
    (table) => {
      expect(statements).toContain(
        `create trigger stop_access_without_author before update on public.${table} for each row when (old.created_by is not null and new.created_by is null) execute function public.stop_access_without_author()`,
      )
      expect(lastBody('stop_access_without_author')).toContain(
        table === 'api_keys'
          ? 'NEW.revoked_at := COALESCE(NEW.revoked_at, NOW());'
          : 'NEW.is_active := FALSE;',
      )
    },
  )

  it('are signed by the database, not by the client', () => {
    expect(lastTrigger('sign_api_key')).toBe(
      'create trigger sign_api_key before insert on public.api_keys for each row execute function public.sign_api_key()',
    )
    const body = lastBody('sign_api_key')
    expect(body).toMatch(/current_user IN \('anon', 'authenticated'\)/)
    expect(body).toMatch(/NEW\.created_by := auth\.uid\(\)/)
    expect(body).toMatch(
      /WHERE user_id = NEW\.created_by\s+AND account_id = NEW\.account_id\s+AND account_role IN \('owner', 'admin'\)\s+FOR SHARE;\s+IF NOT FOUND THEN\s+RAISE EXCEPTION/,
    )

    // The app writes webhooks with the service role only.
    for (const privilege of ['insert', 'update']) {
      expect(lastGrant(privilege, 'webhook_endpoints')).toBe(
        'revoke insert, update on webhook_endpoints from anon, authenticated',
      )
    }
  })

  it('let a signed-in user revoke a key and nothing else', () => {
    expect(grants('update', 'api_keys').slice(-2)).toEqual([
      'revoke update on api_keys from anon, authenticated',
      'grant update (revoked_at) on api_keys to authenticated',
    ])
    expect(lastTrigger('keep_api_key_revoked')).toBe(
      'create trigger keep_api_key_revoked before update on public.api_keys for each row when (old.revoked_at is not null and new.revoked_at is null) execute function public.keep_api_key_revoked()',
    )
    expect(lastBody('keep_api_key_revoked')).toMatch(
      /IF current_user IN \('anon', 'authenticated'\) THEN\s+RAISE EXCEPTION/,
    )
  })
})

describe('a member who leaves', () => {
  it('is taken off their chats, deals and hand-offs', () => {
    expect(lastTrigger('release_work_of_former_member')).toBe(
      'create trigger release_work_of_former_member after update on public.profiles for each row when (new.account_id is distinct from old.account_id) execute function public.release_work_of_former_member()',
    )
    const body = lastBody('release_work_of_former_member')
    // The bot answers chats that have nobody assigned.
    expect(body).toMatch(
      /assigned_agent_id = NULL,\s+ai_autoreply_disabled = TRUE/,
    )
    expect(body).toMatch(/SET assigned_to = NULL/)
    expect(body).toMatch(/SET handoff_agent_id = NULL/)
    expect(body).toMatch(/DELETE FROM notifications/)
    expect(body.match(/account_id = OLD\.account_id/g)).toHaveLength(4)
  })
})

describe('links between rows', () => {
  it.each([
    [
      'contact_tags',
      'before insert or update on',
      ['t.account_id = c.account_id', 't.id = NEW.tag_id'],
    ],
    [
      'contact_custom_values',
      'before insert or update of contact_id, custom_field_id on',
      ['f.account_id = c.account_id', 'f.id = NEW.custom_field_id'],
    ],
    [
      'broadcast_recipients',
      'before insert or update of contact_id, broadcast_id on',
      ['b.account_id = c.account_id', 'b.id = NEW.broadcast_id'],
    ],
    [
      'messages',
      'before insert or update of reply_to_message_id on',
      ['m.conversation_id = NEW.conversation_id'],
    ],
    [
      'deals',
      'before insert or update of account_id, pipeline_id, stage_id on',
      [
        'p.id = s.pipeline_id',
        'p.id = NEW.pipeline_id',
        'p.account_id = NEW.account_id',
      ],
    ],
  ])(
    'stay inside the account without a key to check it: %s',
    (table, when, conditions) => {
      const trigger = statements
        .filter((statement) =>
          new RegExp(
            `^(?:create|drop) trigger (?:if exists )?require_same_account\\b.* on public\\.${table}\\b`,
          ).test(statement),
        )
        .at(-1)
      expect(trigger).toContain(
        `create trigger require_same_account ${when} public.${table} for each row`,
      )

      const body = lastBody('require_same_account')
      const check = new RegExp(
        `WHEN '${table}' THEN\\s+v_same := (EXISTS[^;]*);`,
      ).exec(body)?.[1]
      for (const condition of conditions) expect(check).toContain(condition)
      expect(body).toMatch(/IF NOT v_same THEN\s+RAISE EXCEPTION/)
    },
  )

  it.each([
    ['conversations', 'assigned_agent_id'],
    ['deals', 'assigned_to'],
  ])('assign %s to members only', (table, column) => {
    expect(statements).toContain(
      `create trigger keep_assignee_in_account before insert or update of ${column} on public.${table} for each row when (new.${column} is not null) execute function public.keep_assignee_in_account()`,
    )
    expect(lastBody('keep_assignee_in_account')).toContain(
      `NEW.${column} :=`,
    )
  })
})

describe('accounts.owner_user_id', () => {
  it('is guarded against direct writes from the API', () => {
    expect(lastTrigger('enforce_account_owner_column')).toBe(
      'create trigger enforce_account_owner_column before update on public.accounts for each row execute function public.enforce_account_owner_column()',
    )

    const body = lastBody('enforce_account_owner_column')
    expect(body).toMatch(/NEW\.owner_user_id IS DISTINCT FROM OLD\.owner_user_id/)
    expect(body).toMatch(/current_user IN \('anon', 'authenticated'\)/)
  })
})

describe('tables only the server writes', () => {
  // The app's code goes with these: see `the app` below.
  it.each(['messages', 'message_reactions'])('%s', (table) => {
    for (const privilege of ['insert', 'update', 'delete']) {
      expect(lastGrant(privilege, table)).toBe(
        `revoke insert, update, delete on ${table} from anon, authenticated`,
      )
    }
  })

  it.each(['whatsapp_config', 'ai_configs'])('%s', (table) => {
    for (const privilege of ['insert', 'update', 'delete']) {
      expect(lastGrant(privilege, table)).toBe(
        `revoke select, insert, update, delete on ${table} from anon, authenticated`,
      )
    }
  })
})

describe('secrets', () => {
  it.each(Object.entries(SECRETS))(
    'of %s are not granted to signed-in users',
    (table, secrets) => {
      const [revoke, grant] = grants('select', table).slice(-2)
      expect(revoke).toMatch(
        new RegExp(`^revoke select\\b.* on ${table} from anon, authenticated$`),
      )
      const columns = /^grant select \(([^)]+)\) on \w+ to authenticated$/.exec(
        grant,
      )
      expect(columns).not.toBeNull()
      const granted = splitList(columns![1])
      expect(granted).toContain('account_id')
      for (const secret of secrets) expect(granted).not.toContain(secret)
    },
  )
})

describe('files', () => {
  // splitStatements blanks out strings: read the policies from the source.
  const policies = new Map<string, string>()
  for (const sql of migrations) {
    const policy =
      /(CREATE|DROP) POLICY (?:IF EXISTS )?"([^"]+)"\s+ON storage\.objects\b([^;]*);/gi
    for (const [, verb, name, body] of sql.matchAll(policy)) {
      if (verb.toUpperCase() === 'DROP') policies.delete(name)
      else policies.set(name, body)
    }
  }

  it.each([
    ['chat-media', 'agent', 'agent'],
    ['flow-media', 'agent', 'agent'],
    ['quote-assets', 'agent', 'admin'],
  ])('of %s: %s uploads, %s replaces and deletes', (bucket, upload, change) => {
    const writes = [...policies.values()].filter(
      (body) =>
        body.includes(`'${bucket}'`) && !/FOR SELECT\b/i.test(body),
    )
    const roles = Object.fromEntries(
      writes.map((body) => [
        /FOR (\w+)/i.exec(body)?.[1].toUpperCase(),
        /AND public\.is_account_member\(p\.account_id, '(\w+)'\)/.exec(body)?.[1],
      ]),
    )
    expect(writes).toHaveLength(3)
    expect(roles).toEqual({ INSERT: upload, UPDATE: change, DELETE: change })
    // One condition, all of it required.
    for (const body of writes) expect(body).not.toMatch(/\bOR\b/i)
  })
})

describe('accounts', () => {
  it('let an admin edit the name and the currency only', () => {
    expect(grants('update', 'accounts').slice(-2)).toEqual([
      'revoke update on accounts from anon, authenticated',
      'grant update (name, default_currency) on accounts to authenticated',
    ])
  })
})

// The other half of 059: a call the database now refuses to a signed-in
// user has to go out with the service role. Nothing else would notice, as
// it only fails when somebody uses it on a database with 059.
describe('the app', () => {
  // Shared code that takes its client as an argument, and is only ever
  // given the service role. Check every caller before adding a file.
  const GIVEN_THE_SERVICE_ROLE = [
    'app/api/v1/webhooks/[id]/route.ts',
    'app/api/v1/webhooks/route.ts',
    'lib/ai/config.ts',
    'lib/ai/inbound-buffer.ts',
    'lib/automations/meta-send.ts',
    'lib/flows/meta-send.ts',
    'lib/webhooks/deliver.ts',
    'lib/whatsapp/broadcast-core.ts',
  ]
  const WRITTEN_BY_THE_SERVER = [
    'messages',
    'message_reactions',
    'whatsapp_config',
    'ai_configs',
    'webhook_endpoints',
  ]

  const src = path.resolve(migrationsDir, '../../src')
  const files = fs
    .readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
    .map((file) => ({
      file: file.split(path.sep).join('/'),
      code: fs
        .readFileSync(path.join(src, file), 'utf8')
        .replace(/^\s*\/\/.*$/gm, ''),
    }))

  // Every `<client>.from('<table>').<method>(<args>`.
  const calls = files.flatMap(({ file, code }) =>
    [
      ...code.matchAll(
        /([\w.]+(?:\(\))?)\s*\.from\(\s*['"](\w+)['"]\s*\)\s*\.(\w+)\(([^)]*)/g,
      ),
    ].map(([, client, table, method, args]) => ({
      file,
      client,
      table,
      method,
      args: args.trim(),
    })),
  )

  // `select(SAFE_COLUMNS)`: the list is a constant, here or imported.
  function columns(file: string, args: string): string {
    const name = /^[A-Z_]+$/.exec(args)?.[0]
    if (!name) return args
    const define = new RegExp(`\\bconst ${name} =\\s*(['"][^'"]+['"])`)
    const own = files.filter((f) => f.file === file)
    return (
      [...own, ...files].map((f) => define.exec(f.code)?.[1]).find(Boolean) ?? ''
    )
  }

  function needsServiceRole(call: (typeof calls)[number]) {
    if (call.method !== 'select') {
      return WRITTEN_BY_THE_SERVER.includes(call.table)
    }
    const secrets = SECRETS[call.table]
    if (!secrets) return false
    const list = columns(call.file, call.args)
    // Every column, or a list this can't follow, may include a secret.
    if (!/^['"][^*'"]+['"]/.test(list)) return true
    return secrets.some((secret) => new RegExp(`\\b${secret}\\b`).test(list))
  }

  it('uses the service role where the database asks for it', () => {
    const needed = calls.filter(needsServiceRole)
    expect(needed.length).toBeGreaterThan(30)
    expect([
      ...new Set(
        needed
          .filter((call) => call.client !== 'supabaseAdmin()')
          .map((call) => call.file),
      ),
    ].sort()).toEqual(GIVEN_THE_SERVICE_ROLE)
  })

  it('never hands the signed-in user to the code that reads the AI keys', () => {
    for (const { file, code } of files) {
      expect(code, file).not.toMatch(
        /load(?:AiConfig|EmbeddingsKey)\(\s*(?:supabase|createClient\(\))\s*,/,
      )
    }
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
