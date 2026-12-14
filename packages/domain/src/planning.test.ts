import { describe, expect, it } from 'vite-plus/test'
import { Schema } from 'effect'
import type { HouseholdId, UserId } from './common.js'
import { uuidV7 } from './ids.js'
import {
  List,
  ListItem,
  Note,
  Project,
  Tag,
  Task,
  TaskCreateInput,
  TaskMutationInput,
  TaskUpdateInput,
  isInstant,
  isRealLocalDate,
  normalizeInstant,
  validateEvent,
  validateListItem,
  validateTask,
} from './planning/index.js'
import type {
  ListId,
  ListItemId,
  NoteId,
  ProjectId,
  TagId,
  TaskId,
} from './planning/common.js'
import { SyncEntityType } from './sync.js'

/**
 * Ticket #33 exit criterion: every core-planning aggregate round-trips through
 * its Schema model, and malformed payloads are rejected at the edge.
 *
 * These are pure codec tests — no SQL — so they pin the domain contract that
 * the repos and the later RPC/sync services consume.
 */

const NOW = '2026-10-20T09:30:00.000Z'
const USER = 'user-1' as UserId
const HOUSEHOLD = 'household-1' as HouseholdId
const projectId = uuidV7(1_700_000_000_000) as ProjectId
const tagId = uuidV7(1_700_000_000_001) as TagId
const listId = uuidV7(1_700_000_000_002) as ListId

const common = {
  ownerId: USER,
  householdId: HOUSEHOLD,
  visibility: 'shared' as const,
  color: null,
  createdAt: NOW,
  updatedAt: NOW,
  version: 4,
  deletedAt: null,
}

const task = {
  ...common,
  id: uuidV7(1_700_000_000_010) as TaskId,
  type: 'task' as const,
  title: 'خرید نان',
  description: null,
  status: 'doing' as const,
  priority: 'high' as const,
  dueAt: null,
  dueDate: '2026-10-20',
  timeZone: 'Asia/Tehran',
  projectId,
  tagIds: [tagId],
  recurrence: null,
  recurrenceMode: null,
  startedAt: NOW,
  completedAt: null,
}

const project = {
  ...common,
  id: uuidV7(1_700_000_000_011) as ProjectId,
  type: 'project' as const,
  title: 'خانه',
}

const tag = {
  ...common,
  id: tagId,
  type: 'tag' as const,
  name: 'فوری',
}

const list = {
  ...common,
  id: listId,
  type: 'list' as const,
  title: 'هفتگی',
  description: null,
  icon: 'list',
  sort: 'manual' as const,
  checkedPlacement: 'bottom' as const,
}

const listItem = {
  ...common,
  id: uuidV7(1_700_000_000_012) as ListItemId,
  type: 'listItem' as const,
  listId,
  name: 'شیر',
  done: false,
  order: 2,
  checkedAt: null,
  tagIds: [tagId],
}

const note = {
  ...common,
  id: uuidV7(1_700_000_000_013) as NoteId,
  type: 'note' as const,
  title: 'ایده',
  body: { type: 'doc', content: [{ type: 'paragraph' }] },
  plainText: 'ایده',
  isPinned: true,
  isArchived: false,
  tagIds: [tagId],
}

/** Decode, re-encode and compare with the exact payload the DB/wire sends. */
const roundTrip = <
  A extends Schema.Top &
    Schema.ConstraintDecoder<unknown, never> &
    Schema.ConstraintEncoder<unknown, never>,
>(
  schema: A,
  payload: Schema.Schema.Type<A>,
): Schema.Schema.Type<A> => {
  const decoded = Schema.decodeSync(schema)(payload)
  expect(Schema.encodeSync(schema)(decoded)).toEqual(payload)
  return decoded as Schema.Schema.Type<A>
}

describe('core-planning aggregate schemas', () => {
  it('round-trips Task', () => {
    const decoded = roundTrip(Task, task)
    expect(decoded).toBeInstanceOf(Task)
    expect(decoded.title).toBe('خرید نان')
    expect(decoded.status).toBe('doing')
  })

  it('round-trips Project', () => {
    roundTrip(Project, project)
  })

  it('round-trips Tag', () => {
    roundTrip(Tag, tag)
  })

  it('round-trips List', () => {
    roundTrip(List, list)
  })

  it('round-trips ListItem', () => {
    const decoded = roundTrip(ListItem, listItem)
    expect(decoded.listId).toBe(listId)
    expect(decoded.order).toBe(2)
    expect(decoded.checkedAt).toBeNull()
  })

  it('round-trips Note with structured JSON body', () => {
    const decoded = roundTrip(Note, note)
    expect(decoded.body).toEqual(note.body)
    expect(decoded.isPinned).toBe(true)
  })

  it('accepts a task created with title only', () => {
    const input = Schema.decodeSync(TaskCreateInput)({
      title: 'تنها عنوان',
      clientMutationId: 'mutation-1',
    })
    expect(input.title).toBe('تنها عنوان')
    expect(input.clientMutationId).toBe('mutation-1')
  })

  it('keeps the sync discriminator aligned with ItemType', () => {
    expect(SyncEntityType.literals).toEqual(
      expect.arrayContaining([
        'task',
        'project',
        'tag',
        'list',
        'listItem',
        'note',
      ]),
    )
  })
})

