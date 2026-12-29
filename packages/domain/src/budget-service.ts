import { Schema } from 'effect'

import {
  BudgetGroupId,
  BudgetGroupMonth,
  BudgetMonth,
  BudgetMonthKey,
  SavingsEntry,
  SavingsPotId,
} from './budget.js'
import {
  ClientMutationId,
  conflictFields,
  forbiddenFields,
  notFoundFields,
  validationFields,
} from './planning/common.js'

/** Typed errors for the budget settlement service. */
export class BudgetValidationError extends Schema.TaggedError<BudgetValidationError>()(
  'BudgetValidationError',
  validationFields,
) {}

export class BudgetForbidden extends Schema.TaggedError<BudgetForbidden>()(
  'BudgetForbidden',
  forbiddenFields,
) {}

export class BudgetConflict extends Schema.TaggedError<BudgetConflict>()(
  'BudgetConflict',
  conflictFields,
) {}

export class BudgetMonthStale extends Schema.TaggedError<BudgetMonthStale>()(
  'BudgetMonthStale',
  { monthKey: Schema.String },
) {}

export class BudgetCategoryUnresolved extends Schema.TaggedError<BudgetCategoryUnresolved>()(
  'BudgetCategoryUnresolved',
  { monthKey: Schema.String, categoryId: Schema.String },
) {}

export class BudgetMonthClosed extends Schema.TaggedError<BudgetMonthClosed>()(
  'BudgetMonthClosed',
  { monthKey: Schema.String },
) {}

export class BudgetMonthNotClosed extends Schema.TaggedError<BudgetMonthNotClosed>()(
  'BudgetMonthNotClosed',
  { monthKey: Schema.String },
) {}

export class BudgetLeftoverPending extends Schema.TaggedError<BudgetLeftoverPending>()(
  'BudgetLeftoverPending',
  { monthKey: Schema.String },
) {}

export class BudgetNoLeftover extends Schema.TaggedError<BudgetNoLeftover>()(
  'BudgetNoLeftover',
  { monthKey: Schema.String, groupId: BudgetGroupId },
) {}

export class BudgetPotInsufficient extends Schema.TaggedError<BudgetPotInsufficient>()(
  'BudgetPotInsufficient',
  { potId: SavingsPotId },
) {}

export class BudgetNotFound extends Schema.TaggedError<BudgetNotFound>()(
  'BudgetNotFound',
  notFoundFields(Schema.String),
) {}

export const BudgetServiceError = Schema.Union([
  BudgetValidationError,
  BudgetForbidden,
  BudgetConflict,
  BudgetMonthStale,
  BudgetCategoryUnresolved,
  BudgetMonthClosed,
  BudgetMonthNotClosed,
  BudgetLeftoverPending,
  BudgetNoLeftover,
  BudgetPotInsufficient,
  BudgetNotFound,
])
export type BudgetServiceError = Schema.Schema.Type<typeof BudgetServiceError>

const actionFields = {
  monthKey: BudgetMonthKey,
  expectedFingerprint: Schema.String,
  clientMutationId: ClientMutationId,
}

export const MoveBudgetLeftoverInput = Schema.Struct({
  ...actionFields,
  groupId: BudgetGroupId,
  potId: SavingsPotId,
})
export type MoveBudgetLeftoverInput = Schema.Schema.Type<
  typeof MoveBudgetLeftoverInput
>

export const CloseBudgetMonthInput = Schema.Struct(actionFields)
export type CloseBudgetMonthInput = Schema.Schema.Type<
  typeof CloseBudgetMonthInput
>

export const ReopenBudgetMonthInput = Schema.Struct(actionFields)
export type ReopenBudgetMonthInput = Schema.Schema.Type<
  typeof ReopenBudgetMonthInput
>

/** Rows the client adopts into its mirror after a gated mutation. */
export const BudgetSettlementRow = Schema.Union([
  BudgetMonth,
  BudgetGroupMonth,
  SavingsEntry,
])
export type BudgetSettlementRow = Schema.Schema.Type<typeof BudgetSettlementRow>

export const BudgetSettlementResult = Schema.Struct({
  rows: Schema.Array(BudgetSettlementRow),
})
export type BudgetSettlementResult = Schema.Schema.Type<
  typeof BudgetSettlementResult
>
