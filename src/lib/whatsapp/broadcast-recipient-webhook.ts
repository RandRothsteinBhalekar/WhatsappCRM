import type { SupabaseClient } from '@/lib/db/supabase-types';

import { allowedPredecessors, isRecipientStatus } from '@/lib/broadcast-status';

export const BROADCAST_REPLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export interface RecipientStatusFailure {
  code: number;
  title: string;
  details: string | null;
}

export interface RecipientStatusEvent {
  whatsappMessageId: string;
  status: string;
  occurredAt: string;
  failure: RecipientStatusFailure | null;
}

export type RecipientStatusOutcome = 'updated' | 'skipped' | 'error';

function failureMessage(failure: RecipientStatusFailure): string {
  return (
    `[${failure.code}] ${failure.title}` +
    (failure.details ? `: ${failure.details}` : '')
  );
}

export async function applyBroadcastRecipientStatus(
  db: SupabaseClient,
  event: RecipientStatusEvent
): Promise<RecipientStatusOutcome> {
  if (!isRecipientStatus(event.status)) return 'skipped';
  const predecessors = allowedPredecessors(event.status);
  if (predecessors.length === 0) return 'skipped';

  const update: Record<string, unknown> = { status: event.status };
  if (event.status === 'sent') update.sent_at = event.occurredAt;
  if (event.status === 'delivered') update.delivered_at = event.occurredAt;
  if (event.status === 'read') update.read_at = event.occurredAt;
  if (event.failure) update.error_message = failureMessage(event.failure);

  const { data, error } = await db
    .from('broadcast_recipients')
    .update(update)
    .eq('whatsapp_message_id', event.whatsappMessageId)
    .in('status', predecessors)
    .select('id');

  if (error) {
    console.error('Error updating broadcast recipient status:', error);
    return 'error';
  }
  return data && data.length > 0 ? 'updated' : 'skipped';
}

interface LatestBroadcastRecipient {
  id: string;
  status: string;
  sent_at: string | null;
}

export function isReplyAttributable(
  recipient: LatestBroadcastRecipient,
  now: Date
): boolean {
  if (!isRecipientStatus(recipient.status)) return false;
  if (!allowedPredecessors('replied').includes(recipient.status)) return false;
  if (!recipient.sent_at) return false;
  const sentAt = Date.parse(recipient.sent_at);
  if (Number.isNaN(sentAt)) return false;
  return now.getTime() - sentAt <= BROADCAST_REPLY_WINDOW_MS;
}

/** How many of the contact's newest recipient rows to check for the account. */
const REPLY_LOOKUP_ROWS = 20;

export async function flagBroadcastReply(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  now: Date = new Date()
): Promise<RecipientStatusOutcome> {
  // Two plain queries. The local query builder has no `!inner` joins, so the
  // account scope is read from `broadcasts` directly.
  const { data: rows, error } = await db
    .from('broadcast_recipients')
    .select('id, status, sent_at, broadcast_id')
    .eq('contact_id', contactId)
    .order('created_at', { ascending: false })
    .limit(REPLY_LOOKUP_ROWS);

  if (error) {
    console.error('Error fetching latest broadcast recipient:', error);
    return 'error';
  }
  const recent = (rows ?? []) as (LatestBroadcastRecipient & { broadcast_id: string | null })[];
  const broadcastIds = [
    ...new Set(recent.map((row) => row.broadcast_id).filter((id): id is string => !!id)),
  ];
  if (broadcastIds.length === 0) return 'skipped';

  const { data: owned, error: ownedError } = await db
    .from('broadcasts')
    .select('id')
    .eq('account_id', accountId)
    .in('id', broadcastIds);

  if (ownedError) {
    console.error('Error checking broadcasts for the account:', ownedError);
    return 'error';
  }
  const inAccount = new Set(((owned ?? []) as { id: string }[]).map((b) => b.id));
  // The newest recipient row in this account. An older broadcast is never
  // walked back to once the newest one has been handled.
  const latest = recent.find((row) => row.broadcast_id != null && inAccount.has(row.broadcast_id)) ?? null;
  if (!latest || !isReplyAttributable(latest, now)) return 'skipped';

  const { data: updated, error: updateError } = await db
    .from('broadcast_recipients')
    .update({ status: 'replied', replied_at: now.toISOString() })
    .eq('id', latest.id)
    .in('status', allowedPredecessors('replied'))
    .select('id');

  if (updateError) {
    console.error('Error marking broadcast recipient replied:', updateError);
    return 'error';
  }
  return updated && updated.length > 0 ? 'updated' : 'skipped';
}
