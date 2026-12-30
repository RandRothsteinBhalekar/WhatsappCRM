import type { SupabaseClient } from '@/lib/db/supabase-types'
import { decrypt } from '@/lib/whatsapp/encryption'
import {
  engineSendCtaUrl,
  engineSendText,
} from '@/lib/flows/meta-send'
import { engineSendTemplate } from '@/lib/automations/meta-send'
import { BUY_NOW_LABEL, type BuyNowTarget } from './buy-button'
import { loadCatalogue, type CatalogueSnapshot } from './catalogue'
import { customerHasOrderSince } from './orders'

const SESSION_MS = 24 * 60 * 60 * 1000
const HOUR_MS = 60 * 60 * 1000
/** Inside WhatsApp's 24h window, with room for the cron interval. */
export const FOLLOWUP_DELAY_MS = 22 * HOUR_MS
/** A follow-up this overdue is dropped. */
const STALE_MS = 48 * HOUR_MS
/** One follow-up per conversation in this period. */
const COOLDOWN_MS = 7 * 24 * HOUR_MS

export interface FollowupAccountConfig {
  account_id: string
  store_url: string
  is_active: boolean
  consumer_key: string | null
  consumer_secret: string | null
  followup_enabled: boolean | null
  followup_template_name: string | null
  followup_template_language: string | null
  created_by: string | null
}

export interface FollowupRow {
  id: string
  account_id: string
  contact_id: string
  conversation_id: string | null
  woo_product_id: number
  product_name: string | null
  checkout_url: string
  due_at: string
  created_at: string
  status: string
}

export interface FollowupProcessResult {
  checked: number
  sent: number
  purchased: number
  skipped: number
  staffFallback: number
  errors: number
}

function decryptSecret(ciphertext: string | null): string | null {
  if (!ciphertext) return null
  try {
    return decrypt(ciphertext)
  } catch {
    return null
  }
}

export async function enrollPurchaseFollowup(args: {
  db: SupabaseClient
  accountId: string
  contactId: string
  conversationId: string
  target: BuyNowTarget
  now?: Date
}): Promise<{ enrolled: boolean; rowId?: string }> {
  const now = (args.now ?? new Date()).getTime()
  const dueAt = new Date(now + FOLLOWUP_DELAY_MS).toISOString()
  const { data: existing } = await args.db
    .from('purchase_followups')
    .select('id')
    .eq('account_id', args.accountId)
    .eq('conversation_id', args.conversationId)
    .eq('status', 'pending')
    .maybeSingle()

  if (existing?.id) {
    const { error } = await args.db
      .from('purchase_followups')
      .update({
        contact_id: args.contactId,
        woo_product_id: args.target.item.id,
        product_name: args.target.item.name,
        checkout_url: args.target.checkoutUrl,
        due_at: dueAt,
      })
      .eq('id', existing.id)
      .eq('status', 'pending')
    if (error) {
      console.error('[purchase-followup] reschedule failed:', error)
      return { enrolled: false }
    }
    return { enrolled: true, rowId: existing.id as string }
  }

  const { data: recent } = await args.db
    .from('purchase_followups')
    .select('id')
    .eq('account_id', args.accountId)
    .eq('conversation_id', args.conversationId)
    .eq('status', 'sent')
    .gte('sent_at', new Date(now - COOLDOWN_MS).toISOString())
    .limit(1)
  if (Array.isArray(recent) && recent.length > 0) return { enrolled: false }

  const { data, error } = await args.db
    .from('purchase_followups')
    .insert({
      account_id: args.accountId,
      contact_id: args.contactId,
      conversation_id: args.conversationId,
      woo_product_id: args.target.item.id,
      product_name: args.target.item.name,
      checkout_url: args.target.checkoutUrl,
      due_at: dueAt,
      status: 'pending',
    })
    .select('id')
    .maybeSingle()

  if (error?.code === '23505') return { enrolled: false }
  if (error) {
    console.error('[purchase-followup] enroll failed:', error)
    return { enrolled: false }
  }
  return { enrolled: true, rowId: data?.id as string | undefined }
}

/** The customer declined, bought, complained or went to the team. */
export async function cancelPurchaseFollowup(db: SupabaseClient, accountId: string, conversationId: string): Promise<void> {
  await db
    .from('purchase_followups')
    .update({ status: 'cancelled' })
    .eq('account_id', accountId)
    .eq('conversation_id', conversationId)
    .eq('status', 'pending')
}

async function markStatus(
  db: SupabaseClient,
  rowId: string,
  status: 'sent' | 'purchased' | 'skipped' | 'cancelled',
): Promise<void> {
  const patch: Record<string, unknown> = { status }
  if (status === 'sent') patch.sent_at = new Date().toISOString()
  await db.from('purchase_followups').update(patch).eq('id', rowId).eq('status', 'pending')
}

