import { phonesMatch } from '@/lib/whatsapp/phone-utils'
import { restAuthorizationHeader } from './rest-api'
import { assertStoreUrlDeliverable, normalizeStoreUrl } from './store-url'

const DEFAULT_TIMEOUT_MS = 8_000
const PAID_STATUSES = new Set(['processing', 'completed', 'on-hold'])

export interface WooOrderMatch {
  id: number
  status: string
  dateCreated: string
}

interface RestOrderRaw {
  id?: number
  status?: string
  date_created?: string
  date_created_gmt?: string
  billing?: { phone?: string; email?: string }
  shipping?: { phone?: string }
}

export function orderCountsAsBought(status: string | undefined): boolean {
  return !!status && PAID_STATUSES.has(status)
}

function lastNineDigits(phone: string): string {
  return phone.replace(/\D/g, '').slice(-9)
}

export function orderMatchesPhone(order: RestOrderRaw, phone: string): boolean {
  if (!phone.trim()) return false
  const candidates = [order.billing?.phone, order.shipping?.phone]
  const tail = lastNineDigits(phone)
  return candidates.some((value) => {
    if (!value) return false
    if (phonesMatch(value, phone)) return true
    // Woo billing is often a local number (`04…`) while WhatsApp stores E.164.
    return tail.length >= 8 && lastNineDigits(value) === tail
  })
}

/**
 * True when this phone placed a paid/processing/on-hold order at or
 * after `sinceIso`. Requires WooCommerce REST Read permission.
 */
export async function customerHasOrderSince(args: {
  storeUrl: string
  consumerKey: string
  consumerSecret: string
  phone: string
  sinceIso: string
  timeoutMs?: number
}): Promise<boolean> {
  const orders = await fetchOrdersSince(args)
  return orders.some(
    (order) => orderCountsAsBought(order.status) && orderMatchesPhone(order, args.phone),
  )
}

export async function fetchOrdersSince(args: {
  storeUrl: string
  consumerKey: string
  consumerSecret: string
  phone: string
  sinceIso: string
  timeoutMs?: number
}): Promise<RestOrderRaw[]> {
  const storeUrl = normalizeStoreUrl(args.storeUrl)
  if (!storeUrl.startsWith('https://')) {
    throw new Error('WooCommerce REST API requires https')
  }
  await assertStoreUrlDeliverable(storeUrl)

  const digits = args.phone.replace(/\D/g, '')
  const search = digits.slice(-9) || digits
  const after = new Date(args.sinceIso)
  const afterIso = Number.isNaN(after.getTime()) ? args.sinceIso : after.toISOString()
  const url = new URL(`${storeUrl}/wp-json/wc/v3/orders`)
  url.searchParams.set('per_page', '50')
  url.searchParams.set('after', afterIso)
  url.searchParams.set('orderby', 'date')
  url.searchParams.set('order', 'desc')
  if (search) url.searchParams.set('search', search)

  const timeoutMs = args.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const res = await fetch(url.toString(), {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      Authorization: restAuthorizationHeader(args.consumerKey, args.consumerSecret),
    },
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'manual',
  })
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200)
    throw new Error(
      `WooCommerce REST API returned ${res.status}${detail ? `: ${detail}` : ''}`,
    )
  }
  const json = (await res.json().catch(() => null)) as unknown
  if (!Array.isArray(json)) return []
  return json as RestOrderRaw[]
}
