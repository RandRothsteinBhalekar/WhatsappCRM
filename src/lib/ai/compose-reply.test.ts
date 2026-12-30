import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AiError, type AiConfig } from './types'

const h = vi.hoisted(() => ({
  generateReply: vi.fn(),
  retrieveCatalogue: vi.fn(),
}))

vi.mock('./generate', () => ({
  generateReply: h.generateReply,
  AUTO_REPLY_RATE_LIMIT_WAIT_MS: 40_000,
}))
vi.mock('./knowledge', () => ({ retrieveKnowledge: vi.fn(async () => []) }))
vi.mock('@/lib/woocommerce/retrieve-products', async (orig) => ({
  ...(await orig<typeof import('@/lib/woocommerce/retrieve-products')>()),
  retrieveCatalogue: h.retrieveCatalogue,
}))

import { fixtureProduct, fixtureSnapshot } from '@/lib/woocommerce/catalogue-fixtures'
import { buildSnapshot } from '@/lib/woocommerce/catalogue'
import { planConversation } from '@/lib/woocommerce/query-planner'
import { selectFromCatalogue, type ProductRetrieval } from '@/lib/woocommerce/retrieve-products'
import { composeGroundedReply } from './compose-reply'

const snap = fixtureSnapshot()

function orderRetrieval(): ProductRetrieval {
  const turns = ['What is comforters?', 'Ok looks good need to place order']
  const plan = planConversation(turns, { designs: snap.designs })
  const sel = selectFromCatalogue(snap.items, plan)
  return {
    configured: true,
    plan,
    ...sel,
    excerpts: sel.items.map((item) => item.name),
    isKnownPermalink: snap.isKnownPermalink,
  }
}

const config: AiConfig = {
  provider: 'openai',
  model: 'gpt-test',
  baseUrl: null,
  apiKey: 'sk-test',
  systemPrompt: null,
  isActive: true,
  autoReplyEnabled: true,
  autoReplyMaxPerConversation: 20,
  handoffAgentId: null,
  embeddingsApiKey: null,
}

beforeEach(() => {
  h.generateReply.mockReset()
  h.retrieveCatalogue.mockReset()
})

describe('composeGroundedReply — order', () => {
  it('sends the checkout link instead of pausing when the model hands off', async () => {
    const retrieval = orderRetrieval()
    h.retrieveCatalogue.mockResolvedValue(retrieval)
    h.generateReply.mockResolvedValue({ text: '', handoff: true, usage: null })

    const reply = await composeGroundedReply({
      db: {} as never,
      accountId: 'acct',
      config,
      messages: [{ role: 'user', content: 'Ok looks good need to place order' }],
      mode: 'auto_reply',
    })

    expect(reply.handoff).toBe(false)
    expect(reply.outcome).toBe('fallback')
    expect(reply.text).toContain(`checkout/?add-to-cart=${retrieval.items[0].id}`)
    expect(reply.text).not.toMatch(/full name|delivery address/i)
    expect(reply.text).toMatch(/card details/i)
    expect(reply.buyButton?.body).toContain(retrieval.items[0].name)
    expect(reply.buyButton?.body).not.toMatch(/https?:/)
    expect(h.generateReply).toHaveBeenCalledOnce()
  })

  it('keeps the model wording above the Buy now button', async () => {
    const retrieval = orderRetrieval()
    const item = retrieval.items[0]
    const body = `Great choice! 😊 The ${item.name} is ${item.priceLabel}. Tap Buy now to check out.`
    h.retrieveCatalogue.mockResolvedValue(retrieval)
    h.generateReply.mockResolvedValue({ text: body, handoff: false, usage: null })
    const reply = await composeGroundedReply({
      db: {} as never,
      accountId: 'acct',
      config,
      messages: [{ role: 'user', content: 'Ok looks good need to place order' }],
      mode: 'auto_reply',
    })
    expect(reply.buyButton?.body).toBe(body)
    expect(reply.buyButton?.fallbackText).toContain(`add-to-cart=${item.id}`)
    expect(h.generateReply.mock.calls[0][0].systemPrompt).not.toContain('add-to-cart=')
  })

  it('keeps the checkout link in a draft for an agent', async () => {
    const retrieval = orderRetrieval()
    h.retrieveCatalogue.mockResolvedValue(retrieval)
    h.generateReply.mockResolvedValue({ text: 'Great choice!', handoff: false, usage: null })
    const reply = await composeGroundedReply({
      db: {} as never,
      accountId: 'acct',
      config,
      messages: [{ role: 'user', content: 'Ok looks good need to place order' }],
      mode: 'draft',
    })
    expect(reply.buyButton).toBeUndefined()
    expect(reply.text).toContain(`add-to-cart=${retrieval.items[0].id}`)
  })
})

