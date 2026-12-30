import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { AiConfig } from './types'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

// Shared, hoisted mock state so the module mocks can close over it.
const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  buildConversationContext: vi.fn(),
  retrieveKnowledge: vi.fn(),
  retrieveCatalogue: vi.fn(),
  generateReply: vi.fn(),
  engineSendText: vi.fn(),
  engineSendMedia: vi.fn(),
  engineSendCtaUrl: vi.fn(),
  loadAccountMetaCredentials: vi.fn(),
  sendTypingIndicator: vi.fn(),
  enrollStockWaitlist: vi.fn(),
  enrollPurchaseFollowup: vi.fn(),
  state: {
    conv: null as Record<string, unknown> | null,
    autoResponders: [] as { id: string }[],
    claim: true as boolean,
    updatePayload: null as Record<string, unknown> | null,
    rpcCalls: [] as { name: string; args: unknown }[],
    latestInbound: [] as { message_id: string; created_at?: string; content_type?: string }[],
  },
}))

vi.mock('./config', () => ({ loadAiConfig: h.loadAiConfig }))
vi.mock('./context', () => ({
  buildConversationContext: h.buildConversationContext,
  loadSentPhotoUrls: vi.fn().mockResolvedValue([]),
}))
vi.mock('./knowledge', () => ({ retrieveKnowledge: h.retrieveKnowledge }))
vi.mock('@/lib/woocommerce/retrieve-products', async (orig) => ({
  ...(await orig<typeof import('@/lib/woocommerce/retrieve-products')>()),
  retrieveCatalogue: h.retrieveCatalogue,
}))
vi.mock('./generate', () => ({
  generateReply: h.generateReply,
  AUTO_REPLY_RATE_LIMIT_WAIT_MS: 40_000,
}))
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendText: h.engineSendText,
  engineSendMedia: h.engineSendMedia,
  engineSendCtaUrl: h.engineSendCtaUrl,
  loadAccountMetaCredentials: h.loadAccountMetaCredentials,
}))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTypingIndicator: h.sendTypingIndicator,
}))
vi.mock('@/lib/woocommerce/waitlist', () => ({
  enrollStockWaitlist: h.enrollStockWaitlist,
}))
vi.mock('@/lib/woocommerce/purchase-followup', () => ({
  enrollPurchaseFollowup: h.enrollPurchaseFollowup,
  cancelPurchaseFollowup: vi.fn(),
}))
vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      if (table === 'automations') {
        // .select().eq().eq().in().limit() → active auto-responders
        const chain = {
          select: () => chain,
          eq: () => chain,
          in: () => chain,
          limit: () =>
            Promise.resolve({ data: h.state.autoResponders, error: null }),
        }
        return chain
      }
      if (table === 'messages') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          order: () => chain,
          limit: () =>
            Promise.resolve({ data: h.state.latestInbound, error: null }),
        }
        return chain
      }
      if (table === 'contacts') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: () =>
                Promise.resolve({
                  data: { marketing_opt_out_at: null },
                  error: null,
                }),
            }),
          }),
        }
      }
      if (table === 'woocommerce_configs') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: () =>
                Promise.resolve({
                  data: { is_active: true, followup_enabled: true },
                  error: null,
                }),
            }),
          }),
        }
      }
      // conversations
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: () =>
              Promise.resolve({ data: h.state.conv, error: null }),
          }),
        }),
        update: (payload: Record<string, unknown>) => {
          h.state.updatePayload = payload
          return { eq: () => Promise.resolve({ error: null }) }
        },
      }
    },
    rpc: (name: string, args: unknown) => {
      h.state.rpcCalls.push({ name, args })
      return Promise.resolve({ data: h.state.claim, error: null })
    },
  }),
}))

import { dispatchInboundToAiReply } from './auto-reply'
import { productImageCaption } from './product-images'
import { fixtureSnapshot } from '@/lib/woocommerce/catalogue-fixtures'
import { planConversation } from '@/lib/woocommerce/query-planner'
import {
  formatCatalogueExcerpt,
  selectFromCatalogue,
  type ProductRetrieval,
} from '@/lib/woocommerce/retrieve-products'

const snap = fixtureSnapshot()

