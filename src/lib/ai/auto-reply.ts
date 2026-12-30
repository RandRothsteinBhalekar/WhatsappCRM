import { supabaseAdmin } from './admin-client'
import { loadAiConfig } from './config'
import { buildConversationContext, loadSentPhotoUrls } from './context'
import { composeGroundedReply } from './compose-reply'
import {
  ConversationQueueTimeoutError,
  runExclusive,
} from './conversation-queue'
import { finalizeOutbound } from './finalize-reply'
import { buildHandoffSummary } from './handoff'
import { handoffCustomerMessage } from './handoff-message'
import { logAiUsage } from './usage'
import {
  engineSendCtaUrl,
  engineSendMedia,
  engineSendText,
  loadAccountMetaCredentials,
} from '@/lib/flows/meta-send'
import { sendTypingIndicator } from '@/lib/whatsapp/meta-api'
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit'
import { enrollStockWaitlist } from '@/lib/woocommerce/waitlist'
import {
  BUY_NOW_LABEL,
  shownFollowupTarget,
} from '@/lib/woocommerce/buy-button'
import { cancelPurchaseFollowup, enrollPurchaseFollowup } from '@/lib/woocommerce/purchase-followup'
import { endsPurchase, isSupportIssue } from './customer-intent'
import { rowGetsReply } from './inbound-kind'
import { asksToBeNotified, latestUserMessage, previousAssistantMessage, productUrlsInMessages } from './query'

interface DispatchArgs {
  /** Tenancy key — drives config, contact, and whatsapp_config lookups. */
  accountId: string
  conversationId: string
  contactId: string
  /** The account's WhatsApp config owner, used for the outbound send's
   *  audit columns (mirrors how the flow runner passes it through). */
  configOwnerUserId: string
  /** Meta's wamid of the customer message we're replying to. When set,
   *  a typing indicator (which also marks it read) is shown while the
   *  reply is generated. Optional so older callers keep working. */
  inboundMessageId?: string
  /** Fixed answer for a message the bot cannot read (video, file, unclear voice note). */
  cannedReply?: string
}

const HOUR_MS = 60 * 60 * 1000
/** After this much silence a returning customer gets a fresh reply allowance. */
const CAP_RESET_GAP_MS = 24 * HOUR_MS
const RATE_LIMIT_MAX_WAIT_MS = 45_000
const QUEUE_MAX_WAIT_MS = 150_000

/**
 * AI auto-reply for a freshly-arrived inbound message.
 *
 * Invoked from the WhatsApp webhook's `after()` block, only when no
 * deterministic flow consumed the message (flows win). Mirrors the flow
 * runner's contract: it owns its try/catch and NEVER throws — a failing
 * or slow LLM call must not affect the webhook's 200 to Meta.
 *
 * Eligibility gates (any → silent no-op):
 *   - AI off / auto-reply disabled for the account
 *   - a human agent is assigned (they own the thread)
 *   - auto-reply was disabled for this conversation (prior handoff)
 *   - the per-conversation reply cap is reached
 *   - there's nothing to reply to
 *
 * The 24h WhatsApp session window is inherently open here — we're
 * reacting to a customer message that just landed — so no separate
 * window check is needed.
 */
