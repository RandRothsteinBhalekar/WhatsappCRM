import type { SupabaseClient } from '@/lib/db/supabase-types'
import {
  buildOrderReply,
  quantityNote,
  retrieveCatalogue,
  type ProductRetrieval,
} from '@/lib/woocommerce/retrieve-products'
import {
  buyButtonReply,
  orderBuyTarget,
  type BuyButtonReply,
} from '@/lib/woocommerce/buy-button'
import { buildProductListReply, guardProductReply, productUrls } from '@/lib/woocommerce/reply-guard'
import { approvedInstructions, claimRetryInstruction, unsupportedClaim } from './claim-guard'
import { asksForHuman, customerWords, endsPurchase, isComplaint, isHinglish, isTracking } from './customer-intent'
import { hesitates } from '@/lib/woocommerce/shopper-language'
import { buildSystemPrompt } from './defaults'
import { AUTO_REPLY_RATE_LIMIT_WAIT_MS, generateReply } from './generate'
import { acceptsHandoffOffer, asksForTeamOnly, mustHandOff, openSupportIssue } from './handoff-message'
import { retrieveKnowledge } from './knowledge'
import {
  asksToBeNotified,
  lastBotTurnProductUrls,
  latestUserMessage,
  previousAssistantMessage,
  previousAssistantMessages,
  productUrlsInMessages,
  recentCustomerTurns,
  repliesBeforeTurns,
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
  /** Auto-reply only: send this one button message instead of `text`. */
  buyButton?: BuyButtonReply
}

interface ComposeArgs {
  db: SupabaseClient
  accountId: string
  config: AiConfig
  messages: ChatMessage[]
  mode: 'draft' | 'auto_reply'
}

/**
 * Knowledge + live catalogue retrieval → prompt → generate → guard, with
 * at most one corrective retry. Shared by auto-reply, draft and the
 * playground so all three answer a customer identically. Never sends or
 * writes anything; callers own delivery, handoff side effects and usage
 * logging.
 */
