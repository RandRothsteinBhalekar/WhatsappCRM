#!/usr/bin/env node
/**
 * Replay scripted customer journeys through the real WhatsApp webhook on
 * localhost. Signs payloads with META_APP_SECRET so the route accepts them.
 *
 *   node scripts/replay-whatsapp.mjs
 *   REPLAY_JOURNEY=today node scripts/replay-whatsapp.mjs
 *
 * Requires: .env.local (DATABASE_URL, META_APP_SECRET), npm run dev on :3000,
 * and an active whatsapp_config row.
 */
import { createHmac, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import pg from 'pg'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function readDotEnv(filePath) {
  if (!existsSync(filePath)) return {}
  const out = {}
  for (const line of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/)
    if (!match) continue
    out[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2')
  }
  return out
}

const env = { ...readDotEnv(path.join(root, '.env.local')), ...process.env }
const WEBHOOK_URL = env.REPLAY_WEBHOOK_URL || 'http://localhost:3000/api/whatsapp/webhook'
const SECRET = env.META_APP_SECRET
const DATABASE_URL = env.DATABASE_URL
if (!SECRET) throw new Error('META_APP_SECRET missing from .env.local')
if (!DATABASE_URL) throw new Error('DATABASE_URL missing from .env.local')

const JOURNEYS = {
  today: {
    name: 'Today chat replay',
    turns: [
      { text: 'Hi nameste' },
      {
        // Simulate post-enrichment photo text (Meta media download is not
        // replayed — the AI path still sees the same grounded caption).
        text:
          'Customer sent a product photo. Caption: This pattern and color?\n\n' +
          '[Photo looks like: Type: quilt cover set; Colour: white; Pattern: pink botanical floral]\n' +
          '[Closest catalogue match: Vintage Ink Bloom 7-Piece Set – Rosewood Petal]',
      },
      { text: 'different products?' },
      { text: 'Show different pattern images?' },
    ],
  },
  hinglish: {
    name: 'Hinglish king rate',
    turns: [{ text: 'King ka rate kya hai bhai' }],
  },
  pics: {
    name: 'Pics please',
    turns: [
      { text: 'Show me Heritage Motif in king' },
      { text: 'pics please' },
    ],
  },
  fastfollow: {
    name: 'Fast follow-up (serialization)',
    // Second turn is posted 1s after the first bot bubble — verifies the
    // per-conversation queue so "pics please" does not re-send the same photos.
    turns: [
      { text: 'Show me Heritage Motif in king' },
      { text: 'pics please', delayAfterPreviousMs: 1000 },
    ],
  },
  stop: {
    name: 'STOP opt-out',
    turns: [{ text: 'STOP' }],
  },
  human: {
    name: 'Ask for a human',
    turns: [{ text: 'I want to talk to a person' }],
  },
}

const wanted = process.env.REPLAY_JOURNEY
  ? [process.env.REPLAY_JOURNEY]
  : Object.keys(JOURNEYS)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Wait until no new bot rows appear for quietMs (max maxMs). */
async function waitForQuiet(pool, conversationId, afterTs, { quietMs = 8000, maxMs = 120000 } = {}) {
  const started = Date.now()
  let lastCount = -1
  let quietSince = Date.now()
  let rows = []
  while (Date.now() - started < maxMs) {
    await sleep(1000)
    const res = await pool.query(
      `select content_text, content_type from messages
       where conversation_id = $1 and sender_type = 'bot'
         and created_at > $2::timestamptz
       order by created_at asc`,
      [conversationId, afterTs],
    )
    rows = res.rows
    if (rows.length !== lastCount) {
      lastCount = rows.length
      quietSince = Date.now()
      continue
    }
    if (rows.length > 0 && Date.now() - quietSince >= quietMs) break
  }
  return rows
}

function sign(body) {
  const hex = createHmac('sha256', SECRET).update(body).digest('hex')
  return `sha256=${hex}`
}

function inboundPayload({ phoneNumberId, from, text, wamid, mediaId }) {
  const message = {
    from,
    id: wamid,
    timestamp: String(Math.floor(Date.now() / 1000)),
    type: mediaId ? 'image' : 'text',
  }
  if (mediaId) {
    message.image = { id: mediaId, caption: text || '' }
  } else {
    message.text = { body: text }
  }
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'replay-entry',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: {
                display_phone_number: '0000000000',
                phone_number_id: phoneNumberId,
              },
              contacts: [{ profile: { name: 'Replay Tester' }, wa_id: from }],
              messages: [message],
            },
          },
        ],
      },
    ],
  }
}