function retrieval(turns: string[], configured = true): ProductRetrieval {
  const plan = planConversation(turns, { designs: snap.designs })
  const sel = selectFromCatalogue(snap.items, plan)
  return {
    configured,
    plan,
    ...sel,
    excerpts: sel.items.map(formatCatalogueExcerpt),
    isKnownPermalink: snap.isKnownPermalink,
  }
}

const NO_STORE = retrieval([], false)

const ARGS = {
  accountId: 'acct-1',
  conversationId: 'conv-1',
  contactId: 'contact-1',
  configOwnerUserId: 'user-1',
  inboundMessageId: 'wamid.inbound-1',
}

function aiConfig(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai',
    model: 'gpt-test',
    baseUrl: null,
    apiKey: 'sk-test',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: true,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    ...overrides,
  }
}

beforeEach(() => {
  __resetRateLimitForTests()
  h.state.conv = {
    assigned_agent_id: null,
    ai_autoreply_disabled: false,
    ai_reply_count: 0,
  }
  h.state.autoResponders = []
  h.state.claim = true
  h.state.updatePayload = null
  h.state.rpcCalls = []
  h.state.latestInbound = [{ message_id: 'wamid.inbound-1' }]
  h.loadAiConfig.mockResolvedValue(aiConfig())
  h.buildConversationContext.mockResolvedValue([{ role: 'user', content: 'hi' }])
  h.retrieveKnowledge.mockResolvedValue([])
  h.retrieveCatalogue.mockResolvedValue(NO_STORE)
  h.generateReply.mockResolvedValue({ text: 'Hello!', handoff: false })
  h.engineSendText.mockResolvedValue({ whatsapp_message_id: 'm1' })
  h.engineSendMedia.mockResolvedValue({ whatsapp_message_id: 'm-media' })
  h.engineSendCtaUrl.mockResolvedValue({ whatsapp_message_id: 'm-cta' })
  h.enrollPurchaseFollowup.mockResolvedValue({ enrolled: true, rowId: 'f1' })
  h.loadAccountMetaCredentials.mockResolvedValue({
    phoneNumberId: 'pn-1',
    accessToken: 'tok',
  })
  h.sendTypingIndicator.mockResolvedValue(undefined)
  h.enrollStockWaitlist.mockResolvedValue({ enrolled: true, rowId: 'w1' })
})