export async function dispatchInboundToAiReply(
  args: DispatchArgs,
): Promise<void> {
  const {
    accountId,
    conversationId,
    contactId,
    configOwnerUserId,
    inboundMessageId,
    cannedReply,
  } = args

  try {
    const db = supabaseAdmin()

    const config = await loadAiConfig(db, accountId)
    if (!config || !config.autoReplyEnabled) {
      console.info(`[ai auto-reply] skip conv=${conversationId}: ai or auto-reply disabled`)
      return
    }

    // Deterministic, user-configured responders win over the LLM — the
    // caller already excludes messages a Flow consumed. Message-level
    // automations (`new_message_received` / `keyword_match`) are
    // dispatched independently for this same inbound and may send their
    // own reply, so if the account has any active one we stand down to
    // avoid double-texting the customer. (Relationship triggers like
    // `first_inbound_message` don't count — they're not per-message
    // auto-responders.)
    const { data: autoResponders } = await db
      .from('automations')
      .select('id')
      .eq('account_id', accountId)
      .eq('is_active', true)
      .in('trigger_type', ['new_message_received', 'keyword_match'])
      .limit(1)
    if (autoResponders && autoResponders.length > 0) {
      console.info(`[ai auto-reply] skip conv=${conversationId}: active message automation`)
      return
    }

    const { data: conv, error: convErr } = await db
      .from('conversations')
      .select('assigned_agent_id, ai_autoreply_disabled, ai_reply_count')
      .eq('id', conversationId)
      .maybeSingle()
    if (convErr || !conv) {
      console.info(`[ai auto-reply] skip conv=${conversationId}: conversation not found`)
      return
    }
    if (conv.assigned_agent_id) {
      console.info(`[ai auto-reply] skip conv=${conversationId}: assigned to agent`)
      return
    }
    if (conv.ai_autoreply_disabled) {
      console.info(`[ai auto-reply] skip conv=${conversationId}: auto-reply disabled on thread`)
      return
    }
    // Cheap early-out; the authoritative cap check is the atomic claim
    // below (this read can race a concurrent inbound).
    if (conv.ai_reply_count >= config.autoReplyMaxPerConversation && (await isNewSession(db, conversationId))) {
      await db.from('conversations').update({ ai_reply_count: 0 }).eq('id', conversationId)
      conv.ai_reply_count = 0
    }
    if (conv.ai_reply_count >= config.autoReplyMaxPerConversation) {
      console.info(
        `[ai auto-reply] skip conv=${conversationId}: cap reached (${conv.ai_reply_count}/${config.autoReplyMaxPerConversation})`,
      )
      return
    }

    // Account-wide throttle on the shared BYO key. The per-conversation
    // cap bounds one thread; this bounds a burst across many threads (a
    // marketing blast landing 200 replies at once) so we never run the
    // owner's key past the provider's rate limit. Over the limit → skip
    // the auto-reply; the inbound still sits in the inbox for a human.
    const throttle = () => checkRateLimit(`ai-autoreply:${accountId}`, RATE_LIMITS.aiAutoReplyAccount)
    let acctLimit = throttle()
    // A short burst waits for the next window instead of dropping customers.
    const waitMs = acctLimit.success ? 0 : acctLimit.reset - Date.now()
    if (!acctLimit.success && waitMs <= RATE_LIMIT_MAX_WAIT_MS) {
      await new Promise((r) => setTimeout(r, Math.max(0, waitMs) + 50 + Math.random() * 2000))
      acctLimit = throttle()
    }
    if (!acctLimit.success) {
      console.warn(
        `[ai auto-reply] account ${accountId} hit the per-account rate limit — skipping this inbound.`,
      )
      return
    }

    // Serialize per conversation so a fast follow-up waits until this
    // turn's text + photos are in the DB (avoids re-sending the same images).
    await runExclusive(conversationId, async () => {
      // An earlier queued turn may have handed the thread over meanwhile.
      const { data: current } = await db
        .from('conversations')
        .select('assigned_agent_id, ai_autoreply_disabled')
        .eq('id', conversationId)
        .maybeSingle()
      if (current?.assigned_agent_id || current?.ai_autoreply_disabled) {
        console.info(`[ai auto-reply] skip conv=${conversationId}: taken over while queued`)
        return
      }

      const messages = await buildConversationContext(db, conversationId)
      if (cannedReply) {
        if (previousAssistantMessage(messages) === cannedReply) return
        if (inboundMessageId && (await hasNewerInbound(db, conversationId, inboundMessageId))) return
        const { data: slot } = await db.rpc('claim_ai_reply_slot', {
          conversation_id: conversationId,
          max_replies: config.autoReplyMaxPerConversation,
        })
        if (slot !== true) return
        try {
          await engineSendText({ accountId, userId: configOwnerUserId, conversationId, contactId, text: cannedReply, aiGenerated: true })
        } catch (err) {
          console.error('[ai auto-reply] Meta send failed:', err)
          await releaseClaimedReplySlot(db, conversationId)
        }
        return
      }
      if (messages.length === 0) {
        console.info(`[ai auto-reply] skip conv=${conversationId}: empty context`)
        return
      }

      // Show "typing…" only once we know there is context to answer.
      // Meta clears the indicator after 25 s or when our reply lands.
      if (inboundMessageId) {
        await showTypingIndicator(db, accountId, inboundMessageId)
      }

      // Knowledge base + live catalogue → LLM → guard (one corrective retry).
      const composed = await composeGroundedReply({
        db,
        accountId,
        config,
        messages,
        mode: 'auto_reply',
      })

      // Record token spend on the account's BYO key. Fire-and-forget so it
      // never adds latency to the customer-facing send: `logAiUsage`
      // swallows its own errors, so the floating promise can't reject.
      // Logged regardless of handoff — the provider call happened either
      // way.
      for (const usage of composed.usages) {
        void logAiUsage(db, {
          accountId,
          conversationId,
          mode: 'auto_reply',
          provider: config.provider,
          model: config.model,
          usage,
        })
      }

      const sentPhotoUrls = await loadSentPhotoUrls(db, conversationId)
      const finalized = finalizeOutbound({
        text: composed.text,
        retrieval: composed.retrieval,
        shownUrls: productUrlsInMessages(messages),
        sentPhotoUrls,
        previousBotText: previousAssistantMessage(messages),
        waitlistConsent: asksToBeNotified(messages),
      })
      if (!composed.handoff && inboundMessageId && (await hasNewerInbound(db, conversationId, inboundMessageId))) {
        console.info(`[ai auto-reply] skip conv=${conversationId}: newer inbound arrived`)
        return
      }
      let waitlistFailed = false
      for (const productId of finalized.waitlistIds) {
        const item = composed.retrieval.items.find((i) => i.id === productId)
        try {
          const enrolled = await enrollStockWaitlist({
            db,
            accountId,
            contactId,
            conversationId,
            productId,
            items: composed.retrieval.items,
            productName: item?.name,
            permalink: item?.permalink,
          })
          if (enrolled?.failed) waitlistFailed = true
        } catch (err) {
          // Never block the customer-facing reply on a waitlist write failure.
          console.error('[ai auto-reply] waitlist enroll failed:', err)
          waitlistFailed = true
        }
      }
      // One product to buy: a single message with the Buy now button.
      const buy = composed.buyButton ?? null
      const text = buy
        ? buy.fallbackText
        : waitlistFailed
          ? "Sorry, I couldn't set up that reminder just now. Please try again in a moment."
          : finalized.text
      const imaged = buy ? [] : finalized.images
      if (composed.handoff || !text) {
        // The model can't (or shouldn't) answer — stop auto-replying on
        // this thread and hand it to a human. We (a) pause the bot here
        // (sticky until re-enabled), (b) route the conversation to the
        // configured handoff agent — null leaves it in the shared inbox —
        // and (c) leave a short internal note so whoever picks it up has
        // context. Assigning fires the `on_conversation_assigned` trigger,
        // which notifies the agent.
        const summary = buildHandoffSummary({
          messages,
          replyCount: conv.ai_reply_count ?? 0,
        })
        const update: Record<string, unknown> = {
          ai_autoreply_disabled: true,
          ai_handoff_summary: summary,
        }
        // Only set the assignee when a target is configured AND the thread
        // isn't already owned — never stomp an existing human assignment.
        if (config.handoffAgentId && !conv.assigned_agent_id) {
          update.assigned_agent_id = config.handoffAgentId
        }
        const paused = await db.from('conversations').update(update).eq('id', conversationId)
        if (paused?.error) {
          console.error('[ai auto-reply] handoff pause failed:', paused.error)
          return
        }
        await dropFollowup(db, accountId, conversationId)
        // Log the reason too: the bot is paused until a human clicks Resume AI,
        // so the pause must be diagnosable from the server log alone.
        const reason = composed.handoffReason ?? (composed.handoff ? 'unknown' : 'no_text')
        console.info(
          `[ai auto-reply] handoff conv=${conversationId}: paused auto-reply reason=${reason} outcome=${composed.outcome}`,
        )
        // Confirm to the customer after the pause lands — never claim a transfer
        // before the update succeeds. Worded by reason (human / complaint / other).
        const confirm = handoffCustomerMessage(reason, messages)
        if (confirm) {
          try {
            await engineSendText({
              accountId,
              userId: configOwnerUserId,
              conversationId,
              contactId,
              text: confirm,
              aiGenerated: true,
            })
          } catch (err) {
            console.error('[ai auto-reply] handoff confirmation send failed:', err)
          }
        }
        return
      }

      // Atomically claim a reply slot: the cap check + increment happen in
      // one UPDATE, so concurrent inbounds can never overshoot the cap. If
      // another inbound just took the last slot, `claimed` is false and we
      // skip the send. (We consume a slot slightly before the send lands —
      // fail-safe: under-reply rather than over-reply.)
      const { data: claimed, error: claimErr } = await db.rpc(
        'claim_ai_reply_slot',
        {
          conversation_id: conversationId,
          max_replies: config.autoReplyMaxPerConversation,
        },
      )
      if (claimErr) {
        // A real error here (vs. losing the cap race) is almost always a
        // deploy issue — e.g. `claim_ai_reply_slot` not EXECUTE-able by the
        // service role, or the migration not applied. Log it loudly: a
        // silent return makes "auto-reply never fires" undiagnosable.
        console.error('[ai auto-reply] claim_ai_reply_slot failed:', claimErr)
        return
      }
      if (claimed !== true) {
        console.info(`[ai auto-reply] skip conv=${conversationId}: reply slot cap claimed`)
        return
      }

      try {
        let buttonSent = false
        if (buy) {
          try {
            await engineSendCtaUrl({
              accountId,
              userId: configOwnerUserId,
              conversationId,
              contactId,
              bodyText: buy.body,
              displayText: BUY_NOW_LABEL,
              url: buy.target.checkoutUrl,
              aiGenerated: true,
            })
            buttonSent = true
          } catch (ctaErr) {
            console.error('[ai auto-reply] buy button send failed; sending link as text:', ctaErr)
          }
        }
        if (!buttonSent) {
          await engineSendText({
            accountId,
            userId: configOwnerUserId,
            conversationId,
            contactId,
            text,
            aiGenerated: true,
          })
        }
        for (const { imageUrl, caption } of imaged) {
          try {
            await engineSendMedia({
              accountId,
              userId: configOwnerUserId,
              conversationId,
              contactId,
              kind: 'image',
              link: imageUrl,
              caption,
              aiGenerated: true,
            })
          } catch (mediaErr) {
            // The photo did not go out. Send its caption as text so the link
            // still reaches the customer, and keep going so one bad image does
            // not block the rest.
            console.error('[ai auto-reply] product image send failed; sending caption as text:', mediaErr)
            try {
              await engineSendText({
                accountId,
                userId: configOwnerUserId,
                conversationId,
                contactId,
                text: caption,
                aiGenerated: true,
              })
            } catch (captionErr) {
              console.error('[ai auto-reply] caption text fallback failed:', captionErr)
            }
          }
        }
        const said = latestUserMessage(messages)
        if (endsPurchase(said) || isSupportIssue(said)) {
          await dropFollowup(db, accountId, conversationId)
          return
        }
        try {
          // The button message has no link in its text, so use its product.
          const followTarget =
            buy?.target ??
            shownFollowupTarget(
              composed.retrieval,
              [text, ...imaged.map((img) => img.caption)].join('\n'),
              imaged.map((img) => img.item),
            )
          if (followTarget) {
            const { data: contactRow } = await db
              .from('contacts')
              .select('marketing_opt_out_at')
              .eq('id', contactId)
              .maybeSingle()
            const { data: woo } = await db
              .from('woocommerce_configs')
              .select('is_active, followup_enabled')
              .eq('account_id', accountId)
              .maybeSingle()
            if (
              !contactRow?.marketing_opt_out_at &&
              woo?.is_active &&
              woo.followup_enabled !== false
            ) {
              await enrollPurchaseFollowup({
                db,
                accountId,
                contactId,
                conversationId,
                target: followTarget,
              })
            }
          }
        } catch (followErr) {
          console.error('[ai auto-reply] purchase follow-up enroll failed:', followErr)
        }
      } catch (sendErr) {
        // The slot was claimed before the send. A Meta auth failure used to
        // leave the count incremented with no bubble, and after the cap the
        // banner still said "replying automatically" while every later
        // inbound was skipped. Give the slot back so a fixed token can reply.
        console.error('[ai auto-reply] Meta send failed:', sendErr)
        try {
          await releaseClaimedReplySlot(db, conversationId)
        } catch (releaseErr) {
          console.error('[ai auto-reply] failed to roll back reply slot:', releaseErr)
        }
      }
    }, { maxWaitMs: QUEUE_MAX_WAIT_MS })
  } catch (err) {
    if (err instanceof ConversationQueueTimeoutError) {
      console.warn(`[ai auto-reply] ${err.message}`)
      return
    }
    console.error('[ai auto-reply] dispatch failed:', err)
  }
}

