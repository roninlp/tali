import { Context, Effect, Layer, Option } from 'effect'
import { SqlClient, SqlError } from 'effect/sql'
import {
  BUDGET_CATEGORY_SELECT,
  BUDGET_GROUP_MONTH_SELECT,
  BUDGET_GROUP_SELECT,
  BUDGET_MONTH_SELECT,
  BUDGET_TRANSACTION_SELECT,
  SAVINGS_ENTRY_SELECT,
  SAVINGS_POT_SELECT,
  SyncRepo,
  SyncRepoLive,
} from '@tali/sql'
import {
  type BudgetCategoryKind,
  BudgetCategoryUnresolved,
  BudgetConflict,
  BudgetGroup,
  BudgetGroupMonth,
  BudgetLeftoverPending,
  BudgetMonth,
  BudgetMonthClosed,
  BudgetMonthNotClosed,
  BudgetMonthStale,
  BudgetNoLeftover,
  BudgetNotFound,
  BudgetPotInsufficient,
  type BudgetServiceError,
  type BudgetSettlementResult,
  BudgetTransaction,
  BudgetValidationError,
  type CloseBudgetMonthInput,
  type HouseholdId,
  type MoveBudgetLeftoverInput,
  type ReopenBudgetMonthInput,
  SavingsEntry,
  type SavingsEntryId,
  type SavingsPotId,
  type UserId,
  type Visibility,
  budgetGroupMonthIdOf,
  budgetMonthFingerprint,
  budgetMonthRange,
  isBudgetMonthKey,
  localDateIn,
  uuidV7,
} from '@tali/domain'
import { makeSyncKit, type CommitEntry } from './sync-write.js'

/**
 * `BudgetService` — gated budget settlement actions (MoveBudgetLeftover,
 * CloseBudgetMonth, ReopenBudgetMonth).
 *
 * Budgeting's everyday data (categories, groups, transactions, pots, entries)
 * syncs through the normal offline push/pull path. Month settlement is the
 * one deliberately online action: every mutation here runs through the sync
 * write kit, bumps versions, appends the shared change feed and is replay-safe
 * through the mutation ledger.
 *
 * The client sends a fingerprint over the month's inputs before every action;
 * the server recomputes the same hash through `budgetMonthFingerprint` and
 * refuses a stale view instead of settling against state the user did not see.
 */

export interface BudgetViewer {
  readonly userId: UserId
  readonly householdId: HouseholdId
  readonly timeZone: string
}

export interface BudgetServiceApi {
  readonly moveLeftover: (
    viewer: BudgetViewer,
    input: MoveBudgetLeftoverInput,
    now?: string,
  ) => Effect.Effect<BudgetSettlementResult, BudgetServiceError>
  readonly closeMonth: (
    viewer: BudgetViewer,
    input: CloseBudgetMonthInput,
    now?: string,
  ) => Effect.Effect<BudgetSettlementResult, BudgetServiceError>
  readonly reopenMonth: (
    viewer: BudgetViewer,
    input: ReopenBudgetMonthInput,
    now?: string,
  ) => Effect.Effect<BudgetSettlementResult, BudgetServiceError>
}

const invalid = (
  field: string,
  message: string,
): Effect.Effect<never, BudgetValidationError> =>
  Effect.fail(new BudgetValidationError({ issues: [{ field, message }] }))

interface BudgetCategoryRow extends Record<string, unknown> {
  readonly id: string
  readonly kind: string
}

interface BudgetGroupRow extends Record<string, unknown> {
  readonly id: string
  readonly name: string
  readonly color: string | null
  readonly defaultAmount: number
  readonly categoryIds: unknown
  readonly archivedAt: string | null
  readonly ownerId: string
  readonly householdId: string
  readonly visibility: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly version: number
  readonly deletedAt: string | null
}

interface BudgetGroupMonthRow extends Record<string, unknown> {
  readonly id: string
  readonly groupId: string
  readonly monthKey: string
  readonly name: string
  readonly color: string | null
  readonly allocation: number
  readonly categoryIds: unknown
  readonly ownerId: string
  readonly householdId: string
  readonly visibility: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly version: number
  readonly deletedAt: string | null
}

interface BudgetMonthRow extends Record<string, unknown> {
  readonly id: string
  readonly monthKey: string
  readonly status: string
  readonly closedAt: string | null
  readonly color: string | null
  readonly ownerId: string
  readonly householdId: string
  readonly visibility: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly version: number
  readonly deletedAt: string | null
}

interface BudgetTransactionRow extends Record<string, unknown> {
  readonly id: string
  readonly amount: number
  readonly categoryId: string
  readonly cardId: string | null
  readonly date: string
  readonly note: string | null
  readonly color: string | null
  readonly ownerId: string
  readonly householdId: string
  readonly visibility: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly version: number
  readonly deletedAt: string | null
}

