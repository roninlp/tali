import { Array, Clock, Effect, Match, Option, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, Head, Subscription, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import {
  Button,
  Checkbox,
  Dialog,
  Form,
  Progress,
  RadioGroup,
  Select,
} from 'effect/ui/kit'

import {
  BudgetGroupId,
  SavingsPotId,
  formatJalaliDate,
  localizeDigits,
  resolveTimeZone,
  budgetMonthKeyOfDate,
  shiftBudgetMonthKey,
  toJalaliDate,
  uuidV7,
} from '@tali/domain'

import {
  type BudgetCategoryRow,
  type BudgetMonthRow,
  type BudgetMonthView,
  type BudgetTransactionRow,
  type SavingsPotRow,
  budgetMonthFingerprintOf,
  budgetMonthTitle,
  buildBudgetMonthView,
  currentBudgetMonthKey,
  moneyLabel,
  savingsPotBalance,
  todayLocalDate,
} from '../../budget-model'
import {
  adoptBudgetSettlementRows,
  budgetSettlementErrorMessage,
  closeBudgetMonth,
  moveBudgetLeftover,
  reopenBudgetMonth,
} from '../../lib/budget-settlement'
import {
  createBudgetCardInMirror,
  createBudgetCategoryInMirror,
  createBudgetGroupInMirror,
  createBudgetTransactionInMirror,
  createSavingsEntryInMirror,
  createSavingsPotInMirror,
  deleteBudgetTransactionInMirror,
  deleteSavingsEntryInMirror,
  resetBudgetMonthAllocationInMirror,
  setBudgetCategoryArchivedInMirror,
  setBudgetCardArchivedInMirror,
  setBudgetGroupArchivedInMirror,
  setBudgetMonthAllocationInMirror,
  setSavingsPotArchivedInMirror,
  syncMonthSnapshotsInMirror,
  updateBudgetCategoryInMirror,
  updateBudgetCardInMirror,
  updateBudgetGroupInMirror,
  updateBudgetTransactionInMirror,
  updateSavingsPotInMirror,
} from '../../lib/budget-writes'
import { parseTomanInput } from '../../lib/toman'
import { Digits, Preferences, WeekStart } from '../../preferences-model'
import { clockEvents } from '../../ui/dom-stream'
import { MirrorQuery, Sync } from '../data/sync'
import type { SyncSnapshot } from '../data/sync'
import { actionButton } from '../ui/button'
import { classNames } from '../ui/class-names'
import { ConfirmDialog } from '../ui/confirm'
import { EmptyState, InlineAlert } from '../ui/feedback'
import { textAreaField, textField } from '../ui/field'
import {
  budgetIcon,
  checkIcon,
  chevronDownIcon,
  chevronLeftIcon,
  chevronRightIcon,
  plusIcon,
  walletIcon,
} from '../ui/icons'
import { PageHeader } from '../ui/page'
import { JalaliPicker, pickerDisplayValue, pickerTrigger } from '../ui/picker'
import {
  DIALOG_POPUP_CLASS,
  DIALOG_VIEWPORT_CLASS,
  selectPlacement,
} from '../ui/popup'

/**
 * `/budget` — household budgeting.
 *
 * One mirror-backed page with four views: the monthly envelope view, the
 * month's transactions, setup (categories, cards and budget groups) and
 * savings pots. Ordinary mutations are local-first mirror writes through
 * `Sync.write`; moving leftover money, closing and reopening a month are
 * gated RPCs whose authoritative rows are adopted back into the mirror.
 */

const BudgetTab = Schema.Literals(['month', 'transactions', 'setup', 'savings'])

type BudgetTab = typeof BudgetTab.Type

const CategoryKind = Schema.Literals(['income', 'expense'])

type CategoryKind = typeof CategoryKind.Type

const SavingsKind = Schema.Literals(['deposit', 'withdrawal'])

type SavingsKind = typeof SavingsKind.Type

const TransactionFilterKind = Schema.Literals([
  'all',
  'income',
  'expense',
  'unresolved',
])

type TransactionFilterKind = typeof TransactionFilterKind.Type

const MonthAction = Schema.Literals(['close', 'reopen'])

type MonthAction = typeof MonthAction.Type

const LeftoverPotChoice = Schema.Struct({
  groupId: Schema.String,
  potId: Schema.String,
})

type LeftoverPotChoice = typeof LeftoverPotChoice.Type

const PendingMonthAction = Schema.Struct({ action: MonthAction })

type PendingMonthAction = typeof PendingMonthAction.Type

const PendingTransactionDelete = Schema.Struct({
  transactionId: Schema.String,
  label: Schema.String,
})

type PendingTransactionDelete = typeof PendingTransactionDelete.Type

const PendingSavingsDelete = Schema.Struct({
  entryId: Schema.String,
  label: Schema.String,
})

type PendingSavingsDelete = typeof PendingSavingsDelete.Type

const BudgetModel = Schema.Struct({
  now: Schema.Int,
  timeZone: Schema.String,
  digits: Digits,
  weekStart: WeekStart,
  activeTab: BudgetTab,
  isReviewingMonth: Schema.Boolean,
  selectedMonthKey: Schema.String,
  openSelectKey: Schema.Option(Schema.String),
  announcement: Schema.String,
  maybePageError: Schema.Option(Schema.String),
  maybeBusyKey: Schema.Option(Schema.String),
  isSaving: Schema.Boolean,

  // Transaction dialog and filters.
  isTxFormOpen: Schema.Boolean,
  maybeEditingTxId: Schema.Option(Schema.String),
  txAmount: Schema.String,
  txCategoryId: Schema.String,
  txCardId: Schema.String,
  txDate: Schema.String,
  txNote: Schema.String,
  isTxDatePickerOpen: Schema.Boolean,
  maybeTxError: Schema.Option(Schema.String),
  maybePendingTxDelete: Schema.Option(PendingTransactionDelete),
  txFilterKind: TransactionFilterKind,
  txFilterCategoryId: Schema.String,
  txFilterGroupId: Schema.String,
  txFilterCardId: Schema.String,

  // Monthly allocation override.
  isAllocationOpen: Schema.Boolean,
  allocationGroupId: Schema.String,
  allocationValue: Schema.String,
  maybeAllocationError: Schema.Option(Schema.String),

  // Settlement.
  leftoverPots: Schema.Array(LeftoverPotChoice),
  bulkPotId: Schema.String,
  maybePendingMonthAction: Schema.Option(PendingMonthAction),

  // Category form.
  isCategoryFormOpen: Schema.Boolean,
  maybeEditingCategoryId: Schema.Option(Schema.String),
  categoryName: Schema.String,
  categoryKind: CategoryKind,
  categoryColor: Schema.String,
  maybeCategoryError: Schema.Option(Schema.String),

  // Card form.
  isCardFormOpen: Schema.Boolean,
  maybeEditingCardId: Schema.Option(Schema.String),
  cardName: Schema.String,
  maybeCardError: Schema.Option(Schema.String),

  // Group form.
  isGroupFormOpen: Schema.Boolean,
  maybeEditingGroupId: Schema.Option(Schema.String),
  groupName: Schema.String,
  groupColor: Schema.String,
  groupDefaultAmount: Schema.String,
  groupCategoryIds: Schema.Array(Schema.String),
  maybeGroupError: Schema.Option(Schema.String),

  // Savings pot form.
  isPotFormOpen: Schema.Boolean,
  maybeEditingPotId: Schema.Option(Schema.String),
  potName: Schema.String,
  potColor: Schema.String,
  maybePotError: Schema.Option(Schema.String),

  // Savings entry form.
  isSavingsEntryFormOpen: Schema.Boolean,
  savingsEntryPotId: Schema.String,
  savingsEntryKind: SavingsKind,
  savingsEntryAmount: Schema.String,
  savingsEntryDate: Schema.String,
  savingsEntryNote: Schema.String,
  isSavingsDatePickerOpen: Schema.Boolean,
  maybeSavingsEntryError: Schema.Option(Schema.String),
  maybePendingSavingsDelete: Schema.Option(PendingSavingsDelete),
})

type BudgetModel = typeof BudgetModel.Type

export const BudgetMessage = UiSchema.TaggedEnum({
  TickedClock: { now: Schema.Int },
  SelectedTab: { tab: BudgetTab },
  ToggledMonthReview: {},
  RequestedUnresolvedTransactions: {},
  PressedPreviousMonth: {},
  PressedNextMonth: {},
  RequestedOpenSelect: { key: Schema.String },
  RequestedCloseSelect: { key: Schema.String },
  PickedSelect: { key: Schema.String, value: Schema.String },

  RequestedOpenCreateTransaction: {},
  RequestedOpenEditTransaction: { transactionId: Schema.String },
  RequestedCloseTransactionForm: {},
  UpdatedTxAmount: { value: Schema.String },
  UpdatedTxNote: { value: Schema.String },
  RequestedOpenTxDatePicker: {},
  RequestedCloseTxDatePicker: {},
  PickedTxDate: { value: Schema.String },
  SubmittedTransactionForm: {},
  CompletedSaveTransaction: {},
  FailedSaveTransaction: { message: Schema.String },
  ClickedDeleteTransaction: {
    transactionId: Schema.String,
    label: Schema.String,
  },
  RequestedCloseTxDelete: {},
  ConfirmedDeleteTransaction: {},
  CompletedDeleteTransaction: {},
  FailedDeleteTransaction: { message: Schema.String },

  RequestedOpenAllocation: { groupId: Schema.String },
  RequestedCloseAllocation: {},
  UpdatedAllocationAmount: { value: Schema.String },
  SubmittedAllocationForm: {},
  ClickedResetAllocation: {},
  CompletedSetAllocation: { groupName: Schema.String },
  FailedSetAllocation: { message: Schema.String },
  CompletedResetAllocation: { groupName: Schema.String },
  FailedResetAllocation: { message: Schema.String },

  ClickedMoveLeftover: { groupId: Schema.String, potId: Schema.String },
  ClickedMoveAllLeftovers: { potId: Schema.String },
  CompletedMoveLeftover: {},
  CompletedMoveAllLeftovers: { moved: Schema.Int },
  RequestedMonthAction: { action: MonthAction },
  RequestedCloseMonthAction: {},
  ConfirmedMonthAction: {},
  CompletedCloseMonth: { monthKey: Schema.String },
  CompletedReopenMonth: { monthKey: Schema.String },
  FailedSettlement: { message: Schema.String },

  RequestedOpenCreateCategory: {},
  RequestedOpenEditCategory: { categoryId: Schema.String },
  RequestedCloseCategoryForm: {},
  UpdatedCategoryName: { value: Schema.String },
  SelectedCategoryKind: { kind: CategoryKind },
  SelectedCategoryColor: { color: Schema.String },
  SubmittedCategoryForm: {},
  CompletedSaveCategory: { name: Schema.String, categoryId: Schema.String },
  FailedSaveCategory: { message: Schema.String },
  ClickedToggleCategoryArchived: {
    categoryId: Schema.String,
    name: Schema.String,
    archived: Schema.Boolean,
  },
  CompletedCategoryArchived: {
    name: Schema.String,
    archived: Schema.Boolean,
  },
  FailedCategoryArchived: { message: Schema.String },

  RequestedOpenCreateCard: {},
  RequestedOpenEditCard: { cardId: Schema.String },
  RequestedCloseCardForm: {},
  UpdatedCardName: { value: Schema.String },
  SubmittedCardForm: {},
  CompletedSaveCard: { name: Schema.String },
  FailedSaveCard: { message: Schema.String },
  ClickedToggleCardArchived: {
    cardId: Schema.String,
    name: Schema.String,
    archived: Schema.Boolean,
  },
  CompletedCardArchived: { name: Schema.String, archived: Schema.Boolean },
  FailedCardArchived: { message: Schema.String },

  RequestedOpenCreateGroup: {},
  RequestedOpenEditGroup: { groupId: Schema.String },
  RequestedCloseGroupForm: {},
  UpdatedGroupName: { value: Schema.String },
  SelectedGroupColor: { color: Schema.String },
  UpdatedGroupDefaultAmount: { value: Schema.String },
  ToggledGroupCategory: { categoryId: Schema.String, selected: Schema.Boolean },
  SubmittedGroupForm: {},
  CompletedSaveGroup: { name: Schema.String },
  FailedSaveGroup: { message: Schema.String },
  ClickedToggleGroupArchived: {
    groupId: Schema.String,
    name: Schema.String,
    archived: Schema.Boolean,
  },
  CompletedGroupArchived: { name: Schema.String, archived: Schema.Boolean },
  FailedGroupArchived: { message: Schema.String },

  RequestedOpenCreatePot: {},
  RequestedOpenEditPot: { potId: Schema.String },
  RequestedClosePotForm: {},
  UpdatedPotName: { value: Schema.String },
  SelectedPotColor: { color: Schema.String },
  SubmittedPotForm: {},
  CompletedSavePot: { name: Schema.String },
  FailedSavePot: { message: Schema.String },
  ClickedTogglePotArchived: {
    potId: Schema.String,
    name: Schema.String,
    archived: Schema.Boolean,
  },
  CompletedPotArchived: { name: Schema.String, archived: Schema.Boolean },
  FailedPotArchived: { message: Schema.String },

  RequestedOpenSavingsEntry: { potId: Schema.String },
  RequestedCloseSavingsEntryForm: {},
  SelectedSavingsKind: { kind: SavingsKind },
  UpdatedSavingsAmount: { value: Schema.String },
  UpdatedSavingsNote: { value: Schema.String },
  RequestedOpenSavingsDatePicker: {},
  RequestedCloseSavingsDatePicker: {},
  PickedSavingsDate: { value: Schema.String },
  SubmittedSavingsEntryForm: {},
  CompletedSaveSavingsEntry: {},
  FailedSaveSavingsEntry: { message: Schema.String },
  ClickedDeleteSavingsEntry: {
    entryId: Schema.String,
    label: Schema.String,
  },
  RequestedCloseSavingsDelete: {},
  ConfirmedDeleteSavingsEntry: {},
  CompletedDeleteSavingsEntry: {},
  FailedDeleteSavingsEntry: { message: Schema.String },
})

export type BudgetMessage = typeof BudgetMessage.Type

// ── Copy and small helpers ────────────────────────────────────────────────

const OFFLINE_SETTLEMENT_MESSAGE = 'برای تسویه به اینترنت نیاز است.'

export { parseTomanInput }

const BUDGET_COLORS: ReadonlyArray<{
  readonly value: string
  readonly label: string
}> = [
  { value: '#3558b5', label: 'آبی' },
  { value: '#0f9d8f', label: 'سبزآبی' },
  { value: '#b45309', label: 'نارنجی' },
  { value: '#9f1239', label: 'سرخ' },
  { value: '#6d28d9', label: 'بنفش' },
  { value: '#0369a1', label: 'آبی روشن' },
  { value: '#4d7c0f', label: 'زیتونی' },
  { value: '#a21caf', label: 'ارغوانی' },
]

const DEFAULT_BUDGET_COLOR = BUDGET_COLORS[0]?.value ?? '#3558b5'
const DEFAULT_GROUP_COLOR = BUDGET_COLORS[1]?.value ?? '#0f9d8f'
const DEFAULT_POT_COLOR = BUDGET_COLORS[2]?.value ?? '#b45309'

const colorChoicesFor = (
  selected: string | null,
): ReadonlyArray<{ readonly value: string; readonly label: string }> => {
  if (
    selected === null ||
    selected === '' ||
    BUDGET_COLORS.some(entry => entry.value === selected)
  ) {
    return BUDGET_COLORS
  }

  return [...BUDGET_COLORS, { value: selected, label: selected }]
}

const paletteColorFor = (id: string): string => {
  let hash = 0

  for (let index = 0; index < id.length; index += 1) {
    hash = (hash * 31 + id.charCodeAt(index)) % 9973
  }

  return (
    BUDGET_COLORS[hash % BUDGET_COLORS.length]?.value ?? DEFAULT_BUDGET_COLOR
  )
}

const shortDate = (date: string, digits: Digits): string => {
  try {
    return formatJalaliDate(toJalaliDate(date), { digits, style: 'short' })
  } catch {
    return date
  }
}

const longDate = (date: string, digits: Digits): string => {
  try {
    return formatJalaliDate(toJalaliDate(date), { digits, style: 'long' })
  } catch {
    return date
  }
}

const asCategoryKind = Schema.decodeUnknownOption(CategoryKind)
const asSavingsKind = Schema.decodeUnknownOption(SavingsKind)

const asTransactionFilterKind = Schema.decodeUnknownOption(
  TransactionFilterKind,
)

const asSelectString = Schema.decodeUnknownOption(Schema.String)

const optionalText = (value: string): string | null => {
  const trimmed = value.trim()

  return trimmed === '' ? null : trimmed
}

type Mirror = SyncSnapshot['mirror']

const monthRowOf = (
  mirror: Mirror,
  monthKey: string,
): BudgetMonthRow | undefined =>
  Option.getOrUndefined(
    Array.findFirst(mirror.budgetMonths, row => row.monthKey === monthKey),
  )

const monthViewInputOf = (
  mirror: Mirror,
  monthKey: string,
  weekStart: WeekStart,
) => ({
  monthKey,
  weekStart,
  groups: mirror.budgetGroups,
  groupMonths: mirror.budgetGroupMonths,
  categories: mirror.budgetCategories,
  transactions: mirror.budgetTransactions,
  savingsEntries: mirror.savingsEntries,
  month: monthRowOf(mirror, monthKey),
})

const fingerprintSourceOf = (mirror: Mirror, monthKey: string) => ({
  monthKey,
  groups: mirror.budgetGroups,
  groupMonths: mirror.budgetGroupMonths,
  categories: mirror.budgetCategories,
  transactions: mirror.budgetTransactions,
  savingsEntries: mirror.savingsEntries,
  month: monthRowOf(mirror, monthKey),
})

const selectedMonthKeyOf = (model: BudgetModel): string =>
  model.selectedMonthKey !== ''
    ? model.selectedMonthKey
    : currentBudgetMonthKey(model.now, model.timeZone)

const todayOf = (model: BudgetModel): string =>
  todayLocalDate(model.now, model.timeZone)

const isMonthClosedIn = (snapshot: SyncSnapshot, monthKey: string): boolean =>
  monthRowOf(snapshot.mirror, monthKey)?.status === 'closed'

const activePotsOf = (
  pots: ReadonlyArray<SavingsPotRow>,
): ReadonlyArray<SavingsPotRow> => pots.filter(pot => pot.archivedAt === null)

const chosenPotIdOf = (
  model: BudgetModel,
  pots: ReadonlyArray<SavingsPotRow>,
  groupId?: string,
  preferredPotId?: string | null,
): string => {
  const active = activePotsOf(pots)

  if (groupId !== undefined) {
    const stored = Option.getOrUndefined(
      Array.findFirst(model.leftoverPots, entry => entry.groupId === groupId),
    )?.potId

    if (stored !== undefined && active.some(pot => pot.id === stored)) {
      return stored
    }

    if (
      preferredPotId !== undefined &&
      preferredPotId !== null &&
      active.some(pot => pot.id === preferredPotId)
    ) {
      return preferredPotId
    }

    return active[0]?.id ?? ''
  }

  if (
    model.bulkPotId !== '' &&
    active.some(pot => pot.id === model.bulkPotId)
  ) {
    return model.bulkPotId
  }

  return active[0]?.id ?? ''
}

const categoryNameOf = (
  categories: ReadonlyArray<BudgetCategoryRow>,
  categoryId: string,
): string =>
  Option.getOrUndefined(
    Array.findFirst(categories, category => category.id === categoryId),
  )?.name ?? 'دستهٔ نامشخص'

const cardNameOf = (
  cards: ReadonlyArray<{ readonly id: string; readonly name: string }>,
  cardId: string | null,
): string | null => {
  if (cardId === null) {
    return null
  }

  return (
    Option.getOrUndefined(Array.findFirst(cards, card => card.id === cardId))
      ?.name ?? null
  )
}

// ── Commands ──────────────────────────────────────────────────────────────

export class SaveCategory extends Command.Service<SaveCategory>()(
  'budget/SaveCategory',
  {
    args: {
      maybeId: Schema.Option(Schema.String),
      name: Schema.String,
      kind: CategoryKind,
      color: Schema.String,
    },
    success: BudgetMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (draft: {
        readonly maybeId: Option.Option<string>
        readonly name: string
        readonly kind: CategoryKind
        readonly color: string
      }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis

          const categoryId = yield* sync.write((store, instant) =>
            Option.match(draft.maybeId, {
              onNone: () =>
                createBudgetCategoryInMirror(
                  store,
                  {
                    name: draft.name,
                    kind: draft.kind,
                    color: draft.color,
                  },
                  uuidV7(now),
                  instant,
                ),
              onSome: id =>
                updateBudgetCategoryInMirror(
                  store,
                  id,
                  {
                    name: draft.name,
                    kind: draft.kind,
                    color: draft.color,
                  },
                  instant,
                ).then(() => id),
            }),
          )

          return BudgetMessage.CompletedSaveCategory({
            categoryId,
            name: draft.name.trim(),
          })
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error =>
              BudgetMessage.FailedSaveCategory({ message: error.message }),
          }),
        )
    }),
  )
}

export class SetCategoryArchived extends Command.Service<SetCategoryArchived>()(
  'budget/SetCategoryArchived',
  {
    args: {
      categoryId: Schema.String,
      name: Schema.String,
      archived: Schema.Boolean,
    },
    success: BudgetMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (change: {
        readonly categoryId: string
        readonly name: string
        readonly archived: boolean
      }) =>
        sync
          .write((store, instant) =>
            setBudgetCategoryArchivedInMirror(
              store,
              change.categoryId,
              change.archived ? instant : null,
              instant,
            ),
          )
          .pipe(
            Effect.match({
              onSuccess: () =>
                BudgetMessage.CompletedCategoryArchived({
                  name: change.name,
                  archived: change.archived,
                }),
              onFailure: error =>
                BudgetMessage.FailedCategoryArchived({
                  message: error.message,
                }),
            }),
          )
    }),
  )
}

export class SaveCard extends Command.Service<SaveCard>()('budget/SaveCard', {
  args: {
    maybeId: Schema.Option(Schema.String),
    name: Schema.String,
  },
  success: BudgetMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (draft: {
        readonly maybeId: Option.Option<string>
        readonly name: string
      }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis

          yield* sync.write((store, instant) =>
            Option.match(draft.maybeId, {
              onNone: () =>
                createBudgetCardInMirror(
                  store,
                  { name: draft.name },
                  uuidV7(now),
                  instant,
                ),
              onSome: id =>
                updateBudgetCardInMirror(
                  store,
                  id,
                  { name: draft.name },
                  instant,
                ).then(() => id),
            }),
          )

          return BudgetMessage.CompletedSaveCard({ name: draft.name.trim() })
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error =>
              BudgetMessage.FailedSaveCard({ message: error.message }),
          }),
        )
    }),
  )
}