async function dropFollowup(db: ReturnType<typeof supabaseAdmin>, accountId: string, conversationId: string) {
  try {
    await cancelPurchaseFollowup(db, accountId, conversationId)
  } catch (err) {
    console.error('[ai auto-reply] purchase follow-up cancel failed:', err)
  }
}

/** True when the bot last replied long ago, so this is a new visit. */
async function isNewSession(db: ReturnType<typeof supabaseAdmin>, conversationId: string): Promise<boolean> {
  try {
    const { data } = await db
      .from('messages')
      .select('created_at')
      .eq('conversation_id', conversationId)
      .eq('sender_type', 'bot')
      .order('created_at', { ascending: false })
      .limit(1)
    const at = data?.[0]?.created_at ? new Date(data[0].created_at as string).getTime() : NaN
    return Number.isFinite(at) && Date.now() - at > CAP_RESET_GAP_MS
  } catch {
    return false
  }
}

/** Undo one `claim_ai_reply_slot` after the WhatsApp send did not land. */
async function releaseClaimedReplySlot(
  db: ReturnType<typeof supabaseAdmin>,
  conversationId: string,
): Promise<void> {
  const { data, error } = await db
    .from('conversations')
    .select('ai_reply_count')
    .eq('id', conversationId)
    .maybeSingle()
  if (error || !data) return
  const current = Number(data.ai_reply_count)
  const next = Number.isFinite(current) ? Math.max(0, current - 1) : 0
  await db
    .from('conversations')
    .update({ ai_reply_count: next })
    .eq('id', conversationId)
}

