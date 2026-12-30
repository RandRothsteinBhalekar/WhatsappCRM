import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { loadAiConfig } from '@/lib/ai/config'
import { composeGroundedReply } from '@/lib/ai/compose-reply'
import { finalizeOutbound } from '@/lib/ai/finalize-reply'
import { asksToBeNotified, productUrlsInMessages } from '@/lib/ai/query'
import { AiError, type ChatMessage } from '@/lib/ai/types'
import { getT } from '@/lib/i18n/translate'
import { BUY_NOW_LABEL, buttonContextText } from '@/lib/woocommerce/buy-button'

const t = getT('Api')

// Keep the tested transcript bounded, mirroring the live context window.
const MAX_TURNS = 20

/**
 * POST /api/ai/playground  (agent+)
 *
 * Test-chat with the account's agent WITHOUT touching WhatsApp. Runs the
 * exact same path the auto-reply bot uses — knowledge-base retrieval +
 * `auto_reply` system prompt + the configured provider — so what you see
 * here is what a real customer would get. Reads the config even when the
 * master switch is off (requireActive:false) so you can try it before
 * going live. Stateless: the client sends the running transcript each turn.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')

    const limit = checkRateLimit(`ai-playground:${userId}`, RATE_LIMITS.aiDraft)
    if (!limit.success) return rateLimitResponse(limit)

    const body = await request.json().catch(() => null)
    const rawMessages = Array.isArray(body?.messages) ? body.messages : null
    if (!rawMessages) {
      return NextResponse.json({ error: t('ai.messagesRequired') }, { status: 400 })
    }

    const messages: ChatMessage[] = rawMessages
      .filter(
        (m: unknown): m is ChatMessage =>
          !!m &&
          typeof m === 'object' &&
          ((m as ChatMessage).role === 'user' ||
            (m as ChatMessage).role === 'assistant') &&
          typeof (m as ChatMessage).content === 'string' &&
          (m as ChatMessage).content.trim().length > 0,
      )
      .slice(-MAX_TURNS)

    if (messages.length === 0) {
      return NextResponse.json(
        { error: t('ai.sendMessageToTest') },
        { status: 400 },
      )
    }

    const config = await loadAiConfig(supabase, accountId, {
      requireActive: false,
    }).catch((err) => {
      console.error('[ai/playground] loadAiConfig error:', err)
      throw new AiError(t('ai.storedKeyUndecryptable'), {
        code: 'key_decrypt_failed',
        status: 400,
      })
    })
    if (!config) {
      return NextResponse.json(
        {
          error: t('ai.noAgentConfigured'),
          code: 'ai_not_configured',
        },
        { status: 400 },
      )
    }

    const composed = await composeGroundedReply({
      db: supabase,
      accountId,
      config,
      messages,
      mode: 'auto_reply',
    })
    const finalized = finalizeOutbound({
      text: composed.text,
      retrieval: composed.retrieval,
      shownUrls: productUrlsInMessages(messages),
      waitlistConsent: asksToBeNotified(messages),
    })
    if (composed.buyButton) {
      const { body: buttonBody, target } = composed.buyButton
      return NextResponse.json({
        reply: buttonBody,
        handoff: false,
        images: [],
        button: { label: BUY_NOW_LABEL, url: target.checkoutUrl },
        context: buttonContextText(buttonBody, BUY_NOW_LABEL, target.checkoutUrl),
      })
    }
    return NextResponse.json({
      reply: finalized.text,
      handoff: composed.handoff,
      images: finalized.images.map((img) => ({
        id: img.item.id,
        name: img.item.name,
        caption: img.caption,
        imageUrl: img.imageUrl,
      })),
    })
  } catch (err) {
    if (err instanceof AiError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status },
      )
    }
    return toErrorResponse(err)
  }
}
