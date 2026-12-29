import { Option, Schema } from 'effect'

import {
  type BudgetSettlementRow,
  type CloseBudgetMonthInput,
  type MoveBudgetLeftoverInput,
  type ReopenBudgetMonthInput,
} from '@tali/domain'
import type { LocalStore, ServerRow } from '@tali/sync-client'

import { withRpcClient } from './rpc'

/**
 * Budget month settlement RPC wrappers and mirror adoption.
 *
 * Moving leftover to a savings pot, closing a month and reopening it are gated
 * server actions: they check the month fingerprint and return the authoritative
 * rows the client adopts into its mirror. Everything else about budgeting stays
 * local-first through `budget-writes.ts`.
 */

export const moveBudgetLeftover = (input: MoveBudgetLeftoverInput) =>
  withRpcClient(client => client.MoveBudgetLeftover(input))

export const closeBudgetMonth = (input: CloseBudgetMonthInput) =>
  withRpcClient(client => client.CloseBudgetMonth(input))

export const reopenBudgetMonth = (input: ReopenBudgetMonthInput) =>
  withRpcClient(client => client.ReopenBudgetMonth(input))

const serverRowOf = (row: BudgetSettlementRow): ServerRow => ({
  entityType: row.type,
  entityId: row.id,
  version: row.version,
  updatedAt: row.updatedAt,
  deletedAt: row.deletedAt,
  data: { ...row },
})

/** Adopt the authoritative rows a settlement mutation returned. */
export const adoptBudgetSettlementRows = async (
  store: LocalStore,
  rows: ReadonlyArray<BudgetSettlementRow>,
): Promise<void> => {
  if (rows.length === 0) {
    return
  }

  await store.mergeServer(rows.map(serverRowOf))
}

const SettlementFailureEnvelope = Schema.Struct({
  _tag: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.Unknown),
  reason: Schema.optional(Schema.Unknown),
})

type SettlementFailureEnvelope = typeof SettlementFailureEnvelope.Type

const asSettlementFailureEnvelope = Schema.decodeUnknownOption(
  SettlementFailureEnvelope,
)

const failureTagOfEnvelope = (
  envelope: SettlementFailureEnvelope,
  depth: number,
): string | undefined => {
  const { _tag: tag } = envelope

  if (tag !== undefined && tag !== 'RpcClientError') {
    return tag
  }

  if (depth > 3) {
    return undefined
  }

  for (const nested of [envelope.cause, envelope.error, envelope.reason]) {
    const maybeNested = asSettlementFailureEnvelope(nested)

    if (Option.isSome(maybeNested)) {
      const found = failureTagOfEnvelope(maybeNested.value, depth + 1)

      if (found !== undefined) {
        return found
      }
    }
  }

  return undefined
}

const failureTagOf = (cause: unknown): string | undefined => {
  const maybeEnvelope = asSettlementFailureEnvelope(cause)

  return Option.isSome(maybeEnvelope)
    ? failureTagOfEnvelope(maybeEnvelope.value, 0)
    : undefined
}

const settlementMessageForTag = (tag: string | undefined): string => {
  switch (tag) {
    case 'BudgetMonthStale':
      return 'این ماه تغییر کرده است؛ دوباره بررسی کنید.'
    case 'BudgetCategoryUnresolved':
      return 'دستهٔ بعضی تراکنش‌ها پیدا نشد. همگام‌سازی کنید یا دستهٔ آن‌ها را تغییر دهید.'
    case 'BudgetMonthClosed':
      return 'این ماه بسته شده است؛ برای تغییر ابتدا آن را باز کنید.'
    case 'BudgetMonthNotClosed':
      return 'این ماه هنوز بسته نشده است.'
    case 'BudgetLeftoverPending':
      return 'هنوز باقی‌ماندهٔ گروه‌های دیگری برای انتقال باقی مانده است.'
    case 'BudgetNoLeftover':
      return 'برای این گروه باقی‌مانده‌ای برای انتقال وجود ندارد.'
    case 'BudgetPotInsufficient':
      return 'موجودی صندوق پس‌انداز برای این انتقال کافی نیست.'
    case 'BudgetValidationError':
      return 'اطلاعات ارسالی معتبر نیست.'
    case 'BudgetForbidden':
      return 'دسترسی به این بودجه مجاز نیست.'
    case 'BudgetConflict':
      return 'این بودجه هم‌زمان تغییر کرده است؛ دوباره تلاش کنید.'
    case 'BudgetNotFound':
      return 'این مورد بودجه پیدا نشد.'
    case 'Unauthorized':
      return 'نشست منقضی شده است؛ دوباره وارد شوید.'
    default:
      return 'ارتباط با سرور برقرار نشد؛ دوباره تلاش کنید.'
  }
}

/** Persian copy for a settlement failure, keyed by its tagged error. */
export const budgetSettlementErrorMessage = (cause: unknown): string =>
  settlementMessageForTag(failureTagOf(cause))