export class SetCardArchived extends Command.Service<SetCardArchived>()(
  'budget/SetCardArchived',
  {
    args: {
      cardId: Schema.String,
      name: Schema.String,
      archived: Schema.Boolean,
    },
    success: BudgetMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (change: {
        readonly cardId: string
        readonly name: string
        readonly archived: boolean
      }) =>
        sync
          .write((store, instant) =>
            setBudgetCardArchivedInMirror(
              store,
              change.cardId,
              change.archived ? instant : null,
              instant,
            ),
          )
          .pipe(
            Effect.match({
              onSuccess: () =>
                BudgetMessage.CompletedCardArchived({
                  name: change.name,
                  archived: change.archived,
                }),
              onFailure: error =>
                BudgetMessage.FailedCardArchived({ message: error.message }),
            }),
          )
    }),
  )
}

export class SaveGroup extends Command.Service<SaveGroup>()(
  'budget/SaveGroup',
  {
    args: {
      maybeId: Schema.Option(Schema.String),
      name: Schema.String,
      color: Schema.String,
      defaultAmount: Schema.Int,
      categoryIds: Schema.Array(Schema.String),
      currentMonthKey: Schema.String,
    },
    success: BudgetMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (draft: {
        readonly maybeId: Option.Option<string>
        readonly name: string
        readonly color: string
        readonly defaultAmount: number
        readonly categoryIds: ReadonlyArray<string>
        readonly currentMonthKey: string
      }) =>
        Effect.gen(function* () {
          const snapshot = yield* sync.snapshot

          const maybeTarget = Option.flatMap(draft.maybeId, id =>
            Array.findFirst(
              snapshot.mirror.budgetGroups,
              group => group.id === id,
            ),
          )

          if (Option.isSome(draft.maybeId) && Option.isNone(maybeTarget)) {
            return BudgetMessage.FailedSaveGroup({
              message: 'گروه بودجه پیدا نشد.',
            })
          }

          const now = yield* Clock.currentTimeMillis
          const selected = [...draft.categoryIds]
          const selectedSet = new Set(selected)

          yield* sync.write(async (store, instant) => {
            const target = Option.getOrNull(maybeTarget)

            const conflicts = snapshot.mirror.budgetGroups.filter(
              group =>
                group.id !== target?.id &&
                group.categoryIds.some(categoryId =>
                  selectedSet.has(categoryId),
                ),
            )

            for (const other of conflicts) {
              await updateBudgetGroupInMirror(
                store,
                other,
                {
                  categoryIds: other.categoryIds.filter(
                    categoryId => !selectedSet.has(categoryId),
                  ),
                },
                draft.currentMonthKey,
                instant,
              )
            }

            if (target === null) {
              const id = await createBudgetGroupInMirror(
                store,
                {
                  name: draft.name,
                  color: draft.color,
                  defaultAmount: draft.defaultAmount,
                  categoryIds: selected,
                },
                uuidV7(now),
                draft.currentMonthKey,
                instant,
              )

              return id
            }

            await updateBudgetGroupInMirror(
              store,
              target,
              {
                name: draft.name,
                color: draft.color,
                defaultAmount: draft.defaultAmount,
                categoryIds: selected,
              },
              draft.currentMonthKey,
              instant,
            )

            return target.id
          })

          return BudgetMessage.CompletedSaveGroup({
            name: draft.name.trim(),
          })
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error =>
              BudgetMessage.FailedSaveGroup({ message: error.message }),
          }),
        )
    }),
  )
}

export class SetGroupArchived extends Command.Service<SetGroupArchived>()(
  'budget/SetGroupArchived',
  {
    args: {
      groupId: Schema.String,
      name: Schema.String,
      archived: Schema.Boolean,
    },
    success: BudgetMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (change: {
        readonly groupId: string
        readonly name: string
        readonly archived: boolean
      }) =>
        sync
          .write((store, instant) =>
            setBudgetGroupArchivedInMirror(
              store,
              change.groupId,
              change.archived ? instant : null,
              instant,
            ),
          )
          .pipe(
            Effect.match({
              onSuccess: () =>
                BudgetMessage.CompletedGroupArchived({
                  name: change.name,
                  archived: change.archived,
                }),
              onFailure: error =>
                BudgetMessage.FailedGroupArchived({
                  message: error.message,
                }),
            }),
          )
    }),
  )
}

export class SetMonthAllocation extends Command.Service<SetMonthAllocation>()(
  'budget/SetMonthAllocation',
  {
    args: {
      monthKey: Schema.String,
      groupId: Schema.String,
      allocation: Schema.Int,
    },
    success: BudgetMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (change: {
        readonly monthKey: string
        readonly groupId: string
        readonly allocation: number
      }) =>
        Effect.gen(function* () {
          const snapshot = yield* sync.snapshot

          const maybeGroup = Array.findFirst(
            snapshot.mirror.budgetGroups,
            group => group.id === change.groupId,
          )

          if (Option.isNone(maybeGroup)) {
            return BudgetMessage.FailedSetAllocation({
              message: 'گروه بودجه پیدا نشد.',
            })
          }

          const group = maybeGroup.value

          const existing = Option.getOrUndefined(
            Array.findFirst(
              snapshot.mirror.budgetGroupMonths,
              row =>
                row.monthKey === change.monthKey &&
                row.groupId === change.groupId,
            ),
          )

          yield* sync.write((store, instant) =>
            setBudgetMonthAllocationInMirror(
              store,
              {
                monthKey: change.monthKey,
                groupId: change.groupId,
                group,
                allocation: change.allocation,
                existing,
              },
              instant,
            ),
          )

          return BudgetMessage.CompletedSetAllocation({
            groupName: group.name,
          })
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error =>
              BudgetMessage.FailedSetAllocation({ message: error.message }),
          }),
        )
    }),
  )
}

export class ResetMonthAllocation extends Command.Service<ResetMonthAllocation>()(
  'budget/ResetMonthAllocation',
  {
    args: {
      monthKey: Schema.String,
      groupId: Schema.String,
    },
    success: BudgetMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (change: {
        readonly monthKey: string
        readonly groupId: string
      }) =>
        Effect.gen(function* () {
          const snapshot = yield* sync.snapshot

          const maybeGroup = Array.findFirst(
            snapshot.mirror.budgetGroups,
            group => group.id === change.groupId,
          )

          if (Option.isNone(maybeGroup)) {
            return BudgetMessage.FailedResetAllocation({
              message: 'گروه بودجه پیدا نشد.',
            })
          }

          const group = maybeGroup.value

          const existing = Option.getOrUndefined(
            Array.findFirst(
              snapshot.mirror.budgetGroupMonths,
              row =>
                row.monthKey === change.monthKey &&
                row.groupId === change.groupId,
            ),
          )

          yield* sync.write((store, instant) =>
            resetBudgetMonthAllocationInMirror(
              store,
              {
                monthKey: change.monthKey,
                group,
                existingMonth: existing,
              },
              instant,
            ),
          )

          return BudgetMessage.CompletedResetAllocation({
            groupName: group.name,
          })
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error =>
              BudgetMessage.FailedResetAllocation({ message: error.message }),
          }),
        )
    }),
  )
}

export class SaveTransaction extends Command.Service<SaveTransaction>()(
  'budget/SaveTransaction',
  {
    args: {
      maybeId: Schema.Option(Schema.String),
      amount: Schema.Int,
      categoryId: Schema.String,
      cardId: Schema.String,
      date: Schema.String,
      note: Schema.String,
    },
    success: BudgetMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (draft: {
        readonly maybeId: Option.Option<string>
        readonly amount: number
        readonly categoryId: string
        readonly cardId: string
        readonly date: string
        readonly note: string
      }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const cardId = draft.cardId === '' ? null : draft.cardId
          const note = optionalText(draft.note)
          const snapshot = yield* sync.snapshot
          const monthKey = budgetMonthKeyOfDate(draft.date)

          yield* sync.write(async (store, instant) => {
            const id = await Option.match(draft.maybeId, {
              onNone: () =>
                createBudgetTransactionInMirror(
                  store,
                  {
                    amount: draft.amount,
                    categoryId: draft.categoryId,
                    cardId,
                    date: draft.date,
                    note,
                  },
                  uuidV7(now),
                  instant,
                ),
              onSome: id =>
                updateBudgetTransactionInMirror(
                  store,
                  id,
                  {
                    amount: draft.amount,
                    categoryId: draft.categoryId,
                    cardId,
                    date: draft.date,
                    note,
                  },
                  instant,
                ).then(() => id),
            })

            // Materialise the month's snapshot when the first transaction
            // lands in it, so later template edits cannot rewrite its history.
            await syncMonthSnapshotsInMirror(
              store,
              {
                monthKey,
                groups: snapshot.mirror.budgetGroups,
                groupMonths: snapshot.mirror.budgetGroupMonths,
              },
              instant,
            )

            return id
          })

          return BudgetMessage.CompletedSaveTransaction()
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error =>
              BudgetMessage.FailedSaveTransaction({ message: error.message }),
          }),
        )
    }),
  )
}

export class DeleteTransaction extends Command.Service<DeleteTransaction>()(
  'budget/DeleteTransaction',
  {
    args: { transactionId: Schema.String },
    success: BudgetMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return ({ transactionId }: { readonly transactionId: string }) =>
        sync
          .write((store, instant) =>
            deleteBudgetTransactionInMirror(store, transactionId, instant),
          )
          .pipe(
            Effect.match({
              onSuccess: () => BudgetMessage.CompletedDeleteTransaction(),
              onFailure: error =>
                BudgetMessage.FailedDeleteTransaction({
                  message: error.message,
                }),
            }),
          )
    }),
  )
}

export class SavePot extends Command.Service<SavePot>()('budget/SavePot', {
  args: {
    maybeId: Schema.Option(Schema.String),
    name: Schema.String,
    color: Schema.String,
  },
  success: BudgetMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (draft: {
        readonly maybeId: Option.Option<string>
        readonly name: string
        readonly color: string
      }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis

          yield* sync.write((store, instant) =>
            Option.match(draft.maybeId, {
              onNone: () =>
                createSavingsPotInMirror(
                  store,
                  { name: draft.name, color: draft.color },
                  uuidV7(now),
                  instant,
                ),
              onSome: id =>
                updateSavingsPotInMirror(
                  store,
                  id,
                  { name: draft.name, color: draft.color },
                  instant,
                ).then(() => id),
            }),
          )

          return BudgetMessage.CompletedSavePot({ name: draft.name.trim() })
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error =>
              BudgetMessage.FailedSavePot({ message: error.message }),
          }),
        )
    }),
  )
}

export class SetPotArchived extends Command.Service<SetPotArchived>()(
  'budget/SetPotArchived',
  {
    args: {
      potId: Schema.String,
      name: Schema.String,
      archived: Schema.Boolean,
    },
    success: BudgetMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (change: {
        readonly potId: string
        readonly name: string
        readonly archived: boolean
      }) =>
        sync
          .write((store, instant) =>
            setSavingsPotArchivedInMirror(
              store,
              change.potId,
              change.archived ? instant : null,
              instant,
            ),
          )
          .pipe(
            Effect.match({
              onSuccess: () =>
                BudgetMessage.CompletedPotArchived({
                  name: change.name,
                  archived: change.archived,
                }),
              onFailure: error =>
                BudgetMessage.FailedPotArchived({ message: error.message }),
            }),
          )
    }),
  )
}

export class SaveSavingsEntry extends Command.Service<SaveSavingsEntry>()(
  'budget/SaveSavingsEntry',
  {
    args: {
      potId: Schema.String,
      kind: SavingsKind,
      amount: Schema.Int,
      date: Schema.String,
      note: Schema.String,
    },
    success: BudgetMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (draft: {
        readonly potId: string
        readonly kind: SavingsKind
        readonly amount: number
        readonly date: string
        readonly note: string
      }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis

          yield* sync.write((store, instant) =>
            createSavingsEntryInMirror(
              store,
              {
                potId: draft.potId,
                kind: draft.kind,
                amount: draft.amount,
                date: draft.date,
                note: optionalText(draft.note),
              },
              uuidV7(now),
              instant,
            ),
          )

          return BudgetMessage.CompletedSaveSavingsEntry()
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error =>
              BudgetMessage.FailedSaveSavingsEntry({
                message: error.message,
              }),
          }),
        )
    }),
  )
}

export class DeleteSavingsEntry extends Command.Service<DeleteSavingsEntry>()(
  'budget/DeleteSavingsEntry',
  {
    args: { entryId: Schema.String },
    success: BudgetMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return ({ entryId }: { readonly entryId: string }) =>
        sync
          .write((store, instant) =>
            deleteSavingsEntryInMirror(store, entryId, instant),
          )
          .pipe(
            Effect.match({
              onSuccess: () => BudgetMessage.CompletedDeleteSavingsEntry(),
              onFailure: error =>
                BudgetMessage.FailedDeleteSavingsEntry({
                  message: error.message,
                }),
            }),
          )
    }),
  )
}

export class MoveLeftover extends Command.Service<MoveLeftover>()(
  'budget/MoveLeftover',
  {
    args: {
      monthKey: Schema.String,
      groupId: Schema.String,
      potId: Schema.String,
      expectedFingerprint: Schema.String,
    },
    success: BudgetMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (draft: {
        readonly monthKey: string
        readonly groupId: string
        readonly potId: string
        readonly expectedFingerprint: string
      }) =>
        Effect.gen(function* () {
          const snapshot = yield* sync.snapshot

          if (!snapshot.isOnline) {
            return BudgetMessage.FailedSettlement({
              message: OFFLINE_SETTLEMENT_MESSAGE,
            })
          }

          const now = yield* Clock.currentTimeMillis

          const outcome = yield* moveBudgetLeftover({
            monthKey: draft.monthKey,
            groupId: BudgetGroupId.make(draft.groupId),
            potId: SavingsPotId.make(draft.potId),
            expectedFingerprint: draft.expectedFingerprint,
            clientMutationId: uuidV7(now),
          }).pipe(
            Effect.match({
              onSuccess: result => ({ ok: true as const, rows: result.rows }),
              onFailure: error => ({
                ok: false as const,
                message: budgetSettlementErrorMessage(error),
              }),
            }),
          )

          if (!outcome.ok) {
            return BudgetMessage.FailedSettlement({ message: outcome.message })
          }

          yield* sync.write(store =>
            adoptBudgetSettlementRows(store, outcome.rows),
          )

          return BudgetMessage.CompletedMoveLeftover()
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error =>
              BudgetMessage.FailedSettlement({ message: error.message }),
          }),
        )
    }),
  )
}

export class MoveAllLeftovers extends Command.Service<MoveAllLeftovers>()(
  'budget/MoveAllLeftovers',
  {
    args: {
      monthKey: Schema.String,
      potId: Schema.String,
      weekStart: WeekStart,
    },
    success: BudgetMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (draft: {
        readonly monthKey: string
        readonly potId: string
        readonly weekStart: WeekStart
      }) =>
        Effect.gen(function* () {
          const initial = yield* sync.snapshot

          if (!initial.isOnline) {
            return BudgetMessage.FailedSettlement({
              message: OFFLINE_SETTLEMENT_MESSAGE,
            })
          }

          let moved = 0

          const partialNote = (message: string): string =>
            moved > 0
              ? `${message} (${localizeDigits(moved, 'persian')} مورد پیش از خطا انجام شد)`
              : message

          for (let attempt = 0; attempt < 500; attempt += 1) {
            const snapshot = yield* sync.snapshot

            if (!snapshot.isOnline) {
              return BudgetMessage.FailedSettlement({
                message: partialNote(OFFLINE_SETTLEMENT_MESSAGE),
              })
            }

            const view = buildBudgetMonthView(
              monthViewInputOf(
                snapshot.mirror,
                draft.monthKey,
                draft.weekStart,
              ),
            )

            const group = view.pendingLeftoverGroups[0]

            if (group === undefined) {
              break
            }

            const potId =
              group.remaining > 0
                ? draft.potId
                : (group.leftoverPotId ?? draft.potId)

            if (potId === '') {
              return BudgetMessage.FailedSettlement({
                message: partialNote('قلک مقصد را انتخاب کنید.'),
              })
            }

            const now = yield* Clock.currentTimeMillis

            const outcome = yield* moveBudgetLeftover({
              monthKey: draft.monthKey,
              groupId: BudgetGroupId.make(group.groupId),
              potId: SavingsPotId.make(potId),
              expectedFingerprint: budgetMonthFingerprintOf(
                fingerprintSourceOf(snapshot.mirror, draft.monthKey),
              ),
              clientMutationId: uuidV7(now),
            }).pipe(
              Effect.match({
                onSuccess: result => ({
                  ok: true as const,
                  rows: result.rows,
                }),
                onFailure: error => ({
                  ok: false as const,
                  message: budgetSettlementErrorMessage(error),
                }),
              }),
            )

            if (!outcome.ok) {
              return BudgetMessage.FailedSettlement({
                message: partialNote(outcome.message),
              })
            }

            yield* sync.write(store =>
              adoptBudgetSettlementRows(store, outcome.rows),
            )

            moved += 1
          }

          if (moved === 0) {
            return BudgetMessage.FailedSettlement({
              message: 'مانده‌ای برای انتقال وجود ندارد.',
            })
          }

          const finalSnapshot = yield* sync.snapshot

          const remaining = buildBudgetMonthView(
            monthViewInputOf(
              finalSnapshot.mirror,
              draft.monthKey,
              draft.weekStart,
            ),
          ).pendingLeftoverGroups

          if (remaining.length > 0) {
            return BudgetMessage.FailedSettlement({
              message: `انتقال همهٔ مانده‌ها کامل نشد؛ ${localizeDigits(remaining.length, 'persian')} گروه باقی مانده است.`,
            })
          }

          return BudgetMessage.CompletedMoveAllLeftovers({ moved })
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error =>
              BudgetMessage.FailedSettlement({ message: error.message }),
          }),
        )
    }),
  )
}

export class CloseMonth extends Command.Service<CloseMonth>()(
  'budget/CloseMonth',
  {
    args: {
      monthKey: Schema.String,
      expectedFingerprint: Schema.String,
    },
    success: BudgetMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (draft: {
        readonly monthKey: string
        readonly expectedFingerprint: string
      }) =>
        Effect.gen(function* () {
          const snapshot = yield* sync.snapshot

          if (!snapshot.isOnline) {
            return BudgetMessage.FailedSettlement({
              message: OFFLINE_SETTLEMENT_MESSAGE,
            })
          }

          const now = yield* Clock.currentTimeMillis

          const outcome = yield* closeBudgetMonth({
            monthKey: draft.monthKey,
            expectedFingerprint: draft.expectedFingerprint,
            clientMutationId: uuidV7(now),
          }).pipe(
            Effect.match({
              onSuccess: result => ({ ok: true as const, rows: result.rows }),
              onFailure: error => ({
                ok: false as const,
                message: budgetSettlementErrorMessage(error),
              }),
            }),
          )

          if (!outcome.ok) {
            return BudgetMessage.FailedSettlement({ message: outcome.message })
          }

          yield* sync.write(store =>
            adoptBudgetSettlementRows(store, outcome.rows),
          )

          return BudgetMessage.CompletedCloseMonth({
            monthKey: draft.monthKey,
          })
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error =>
              BudgetMessage.FailedSettlement({ message: error.message }),
          }),
        )
    }),
  )
}

export class ReopenMonth extends Command.Service<ReopenMonth>()(
  'budget/ReopenMonth',
  {
    args: {
      monthKey: Schema.String,
      expectedFingerprint: Schema.String,
    },
    success: BudgetMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sync = yield* Sync

      return (draft: {
        readonly monthKey: string
        readonly expectedFingerprint: string
      }) =>
        Effect.gen(function* () {
          const snapshot = yield* sync.snapshot

          if (!snapshot.isOnline) {
            return BudgetMessage.FailedSettlement({
              message: OFFLINE_SETTLEMENT_MESSAGE,
            })
          }

          const now = yield* Clock.currentTimeMillis

          const outcome = yield* reopenBudgetMonth({
            monthKey: draft.monthKey,
            expectedFingerprint: draft.expectedFingerprint,
            clientMutationId: uuidV7(now),
          }).pipe(
            Effect.match({
              onSuccess: result => ({ ok: true as const, rows: result.rows }),
              onFailure: error => ({
                ok: false as const,
                message: budgetSettlementErrorMessage(error),
              }),
            }),
          )

          if (!outcome.ok) {
            return BudgetMessage.FailedSettlement({ message: outcome.message })
          }

          yield* sync.write(store =>
            adoptBudgetSettlementRows(store, outcome.rows),
          )

          return BudgetMessage.CompletedReopenMonth({
            monthKey: draft.monthKey,
          })
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error =>
              BudgetMessage.FailedSettlement({ message: error.message }),
          }),
        )
    }),
  )
}

// ── Shared classes and view pieces ────────────────────────────────────────

const SEGMENTED_OPTION_CLASS =
  'segmented-option aria-checked:bg-base-100 aria-checked:font-semibold aria-checked:text-base-content aria-checked:shadow-panel'

const SWATCH_CLASS =
  'grid size-11 cursor-pointer place-items-center rounded-full border border-transparent bg-transparent p-0 hover:border-base-content/30 aria-checked:border-base-content'

const TAB_ITEMS: ReadonlyArray<{
  readonly value: BudgetTab
  readonly label: string
}> = [
  { value: 'month', label: 'ماه' },
  { value: 'transactions', label: 'تراکنش‌ها' },
  { value: 'setup', label: 'تنظیمات' },
  { value: 'savings', label: 'پس‌انداز' },
]

const budgetSelect = (
  h: Html.H<BudgetMessage>,
  model: BudgetModel,
  config: {
    readonly key: string
    readonly label: string
    readonly value: string
    readonly items: ReadonlyArray<{
      readonly value: string
      readonly label: string
    }>
    readonly disabled?: boolean
    readonly placeholder?: string
    readonly class?: string
  },
) => {
  const hasValue = config.items.some(item => item.value === config.value)

  const items = hasValue
    ? config.items
    : [
        {
          value: config.value,
          label: config.placeholder ?? 'انتخاب کنید',
        },
        ...config.items,
      ]

  return Select(h, {
    key: config.key,
    props: {
      ...selectPlacement,
      open: Option.contains(model.openSelectKey, config.key),
      value: config.value,
      items,
      disabled: config.disabled === true,
    },
    onEmit: {
      RequestedOpen: () =>
        BudgetMessage.RequestedOpenSelect({ key: config.key }),
      RequestedClose: () =>
        BudgetMessage.RequestedCloseSelect({ key: config.key }),
      Picked: ({ value }) =>
        BudgetMessage.PickedSelect({
          key: config.key,
          value: Option.getOrElse(asSelectString(value), () => ''),
        }),
      Settled: () => undefined,
    },
    view: select =>
      h.div.class(classNames('grid min-w-0 gap-1.5', config.class)).children(
        select
          .label(h.div)
          .class('text-sm font-medium text-base-content/70')
          .children(config.label),
        select
          .trigger(h.button.attr('type', 'button').class('listbox-trigger'))
          .children(
            select.value(h.span.class('truncate')),
            select.icon(h.span).children(chevronDownIcon(h, 'size-4 shrink-0')),
          ),
        select.positioner(h.div).children(
          select
            .popup(h.div)
            .class('select-panel')
            .children(
              items.map(item =>
                select
                  .item({ element: h.div, value: item.value })
                  .class('menu-option')
                  .children(
                    select
                      .itemText(h.div.class('min-w-0 wrap-anywhere'))
                      .children(item.label),
                    select
                      .itemIndicator({ element: h.span, value: item.value })
                      ?.children(checkIcon(h, 'size-4')),
                  ),
              ),
            ),
        ),
      ),
  })
}

