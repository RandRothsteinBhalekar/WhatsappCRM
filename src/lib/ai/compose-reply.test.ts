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
    expect(reply.text).toMatch(/full name and delivery address/i)
    expect(reply.text).toMatch(/card details/i)
    expect(h.generateReply).toHaveBeenCalledOnce()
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

    expect(reply.handoff).toBe(true)
    expect(reply.handoffReason).toBe('provider_error')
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
    expect(h.generateReply).toHaveBeenCalledOnce()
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