describe('core-planning schema validation', () => {
  it('rejects a Task without a title', () => {
    const { title: _title, ...payload } = task
    expect(() => Schema.decodeUnknownSync(Task)(payload)).toThrow()
  })

  it('rejects an empty Task title', () => {
    expect(() => Schema.decodeSync(Task)({ ...task, title: '' })).toThrow()
  })

  it('rejects an unknown Task status', () => {
    expect(() =>
      Schema.decodeUnknownSync(Task)({ ...task, status: 'archived' }),
    ).toThrow()
  })

  it('rejects an unknown priority', () => {
    expect(() =>
      Schema.decodeUnknownSync(Task)({ ...task, priority: 'urgent' }),
    ).toThrow()
  })

  it('rejects a non-integer version', () => {
    expect(() => Schema.decodeSync(Task)({ ...task, version: 1.5 })).toThrow()
  })

  it('rejects a malformed or non-v7 id', () => {
    expect(() =>
      Schema.decodeSync(Task)({ ...task, id: 'not-a-uuid' }),
    ).toThrow()
    expect(() =>
      Schema.decodeSync(Task)({
        ...task,
        id: '00000000-0000-4000-8000-000000000000',
      }),
    ).toThrow()
  })

  it('rejects a wrong discriminator', () => {
    expect(() =>
      Schema.decodeUnknownSync(Task)({ ...task, type: 'note' }),
    ).toThrow()
    expect(() =>
      Schema.decodeUnknownSync(Project)({ ...project, type: 'task' }),
    ).toThrow()
  })

  it('rejects an invalid all-day date', () => {
    expect(() =>
      Schema.decodeSync(Task)({ ...task, dueDate: '1403/07/28' }),
    ).toThrow()
  })

  it('rejects an unknown IANA time zone', () => {
    expect(() =>
      Schema.decodeSync(Task)({ ...task, timeZone: 'Mars/Olympus' }),
    ).toThrow()
  })

  it('rejects a ListItem without its list', () => {
    const { listId: _listId, ...payload } = listItem
    expect(() => Schema.decodeUnknownSync(ListItem)(payload)).toThrow()
  })

  it('rejects a non-boolean Note flag', () => {
    expect(() =>
      Schema.decodeUnknownSync(Note)({ ...note, isPinned: 'yes' }),
    ).toThrow()
  })

  it('rejects too many tags-worth of wrong type', () => {
    expect(() =>
      Schema.decodeUnknownSync(Task)({ ...task, tagIds: [123] }),
    ).toThrow()
  })
})

describe('service mutation envelopes', () => {
  // The enrichments are shared now (`planning/common.ts`), so one aggregate's
  // spot-check pins the shape every other aggregate inherits. The rest of the
  // contract (patches, brands, extra fields) is covered by the service tests.
  const envelopeTaskId = uuidV7(1_700_000_000_030) as TaskId

  it('accepts the documented update shape', () => {
    const input = Schema.decodeSync(TaskUpdateInput)({
      id: envelopeTaskId,
      clientMutationId: 'mutation-1',
      baseVersion: 2,
      patch: { title: 'عنوان تازه' },
    })
    expect(input.id).toBe(envelopeTaskId)
    expect(input.baseVersion).toBe(2)
    expect(input.patch).toEqual({ title: 'عنوان تازه' })
  })

  it('rejects an update without a clientMutationId', () => {
    expect(() =>
      Schema.decodeUnknownSync(TaskUpdateInput)({
        id: envelopeTaskId,
        patch: { title: 'عنوان تازه' },
      }),
    ).toThrow()
  })

  it('accepts the documented delete/start/complete shape', () => {
    expect(
      Schema.decodeSync(TaskMutationInput)({
        id: envelopeTaskId,
        clientMutationId: 'mutation-2',
      }),
    ).toEqual({ id: envelopeTaskId, clientMutationId: 'mutation-2' })
  })

  it('rejects a mutation without a clientMutationId', () => {
    expect(() =>
      Schema.decodeUnknownSync(TaskMutationInput)({ id: envelopeTaskId }),
    ).toThrow()
  })

  it('keeps the replay key a plain string, exactly as before the refactor', () => {
    // A blank key is *not* rejected today; tightening it to `NonEmptyString`
    // would be a validation change, so the envelopes preserve the plain string.
    expect(
      Schema.decodeSync(TaskMutationInput)({
        id: envelopeTaskId,
        clientMutationId: '',
      }).clientMutationId,
    ).toBe('')
  })

  it('still rejects a blank title inside the patch', () => {
    expect(() =>
      Schema.decodeSync(TaskUpdateInput)({
        id: envelopeTaskId,
        clientMutationId: 'mutation-3',
        patch: { title: '' },
      }),
    ).toThrow()
  })

  it('keeps the create id optional and the update id required', () => {
    expect(
      Schema.decodeSync(TaskCreateInput)({
        clientMutationId: 'mutation-4',
        title: 'فقط عنوان',
      }).id,
    ).toBeUndefined()
    expect(() =>
      Schema.decodeUnknownSync(TaskUpdateInput)({
        clientMutationId: 'mutation-5',
        patch: {},
      }),
    ).toThrow()
  })
})