const swatchField = (
  h: Html.H<BudgetMessage>,
  config: {
    readonly key: string
    readonly title: string
    readonly selected: string
    readonly disabled: boolean
    readonly onSelect: (color: string) => BudgetMessage
  },
) => {
  const choices = colorChoicesFor(config.selected)

  return h.fieldset.class('m-0 grid gap-1.5 border-0 p-0').children(
    h.legend
      .class('p-0 text-sm font-medium text-base-content/70')
      .children(config.title),
    RadioGroup(h, {
      key: config.key,
      props: {
        value: config.selected,
        items: choices.map(entry => ({ value: entry.value })),
        disabled: config.disabled,
      },
      onEmit: {
        Picked: ({ value }) => config.onSelect(value),
      },
      view: group =>
        group
          .root(
            h.div
              .attr('aria-label', config.title)
              .class(
                'grid grid-cols-4 justify-items-center gap-1 sm:grid-cols-8',
              ),
          )
          .children(
            choices.map(entry =>
              group
                .radio({
                  element: h.button
                    .class(SWATCH_CLASS)
                    .attr('aria-label', `رنگ ${entry.label}`),
                  value: entry.value,
                })
                .children(
                  h.span
                    .attr('aria-hidden', 'true')
                    .attr('style', `background: ${entry.value}`)
                    .class(
                      'size-8 rounded-full ring-1 ring-base-content/15 ring-inset',
                    ),
                ),
            ),
          ),
    }),
  )
}

const categoryKindLabel = (kind: CategoryKind): string =>
  kind === 'income' ? 'درآمد' : 'هزینه'

const savingsKindLabel = (kind: SavingsKind): string =>
  kind === 'deposit' ? 'واریز' : 'برداشت'

const monthStatusBadge = (h: Html.H<BudgetMessage>, view: BudgetMonthView) =>
  view.status === 'closed'
    ? h.span.class('badge badge-neutral badge-sm').children('بسته')
    : h.span.class('badge badge-success badge-sm').children('باز')

const progressBar = (
  h: Html.H<BudgetMessage>,
  spent: number,
  allocation: number,
  isOver: boolean,
  digits: Digits,
) =>
  Progress(h, {
    props: {
      value: spent,
      max: allocation > 0 ? allocation : Math.max(spent, 1),
      valueText: `${moneyLabel(spent, digits)} از ${moneyLabel(allocation, digits)}`,
    },
    view: progress =>
      progress
        .root(
          h.div
            .class('grid gap-1')
            .attr(
              'aria-label',
              `مصرف ${moneyLabel(spent, digits)} از سهمیهٔ ${moneyLabel(allocation, digits)}`,
            ),
        )
        .children(
          progress
            .track(h.div.class('h-2 overflow-hidden rounded-full bg-base-200'))
            .children(
              progress.indicator(
                h.div.class(
                  classNames(
                    'h-full rounded-full',
                    isOver ? 'bg-error' : 'bg-primary',
                  ),
                ),
              ),
            ),
        ),
  })

const summaryMetric = (
  h: Html.H<BudgetMessage>,
  label: string,
  value: string,
  tone?: string,
) =>
  h.div
    .class('grid min-w-0 content-start gap-1')
    .children(
      h.span
        .class('text-[0.82rem] leading-6 text-base-content/75')
        .children(label),
      h.strong
        .class(
          classNames(
            'text-[0.93rem] leading-7 font-bold wrap-anywhere tabular-nums sm:text-lg',
            tone,
          ),
        )
        .children(value),
    )

const weeklyLabel = (start: string, end: string, digits: Digits): string =>
  `${shortDate(start, digits)} تا ${shortDate(end, digits)}`

// ── Month tab ─────────────────────────────────────────────────────────────

const categoryBreakdownView = (
  h: Html.H<BudgetMessage>,
  model: BudgetModel,
  view: BudgetMonthView,
) => {
  const maxSpent = Math.max(
    1,
    ...view.categoryBreakdown.map(item => item.spent),
  )

  return h.section
    .attr('aria-label', 'هزینه به تفکیک دسته')
    .class('panel grid min-w-0 content-start gap-4 p-4 sm:p-5')
    .children(
      h.header
        .class('grid gap-1')
        .children(
          h.h2.class('m-0 text-base font-bold').children('هزینه به تفکیک دسته'),
          h.p
            .class('m-0 text-[0.82rem] leading-6 text-base-content/75')
            .children('دسته‌های هزینه‌ای که در این ماه خرج داشته‌اند.'),
        ),
      view.categoryBreakdown.length === 0
        ? h.p
            .class('m-0 text-sm leading-7 text-base-content/70')
            .children('در این ماه هنوز هزینه‌ای ثبت نشده است.')
        : h.ul
            .attr('aria-label', 'نمودار هزینهٔ دسته‌ها')
            .class('m-0 grid list-none gap-3 p-0')
            .children(
              view.categoryBreakdown.map(item => {
                const color = item.color ?? paletteColorFor(item.categoryId)

                const width = Math.max(
                  2,
                  Math.round((item.spent / maxSpent) * 100),
                )

                return h.li
                  .key(item.categoryId)
                  .class('grid gap-1.5')
                  .children(
                    h.div
                      .class(
                        'flex flex-wrap items-center justify-between gap-2 text-[0.8rem]',
                      )
                      .children(
                        h.span
                          .class('flex min-w-0 items-center gap-2')
                          .children(
                            h.span
                              .attr('aria-hidden', 'true')
                              .class('size-2.5 shrink-0 rounded-full')
                              .style({ backgroundColor: color }),
                            h.span
                              .class('truncate font-medium')
                              .children(item.name),
                            item.isBudgeted
                              ? undefined
                              : h.span
                                  .class('badge badge-ghost badge-sm')
                                  .children('بدون گروه'),
                          ),
                        h.span
                          .class('shrink-0 tabular-nums text-base-content/80')
                          .children(moneyLabel(item.spent, model.digits)),
                      ),
                    h.div
                      .class('h-2 overflow-hidden rounded-full bg-base-200')
                      .children(
                        h.div
                          .class(
                            classNames(
                              'h-full rounded-full',
                              item.isBudgeted ? undefined : 'opacity-60',
                            ),
                          )
                          .style({
                            backgroundColor: color,
                            width: `${width}%`,
                          }),
                      ),
                  )
              }),
            ),
    )
}

const weeklyTotalsView = (
  h: Html.H<BudgetMessage>,
  model: BudgetModel,
  view: BudgetMonthView,
) => {
  if (view.weeklyTotals.length === 0) {
    return undefined
  }

  const maxAmount = Math.max(
    1,
    ...view.weeklyTotals.map(week => Math.max(week.quota, week.spent)),
  )

  return h.section
    .attr('aria-label', 'نمودار هفتگی')
    .class('panel grid min-w-0 content-start gap-4 p-4 sm:p-5')
    .children(
      h.header
        .class('grid gap-1')
        .children(
          h.h2
            .class('m-0 text-base font-bold')
            .children('هزینهٔ هفتگی در برابر سهمیه'),
          h.p
            .class('m-0 text-[0.82rem] leading-6 text-base-content/75')
            .children(
              'سهمیهٔ هر هفته به نسبت روزهای همان هفته در ماه تقسیم شده است.',
            ),
        ),
      h.ul
        .attr('aria-label', 'نمودار میله‌ای هزینه و سهمیهٔ هفته‌های ماه')
        .class('m-0 grid list-none gap-3 p-0')
        .children(
          view.weeklyTotals.map(week => {
            const spentWidth = Math.max(
              week.spent > 0 ? 2 : 0,
              Math.min(100, Math.round((week.spent / maxAmount) * 100)),
            )

            const quotaWidth = Math.max(
              week.quota > 0 ? 2 : 0,
              Math.min(100, Math.round((week.quota / maxAmount) * 100)),
            )

            return h.li
              .key(week.start)
              .class('grid gap-1.5')
              .children(
                h.div
                  .class(
                    'flex flex-wrap items-center justify-between gap-2 text-[0.76rem]',
                  )
                  .children(
                    h.span
                      .class('font-medium')
                      .children(
                        weeklyLabel(week.start, week.end, model.digits),
                      ),
                    h.span
                      .class(
                        classNames(
                          'tabular-nums',
                          week.overBudget
                            ? 'text-error'
                            : 'text-base-content/70',
                        ),
                      )
                      .children(
                        `${moneyLabel(week.spent, model.digits)} از ${moneyLabel(week.quota, model.digits)}`,
                      ),
                  ),
                h.div
                  .class(
                    'relative h-2.5 overflow-hidden rounded-full bg-base-200',
                  )
                  .children(
                    h.div
                      .class(
                        'absolute inset-y-0 start-0 rounded-full bg-secondary/25',
                      )
                      .style({ width: `${quotaWidth}%` }),
                    h.div
                      .class(
                        classNames(
                          'absolute inset-y-0 start-0 rounded-full',
                          week.overBudget ? 'bg-error' : 'bg-primary',
                        ),
                      )
                      .style({ width: `${spentWidth}%` }),
                  ),
              )
          }),
        ),
    )
}

const weekRowsView = (
  h: Html.H<BudgetMessage>,
  model: BudgetModel,
  group: BudgetMonthView['groups'][number],
) => {
  if (group.weeks.length === 0) {
    return undefined
  }

  const maxAmount = Math.max(
    1,
    ...group.weeks.map(week => Math.max(week.quota, week.spent)),
  )

  return h.details
    .attr('open', '')
    .class('border-t border-dashed border-base-300 pt-2.5')
    .children(
      h.summary
        .class('cursor-pointer text-[0.8rem] font-medium text-base-content/70')
        .children('جزئیات هفتگی'),
      h.ul
        .attr('aria-label', `جزئیات هفتگی ${group.name}`)
        .class('m-0 mt-2 grid list-none gap-2 p-0')
        .children(
          group.weeks.map(week => {
            const spentWidth = Math.max(
              week.spent > 0 ? 2 : 0,
              Math.min(100, Math.round((week.spent / maxAmount) * 100)),
            )

            const quotaWidth = Math.max(
              week.quota > 0 ? 2 : 0,
              Math.min(100, Math.round((week.quota / maxAmount) * 100)),
            )

            return h.li
              .key(week.start)
              .class('grid gap-1')
              .children(
                h.div
                  .class(
                    'flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[0.72rem]',
                  )
                  .children(
                    h.span
                      .class('text-base-content/70')
                      .children(
                        weeklyLabel(week.start, week.end, model.digits),
                      ),
                    h.span
                      .class('flex flex-wrap items-center gap-1.5')
                      .children(
                        h.span
                          .class('tabular-nums')
                          .children(
                            `سهمیه ${moneyLabel(week.quota, model.digits)}`,
                          ),
                        h.span
                          .class(
                            classNames(
                              'tabular-nums',
                              week.overBudget
                                ? 'font-semibold text-error'
                                : 'font-semibold',
                            ),
                          )
                          .children(
                            `هزینه ${moneyLabel(week.spent, model.digits)}`,
                          ),
                        h.span
                          .class(
                            week.overBudget
                              ? 'badge badge-error badge-sm'
                              : 'badge badge-ghost badge-sm',
                          )
                          .children(
                            week.overBudget
                              ? `بیش از سهمیه ${moneyLabel(Math.abs(week.remaining), model.digits)}`
                              : `مانده ${moneyLabel(week.remaining, model.digits)}`,
                          ),
                      ),
                  ),
                h.div
                  .class(
                    'relative h-1.5 overflow-hidden rounded-full bg-base-200',
                  )
                  .children(
                    h.div
                      .class(
                        'absolute inset-y-0 start-0 rounded-full bg-secondary/25',
                      )
                      .style({ width: `${quotaWidth}%` }),
                    h.div
                      .class(
                        classNames(
                          'absolute inset-y-0 start-0 rounded-full',
                          week.overBudget ? 'bg-error' : 'bg-primary',
                        ),
                      )
                      .style({ width: `${spentWidth}%` }),
                  ),
              )
          }),
        ),
    )
}

const groupCard = (
  h: Html.H<BudgetMessage>,
  model: BudgetModel,
  snapshot: SyncSnapshot,
  view: BudgetMonthView,
  group: BudgetMonthView['groups'][number],
  isBusy: boolean,
) => {
  const isClosed = view.status === 'closed'

  const canSettle =
    snapshot.isOnline && !isBusy && !isClosed && view.unresolvedCount === 0

  const color = group.color ?? paletteColorFor(group.groupId)
  const activePots = activePotsOf(snapshot.mirror.savingsPots)

  const potItems = activePots.map(pot => ({
    value: pot.id,
    label: pot.name,
  }))

  const selectedPotId = chosenPotIdOf(
    model,
    snapshot.mirror.savingsPots,
    group.groupId,
    group.leftoverPotId,
  )

  const isPendingLeftover =
    model.isReviewingMonth &&
    !isClosed &&
    !group.leftoverMoved &&
    (group.remaining > 0 || group.leftoverAmount > 0)

  const isRemovingLeftover = group.remaining <= 0 && group.leftoverAmount > 0

  const isAdjustingLeftover = group.remaining > 0 && group.leftoverAmount > 0

  const actionPotId = isRemovingLeftover
    ? (group.leftoverPotId ?? selectedPotId)
    : selectedPotId

  const pendingLabel = isRemovingLeftover
    ? `حذف انتقال قبلی ${moneyLabel(group.leftoverAmount, model.digits)}`
    : isAdjustingLeftover
      ? `اصلاح انتقال مانده به ${moneyLabel(group.remaining, model.digits)}`
      : `انتقال ${moneyLabel(group.remaining, model.digits)} به پس‌انداز`

  return h.li
    .key(group.groupId)
    .class('panel grid min-w-0 content-start gap-3 p-4 sm:p-5')
    .children(
      h.div.class('flex flex-wrap items-start justify-between gap-2').children(
        h.div
          .class('flex min-w-0 items-start gap-2')
          .children(
            h.span
              .attr('aria-hidden', 'true')
              .class('mt-1.5 size-3 shrink-0 rounded-full')
              .style({ backgroundColor: color }),
            h.div
              .class('grid min-w-0 gap-0.5')
              .children(
                h.h3
                  .class('m-0 text-[1rem] leading-7 font-semibold break-words')
                  .children(group.name),
                h.p
                  .class(
                    'm-0 text-[0.7rem] leading-5 text-base-content/70 break-words',
                  )
                  .children(
                    group.categoryIds.length === 0
                      ? 'بدون دسته‌بندی عضو'
                      : group.categoryIds
                          .map(categoryId =>
                            categoryNameOf(
                              snapshot.mirror.budgetCategories,
                              categoryId,
                            ),
                          )
                          .join('، '),
                  ),
              ),
          ),
        h.div.class('flex flex-wrap items-center justify-end gap-1.5').children(
          group.overBudget
            ? h.span
                .class('badge badge-error badge-sm')
                .children(
                  `بیش از بودجه ${moneyLabel(group.spent - group.allocation, model.digits)}`,
                )
            : group.remaining > 0
              ? h.span
                  .class('badge badge-ghost badge-sm')
                  .children(
                    `مانده ${moneyLabel(group.remaining, model.digits)}`,
                  )
              : h.span
                  .class('badge badge-success badge-sm')
                  .children('تسویه شد'),
          isClosed
            ? undefined
            : actionButton(h, {
                variant: 'ghost',
                size: 'sm',
                class: 'min-h-11',
                ariaLabel: `ویرایش سهمیهٔ ${group.name}`,
                onClick: BudgetMessage.RequestedOpenAllocation({
                  groupId: group.groupId,
                }),
              }).children('ویرایش سهمیه'),
        ),
      ),
      h.div
        .class('grid gap-1')
        .children(
          h.div
            .class(
              'flex flex-wrap items-center justify-between gap-2 text-[0.8rem]',
            )
            .children(
              h.span
                .class('text-base-content/70')
                .children(
                  `${moneyLabel(group.spent, model.digits)} از ${moneyLabel(group.allocation, model.digits)}`,
                ),
              group.leftoverMoved && group.leftoverAmount > 0
                ? h.span
                    .class('badge badge-secondary badge-sm')
                    .children('به پس‌انداز منتقل شد')
                : undefined,
            ),
          progressBar(
            h,
            group.spent,
            group.allocation,
            group.overBudget,
            model.digits,
          ),
        ),
      group.leftoverMoved &&
        group.leftoverAmount > 0 &&
        group.leftoverEntryId !== null
        ? h.p
            .class('m-0 text-[0.72rem] leading-6 text-base-content/70')
            .children('ماندهٔ این گروه پیش‌تر به پس‌انداز منتقل شده است.')
        : undefined,
      isPendingLeftover
        ? h.div
            .class(
              'grid gap-2 rounded-xl border border-dashed border-base-300 p-3',
            )
            .children(
              h.p.class('m-0 text-[0.78rem] leading-6').children(pendingLabel),
              isRemovingLeftover
                ? undefined
                : activePots.length === 0
                  ? h.p
                      .class(
                        'm-0 text-[0.72rem] leading-6 text-base-content/70',
                      )
                      .children(
                        'برای انتقال مانده، ابتدا در تب پس‌انداز یک قلک بسازید.',
                      )
                  : budgetSelect(h, model, {
                      key: `leftover-pot:${group.groupId}`,
                      label: 'قلک مقصد',
                      value: selectedPotId,
                      items: potItems,
                      disabled: !canSettle,
                    }),
              actionButton(h, {
                size: 'sm',
                disabled: isRemovingLeftover
                  ? !canSettle || actionPotId === ''
                  : !canSettle ||
                    activePots.length === 0 ||
                    selectedPotId === '',
                loading: false,
                onClick: BudgetMessage.ClickedMoveLeftover({
                  groupId: group.groupId,
                  potId: actionPotId,
                }),
              }).children(
                isRemovingLeftover ? 'حذف انتقال قبلی' : pendingLabel,
              ),
              !snapshot.isOnline
                ? h.p
                    .class('m-0 text-[0.7rem] leading-6 text-warning')
                    .children(OFFLINE_SETTLEMENT_MESSAGE)
                : undefined,
            )
        : undefined,
      weekRowsView(h, model, group),
    )
}

