import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import { sql } from '@/lib/db/client'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { purgeConversations, purgeIdleChatsForAllAccounts } from './purge-chats'

/**
 * Real database + real storage folder. Opt-in: CHAT_PURGE_LIVE=1.
 *
 * Seeds its own contacts, one chat with a text and a photo, and a deal on
 * that chat. Purges only that chat through the production admin client, then
 * checks: the chat and its messages are gone, the contact and the deal stay
 * (deal unlinked), the photo file is deleted, and other chats are untouched.
 * Everything it created is removed in afterAll, including the contacts.
 */
const live = process.env.CHAT_PURGE_LIVE === '1'

describe.skipIf(!live)('live chat purge against the local database', () => {
  const tag = `purge-live-${Date.now()}`
  // Contact phones are digits and unique per account, so use numeric ones.
  const phone = `9${String(Date.now()).slice(-11)}`
  const stalePhone = `8${String(Date.now()).slice(-11)}`
  const mediaRoot = path.resolve(process.env.MEDIA_ROOT || path.join('data', 'media'))

  let accountId = ''
  let userId = ''
  let contactId = ''
  let conversationId = ''
  let staleContactId = ''
  let staleConversationId = ''
  let dealId: string | null = null
  let pipelineIdCreated: string | null = null
  let mediaFile = ''
  let mediaObject = ''

  beforeAll(async () => {
    const [seed] = await sql()`
      select account_id, user_id from contacts where account_id is not null limit 1
    `
    accountId = seed.account_id as string
    userId = seed.user_id as string

    const [contact] = await sql()`
      insert into contacts (user_id, account_id, phone, name)
      values (${userId}, ${accountId}, ${phone}, 'Purge test')
      returning id
    `
    contactId = contact.id as string

    const [conv] = await sql()`
      insert into conversations (user_id, account_id, contact_id, last_message_at, last_message_text)
      values (${userId}, ${accountId}, ${contactId}, now(), 'photo')
      returning id
    `
    conversationId = conv.id as string

    mediaObject = `account-${accountId}/inbound/${tag}.jpg`
    mediaFile = path.join(mediaRoot, 'chat-media', ...mediaObject.split('/'))
    await fs.mkdir(path.dirname(mediaFile), { recursive: true })
    await fs.writeFile(mediaFile, 'photo-bytes')

    await sql()`
      insert into messages (conversation_id, sender_type, content_type, content_text)
      values (${conversationId}, 'customer', 'text', 'hello')
    `
    await sql()`
      insert into messages (conversation_id, sender_type, content_type, content_text, media_url)
      values (${conversationId}, 'customer', 'image', 'photo',
              ${`/api/media/chat-media/${mediaObject}`})
    `

    // A deal on this chat. It must survive the purge with the link cleared.
    let [pipeline] = await sql()`
      select p.id as pipeline_id, s.id as stage_id
      from pipelines p join pipeline_stages s on s.pipeline_id = p.id
      where p.account_id = ${accountId}
      limit 1
    `
    if (!pipeline) {
      const [created] = await sql()`
        insert into pipelines (user_id, account_id, name)
        values (${userId}, ${accountId}, ${tag})
        returning id
      `
      pipelineIdCreated = created.id as string
      const [stage] = await sql()`
        insert into pipeline_stages (pipeline_id, name, position)
        values (${pipelineIdCreated}, 'Test', 0)
        returning id
      `
      pipeline = { pipeline_id: pipelineIdCreated, stage_id: stage.id }
    }
    const [deal] = await sql()`
      insert into deals (user_id, account_id, pipeline_id, stage_id, contact_id, conversation_id, title)
      values (${userId}, ${accountId}, ${pipeline.pipeline_id}, ${pipeline.stage_id},
              ${contactId}, ${conversationId}, ${tag})
      returning id
    `
    dealId = deal.id as string

    // A second, long-idle chat for the retention pass (dry run only).
    const [stale] = await sql()`
      insert into contacts (user_id, account_id, phone, name)
      values (${userId}, ${accountId}, ${stalePhone}, 'Purge stale')
      returning id
    `
    staleContactId = stale.id as string
    const [staleConv] = await sql()`
      insert into conversations (user_id, account_id, contact_id, last_message_at)
      values (${userId}, ${accountId}, ${staleContactId}, '2025-01-01T00:00:00Z')
      returning id
    `
    staleConversationId = staleConv.id as string
  })

  afterAll(async () => {
    await sql()`delete from deals where id = ${dealId}`.catch(() => undefined)
    await sql()`delete from conversations where id in ${sql()([conversationId, staleConversationId].filter(Boolean))}`.catch(() => undefined)
    await sql()`delete from contacts where id in ${sql()([contactId, staleContactId].filter(Boolean))}`.catch(() => undefined)
    if (pipelineIdCreated) {
      await sql()`delete from pipelines where id = ${pipelineIdCreated}`.catch(() => undefined)
    }
    await fs.rm(mediaFile, { force: true }).catch(() => undefined)
  })

  async function conversationCount(): Promise<number> {
    const [row] = await sql()`select count(*)::int as n from conversations where account_id = ${accountId}`
    return row.n as number
  }

  it('dry run reports the chat, its messages and its photo, and deletes nothing', async () => {
    const before = await conversationCount()
    const dry = await purgeConversations(supabaseAdmin(), {
      accountId,
      conversationIds: [conversationId],
      dryRun: true,
    })
    expect(dry).toMatchObject({ dryRun: true, conversations: 1, messages: 2, files: 1 })

    const [still] = await sql()`select id from conversations where id = ${conversationId}`
    expect(still).toBeTruthy()
    expect(await conversationCount()).toBe(before)
    await expect(fs.access(mediaFile)).resolves.toBeUndefined()
  })

  it('clears the chat: messages gone, contact and deal kept, photo removed', async () => {
    const before = await conversationCount()
    const result = await purgeConversations(supabaseAdmin(), {
      accountId,
      conversationIds: [conversationId],
    })
    expect(result).toMatchObject({ dryRun: false, conversations: 1, messages: 2, files: 1 })

    const [conv] = await sql()`select id from conversations where id = ${conversationId}`
    expect(conv).toBeUndefined()

    const [msgs] = await sql()`select count(*)::int as n from messages where conversation_id = ${conversationId}`
    expect(msgs.n).toBe(0)

    const [contact] = await sql()`select id from contacts where id = ${contactId}`
    expect(contact).toBeTruthy()

    if (dealId) {
      const [deal] = await sql()`select id, conversation_id from deals where id = ${dealId}`
      expect(deal).toBeTruthy()
      expect(deal.conversation_id).toBeNull()
    }

    await expect(fs.access(mediaFile)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await conversationCount()).toBe(before - 1)
  })

  it('retention dry run finds the idle chat and deletes nothing', async () => {
    const results = await purgeIdleChatsForAllAccounts(supabaseAdmin(), { dryRun: true })
    const mine = results.find((r) => r.accountId === accountId)
    expect(mine).toBeTruthy()
    expect(mine!.error).toBeUndefined()
    expect(mine!.conversations).toBeGreaterThanOrEqual(1)

    const [stale] = await sql()`select id from conversations where id = ${staleConversationId}`
    expect(stale).toBeTruthy()
  })
})
