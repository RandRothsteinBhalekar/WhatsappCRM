import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@/lib/db/supabase-types'
import {
  applyMessageStatus,
  applyPendingMessageStatuses,
  type IncomingMessageStatus,
} from './message-status-sync'

type Row = Record<string, unknown>

/**
 * In-memory stand-in for the subset of the query builder the status sync
 * uses. It mirrors the real builder's limits: no embedded joins (`!inner`,
 * `table(...)` in a select list) and no dotted filter columns. Tenancy lives
 * on `conversations`, so tests must model it there, the way the database
 * does, rather than putting `account_id` on a message row.
 */
function fakeDb(tables: Record<string, Row[]>) {
  function assertPlainSelect(columns: string) {
    if (/[!()]/.test(columns)) {
      throw new Error(`fake db: embedded select not supported: ${columns}`)
    }
  }
  function assertPlainColumn(column: string) {
    if (column.includes('.')) {
      throw new Error(`fake db: dotted column not supported: ${column}`)
    }
  }

  function query(table: string) {
    const filters: ((row: Row) => boolean)[] = []
    let action: { kind: 'select' | 'update' | 'delete'; patch?: Row } = { kind: 'select' }
    const rows = () => (tables[table] ??= [])
    const matching = () => rows().filter((row) => filters.every((f) => f(row)))

    const builder = {
      select(columns = '*') {
        assertPlainSelect(columns)
        return builder
      },
      update(patch: Row) {
        action = { kind: 'update', patch }
        return builder
      },
      delete() {
        action = { kind: 'delete' }
        return builder
      },
      upsert(row: Row, options: { onConflict: string }) {
        const keys = options.onConflict.split(',')
        const exists = rows().some((r) => keys.every((k) => r[k] === row[k]))
        if (!exists) rows().push({ created_at: new Date().toISOString(), ...row })
        return Promise.resolve({ error: null })
      },
      eq(column: string, value: unknown) {
        assertPlainColumn(column)
        filters.push((row) => row[column] === value)
        return builder
      },
      neq(column: string, value: unknown) {
        assertPlainColumn(column)
        filters.push((row) => row[column] !== value)
        return builder
      },
      in(column: string, values: unknown[]) {
        assertPlainColumn(column)
        filters.push((row) => values.includes(row[column]))
        return builder
      },
      lt(column: string, value: string) {
        assertPlainColumn(column)
        filters.push((row) => String(row[column]) < value)
        return builder
      },
      limit() {
        return builder
      },
      then(resolve: (result: { data: Row[]; error: null }) => unknown) {
        const hit = matching()
        if (action.kind === 'update') hit.forEach((row) => Object.assign(row, action.patch))
        if (action.kind === 'delete') tables[table] = rows().filter((row) => !hit.includes(row))
        return Promise.resolve({ data: hit.map((row) => ({ ...row })), error: null }).then(resolve)
      },
    }
    return builder
  }

  return { from: query } as unknown as SupabaseClient
}

const status = (overrides: Partial<IncomingMessageStatus> = {}): IncomingMessageStatus => ({
  wamid: 'wamid.1',
  status: 'delivered',
  failure: null,
  statusAt: '2026-10-16T10:00:00.000Z',
  ...overrides,
})

/** A `messages` row. Real rows carry no account_id; the conversation does. */
function message(overrides: Row = {}): Row {
  return {
    id: 'm1',
    conversation_id: 'c1',
    message_id: 'wamid.1',
    status: 'sent',
    ...overrides,
  }
}

/** A `conversations` row: the account that owns the thread. */
function conversation(overrides: Row = {}): Row {
  return { id: 'c1', account_id: 'acc-1', ...overrides }
}

