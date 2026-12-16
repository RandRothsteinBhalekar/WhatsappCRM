import type { SupabaseClient } from '@/lib/db/supabase-types'
import {
  buildOrderReply,
  retrieveCatalogue,
  type CatalogueCustomer,
  type ProductRetrieval,
} from '@/lib/woocommerce/retrieve-products'
import { buildProductListReply, guardProductReply, productUrls } from '@/lib/woocommerce/reply-guard'
import { buildSystemPrompt } from './defaults'
import { AUTO_REPLY_RATE_LIMIT_WAIT_MS, generateReply } from './generate'
import { asksForTeamOnly, mustHandOff } from './handoff-message'
import { retrieveKnowledge } from './knowledge'
import {
  lastBotTurnProductUrls,
  latestUserMessage,
  previousAssistantMessage,
  previousAssistantMessages,
  productUrlsInMessages,
  recentCustomerTurns,
} from './query'
import {
  AiError,
  type AiConfig,
  type AiUsage,
  type ChatMessage,
  type GenerateResult,
} from './types'

export type ComposeOutcome =
  /** Model text sent as-is (possibly with unknown links removed / links appended). */
  | 'model'
  /** Model text from the corrective retry. */
  | 'retried'
  /** Deterministic product list after a repeated refusal. */
  | 'fallback'
  | 'handoff'

export interface ComposedReply {
  text: string
  handoff: boolean
  /** Why the bot handed off: the model's sentinel, an empty draft, or a guard reason. */
  handoffReason?: string
  outcome: ComposeOutcome
  /** One entry per provider call (2 after a retry). */
  usages: (AiUsage | null)[]
  retrieval: ProductRetrieval
}

/**
 * Knowledge + live catalogue retrieval → prompt → generate → guard, with
 * at most one corrective retry. Shared by auto-reply, draft and the
 * playground so all three answer a customer identically. Never sends or
 * writes anything; callers own delivery, handoff side effects and usage
 * logging.
 */