describe('dispatchInboundToAiReply — eligibility gates', () => {
  it('claims a slot and sends on the happy path', async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.rpcCalls).toEqual([
      {
        name: 'claim_ai_reply_slot',
        args: { conversation_id: 'conv-1', max_replies: 3 },
      },
    ])
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
  })

  it('enrolls a restock waitlist and strips the sentinel before send', async () => {
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'Notify me when Herbarium is back' },
    ])
    h.retrieveCatalogue.mockResolvedValue(retrieval(['Notify me for Herbarium']))
    h.generateReply.mockResolvedValue({
      text: 'Sure! [[WAITLIST:14]] We will notify you.',
      handoff: false,
    })
    await dispatchInboundToAiReply(ARGS)
    expect(h.enrollStockWaitlist).toHaveBeenCalledWith(
      expect.objectContaining({ productId: 14, conversationId: 'conv-1' }),
    )
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Sure! We will notify you.',
      }),
    )
  })

  it('does not enroll or claim a waitlist signup the customer did not ask for', async () => {
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'I want the Herbarium set' },
    ])
    h.retrieveCatalogue.mockResolvedValue(retrieval(['I want the Herbarium set']))
    h.generateReply.mockResolvedValue({
      text: "Herbarium is out of stock, but I've added you to the waitlist! [[WAITLIST:14]]",
      handoff: false,
    })
    await dispatchInboundToAiReply(ARGS)
    expect(h.enrollStockWaitlist).not.toHaveBeenCalled()
    const sent = h.engineSendText.mock.calls[0][0].text as string
    expect(sent.startsWith('Herbarium is out of stock!')).toBe(true)
    expect(sent).toContain("Would you like me to let you know when it's back in stock?")
    expect(sent).not.toMatch(/added you/i)
  })

  it('sends product images and strips IMAGE sentinels before text send', async () => {
    const cat = retrieval(['share pictures of Heritage Motif'])
    h.retrieveCatalogue.mockResolvedValue(cat)
    const withImages = cat.items.filter((i) => i.imageUrl).slice(0, 2)
    expect(withImages.length).toBeGreaterThanOrEqual(1)
    h.generateReply.mockResolvedValue({
      text: `Here are the designs [[IMAGE:${withImages[0].id}]] ${
        withImages[1] ? `[[IMAGE:${withImages[1].id}]]` : ''
      } ${withImages[0].permalink}`,
      handoff: false,
    })
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.not.stringContaining('IMAGE'),
      }),
    )
    expect(h.engineSendMedia).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'image',
        link: withImages[0].imageUrl,
        caption: productImageCaption(withImages[0]),
        aiGenerated: true,
      }),
    )
    if (withImages[1]) {
      expect(h.engineSendMedia).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'image',
          link: withImages[1].imageUrl,
          caption: productImageCaption(withImages[1]),
        }),
      )
    }
  })

  it('keeps the link out of the intro when that product is sent as a photo', async () => {
    const cat = retrieval(['share pictures of Heritage Motif'])
    const item = cat.items.find((i) => i.imageUrl)!
    h.retrieveCatalogue.mockResolvedValue(cat)
    h.generateReply.mockResolvedValue({
      text: `Here are the designs! [[IMAGE:${item.id}]] ${item.name} — ${item.permalink}`,
      handoff: false,
    })
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringMatching(/^Here are the designs!/),
      }),
    )
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.not.stringContaining(item.permalink) }),
    )
    expect(h.engineSendMedia).toHaveBeenCalledWith(
      expect.objectContaining({ caption: productImageCaption(item), link: item.imageUrl }),
    )
  })

  it('skips IMAGE ids that are missing or have no imageUrl', async () => {
    const cat = retrieval(['share pictures of Heritage Motif'])
    const known = cat.items.find((i) => i.imageUrl)
    expect(known).toBeTruthy()
    h.retrieveCatalogue.mockResolvedValue({
      ...cat,
      items: [{ ...known!, imageUrl: null }],
    })
    h.generateReply.mockResolvedValue({
      text: `Photos [[IMAGE:${known!.id}]] [[IMAGE:999999]] ${known!.permalink}`,
      handoff: false,
    })
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).toHaveBeenCalled()
    expect(h.engineSendMedia).not.toHaveBeenCalled()
  })

  it('still sends text when a product image send fails', async () => {
    const cat = retrieval(['share pictures of Heritage Motif'])
    const item = cat.items.find((i) => i.imageUrl)!
    h.retrieveCatalogue.mockResolvedValue(cat)
    h.generateReply.mockResolvedValue({
      text: `Here [[IMAGE:${item.id}]] ${item.permalink}`,
      handoff: false,
    })
    h.engineSendMedia.mockRejectedValueOnce(new Error('Meta media failed'))
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.any(String) }),
    )
    expect(h.engineSendMedia).toHaveBeenCalled()
  })

  it('sends the photo caption as text when the photo send fails', async () => {
    const cat = retrieval(['share pictures of Heritage Motif'])
    const item = cat.items.find((i) => i.imageUrl)!
    h.retrieveCatalogue.mockResolvedValue(cat)
    h.generateReply.mockResolvedValue({
      text: `Here [[IMAGE:${item.id}]]`,
      handoff: false,
    })
    h.engineSendMedia.mockRejectedValueOnce(new Error('Meta media failed'))
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: productImageCaption(item), aiGenerated: true }),
    )
    expect(productImageCaption(item)).toContain(item.permalink)
  })

  it('grounds the reply in retrieved knowledge', async () => {
    h.retrieveKnowledge.mockResolvedValue(['Returns accepted within 30 days.'])
    await dispatchInboundToAiReply(ARGS)
    expect(h.retrieveKnowledge).toHaveBeenCalled()
    const systemPrompt = h.generateReply.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).toContain('Returns accepted within 30 days.')
  })

  it('grounds the reply in live catalogue rows and facts', async () => {
    h.retrieveCatalogue.mockResolvedValue(retrieval(['Do you have Heritage Motif in king?']))
    await dispatchInboundToAiReply(ARGS)
    const systemPrompt = h.generateReply.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).toContain('Live product catalogue')
    expect(systemPrompt).toContain('Catalogue facts')
    expect(systemPrompt).toContain('Heritage Motif 7-Piece Set – Stone Grey')
  })

  it('plans products from earlier customer turns, not only the last line', async () => {
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'Give me bedspread under 100 dollars' },
      { role: 'assistant', content: 'Which size?' },
      { role: 'user', content: 'give me link' },
    ])
    await dispatchInboundToAiReply(ARGS)
    expect(h.retrieveCatalogue.mock.calls[0][2]).toEqual([
      'Give me bedspread under 100 dollars',
      'give me link',
    ])
  })

  it('retries once on an inventory refusal and sends the corrected reply', async () => {
    const r = retrieval(['Light orange color, queen size bed'])
    h.retrieveCatalogue.mockResolvedValue(r)
    h.generateReply
      .mockResolvedValueOnce({ text: "I don't have access to the live inventory.", handoff: false })
      .mockResolvedValueOnce({
        text: `Try Leafora Serenity in Marigold Ember, $89: ${r.items[0].permalink}`,
        handoff: false,
      })
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).toHaveBeenCalledTimes(2)
    expect(h.generateReply.mock.calls[1][0].systemPrompt).toContain('Correction:')
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining('Marigold Ember, $89') }),
    )
  })

  it('rolls the reply slot back when Meta send fails', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_reply_count: 1,
    }
    h.engineSendText.mockRejectedValue(new Error('Meta API error: Authentication Error'))
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.updatePayload).toEqual({ ai_reply_count: 0 })
  })

  it('falls back to the product list when the refusal repeats after the retry', async () => {
    const r = retrieval(['Do you have Heritage Motif in king?'])
    h.retrieveCatalogue.mockResolvedValue(r)
    h.generateReply.mockResolvedValue({
      text: "I don't have access to the live inventory to check stock levels.",
      handoff: false,
    })
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining(r.items[0].permalink) }),
    )
  })

  it('does not pause a thank-you when the model refuses inventory', async () => {
    h.retrieveCatalogue.mockResolvedValue({ ...retrieval(['Thanks!']), configured: true })
    h.generateReply.mockResolvedValue({
      text: 'I am unable to access the live inventory right now.',
      handoff: false,
    })
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.updatePayload?.ai_autoreply_disabled).not.toBe(true)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringMatching(/can't confirm|size or product/i) }),
    )
  })

  it('stands down when an active message-level automation exists', async () => {
    h.state.autoResponders = [{ id: 'auto-1' }]
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
  })

  it('does not send when the atomic slot claim loses the race', async () => {
    h.state.claim = false
    await dispatchInboundToAiReply(ARGS)
    // It still attempts the claim, but the send is skipped.
    expect(h.state.rpcCalls).toHaveLength(1)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when the slot claim is refused after a human takeover', async () => {
    h.state.claim = false
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(h.state.rpcCalls).toHaveLength(1)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('leaves the reply to the newer run when another inbound arrived', async () => {
    h.state.latestInbound = [{ message_id: 'wamid.inbound-2' }]
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.rpcCalls).toHaveLength(0)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('replies when the triggering inbound is still the latest', async () => {
    h.state.latestInbound = [{ message_id: 'wamid.inbound-1' }]
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('skips when AI is off / not configured', async () => {
    h.loadAiConfig.mockResolvedValue(null)
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when auto-reply is disabled for the account', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ autoReplyEnabled: false }))
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when a human agent is assigned', async () => {
    h.state.conv = {
      assigned_agent_id: 'agent-9',
      ai_autoreply_disabled: false,
      ai_reply_count: 0,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
  })

  it('skips when auto-reply was disabled on this conversation', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: true,
      ai_reply_count: 0,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when the per-conversation cap is reached', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_reply_count: 3,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('gives a returning customer a fresh reply allowance', async () => {
    h.state.conv = { assigned_agent_id: null, ai_autoreply_disabled: false, ai_reply_count: 3 }
    h.state.latestInbound = [{ message_id: 'wamid.inbound-1', created_at: '2020-01-01T00:00:00Z' }]
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.updatePayload).toEqual({ ai_reply_count: 0 })
    expect(h.engineSendText).toHaveBeenCalledOnce()
  })

  it('answers an unreadable message without calling the model', async () => {
    await dispatchInboundToAiReply({ ...ARGS, cannedReply: 'Please type that.' })
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(expect.objectContaining({ text: 'Please type that.' }))
  })

  it('still replies when only a button tap arrived after', async () => {
    h.state.latestInbound = [{ message_id: 'wamid.tap', content_type: 'interactive' }, { message_id: 'wamid.inbound-1' }]
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).toHaveBeenCalledOnce()
  })

  it('does not confirm a waitlist signup that failed', async () => {
    h.buildConversationContext.mockResolvedValue([{ role: 'user', content: 'Notify me when Herbarium is back' }])
    h.retrieveCatalogue.mockResolvedValue(retrieval(['Notify me for Herbarium']))
    h.generateReply.mockResolvedValue({ text: 'Sure! [[WAITLIST:14]] We will notify you.', handoff: false })
    h.enrollStockWaitlist.mockResolvedValue({ enrolled: false, failed: true })
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText.mock.calls[0][0].text).toMatch(/couldn't set up/)
  })

  it('skips when there is nothing to reply to', async () => {
    h.buildConversationContext.mockResolvedValue([])
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
  })
})

describe('dispatchInboundToAiReply — typing indicator (#527)', () => {
  it('shows "typing…" on the inbound wamid before calling the LLM', async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(h.loadAccountMetaCredentials).toHaveBeenCalledWith(
      expect.anything(),
      'acct-1',
    )
    expect(h.sendTypingIndicator).toHaveBeenCalledTimes(1)
    expect(h.sendTypingIndicator).toHaveBeenCalledWith({
      phoneNumberId: 'pn-1',
      accessToken: 'tok',
      messageId: 'wamid.inbound-1',
    })
    // Ordering: the indicator goes out while the customer waits on the
    // model, not after the reply is already generated.
    const typingOrder = h.sendTypingIndicator.mock.invocationCallOrder[0]
    const llmOrder = h.generateReply.mock.invocationCallOrder[0]
    expect(typingOrder).toBeLessThan(llmOrder)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('still sends the reply when the indicator request fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.sendTypingIndicator.mockRejectedValue(new Error('Meta API error: 400'))
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('typing indicator failed'),
      expect.any(Error),
    )
    warn.mockRestore()
  })

  it('still sends the reply when the WhatsApp credentials cannot be loaded', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.loadAccountMetaCredentials.mockRejectedValue(
      new Error('WhatsApp not configured for this account'),
    )
    await dispatchInboundToAiReply(ARGS)
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('skips the indicator when no inbound wamid is supplied', async () => {
    const { inboundMessageId: _omit, ...legacyArgs } = ARGS
    void _omit
    await dispatchInboundToAiReply(legacyArgs)
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(h.loadAccountMetaCredentials).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('does not fire when a gate short-circuits before the LLM', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ autoReplyEnabled: false }))
    await dispatchInboundToAiReply(ARGS)
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(h.loadAccountMetaCredentials).not.toHaveBeenCalled()
  })
})