describe('write invariants shared by the RPC services and the sync push', () => {
  it('checks instants and local dates for real values, not just their shape', () => {
    expect(isInstant('2026-10-21T13:30:00+03:30')).toBe(true)
    expect(isInstant('2026-10-21T10:00:00.000Z')).toBe(true)
    expect(isInstant('tomorrow')).toBe(false)
    expect(isInstant('2026-10-21')).toBe(false)
    expect(isInstant('2026-13-45T10:00:00Z')).toBe(false)
    expect(normalizeInstant('2026-10-21T13:30:00+03:30')).toBe(
      '2026-10-21T10:00:00.000Z',
    )
    // Unparseable input comes back unchanged for the validator to reject.
    expect(normalizeInstant('tomorrow')).toBe('tomorrow')

    expect(isRealLocalDate('2026-12-30')).toBe(true)
    expect(isRealLocalDate('2026-02-30')).toBe(false)
    expect(isRealLocalDate('2026-13-45')).toBe(false)
    expect(isRealLocalDate('2026-1-5')).toBe(false)
  })

  it('validateTask: one due shape, real values', () => {
    const due = (dueAt: string | null, dueDate: string | null) =>
      validateTask({ dueAt, dueDate })?.field
    expect(due(null, null)).toBeUndefined()
    expect(due('2026-10-21T10:00:00.000Z', null)).toBeUndefined()
    expect(due(null, '2026-10-21')).toBeUndefined()
    expect(due('2026-10-21T10:00:00.000Z', '2026-10-21')).toBe('dueAt')
    expect(due('garbage', null)).toBe('dueAt')
    expect(due(null, '2026-02-30')).toBe('dueDate')
  })

  it('validateEvent: ordered real instants, a real date, unique exceptions', () => {
    const exception = (instanceId: string) => ({
      id: uuidV7() as never,
      instanceId: instanceId as never,
      action: 'delete' as const,
      overrides: null,
      createdAt: '2026-10-20T09:00:00.000Z',
    })
    const timed = (start: string, end: string) => ({
      _tag: 'timed' as const,
      start,
      end,
    })
    const check = (
      timing: Parameters<typeof validateEvent>[0]['timing'],
      exceptions: ReadonlyArray<ReturnType<typeof exception>> = [],
    ) => validateEvent({ timing, exceptions })?.message

    expect(
      check(timed('2026-10-21T10:00:00.000Z', '2026-10-21T10:00:00.000Z')),
    ).toBeUndefined()
    expect(
      check(timed('2026-10-21T11:00:00.000Z', '2026-10-21T10:00:00.000Z')),
    ).toBe('an event cannot end before it starts')
    expect(check(timed('soon', 'later'))).toBe(
      'a timed event needs ISO-8601 instants',
    )
    expect(check({ _tag: 'allDay', date: '2026-02-30' as never })).toBe(
      'an all-day event needs a real calendar date',
    )
    const allDay = { _tag: 'allDay' as const, date: '2026-10-21' as never }
    expect(check(allDay, [exception('2026-13-01')])).toBe(
      'an exception must point at a real occurrence date',
    )
    expect(
      check(allDay, [exception('2026-10-28'), exception('2026-10-28')]),
    ).toBe('two exceptions cannot target the same occurrence')
  })

  it('validateListItem: a non-blank name', () => {
    expect(validateListItem({ name: 'نان' })).toBeUndefined()
    expect(validateListItem({ name: '  ' })?.field).toBe('name')
  })
})