describe('composeGroundedReply — design-list browse', () => {
  function browseRetrieval(question: string): ProductRetrieval {
    const plan = planConversation(['Do you have comforters?', question], { designs: snap.designs })
    const sel = selectFromCatalogue(snap.items, plan)
    return {
      configured: true,
      plan,
      ...sel,
      excerpts: sel.items.map((item) => item.name),
      isKnownPermalink: snap.isKnownPermalink,
    }
  }

  it('sends the product list instead of pausing when the model hands off a design question', async () => {
    const retrieval = browseRetrieval('What difference designs do you have ?')
    expect(retrieval.plan.intent).toBe('browse')
    expect(retrieval.items.length).toBeGreaterThan(0)
    h.retrieveCatalogue.mockResolvedValue(retrieval)
    h.generateReply.mockResolvedValue({ text: '[[HANDOFF]]', handoff: true, usage: null })

    const reply = await composeGroundedReply({
      db: {} as never,
      accountId: 'acct',
      config,
      messages: [
        { role: 'user', content: 'Do you have comforters?' },
        { role: 'assistant', content: 'Blossom Haven Comforter – Lilac Spring' },
        { role: 'user', content: 'What difference designs do you have ?' },
      ],
      mode: 'auto_reply',
    })

    expect(reply.handoff).toBe(false)
    expect(reply.outcome).toBe('fallback')
    expect(reply.text).toContain(retrieval.items[0].permalink)
  })

  it('answers from the catalogue instead of pausing when the model declines a product search twice', async () => {
    const turn = 'Heritage Motif in king, any with stars or animals on it?'
    const plan = planConversation([turn], { designs: snap.designs })
    const sel = selectFromCatalogue(snap.items, plan)
    h.retrieveCatalogue.mockResolvedValue({
      configured: true,
      plan,
      ...sel,
      excerpts: sel.items.map((item) => item.name),
      isKnownPermalink: snap.isKnownPermalink,
    })
    h.generateReply.mockResolvedValue({ text: '[[HANDOFF]]', handoff: true, usage: null })

    const reply = await composeGroundedReply({
      db: {} as never,
      accountId: 'acct',
      config,
      messages: [{ role: 'user', content: turn }],
      mode: 'auto_reply',
    })

    expect(plan.intent).toBe('search')
    expect(sel.match).toBe('exact')
    expect(reply.handoff).toBe(false)
    expect(reply.outcome).toBe('fallback')
    expect(reply.text).toContain(sel.items[0].permalink)
    expect(h.generateReply).toHaveBeenCalledTimes(2)
  })

  it('still pauses on a bulk order instead of sending a product list', async () => {
    const turn = 'I need 20 queen comforters, any bulk price?'
    const plan = planConversation([turn], { designs: snap.designs })
    const sel = selectFromCatalogue(snap.items, plan)
    h.retrieveCatalogue.mockResolvedValue({
      configured: true,
      plan,
      ...sel,
      excerpts: sel.items.map((item) => item.name),
      isKnownPermalink: snap.isKnownPermalink,
    })
    h.generateReply.mockResolvedValue({ text: '[[HANDOFF]]', handoff: true, usage: null })

    const reply = await composeGroundedReply({
      db: {} as never,
      accountId: 'acct',
      config,
      messages: [{ role: 'user', content: turn }],
      mode: 'auto_reply',
    })

    expect(plan.intent).toBe('search')
    expect(reply.handoff).toBe(true)
    expect(reply.handoffReason).toBe('team_only')
    expect(h.generateReply).not.toHaveBeenCalled()
  })

  it('still drafts a bulk order reply for the agent', async () => {
    const turn = 'Wholesale pricing for 50 queen comforters?'
    const plan = planConversation([turn], { designs: snap.designs })
    const sel = selectFromCatalogue(snap.items, plan)
    h.retrieveCatalogue.mockResolvedValue({
      configured: true,
      plan,
      ...sel,
      excerpts: sel.items.map((item) => item.name),
      isKnownPermalink: snap.isKnownPermalink,
    })
    h.generateReply.mockResolvedValue({ text: 'Our team will send wholesale pricing shortly.', handoff: false, usage: null })

    const reply = await composeGroundedReply({
      db: {} as never,
      accountId: 'acct',
      config,
      messages: [{ role: 'user', content: turn }],
      mode: 'draft',
    })

    expect(reply.handoff).toBe(false)
    expect(reply.text).toContain('wholesale pricing')
  })

  it('still pauses when a design question also asks for a person', async () => {
    h.retrieveCatalogue.mockResolvedValue(browseRetrieval('What designs do you have? I want to speak to a manager'))
    h.generateReply.mockResolvedValue({ text: '[[HANDOFF]]', handoff: true, usage: null })

    const reply = await composeGroundedReply({
      db: {} as never,
      accountId: 'acct',
      config,
      messages: [{ role: 'user', content: 'What designs do you have? I want to speak to a manager' }],
      mode: 'auto_reply',
    })

    expect(reply.handoff).toBe(true)
  })
})