const monthTab = (
  h: Html.H<BudgetMessage>,
  model: BudgetModel,
  snapshot: SyncSnapshot,
  view: BudgetMonthView,
) => {
  const currentMonthKey = currentBudgetMonthKey(model.now, model.timeZone)
  const selected = selectedMonthKeyOf(model)
  const isAtCurrent = selected >= currentMonthKey
  const isClosed = view.status === 'closed'
  const isBusy = Option.isSome(model.maybeBusyKey)
  const activePots = activePotsOf(snapshot.mirror.savingsPots)
  const bulkPotId = chosenPotIdOf(model, snapshot.mirror.savingsPots)
  const pending = view.pendingLeftoverGroups

  if (
    !isClosed &&
    snapshot.mirror.budgetCategories.length === 0 &&
    snapshot.mirror.budgetGroups.length === 0 &&
    snapshot.mirror.budgetTransactions.length === 0 &&
    snapshot.mirror.budgetMonths.length === 0 &&
    snapshot.mirror.budgetGroupMonths.length === 0
  ) {
    return EmptyState(h, {
      title: 'اولین دسته را بسازید',
      description:
        'برای ثبت هزینه یا درآمد، یک دسته مثل «خواربار» یا «حقوق» بسازید. بعد می‌توانید برای هزینه‌ها سهمیهٔ ماهانه تعیین کنید.',
      icon: budgetIcon(h, 'size-6'),
      action: actionButton(h, {
        onClick: BudgetMessage.RequestedOpenCreateTransaction(),
      }).children('ساخت دسته و ثبت تراکنش'),
    })
  }

  return h.div.class('grid min-w-0 grid-cols-1 gap-5').children(
    h.section
      .attr('aria-label', 'بازهٔ ماه بودجه')
      .class(
        'grid min-w-0 gap-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center sm:gap-x-5',
      )
      .children(
        h.div
          .class(
            'grid min-w-0 gap-1 justify-items-center sm:justify-items-start',
          )
          .children(
            h.div
              .class(
                'flex w-full items-center justify-between gap-1 sm:max-w-64 sm:gap-3',
              )
              .children(
                actionButton(h, {
                  variant: 'ghost',
                  square: true,
                  ariaLabel: 'ماه قبل',
                  onClick: BudgetMessage.PressedPreviousMonth(),
                }).children(chevronRightIcon(h, 'size-5')),
                h.div
                  .class(
                    'flex min-w-0 flex-wrap items-center justify-center gap-2',
                  )
                  .children(
                    h.strong
                      .attr('aria-live', 'polite')
                      .class('text-lg leading-7 font-bold')
                      .children(budgetMonthTitle(selected, model.digits)),
                    monthStatusBadge(h, view),
                  ),
                actionButton(h, {
                  variant: 'ghost',
                  square: true,
                  ariaLabel: 'ماه بعد',
                  disabled: isAtCurrent,
                  onClick: BudgetMessage.PressedNextMonth(),
                }).children(chevronLeftIcon(h, 'size-5')),
              ),
            h.p
              .class(
                'm-0 text-center text-xs leading-6 text-base-content/75 sm:text-start',
              )
              .children(
                `${longDate(view.range.start, model.digits)} تا ${longDate(view.range.end, model.digits)}`,
              ),
          ),
        h.div
          .class(
            'flex flex-wrap items-center justify-center gap-2 sm:justify-end',
          )
          .children(
            actionButton(h, {
              variant: 'outline',
              class: 'min-w-36',
              disabled: isBusy,
              onClick: BudgetMessage.ToggledMonthReview(),
            })
              .attr('aria-expanded', model.isReviewingMonth ? 'true' : 'false')
              .children(
                model.isReviewingMonth ? 'پایان مرور' : 'مرور و تسویهٔ ماه',
              ),
            !model.isReviewingMonth
              ? undefined
              : view.status === 'open'
                ? actionButton(h, {
                    variant: 'neutral',
                    size: 'sm',
                    disabled:
                      !snapshot.isOnline ||
                      isBusy ||
                      view.hasPendingLeftovers ||
                      view.unresolvedCount > 0,
                    onClick: BudgetMessage.RequestedMonthAction({
                      action: 'close',
                    }),
                  }).children('بستن ماه')
                : actionButton(h, {
                    variant: 'outline',
                    size: 'sm',
                    disabled: !snapshot.isOnline || isBusy,
                    onClick: BudgetMessage.RequestedMonthAction({
                      action: 'reopen',
                    }),
                  }).children('بازگشایی ماه'),
            isClosed
              ? h.span
                  .class('text-[0.72rem] leading-6 text-base-content/70')
                  .children(
                    'این ماه بسته است؛ مبالغ و تراکنش‌ها فقط‌خواندنی هستند.',
                  )
              : undefined,
          ),
        model.isReviewingMonth && !snapshot.isOnline
          ? h.p
              .class('col-span-full m-0 text-[0.72rem] leading-6 text-warning')
              .children(OFFLINE_SETTLEMENT_MESSAGE)
          : undefined,
        view.unresolvedCount > 0
          ? h.div.class('col-span-full grid gap-2 text-warning').children(
              h.p
                .class('col-span-full m-0 text-[0.8rem] leading-6')
                .children(
                  `${localizeDigits(view.unresolvedCount, model.digits)} تراکنش با دستهٔ نامشخص در جمع‌ها نیامده است. پیش از انتقال مانده یا بستن ماه، همگام‌سازی کنید یا دستهٔ آن‌ها را تغییر دهید.`,
                ),
              actionButton(h, {
                variant: 'outline',
                size: 'sm',
                onClick: BudgetMessage.RequestedUnresolvedTransactions(),
              }).children('بررسی تراکنش‌ها'),
            )
          : undefined,
        model.isReviewingMonth &&
          view.status === 'open' &&
          !view.hasPendingLeftovers &&
          view.unresolvedCount === 0
          ? h.p
              .class(
                'col-span-full m-0 text-[0.72rem] leading-6 text-base-content/70',
              )
              .children(
                view.overspentGroups.length > 0
                  ? 'مانده‌ای برای انتقال نیست؛ گروه‌های بیش از بودجه مانع بستن ماه نیستند.'
                  : 'مانده‌ای برای انتقال نیست؛ ماه آمادهٔ بستن است.',
              )
          : undefined,
        view.overspentGroups.length > 0
          ? h.div
              .class(
                'col-span-full rounded-xl border border-error/30 bg-error/5 px-3 py-2 text-[0.75rem] leading-6 text-error',
              )
              .children(
                `گروه‌های بیش از بودجه: ${view.overspentGroups.map(group => group.name).join('، ')}`,
              )
          : undefined,
      ),
    h.section
      .attr('aria-label', 'خلاصهٔ مالی ماه')
      .class(
        'panel grid min-w-0 grid-cols-1 items-stretch overflow-hidden lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]',
      )
      .children(
        h.div
          .class(
            'grid min-w-0 content-center justify-items-start gap-2 bg-primary/8 p-5 sm:p-6',
          )
          .children(
            h.span
              .class(
                'flex items-center gap-2 text-sm font-semibold text-primary',
              )
              .children(walletIcon(h, 'size-5'), 'باقی‌ماندهٔ کل'),
            h.strong
              .class(
                classNames(
                  'text-2xl leading-10 font-extrabold wrap-anywhere tabular-nums sm:text-3xl',
                  view.totals.remaining < 0
                    ? 'text-error'
                    : 'text-base-content',
                ),
              )
              .children(moneyLabel(view.totals.remaining, model.digits)),
          ),
        h.div
          .class(
            'grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,max(7rem,40%)),1fr))] gap-x-3 gap-y-4 p-4 sm:grid-cols-2 sm:gap-x-6 sm:p-6',
          )
          .children(
            summaryMetric(
              h,
              'درآمد',
              moneyLabel(view.totals.income, model.digits),
              'text-success',
            ),
            summaryMetric(
              h,
              'هزینه',
              moneyLabel(view.totals.expense, model.digits),
            ),
            summaryMetric(
              h,
              'خالص',
              moneyLabel(view.totals.net, model.digits),
              view.totals.net < 0 ? 'text-error' : 'text-success',
            ),
            summaryMetric(
              h,
              'سهمیهٔ کل',
              moneyLabel(view.totals.allocated, model.digits),
              'text-secondary',
            ),
          ),
      ),
    model.isReviewingMonth && !isClosed && pending.length > 0
      ? h.section
          .attr('aria-label', 'انتقال مانده‌های ماه')
          .class('panel grid gap-3 p-4')
          .children(
            h.header
              .class('grid gap-1')
              .children(
                h.h2
                  .class('m-0 text-[0.92rem] font-semibold')
                  .children('مانده‌های آمادهٔ انتقال'),
                h.p
                  .class('m-0 text-[0.82rem] leading-6 text-base-content/75')
                  .children(
                    'برای بستن ماه، ماندهٔ هر گروه را به یک قلک پس‌انداز منتقل کنید.',
                  ),
              ),
            activePots.length === 0
              ? h.div.class('grid justify-items-start gap-2').children(
                  h.p
                    .class('m-0 text-[0.82rem] leading-6 text-base-content/75')
                    .children(
                      'هنوز قلک فعالی ندارید؛ در تب پس‌انداز یکی بسازید.',
                    ),
                  actionButton(h, {
                    variant: 'outline',
                    size: 'sm',
                    onClick: BudgetMessage.SelectedTab({ tab: 'savings' }),
                  }).children('رفتن به پس‌انداز'),
                )
              : h.div
                  .class('grid gap-2 sm:grid-cols-[1fr_auto] sm:items-end')
                  .children(
                    budgetSelect(h, model, {
                      key: 'bulk-pot',
                      label: 'قلک مقصد برای انتقال همه',
                      value: bulkPotId,
                      items: activePots.map(pot => ({
                        value: pot.id,
                        label: pot.name,
                      })),
                      disabled: !snapshot.isOnline || isBusy,
                    }),
                    actionButton(h, {
                      variant: 'secondary',
                      disabled:
                        !snapshot.isOnline ||
                        isBusy ||
                        view.unresolvedCount > 0 ||
                        bulkPotId === '' ||
                        pending.length === 0,
                      onClick: BudgetMessage.ClickedMoveAllLeftovers({
                        potId: bulkPotId,
                      }),
                    }).children('انتقال همهٔ مانده‌ها'),
                  ),
            !snapshot.isOnline
              ? h.p
                  .class('m-0 text-[0.72rem] leading-6 text-warning')
                  .children(OFFLINE_SETTLEMENT_MESSAGE)
              : undefined,
          )
      : undefined,
    h.section
      .attr('aria-label', 'گروه‌های بودجه')
      .class('grid gap-3')
      .children(
        view.groups.length === 0
          ? h.div
              .class(
                'flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-dashed border-base-content/25 p-4 sm:p-5',
              )
              .children(
                h.div
                  .class('grid min-w-0 gap-1')
                  .children(
                    h.h2
                      .class('m-0 text-base font-bold')
                      .children('هنوز گروه بودجه‌ای ندارید'),
                    h.p
                      .class('m-0 text-sm leading-7 text-base-content/75')
                      .children(
                        'دسته‌های هزینه را در یک گروه بگذارید و برایش سهمیهٔ ماهانه تعیین کنید.',
                      ),
                  ),
                actionButton(h, {
                  variant: 'soft',
                  size: 'sm',
                  onClick: BudgetMessage.SelectedTab({ tab: 'setup' }),
                }).children('رفتن به تنظیمات'),
              )
          : h.h2.class('m-0 text-base font-bold').children('گروه‌های بودجه'),
        view.groups.length === 0
          ? undefined
          : h.ul
              .attr('aria-label', 'گروه‌های بودجهٔ ماه')
              .class('m-0 grid list-none gap-3 p-0')
              .children(
                view.groups.map(group =>
                  groupCard(h, model, snapshot, view, group, isBusy),
                ),
              ),
      ),
    h.div
      .class('grid min-w-0 grid-cols-1 items-start gap-4 xl:grid-cols-2')
      .children(
        weeklyTotalsView(h, model, view),
        categoryBreakdownView(h, model, view),
      ),
  )
}

// ── Transactions tab ──────────────────────────────────────────────────────

const TransactionsList = (
  h: Html.H<BudgetMessage>,
  model: BudgetModel,
  snapshot: SyncSnapshot,
  view: BudgetMonthView,
) => {
  const isClosed = view.status === 'closed'
  const categories = snapshot.mirror.budgetCategories
  const cards = snapshot.mirror.budgetCards

  const groupIdByCategory = new Map<string, string>()

  for (const group of view.groups) {
    for (const categoryId of group.categoryIds) {
      if (!groupIdByCategory.has(categoryId)) {
        groupIdByCategory.set(categoryId, group.groupId)
      }
    }
  }

  const categoryById = new Map(
    categories.map(category => [category.id, category]),
  )

  const filtered = view.transactions
    .filter(transaction => {
      const kind =
        categoryById.get(transaction.categoryId)?.kind ?? 'unresolved'

      if (model.txFilterKind !== 'all' && kind !== model.txFilterKind) {
        return false
      }

      if (
        model.txFilterCategoryId !== '' &&
        transaction.categoryId !== model.txFilterCategoryId
      ) {
        return false
      }

      if (
        model.txFilterGroupId !== '' &&
        groupIdByCategory.get(transaction.categoryId) !== model.txFilterGroupId
      ) {
        return false
      }

      if (
        model.txFilterCardId !== '' &&
        transaction.cardId !== model.txFilterCardId
      ) {
        return false
      }

      return true
    })
    .sort((left, right) => {
      if (left.date !== right.date) {
        return left.date < right.date ? 1 : -1
      }

      return left.id < right.id ? 1 : -1
    })

  const days: Array<{
    readonly date: string
    readonly rows: Array<BudgetTransactionRow>
  }> = []

  for (const transaction of filtered) {
    const existing = days.at(-1)

    if (existing === undefined || existing.date !== transaction.date) {
      days.push({ date: transaction.date, rows: [transaction] })
    } else {
      existing.rows.push(transaction)
    }
  }

  const categoryItems = [
    { value: '', label: 'همهٔ دسته‌ها' },
    ...categories.map(category => ({
      value: category.id,
      label: `${category.name} — ${categoryKindLabel(category.kind)}`,
    })),
  ]

  const kindItems = [
    { value: 'all', label: 'همه' },
    { value: 'income', label: 'درآمد' },
    { value: 'expense', label: 'هزینه' },
    { value: 'unresolved', label: 'دستهٔ نامشخص' },
  ]

  const groupItems = [
    { value: '', label: 'همهٔ گروه‌ها' },
    ...view.groups.map(group => ({
      value: group.groupId,
      label: group.name,
    })),
  ]

  const cardItems = [
    { value: '', label: 'همهٔ کارت‌ها' },
    ...cards.map(card => ({ value: card.id, label: card.name })),
  ]

  return h.div.class('grid gap-4').children(
    isClosed
      ? h.p
          .class(
            'm-0 rounded-xl border border-base-300 bg-base-200/50 px-3 py-2 text-[0.78rem] leading-6 text-base-content/70',
          )
          .children(
            'این ماه بسته است؛ تراکنش‌ها فقط‌خواندنی هستند. برای تغییر، ماه را بازگشایی کنید.',
          )
      : undefined,
    h.section
      .attr('aria-label', 'پالایش تراکنش‌ها')
      .class('panel grid min-w-0 grid-cols-2 gap-3 p-3 sm:p-4 xl:grid-cols-4')
      .children(
        budgetSelect(h, model, {
          key: 'filter-kind',
          label: 'نوع',
          value: model.txFilterKind,
          items: kindItems,
        }),
        budgetSelect(h, model, {
          key: 'filter-category',
          label: 'دسته',
          value: model.txFilterCategoryId,
          items: categoryItems,
        }),
        budgetSelect(h, model, {
          key: 'filter-group',
          label: 'گروه بودجه',
          value: model.txFilterGroupId,
          items: groupItems,
        }),
        budgetSelect(h, model, {
          key: 'filter-card',
          label: 'کارت',
          value: model.txFilterCardId,
          items: cardItems,
        }),
      ),
    view.transactions.length === 0
      ? EmptyState(
          h,
          isClosed
            ? {
                title: 'تراکنشی در این ماه نیست',
                description:
                  'با دکمهٔ «تراکنش تازه» اولین درآمد یا هزینهٔ این ماه را ثبت کنید.',
                icon: budgetIcon(h, 'size-6'),
              }
            : {
                title: 'تراکنشی در این ماه نیست',
                description:
                  'با دکمهٔ «تراکنش تازه» اولین درآمد یا هزینهٔ این ماه را ثبت کنید.',
                icon: budgetIcon(h, 'size-6'),
                action: actionButton(h, {
                  size: 'sm',
                  onClick: BudgetMessage.RequestedOpenCreateTransaction(),
                }).children(plusIcon(h, 'size-4'), 'تراکنش تازه'),
              },
        )
      : filtered.length === 0
        ? h.p
            .class(
              'm-0 rounded-2xl border border-dashed border-base-300 px-6 py-8 text-center text-sm leading-7 text-base-content/70',
            )
            .children('هیچ تراکنشی با این پالایه‌ها پیدا نشد.')
        : h.div.class('grid gap-4').children(
            days.map(day =>
              h.section
                .key(day.date)
                .attr('aria-label', longDate(day.date, model.digits))
                .class('grid gap-2')
                .children(
                  h.h3
                    .class(
                      'm-0 text-[0.8rem] font-semibold text-base-content/70',
                    )
                    .children(longDate(day.date, model.digits)),
                  h.ul
                    .class(
                      'panel m-0 grid list-none divide-y divide-base-300 p-0',
                    )
                    .children(
                      day.rows.map(transaction => {
                        const category = categoryById.get(
                          transaction.categoryId,
                        )

                        const cardName = cardNameOf(cards, transaction.cardId)
                        const isIncome = category?.kind === 'income'
                        const label = `${category === undefined ? '' : isIncome ? '+' : '−'}${moneyLabel(transaction.amount, model.digits)}`
                        const title = `${category?.name ?? 'دستهٔ نامشخص'} ${label}`

                        return h.li
                          .key(transaction.id)
                          .class(
                            'flex min-w-0 flex-wrap items-center justify-between gap-2 px-4 py-3',
                          )
                          .children(
                            h.div
                              .class('grid min-w-0 gap-0.5')
                              .children(
                                h.div
                                  .class(
                                    'flex flex-wrap items-center gap-2 text-[0.86rem]',
                                  )
                                  .children(
                                    h.span
                                      .class(
                                        classNames(
                                          'font-semibold tabular-nums',
                                          category === undefined
                                            ? 'text-warning'
                                            : isIncome
                                              ? 'text-success'
                                              : 'text-error',
                                        ),
                                      )
                                      .children(label),
                                    h.span
                                      .class('font-medium')
                                      .children(
                                        category?.name ?? 'دستهٔ نامشخص',
                                      ),
                                    cardName === null
                                      ? undefined
                                      : h.span
                                          .class('badge badge-ghost badge-sm')
                                          .children(cardName),
                                  ),
                                transaction.note === null
                                  ? undefined
                                  : h.p
                                      .class(
                                        'm-0 text-[0.76rem] leading-6 break-words text-base-content/70',
                                      )
                                      .children(transaction.note),
                              ),
                            isClosed
                              ? undefined
                              : h.div.class('flex items-center gap-1').children(
                                  actionButton(h, {
                                    variant: 'ghost',
                                    size: 'sm',
                                    class: 'min-h-11',
                                    ariaLabel: `ویرایش ${title}`,
                                    onClick:
                                      BudgetMessage.RequestedOpenEditTransaction(
                                        {
                                          transactionId: transaction.id,
                                        },
                                      ),
                                  }).children('ویرایش'),
                                  actionButton(h, {
                                    variant: 'ghost',
                                    size: 'sm',
                                    class: 'min-h-11 text-error',
                                    ariaLabel: `حذف ${title}`,
                                    onClick:
                                      BudgetMessage.ClickedDeleteTransaction({
                                        transactionId: transaction.id,
                                        label: title,
                                      }),
                                  }).children('حذف'),
                                ),
                          )
                      }),
                    ),
                ),
            ),
          ),
  )
}

// ── Setup tab ─────────────────────────────────────────────────────────────

const setupCategoriesSection = (
  h: Html.H<BudgetMessage>,
  model: BudgetModel,
  snapshot: SyncSnapshot,
) => {
  const categories = snapshot.mirror.budgetCategories

  return h.section
    .attr('aria-label', 'دسته‌بندی‌ها')
    .class('panel grid min-w-0 content-start gap-4 p-4 sm:p-5')
    .children(
      h.header
        .class('flex flex-wrap items-center justify-between gap-2')
        .children(
          h.div
            .class('grid gap-1')
            .children(
              h.h2.class('m-0 text-base font-bold').children('دسته‌بندی‌ها'),
              h.p
                .class('m-0 text-[0.76rem] leading-6 text-base-content/70')
                .children(
                  'دسته‌ها منبع درآمد یا هزینه‌اند؛ بایگانی آن‌ها تاریخچه را حفظ می‌کند.',
                ),
            ),
          actionButton(h, {
            size: 'sm',
            onClick: BudgetMessage.RequestedOpenCreateCategory(),
          }).children(plusIcon(h, 'size-4'), 'دستهٔ تازه'),
        ),
      categories.length === 0
        ? EmptyState(h, {
            title: 'هنوز دسته‌ای ندارید',
            description: 'برای ثبت تراکنش دست‌کم یک دستهٔ هزینه یا درآمد بسازید.',
            action: actionButton(h, {
              variant: 'outline',
              size: 'sm',
              onClick: BudgetMessage.RequestedOpenCreateCategory(),
            }).children(plusIcon(h, 'size-4'), 'ساخت اولین دسته'),
          })
        : h.ul
            .attr('aria-label', 'فهرست دسته‌بندی‌ها')
            .class('m-0 grid list-none gap-2 p-0 sm:grid-cols-2')
            .children(
              categories.map(category => {
                const isArchived = category.archivedAt !== null
                const color = category.color ?? paletteColorFor(category.id)

                return h.li
                  .key(category.id)
                  .class(
                    'flex flex-wrap items-center justify-between gap-2 rounded-xl border border-base-300 p-3',
                  )
                  .children(
                    h.div
                      .class('flex min-w-0 flex-wrap items-center gap-2')
                      .children(
                        h.span
                          .attr('aria-hidden', 'true')
                          .class('size-2.5 shrink-0 rounded-full')
                          .style({ backgroundColor: color }),
                        h.span
                          .class(
                            classNames(
                              'min-w-0 truncate text-[0.86rem] font-medium',
                              isArchived ? 'text-base-content/70' : undefined,
                            ),
                          )
                          .children(category.name),
                        h.span
                          .class(
                            category.kind === 'income'
                              ? 'badge badge-success badge-sm'
                              : 'badge badge-ghost badge-sm',
                          )
                          .children(categoryKindLabel(category.kind)),
                        isArchived
                          ? h.span
                              .class('badge badge-neutral badge-sm')
                              .children('بایگانی‌شده')
                          : undefined,
                      ),
                    h.div.class('flex items-center gap-1').children(
                      actionButton(h, {
                        variant: 'ghost',
                        size: 'sm',
                        class: 'min-h-11',
                        onClick: BudgetMessage.RequestedOpenEditCategory({
                          categoryId: category.id,
                        }),
                      }).children('ویرایش'),
                      actionButton(h, {
                        variant: 'ghost',
                        size: 'sm',
                        class: 'min-h-11',
                        disabled: Option.isSome(model.maybeBusyKey),
                        onClick: BudgetMessage.ClickedToggleCategoryArchived({
                          categoryId: category.id,
                          name: category.name,
                          archived: !isArchived,
                        }),
                      }).children(isArchived ? 'بازگردانی' : 'بایگانی'),
                    ),
                  )
              }),
            ),
    )
}

const setupCardsSection = (
  h: Html.H<BudgetMessage>,
  model: BudgetModel,
  snapshot: SyncSnapshot,
) => {
  const cards = snapshot.mirror.budgetCards

  return h.section
    .attr('aria-label', 'کارت‌ها')
    .class('panel grid min-w-0 content-start gap-4 p-4 sm:p-5')
    .children(
      h.header
        .class('flex flex-wrap items-center justify-between gap-2')
        .children(
          h.div
            .class('grid gap-1')
            .children(
              h.h2.class('m-0 text-base font-bold').children('کارت‌ها'),
              h.p
                .class('m-0 text-[0.76rem] leading-6 text-base-content/70')
                .children(
                  'کارت‌های بانکی اختیاری‌اند و برای دسته‌بندی تراکنش‌ها به کار می‌روند.',
                ),
            ),
          actionButton(h, {
            size: 'sm',
            variant: 'outline',
            onClick: BudgetMessage.RequestedOpenCreateCard(),
          }).children(plusIcon(h, 'size-4'), 'کارت تازه'),
        ),
      cards.length === 0
        ? h.p
            .class(
              'm-0 rounded-xl border border-dashed border-base-300 px-4 py-5 text-center text-[0.82rem] leading-7 text-base-content/70',
            )
            .children(
              'هنوز کارتی ثبت نشده است؛ می‌توانید بدون کارت هم تراکنش بسازید.',
            )
        : h.ul
            .attr('aria-label', 'فهرست کارت‌ها')
            .class('m-0 grid list-none gap-2 p-0 sm:grid-cols-2')
            .children(
              cards.map(card => {
                const isArchived = card.archivedAt !== null

                return h.li
                  .key(card.id)
                  .class(
                    'flex flex-wrap items-center justify-between gap-2 rounded-xl border border-base-300 p-3',
                  )
                  .children(
                    h.span
                      .class(
                        classNames(
                          'min-w-0 truncate text-[0.86rem] font-medium',
                          isArchived ? 'text-base-content/70' : undefined,
                        ),
                      )
                      .children(card.name),
                    h.div.class('flex items-center gap-1').children(
                      isArchived
                        ? h.span
                            .class('badge badge-neutral badge-sm')
                            .children('بایگانی‌شده')
                        : undefined,
                      actionButton(h, {
                        variant: 'ghost',
                        size: 'sm',
                        class: 'min-h-11',
                        onClick: BudgetMessage.RequestedOpenEditCard({
                          cardId: card.id,
                        }),
                      }).children('ویرایش'),
                      actionButton(h, {
                        variant: 'ghost',
                        size: 'sm',
                        class: 'min-h-11',
                        disabled: Option.isSome(model.maybeBusyKey),
                        onClick: BudgetMessage.ClickedToggleCardArchived({
                          cardId: card.id,
                          name: card.name,
                          archived: !isArchived,
                        }),
                      }).children(isArchived ? 'بازگردانی' : 'بایگانی'),
                    ),
                  )
              }),
            ),
    )
}