async function main() {
  const pool = new pg.Pool({ connectionString: DATABASE_URL })
  const { rows: configs } = await pool.query(
    `select phone_number_id, account_id from whatsapp_config limit 1`,
  )
  if (!configs[0]) throw new Error('No whatsapp_config row')
  const { phone_number_id: phoneNumberId, account_id: accountId } = configs[0]

  // Prefer the contact from today's test chat; fall back to any contact.
  const { rows: contacts } = await pool.query(
    `select c.id, c.phone, conv.id as conversation_id
     from contacts c
     join conversations conv on conv.contact_id = c.id
     where c.account_id = $1 and c.phone = '919344870594'
     limit 1`,
    [accountId],
  )
  let contact = contacts[0]
  if (!contact) {
    const { rows } = await pool.query(
      `select c.id, c.phone, conv.id as conversation_id
       from contacts c
       join conversations conv on conv.contact_id = c.id
       where c.account_id = $1
       order by conv.last_message_at desc nulls last
       limit 1`,
      [accountId],
    )
    contact = rows[0]
  }
  if (!contact) throw new Error('No contact/conversation to replay against')

  const backupDir = path.join(
    root,
    'data',
    'backups',
    `replay-${new Date().toISOString().slice(0, 10)}`,
  )
  mkdirSync(backupDir, { recursive: true })

  const report = [`# WhatsApp webhook replay`, '', `Contact ${contact.phone}`, '']

  for (const key of wanted) {
    const journey = JOURNEYS[key]
    if (!journey) {
      console.warn(`Unknown journey ${key}, skipping`)
      continue
    }
    console.log(`\n=== ${journey.name} ===`)

    // Settle any late Meta media from the previous journey before clearing.
    await waitForQuiet(pool, contact.conversation_id, new Date(0).toISOString(), {
      quietMs: 10_000,
      maxMs: 30_000,
    })

    // Backup then clear the thread so journeys don't share context.
    const { rows: prior } = await pool.query(
      `select id, sender_type, content_type, content_text, created_at
       from messages where conversation_id = $1 order by created_at`,
      [contact.conversation_id],
    )
    writeFileSync(
      path.join(backupDir, `${key}-before.json`),
      JSON.stringify(prior, null, 2),
    )
    await pool.query(`delete from messages where conversation_id = $1`, [
      contact.conversation_id,
    ])
    await pool.query(
      `update conversations
       set ai_reply_count = 0, ai_autoreply_disabled = false,
           assigned_agent_id = null, ai_handoff_summary = null
       where id = $1`,
      [contact.conversation_id],
    )

    // Clear opt-out from a prior STOP journey so later AI turns still fire.
    await pool.query(
      `update contacts set marketing_opt_out_at = null where id = $1`,
      [contact.id],
    )

    report.push(`## ${journey.name}`, '')
    for (const turn of journey.turns) {
      if (turn.delayAfterPreviousMs) await sleep(turn.delayAfterPreviousMs)

      const { rows: mark } = await pool.query(`select now() as ts`)
      const afterTs = mark[0].ts

      const wamid = `wamid.replay.${randomUUID()}`
      const payload = inboundPayload({
        phoneNumberId,
        from: contact.phone,
        text: turn.text,
        wamid,
        mediaId: null,
      })
      const body = JSON.stringify(payload)
      const res = await fetch(WEBHOOK_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': sign(body),
        },
        body,
      })
      console.log(`  → ${turn.text.slice(0, 60)}  [${res.status}]`)
      if (!res.ok) {
        report.push(`**Customer:** ${turn.text}`, '', `_webhook ${res.status}_`, '')
        continue
      }

      const rows = await waitForQuiet(pool, contact.conversation_id, afterTs, {
        quietMs: 8_000,
        maxMs: 120_000,
      })
      const botText = rows
        .map((r) => `[${r.content_type}] ${r.content_text ?? ''}`)
        .join('\n')
      const photoCount = rows.filter((r) => r.content_type === 'image').length
      console.log(
        `  ← ${photoCount} photo(s); ${(botText.slice(0, 140) || '(no bot reply)').replace(/\n/g, ' / ')}`,
      )
      report.push(
        `**Customer:** ${turn.text}`,
        '',
        `**Bot:** (${photoCount} photo(s))\n\n${botText || '_no reply_'}`,
        '',
      )
      if (!botText) {
        report.push(
          '_Aborted: no bot message persisted. Check the Next.js log for Meta send failures (OAuthException / code 190 usually means the WhatsApp access token needs refreshing in Settings)._',
          '',
        )
        console.error(
          '\nNo bot reply after webhook 200 — likely Meta access token auth failure. Refresh the WhatsApp token in Settings, then re-run.',
        )
        mkdirSync(path.join(root, 'test-results'), { recursive: true })
        writeFileSync(
          path.join(root, 'test-results', 'whatsapp-replay.md'),
          `${report.join('\n')}\n`,
        )
        await pool.end()
        process.exit(2)
      }
    }
  }

  mkdirSync(path.join(root, 'test-results'), { recursive: true })
  writeFileSync(
    path.join(root, 'test-results', 'whatsapp-replay.md'),
    `${report.join('\n')}\n`,
  )
  console.log('\nWrote test-results/whatsapp-replay.md')
  await pool.end()
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