interface SavingsEntryRow extends Record<string, unknown> {
  readonly id: string
  readonly potId: string
  readonly amount: number
  readonly kind: string
  readonly date: string
  readonly note: string | null
  readonly sourceMonthKey: string | null
  readonly sourceGroupId: string | null
  readonly color: string | null
  readonly ownerId: string
  readonly householdId: string
  readonly visibility: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly version: number
  readonly deletedAt: string | null
}

const errorText = (error: unknown): string => {
  const parts: Array<string> = []
  const seen = new Set<unknown>()
  const visit = (value: unknown): void => {
    if (value === null || value === undefined || seen.has(value)) return
    if (typeof value === 'string') {
      parts.push(value)
      return
    }
    if (typeof value !== 'object') return
    seen.add(value)
    const record = value as Record<string, unknown>
    for (const key of [
      'message',
      'code',
      'errstr',
      'cause',
      'reason',
      'error',
    ]) {
      if (key in record) visit(record[key])
    }
  }
  visit(error)
  return parts.join(' ')
}

/** D1 stores the array columns as JSON text. */
const parseStringArray = (value: unknown): ReadonlyArray<string> => {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === 'string')
  }
  if (typeof value !== 'string') return []
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === 'string')
      : []
  } catch {
    return []
  }
}

const toBudgetGroup = (row: BudgetGroupRow): BudgetGroup =>
  new BudgetGroup({
    id: row.id as BudgetGroup['id'],
    type: 'budgetGroup',
    name: row.name,
    defaultAmount: Number(row.defaultAmount),
    categoryIds: parseStringArray(
      row.categoryIds,
    ) as BudgetGroup['categoryIds'],
    archivedAt: row.archivedAt,
    ownerId: row.ownerId as UserId,
    householdId: row.householdId as HouseholdId,
    visibility: row.visibility as Visibility,
    color: row.color,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    version: Number(row.version),
    deletedAt: row.deletedAt,
  })

const toBudgetGroupMonth = (row: BudgetGroupMonthRow): BudgetGroupMonth =>
  new BudgetGroupMonth({
    id: row.id as BudgetGroupMonth['id'],
    type: 'budgetGroupMonth',
    groupId: row.groupId as BudgetGroupMonth['groupId'],
    monthKey: row.monthKey as BudgetGroupMonth['monthKey'],
    name: row.name,
    color: row.color,
    allocation: Number(row.allocation),
    categoryIds: parseStringArray(
      row.categoryIds,
    ) as BudgetGroupMonth['categoryIds'],
    ownerId: row.ownerId as UserId,
    householdId: row.householdId as HouseholdId,
    visibility: row.visibility as Visibility,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    version: Number(row.version),
    deletedAt: row.deletedAt,
  })

const toBudgetMonth = (row: BudgetMonthRow): BudgetMonth =>
  new BudgetMonth({
    id: row.id as BudgetMonth['id'],
    type: 'budgetMonth',
    monthKey: row.monthKey as BudgetMonth['monthKey'],
    status: row.status === 'closed' ? 'closed' : 'open',
    closedAt: row.closedAt,
    ownerId: row.ownerId as UserId,
    householdId: row.householdId as HouseholdId,
    visibility: row.visibility as Visibility,
    color: row.color,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    version: Number(row.version),
    deletedAt: row.deletedAt,
  })

const toBudgetTransaction = (row: BudgetTransactionRow): BudgetTransaction =>
  new BudgetTransaction({
    id: row.id as BudgetTransaction['id'],
    type: 'budgetTransaction',
    amount: Number(row.amount),
    categoryId: row.categoryId as BudgetTransaction['categoryId'],
    cardId: row.cardId as BudgetTransaction['cardId'],
    date: row.date as BudgetTransaction['date'],
    note: row.note,
    ownerId: row.ownerId as UserId,
    householdId: row.householdId as HouseholdId,
    visibility: row.visibility as Visibility,
    color: row.color,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    version: Number(row.version),
    deletedAt: row.deletedAt,
  })

const toSavingsEntry = (row: SavingsEntryRow): SavingsEntry =>
  new SavingsEntry({
    id: row.id as SavingsEntry['id'],
    type: 'savingsEntry',
    potId: row.potId as SavingsEntry['potId'],
    amount: Number(row.amount),
    kind: row.kind === 'withdrawal' ? 'withdrawal' : 'deposit',
    date: row.date as SavingsEntry['date'],
    note: row.note,
    sourceMonthKey: row.sourceMonthKey as SavingsEntry['sourceMonthKey'],
    sourceGroupId: row.sourceGroupId as SavingsEntry['sourceGroupId'],
    ownerId: row.ownerId as UserId,
    householdId: row.householdId as HouseholdId,
    visibility: row.visibility as Visibility,
    color: row.color,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    version: Number(row.version),
    deletedAt: row.deletedAt,
  })