const setupGroupsSection = (
  h: Html.H<BudgetMessage>,
  model: BudgetModel,
  snapshot: SyncSnapshot,
) => {
  const groups = snapshot.mirror.budgetGroups
  const categories = snapshot.mirror.budgetCategories

  return h.section
    .attr('aria-label', 'گروه‌های بودجه')
    .class('panel grid min-w-0 content-start gap-4 p-4 sm:p-5')
    .children(
      h.header
        .class('flex flex-wrap items-center justify-between gap-2')
        .children(
          h.div
            .class('grid gap-1')
            .children(
              h.h2.class('m-0 text-base font-bold').children('گروه‌های بودجه'),
              h.p
                .class('m-0 text-[0.76rem] leading-6 text-base-content/70')
                .children(
                  'هر دستهٔ هزینه فقط در یک گروه بودجه می‌تواند باشد. مبلغ پیش‌فرض ماه‌های بعد را می‌سازد؛ سهمیهٔ ماه جاری را در تب ماه تنظیم کنید.',
                ),
            ),
          actionButton(h, {
            size: 'sm',
            variant: 'outline',
            onClick: BudgetMessage.RequestedOpenCreateGroup(),
          }).children(plusIcon(h, 'size-4'), 'گروه تازه'),
        ),
      groups.length === 0
        ? EmptyState(h, {
            title: 'هنوز گروه بودجه‌ای ندارید',
            description:
              'گروهی با سهمیهٔ ماهانه بسازید و دسته‌های هزینه را به آن بدهید.',
            action: actionButton(h, {
              variant: 'outline',
              size: 'sm',
              onClick: BudgetMessage.RequestedOpenCreateGroup(),
            }).children(plusIcon(h, 'size-4'), 'ساخت اولین گروه'),
          })
        : h.ul
            .attr('aria-label', 'فهرست گروه‌های بودجه')
            .class('m-0 grid list-none gap-2 p-0')
            .children(
              groups.map(group => {
                const isArchived = group.archivedAt !== null
                const color = group.color ?? paletteColorFor(group.id)

                const memberNames = group.categoryIds.map(categoryId =>
                  categoryNameOf(categories, categoryId),
                )

                return h.li
                  .key(group.id)
                  .class('grid gap-2 rounded-xl border border-base-300 p-3')
                  .children(
                    h.div
                      .class(
                        'flex flex-wrap items-center justify-between gap-2',
                      )
                      .children(
                        h.div
                          .class('flex min-w-0 flex-wrap items-center gap-2')
                          .children(
                            h.span
                              .attr('aria-hidden', 'true')
                              .class('size-2.5 shrink-0 rounded-full')
                              .style({ backgroundColor: color }),
                            h.span
                              .class(
                                classNames(
                                  'min-w-0 truncate text-[0.86rem] font-medium',
                                  isArchived
                                    ? 'text-base-content/70'
                                    : undefined,
                                ),
                              )
                              .children(group.name),
                            h.span
                              .class('badge badge-ghost badge-sm tabular-nums')
                              .children(
                                moneyLabel(group.defaultAmount, model.digits),
                              ),
                            isArchived
                              ? h.span
                                  .class('badge badge-neutral badge-sm')
                                  .children('بایگانی‌شده')
                              : undefined,
                          ),
                        h.div.class('flex items-center gap-1').children(
                          actionButton(h, {
                            variant: 'ghost',
                            size: 'sm',
                            class: 'min-h-11',
                            onClick: BudgetMessage.RequestedOpenEditGroup({
                              groupId: group.id,
                            }),
                          }).children('ویرایش'),
                          actionButton(h, {
                            variant: 'ghost',
                            size: 'sm',
                            class: 'min-h-11',
                            disabled: Option.isSome(model.maybeBusyKey),
                            onClick: BudgetMessage.ClickedToggleGroupArchived({
                              groupId: group.id,
                              name: group.name,
                              archived: !isArchived,
                            }),
                          }).children(isArchived ? 'بازگردانی' : 'بایگانی'),
                        ),
                      ),
                    h.p
                      .class(
                        'm-0 text-[0.74rem] leading-6 text-base-content/70 break-words',
                      )
                      .children(
                        memberNames.length === 0
                          ? 'بدون دستهٔ عضو'
                          : `دسته‌ها: ${memberNames.join('، ')}`,
                      ),
                  )
              }),
            ),
    )
}

const setupTab = (
  h: Html.H<BudgetMessage>,
  model: BudgetModel,
  snapshot: SyncSnapshot,
) =>
  h.div
    .class(
      'grid grid-cols-1 items-start gap-4 xl:grid-cols-2 xl:[&>:last-child]:col-span-full',
    )
    .children(
      setupCategoriesSection(h, model, snapshot),
      setupCardsSection(h, model, snapshot),
      setupGroupsSection(h, model, snapshot),
    )

// ── Savings tab ───────────────────────────────────────────────────────────

const savingsTab = (
  h: Html.H<BudgetMessage>,
  model: BudgetModel,
  snapshot: SyncSnapshot,
) => {
  const pots = snapshot.mirror.savingsPots
  const entries = snapshot.mirror.savingsEntries

  return h.div.class('grid gap-4').children(
    h.header
      .class('flex flex-wrap items-center justify-between gap-2')
      .children(
        h.div
          .class('grid gap-1')
          .children(
            h.h2.class('m-0 text-base font-bold').children('قلک‌های پس‌انداز'),
            h.p
              .class('m-0 text-[0.82rem] leading-6 text-base-content/75')
              .children(
                'واریز و برداشت دستی ثبت کنید؛ مانده‌های بودجه هم پس از بستن ماه به این قلک‌ها می‌آیند.',
              ),
          ),
        actionButton(h, {
          size: 'sm',
          onClick: BudgetMessage.RequestedOpenCreatePot(),
        }).children(plusIcon(h, 'size-4'), 'قلک تازه'),
      ),
    pots.length === 0
      ? EmptyState(h, {
          title: 'هنوز قلک پس‌اندازی ندارید',
          description:
            'یک قلک بسازید تا بتوانید پس‌انداز کنید و ماندهٔ بودجهٔ ماه‌ها را به آن منتقل کنید.',
          icon: budgetIcon(h, 'size-6'),
          action: actionButton(h, {
            variant: 'outline',
            size: 'sm',
            onClick: BudgetMessage.RequestedOpenCreatePot(),
          }).children(plusIcon(h, 'size-4'), 'ساخت اولین قلک'),
        })
      : h.ul
          .attr('aria-label', 'قلک‌های پس‌انداز')
          .class(
            'm-0 grid list-none grid-cols-1 items-start gap-4 p-0 xl:grid-cols-2',
          )
          .children(
            pots.map(pot => {
              const isArchived = pot.archivedAt !== null
              const color = pot.color ?? paletteColorFor(pot.id)
              const balance = savingsPotBalance(pot.id, entries)

              const potEntries = entries
                .filter(entry => entry.potId === pot.id)
                .sort((left, right) => {
                  if (left.date !== right.date) {
                    return left.date < right.date ? 1 : -1
                  }

                  return left.id < right.id ? 1 : -1
                })

              return h.li
                .key(pot.id)
                .class('panel grid min-w-0 content-start gap-3 p-4 sm:p-5')
                .children(
                  h.div
                    .class('flex flex-wrap items-start justify-between gap-2')
                    .children(
                      h.div
                        .class('flex min-w-0 items-start gap-2')
                        .children(
                          h.span
                            .attr('aria-hidden', 'true')
                            .class('mt-1.5 size-3 shrink-0 rounded-full')
                            .style({ backgroundColor: color }),
                          h.div
                            .class('grid min-w-0 gap-0.5')
                            .children(
                              h.h3
                                .class(
                                  'm-0 flex flex-wrap items-center gap-2 text-[1rem] leading-7 font-semibold',
                                )
                                .children(
                                  h.span
                                    .class('break-words')
                                    .children(pot.name),
                                  isArchived
                                    ? h.span
                                        .class('badge badge-neutral badge-sm')
                                        .children('بایگانی‌شده')
                                    : undefined,
                                ),
                              h.p
                                .class(
                                  'm-0 text-[0.82rem] leading-6 text-base-content/70',
                                )
                                .children(
                                  `موجودی: ${moneyLabel(balance, model.digits)}`,
                                ),
                            ),
                        ),
                      h.div
                        .class('flex flex-wrap items-center justify-end gap-1')
                        .children(
                          isArchived
                            ? undefined
                            : actionButton(h, {
                                size: 'sm',
                                class: 'min-h-11',
                                variant: 'outline',
                                onClick:
                                  BudgetMessage.RequestedOpenSavingsEntry({
                                    potId: pot.id,
                                  }),
                              }).children('ثبت واریز / برداشت'),
                          actionButton(h, {
                            variant: 'ghost',
                            size: 'sm',
                            class: 'min-h-11',
                            onClick: BudgetMessage.RequestedOpenEditPot({
                              potId: pot.id,
                            }),
                          }).children('ویرایش'),
                          actionButton(h, {
                            variant: 'ghost',
                            size: 'sm',
                            class: 'min-h-11',
                            disabled: Option.isSome(model.maybeBusyKey),
                            onClick: BudgetMessage.ClickedTogglePotArchived({
                              potId: pot.id,
                              name: pot.name,
                              archived: !isArchived,
                            }),
                          }).children(isArchived ? 'بازگردانی' : 'بایگانی'),
                        ),
                    ),
                  potEntries.length === 0
                    ? h.p
                        .class(
                          'm-0 rounded-xl border border-dashed border-base-300 px-3 py-4 text-center text-[0.78rem] leading-6 text-base-content/70',
                        )
                        .children('هنوز تراکنشی برای این قلک ثبت نشده است.')
                    : h.ul
                        .attr('aria-label', `دفتر قلک ${pot.name}`)
                        .class('m-0 grid list-none gap-2 p-0')
                        .children(
                          potEntries.map(entry => {
                            const isDeposit = entry.kind === 'deposit'
                            const label = `${isDeposit ? '+' : '−'}${moneyLabel(entry.amount, model.digits)}`

                            return h.li
                              .key(entry.id)
                              .class(
                                'flex flex-wrap items-center justify-between gap-2 rounded-xl border border-base-300 p-2.5',
                              )
                              .children(
                                h.div
                                  .class('grid min-w-0 gap-0.5')
                                  .children(
                                    h.div
                                      .class(
                                        'flex flex-wrap items-center gap-1.5 text-[0.82rem]',
                                      )
                                      .children(
                                        h.span
                                          .class(
                                            classNames(
                                              'font-semibold tabular-nums',
                                              isDeposit
                                                ? 'text-success'
                                                : 'text-error',
                                            ),
                                          )
                                          .children(label),
                                        h.span
                                          .class('badge badge-ghost badge-sm')
                                          .children(
                                            savingsKindLabel(entry.kind),
                                          ),
                                        entry.sourceMonthKey === null
                                          ? undefined
                                          : h.span
                                              .class(
                                                'badge badge-secondary badge-sm',
                                              )
                                              .children(
                                                `از بودجهٔ ${budgetMonthTitle(entry.sourceMonthKey, model.digits)}`,
                                              ),
                                      ),
                                    h.p
                                      .class(
                                        'm-0 text-[0.72rem] leading-5 text-base-content/70',
                                      )
                                      .children(
                                        shortDate(entry.date, model.digits),
                                      ),
                                    entry.note === null
                                      ? undefined
                                      : h.p
                                          .class(
                                            'm-0 text-[0.76rem] leading-6 break-words text-base-content/70',
                                          )
                                          .children(entry.note),
                                  ),
                                entry.sourceMonthKey === null
                                  ? actionButton(h, {
                                      variant: 'ghost',
                                      size: 'sm',
                                      class: 'min-h-11 text-error',
                                      ariaLabel: `حذف ${label}`,
                                      onClick:
                                        BudgetMessage.ClickedDeleteSavingsEntry(
                                          {
                                            entryId: entry.id,
                                            label,
                                          },
                                        ),
                                    }).children('حذف')
                                  : h.span
                                      .class(
                                        'text-[0.68rem] leading-5 text-base-content/70',
                                      )
                                      .children('وابسته به تسویهٔ ماه'),
                              )
                          }),
                        ),
                )
            }),
          ),
  )
}

// ── Dialogs ───────────────────────────────────────────────────────────────

const transactionDialog = (
  h: Html.H<BudgetMessage>,
  model: BudgetModel,
  snapshot: SyncSnapshot,
) => {
  const isEditing = Option.isSome(model.maybeEditingTxId)
  const categories = snapshot.mirror.budgetCategories
  const cards = snapshot.mirror.budgetCards

  const visibleCategories = categories.filter(
    category =>
      category.archivedAt === null || category.id === model.txCategoryId,
  )

  const categoryItems = [
    { value: '', label: 'انتخاب دسته' },
    ...visibleCategories.map(category => ({
      value: category.id,
      label: `${category.name} — ${categoryKindLabel(category.kind)}`,
    })),
  ]

  const visibleCards = cards.filter(
    card => card.archivedAt === null || card.id === model.txCardId,
  )

  const cardItems = [
    { value: '', label: 'بدون کارت' },
    ...visibleCards.map(card => ({ value: card.id, label: card.name })),
  ]

  const txError = Option.getOrUndefined(model.maybeTxError)

  return Dialog(h, {
    key: 'budget-transaction-dialog',
    props: { open: model.isTxFormOpen },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () =>
        model.isSaving
          ? undefined
          : model.isCategoryFormOpen
            ? BudgetMessage.RequestedCloseCategoryForm()
            : BudgetMessage.RequestedCloseTransactionForm(),
      Settled: () => undefined,
    },
    view: dialog =>
      h.div.children(
        dialog.portal(h.div)?.children(
          dialog.backdrop(h.div.class('app-dialog-backdrop')),
          dialog.viewport(h.div.class(DIALOG_VIEWPORT_CLASS)).children(
            dialog.popup(h.div.class(DIALOG_POPUP_CLASS)).children(
              dialog
                .title(h.h2.class('m-0 text-lg font-bold'))
                .children(
                  model.isCategoryFormOpen
                    ? 'دستهٔ تازه'
                    : isEditing
                      ? 'ویرایش تراکنش'
                      : 'تراکنش تازه',
                ),
              dialog
                .description(
                  h.p.class('m-0 text-sm leading-7 text-base-content/70'),
                )
                .children(
                  model.isCategoryFormOpen
                    ? 'یک دسته برای هزینه یا درآمد بسازید. پس از ذخیره، همین دسته برای تراکنش انتخاب می‌شود.'
                    : 'مبلغ، دسته و تاریخ را وارد کنید. مبلغ به تومان و عدد صحیح است.',
                ),
              model.isCategoryFormOpen
                ? categoryForm(h, model)
                : Form(h, {
                    key: 'budget-transaction-form',
                    onEmit: {
                      Submitted: () => BudgetMessage.SubmittedTransactionForm(),
                    },
                    view: form =>
                      form.root(h.form.class('grid gap-3')).children(
                        InlineAlert(h, txError),
                        visibleCategories.length === 0
                          ? h.p
                              .class('m-0 text-sm leading-6 text-warning')
                              .children('برای ثبت تراکنش ابتدا یک دسته بسازید.')
                          : undefined,
                        budgetSelect(h, model, {
                          key: 'tx-category',
                          label: 'دسته',
                          value: model.txCategoryId,
                          items: categoryItems,
                          disabled:
                            model.isSaving || visibleCategories.length === 0,
                        }),
                        actionButton(h, {
                          variant: 'soft',
                          size: 'sm',
                          class: 'min-h-11 justify-self-start',
                          disabled: model.isSaving,
                          onClick: BudgetMessage.RequestedOpenCreateCategory(),
                        }).children(plusIcon(h, 'size-4'), 'ساخت دستهٔ تازه'),
                        textField(h, {
                          key: 'budget-tx-amount',
                          id: 'budget-tx-amount',
                          label: 'مبلغ (تومان)',
                          value: model.txAmount,
                          placeholder: 'مثلاً ۱۲۵٬۰۰۰',
                          autoComplete: 'off',
                          disabled: model.isSaving,
                          required: true,
                          invalid: txError !== undefined,
                          onUpdate: value =>
                            BudgetMessage.UpdatedTxAmount({ value }),
                        }),
                        h.div
                          .class('grid min-w-0 gap-3 sm:grid-cols-2')
                          .children(
                            budgetSelect(h, model, {
                              key: 'tx-card',
                              label: 'کارت (اختیاری)',
                              value: model.txCardId,
                              items: cardItems,
                              disabled: model.isSaving,
                            }),
                            pickerTrigger(h, {
                              id: 'budget-tx-date',
                              label: 'تاریخ',
                              placeholder: 'انتخاب تاریخ',
                              value:
                                pickerDisplayValue('date', model.txDate) ?? '',
                              disabled: model.isSaving,
                              onClick:
                                BudgetMessage.RequestedOpenTxDatePicker(),
                            }),
                          ),
                        textAreaField(h, {
                          key: 'budget-tx-note',
                          id: 'budget-tx-note',
                          label: 'یادداشت (اختیاری)',
                          value: model.txNote,
                          rows: 2,
                          disabled: model.isSaving,
                          onUpdate: value =>
                            BudgetMessage.UpdatedTxNote({ value }),
                        }),
                        h.div.class('flex justify-end gap-2').children(
                          Button(h, {
                            element: dialog.close(
                              h.button.class('btn btn-ghost'),
                            ),
                          }).children('انصراف'),
                          actionButton(h, {
                            type: 'submit',
                            loading: model.isSaving,
                            disabled:
                              model.txAmount.trim() === '' ||
                              !visibleCategories.some(
                                category => category.id === model.txCategoryId,
                              ),
                          }).children(
                            isEditing ? 'ذخیرهٔ تراکنش' : 'افزودن تراکنش',
                          ),
                        ),
                      ),
                  }),
            ),
          ),
        ),
      ),
  })
}

const transactionDeleteDialog = (
  h: Html.H<BudgetMessage>,
  model: BudgetModel,
) =>
  ConfirmDialog(h, {
    key: 'budget-tx-delete',
    props: {
      open: Option.isSome(model.maybePendingTxDelete),
      title: 'حذف تراکنش',
      body: Option.match(model.maybePendingTxDelete, {
        onNone: () => '',
        onSome: pending => `تراکنش «${pending.label}» حذف شود؟`,
      }),
      confirmLabel: 'حذف',
      cancelLabel: 'انصراف',
      danger: true,
    },
    onEmit: {
      Confirmed: () => BudgetMessage.ConfirmedDeleteTransaction(),
      Cancelled: () => BudgetMessage.RequestedCloseTxDelete(),
    },
  })

const allocationDialog = (
  h: Html.H<BudgetMessage>,
  model: BudgetModel,
  snapshot: SyncSnapshot,
  view: BudgetMonthView,
) => {
  const groupSummary = view.groups.find(
    group => group.groupId === model.allocationGroupId,
  )

  const groupRow = snapshot.mirror.budgetGroups.find(
    group => group.id === model.allocationGroupId,
  )

  const error = Option.getOrUndefined(model.maybeAllocationError)
  const defaultAmount = groupRow?.defaultAmount ?? groupSummary?.allocation ?? 0

  return Dialog(h, {
    key: 'budget-allocation-dialog',
    props: { open: model.isAllocationOpen },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => BudgetMessage.RequestedCloseAllocation(),
      Settled: () => undefined,
    },
    view: dialog =>
      h.div.children(
        dialog.portal(h.div)?.children(
          dialog.backdrop(h.div.class('app-dialog-backdrop')),
          dialog.viewport(h.div.class(DIALOG_VIEWPORT_CLASS)).children(
            dialog.popup(h.div.class(DIALOG_POPUP_CLASS)).children(
              dialog
                .title(h.h2.class('m-0 text-lg font-bold'))
                .children(
                  `سهمیهٔ ${groupSummary?.name ?? 'گروه'} در ${budgetMonthTitle(selectedMonthKeyOf(model), model.digits)}`,
                ),
              dialog
                .description(
                  h.p.class('m-0 text-sm leading-7 text-base-content/70'),
                )
                .children(
                  'این سهمیه فقط برای همین ماه است و ذخیرهٔ گروه را تغییر نمی‌دهد.',
                ),
              Form(h, {
                key: 'budget-allocation-form',
                onEmit: {
                  Submitted: () => BudgetMessage.SubmittedAllocationForm(),
                },
                view: form =>
                  form.root(h.form.class('grid gap-3')).children(
                    InlineAlert(h, error),
                    textField(h, {
                      key: 'budget-allocation-amount',
                      id: 'budget-allocation-amount',
                      label: 'سهمیهٔ این ماه (تومان)',
                      value: model.allocationValue,
                      hint: `پیش‌فرض: ${moneyLabel(defaultAmount, model.digits)}`,
                      autoComplete: 'off',
                      disabled: model.isSaving,
                      invalid: error !== undefined,
                      onUpdate: value =>
                        BudgetMessage.UpdatedAllocationAmount({ value }),
                    }),
                    groupSummary !== undefined &&
                      groupSummary.allocation !== defaultAmount
                      ? actionButton(h, {
                          variant: 'ghost',
                          size: 'sm',
                          class: 'w-fit',
                          disabled: model.isSaving,
                          onClick: BudgetMessage.ClickedResetAllocation(),
                        }).children(
                          `بازگشت به پیش‌فرض (${moneyLabel(defaultAmount, model.digits)})`,
                        )
                      : undefined,
                    h.div.class('flex justify-end gap-2').children(
                      Button(h, {
                        element: dialog.close(h.button.class('btn btn-ghost')),
                      }).children('انصراف'),
                      actionButton(h, {
                        type: 'submit',
                        loading: model.isSaving,
                        disabled: model.allocationValue.trim() === '',
                      }).children('ذخیرهٔ سهمیه'),
                    ),
                  ),
              }),
            ),
          ),
        ),
      ),
  })
}

const monthActionDialog = (h: Html.H<BudgetMessage>, model: BudgetModel) => {
  const pending = Option.getOrUndefined(model.maybePendingMonthAction)
  const monthTitle = budgetMonthTitle(selectedMonthKeyOf(model), model.digits)

  return ConfirmDialog(h, {
    key: 'budget-month-action-confirm',
    props: {
      open: pending !== undefined,
      title: pending?.action === 'reopen' ? 'بازگشایی ماه' : 'بستن ماه بودجه',
      body:
        pending?.action === 'reopen'
          ? `ماه ${monthTitle} دوباره باز شود؟ پس از بازشدن می‌توانید تراکنش‌ها و سهمیه‌ها را ویرایش کنید.`
          : `ماه ${monthTitle} بسته شود؟ پس از بستن، تراکنش‌ها و سهمیه‌ها فقط‌خواندنی می‌شوند.`,
      confirmLabel: pending?.action === 'reopen' ? 'بازگشایی' : 'بستن ماه',
      cancelLabel: 'انصراف',
    },
    onEmit: {
      Confirmed: () => BudgetMessage.ConfirmedMonthAction(),
      Cancelled: () => BudgetMessage.RequestedCloseMonthAction(),
    },
  })
}