async function lastCustomerMessageAt(
  db: SupabaseClient,
  conversationId: string | null,
): Promise<number | null> {
  if (!conversationId) return null
  const { data } = await db
    .from('messages')
    .select('created_at')
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'customer')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (!data?.created_at) return null
  return new Date(data.created_at as string).getTime()
}

async function resolveSendUserId(
  db: SupabaseClient,
  config: FollowupAccountConfig,
): Promise<string | null> {
  if (config.created_by) return config.created_by
  const { data } = await db
    .from('profiles')
    .select('user_id')
    .eq('account_id', config.account_id)
    .eq('account_role', 'owner')
    .limit(1)
    .maybeSingle()
  return (data?.user_id as string) ?? null
}

async function staffFallback(
  db: SupabaseClient,
  conversationId: string | null,
  summary: string,
): Promise<void> {
  if (!conversationId) return
  await db
    .from('conversations')
    .update({ ai_handoff_summary: summary })
    .eq('id', conversationId)
}

const OPT_OUT_HINT = 'Reply STOP to opt out.'

function followupBody(productName: string): string {
  return `Just checking in — ${productName} is still available. Tap Buy now if you'd like to check out. ${OPT_OUT_HINT}`
}

export async function processAccountFollowups(
  db: SupabaseClient,
  config: FollowupAccountConfig,
  opts: { now?: Date; dryRun?: boolean; loadSnapshot?: typeof loadCatalogue } = {},
): Promise<FollowupProcessResult> {
  const result: FollowupProcessResult = {
    checked: 0,
    sent: 0,
    purchased: 0,
    skipped: 0,
    staffFallback: 0,
    errors: 0,
  }
  if (!config.is_active || !config.store_url) return result
  if (config.followup_enabled === false) return result

  const userId = await resolveSendUserId(db, config)
  if (!userId) {
    console.warn('[purchase-followup] no user for account', config.account_id)
    return result
  }

  const now = opts.now ?? new Date()
  const { data: rows, error } = await db
    .from('purchase_followups')
    .select(
      'id, account_id, contact_id, conversation_id, woo_product_id, product_name, checkout_url, due_at, created_at, status',
    )
    .eq('account_id', config.account_id)
    .eq('status', 'pending')
    .lte('due_at', now.toISOString())
    .order('due_at', { ascending: true })
    .limit(50)

  if (error) {
    console.error('[purchase-followup] list failed:', error)
    result.errors += 1
    return result
  }

  const key = decryptSecret(config.consumer_key)
  const secret = decryptSecret(config.consumer_secret)
  const templateName = config.followup_template_name?.trim() || null
  const language = config.followup_template_language?.trim() || 'en_US'

  let snapshot: Promise<CatalogueSnapshot | null> | null = null
  const catalogue = () =>
    (snapshot ??= (opts.loadSnapshot ?? loadCatalogue)({ storeUrl: config.store_url, consumerKey: key, consumerSecret: secret }).catch((err) => {
      console.error('[purchase-followup] catalogue load failed:', err)
      return null
    }))

  for (const row of (rows ?? []) as FollowupRow[]) {
    result.checked += 1
    const close = async (status: 'skipped' | 'cancelled') => {
      if (!opts.dryRun) await markStatus(db, row.id, status)
      result.skipped += 1
    }
    try {
      if (now.getTime() - new Date(row.due_at).getTime() > STALE_MS) {
        await close('skipped')
        continue
      }
      const { data: contact } = await db
        .from('contacts')
        .select('id, phone, marketing_opt_out_at')
        .eq('id', row.contact_id)
        .eq('account_id', config.account_id)
        .maybeSingle()

      if (!contact || contact.marketing_opt_out_at) {
        if (!opts.dryRun) await markStatus(db, row.id, 'skipped')
        result.skipped += 1
        continue
      }

      if (row.conversation_id) {
        const { data: conv } = await db
          .from('conversations')
          .select('assigned_agent_id, ai_autoreply_disabled')
          .eq('id', row.conversation_id)
          .maybeSingle()
        if (conv?.assigned_agent_id || conv?.ai_autoreply_disabled) {
          if (!opts.dryRun) await markStatus(db, row.id, 'skipped')
          result.skipped += 1
          continue
        }
      }

      if (!key || !secret) {
        if (!opts.dryRun) {
          await staffFallback(
            db,
            row.conversation_id,
            `Purchase follow-up pending for "${row.product_name ?? 'a product'}": WooCommerce REST keys are missing, so the CRM cannot check whether they ordered.`,
          )
        }
        result.staffFallback += 1
        continue
      }

      const phone = (contact.phone as string | null) ?? ''
      let bought = false
      try {
        bought = await customerHasOrderSince({
          storeUrl: config.store_url,
          consumerKey: key,
          consumerSecret: secret,
          phone,
          // A customer may order before the reply that queued this has landed.
          sinceIso: new Date(new Date(row.created_at).getTime() - HOUR_MS).toISOString(),
        })
      } catch (err) {
        console.error('[purchase-followup] order lookup failed:', err)
        if (!opts.dryRun) {
          await staffFallback(
            db,
            row.conversation_id,
            `Purchase follow-up pending for "${row.product_name ?? 'a product'}": WooCommerce order lookup failed. Check REST Read permission, including orders.`,
          )
        }
        result.staffFallback += 1
        continue
      }

      if (bought) {
        if (!opts.dryRun) await markStatus(db, row.id, 'purchased')
        result.purchased += 1
        continue
      }

      if (!row.conversation_id) {
        if (!opts.dryRun) await markStatus(db, row.id, 'skipped')
        result.skipped += 1
        continue
      }

      const productName = row.product_name?.trim() || 'the product you asked about'
      const lastAt = await lastCustomerMessageAt(db, row.conversation_id)
      const inWindow = lastAt != null && now.getTime() - lastAt < SESSION_MS

      // Still chatting: wait until they have gone quiet.
      if (lastAt != null && now.getTime() - lastAt < 2 * HOUR_MS) {
        if (!opts.dryRun) {
          await db
            .from('purchase_followups')
            .update({ due_at: new Date(lastAt + FOLLOWUP_DELAY_MS).toISOString() })
            .eq('id', row.id)
            .eq('status', 'pending')
        }
        continue
      }

      const stock = await catalogue()
      if (!stock) {
        result.errors += 1
        continue
      }
      if (!stock.items.some((i) => i.id === Number(row.woo_product_id) && i.inStock)) {
        await close('skipped')
        continue
      }

      if (opts.dryRun) {
        result.sent += 1
        continue
      }

      if (inWindow) {
        const send = {
          accountId: config.account_id,
          userId,
          conversationId: row.conversation_id,
          contactId: row.contact_id,
          aiGenerated: true,
        }
        try {
          await engineSendCtaUrl({
            ...send,
            bodyText: followupBody(productName),
            displayText: BUY_NOW_LABEL,
            url: row.checkout_url,
          })
        } catch (err) {
          console.error('[purchase-followup] buy button send failed; sending link as text:', err)
          await engineSendText({
            ...send,
            text: `Just checking in — ${productName} is still available. You can check out here:\n${row.checkout_url}\n\n${OPT_OUT_HINT}`,
          })
        }
        await markStatus(db, row.id, 'sent')
        result.sent += 1
        continue
      }

      if (templateName) {
        await engineSendTemplate({
          accountId: config.account_id,
          userId,
          conversationId: row.conversation_id,
          contactId: row.contact_id,
          templateName,
          language,
          params: [productName],
          buttonParams: { 0: String(row.woo_product_id) },
        })
        await markStatus(db, row.id, 'sent')
        result.sent += 1
        continue
      }

      if (!opts.dryRun) {
        await staffFallback(
          db,
          row.conversation_id,
          `Purchase follow-up pending: "${productName}" was shown but the 24h WhatsApp window is closed and no follow-up template is configured. Contact the customer.`,
        )
        await markStatus(db, row.id, 'skipped')
      }
      result.staffFallback += 1
    } catch (err) {
      console.error('[purchase-followup] process failed for', row.id, err)
      result.errors += 1
    }
  }

  return result
}

export async function processAllFollowups(
  db: SupabaseClient,
  opts: { now?: Date; dryRun?: boolean } = {},
): Promise<FollowupProcessResult & { accounts: number }> {
  const totals: FollowupProcessResult & { accounts: number } = {
    checked: 0,
    sent: 0,
    purchased: 0,
    skipped: 0,
    staffFallback: 0,
    errors: 0,
    accounts: 0,
  }

  const { data, error } = await db
    .from('woocommerce_configs')
    .select(
      'account_id, store_url, is_active, consumer_key, consumer_secret, followup_enabled, followup_template_name, followup_template_language, created_by',
    )
    .eq('is_active', true)

  if (error) {
    console.error('[purchase-followup] config load failed:', error)
    return totals
  }

  for (const row of (data ?? []) as FollowupAccountConfig[]) {
    totals.accounts += 1
    const r = await processAccountFollowups(db, row, opts)
    totals.checked += r.checked
    totals.sent += r.sent
    totals.purchased += r.purchased
    totals.skipped += r.skipped
    totals.staffFallback += r.staffFallback
    totals.errors += r.errors
  }
  return totals
}