describe('composeGroundedReply — relation to the quoted product', () => {
  it('answers "same colour, different pattern" with other designs in the same colour, not the colour list', async () => {
    const quoteName = 'Prism Luxe 3-Piece Quilt Cover Set – Blush Rose (Queen, pink)'
    const turns = [`[Customer replied to: "${quoteName}"]\nI want same color but different pattern`]
    const plan = planConversation(turns, { designs: snap.designs })
    const sel = selectFromCatalogue(snap.items, plan)
    const retrieval: ProductRetrieval = {
      configured: true,
      plan,
      ...sel,
      excerpts: sel.items.map((item) => item.name),
      isKnownPermalink: snap.isKnownPermalink,
    }
    h.retrieveCatalogue.mockResolvedValue(retrieval)
    // The model hands off on a product question; the catalogue answer must carry it.
    h.generateReply.mockResolvedValue({ text: '', handoff: true, usage: null })

    const reply = await composeGroundedReply({
      db: {} as never,
      accountId: 'acct',
      config,
      messages: [{ role: 'user', content: turns[0] }],
      mode: 'auto_reply',
    })

    expect(reply.handoff).toBe(false)
    expect(reply.outcome).toBe('fallback')
    expect(reply.text).toContain('Wildflower Whisper')
    expect(reply.text).not.toMatch(/Prism Luxe/)
    expect(h.retrieveCatalogue).toHaveBeenCalledWith(
      expect.anything(),
      'acct',
      turns,
      expect.objectContaining({ anchorUrls: [] }),
    )
  })
})