const categoryForm = (h: Html.H<BudgetMessage>, model: BudgetModel) => {
  const isEditing = Option.isSome(model.maybeEditingCategoryId)
  const error = Option.getOrUndefined(model.maybeCategoryError)

  const kinds: ReadonlyArray<{
    readonly value: CategoryKind
    readonly label: string
  }> = [
    { value: 'expense', label: 'هزینه' },
    { value: 'income', label: 'درآمد' },
  ]

  return Form(h, {
    key: 'budget-category-form',
    onEmit: {
      Submitted: () => BudgetMessage.SubmittedCategoryForm(),
    },
    view: form =>
      form.root(h.form.class('grid gap-3')).children(
        InlineAlert(h, error),
        textField(h, {
          key: 'budget-category-name',
          id: 'budget-category-name',
          label: 'نام دسته',
          value: model.categoryName,
          placeholder: 'مثلاً خواربار',
          autoComplete: 'off',
          disabled: model.isSaving,
          required: true,
          invalid: error !== undefined,
          onUpdate: value => BudgetMessage.UpdatedCategoryName({ value }),
        }),
        RadioGroup(h, {
          key: 'budget-category-kind',
          props: {
            value: model.categoryKind,
            items: kinds.map(item => ({ value: item.value })),
            disabled: model.isSaving || isEditing,
          },
          onEmit: {
            Picked: ({ value }) => {
              const maybeKind = asCategoryKind(value)

              return Option.isNone(maybeKind)
                ? undefined
                : BudgetMessage.SelectedCategoryKind({
                    kind: maybeKind.value,
                  })
            },
          },
          view: group =>
            group
              .root(h.div.attr('aria-label', 'نوع دسته').class('segmented'))
              .children(
                kinds.map(item =>
                  group
                    .radio({
                      element: h.button.class(SEGMENTED_OPTION_CLASS),
                      value: item.value,
                    })
                    .children(item.label),
                ),
              ),
        }),
        isEditing
          ? h.p
              .class('m-0 text-[0.72rem] leading-6 text-base-content/70')
              .children('نوع دسته هنگام ویرایش ثابت می‌ماند.')
          : undefined,
        swatchField(h, {
          key: 'budget-category-color',
          title: 'رنگ',
          selected: model.categoryColor,
          disabled: model.isSaving,
          onSelect: color => BudgetMessage.SelectedCategoryColor({ color }),
        }),
        h.div.class('flex justify-end gap-2').children(
          actionButton(h, {
            variant: 'ghost',
            disabled: model.isSaving,
            onClick: BudgetMessage.RequestedCloseCategoryForm(),
          }).children(model.isTxFormOpen ? 'بازگشت به تراکنش' : 'انصراف'),
          actionButton(h, {
            type: 'submit',
            loading: model.isSaving,
            disabled: model.categoryName.trim() === '',
          }).children(isEditing ? 'ذخیرهٔ دسته' : 'افزودن دسته'),
        ),
      ),
  })
}

const categoryDialog = (h: Html.H<BudgetMessage>, model: BudgetModel) => {
  const isEditing = Option.isSome(model.maybeEditingCategoryId)

  return Dialog(h, {
    key: 'budget-category-dialog',
    props: { open: model.isCategoryFormOpen && !model.isTxFormOpen },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => BudgetMessage.RequestedCloseCategoryForm(),
      Settled: () => undefined,
    },
    view: dialog =>
      h.div.children(
        dialog
          .portal(h.div)
          ?.children(
            dialog.backdrop(h.div.class('app-dialog-backdrop')),
            dialog
              .viewport(h.div.class(DIALOG_VIEWPORT_CLASS))
              .children(
                dialog
                  .popup(h.div.class(DIALOG_POPUP_CLASS))
                  .children(
                    dialog
                      .title(h.h2.class('m-0 text-lg font-bold'))
                      .children(isEditing ? 'ویرایش دسته' : 'دستهٔ تازه'),
                    dialog
                      .description(
                        h.p.class('m-0 text-sm leading-7 text-base-content/70'),
                      )
                      .children(
                        isEditing
                          ? 'نام و رنگ دسته را تغییر دهید. نوع دسته پس از ساخت قابل تغییر نیست.'
                          : 'نوع دسته (درآمد یا هزینه) و رنگ آن را انتخاب کنید.',
                      ),
                    categoryForm(h, model),
                  ),
              ),
          ),
      ),
  })
}

const cardDialog = (h: Html.H<BudgetMessage>, model: BudgetModel) => {
  const isEditing = Option.isSome(model.maybeEditingCardId)
  const error = Option.getOrUndefined(model.maybeCardError)

  return Dialog(h, {
    key: 'budget-card-dialog',
    props: { open: model.isCardFormOpen },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => BudgetMessage.RequestedCloseCardForm(),
      Settled: () => undefined,
    },
    view: dialog =>
      h.div.children(
        dialog.portal(h.div)?.children(
          dialog.backdrop(h.div.class('app-dialog-backdrop')),
          dialog.viewport(h.div.class(DIALOG_VIEWPORT_CLASS)).children(
            dialog.popup(h.div.class(DIALOG_POPUP_CLASS)).children(
              dialog
                .title(h.h2.class('m-0 text-lg font-bold'))
                .children(isEditing ? 'ویرایش کارت' : 'کارت تازه'),
              dialog
                .description(
                  h.p.class('m-0 text-sm leading-7 text-base-content/70'),
                )
                .children(
                  'نام کارت را وارد کنید؛ کارت در تراکنش‌ها اختیاری است.',
                ),
              Form(h, {
                key: 'budget-card-form',
                onEmit: {
                  Submitted: () => BudgetMessage.SubmittedCardForm(),
                },
                view: form =>
                  form.root(h.form.class('grid gap-3')).children(
                    InlineAlert(h, error),
                    textField(h, {
                      key: 'budget-card-name',
                      id: 'budget-card-name',
                      label: 'نام کارت',
                      value: model.cardName,
                      placeholder: 'مثلاً کارت اصلی',
                      autoComplete: 'off',
                      disabled: model.isSaving,
                      required: true,
                      invalid: error !== undefined,
                      onUpdate: value =>
                        BudgetMessage.UpdatedCardName({ value }),
                    }),
                    h.div.class('flex justify-end gap-2').children(
                      Button(h, {
                        element: dialog.close(h.button.class('btn btn-ghost')),
                      }).children('انصراف'),
                      actionButton(h, {
                        type: 'submit',
                        loading: model.isSaving,
                        disabled: model.cardName.trim() === '',
                      }).children(isEditing ? 'ذخیرهٔ کارت' : 'افزودن کارت'),
                    ),
                  ),
              }),
            ),
          ),
        ),
      ),
  })
}

const groupDialog = (
  h: Html.H<BudgetMessage>,
  model: BudgetModel,
  snapshot: SyncSnapshot,
) => {
  const isEditing = Option.isSome(model.maybeEditingGroupId)
  const editingId = Option.getOrUndefined(model.maybeEditingGroupId)
  const error = Option.getOrUndefined(model.maybeGroupError)

  const categories = snapshot.mirror.budgetCategories
    .filter(
      category =>
        category.kind === 'expense' &&
        (category.archivedAt === null ||
          model.groupCategoryIds.includes(category.id)),
    )
    .sort((left, right) => left.name.localeCompare(right.name, 'fa'))

  return Dialog(h, {
    key: 'budget-group-dialog',
    props: { open: model.isGroupFormOpen },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => BudgetMessage.RequestedCloseGroupForm(),
      Settled: () => undefined,
    },
    view: dialog =>
      h.div.children(
        dialog.portal(h.div)?.children(
          dialog.backdrop(h.div.class('app-dialog-backdrop')),
          dialog.viewport(h.div.class(DIALOG_VIEWPORT_CLASS)).children(
            dialog.popup(h.div.class(DIALOG_POPUP_CLASS)).children(
              dialog
                .title(h.h2.class('m-0 text-lg font-bold'))
                .children(isEditing ? 'ویرایش گروه بودجه' : 'گروه بودجهٔ تازه'),
              dialog
                .description(
                  h.p.class('m-0 text-sm leading-7 text-base-content/70'),
                )
                .children(
                  'نام، سهمیهٔ پیش‌فرض ماهانه و دسته‌های هزینهٔ عضو گروه را مشخص کنید.',
                ),
              Form(h, {
                key: 'budget-group-form',
                onEmit: {
                  Submitted: () => BudgetMessage.SubmittedGroupForm(),
                },
                view: form =>
                  form.root(h.form.class('grid gap-3')).children(
                    InlineAlert(h, error),
                    textField(h, {
                      key: 'budget-group-name',
                      id: 'budget-group-name',
                      label: 'نام گروه',
                      value: model.groupName,
                      placeholder: 'مثلاً خرج خانه',
                      autoComplete: 'off',
                      disabled: model.isSaving,
                      required: true,
                      invalid: error !== undefined,
                      onUpdate: value =>
                        BudgetMessage.UpdatedGroupName({ value }),
                    }),
                    textField(h, {
                      key: 'budget-group-default',
                      id: 'budget-group-default',
                      label: 'سهمیهٔ پیش‌فرض ماهانه (تومان)',
                      value: model.groupDefaultAmount,
                      placeholder: 'مثلاً ۱۵٬۰۰۰٬۰۰۰',
                      hint: 'مبلغ پیش‌فرض به ماه‌های بعد منتقل می‌شود؛ سهمیهٔ ماه جاری را از تب ماه تغییر دهید.',
                      autoComplete: 'off',
                      disabled: model.isSaving,
                      required: true,
                      invalid: error !== undefined,
                      onUpdate: value =>
                        BudgetMessage.UpdatedGroupDefaultAmount({ value }),
                    }),
                    swatchField(h, {
                      key: 'budget-group-color',
                      title: 'رنگ گروه',
                      selected: model.groupColor,
                      disabled: model.isSaving,
                      onSelect: color =>
                        BudgetMessage.SelectedGroupColor({ color }),
                    }),
                    h.fieldset.class('m-0 grid gap-2 border-0 p-0').children(
                      h.legend
                        .class('p-0 text-sm font-medium text-base-content/70')
                        .children('دسته‌های هزینهٔ عضو'),
                      categories.length === 0
                        ? h.p
                            .class(
                              'm-0 text-[0.76rem] leading-6 text-base-content/70',
                            )
                            .children('هنوز دستهٔ هزینه‌ای نساخته‌اید.')
                        : h.div.class('grid gap-1.5').children(
                            categories.map(category => {
                              const selected = model.groupCategoryIds.includes(
                                category.id,
                              )

                              const otherGroup =
                                snapshot.mirror.budgetGroups.find(
                                  group =>
                                    group.id !== editingId &&
                                    group.categoryIds.includes(category.id),
                                )

                              return Checkbox(h, {
                                key: `budget-group-category-${category.id}`,
                                props: {
                                  checked: selected,
                                  disabled: model.isSaving,
                                },
                                onEmit: {
                                  Toggled: ({ checked }) =>
                                    BudgetMessage.ToggledGroupCategory({
                                      categoryId: category.id,
                                      selected: checked,
                                    }),
                                },
                                view: checkbox =>
                                  h.label
                                    .class(
                                      'flex cursor-pointer items-center gap-2 rounded-lg border border-base-300 px-2.5 py-2 text-[0.84rem]',
                                    )
                                    .children(
                                      checkbox
                                        .root(
                                          h.button.class(
                                            'relative grid size-5 flex-none place-items-center rounded-md border border-base-300 bg-base-100 p-0 text-transparent transition-colors aria-checked:border-primary aria-checked:bg-primary aria-checked:text-primary-content',
                                          ),
                                        )
                                        .children(
                                          checkbox
                                            .indicator(h.span)
                                            .children(checkIcon(h, 'size-3')),
                                        ),
                                      h.span
                                        .class('min-w-0 flex-1 break-words')
                                        .children(category.name),
                                      selected && otherGroup !== undefined
                                        ? h.span
                                            .class(
                                              'badge badge-warning badge-sm',
                                            )
                                            .children(
                                              `از «${otherGroup.name}» جدا می‌شود`,
                                            )
                                        : undefined,
                                    ),
                              })
                            }),
                          ),
                      h.p
                        .class(
                          'm-0 text-[0.7rem] leading-6 text-base-content/70',
                        )
                        .children(
                          'اگر دسته‌ای در گروه دیگری باشد، با ذخیره از آن گروه جدا و به این گروه منتقل می‌شود.',
                        ),
                    ),
                    h.div.class('flex justify-end gap-2').children(
                      Button(h, {
                        element: dialog.close(h.button.class('btn btn-ghost')),
                      }).children('انصراف'),
                      actionButton(h, {
                        type: 'submit',
                        loading: model.isSaving,
                        disabled:
                          model.groupName.trim() === '' ||
                          model.groupDefaultAmount.trim() === '',
                      }).children(isEditing ? 'ذخیرهٔ گروه' : 'افزودن گروه'),
                    ),
                  ),
              }),
            ),
          ),
        ),
      ),
  })
}

const potDialog = (h: Html.H<BudgetMessage>, model: BudgetModel) => {
  const isEditing = Option.isSome(model.maybeEditingPotId)
  const error = Option.getOrUndefined(model.maybePotError)

  return Dialog(h, {
    key: 'budget-pot-dialog',
    props: { open: model.isPotFormOpen },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => BudgetMessage.RequestedClosePotForm(),
      Settled: () => undefined,
    },
    view: dialog =>
      h.div.children(
        dialog.portal(h.div)?.children(
          dialog.backdrop(h.div.class('app-dialog-backdrop')),
          dialog.viewport(h.div.class(DIALOG_VIEWPORT_CLASS)).children(
            dialog.popup(h.div.class(DIALOG_POPUP_CLASS)).children(
              dialog
                .title(h.h2.class('m-0 text-lg font-bold'))
                .children(isEditing ? 'ویرایش قلک' : 'قلک تازه'),
              dialog
                .description(
                  h.p.class('m-0 text-sm leading-7 text-base-content/70'),
                )
                .children('نام و رنگ قلک پس‌انداز را وارد کنید.'),
              Form(h, {
                key: 'budget-pot-form',
                onEmit: {
                  Submitted: () => BudgetMessage.SubmittedPotForm(),
                },
                view: form =>
                  form.root(h.form.class('grid gap-3')).children(
                    InlineAlert(h, error),
                    textField(h, {
                      key: 'budget-pot-name',
                      id: 'budget-pot-name',
                      label: 'نام قلک',
                      value: model.potName,
                      placeholder: 'مثلاً پس‌انداز سفر',
                      autoComplete: 'off',
                      disabled: model.isSaving,
                      required: true,
                      invalid: error !== undefined,
                      onUpdate: value =>
                        BudgetMessage.UpdatedPotName({ value }),
                    }),
                    swatchField(h, {
                      key: 'budget-pot-color',
                      title: 'رنگ',
                      selected: model.potColor,
                      disabled: model.isSaving,
                      onSelect: color =>
                        BudgetMessage.SelectedPotColor({ color }),
                    }),
                    h.div.class('flex justify-end gap-2').children(
                      Button(h, {
                        element: dialog.close(h.button.class('btn btn-ghost')),
                      }).children('انصراف'),
                      actionButton(h, {
                        type: 'submit',
                        loading: model.isSaving,
                        disabled: model.potName.trim() === '',
                      }).children(isEditing ? 'ذخیرهٔ قلک' : 'افزودن قلک'),
                    ),
                  ),
              }),
            ),
          ),
        ),
      ),
  })
}

const savingsEntryDialog = (
  h: Html.H<BudgetMessage>,
  model: BudgetModel,
  snapshot: SyncSnapshot,
) => {
  const error = Option.getOrUndefined(model.maybeSavingsEntryError)
  const activePots = activePotsOf(snapshot.mirror.savingsPots)

  const potItems = activePots.map(pot => ({
    value: pot.id,
    label: pot.name,
  }))

  const selectedBalance = savingsPotBalance(
    model.savingsEntryPotId,
    snapshot.mirror.savingsEntries,
  )

  const kinds: ReadonlyArray<{
    readonly value: SavingsKind
    readonly label: string
  }> = [
    { value: 'deposit', label: 'واریز' },
    { value: 'withdrawal', label: 'برداشت' },
  ]

  return Dialog(h, {
    key: 'budget-savings-entry-dialog',
    props: { open: model.isSavingsEntryFormOpen },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => BudgetMessage.RequestedCloseSavingsEntryForm(),
      Settled: () => undefined,
    },
    view: dialog =>
      h.div.children(
        dialog.portal(h.div)?.children(
          dialog.backdrop(h.div.class('app-dialog-backdrop')),
          dialog.viewport(h.div.class(DIALOG_VIEWPORT_CLASS)).children(
            dialog.popup(h.div.class(DIALOG_POPUP_CLASS)).children(
              dialog
                .title(h.h2.class('m-0 text-lg font-bold'))
                .children('ثبت واریز / برداشت'),
              dialog
                .description(
                  h.p.class('m-0 text-sm leading-7 text-base-content/70'),
                )
                .children(
                  'مبلغ، نوع و تاریخ را وارد کنید؛ برداشت بیشتر از موجودی قلک مجاز نیست.',
                ),
              Form(h, {
                key: 'budget-savings-entry-form',
                onEmit: {
                  Submitted: () => BudgetMessage.SubmittedSavingsEntryForm(),
                },
                view: form =>
                  form.root(h.form.class('grid gap-3')).children(
                    InlineAlert(h, error),
                    budgetSelect(h, model, {
                      key: 'savings-pot',
                      label: 'قلک',
                      value: model.savingsEntryPotId,
                      items: potItems,
                      placeholder: 'انتخاب قلک',
                      disabled: model.isSaving || activePots.length === 0,
                    }),
                    h.p
                      .class(
                        'm-0 text-[0.72rem] leading-6 text-base-content/70',
                      )
                      .children(
                        `موجودی فعلی قلک: ${moneyLabel(selectedBalance, model.digits)}`,
                      ),
                    RadioGroup(h, {
                      key: 'budget-savings-kind',
                      props: {
                        value: model.savingsEntryKind,
                        items: kinds.map(item => ({ value: item.value })),
                        disabled: model.isSaving,
                      },
                      onEmit: {
                        Picked: ({ value }) => {
                          const maybeKind = asSavingsKind(value)

                          return Option.isNone(maybeKind)
                            ? undefined
                            : BudgetMessage.SelectedSavingsKind({
                                kind: maybeKind.value,
                              })
                        },
                      },
                      view: group =>
                        group
                          .root(
                            h.div
                              .attr('aria-label', 'نوع واریز یا برداشت')
                              .class('segmented'),
                          )
                          .children(
                            kinds.map(item =>
                              group
                                .radio({
                                  element: h.button.class(
                                    SEGMENTED_OPTION_CLASS,
                                  ),
                                  value: item.value,
                                })
                                .children(item.label),
                            ),
                          ),
                    }),
                    textField(h, {
                      key: 'budget-savings-amount',
                      id: 'budget-savings-amount',
                      label: 'مبلغ (تومان)',
                      value: model.savingsEntryAmount,
                      placeholder: 'مثلاً ۵۰۰٬۰۰۰',
                      autoComplete: 'off',
                      disabled: model.isSaving,
                      required: true,
                      invalid: error !== undefined,
                      onUpdate: value =>
                        BudgetMessage.UpdatedSavingsAmount({ value }),
                    }),
                    pickerTrigger(h, {
                      id: 'budget-savings-date',
                      label: 'تاریخ',
                      placeholder: 'انتخاب تاریخ',
                      value:
                        pickerDisplayValue('date', model.savingsEntryDate) ??
                        '',
                      disabled: model.isSaving,
                      onClick: BudgetMessage.RequestedOpenSavingsDatePicker(),
                    }),
                    textAreaField(h, {
                      key: 'budget-savings-note',
                      id: 'budget-savings-note',
                      label: 'یادداشت (اختیاری)',
                      value: model.savingsEntryNote,
                      rows: 2,
                      disabled: model.isSaving,
                      onUpdate: value =>
                        BudgetMessage.UpdatedSavingsNote({ value }),
                    }),
                    h.div.class('flex justify-end gap-2').children(
                      Button(h, {
                        element: dialog.close(h.button.class('btn btn-ghost')),
                      }).children('انصراف'),
                      actionButton(h, {
                        type: 'submit',
                        loading: model.isSaving,
                        disabled:
                          model.savingsEntryAmount.trim() === '' ||
                          model.savingsEntryPotId === '',
                      }).children('ثبت تراکنش پس‌انداز'),
                    ),
                  ),
              }),
            ),
          ),
        ),
      ),
  })
}

const savingsDeleteDialog = (h: Html.H<BudgetMessage>, model: BudgetModel) =>
  ConfirmDialog(h, {
    key: 'budget-savings-delete',
    props: {
      open: Option.isSome(model.maybePendingSavingsDelete),
      title: 'حذف تراکنش پس‌انداز',
      body: Option.match(model.maybePendingSavingsDelete, {
        onNone: () => '',
        onSome: pending => `تراکنش «${pending.label}» از قلک حذف شود؟`,
      }),
      confirmLabel: 'حذف',
      cancelLabel: 'انصراف',
      danger: true,
    },
    onEmit: {
      Confirmed: () => BudgetMessage.ConfirmedDeleteSavingsEntry(),
      Cancelled: () => BudgetMessage.RequestedCloseSavingsDelete(),
    },
  })

const transactionDatePicker = (h: Html.H<BudgetMessage>, model: BudgetModel) =>
  JalaliPicker(h, {
    key: 'budget-tx-date-picker',
    props: {
      open: model.isTxDatePickerOpen,
      mode: 'date',
      value: model.txDate,
      today: todayOf(model),
      title: 'تاریخ تراکنش',
    },
    onEmit: {
      PickedValue: ({ value }) => BudgetMessage.PickedTxDate({ value }),
      ClearedValue: () => BudgetMessage.PickedTxDate({ value: '' }),
      RequestedClose: () => BudgetMessage.RequestedCloseTxDatePicker(),
    },
  })

const savingsDatePicker = (h: Html.H<BudgetMessage>, model: BudgetModel) =>
  JalaliPicker(h, {
    key: 'budget-savings-date-picker',
    props: {
      open: model.isSavingsDatePickerOpen,
      mode: 'date',
      value: model.savingsEntryDate,
      today: todayOf(model),
      title: 'تاریخ تراکنش پس‌انداز',
    },
    onEmit: {
      PickedValue: ({ value }) => BudgetMessage.PickedSavingsDate({ value }),
      ClearedValue: () => BudgetMessage.PickedSavingsDate({ value: '' }),
      RequestedClose: () => BudgetMessage.RequestedCloseSavingsDatePicker(),
    },
  })