describe('dispatchInboundToAiReply — serialization', () => {
  it('waits for the first turn to finish before the second reads context', async () => {
    const order: string[] = []
    let releaseCompose!: () => void
    const hold = new Promise<void>((r) => {
      releaseCompose = r
    })
    h.generateReply.mockImplementation(async () => {
      order.push('compose-start')
      await hold
      order.push('compose-end')
      return { text: 'Hello', handoff: false }
    })
    h.engineSendText.mockImplementation(async () => {
      order.push('send')
    })

    const first = dispatchInboundToAiReply({ ...ARGS, inboundMessageId: 'wamid.a' })
    // Let the first turn reach compose.
    await vi.waitFor(() => expect(order).toContain('compose-start'))
    const second = dispatchInboundToAiReply({ ...ARGS, inboundMessageId: 'wamid.b' })
    // Second must not compose until first finishes.
    await new Promise((r) => setTimeout(r, 20))
    expect(order.filter((x) => x === 'compose-start')).toHaveLength(1)
    releaseCompose()
    await Promise.all([first, second])
    expect(order.filter((x) => x === 'compose-start')).toHaveLength(2)
    expect(order.indexOf('send')).toBeLessThan(
      order.lastIndexOf('compose-start'),
    )
  })
})

describe('dispatchInboundToAiReply — handoff', () => {
  it('disables auto-reply, writes a summary, and confirms handoff to the customer', async () => {
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'I want to speak to a person' },
    ])
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringMatching(/team|someone/i) }),
    )
    expect(h.state.rpcCalls).toHaveLength(0)
    expect(h.state.updatePayload).toMatchObject({ ai_autoreply_disabled: true })
    expect(h.state.updatePayload?.ai_handoff_summary).toContain(
      'AI agent handed off',
    )
    // No handoff target configured → conversation left unassigned.
    expect(h.state.updatePayload).not.toHaveProperty('assigned_agent_id')
  })

  it('routes to the configured handoff agent on handoff', async () => {
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'I want to speak to a person' },
    ])
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffAgentId: 'agent-7' }))
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.updatePayload).toMatchObject({
      ai_autoreply_disabled: true,
      assigned_agent_id: 'agent-7',
    })
  })
})

