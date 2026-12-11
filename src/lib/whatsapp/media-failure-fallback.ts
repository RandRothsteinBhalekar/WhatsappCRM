import type { SupabaseClient } from '@/lib/db/supabase-types'
import { engineSendText } from '@/lib/flows/meta-send'

/**
 * Meta could not download the image from its link (for example a URL the
 * store served with characters Meta rejects). The photo never reached the
 * customer, but the caption we stored on the row carries the product name,
 * price and store link, so send that caption as a text message instead.
 */
export const MEDIA_DOWNLOAD_FAILED_CODE = 131053

const URL_RE = /https?:\/\/\S+/i

export type ImageCaptionRecovery = 'sent' | 'skipped' | 'failed'

export interface FailedImageArgs {
  messageRowId: string
  /** Meta's error code for the failed status; only 131053 is recovered. */
  failureCode: number | null
}

/**
 * Recover one failed AI product image. Called from the status webhook only
 * for a row that just moved to `failed` (a repeated callback for the same
 * image advances nothing, so it never gets here).
 *
 * Only AI-generated bot image rows whose caption contains a link, failed with
 * 131053, are recovered. Inbox and flow images, other failure codes (for
 * example the 24-hour window, where a text would fail the same way), and
 * captions without a link are skipped.
 */
export async function recoverFailedImageCaption(
  db: SupabaseClient,
  accountId: string,
  { messageRowId, failureCode }: FailedImageArgs,
): Promise<ImageCaptionRecovery> {
  if (failureCode !== MEDIA_DOWNLOAD_FAILED_CODE) return 'skipped'
  try {
    const { data: row, error: rowError } = await db
      .from('messages')
      .select('id, conversation_id, sender_type, content_type, content_text, ai_generated')
      .eq('id', messageRowId)
      .maybeSingle()
    if (rowError) throw new Error(rowError.message)
    const message = row as {
      conversation_id: string
      sender_type: string
      content_type: string
      content_text: string | null
      ai_generated: boolean
    } | null
    if (
      !message ||
      message.sender_type !== 'bot' ||
      message.content_type !== 'image' ||
      message.ai_generated !== true
    ) {
      return 'skipped'
    }
    const caption = message.content_text?.trim() ?? ''
    if (!caption || !URL_RE.test(caption)) return 'skipped'

    const { data: conversation, error: convError } = await db
      .from('conversations')
      .select('contact_id')
      .eq('id', message.conversation_id)
      .eq('account_id', accountId)
      .maybeSingle()
    if (convError) throw new Error(convError.message)
    const contactId = (conversation as { contact_id: string | null } | null)?.contact_id
    if (!contactId) return 'skipped'

    const { data: config, error: configError } = await db
      .from('whatsapp_config')
      .select('user_id')
      .eq('account_id', accountId)
      .maybeSingle()
    if (configError) throw new Error(configError.message)
    const userId = (config as { user_id: string | null } | null)?.user_id
    if (!userId) return 'skipped'

    await engineSendText({
      accountId,
      userId,
      conversationId: message.conversation_id,
      contactId,
      text: caption,
      aiGenerated: true,
    })
    return 'sent'
  } catch (err) {
    console.error('[media-failure-fallback] caption recovery failed:', err)
    return 'failed'
  }
}