// ── Page view ─────────────────────────────────────────────────────────────

const tabsView = (h: Html.H<BudgetMessage>, model: BudgetModel) =>
  h.div
    .attr('role', 'group')
    .attr('aria-label', 'بخش‌های بودجه')
    .class(
      'flex min-w-0 flex-wrap items-center gap-1 border-b border-base-300 sm:gap-4',
    )
    .children(
      TAB_ITEMS.map(item =>
        actionButton(h, {
          variant: 'ghost',
          size: 'sm',
          class:
            'min-h-11 min-w-0 flex-1 basis-16 rounded-none border-x-0 border-t-0 border-b-2 border-transparent px-1 text-[0.83rem] font-medium text-base-content/75 aria-pressed:border-primary aria-pressed:font-bold aria-pressed:text-primary sm:flex-none sm:px-4 sm:text-sm',
          onClick: BudgetMessage.SelectedTab({ tab: item.value }),
        })
          .attr(
            'aria-pressed',
            model.activeTab === item.value ? 'true' : 'false',
          )
          .children(item.label),
      ),
    )

const pageSummary = (snapshot: SyncSnapshot, digits: Digits): string => {
  const categories = snapshot.mirror.budgetCategories.length
  const groups = snapshot.mirror.budgetGroups.length

  if (categories === 0 && groups === 0) {
    return 'درآمد، هزینه و بودجهٔ ماهانهٔ خانه'
  }

  return `${localizeDigits(groups, digits)} گروه بودجه · ${localizeDigits(categories, digits)} دسته`
}

const budgetPageView = (
  h: Html.H<BudgetMessage>,
  model: BudgetModel,
  snapshot: SyncSnapshot,
) => {
  const selectedMonthKey = selectedMonthKeyOf(model)

  const view = buildBudgetMonthView(
    monthViewInputOf(snapshot.mirror, selectedMonthKey, model.weekStart),
  )

  const isClosed = view.status === 'closed'
  const isBusy = Option.isSome(model.maybeBusyKey)

  return h.div
    .class('page-wrap grid max-w-6xl grid-cols-1 gap-4 sm:gap-5')
    .children(
      PageHeader(h, {
        title: 'بودجه',
        subtitle: pageSummary(snapshot, model.digits),
        actions: actionButton(h, {
          disabled: isClosed || isBusy,
          onClick: BudgetMessage.RequestedOpenCreateTransaction(),
        }).children(plusIcon(h, 'size-4'), 'تراکنش تازه'),
      }),
      tabsView(h, model),
      h.p
        .attr('role', 'status')
        .class('m-0 min-h-6 text-xs leading-6 text-warning')
        .children(
          h.span
            .key(snapshot.isOnline ? 'online' : 'offline')
            .children(
              !snapshot.isOnline
                ? 'آفلاین — نمایش از حافظهٔ محلی'
                : snapshot.pending > 0
                  ? `${localizeDigits(snapshot.pending, model.digits)} تغییر در انتظار همگام‌سازی`
                  : '',
            ),
        ),
      InlineAlert(h, Option.getOrUndefined(model.maybePageError)),
      Match.value(model.activeTab).pipe(
        Match.when('month', () => monthTab(h, model, snapshot, view)),
        Match.when('transactions', () =>
          TransactionsList(h, model, snapshot, view),
        ),
        Match.when('setup', () => setupTab(h, model, snapshot)),
        Match.when('savings', () => savingsTab(h, model, snapshot)),
        Match.exhaustive,
      ),
      transactionDialog(h, model, snapshot),
      transactionDeleteDialog(h, model),
      allocationDialog(h, model, snapshot, view),
      monthActionDialog(h, model),
      categoryDialog(h, model),
      cardDialog(h, model),
      groupDialog(h, model, snapshot),
      potDialog(h, model),
      savingsEntryDialog(h, model, snapshot),
      savingsDeleteDialog(h, model),
      transactionDatePicker(h, model),
      savingsDatePicker(h, model),
      h.p
        .attr('role', 'status')
        .attr('aria-live', 'polite')
        .class('sr-only')
        .children(model.announcement),
    )
}

// ── Component ─────────────────────────────────────────────────────────────

const BudgetProps = Schema.Struct({
  preferences: Preferences,
})

const BudgetPageDef = Html.component({
  name: 'BudgetPage',
  props: BudgetProps,
  model: BudgetModel,
  message: BudgetMessage,
  queries: {
    mirror: { query: MirrorQuery, args: () => ({}) },
  },
})

const budgetClock = Subscription.make(
  'budget-clock',
  clockEvents(now => BudgetMessage.TickedClock({ now })),
)

const emptyTransactionForm = () => ({
  maybeEditingTxId: Option.none<string>(),
  txAmount: '',
  txCategoryId: '',
  txCardId: '',
  txDate: '',
  txNote: '',
  isTxDatePickerOpen: false,
  maybeTxError: Option.none<string>(),
})

const emptyCategoryForm = (color: string) => ({
  maybeEditingCategoryId: Option.none<string>(),
  categoryName: '',
  categoryKind: 'expense' as const,
  categoryColor: color,
  maybeCategoryError: Option.none<string>(),
})

const emptyCardForm = () => ({
  maybeEditingCardId: Option.none<string>(),
  cardName: '',
  maybeCardError: Option.none<string>(),
})

const emptyGroupForm = (color: string) => {
  const groupCategoryIds: Array<string> = []

  return {
    maybeEditingGroupId: Option.none<string>(),
    groupName: '',
    groupColor: color,
    groupDefaultAmount: '',
    groupCategoryIds,
    maybeGroupError: Option.none<string>(),
  }
}

const emptyPotForm = (color: string) => ({
  maybeEditingPotId: Option.none<string>(),
  potName: '',
  potColor: color,
  maybePotError: Option.none<string>(),
})

const emptySavingsEntryForm = (potId: string) => ({
  savingsEntryPotId: potId,
  savingsEntryKind: 'deposit' as const,
  savingsEntryAmount: '',
  savingsEntryDate: '',
  savingsEntryNote: '',
  isSavingsDatePickerOpen: false,
  maybeSavingsEntryError: Option.none<string>(),
})

const emptyAllocationForm = () => ({
  allocationGroupId: '',
  allocationValue: '',
  maybeAllocationError: Option.none<string>(),
})

