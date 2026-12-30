import type { SupabaseClient } from '@/lib/db/supabase-types'
import type { CatalogueItem } from './catalogue'

export interface WaitlistEnrollArgs {
  db: SupabaseClient
  accountId: string
  contactId: string
  conversationId: string
  productId: number
  /** Optional catalogue row for name/permalink; looked up from items if provided. */
  items?: CatalogueItem[]
  productName?: string | null
  permalink?: string | null
}

export interface WaitlistRow {
  id: string
  account_id: string
  contact_id: string
  conversation_id: string | null
  woo_product_id: number
  product_name: string | null
  permalink: string | null
  status: 'waiting' | 'notified' | 'cancelled'
}

/**
 * Enroll a contact for restock notify on a Woo product. Idempotent for
 * an already-waiting row (unique partial index).
 */
export async function enrollStockWaitlist(
  args: WaitlistEnrollArgs,
): Promise<{ enrolled: boolean; rowId?: string; failed?: boolean }> {
  const fromItems = args.items?.find((i) => i.id === args.productId)
  const productName = args.productName ?? fromItems?.name ?? null
  const permalink = args.permalink ?? fromItems?.permalink ?? null

  const { data, error } = await args.db
    .from('stock_waitlist')
    .insert({
      account_id: args.accountId,
      contact_id: args.contactId,
      conversation_id: args.conversationId,
      woo_product_id: args.productId,
      product_name: productName,
      permalink,
      status: 'waiting',
    })
    .select('id')
    .maybeSingle()

  if (error?.code === '23505') return { enrolled: false }
  if (error) {
    console.error('[waitlist] enroll failed:', error)
    return { enrolled: false, failed: true }
  }
  return { enrolled: true, rowId: data?.id as string | undefined }
}

export async function listWaitingByAccount(
  db: SupabaseClient,
  accountId: string,
  limit = 100,
): Promise<WaitlistRow[]> {
  const { data, error } = await db
    .from('stock_waitlist')
    .select(
      'id, account_id, contact_id, conversation_id, woo_product_id, product_name, permalink, status',
    )
    .eq('account_id', accountId)
    .eq('status', 'waiting')
    .order('created_at', { ascending: true })
    .limit(limit)
  if (error) {
    console.error('[waitlist] list failed:', error)
    return []
  }
  return (data ?? []) as WaitlistRow[]
}

export async function markWaitlistNotified(
  db: SupabaseClient,
  rowId: string,
): Promise<void> {
  await db
    .from('stock_waitlist')
    .update({
      status: 'notified',
      notified_at: new Date().toISOString(),
    })
    .eq('id', rowId)
    .eq('status', 'waiting')
}

/** Find-or-create the `restock-pending` tag and attach it to the contact. */
export async function tagRestockPending(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  /** Required for tags.user_id NOT NULL. */
  userId: string,
): Promise<void> {
  const name = 'restock-pending'
  let tagId: string | null = null
  const { data: existing } = await db
    .from('tags')
    .select('id')
    .eq('account_id', accountId)
    .eq('name', name)
    .maybeSingle()
  if (existing?.id) {
    tagId = existing.id as string
  } else {
    const { data: created, error } = await db
      .from('tags')
      .insert({
        account_id: accountId,
        user_id: userId,
        name,
        color: '#f59e0b',
      })
      .select('id')
      .maybeSingle()
    if (error && error.code !== '23505') {
      console.error('[waitlist] create tag failed:', error)
      return
    }
    if (created?.id) tagId = created.id as string
    else {
      const { data: again } = await db
        .from('tags')
        .select('id')
        .eq('account_id', accountId)
        .eq('name', name)
        .maybeSingle()
      tagId = (again?.id as string) ?? null
    }
  }
  if (!tagId) return
  const { error } = await db.from('contact_tags').insert({
    contact_id: contactId,
    tag_id: tagId,
  })
  if (error && error.code !== '23505') {
    console.error('[waitlist] tag contact failed:', error)
  }
}