export async function composeGroundedReply(args: ComposeArgs): Promise<ComposedReply> {
  const reply = await composeReply(args)
  if (args.mode === 'auto_reply' && reply.text && openSupportIssue(args.messages)) {
    reply.text = reply.text.replace(/\b(?:so\s+(?:that\s+)?i\s+can|(?:and\s+)?i(?:['’]ll|\s+will))\s+(?:check|look\s+(?:into|up)|track)(?:\s+(?:on|into|up))?(?:\s+(?:that|this|it|your\s+order|the\s+status))?(?:\s+for\s+you)?/i, (m) => (/^so/i.test(m) ? 'so our team can check it' : 'and our team can check it'))
  }
  if (args.mode !== 'auto_reply' || reply.handoff || !reply.text.trim()) return reply
  const target = orderBuyTarget(reply.retrieval, reply.text)
  if (!target) return reply
  const quantity = reply.retrieval.plan.quantity
  const buy = buyButtonReply(target, reply.text, reply.retrieval.plan.hinglish)
  if (quantity && quantity > 1 && !/quantity|cart|मात्रा/i.test(buy.body)) {
    const note = quantityNote(quantity)
    if (buy.body.length + note.length < 1000) buy.body = `${buy.body}\n\n${note}`
    if (!buy.fallbackText.includes(note)) buy.fallbackText = `${buy.fallbackText}\n\n${note}`
  }
  return { ...reply, buyButton: buy }
}

/** Facts and rows for a reply that gets a button: the model is given no URL to copy. */
function withoutLinks(lines: string[]): string[] {
  return lines.map((line) =>
    line
      .replace(/Checkout link, with the item already added: \S+?\.(?=\s|$)\s*/, '')
      .replace('Confirm the name, price, and this exact URL.', 'Confirm the name and price.')
      .replace(/\s*\|\s*(?:Checkout: )?https?:\/\/\S+/g, '')
      .replace(/\s*\|\s*Image URL[^|]*/g, ''),
  )
}

async function composeReply(args: ComposeArgs): Promise<ComposedReply> {
  const { db, accountId, config, messages, mode } = args

  const previousAssistant = previousAssistantMessage(messages)
  const previousAssistants = previousAssistantMessages(messages)
  const shownUrls = productUrlsInMessages(messages)
  const turns = recentCustomerTurns(messages)
  const repliesBefore = repliesBeforeTurns(messages)
  // "yes" means whatever the bot just offered.
  turns.forEach((turn, i) => {
    if (i === 0 || !ACCEPTS_RE.test(turn)) return
    if (acceptsOrderOffer(turn, repliesBefore[i])) turns[i] = 'I want to buy this'
    else if (PHOTO_OFFER_RE.test(repliesBefore[i] ?? '')) turns[i] = 'photos please'
  })
  const last = latestUserMessage(messages)
  const words = customerWords(last)
  // "How long will it take?" only makes sense next to the message before it.
  const knowledgeAsk = words.split(/\s+/).length <= 6 && turns.length > 1 ? `${customerWords(turns[turns.length - 2])} ${words}` : words || last
  const [knowledge, retrieval] = await Promise.all([
    retrieveKnowledge(db, accountId, config, knowledgeAsk),
    retrieveCatalogue(db, accountId, turns, {
      repliesBefore,
      notify: mode === 'auto_reply' && asksToBeNotified(messages),
      citedPermalinks: productUrls(previousAssistant ?? ''),
      anchorUrls: lastBotTurnProductUrls(messages),
      shownUrls,
    }),
  ])

  // A request for a person, a bulk order or a complaint with its order
  // number always reaches the team, whatever the model would have said.
  if (mode === 'auto_reply' && mustHandOff(messages)) {
    const reason = asksForTeamOnly(messages) ? 'team_only' : asksForHuman(last) || acceptsHandoffOffer(messages) ? 'human' : 'support'
    return { text: '', handoff: true, handoffReason: reason, outcome: 'handoff', usages: [], retrieval }
  }

  if (retrieval.plan.notify && retrieval.answer) {
    return { text: retrieval.answer, handoff: false, outcome: 'model', usages: [], retrieval }
  }

  if (retrieval.plan.unsupportedProduct === 'pillowcase' && retrieval.headline) {
    return {
      text: retrieval.headline,
      handoff: false,
      outcome: 'fallback',
      usages: [],
      retrieval,
    }
  }

  const buyButton = mode === 'auto_reply' && orderBuyTarget(retrieval) != null
  const hinglish = isHinglish(words) || (words.split(/\s+/).length <= 5 && isHinglish(turns.slice(-3).join(' ')))
  if (hinglish) retrieval.plan.hinglish = true
  const issue = retrieval.plan.intent === 'none' ? openSupportIssue(messages) : null
  const guidance: string[] = []
  if (/[\u0900-\u097F]/.test(words)) guidance.push('Write the whole reply in Hindi, in Devanagari script, even where examples are in English.')
  else if (hinglish) guidance.push('Write the whole reply in Hinglish (Hindi in Latin letters), as the customer does, even where examples are in English.')
  if (issue) {
    guidance.push(
      issue === 'complaint'
        ? `The customer has a problem with an order. Apologise briefly and ask for their order number${turns.some((t) => /Customer sent a product photo/.test(t)) ? ' (they already sent a photo, so do not ask for one)' : ', and a photo if something is damaged'}. Say our team will look into it; do not say you will check it yourself. Do not sell anything.`
        : 'The customer is asking about an existing order. Ask for their order number so our team can check it. Do not guess its status or say that you will check it yourself.',
    )
  } else if (retrieval.plan.intent === 'none' && (endsPurchase(words) || hesitates(words))) {
    guidance.push('The customer is pausing, declining or has already ordered. Reply briefly and warmly. Do not list products or push.')
  }
  const systemPrompt = buildSystemPrompt({
    userPrompt: config.systemPrompt,
    mode,
    knowledge,
    products: buyButton ? withoutLinks(retrieval.excerpts) : retrieval.excerpts,
    catalogueFacts: buyButton ? withoutLinks(retrieval.facts) : retrieval.facts,
    buyButton,
    store: retrieval.store,
    guidance,
    focused: retrieval.focused && retrieval.plan.pick == null,
  })
  const claims = {
    retrieval,
    approved: [approvedInstructions(config.systemPrompt), ...knowledge].join('\n'),
    customer: turns.join('\n'),
    latest: words,
    history: previousAssistants.join('\n'),
  }
  const checkClaims =
    mode === 'auto_reply' && retrieval.store
      ? (text: string) => {
          const claim = unsupportedClaim(text, claims)
          return claim ? claimRetryInstruction(claim) : null
        }
      : undefined
  const sharedUrls = shownUrls
  const usages: (AiUsage | null)[] = []
  const handoff = (reason: string): ComposedReply => {
    // The model reaches for the handoff sentinel whenever it is unsure.
    // Only a human request, a bulk/custom order, or a complaint that already
    // has an order number should actually pause the thread.
    if (!mustHandOff(messages)) {
      const alt = orderReply() ?? catalogueReply()
      if (alt) return { ...alt, handoffReason: reason }
      const text = retrieval.answer || fallbackText(reason, words, issue, hinglish, previousAssistant)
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
  // Buying is not a reason to pause the bot. A handoff or an empty draft
  // becomes the checkout message instead.
  const orderReply = (): ComposedReply | null => {
    if (retrieval.plan.intent !== 'order') return null
    return {
      text: buildOrderReply(retrieval.items, retrieval.plan.quantity),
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
    !asksForHuman(last) &&
    !asksForTeamOnly(messages)
  const catalogueReply = (): ComposedReply | null => {
    if (!answerableProductAsk) return null
    if (retrieval.answer && !retrieval.plan.wantsPhotos) {
      return { text: retrieval.answer, handoff: false, outcome: 'fallback', usages, retrieval }
    }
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
      checkClaims,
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
    checkClaims,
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
    checkClaims,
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

const ACCEPTS_RE = /^\s*(?:yes|yeah|yep|yup|sure|ok(?:ay)?|please|haan?|ha|ji|go\s+ahead)(?:[\s,]+(?:please|pls|sure|thanks|do\s+that|go\s+ahead))*[\s!.]*$/i
const ORDER_OFFER_RE = /\b(?:would\s+you\s+like|shall\s+i|want\s+me\s+to|do\s+you\s+want|ready|interested)\b[^.?!]*\b(?:order|buy|purchase|checkout|(?:go|head|proceed)\s+to\s+check\s*out|check\s*out\s+now|cart|go\s+ahead|proceed)\b[^.?!]*\?/i

const PHOTO_OFFER_RE = /\b(?:would\s+you\s+like|want|shall\s+i|like\s+to)\b[^.?!]*\b(?:photos?|pics?|pictures?|images?|how\s+it\s+looks|see\s+(?:a\s+few|some|our|the)\s+(?:\w+\s+)?(?:designs?|options?))\b[^.?!]*\?/i

/** "yes" to "Would you like to order this?" */
function acceptsOrderOffer(turn: string, reply: string | undefined): boolean {
  return !!reply && ACCEPTS_RE.test(turn) && ORDER_OFFER_RE.test(reply) && !/\bor\b[^.?!]*\?/i.test(reply)
}

/** What to send when the model gave nothing usable and no product answers it. */
function fallbackText(
  reason: string,
  words: string,
  issue: 'complaint' | 'tracking' | null,
  hinglish: boolean,
  previous: string | null,
): string {
  if (issue === 'complaint' || isComplaint(words)) {
    return hinglish
      ? 'Iske liye maafi chahte hain. Apna order number bhejiye, aur nuksan hua ho to photo bhi, taaki team dekh sake.'
      : "I'm sorry about this. Please send your order number, and a photo if something arrived damaged, and I'll pass it to the team."
  }
  if (issue === 'tracking' || isTracking(words)) {
    return hinglish
      ? 'Apna order number bhejiye, taaki hamari team aapka order check kar sake.'
      : "Please send your order number and I'll pass it to our team to check."
  }
  if (endsPurchase(words) || hesitates(words)) {
    return hinglish ? 'Koi baat nahi! Zaroorat ho to yahin message kijiye. 😊' : 'No problem at all! Message us here whenever you need anything. 😊'
  }
  if (reason === 'provider_error') {
    return "Sorry, I'm having a little trouble right now. Please try again in a minute, or tell me the size or product you want."
  }
  const options = hinglish
    ? [
        "Maaf kijiye, ye main abhi confirm nahi kar sakta. Aap hamari team se baat karne ke liye keh sakte hain.",
        'Is baare mein hamari team hi sahi jaankari de sakti hai. "Team se baat karni hai" likhiye.',
      ]
    : [
        "I can't confirm that here, sorry. You can ask to speak to our team and they'll help, or tell me the size or product you want.",
        "That's one for our team to answer. Just say you'd like to speak to someone and I'll connect you.",
      ]
  return options.find((o) => o !== previous) ?? options[0]
}
