import type { SupabaseClient } from '@/lib/db/supabase-types'
import { loadAiConfig } from './config'
import { aiRequestTimeoutMs } from './defaults'
import { loadOpenAiEndpoint } from './openai-key'
import { transcribeAudio } from './transcribe'
import {
  describeProductImage,
  formatPhotoAttributes,
  parsePhotoAttributes,
} from './vision-describe'
import { matchCataloguePhoto } from './photo-match'
import { loadAccountCatalogue } from '@/lib/woocommerce/retrieve-products'
import { formatMatchLine } from '@/lib/woocommerce/photo-match-line'

/** Vision must finish with enough webhook time left for catalogue + LLM. */
export const VISION_ENRICH_TIMEOUT_MS = 15_000

export interface EnrichInboundMediaArgs {
  db: SupabaseClient
  accountId: string
  contentType: string
  contentText: string | null
  mediaUrl: string | null
  mediaType: string | null
  metaMediaId: string | null
  accessToken: string
}

function photoFallback(caption: string): string {
  const trimmed = caption.trim()
  // System hints sit in [System: …] so the query planner never treats them
  // as the customer's words (they used to trip "sizes" / browse intents).
  if (trimmed) {
    return (
      `Customer sent a product photo. Caption: ${trimmed}. ` +
      '[System: Vision could not describe this photo. Match the closest catalogue products from the caption only; ask for the product link or design name only if nothing fits.]'
    )
  }
  return (
    'Customer sent a product photo. ' +
    '[System: No visual description is available. Ask for the product link or design name so the catalogue can be checked. Do not say you cannot see photos.]'
  )
}

/**
 * For audio: Whisper transcript → `content_text`.
 * For image: always attempt vision, then combine with caption.
 *
 * Never throws — returns the original text on failure.
 */
export async function enrichInboundMediaText(
  args: EnrichInboundMediaArgs,
): Promise<string | null> {
  const {
    db,
    accountId,
    contentType,
    contentText,
    mediaUrl,
    mediaType,
    metaMediaId,
    accessToken,
  } = args

  try {
    if (contentType === 'audio') {
      const endpoint = await loadOpenAiEndpoint(db, accountId)
      if (!endpoint) return contentText
      const transcript = await transcribeAudio({
        endpoint,
        mediaUrl,
        mimeType: mediaType,
        metaMediaId,
        accessToken,
      })
      return transcript ?? contentText
    }

    if (contentType === 'image' || contentType === 'sticker') {
      const existing = contentText?.trim() ?? ''

      const config = await loadAiConfig(db, accountId, { requireActive: false })
      if (!config) {
        return photoFallback(existing)
      }

      // Always run vision for inbound images — a caption alone is not a
      // substitute for pattern/colour matching (BHL image→SKU). Cap the
      // wait so a hung Meta CDN / vision call cannot exhaust webhook
      // `after()` before auto-reply runs.
      const describeTimeoutMs = Math.min(VISION_ENRICH_TIMEOUT_MS, aiRequestTimeoutMs())
      const catalogue = await loadAccountCatalogue(db, accountId)

      // With a live catalogue, the photo is also compared with product images
      // (one download, shared with the description). Without one, describe only.
      let described: string | null
      let matchLine: string | null = null
      if (catalogue.snapshot) {
        const result = await matchCataloguePhoto({
          config,
          snapshot: catalogue.snapshot,
          mediaUrl,
          mimeType: mediaType,
          metaMediaId,
          accessToken,
          describeTimeoutMs,
        })
        described = result.description
        matchLine = formatMatchLine(result.matches.map((m) => m.name))
      } else {
        described = await describeProductImage({
          config,
          mediaUrl,
          mimeType: mediaType,
          metaMediaId,
          accessToken,
          timeoutMs: describeTimeoutMs,
        })
      }

      if (!described && !matchLine) {
        console.warn(
          `[ai enrich-inbound-media] vision produced no description (catalogue=${!!catalogue.snapshot}, caption=${existing ? 'yes' : 'no'})`,
        )
        return photoFallback(existing)
      }

      const formatted = described
        ? (formatPhotoAttributes(parsePhotoAttributes(described)) ?? described)
        : null
      const photoPart = formatted ? `[Photo looks like: ${formatted}]` : null

      let text: string
      if (!existing) {
        text = photoPart
          ? `Customer sent a product photo. ${photoPart}`
          : 'Customer sent a product photo.'
      } else {
        text = `Customer sent a product photo. Caption: ${existing}`
        if (photoPart) text += `\n\n${photoPart}`
      }
      if (matchLine) text += `\n${matchLine}`
      return text
    }
  } catch (err) {
    console.warn('[ai enrich-inbound-media] failed:', err)
  }

  return contentText
}
