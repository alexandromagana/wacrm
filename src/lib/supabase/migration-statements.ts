import path from 'node:path'

// Reads supabase/migrations for the tests that replay them. There is no
// Postgres in the test run, so those tests work out the end state from
// the SQL text. Not used by the app.

export const migrationsDir = path.resolve(
  process.cwd(),
  'supabase/migrations',
)

// Splits a migration into lower-cased statements with comments dropped
// and quoted text blanked out, so a `security definer` or a GRANT inside
// a function body, a string or a comment never reads as its own.
export function splitStatements(sql: string): string[] {
  const dollarQuote = /\$[A-Za-z_]*\$/y
  const statements: string[] = []
  let current = ''
  let i = 0

  const push = () => {
    const statement = current.replace(/\s+/g, ' ').trim().toLowerCase()
    if (statement) statements.push(statement)
    current = ''
  }

  while (i < sql.length) {
    const char = sql[i]
    dollarQuote.lastIndex = i
    const tag = char === '$' ? dollarQuote.exec(sql)?.[0] : undefined

    if (sql.startsWith('--', i)) {
      const end = sql.indexOf('\n', i)
      i = end === -1 ? sql.length : end
    } else if (sql.startsWith('/*', i)) {
      const end = sql.indexOf('*/', i + 2)
      i = end === -1 ? sql.length : end + 2
    } else if (tag) {
      const end = sql.indexOf(tag, i + tag.length)
      i = end === -1 ? sql.length : end + tag.length
      current += ' $$ '
    } else if (char === "'" || char === '"') {
      // A doubled quote inside reads as one literal ending and the next
      // starting, which blanks (or keeps) the same text either way.
      const end = sql.indexOf(char, i + 1)
      const next = end === -1 ? sql.length : end + 1
      current += char === '"' ? sql.slice(i, next) : " '' "
      i = next
    } else if (char === ';') {
      push()
      i++
    } else {
      current += char
      i++
    }
  }
  push()
  return statements
}