interface BudgetMonthState {
  readonly revision: number
  readonly spentByCategory: ReadonlyMap<string, number>
  readonly month: BudgetMonth | null
  readonly transactions: ReadonlyArray<BudgetTransaction>
  readonly groupMonths: ReadonlyArray<BudgetGroupMonth>
  readonly groups: ReadonlyArray<BudgetGroup>
  readonly savingsEntries: ReadonlyArray<SavingsEntry>
  readonly categoryKinds: ReadonlyMap<string, BudgetCategoryKind>
}

interface GroupSnapshot {
  readonly groupId: string
  readonly name: string
  readonly color: string | null
  readonly allocation: number
  readonly categoryIds: ReadonlyArray<string>
}

const snapshotOfGroupMonth = (row: BudgetGroupMonth): GroupSnapshot => ({
  groupId: row.groupId,
  name: row.name,
  color: row.color,
  allocation: row.allocation,
  categoryIds: row.categoryIds,
})

const snapshotOfGroup = (row: BudgetGroup): GroupSnapshot => ({
  groupId: row.id,
  name: row.name,
  color: row.color,
  allocation: row.defaultAmount,
  categoryIds: row.categoryIds,
})

const snapshotForGroup = (
  state: BudgetMonthState,
  groupId: string,
): GroupSnapshot | undefined => {
  const groupMonth = state.groupMonths.find(row => row.groupId === groupId)
  if (groupMonth !== undefined) return snapshotOfGroupMonth(groupMonth)
  const group = state.groups.find(row => row.id === groupId)
  return group === undefined ? undefined : snapshotOfGroup(group)
}

/** Live group months first, then non-archived live groups with no snapshot. */
const effectiveSnapshots = (
  state: BudgetMonthState,
): ReadonlyArray<GroupSnapshot> => {
  const snapshots = new Map<string, GroupSnapshot>()
  for (const row of state.groupMonths) {
    snapshots.set(row.groupId, snapshotOfGroupMonth(row))
  }
  for (const group of state.groups) {
    if (snapshots.has(group.id)) continue
    if (group.archivedAt !== null) continue
    snapshots.set(group.id, snapshotOfGroup(group))
  }
  return [...snapshots.values()].sort((a, b) =>
    a.groupId < b.groupId ? -1 : a.groupId > b.groupId ? 1 : 0,
  )
}

const spentFor = (
  state: BudgetMonthState,
  categoryIds: ReadonlyArray<string>,
): number => {
  let total = 0
  for (const id of new Set(categoryIds))
    total += state.spentByCategory.get(id) ?? 0
  return total
}