describe('applyMessageStatus', () => {
  it('advances the row and reports it', async () => {
    const tables = { messages: [message()], conversations: [conversation()] }
    const advanced = await applyMessageStatus(fakeDb(tables), 'acc-1', status())
    expect(advanced).toEqual([
      expect.objectContaining({ id: 'm1', conversation_id: 'c1', status: 'delivered' }),
    ])
    expect(tables.messages[0].status).toBe('delivered')
  })

  it('ignores a delivered that arrives after read', async () => {
    const tables = {
      messages: [message({ status: 'read' })],
      conversations: [conversation()],
    }
    const advanced = await applyMessageStatus(fakeDb(tables), 'acc-1', status())
    expect(advanced).toEqual([])
    expect(tables.messages[0].status).toBe('read')
  })

  it('ignores a failed that arrives after read, keeping error columns empty', async () => {
    const tables = {
      messages: [message({ status: 'read' })],
      conversations: [conversation()],
    }
    await applyMessageStatus(
      fakeDb(tables),
      'acc-1',
      status({ status: 'failed', failure: { code: 131049, title: 'x', details: null } }),
    )
    expect(tables.messages[0].status).toBe('read')
    expect(tables.messages[0]).not.toHaveProperty('error_code')
  })

  it('stores the failure reason alongside a valid failed status', async () => {
    const tables = { messages: [message()], conversations: [conversation()] }
    await applyMessageStatus(
      fakeDb(tables),
      'acc-1',
      status({ status: 'failed', failure: { code: 131049, title: 'Blocked', details: 'd' } }),
    )
    expect(tables.messages[0]).toMatchObject({
      status: 'failed',
      error_code: 131049,
      error_title: 'Blocked',
      error_details: 'd',
    })
  })

  it('never touches the same wamid in another account', async () => {
    const tables = {
      messages: [message(), message({ id: 'm2', conversation_id: 'c2' })],
      conversations: [conversation(), conversation({ id: 'c2', account_id: 'acc-2' })],
    }
    await applyMessageStatus(fakeDb(tables), 'acc-1', status({ status: 'read' }))
    expect(tables.messages[0].status).toBe('read')
    expect(tables.messages[1].status).toBe('sent')
  })

  it('advances rows in the account across several of its conversations', async () => {
    const tables = {
      messages: [message(), message({ id: 'm2', conversation_id: 'c2' })],
      conversations: [conversation(), conversation({ id: 'c2' })],
    }
    const advanced = await applyMessageStatus(fakeDb(tables), 'acc-1', status({ status: 'read' }))
    expect(advanced.map((r) => r.id).sort()).toEqual(['m1', 'm2'])
    expect(tables.messages.map((r) => r.status)).toEqual(['read', 'read'])
  })

  it('parks a status whose message row does not exist yet', async () => {
    const tables: Record<string, Row[]> = { messages: [], conversations: [] }
    const advanced = await applyMessageStatus(fakeDb(tables), 'acc-1', status({ status: 'failed' }))
    expect(advanced).toEqual([])
    expect(tables.pending_message_statuses).toEqual([
      expect.objectContaining({ account_id: 'acc-1', wamid: 'wamid.1', status: 'failed' }),
    ])
  })

  it('prunes parked statuses older than a day', async () => {
    const tables: Record<string, Row[]> = {
      messages: [],
      conversations: [],
      pending_message_statuses: [
        { account_id: 'acc-1', wamid: 'wamid.old', status: 'sent', created_at: '2000-01-01T00:00:00.000Z' },
      ],
    }
    await applyMessageStatus(fakeDb(tables), 'acc-1', status())
    expect(tables.pending_message_statuses.map((r) => r.wamid)).toEqual(['wamid.1'])
  })

  it('drops statuses outside the messages CHECK constraint', async () => {
    const tables: Record<string, Row[]> = { messages: [], conversations: [] }
    await applyMessageStatus(fakeDb(tables), 'acc-1', status({ status: 'deleted' }))
    expect(tables.pending_message_statuses).toBeUndefined()
  })
})

describe('applyPendingMessageStatuses', () => {
  it('applies a parked failure once the row is inserted, then clears it', async () => {
    const tables: Record<string, Row[]> = {
      messages: [message()],
      conversations: [conversation()],
      pending_message_statuses: [
        { account_id: 'acc-1', wamid: 'wamid.1', status: 'failed', error_code: 131026, error_title: 'Undeliverable', error_details: null },
      ],
    }
    await applyPendingMessageStatuses(fakeDb(tables), 'acc-1', 'wamid.1')
    expect(tables.messages[0]).toMatchObject({ status: 'failed', error_code: 131026 })
    expect(tables.pending_message_statuses).toEqual([])
  })

  it('folds several parked statuses forward-only', async () => {
    const tables: Record<string, Row[]> = {
      messages: [message()],
      conversations: [conversation()],
      pending_message_statuses: [
        { account_id: 'acc-1', wamid: 'wamid.1', status: 'read', error_code: null },
        { account_id: 'acc-1', wamid: 'wamid.1', status: 'delivered', error_code: null },
      ],
    }
    await applyPendingMessageStatuses(fakeDb(tables), 'acc-1', 'wamid.1')
    expect(tables.messages[0].status).toBe('read')
  })

  it('leaves another account’s parked status alone', async () => {
    const tables: Record<string, Row[]> = {
      messages: [message()],
      conversations: [conversation()],
      pending_message_statuses: [{ account_id: 'acc-2', wamid: 'wamid.1', status: 'read', error_code: null }],
    }
    await applyPendingMessageStatuses(fakeDb(tables), 'acc-1', 'wamid.1')
    expect(tables.messages[0].status).toBe('sent')
    expect(tables.pending_message_statuses).toHaveLength(1)
  })
})