describe('dispatchInboundToAiReply — buy button and follow-up', () => {
  it('sends a one-product order reply as a single Buy now message', async () => {
    const comforter = snap.items.find((item) => item.type === 'comforter')!
    const cat = retrieval([
      'What is comforters?',
      'Ok I like the olive Grover comforter',
      'Ok looks good need to place order',
    ])
    h.retrieveCatalogue.mockResolvedValue({
      ...cat,
      plan: { ...cat.plan, intent: 'order' },
      items: [comforter],
    })
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'Ok looks good need to place order' },
    ])
    h.generateReply.mockResolvedValue({
      text: `You can checkout here: https://shop.example/checkout/?add-to-cart=${comforter.id}`,
      handoff: false,
    })
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendCtaUrl).toHaveBeenCalledWith(
      expect.objectContaining({
        displayText: 'Buy now',
        url: `https://shop.example/checkout/?add-to-cart=${comforter.id}`,
      }),
    )
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.engineSendCtaUrl.mock.calls[0][0].bodyText).not.toMatch(/https?:/)
    expect(h.enrollPurchaseFollowup).toHaveBeenCalledWith(
      expect.objectContaining({
        target: expect.objectContaining({
          checkoutUrl: `https://shop.example/checkout/?add-to-cart=${comforter.id}`,
        }),
      }),
    )
  })

  it('sends the checkout link as text when the button fails', async () => {
    const cat = retrieval(['What is comforters?', 'Ok looks good need to place order'])
    h.retrieveCatalogue.mockResolvedValue(cat)
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'Ok looks good need to place order' },
    ])
    h.generateReply.mockResolvedValue({ text: 'Great choice! Tap Buy now.', handoff: false })
    h.engineSendCtaUrl.mockRejectedValueOnce(new Error('rejected'))
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).toHaveBeenCalledOnce()
    const sent = h.engineSendText.mock.calls[0][0].text as string
    expect(sent).toContain(`add-to-cart=${cat.items[0].id}`)
    expect(sent).not.toMatch(/Buy now/)
    expect(h.enrollPurchaseFollowup).toHaveBeenCalled()
  })

  it('does not send a Buy button when several products still fit', async () => {
    const cat = retrieval(['I want to place an order'])
    h.retrieveCatalogue.mockResolvedValue({
      ...cat,
      plan: { ...cat.plan, intent: 'order' },
      items: snap.items.filter((item) => item.inStock).slice(0, 3),
    })
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'I want to place an order' },
    ])
    h.generateReply.mockResolvedValue({
      text: 'Which one should I add to checkout?',
      handoff: false,
    })
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendCtaUrl).not.toHaveBeenCalled()
  })

  it('queues a next-day follow-up when a product link was shown', async () => {
    const cat = retrieval(['Olive Grove comforter price?'])
    const item = cat.items.find((row) => row.inStock) ?? snap.items[9]
    h.retrieveCatalogue.mockResolvedValue({ ...cat, items: [item] })
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'Olive Grove comforter price?' },
    ])
    h.generateReply.mockResolvedValue({
      text: `${item.name} is $129. ${item.permalink}`,
      handoff: false,
    })
    await dispatchInboundToAiReply(ARGS)
    expect(h.enrollPurchaseFollowup).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-1',
        target: expect.objectContaining({
          checkoutUrl: `https://shop.example/checkout/?add-to-cart=${item.id}`,
        }),
      }),
    )
  })
})