export class BudgetService extends Context.Service<BudgetService>()(
  'BudgetService',
  {
    make: Effect.gen(function* () {
      const sync = yield* SyncRepo
      const sql = yield* SqlClient.SqlClient

      const kit = makeSyncKit<BudgetServiceError>({ sync, invalid })

      const validateMonthKey = (
        monthKey: string,
      ): Effect.Effect<void, BudgetValidationError> =>
        isBudgetMonthKey(monthKey)
          ? Effect.void
          : invalid('monthKey', 'the month key is not a Jalali month')

      const loadMonthState = (
        viewer: BudgetViewer,
        monthKey: string,
      ): Effect.Effect<BudgetMonthState> =>
        Effect.gen(function* () {
          const revision = yield* sync.budget.read(viewer.householdId)
          const range = budgetMonthRange(monthKey as BudgetMonth['monthKey'])

          const monthRows = yield* sql<BudgetMonthRow>`
            SELECT ${sql.literal(BUDGET_MONTH_SELECT)} FROM budget_months
            WHERE household_id = ${viewer.householdId}
              AND month_key = ${monthKey}
              AND deleted_at IS NULL
            ORDER BY id ASC
            LIMIT 1
          `

          const transactionRows = yield* sql<BudgetTransactionRow>`
            SELECT ${sql.literal(BUDGET_TRANSACTION_SELECT)} FROM budget_transactions
            WHERE household_id = ${viewer.householdId}
              AND date >= ${range.start}
              AND date <= ${range.end}
              AND deleted_at IS NULL
            ORDER BY id ASC
          `

          const groupMonthRows = yield* sql<BudgetGroupMonthRow>`
            SELECT ${sql.literal(BUDGET_GROUP_MONTH_SELECT)} FROM budget_group_months
            WHERE household_id = ${viewer.householdId}
              AND month_key = ${monthKey}
              AND deleted_at IS NULL
            ORDER BY id ASC
          `

          const groupRows = yield* sql<BudgetGroupRow>`
            SELECT ${sql.literal(BUDGET_GROUP_SELECT)} FROM budget_groups
            WHERE household_id = ${viewer.householdId}
              AND deleted_at IS NULL
            ORDER BY id ASC
          `

          const savingsRows = yield* sql<SavingsEntryRow>`
            SELECT ${sql.literal(SAVINGS_ENTRY_SELECT)} FROM savings_entries
            WHERE household_id = ${viewer.householdId}
              AND source_month_key = ${monthKey}
              AND deleted_at IS NULL
            ORDER BY id ASC
          `

          const categoryRows = yield* sql<BudgetCategoryRow>`
            SELECT ${sql.literal(BUDGET_CATEGORY_SELECT)} FROM budget_categories
            WHERE household_id = ${viewer.householdId}
              AND deleted_at IS NULL
            ORDER BY id ASC
          `

          const categoryKinds = new Map<string, BudgetCategoryKind>()
          for (const row of categoryRows) {
            if (row.kind === 'income' || row.kind === 'expense')
              categoryKinds.set(row.id, row.kind)
          }

          const spentByCategory = new Map<string, number>()
          for (const row of transactionRows) {
            if (categoryKinds.get(row.categoryId) === 'expense') {
              spentByCategory.set(
                row.categoryId,
                (spentByCategory.get(row.categoryId) ?? 0) + Number(row.amount),
              )
            }
          }
          return {
            revision,
            spentByCategory,
            month:
              monthRows[0] === undefined ? null : toBudgetMonth(monthRows[0]),
            transactions: transactionRows.map(toBudgetTransaction),
            groupMonths: groupMonthRows.map(toBudgetGroupMonth),
            groups: groupRows.map(toBudgetGroup),
            savingsEntries: savingsRows.map(toSavingsEntry),
            categoryKinds,
          }
        }).pipe(Effect.orDie)

      const fingerprintOf = (
        state: BudgetMonthState,
        monthKey: string,
      ): string =>
        budgetMonthFingerprint({
          monthKey,
          status: state.month?.status ?? null,
          transactions: state.transactions.map(row => ({
            id: row.id,
            amount: row.amount,
            categoryId: row.categoryId,
            cardId: row.cardId,
            date: row.date,
            note: row.note,
          })),
          groupMonths: state.groupMonths.map(row => ({
            id: row.id,
            groupId: row.groupId,
            monthKey: row.monthKey,
            name: row.name,
            color: row.color,
            allocation: row.allocation,
            categoryIds: row.categoryIds,
          })),
          groups: state.groups.map(row => ({
            id: row.id,
            name: row.name,
            defaultAmount: row.defaultAmount,
            categoryIds: row.categoryIds,
            archivedAt: row.archivedAt,
          })),
          categories: [...state.categoryKinds.entries()].map(([id, kind]) => ({
            id,
            kind,
          })),
          savingsEntries: state.savingsEntries.map(row => ({
            id: row.id,
            potId: row.potId,
            amount: row.amount,
            kind: row.kind,
            date: row.date,
            sourceMonthKey: row.sourceMonthKey,
            sourceGroupId: row.sourceGroupId,
          })),
        })

      const ensureFresh = (
        state: BudgetMonthState,
        input: {
          readonly monthKey: string
          readonly expectedFingerprint: string
        },
      ): Effect.Effect<void, BudgetMonthStale> =>
        fingerprintOf(state, input.monthKey) === input.expectedFingerprint
          ? Effect.void
          : Effect.fail(new BudgetMonthStale({ monthKey: input.monthKey }))

      // An offline transaction can arrive before its category. Keep it
      // editable, but do not assume it is spending when certifying a month.
      const ensureClassified = (state: BudgetMonthState, monthKey: string) => {
        const missing = state.transactions.find(
          row => !state.categoryKinds.has(row.categoryId),
        )
        return missing === undefined
          ? Effect.void
          : Effect.fail(
              new BudgetCategoryUnresolved({
                monthKey,
                categoryId: missing.categoryId,
              }),
            )
      }

      const findMonthById = (
        viewer: BudgetViewer,
        id: string,
      ): Effect.Effect<Option.Option<BudgetMonth>> =>
        Effect.map(
          sql<BudgetMonthRow>`
            SELECT ${sql.literal(BUDGET_MONTH_SELECT)} FROM budget_months
            WHERE id = ${id}
              AND household_id = ${viewer.householdId}
            LIMIT 1
          `.pipe(Effect.orDie),
          rows => Option.map(Option.fromUndefinedOr(rows[0]), toBudgetMonth),
        )

      const findSavingsEntryById = (
        viewer: BudgetViewer,
        id: string,
      ): Effect.Effect<Option.Option<SavingsEntry>> =>
        Effect.map(
          sql<SavingsEntryRow>`
            SELECT ${sql.literal(SAVINGS_ENTRY_SELECT)} FROM savings_entries
            WHERE id = ${id}
              AND household_id = ${viewer.householdId}
            LIMIT 1
          `.pipe(Effect.orDie),
          rows => Option.map(Option.fromUndefinedOr(rows[0]), toSavingsEntry),
        )

      const findLivePot = (
        viewer: BudgetViewer,
        potId: string,
      ): Effect.Effect<boolean> =>
        Effect.map(
          sql<Record<string, unknown>>`
            SELECT ${sql.literal(SAVINGS_POT_SELECT)} FROM savings_pots
            WHERE id = ${potId}
              AND household_id = ${viewer.householdId}
              AND archived_at IS NULL
              AND deleted_at IS NULL
            LIMIT 1
          `.pipe(Effect.orDie),
          rows => rows.length > 0,
        )

      const listSourceEntries = (
        viewer: BudgetViewer,
        monthKey: string,
        includeDeleted: boolean,
      ): Effect.Effect<ReadonlyArray<SavingsEntry>> => {
        const deletedClause = includeDeleted
          ? sql``
          : sql`AND deleted_at IS NULL`
        return Effect.map(
          sql<SavingsEntryRow>`
            SELECT ${sql.literal(SAVINGS_ENTRY_SELECT)} FROM savings_entries
            WHERE household_id = ${viewer.householdId}
              AND source_month_key = ${monthKey}
              ${deletedClause}
            ORDER BY id ASC
          `.pipe(Effect.orDie),
          rows => rows.map(toSavingsEntry),
        )
      }

      /** The mutation id already committed for this move: return its row. */
      const replayMove = (
        viewer: BudgetViewer,
        input: MoveBudgetLeftoverInput,
      ): Effect.Effect<
        Option.Option<BudgetSettlementResult>,
        BudgetServiceError
      > =>
        Effect.gen(function* () {
          const prior = yield* kit.appliedMutation(
            viewer.householdId,
            input.clientMutationId,
          )
          if (Option.isNone(prior)) return Option.none()
          if (prior.value.entityType !== 'savingsEntry') {
            return yield* kit.reusedMutationIdError(prior.value.entityId)
          }
          const found = yield* findSavingsEntryById(
            viewer,
            prior.value.entityId,
          )
          if (Option.isNone(found)) {
            return yield* new BudgetNotFound({ id: prior.value.entityId })
          }
          const entry = found.value
          if (
            entry.sourceMonthKey !== input.monthKey ||
            entry.sourceGroupId !== input.groupId ||
            entry.potId !== input.potId
          ) {
            return yield* kit.reusedMutationIdError(prior.value.entityId)
          }
          return Option.some({ rows: [entry] })
        })

      const replayClose = (
        viewer: BudgetViewer,
        input: CloseBudgetMonthInput,
      ): Effect.Effect<
        Option.Option<BudgetSettlementResult>,
        BudgetServiceError
      > =>
        Effect.gen(function* () {
          const prior = yield* kit.appliedMutation(
            viewer.householdId,
            input.clientMutationId,
          )
          if (Option.isNone(prior)) return Option.none()
          if (prior.value.entityType !== 'budgetMonth') {
            return yield* kit.reusedMutationIdError(prior.value.entityId)
          }
          const found = yield* findMonthById(viewer, prior.value.entityId)
          if (Option.isNone(found)) {
            return yield* new BudgetNotFound({ id: prior.value.entityId })
          }
          if (found.value.monthKey !== input.monthKey) {
            return yield* kit.reusedMutationIdError(found.value.id)
          }
          const snapshots = yield* sql<BudgetGroupMonthRow>`
            SELECT ${sql.literal(BUDGET_GROUP_MONTH_SELECT)} FROM budget_group_months
            WHERE household_id = ${viewer.householdId}
              AND month_key = ${input.monthKey}
              AND deleted_at IS NULL
            ORDER BY id ASC
          `.pipe(Effect.orDie)
          return Option.some({
            rows: [found.value, ...snapshots.map(toBudgetGroupMonth)],
          })
        })

      const replayReopen = (
        viewer: BudgetViewer,
        input: ReopenBudgetMonthInput,
      ): Effect.Effect<
        Option.Option<BudgetSettlementResult>,
        BudgetServiceError
      > =>
        Effect.gen(function* () {
          const prior = yield* kit.appliedMutation(
            viewer.householdId,
            input.clientMutationId,
          )
          if (Option.isNone(prior)) return Option.none()
          if (prior.value.entityType !== 'budgetMonth') {
            return yield* kit.reusedMutationIdError(prior.value.entityId)
          }
          const found = yield* findMonthById(viewer, prior.value.entityId)
          if (Option.isNone(found)) {
            return yield* new BudgetNotFound({ id: prior.value.entityId })
          }
          if (found.value.monthKey !== input.monthKey) {
            return yield* kit.reusedMutationIdError(found.value.id)
          }
          const entries = yield* listSourceEntries(viewer, input.monthKey, true)
          return Option.some({ rows: [found.value, ...entries] })
        })

      const commitSettlement = (input: {
        readonly householdId: string
        readonly monthKey: string
        readonly revision: number
        readonly entries: ReadonlyArray<CommitEntry>
        readonly now: string
        readonly potId?: SavingsPotId
        readonly conflictId: string
      }): Effect.Effect<ReadonlySet<string>, BudgetServiceError> =>
        kit
          .tryCommitEntries({
            ...input,
            before: [sync.budget.advance(input.householdId, input.revision)],
            entries: input.entries.map(entry => ({
              ...entry,
              extra: () => [sync.budget.assertWritten(input.householdId)],
            })),
          })
          .pipe(
            Effect.catch((error): Effect.Effect<never, BudgetServiceError> => {
              if (!SqlError.isSqlError(error)) return Effect.fail(error)
              const text = errorText(error)
              if (text.includes('budget_revision_stale')) {
                return Effect.fail(
                  new BudgetMonthStale({ monthKey: input.monthKey }),
                )
              }
              if (/UNIQUE constraint failed/i.test(text)) {
                return Effect.fail(new BudgetConflict({ id: input.conflictId }))
              }
              if (
                /savings_pot_negative/i.test(text) &&
                input.potId !== undefined
              ) {
                return Effect.fail(
                  new BudgetPotInsufficient({ potId: input.potId }),
                )
              }
              return Effect.die(error)
            }),
          )

      const commitLeftoverMove = (input: {
        readonly monthKey: string
        readonly revision: number
        readonly viewer: BudgetViewer
        readonly entry: SavingsEntry
        readonly expectedVersion: number | null
        readonly op?: 'upsert' | 'delete'
        readonly clientMutationId: string
        readonly conflictId: string
        readonly now: string
      }): Effect.Effect<boolean, BudgetServiceError> =>
        commitSettlement({
          householdId: input.viewer.householdId,
          monthKey: input.monthKey,
          revision: input.revision,
          conflictId: input.conflictId,
          potId: input.entry.potId,
          entries: [
            {
              state: kit.stateOf('savingsEntry', input.entry),
              expectedVersion: input.expectedVersion,
              clientMutationId: input.clientMutationId,
              ...(input.op === undefined ? {} : { op: input.op }),
            },
          ],
          now: input.now,
        }).pipe(Effect.map(applied => applied.has(input.clientMutationId)))

      const moveLeftover = (
        viewer: BudgetViewer,
        input: MoveBudgetLeftoverInput,
        now: string = new Date().toISOString(),
      ): Effect.Effect<BudgetSettlementResult, BudgetServiceError> =>
        Effect.gen(function* () {
          const replayed = yield* replayMove(viewer, input)
          if (Option.isSome(replayed)) return replayed.value

          yield* validateMonthKey(input.monthKey)
          const state = yield* loadMonthState(viewer, input.monthKey)
          if (state.month?.status === 'closed') {
            return yield* new BudgetMonthClosed({ monthKey: input.monthKey })
          }
          yield* ensureFresh(state, input)
          yield* ensureClassified(state, input.monthKey)

          const snapshot = snapshotForGroup(state, input.groupId)
          if (snapshot === undefined) {
            return yield* new BudgetNotFound({ id: input.groupId })
          }
          const spent = spentFor(state, snapshot.categoryIds)
          const remaining = snapshot.allocation - spent
          const existing = state.savingsEntries.find(
            entry =>
              entry.kind === 'deposit' && entry.sourceGroupId === input.groupId,
          )

          if (remaining > 0) {
            const potExists = yield* findLivePot(viewer, input.potId)
            if (!potExists) {
              return yield* new BudgetNotFound({ id: input.potId })
            }

            if (existing !== undefined) {
              if (
                existing.amount === remaining &&
                existing.potId === input.potId
              ) {
                return { rows: [existing] }
              }
              const updated = new SavingsEntry({
                ...existing,
                potId: input.potId,
                amount: remaining,
                updatedAt: now,
                version: existing.version + 1,
              })
              const applied = yield* commitLeftoverMove({
                monthKey: input.monthKey,
                revision: state.revision,
                viewer,
                entry: updated,
                expectedVersion: existing.version,
                clientMutationId: input.clientMutationId,
                conflictId: input.groupId,
                now,
              })
              if (!applied) {
                return yield* new BudgetConflict({ id: input.groupId })
              }
              return { rows: [updated] }
            }

            const entry = new SavingsEntry({
              id: uuidV7() as SavingsEntryId,
              type: 'savingsEntry',
              potId: input.potId,
              amount: remaining,
              kind: 'deposit',
              date: localDateIn(now, viewer.timeZone),
              note: null,
              sourceMonthKey: input.monthKey,
              sourceGroupId: input.groupId,
              color: null,
              ownerId: viewer.userId,
              householdId: viewer.householdId,
              visibility: 'shared',
              createdAt: now,
              updatedAt: now,
              version: 1,
              deletedAt: null,
            })

            const applied = yield* commitLeftoverMove({
              monthKey: input.monthKey,
              revision: state.revision,
              viewer,
              entry,
              expectedVersion: null,
              clientMutationId: input.clientMutationId,
              conflictId: input.groupId,
              now,
            })
            if (!applied) {
              return yield* new BudgetConflict({ id: entry.id })
            }
            return { rows: [entry] }
          }

          // No leftover remains. If a move was recorded earlier before more
          // spending landed, remove it so the month can settle cleanly.
          if (existing === undefined) {
            return yield* new BudgetNoLeftover({
              monthKey: input.monthKey,
              groupId: input.groupId,
            })
          }

          const balances = yield* sync.budget
            .potBalances(viewer.householdId, new Set([existing.potId]))
            .pipe(Effect.orDie)
          const potBalance = balances.get(existing.potId) ?? 0
          if (potBalance - existing.amount < 0) {
            return yield* new BudgetPotInsufficient({ potId: existing.potId })
          }

          const tombstoned = new SavingsEntry({
            ...existing,
            deletedAt: now,
            updatedAt: now,
            version: existing.version + 1,
          })
          const applied = yield* commitLeftoverMove({
            monthKey: input.monthKey,
            revision: state.revision,
            viewer,
            entry: tombstoned,
            expectedVersion: existing.version,
            op: 'delete',
            clientMutationId: input.clientMutationId,
            conflictId: input.groupId,
            now,
          })
          if (!applied) {
            return yield* new BudgetConflict({ id: input.groupId })
          }
          return { rows: [tombstoned] }
        })

      const closeMonth = (
        viewer: BudgetViewer,
        input: CloseBudgetMonthInput,
        now: string = new Date().toISOString(),
      ): Effect.Effect<BudgetSettlementResult, BudgetServiceError> =>
        Effect.gen(function* () {
          const replayed = yield* replayClose(viewer, input)
          if (Option.isSome(replayed)) return replayed.value

          yield* validateMonthKey(input.monthKey)
          const state = yield* loadMonthState(viewer, input.monthKey)
          if (state.month?.status === 'closed') {
            return yield* new BudgetMonthClosed({ monthKey: input.monthKey })
          }
          yield* ensureFresh(state, input)
          yield* ensureClassified(state, input.monthKey)

          const movedByGroup = new Map<string, number>()
          for (const entry of state.savingsEntries) {
            if (entry.sourceGroupId === null || entry.kind !== 'deposit')
              continue
            movedByGroup.set(
              entry.sourceGroupId,
              (movedByGroup.get(entry.sourceGroupId) ?? 0) + entry.amount,
            )
          }
          const snapshots = effectiveSnapshots(state)
          for (const snapshot of snapshots) {
            const remaining =
              snapshot.allocation - spentFor(state, snapshot.categoryIds)
            const expected = Math.max(remaining, 0)
            const moved = movedByGroup.get(snapshot.groupId) ?? 0
            movedByGroup.delete(snapshot.groupId)
            if (moved !== expected) {
              return yield* new BudgetLeftoverPending({
                monthKey: input.monthKey,
              })
            }
          }

          // A template may have been archived after a move. Its deposit
          // cannot be certified against an absent allocation.
          if (movedByGroup.size > 0) {
            return yield* new BudgetLeftoverPending({
              monthKey: input.monthKey,
            })
          }

          const existing = state.month
          const month = new BudgetMonth({
            id:
              existing === null ? (uuidV7() as BudgetMonth['id']) : existing.id,
            type: 'budgetMonth',
            monthKey: input.monthKey,
            status: 'closed',
            closedAt: now,
            color: existing === null ? null : existing.color,
            ownerId: existing === null ? viewer.userId : existing.ownerId,
            householdId:
              existing === null ? viewer.householdId : existing.householdId,
            visibility: existing === null ? 'shared' : existing.visibility,
            createdAt: existing === null ? now : existing.createdAt,
            updatedAt: now,
            version: existing === null ? 1 : existing.version + 1,
            deletedAt: null,
          })

          // Freeze the month's effective group snapshots so later template
          // changes can never rewrite this closed month's budget.
          const existingGroupIds = new Set<string>(
            state.groupMonths.map(row => row.groupId),
          )
          const frozenSnapshots = snapshots
            .filter(snapshot => !existingGroupIds.has(snapshot.groupId))
            .map(
              snapshot =>
                new BudgetGroupMonth({
                  id: budgetGroupMonthIdOf(
                    input.monthKey as BudgetMonth['monthKey'],
                    snapshot.groupId,
                  ) as BudgetGroupMonth['id'],
                  type: 'budgetGroupMonth',
                  groupId: snapshot.groupId as BudgetGroupMonth['groupId'],
                  monthKey: input.monthKey as BudgetMonth['monthKey'],
                  name: snapshot.name,
                  color: snapshot.color,
                  allocation: snapshot.allocation,
                  categoryIds:
                    snapshot.categoryIds as BudgetGroupMonth['categoryIds'],
                  ownerId: viewer.userId,
                  householdId: viewer.householdId,
                  visibility: 'shared',
                  createdAt: now,
                  updatedAt: now,
                  version: 1,
                  deletedAt: null,
                }),
            )

          const entries: Array<CommitEntry> = [
            {
              state: kit.stateOf('budgetMonth', month),
              expectedVersion: existing === null ? null : existing.version,
              clientMutationId: input.clientMutationId,
            },
            ...frozenSnapshots.map((snapshot): CommitEntry => ({
              state: kit.stateOf('budgetGroupMonth', snapshot),
              expectedVersion: null,
              ledger: 'none',
            })),
          ]
          const applied = yield* commitSettlement({
            revision: state.revision,
            monthKey: input.monthKey,
            conflictId: month.id,
            householdId: viewer.householdId,
            entries,
            now,
          })
          if (!applied.has(input.clientMutationId)) {
            return yield* new BudgetConflict({ id: month.id })
          }
          return { rows: [month, ...frozenSnapshots] }
        })

      const reopenMonth = (
        viewer: BudgetViewer,
        input: ReopenBudgetMonthInput,
        now: string = new Date().toISOString(),
      ): Effect.Effect<BudgetSettlementResult, BudgetServiceError> =>
        Effect.gen(function* () {
          const replayed = yield* replayReopen(viewer, input)
          if (Option.isSome(replayed)) return replayed.value

          yield* validateMonthKey(input.monthKey)
          const state = yield* loadMonthState(viewer, input.monthKey)
          const month = state.month
          if (month === null || month.status !== 'closed') {
            return yield* new BudgetMonthNotClosed({
              monthKey: input.monthKey,
            })
          }
          yield* ensureFresh(state, input)

          const leftoverEntries = state.savingsEntries
          const monthDeposits = new Map<string, number>()
          for (const entry of leftoverEntries) {
            if (entry.kind !== 'deposit') continue
            monthDeposits.set(
              entry.potId,
              (monthDeposits.get(entry.potId) ?? 0) + entry.amount,
            )
          }
          const balanceByPot = yield* sync.budget
            .potBalances(viewer.householdId, new Set(monthDeposits.keys()))
            .pipe(Effect.orDie)
          for (const [potId, amount] of monthDeposits) {
            const balance = balanceByPot.get(potId) ?? 0
            if (balance - amount < 0) {
              return yield* new BudgetPotInsufficient({
                potId: potId as SavingsPotId,
              })
            }
          }

          const nextMonth = new BudgetMonth({
            ...month,
            status: 'open',
            closedAt: null,
            updatedAt: now,
            version: month.version + 1,
          })
          const tombstoned = leftoverEntries.map(
            entry =>
              new SavingsEntry({
                ...entry,
                deletedAt: now,
                updatedAt: now,
                version: entry.version + 1,
              }),
          )

          const entries: Array<CommitEntry> = [
            {
              state: kit.stateOf('budgetMonth', nextMonth),
              expectedVersion: month.version,
              clientMutationId: input.clientMutationId,
            },
            ...tombstoned.map((entry, index): CommitEntry => ({
              state: kit.stateOf('savingsEntry', entry),
              expectedVersion: leftoverEntries[index]!.version,
              clientMutationId: `${input.clientMutationId}:entry:${entry.id}`,
              ledger: 'derived',
              op: 'delete',
            })),
          ]
          const applied = yield* commitSettlement({
            revision: state.revision,
            monthKey: input.monthKey,
            conflictId: month.id,
            householdId: viewer.householdId,
            entries,
            now,
          })
          if (!applied.has(input.clientMutationId)) {
            return yield* new BudgetConflict({ id: nextMonth.id })
          }
          return { rows: [nextMonth, ...tombstoned] }
        })

      return {
        moveLeftover,
        closeMonth,
        reopenMonth,
      }
    }),
  },
) {}

export const BudgetServiceLive = Layer.effect(
  BudgetService,
  BudgetService.make,
).pipe(Layer.provide(SyncRepoLive))