export async function composeGroundedReply(args: {
  db: SupabaseClient
  accountId: string
  config: AiConfig
  messages: ChatMessage[]
  mode: 'draft' | 'auto_reply'
  /** When set, name and phone already on the contact are added to an order reply. */
  contactId?: string | null
}): Promise<ComposedReply> {
  const { db, accountId, config, messages, mode } = args

  const previousAssistant = previousAssistantMessage(messages)
  const previousAssistants = previousAssistantMessages(messages)
  const shownUrls = productUrlsInMessages(messages)
  const [knowledge, retrieval] = await Promise.all([
    retrieveKnowledge(db, accountId, config, latestUserMessage(messages)),
    loadContact(db, args.contactId).then((customer) =>
      retrieveCatalogue(db, accountId, recentCustomerTurns(messages), {
        citedPermalinks: productUrls(previousAssistant ?? ''),
        customer,
        anchorUrls: lastBotTurnProductUrls(messages),
        shownUrls,
      }),
    ),
  ])

  if (retrieval.plan.unsupportedProduct === 'pillowcase' && retrieval.headline) {
    return {
      text: retrieval.headline,
      handoff: false,
      outcome: 'fallback',
      usages: [],
      retrieval,
    }
  }

  const systemPrompt = buildSystemPrompt({
    userPrompt: config.systemPrompt,
    mode,
    knowledge,
    products: retrieval.excerpts,
    catalogueFacts: retrieval.facts,
  })
  const sharedUrls = shownUrls
  const usages: (AiUsage | null)[] = []
  const handoff = (reason: string): ComposedReply => {
    // The model reaches for the handoff sentinel whenever it is unsure.
    // Only a human request, a bulk/custom order, or a complaint that already
    // has an order number should actually pause the thread.
    if (!mustHandOff(messages)) {
      const alt = orderReply() ?? catalogueReply()
      if (alt) return { ...alt, handoffReason: reason }
      const last = latestUserMessage(messages)
      const text = isComplaintTurn(last)
        ? "I'm sorry about this. Please send your order number, and a photo if something arrived damaged, and I'll pass it to the team."
        : "I don't have that detail here, so I can't confirm it. Tell me the size or product you want and I'll help with that."
      return { text, handoff: false, outcome: 'fallback', handoffReason: reason, usages, retrieval }
    }
    return {
      text: '',
      handoff: true,
      handoffReason: reason,
      outcome: 'handoff',
      usages,
      retrieval,
    }
  }
  // Bulk, trade and custom orders are the team's call. A reply that says
  // "our team can help" without pausing the bot never reaches the team.
  if (mode === 'auto_reply' && asksForTeamOnly(messages)) return handoff('team_only')
  // Buying is not a reason to pause the bot. A handoff or an empty draft
  // becomes the checkout message instead.
  const orderReply = (): ComposedReply | null => {
    if (retrieval.plan.intent !== 'order') return null
    return {
      text: buildOrderReply(retrieval.items, retrieval.customer),
      handoff: false,
      outcome: 'fallback',
      usages,
      retrieval,
    }
  }
  // The model often emits the handoff sentinel on "do you have this in
  // lavender?" even when the catalogue facts already answer it. Answer
  // instead of pausing the thread. A request for a human still pauses, and
  // so do bulk and custom orders: a product list does not answer those.
  const intent = retrieval.plan.intent
  const answerableProductAsk =
    retrieval.configured &&
    (intent === 'search' || intent === 'browse' || intent === 'colors' || intent === 'sizes') &&
    !asksForHuman(messages) &&
    !asksForTeamOnly(messages)
  const catalogueReply = (): ComposedReply | null => {
    if (!answerableProductAsk) return null
    const list = buildProductListReply(retrieval)
    const miss =
      retrieval.match === 'none'
        ? retrieval.facts.find((fact) =>
            /\b(?:do not have|do not stock|is not available|is not in another|is not stocked|nothing in|nothing else)\b/i.test(
              fact,
            ),
          )
        : undefined
    const text = [miss, list].filter(Boolean).join('\n\n').trim()
    if (!text) return null
    return { text, handoff: false, outcome: 'fallback', usages, retrieval }
  }
  const insteadOfHandoff = (reason: string): ComposedReply => {
    const alt = orderReply() ?? catalogueReply()
    // Keep the original failure reason so callers (live tests, logs) can
    // tell a provider outage from a deliberate catalogue list.
    if (alt) return { ...alt, handoffReason: reason }
    return handoff(reason)
  }

  const maxRateLimitWaitMs = mode === 'auto_reply' ? AUTO_REPLY_RATE_LIMIT_WAIT_MS : undefined
  // A provider failure that survives generateReply's retries must not leave
  // the customer with silence. In auto-reply it becomes the catalogue answer
  // or a handoff; drafts keep the error so the agent sees it.
  const callModel = async (prompt: string): Promise<GenerateResult | null> => {
    try {
      return await generateReply({ config, systemPrompt: prompt, messages, maxRateLimitWaitMs })
    } catch (err) {
      if (mode === 'auto_reply' && err instanceof AiError) {
        console.warn(`[ai] provider call failed (${err.code}); answering without the model`)
        return null
      }
      throw err
    }
  }
  const first = await callModel(systemPrompt)
  if (!first) return insteadOfHandoff('provider_error')
  usages.push(first.usage)
  if (first.handoff || !first.text.trim()) {
    const reason = first.handoff ? 'model' : 'empty'
    if (!answerableProductAsk) return insteadOfHandoff(reason)
    // A bare product list drops whatever the catalogue lacks ("any with
    // stars?"). One more try lets the reply say so before the closest picks.
    const again = await callModel(`${systemPrompt}\n\n${ANSWER_INSTEAD_OF_HANDOFF}`)
    if (!again) return insteadOfHandoff(reason)
    usages.push(again.usage)
    if (again.handoff || !again.text.trim()) {
      // The catalogue still answers a product question. Pausing the thread
      // here leaves the customer with nobody, which is worse than the closest
      // in-stock rows (facts already say when the exact ask is missing).
      return insteadOfHandoff(reason)
    }
    const checked = guardProductReply({
      text: again.text,
      retrieval,
      previousAssistant,
      previousAssistants,
      sharedUrls,
      allowRetry: false,
    })
    if (checked.action !== 'send') return insteadOfHandoff(reason)
    return {
      text: checked.text,
      handoff: false,
      outcome: checked.fallback ? 'fallback' : 'retried',
      usages,
      retrieval,
    }
  }

  const verdict = guardProductReply({
    text: first.text,
    retrieval,
    previousAssistant,
    previousAssistants,
    sharedUrls,
    allowRetry: true,
  })
  if (verdict.action === 'send') {
    return {
      text: verdict.text,
      handoff: false,
      outcome: verdict.fallback ? 'fallback' : 'model',
      usages,
      retrieval,
    }
  }
  if (verdict.action === 'handoff') return insteadOfHandoff(verdict.reason)

  const second = await callModel(`${systemPrompt}\n\n${verdict.instruction}`)
  if (!second) return insteadOfHandoff('provider_error')
  usages.push(second.usage)
  if (second.handoff || !second.text.trim()) {
    return insteadOfHandoff(second.handoff ? 'model_retry' : 'empty_retry')
  }

  const final = guardProductReply({
    text: second.text,
    retrieval,
    previousAssistant,
    previousAssistants,
    sharedUrls,
    allowRetry: false,
  })
  if (final.action !== 'send') {
    return insteadOfHandoff(final.action === 'handoff' ? final.reason : 'retry_unresolved')
  }
  return {
    text: final.text,
    handoff: false,
    outcome: final.fallback ? 'fallback' : 'retried',
    usages,
    retrieval,
  }
}

