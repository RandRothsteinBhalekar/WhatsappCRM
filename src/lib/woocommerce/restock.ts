import type { SupabaseClient } from '@/lib/db/supabase-types'
import { decrypt } from '@/lib/whatsapp/encryption'
import {
  engineSendTemplate,
  engineSendText,
} from '@/lib/automations/meta-send'
import { fetchRestProductById } from './rest-api'
import { fetchStoreProductById } from './store-api'
import {
  listWaitingByAccount,
  markWaitlistNotified,
  tagRestockPending,
  type WaitlistRow,
} from './waitlist'

const SESSION_MS = 24 * 60 * 60 * 1000

export interface RestockAccountConfig {
  account_id: string
  store_url: string
  is_active: boolean
  consumer_key: string | null
  consumer_secret: string | null
  restock_template_name: string | null
  restock_template_language: string | null
  created_by: string | null
}

export interface RestockNotifyResult {
  checked: number
  notified: number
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

async function resolveProductStock(
  config: RestockAccountConfig,
  productId: number,
): Promise<{ inStock: boolean; name: string | null; permalink: string | null } | null> {
  const key = decryptSecret(config.consumer_key)
  const secret = decryptSecret(config.consumer_secret)
  try {
    if (key && secret) {
      const product = await fetchRestProductById({
        storeUrl: config.store_url,
        consumerKey: key,
        consumerSecret: secret,
        productId,
      })
      if (!product) return null
      return {
        inStock: product.inStock,
        name: product.name,
        permalink: product.permalink,
      }
    }
    const product = await fetchStoreProductById({
      storeUrl: config.store_url,
      productId,
    })
    if (!product) return null
    return {
      inStock: product.inStock,
      name: product.name,
      permalink: product.permalink,
    }
  } catch (err) {
    console.error('[restock] product lookup failed:', productId, err)
    return null
  }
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
  config: RestockAccountConfig,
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

/**
 * Process waiting restock rows for one account. Safe to call from cron.
 */
export async function processAccountRestock(
  db: SupabaseClient,
  config: RestockAccountConfig,
): Promise<RestockNotifyResult> {
  const result: RestockNotifyResult = {
    checked: 0,
    notified: 0,
    staffFallback: 0,
    errors: 0,
  }
  if (!config.is_active || !config.store_url) return result

  const userId = await resolveSendUserId(db, config)
  if (!userId) {
    console.warn('[restock] no user for account', config.account_id)
    return result
  }

  const rows = await listWaitingByAccount(db, config.account_id)
  const byProduct = new Map<number, WaitlistRow[]>()
  for (const row of rows) {
    const list = byProduct.get(row.woo_product_id) ?? []
    list.push(row)
    byProduct.set(row.woo_product_id, list)
  }

  for (const [productId, waiters] of byProduct) {
    result.checked += 1
    const stock = await resolveProductStock(config, productId)
    if (!stock?.inStock) continue

    const name = stock.name ?? waiters[0]?.product_name ?? 'your item'
    const link = stock.permalink ?? waiters[0]?.permalink ?? ''
    const templateName = config.restock_template_name?.trim() || null
    const language = config.restock_template_language?.trim() || 'en_US'

    for (const row of waiters) {
      try {
        const conversationId = row.conversation_id
        if (!conversationId) {
          await staffFallback(db, config.account_id, row, userId, name)
          result.staffFallback += 1
          continue
        }

        if (templateName) {
          await engineSendTemplate({
            accountId: config.account_id,
            userId,
            conversationId,
            contactId: row.contact_id,
            templateName,
            language,
            params: [name, link].filter(Boolean),
          })
          await markWaitlistNotified(db, row.id)
          result.notified += 1
          continue
        }

        const lastAt = await lastCustomerMessageAt(db, conversationId)
        const inWindow = lastAt != null && Date.now() - lastAt < SESSION_MS
        if (inWindow) {
          const text = link
            ? `Good news! ${name} is back in stock. You can view it here: ${link}`
            : `Good news! ${name} is back in stock.`
          await engineSendText({
            accountId: config.account_id,
            userId,
            conversationId,
            contactId: row.contact_id,
            text,
          })
          await markWaitlistNotified(db, row.id)
          result.notified += 1
          continue
        }

        await staffFallback(db, config.account_id, row, userId, name)
        result.staffFallback += 1
      } catch (err) {
        console.error('[restock] notify failed for', row.id, err)
        result.errors += 1
      }
    }
  }

  return result
}

async function staffFallback(
  db: SupabaseClient,
  accountId: string,
  row: WaitlistRow,
  userId: string,
  productName: string,
): Promise<void> {
  await tagRestockPending(db, accountId, row.contact_id, userId)
  if (row.conversation_id) {
    const summary =
      `Restock pending: "${productName}" is back in stock but the 24h WhatsApp ` +
      `window is closed and no restock template is configured. Contact the customer.`
    await db
      .from('conversations')
      .update({
        ai_handoff_summary: summary,
      })
      .eq('id', row.conversation_id)
  }
  // Leave status=waiting so a later template config / inbound can still notify;
  // operators can cancel manually. Mark notified only when a message was sent.
}

/**
 * Load active Woo configs that may have waitlist traffic and process each.
 */
export async function processAllRestockQueues(
  db: SupabaseClient,
): Promise<RestockNotifyResult & { accounts: number }> {
  const totals: RestockNotifyResult & { accounts: number } = {
    checked: 0,
    notified: 0,
    staffFallback: 0,
    errors: 0,
    accounts: 0,
  }

  const { data, error } = await db
    .from('woocommerce_configs')
    .select(
      'account_id, store_url, is_active, consumer_key, consumer_secret, restock_template_name, restock_template_language, created_by',
    )
    .eq('is_active', true)

  if (error) {
    console.error('[restock] config load failed:', error)
    return totals
  }

  for (const row of (data ?? []) as RestockAccountConfig[]) {
    totals.accounts += 1
    const r = await processAccountRestock(db, row)
    totals.checked += r.checked
    totals.notified += r.notified
    totals.staffFallback += r.staffFallback
    totals.errors += r.errors
  }
  return totals
}