async function hasNewerInbound(
  db: ReturnType<typeof supabaseAdmin>,
  conversationId: string,
  inboundMessageId: string,
): Promise<boolean> {
  const { data, error } = await db
    .from('messages')
    .select('message_id, content_type, content_text')
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'customer')
    .order('created_at', { ascending: false })
    .limit(5)
  if (error || !data || data.length === 0) return false
  // Only step aside for a message that will get a reply of its own.
  for (const row of data as { message_id: string; content_type?: string; content_text?: string }[]) {
    if (row.message_id === inboundMessageId) return false
    if (rowGetsReply(row)) return true
  }
  return false
}

/**
 * Best-effort "typing…" for the inbound we're about to answer. Swallows
 * every failure (no WhatsApp config, bad token, Meta 4xx) with a warning
 * — the indicator is cosmetic, the reply is not.
 */
async function showTypingIndicator(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  inboundMessageId: string,
): Promise<void> {
  try {
    const { phoneNumberId, accessToken } = await loadAccountMetaCredentials(
      db,
      accountId,
    )
    await sendTypingIndicator({
      phoneNumberId,
      accessToken,
      messageId: inboundMessageId,
    })
  } catch (err) {
    console.warn('[ai auto-reply] typing indicator failed (continuing):', err)
  }
}