const ANSWER_INSTEAD_OF_HANDOFF =
  'Do not hand off this time. The customer asked about our products and the catalogue facts above are what we stock. If they asked for something the facts do not show (a print, motif, colour, size, material or feature), say plainly that we do not have it, then offer the closest products listed above. If they also asked about gift wrapping, cash on delivery, pickup or a delivery date and the knowledge base does not confirm it, say you cannot confirm that part and do not guess. Never invent products, prices or policies.'

function isComplaintTurn(text: string): boolean {
  return /\b(?:torn|damaged|defect(?:ive)?|broken|wrong\s+item|faded|refund|return|exchange|nikal gaya|came out)\b/i.test(
    text,
  )
}

const ASKS_HUMAN_RE =
  /\b(?:human|person|agent|someone|somebody|staff|manager|call\s+me|speak|talk|insaan|kisi\s+se\s+baat|baat\s+karni)\b/i

/** The customer asked for a person. That still pauses the bot. */
function asksForHuman(messages: ChatMessage[]): boolean {
  const last = latestUserMessage(messages)
  const quoted = last.match(/^\[Customer replied to: "[^"\n]*"\]\s*/i)?.[0] ?? ''
  return ASKS_HUMAN_RE.test(last.slice(quoted.length))
}

async function loadContact(
  db: SupabaseClient,
  contactId: string | null | undefined,
): Promise<CatalogueCustomer | null> {
  if (!contactId) return null
  try {
    const { data, error } = await db
      .from('contacts')
      .select('name, phone')
      .eq('id', contactId)
      .maybeSingle()
    if (error || !data) return null
    const row = data as { name?: string | null; phone?: string | null }
    const name = typeof row.name === 'string' ? row.name.trim() : ''
    const phone = typeof row.phone === 'string' ? row.phone.trim() : ''
    if (!name && !phone) return null
    return { name: name || null, phone: phone || null }
  } catch (err) {
    console.error('[ai] contact lookup for order reply failed:', err)
    return null
  }
}