export const BudgetPageNoDeps = BudgetPageDef.make({
  init: $ => {
    const timeZone = resolveTimeZone($.props.preferences.timeZone)

    return {
      now: 0,
      timeZone,
      digits: $.props.preferences.digits,
      weekStart: $.props.preferences.weekStart,
      activeTab: 'month',
      isReviewingMonth: false,
      selectedMonthKey: '',
      openSelectKey: Option.none<string>(),
      announcement: '',
      maybePageError: Option.none<string>(),
      maybeBusyKey: Option.none<string>(),
      isSaving: false,

      isTxFormOpen: false,
      ...emptyTransactionForm(),
      maybePendingTxDelete: Option.none(),
      txFilterKind: 'all',
      txFilterCategoryId: '',
      txFilterGroupId: '',
      txFilterCardId: '',

      isAllocationOpen: false,
      ...emptyAllocationForm(),

      leftoverPots: [],
      bulkPotId: '',
      maybePendingMonthAction: Option.none(),

      isCategoryFormOpen: false,
      ...emptyCategoryForm(DEFAULT_BUDGET_COLOR),
      isCardFormOpen: false,
      ...emptyCardForm(),
      isGroupFormOpen: false,
      ...emptyGroupForm(DEFAULT_GROUP_COLOR),
      isPotFormOpen: false,
      ...emptyPotForm(DEFAULT_POT_COLOR),
      isSavingsEntryFormOpen: false,
      ...emptySavingsEntryForm(''),
      maybePendingSavingsDelete: Option.none(),
    }
  },

  update: {
    TickedClock: ($, { now }) => {
      if ($.model.now === 0) {
        const monthKey = currentBudgetMonthKey(now, $.model.timeZone)

        return $.evolve({
          now,
          selectedMonthKey:
            $.model.selectedMonthKey === ''
              ? monthKey
              : $.model.selectedMonthKey,
        })
      }

      return $.evolve({ now })
    },

    SelectedTab: ($, { tab }) =>
      $.evolve({ activeTab: tab, isReviewingMonth: false }),

    RequestedUnresolvedTransactions: $ =>
      $.evolve({
        activeTab: 'transactions',
        isReviewingMonth: false,
        txFilterKind: 'unresolved',
        txFilterCategoryId: '',
        txFilterGroupId: '',
        txFilterCardId: '',
      }),

    ToggledMonthReview: $ =>
      $.evolve({ isReviewingMonth: !$.model.isReviewingMonth }),

    PressedPreviousMonth: $ => {
      const selected = selectedMonthKeyOf($.model)

      return $.evolve({
        isReviewingMonth: false,
        selectedMonthKey: shiftBudgetMonthKey(selected, -1),
      })
    },

    PressedNextMonth: $ => {
      const selected = selectedMonthKeyOf($.model)
      const current = currentBudgetMonthKey($.model.now, $.model.timeZone)

      if (selected >= current) {
        return $.model
      }

      const next = shiftBudgetMonthKey(selected, 1)

      return $.evolve({
        isReviewingMonth: false,
        selectedMonthKey: next > current ? current : next,
      })
    },

    RequestedOpenSelect: ($, { key }) =>
      $.evolve({ openSelectKey: Option.some(key) }),

    RequestedCloseSelect: ($, { key }) =>
      Option.contains($.model.openSelectKey, key)
        ? $.evolve({ openSelectKey: Option.none() })
        : $.model,

    PickedSelect: ($, { key, value }) => {
      if (key === 'filter-kind') {
        const maybeKind = asTransactionFilterKind(value)

        return Option.isNone(maybeKind)
          ? $.evolve({ openSelectKey: Option.none() })
          : $.evolve({
              txFilterKind: maybeKind.value,
              openSelectKey: Option.none(),
            })
      }

      if (key === 'filter-category') {
        return $.evolve({
          txFilterCategoryId: value,
          openSelectKey: Option.none(),
        })
      }

      if (key === 'filter-group') {
        return $.evolve({
          txFilterGroupId: value,
          openSelectKey: Option.none(),
        })
      }

      if (key === 'filter-card') {
        return $.evolve({
          txFilterCardId: value,
          openSelectKey: Option.none(),
        })
      }

      if (key === 'tx-category') {
        return $.evolve({
          txCategoryId: value,
          openSelectKey: Option.none(),
        })
      }

      if (key === 'tx-card') {
        return $.evolve({
          txCardId: value,
          openSelectKey: Option.none(),
        })
      }

      if (key === 'bulk-pot') {
        return $.evolve({
          bulkPotId: value,
          openSelectKey: Option.none(),
        })
      }

      if (key === 'savings-pot') {
        return $.evolve({
          savingsEntryPotId: value,
          openSelectKey: Option.none(),
        })
      }

      if (key.startsWith('leftover-pot:')) {
        const groupId = key.slice('leftover-pot:'.length)

        const rest = $.model.leftoverPots.filter(
          entry => entry.groupId !== groupId,
        )

        return $.evolve({
          leftoverPots: [...rest, { groupId, potId: value }],
          openSelectKey: Option.none(),
        })
      }

      return $.evolve({ openSelectKey: Option.none() })
    },

    RequestedOpenCreateTransaction: $ => {
      if (!AsyncResult.isSuccess($.queries.mirror)) {
        return $.model
      }

      const snapshot = $.queries.mirror.value
      const selected = selectedMonthKeyOf($.model)

      if (isMonthClosedIn(snapshot, selected)) {
        return $.evolve({
          maybePageError: Option.some(
            'این ماه بسته است؛ برای افزودن تراکنش ابتدا آن را بازگشایی کنید.',
          ),
        })
      }

      return $.evolve({
        ...emptyTransactionForm(),
        ...emptyCategoryForm(DEFAULT_BUDGET_COLOR),
        isCategoryFormOpen: !snapshot.mirror.budgetCategories.some(
          category => category.archivedAt === null,
        ),
        txDate: todayOf($.model),
        isTxFormOpen: true,
        isSaving: false,
        maybePageError: Option.none(),
      })
    },

    RequestedOpenEditTransaction: ($, { transactionId }) => {
      if (!AsyncResult.isSuccess($.queries.mirror)) {
        return $.model
      }

      const snapshot = $.queries.mirror.value

      if (isMonthClosedIn(snapshot, selectedMonthKeyOf($.model))) {
        return $.model
      }

      return Option.match(
        Array.findFirst(
          snapshot.mirror.budgetTransactions,
          transaction => transaction.id === transactionId,
        ),
        {
          onNone: () => $.model,
          onSome: transaction =>
            $.evolve({
              ...emptyTransactionForm(),
              maybeEditingTxId: Option.some(transaction.id),
              txAmount: String(transaction.amount),
              txCategoryId: transaction.categoryId,
              txCardId: transaction.cardId ?? '',
              txDate: transaction.date,
              txNote: transaction.note ?? '',
              isTxFormOpen: true,
              isSaving: false,
              maybePageError: Option.none(),
            }),
        },
      )
    },

    RequestedCloseTransactionForm: $ =>
      $.evolve({
        ...emptyTransactionForm(),
        isTxFormOpen: false,
        isSaving: false,
      }),

    UpdatedTxAmount: ($, { value }) => $.evolve({ txAmount: value }),

    UpdatedTxNote: ($, { value }) => $.evolve({ txNote: value }),

    RequestedOpenTxDatePicker: $ => $.evolve({ isTxDatePickerOpen: true }),

    RequestedCloseTxDatePicker: $ => $.evolve({ isTxDatePickerOpen: false }),

    PickedTxDate: ($, { value }) =>
      $.evolve({ txDate: value, isTxDatePickerOpen: false }),

    SubmittedTransactionForm: $ => {
      if ($.model.isSaving) {
        return $.model
      }

      const amount = parseTomanInput($.model.txAmount)

      if (amount === null || amount <= 0) {
        return $.evolve({
          maybeTxError: Option.some(
            'مبلغ باید عددی صحیح و بزرگ‌تر از صفر باشد.',
          ),
        })
      }

      if ($.model.txCategoryId === '') {
        return $.evolve({
          maybeTxError: Option.some('دستهٔ تراکنش را انتخاب کنید.'),
        })
      }

      const today = todayOf($.model)

      if ($.model.txDate === '') {
        return $.evolve({
          maybeTxError: Option.some('تاریخ تراکنش را انتخاب کنید.'),
        })
      }

      if ($.model.txDate > today) {
        return $.evolve({
          maybeTxError: Option.some('تاریخ نمی‌تواند در آینده باشد.'),
        })
      }

      return $.evolve({
        isSaving: true,
        maybeTxError: Option.none(),
        maybePageError: Option.none(),
      }).run(
        SaveTransaction.make({
          maybeId: $.model.maybeEditingTxId,
          amount,
          categoryId: $.model.txCategoryId,
          cardId: $.model.txCardId,
          date: $.model.txDate,
          note: $.model.txNote,
        }),
      )
    },

    CompletedSaveTransaction: $ =>
      $.evolve({
        ...emptyTransactionForm(),
        isTxFormOpen: false,
        isSaving: false,
        announcement: 'تراکنش ذخیره شد',
      }),

    FailedSaveTransaction: ($, { message }) =>
      $.evolve({
        isSaving: false,
        maybeTxError: Option.some(message),
      }),

    ClickedDeleteTransaction: ($, { transactionId, label }) => {
      if (!AsyncResult.isSuccess($.queries.mirror)) {
        return $.model
      }

      const snapshot = $.queries.mirror.value

      if (isMonthClosedIn(snapshot, selectedMonthKeyOf($.model))) {
        return $.model
      }

      return $.evolve({
        maybePendingTxDelete: Option.some({ transactionId, label }),
      })
    },

    RequestedCloseTxDelete: $ =>
      $.evolve({ maybePendingTxDelete: Option.none() }),

    ConfirmedDeleteTransaction: $ =>
      Option.match($.model.maybePendingTxDelete, {
        onNone: () => $.model,
        onSome: pending =>
          $.evolve({
            maybePendingTxDelete: Option.none(),
            maybePageError: Option.none(),
          }).run(
            DeleteTransaction.make({
              transactionId: pending.transactionId,
            }),
          ),
      }),

    CompletedDeleteTransaction: $ =>
      $.evolve({ announcement: 'تراکنش حذف شد' }),

    FailedDeleteTransaction: ($, { message }) =>
      $.evolve({ maybePageError: Option.some(message) }),

    RequestedOpenAllocation: ($, { groupId }) => {
      if (!AsyncResult.isSuccess($.queries.mirror)) {
        return $.model
      }

      const snapshot = $.queries.mirror.value
      const selected = selectedMonthKeyOf($.model)

      if (isMonthClosedIn(snapshot, selected)) {
        return $.model
      }

      const view = buildBudgetMonthView(
        monthViewInputOf(snapshot.mirror, selected, $.model.weekStart),
      )

      const group = view.groups.find(entry => entry.groupId === groupId)

      if (group === undefined) {
        return $.model
      }

      return $.evolve({
        allocationGroupId: groupId,
        allocationValue: String(group.allocation),
        maybeAllocationError: Option.none(),
        isAllocationOpen: true,
        isSaving: false,
      })
    },

    RequestedCloseAllocation: $ =>
      $.evolve({
        ...emptyAllocationForm(),
        isAllocationOpen: false,
        isSaving: false,
      }),

    UpdatedAllocationAmount: ($, { value }) =>
      $.evolve({ allocationValue: value }),

    SubmittedAllocationForm: $ => {
      if ($.model.isSaving) {
        return $.model
      }

      if (!AsyncResult.isSuccess($.queries.mirror)) {
        return $.model
      }

      const snapshot = $.queries.mirror.value
      const selected = selectedMonthKeyOf($.model)

      if (isMonthClosedIn(snapshot, selected)) {
        return $.evolve({
          maybeAllocationError: Option.some(
            'این ماه بسته است؛ سهمیه قابل تغییر نیست.',
          ),
        })
      }

      const allocation = parseTomanInput($.model.allocationValue)

      if (allocation === null) {
        return $.evolve({
          maybeAllocationError: Option.some('سهمیه باید عدد صحیح نامنفی باشد.'),
        })
      }

      return $.evolve({
        isSaving: true,
        maybeAllocationError: Option.none(),
      }).run(
        SetMonthAllocation.make({
          monthKey: selected,
          groupId: $.model.allocationGroupId,
          allocation,
        }),
      )
    },

    ClickedResetAllocation: $ => {
      if ($.model.isSaving) {
        return $.model
      }

      return $.evolve({
        isSaving: true,
        maybeAllocationError: Option.none(),
      }).run(
        ResetMonthAllocation.make({
          monthKey: selectedMonthKeyOf($.model),
          groupId: $.model.allocationGroupId,
        }),
      )
    },

    CompletedSetAllocation: ($, { groupName }) =>
      $.evolve({
        ...emptyAllocationForm(),
        isAllocationOpen: false,
        isSaving: false,
        announcement: `سهمیهٔ ${groupName} ذخیره شد`,
      }),

    FailedSetAllocation: ($, { message }) =>
      $.evolve({
        isSaving: false,
        maybeAllocationError: Option.some(message),
      }),

    CompletedResetAllocation: ($, { groupName }) =>
      $.evolve({
        ...emptyAllocationForm(),
        isAllocationOpen: false,
        isSaving: false,
        announcement: `سهمیهٔ ${groupName} به پیش‌فرض برگشت`,
      }),

    FailedResetAllocation: ($, { message }) =>
      $.evolve({
        isSaving: false,
        maybeAllocationError: Option.some(message),
      }),

    ClickedMoveLeftover: ($, { groupId, potId }) => {
      if (Option.isSome($.model.maybeBusyKey)) {
        return $.model
      }

      if (!AsyncResult.isSuccess($.queries.mirror)) {
        return $.model
      }

      const snapshot = $.queries.mirror.value

      if (!snapshot.isOnline) {
        return $.evolve({
          maybePageError: Option.some(OFFLINE_SETTLEMENT_MESSAGE),
        })
      }

      const selected = selectedMonthKeyOf($.model)

      const view = buildBudgetMonthView(
        monthViewInputOf(snapshot.mirror, selected, $.model.weekStart),
      )

      if (view.status === 'closed') {
        return $.evolve({
          maybePageError: Option.some('این ماه بسته است.'),
        })
      }

      const group = view.groups.find(entry => entry.groupId === groupId)

      if (group === undefined) {
        return $.model
      }

      if (group.remaining > 0 && potId === '') {
        return $.evolve({
          maybePageError: Option.some('قلک مقصد را انتخاب کنید.'),
        })
      }

      if (potId === '') {
        return $.evolve({
          maybePageError: Option.some('انتقال پس‌انداز پیدا نشد.'),
        })
      }

      return $.evolve({
        maybeBusyKey: Option.some('settlement'),
        maybePageError: Option.none(),
      }).run(
        MoveLeftover.make({
          monthKey: selected,
          groupId,
          potId,
          expectedFingerprint: budgetMonthFingerprintOf(
            fingerprintSourceOf(snapshot.mirror, selected),
          ),
        }),
      )
    },

    ClickedMoveAllLeftovers: ($, { potId }) => {
      if (Option.isSome($.model.maybeBusyKey)) {
        return $.model
      }

      if (!AsyncResult.isSuccess($.queries.mirror)) {
        return $.model
      }

      const snapshot = $.queries.mirror.value

      if (!snapshot.isOnline) {
        return $.evolve({
          maybePageError: Option.some(OFFLINE_SETTLEMENT_MESSAGE),
        })
      }

      if (potId === '') {
        return $.evolve({
          maybePageError: Option.some('قلک مقصد را انتخاب کنید.'),
        })
      }

      return $.evolve({
        maybeBusyKey: Option.some('settlement'),
        maybePageError: Option.none(),
      }).run(
        MoveAllLeftovers.make({
          monthKey: selectedMonthKeyOf($.model),
          potId,
          weekStart: $.model.weekStart,
        }),
      )
    },

    CompletedMoveLeftover: $ =>
      $.evolve({
        maybeBusyKey: Option.none(),
        maybePageError: Option.none(),
        announcement: 'مانده به پس‌انداز منتقل شد',
      }),

    CompletedMoveAllLeftovers: ($, { moved }) =>
      $.evolve({
        maybeBusyKey: Option.none(),
        maybePageError: Option.none(),
        announcement: `${localizeDigits(moved, $.model.digits)} مانده به پس‌انداز منتقل شد`,
      }),

    RequestedMonthAction: ($, { action }) => {
      if (!AsyncResult.isSuccess($.queries.mirror)) {
        return $.model
      }

      const snapshot = $.queries.mirror.value

      if (!snapshot.isOnline) {
        return $.evolve({
          maybePageError: Option.some(OFFLINE_SETTLEMENT_MESSAGE),
        })
      }

      return $.evolve({
        maybePendingMonthAction: Option.some({ action }),
      })
    },

    RequestedCloseMonthAction: $ =>
      $.evolve({ maybePendingMonthAction: Option.none() }),

    ConfirmedMonthAction: $ =>
      Option.match($.model.maybePendingMonthAction, {
        onNone: () => $.model,
        onSome: pending => {
          if (!AsyncResult.isSuccess($.queries.mirror)) {
            return $.model
          }

          const snapshot = $.queries.mirror.value

          if (!snapshot.isOnline) {
            return $.evolve({
              maybePendingMonthAction: Option.none(),
              maybePageError: Option.some(OFFLINE_SETTLEMENT_MESSAGE),
            })
          }

          const selected = selectedMonthKeyOf($.model)

          const expectedFingerprint = budgetMonthFingerprintOf(
            fingerprintSourceOf(snapshot.mirror, selected),
          )

          const started = $.evolve({
            maybePendingMonthAction: Option.none(),
            maybeBusyKey: Option.some('settlement'),
            maybePageError: Option.none(),
          })

          return pending.action === 'close'
            ? started.run(
                CloseMonth.make({
                  monthKey: selected,
                  expectedFingerprint,
                }),
              )
            : started.run(
                ReopenMonth.make({
                  monthKey: selected,
                  expectedFingerprint,
                }),
              )
        },
      }),

    CompletedCloseMonth: ($, { monthKey }) =>
      $.evolve({
        maybeBusyKey: Option.none(),
        announcement: `ماه ${budgetMonthTitle(monthKey, $.model.digits)} بسته شد`,
      }),

    CompletedReopenMonth: ($, { monthKey }) =>
      $.evolve({
        maybeBusyKey: Option.none(),
        announcement: `ماه ${budgetMonthTitle(monthKey, $.model.digits)} باز شد`,
      }),

    FailedSettlement: ($, { message }) =>
      $.evolve({
        maybeBusyKey: Option.none(),
        maybePageError: Option.some(message),
      }),

    RequestedOpenCreateCategory: $ =>
      $.evolve({
        ...emptyCategoryForm($.model.categoryColor || DEFAULT_BUDGET_COLOR),
        isCategoryFormOpen: true,
        isSaving: false,
      }),

    RequestedOpenEditCategory: ($, { categoryId }) => {
      if (!AsyncResult.isSuccess($.queries.mirror)) {
        return $.model
      }

      return Option.match(
        Array.findFirst(
          $.queries.mirror.value.mirror.budgetCategories,
          category => category.id === categoryId,
        ),
        {
          onNone: () => $.model,
          onSome: category =>
            $.evolve({
              maybeEditingCategoryId: Option.some(category.id),
              categoryName: category.name,
              categoryKind: category.kind,
              categoryColor: category.color ?? DEFAULT_BUDGET_COLOR,
              maybeCategoryError: Option.none(),
              isCategoryFormOpen: true,
              isSaving: false,
            }),
        },
      )
    },

    RequestedCloseCategoryForm: $ =>
      $.evolve({
        ...emptyCategoryForm(DEFAULT_BUDGET_COLOR),
        isCategoryFormOpen: false,
        isSaving: false,
      }),

    UpdatedCategoryName: ($, { value }) => $.evolve({ categoryName: value }),

    SelectedCategoryKind: ($, { kind }) =>
      Option.isSome($.model.maybeEditingCategoryId)
        ? $.model
        : $.evolve({ categoryKind: kind }),

    SelectedCategoryColor: ($, { color }) => $.evolve({ categoryColor: color }),

    SubmittedCategoryForm: $ => {
      if ($.model.isSaving) {
        return $.model
      }

      const name = $.model.categoryName.trim()

      if (name === '') {
        return $.evolve({
          maybeCategoryError: Option.some('نام دسته را وارد کنید.'),
        })
      }

      return $.evolve({
        isSaving: true,
        maybeCategoryError: Option.none(),
        maybePageError: Option.none(),
      }).run(
        SaveCategory.make({
          maybeId: $.model.maybeEditingCategoryId,
          name,
          kind: $.model.categoryKind,
          color: $.model.categoryColor,
        }),
      )
    },

    CompletedSaveCategory: ($, { name, categoryId }) =>
      $.evolve({
        ...emptyCategoryForm(DEFAULT_BUDGET_COLOR),
        txCategoryId: $.model.isTxFormOpen ? categoryId : $.model.txCategoryId,
        maybeTxError: $.model.isTxFormOpen
          ? Option.none()
          : $.model.maybeTxError,
        isCategoryFormOpen: false,
        isSaving: false,
        announcement: `دسته ذخیره شد: ${name}`,
      }),

    FailedSaveCategory: ($, { message }) =>
      $.evolve({
        isSaving: false,
        maybeCategoryError: Option.some(message),
      }),

    ClickedToggleCategoryArchived: ($, { categoryId, name, archived }) =>
      Option.isSome($.model.maybeBusyKey)
        ? $.model
        : $.evolve({
            maybeBusyKey: Option.some(`category:${categoryId}`),
            maybePageError: Option.none(),
          }).run(SetCategoryArchived.make({ categoryId, name, archived })),

    CompletedCategoryArchived: ($, { name, archived }) =>
      $.evolve({
        maybeBusyKey: Option.none(),
        announcement: archived
          ? `دسته بایگانی شد: ${name}`
          : `دسته بازگردانده شد: ${name}`,
      }),

    FailedCategoryArchived: ($, { message }) =>
      $.evolve({
        maybeBusyKey: Option.none(),
        maybePageError: Option.some(message),
      }),

    RequestedOpenCreateCard: $ =>
      $.evolve({
        ...emptyCardForm(),
        isCardFormOpen: true,
        isSaving: false,
      }),

    RequestedOpenEditCard: ($, { cardId }) => {
      if (!AsyncResult.isSuccess($.queries.mirror)) {
        return $.model
      }

      return Option.match(
        Array.findFirst(
          $.queries.mirror.value.mirror.budgetCards,
          card => card.id === cardId,
        ),
        {
          onNone: () => $.model,
          onSome: card =>
            $.evolve({
              maybeEditingCardId: Option.some(card.id),
              cardName: card.name,
              maybeCardError: Option.none(),
              isCardFormOpen: true,
              isSaving: false,
            }),
        },
      )
    },

    RequestedCloseCardForm: $ =>
      $.evolve({
        ...emptyCardForm(),
        isCardFormOpen: false,
        isSaving: false,
      }),

    UpdatedCardName: ($, { value }) => $.evolve({ cardName: value }),

    SubmittedCardForm: $ => {
      if ($.model.isSaving) {
        return $.model
      }

      const name = $.model.cardName.trim()

      if (name === '') {
        return $.evolve({
          maybeCardError: Option.some('نام کارت را وارد کنید.'),
        })
      }

      return $.evolve({
        isSaving: true,
        maybeCardError: Option.none(),
        maybePageError: Option.none(),
      }).run(
        SaveCard.make({
          maybeId: $.model.maybeEditingCardId,
          name,
        }),
      )
    },

    CompletedSaveCard: ($, { name }) =>
      $.evolve({
        ...emptyCardForm(),
        isCardFormOpen: false,
        isSaving: false,
        announcement: `کارت ذخیره شد: ${name}`,
      }),

    FailedSaveCard: ($, { message }) =>
      $.evolve({
        isSaving: false,
        maybeCardError: Option.some(message),
      }),

    ClickedToggleCardArchived: ($, { cardId, name, archived }) =>
      Option.isSome($.model.maybeBusyKey)
        ? $.model
        : $.evolve({
            maybeBusyKey: Option.some(`card:${cardId}`),
            maybePageError: Option.none(),
          }).run(SetCardArchived.make({ cardId, name, archived })),

    CompletedCardArchived: ($, { name, archived }) =>
      $.evolve({
        maybeBusyKey: Option.none(),
        announcement: archived
          ? `کارت بایگانی شد: ${name}`
          : `کارت بازگردانده شد: ${name}`,
      }),

    FailedCardArchived: ($, { message }) =>
      $.evolve({
        maybeBusyKey: Option.none(),
        maybePageError: Option.some(message),
      }),

    RequestedOpenCreateGroup: $ =>
      $.evolve({
        ...emptyGroupForm(DEFAULT_GROUP_COLOR),
        isGroupFormOpen: true,
        isSaving: false,
      }),

    RequestedOpenEditGroup: ($, { groupId }) => {
      if (!AsyncResult.isSuccess($.queries.mirror)) {
        return $.model
      }

      return Option.match(
        Array.findFirst(
          $.queries.mirror.value.mirror.budgetGroups,
          group => group.id === groupId,
        ),
        {
          onNone: () => $.model,
          onSome: group =>
            $.evolve({
              maybeEditingGroupId: Option.some(group.id),
              groupName: group.name,
              groupColor: group.color ?? DEFAULT_GROUP_COLOR,
              groupDefaultAmount: String(group.defaultAmount),
              groupCategoryIds: [...group.categoryIds],
              maybeGroupError: Option.none(),
              isGroupFormOpen: true,
              isSaving: false,
            }),
        },
      )
    },

    RequestedCloseGroupForm: $ =>
      $.evolve({
        ...emptyGroupForm(DEFAULT_GROUP_COLOR),
        isGroupFormOpen: false,
        isSaving: false,
      }),

    UpdatedGroupName: ($, { value }) => $.evolve({ groupName: value }),

    SelectedGroupColor: ($, { color }) => $.evolve({ groupColor: color }),

    UpdatedGroupDefaultAmount: ($, { value }) =>
      $.evolve({ groupDefaultAmount: value }),

    ToggledGroupCategory: ($, { categoryId, selected }) => {
      const exists = $.model.groupCategoryIds.includes(categoryId)

      if (selected && !exists) {
        return $.evolve({
          groupCategoryIds: [...$.model.groupCategoryIds, categoryId],
        })
      }

      if (!selected && exists) {
        return $.evolve({
          groupCategoryIds: $.model.groupCategoryIds.filter(
            id => id !== categoryId,
          ),
        })
      }

      return $.model
    },

    SubmittedGroupForm: $ => {
      if ($.model.isSaving) {
        return $.model
      }

      const name = $.model.groupName.trim()

      if (name === '') {
        return $.evolve({
          maybeGroupError: Option.some('نام گروه را وارد کنید.'),
        })
      }

      const defaultAmount = parseTomanInput($.model.groupDefaultAmount)

      if (defaultAmount === null) {
        return $.evolve({
          maybeGroupError: Option.some(
            'مبلغ پیش‌فرض باید عدد صحیح نامنفی باشد.',
          ),
        })
      }

      const data = $.model.groupCategoryIds.filter(
        (categoryId, index, all) => all.indexOf(categoryId) === index,
      )

      return $.evolve({
        isSaving: true,
        maybeGroupError: Option.none(),
        maybePageError: Option.none(),
      }).run(
        SaveGroup.make({
          maybeId: $.model.maybeEditingGroupId,
          name,
          color: $.model.groupColor,
          defaultAmount,
          categoryIds: data,
          currentMonthKey: currentBudgetMonthKey($.model.now, $.model.timeZone),
        }),
      )
    },

    CompletedSaveGroup: ($, { name }) =>
      $.evolve({
        ...emptyGroupForm(DEFAULT_GROUP_COLOR),
        isGroupFormOpen: false,
        isSaving: false,
        announcement: `گروه بودجه ذخیره شد: ${name}`,
      }),

    FailedSaveGroup: ($, { message }) =>
      $.evolve({
        isSaving: false,
        maybeGroupError: Option.some(message),
      }),

    ClickedToggleGroupArchived: ($, { groupId, name, archived }) =>
      Option.isSome($.model.maybeBusyKey)
        ? $.model
        : $.evolve({
            maybeBusyKey: Option.some(`group:${groupId}`),
            maybePageError: Option.none(),
          }).run(SetGroupArchived.make({ groupId, name, archived })),

    CompletedGroupArchived: ($, { name, archived }) =>
      $.evolve({
        maybeBusyKey: Option.none(),
        announcement: archived
          ? `گروه بایگانی شد: ${name}`
          : `گروه بازگردانده شد: ${name}`,
      }),

    FailedGroupArchived: ($, { message }) =>
      $.evolve({
        maybeBusyKey: Option.none(),
        maybePageError: Option.some(message),
      }),

    RequestedOpenCreatePot: $ =>
      $.evolve({
        ...emptyPotForm(DEFAULT_POT_COLOR),
        isPotFormOpen: true,
        isSaving: false,
      }),

    RequestedOpenEditPot: ($, { potId }) => {
      if (!AsyncResult.isSuccess($.queries.mirror)) {
        return $.model
      }

      return Option.match(
        Array.findFirst(
          $.queries.mirror.value.mirror.savingsPots,
          pot => pot.id === potId,
        ),
        {
          onNone: () => $.model,
          onSome: pot =>
            $.evolve({
              maybeEditingPotId: Option.some(pot.id),
              potName: pot.name,
              potColor: pot.color ?? DEFAULT_POT_COLOR,
              maybePotError: Option.none(),
              isPotFormOpen: true,
              isSaving: false,
            }),
        },
      )
    },

    RequestedClosePotForm: $ =>
      $.evolve({
        ...emptyPotForm(DEFAULT_POT_COLOR),
        isPotFormOpen: false,
        isSaving: false,
      }),

    UpdatedPotName: ($, { value }) => $.evolve({ potName: value }),

    SelectedPotColor: ($, { color }) => $.evolve({ potColor: color }),

    SubmittedPotForm: $ => {
      if ($.model.isSaving) {
        return $.model
      }

      const name = $.model.potName.trim()

      if (name === '') {
        return $.evolve({
          maybePotError: Option.some('نام قلک را وارد کنید.'),
        })
      }

      return $.evolve({
        isSaving: true,
        maybePotError: Option.none(),
        maybePageError: Option.none(),
      }).run(
        SavePot.make({
          maybeId: $.model.maybeEditingPotId,
          name,
          color: $.model.potColor,
        }),
      )
    },

    CompletedSavePot: ($, { name }) =>
      $.evolve({
        ...emptyPotForm(DEFAULT_POT_COLOR),
        isPotFormOpen: false,
        isSaving: false,
        announcement: `قلک ذخیره شد: ${name}`,
      }),

    FailedSavePot: ($, { message }) =>
      $.evolve({
        isSaving: false,
        maybePotError: Option.some(message),
      }),

    ClickedTogglePotArchived: ($, { potId, name, archived }) =>
      Option.isSome($.model.maybeBusyKey)
        ? $.model
        : $.evolve({
            maybeBusyKey: Option.some(`pot:${potId}`),
            maybePageError: Option.none(),
          }).run(SetPotArchived.make({ potId, name, archived })),

    CompletedPotArchived: ($, { name, archived }) =>
      $.evolve({
        maybeBusyKey: Option.none(),
        announcement: archived
          ? `قلک بایگانی شد: ${name}`
          : `قلک بازگردانده شد: ${name}`,
      }),

    FailedPotArchived: ($, { message }) =>
      $.evolve({
        maybeBusyKey: Option.none(),
        maybePageError: Option.some(message),
      }),

    RequestedOpenSavingsEntry: ($, { potId }) => {
      if (!AsyncResult.isSuccess($.queries.mirror)) {
        return $.model
      }

      const snapshot = $.queries.mirror.value
      const pot = snapshot.mirror.savingsPots.find(entry => entry.id === potId)

      if (pot === undefined || pot.archivedAt !== null) {
        return $.model
      }

      return $.evolve({
        ...emptySavingsEntryForm(potId),
        savingsEntryDate: todayOf($.model),
        isSavingsEntryFormOpen: true,
        isSaving: false,
        maybeSavingsEntryError: Option.none(),
      })
    },

    RequestedCloseSavingsEntryForm: $ =>
      $.evolve({
        ...emptySavingsEntryForm(''),
        isSavingsEntryFormOpen: false,
        isSaving: false,
      }),

    SelectedSavingsKind: ($, { kind }) => $.evolve({ savingsEntryKind: kind }),

    UpdatedSavingsAmount: ($, { value }) =>
      $.evolve({ savingsEntryAmount: value }),

    UpdatedSavingsNote: ($, { value }) => $.evolve({ savingsEntryNote: value }),

    RequestedOpenSavingsDatePicker: $ =>
      $.evolve({ isSavingsDatePickerOpen: true }),

    RequestedCloseSavingsDatePicker: $ =>
      $.evolve({ isSavingsDatePickerOpen: false }),

    PickedSavingsDate: ($, { value }) =>
      $.evolve({
        savingsEntryDate: value,
        isSavingsDatePickerOpen: false,
      }),

    SubmittedSavingsEntryForm: $ => {
      if ($.model.isSaving) {
        return $.model
      }

      if (!AsyncResult.isSuccess($.queries.mirror)) {
        return $.model
      }

      const snapshot = $.queries.mirror.value

      if ($.model.savingsEntryPotId === '') {
        return $.evolve({
          maybeSavingsEntryError: Option.some('قلک را انتخاب کنید.'),
        })
      }

      const amount = parseTomanInput($.model.savingsEntryAmount)

      if (amount === null || amount <= 0) {
        return $.evolve({
          maybeSavingsEntryError: Option.some(
            'مبلغ باید عددی صحیح و بزرگ‌تر از صفر باشد.',
          ),
        })
      }

      if (
        $.model.savingsEntryKind === 'withdrawal' &&
        amount >
          savingsPotBalance(
            $.model.savingsEntryPotId,
            snapshot.mirror.savingsEntries,
          )
      ) {
        return $.evolve({
          maybeSavingsEntryError: Option.some(
            'مبلغ برداشت از موجودی قلک بیشتر است.',
          ),
        })
      }

      const today = todayOf($.model)

      if ($.model.savingsEntryDate === '') {
        return $.evolve({
          maybeSavingsEntryError: Option.some('تاریخ را انتخاب کنید.'),
        })
      }

      if ($.model.savingsEntryDate > today) {
        return $.evolve({
          maybeSavingsEntryError: Option.some('تاریخ نمی‌تواند در آینده باشد.'),
        })
      }

      return $.evolve({
        isSaving: true,
        maybeSavingsEntryError: Option.none(),
        maybePageError: Option.none(),
      }).run(
        SaveSavingsEntry.make({
          potId: $.model.savingsEntryPotId,
          kind: $.model.savingsEntryKind,
          amount,
          date: $.model.savingsEntryDate,
          note: $.model.savingsEntryNote,
        }),
      )
    },

    CompletedSaveSavingsEntry: $ =>
      $.evolve({
        ...emptySavingsEntryForm(''),
        isSavingsEntryFormOpen: false,
        isSaving: false,
        announcement: 'تراکنش پس‌انداز ثبت شد',
      }),

    FailedSaveSavingsEntry: ($, { message }) =>
      $.evolve({
        isSaving: false,
        maybeSavingsEntryError: Option.some(message),
      }),

    ClickedDeleteSavingsEntry: ($, { entryId, label }) => {
      if (!AsyncResult.isSuccess($.queries.mirror)) {
        return $.model
      }

      const entries = $.queries.mirror.value.mirror.savingsEntries
      const entry = entries.find(row => row.id === entryId)

      if (entry === undefined || entry.sourceMonthKey !== null) {
        return $.model
      }

      if (entry.kind === 'deposit') {
        const balance = savingsPotBalance(entry.potId, entries)

        if (balance - entry.amount < 0) {
          return $.evolve({
            maybePageError: Option.some(
              'حذف این واریز موجودی صندوق را منفی می‌کند.',
            ),
          })
        }
      }

      return $.evolve({
        maybePendingSavingsDelete: Option.some({ entryId, label }),
      })
    },

    RequestedCloseSavingsDelete: $ =>
      $.evolve({ maybePendingSavingsDelete: Option.none() }),

    ConfirmedDeleteSavingsEntry: $ =>
      Option.match($.model.maybePendingSavingsDelete, {
        onNone: () => $.model,
        onSome: pending =>
          $.evolve({
            maybePendingSavingsDelete: Option.none(),
            maybePageError: Option.none(),
          }).run(DeleteSavingsEntry.make({ entryId: pending.entryId })),
      }),

    CompletedDeleteSavingsEntry: $ =>
      $.evolve({ announcement: 'تراکنش پس‌انداز حذف شد' }),

    FailedDeleteSavingsEntry: ($, { message }) =>
      $.evolve({ maybePageError: Option.some(message) }),
  },

  subscriptions: () => [budgetClock],

  head: () => [Head.title('بودجه | تالی')],

  view: (h, model) =>
    AsyncResult.match(h.queries.mirror, {
      onInitial: () =>
        h.p
          .attr('role', 'status')
          .class(
            'm-0 flex items-center gap-2 text-sm leading-7 text-base-content/70',
          )
          .children(
            h.span.attr('aria-hidden', 'true').class('spinner spinner-sm'),
            'در حال خواندن بودجه…',
          ),
      onFailure: () =>
        h.p
          .attr('role', 'alert')
          .class('notice notice-error m-0 text-sm leading-7')
          .children('خواندن بودجه ناموفق بود.'),
      onSuccess: ({ value }) => {
        if (value.status === 'failed') {
          return h.p
            .attr('role', 'alert')
            .class('notice notice-error m-0 text-sm leading-7')
            .children(
              Option.getOrElse(value.maybeError, () => 'حافظه‌ی محلی باز نشد.'),
            )
        }

        // The mirror and the clock start independently. A warm mirror can
        // arrive first and would briefly show the wrong day or month.
        if (value.status !== 'ready' || model.now === 0) {
          return h.p
            .class(
              'm-0 flex items-center gap-2 text-sm leading-7 text-base-content/70',
            )
            .attr('role', 'status')
            .children(
              h.span.attr('aria-hidden', 'true').class('spinner spinner-sm'),
              'در حال آماده‌سازی…',
            )
        }

        return budgetPageView(h, model, value)
      },
    }),
})

export const BudgetPage = Component.provide(BudgetPageNoDeps, [
  MirrorQuery.layer,
  SaveCategory.layer,
  SetCategoryArchived.layer,
  SaveCard.layer,
  SetCardArchived.layer,
  SaveGroup.layer,
  SetGroupArchived.layer,
  SetMonthAllocation.layer,
  ResetMonthAllocation.layer,
  SaveTransaction.layer,
  DeleteTransaction.layer,
  SavePot.layer,
  SetPotArchived.layer,
  SaveSavingsEntry.layer,
  DeleteSavingsEntry.layer,
  MoveLeftover.layer,
  MoveAllLeftovers.layer,
  CloseMonth.layer,
  ReopenMonth.layer,
])
