import { existsSync, readFileSync } from 'node:fs'
import pg from 'pg'

function readDotEnv(path) {
  if (!existsSync(path)) return {}
  const out = {}
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/)
    if (!match) continue
    out[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2')
  }
  return out
}

const env = { ...readDotEnv('.env.local'), ...readDotEnv('.env.development.local') }
const client = new pg.Client({ connectionString: env.DATABASE_URL })
await client.connect()
const result = await client.query('select system_prompt from ai_configs')
for (const row of result.rows) {
  const text = row.system_prompt
  console.log(`PROMPT_LEN ${text ? text.length : 0}`)
  console.log('---PROMPT---')
  console.log(text ?? '(empty)')
  console.log('---END---')
}
await client.end()