describe('composeGroundedReply — provider failure', () => {
  const providerDown = () =>
    new AiError('Gemini is overloaded', { code: 'provider_error', status: 502, retryable: true })

  function retrievalFor(turns: string[]): ProductRetrieval {
    const plan = planConversation(turns, { designs: snap.designs })
    const sel = selectFromCatalogue(snap.items, plan)
    return {
      configured: true,
      plan,
      ...sel,
      excerpts: sel.items.map((item) => item.name),
      isKnownPermalink: snap.isKnownPermalink,
    }
  }

  it('answers a product question from the catalogue when the provider fails', async () => {
    const retrieval = retrievalFor(['Do you have comforters?', 'What difference designs do you have ?'])
    h.retrieveCatalogue.mockResolvedValue(retrieval)
    h.generateReply.mockRejectedValue(providerDown())

    const reply = await composeGroundedReply({
      db: {} as never,
      accountId: 'acct',
      config,
      messages: [
        { role: 'user', content: 'Do you have comforters?' },
        { role: 'user', content: 'What difference designs do you have ?' },
      ],
      mode: 'auto_reply',
    })

    expect(reply.handoff).toBe(false)
    expect(reply.outcome).toBe('fallback')
    expect(reply.text).toContain(retrieval.items[0].permalink)
  })

  it('hands off with reason provider_error when there is no product answer to give', async () => {
    h.retrieveCatalogue.mockResolvedValue(retrievalFor(['Hi']))
    h.generateReply.mockRejectedValue(providerDown())

    const reply = await composeGroundedReply({
      db: {} as never,
      accountId: 'acct',
      config,
      messages: [{ role: 'user', content: 'Hi' }],
      mode: 'auto_reply',
    })

    expect(reply.handoff).toBe(false)
    expect(reply.handoffReason).toBe('provider_error')
    expect(reply.text).toMatch(/size or product/i)
  })

  it('does not pause a cash-on-delivery question the model tried to hand off', async () => {
    h.retrieveCatalogue.mockResolvedValue(retrievalFor(['Do you do cash on delivery?']))
    h.generateReply.mockResolvedValue({ text: '[[HANDOFF]]', handoff: true, usage: null })

    const reply = await composeGroundedReply({
      db: {} as never,
      accountId: 'acct',
      config,
      messages: [{ role: 'user', content: 'Do you do cash on delivery?' }],
      mode: 'auto_reply',
    })

    expect(reply.handoff).toBe(false)
    expect(reply.text).toMatch(/can't confirm/i)
  })

  it('keeps throwing in draft mode so the agent sees the error', async () => {
    h.retrieveCatalogue.mockResolvedValue(retrievalFor(['Hi']))
    h.generateReply.mockRejectedValue(providerDown())

    await expect(
      composeGroundedReply({
        db: {} as never,
        accountId: 'acct',
        config,
        messages: [{ role: 'user', content: 'Hi' }],
        mode: 'draft',
      }),
    ).rejects.toMatchObject({ code: 'provider_error' })
  })
})

describe('composeGroundedReply — quoted colour ask', () => {
  function lavenderRetrieval(): ProductRetrieval {
    const products = [
      fixtureProduct(20, 'Botanic Bloom 5-Piece Bedsheet Set – Garden Mist', 'queen', 119),
      fixtureProduct(21, 'Botanic Bloom 5-Piece Bedsheet Set – Sage Meadow', 'queen', 119),
    ]
    const snap = buildSnapshot('https://shop.example', products, 0)
    const turn =
      '[Customer replied to: "Botanic Bloom 5-Piece Bedsheet Set – Garden Mist"]\nNeed in lavender color?'
    const plan = planConversation([turn], { designs: snap.designs })
    const sel = selectFromCatalogue(snap.items, plan)
    return {
      configured: true,
      plan,
      ...sel,
      excerpts: sel.items.map((item) => item.name),
      isKnownPermalink: snap.isKnownPermalink,
    }
  }

  it('answers from the catalogue when the model hands off on a colour ask', async () => {
    const retrieval = lavenderRetrieval()
    h.retrieveCatalogue.mockResolvedValue(retrieval)
    h.generateReply.mockResolvedValue({ text: '[[HANDOFF]]', handoff: true, usage: null })

    const reply = await composeGroundedReply({
      db: {} as never,
      accountId: 'acct',
      config,
      messages: [
        {
          role: 'user',
          content:
            '[Customer replied to: "Botanic Bloom 5-Piece Bedsheet Set – Garden Mist"]\nNeed in lavender color?',
        },
      ],
      mode: 'auto_reply',
    })

    expect(retrieval.match).toBe('none')
    expect(reply.handoff).toBe(false)
    expect(reply.outcome).toBe('fallback')
    expect(reply.text).toMatch(/do not have/i)
    expect(reply.text).toMatch(/Botanic Bloom/)
    expect(reply.text).toContain('https://shop.example/product/')
    expect(h.generateReply).toHaveBeenCalledTimes(2)
  })

  it('sends the model retry when it hands off and then answers', async () => {
    const retrieval = lavenderRetrieval()
    h.retrieveCatalogue.mockResolvedValue(retrieval)
    const answer = `We don't have Botanic Bloom in lavender, sorry. The closest is Garden Mist: ${retrieval.items[0].permalink}`
    h.generateReply
      .mockResolvedValueOnce({ text: '[[HANDOFF]]', handoff: true, usage: null })
      .mockResolvedValueOnce({ text: answer, handoff: false, usage: null })

    const reply = await composeGroundedReply({
      db: {} as never,
      accountId: 'acct',
      config,
      messages: [
        {
          role: 'user',
          content:
            '[Customer replied to: "Botanic Bloom 5-Piece Bedsheet Set – Garden Mist"]\nNeed in lavender color?',
        },
      ],
      mode: 'auto_reply',
    })

    expect(reply.handoff).toBe(false)
    expect(reply.outcome).toBe('retried')
    expect(reply.text).toContain("We don't have Botanic Bloom in lavender")
    expect(reply.usages).toHaveLength(2)
    expect(h.generateReply.mock.calls[1][0].systemPrompt).toMatch(/Do not hand off this time/)
  })

  it('still pauses when the customer asks for a person', async () => {
    h.retrieveCatalogue.mockResolvedValue(lavenderRetrieval())
    h.generateReply.mockResolvedValue({ text: '[[HANDOFF]]', handoff: true, usage: null })

    const reply = await composeGroundedReply({
      db: {} as never,
      accountId: 'acct',
      config,
      messages: [
        {
          role: 'user',
          content:
            '[Customer replied to: "Botanic Bloom 5-Piece Bedsheet Set – Garden Mist"]\nCan I speak to a manager?',
        },
      ],
      mode: 'auto_reply',
    })

    expect(reply.handoff).toBe(true)
    expect(reply.text).toBe('')
  })
})

describe('composeGroundedReply — pillowcases', () => {
  it('says pillow covers are not sold separately and does not call the model', async () => {
    const turns = ['Sorry I need only pillow covers only']
    const plan = planConversation(turns, { designs: snap.designs })
    const sel = selectFromCatalogue(snap.items, plan)
    h.retrieveCatalogue.mockResolvedValue({
      configured: true,
      plan,
      ...sel,
      excerpts: sel.items.map((item) => item.name),
      isKnownPermalink: snap.isKnownPermalink,
    })

    const reply = await composeGroundedReply({
      db: {} as never,
      accountId: 'acct',
      config,
      messages: [{ role: 'user', content: turns[0] }],
      mode: 'auto_reply',
    })

    expect(reply.handoff).toBe(false)
    expect(reply.text).toMatch(/not sold on their own/i)
    expect(reply.text).not.toMatch(/https?:\/\//)
    expect(h.generateReply).not.toHaveBeenCalled()
  })
})
