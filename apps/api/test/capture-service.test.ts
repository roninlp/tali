import { strict as assert } from 'node:assert'
import { describe, expect, it } from 'vite-plus/test'
import { Effect, Layer, Tracer } from 'effect'
import {
  type CaptureDraft,
  type HouseholdId,
  captureDedupeKey,
  ModelUnavailable,
  type UserId,
  isEventCaptureDraft,
  localDateIn,
  uuidV7,
} from '@tali/domain'
import { reminderFireAt } from '@tali/domain/reminder-policy'
import {
  CaptureService,
  CaptureServiceLive,
  type CaptureServiceApi,
  type CaptureViewer,
} from '../src/capture-service.js'
import {
  CaptureConfig,
  Extractor,
  ExtractorReplay,
  captureConfigOf,
  noteDraftFromText,
} from '../src/capture-extractor.js'
import { makeServiceHarness } from './harness.js'

/**
 * CaptureService (ticket #101; ADR-0012 §5–§6, §9).
 *
 * Runs the real service, repositories and create services against SQLite
 * through the D1-shaped batch. The Extractor is always a replay/custom layer:
 * no test calls a model.
 */

const USER_A = 'user-a' as UserId
const HOUSEHOLD = 'household-a' as HouseholdId
const TZ = 'Asia/Tehran'
const NOW = '2026-11-08T09:00:00.000Z'

const viewer: CaptureViewer = {
  userId: USER_A,
  householdId: HOUSEHOLD,
  timeZone: TZ,
  weekStart: 'saturday',
}

const FIVE_TEXT =
  'فردا ساعت ۵ دکتر دارم، خرید نان یادم نره، یک ایده‌ی تازه، هر روز پیاده‌روی، و قرص رو ساعت ۸ یادم باشه'

const fiveDrafts: ReadonlyArray<CaptureDraft> = [
  {
    _tag: 'task',
    title: 'خرید نان',
    dueDate: '2026-11-09',
    recurrence: {
      frequency: 'weekly',
      interval: 1,
      byDay: [6],
      end: { _tag: 'never' },
    },
    recurrenceMode: 'onDueDate',
    sourceQuote: 'خرید نان',
    missing: [],
  },
  {
    _tag: 'event',
    title: 'نوبت دکتر',
    timing: { _tag: 'allDay', date: '2026-11-09' },
    sourceQuote: 'فردا ساعت ۵ دکتر دارم',
    missing: [],
  },
  {
    _tag: 'note',
    title: 'ایده‌ی تازه',
    body: 'یک ایده‌ی تازه',
    sourceQuote: 'یک ایده‌ی تازه',
    missing: [],
  },
  {
    _tag: 'habit',
    title: 'پیاده‌روی',
    frequency: { _tag: 'daily' },
    sourceQuote: 'هر روز پیاده‌روی',
    missing: [],
  },
  {
    _tag: 'reminder',
    title: 'قرص',
    kind: 'medication',
    repeat: { _tag: 'daily', time: '08:00' },
    sourceQuote: 'قرص رو ساعت ۸ یادم باشه',
    missing: [],
  },
]

const makeHarness = (
  extractor: Layer.Layer<Extractor>,
  tracer?: Tracer.Tracer,
  config = captureConfigOf({}),
) => {
  const harness = makeServiceHarness(
    ({ d1 }) =>
      CaptureServiceLive.pipe(
        Layer.provide(extractor),
        Layer.provide(Layer.succeed(CaptureConfig, config)),
        Layer.provide(d1),
      ),
    CaptureService,
  )

  const run = <A, E>(effect: Effect.Effect<A, E, CaptureService>): Promise<A> =>
    harness.run(
      tracer === undefined
        ? effect
        : Effect.provideService(effect, Tracer.Tracer, tracer),
    )

  const svc = <A, E>(
    f: (service: CaptureServiceApi) => Effect.Effect<A, E, never>,
  ): Promise<A> => run(CaptureService.use(f))

  const count = (table: string): number =>
    (
      harness.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as {
        readonly n: number
      }
    ).n

  return { ...harness, run, svc, count }
}

const replayLayer = (text: string, drafts: ReadonlyArray<CaptureDraft>) =>
  ExtractorReplay([{ text, drafts }])

const failLayer = Layer.succeed(Extractor, {
  dissect: () =>
    Effect.fail(new ModelUnavailable({ message: 'gateway unavailable' })),
})

describe('CaptureService.dissect', () => {
  it('stores the text and drafts, and writes no aggregate row, feed entry or version', async () => {
    const h = makeHarness(replayLayer(FIVE_TEXT, fiveDrafts))

    const capture = await h.svc(svc =>
      svc.dissect(viewer, { text: FIVE_TEXT }, NOW),
    )

    expect(capture.status).toBe('parsed')
    expect(capture.drafts).toHaveLength(5)
    expect(capture.createdIds).toEqual([])

    // The Capture row is the server's record; nothing else was written.
    expect(h.count('capture')).toBe(1)
    for (const table of ['tasks', 'events', 'notes', 'habits', 'reminders']) {
      expect(h.count(table)).toBe(0)
    }
    expect(h.count('change_feed')).toBe(0)
    expect(h.count('applied_mutations')).toBe(0)
  })

  it('marks a model failure failed and keeps the text', async () => {
    const h = makeHarness(failLayer)

    const capture = await h.svc(svc =>
      svc.dissect(viewer, { text: FIVE_TEXT }, NOW),
    )

    expect(capture.status).toBe('failed')
    expect(capture.error).toContain('gateway unavailable')
    const row = h.db
      .prepare('SELECT status, text FROM capture WHERE id = ?')
      .get(capture.id) as { readonly status: string; readonly text: string }
    expect(row.status).toBe('failed')
    expect(row.text).toBe(FIVE_TEXT)
  })

  it('returns the existing capture for identical text inside 60 seconds', async () => {
    const h = makeHarness(replayLayer(FIVE_TEXT, fiveDrafts))

    const first = await h.svc(svc =>
      svc.dissect(viewer, { text: FIVE_TEXT }, NOW),
    )
    const second = await h.svc(svc =>
      svc.dissect(viewer, { text: FIVE_TEXT }, NOW),
    )

    expect(second.id).toBe(first.id)
    expect(h.count('capture')).toBe(1)
  })

  it('rejects empty and over-long text before writing', async () => {
    const h = makeHarness(replayLayer(FIVE_TEXT, fiveDrafts))

    const empty = await h.svc(svc =>
      Effect.flip(svc.dissect(viewer, { text: '   ' }, NOW)),
    )
    expect(empty._tag).toBe('CaptureEmpty')

    const tooLong = await h.svc(svc =>
      Effect.flip(svc.dissect(viewer, { text: 'x'.repeat(4001) }, NOW)),
    )
    expect(tooLong._tag).toBe('CaptureTooLong')
    expect(h.count('capture')).toBe(0)
  })

  it('rate-limits the 21st distinct run in the hour', async () => {
    const h = makeHarness(
      Layer.succeed(Extractor, {
        dissect: () => Effect.succeed([noteDraftFromText('یادداشت')]),
      }),
    )

    for (let index = 0; index < 20; index += 1) {
      const capture = await h.svc(svc =>
        svc.dissect(viewer, { text: `متن شماره ${index}` }, NOW),
      )
      expect(capture.status).toBe('parsed')
    }

    const limited = await h.svc(svc =>
      Effect.flip(svc.dissect(viewer, { text: 'متن بیست‌ویکم' }, NOW)),
    )
    expect(limited._tag).toBe('CaptureRateLimited')
    expect(h.count('capture')).toBe(20)
  })

  it('caps Dissect runs across every user with the global daily budget', async () => {
    const h = makeHarness(
      Layer.succeed(Extractor, {
        dissect: () => Effect.succeed([noteDraftFromText('یادداشت')]),
      }),
      undefined,
      { ...captureConfigOf({}), dailyBudget: 3 },
    )
    // Fresh accounts each stay far below the per-user hourly cap.
    const asUser = (index: number): CaptureViewer => ({
      ...viewer,
      userId: `user-${index}` as UserId,
    })

    for (let index = 0; index < 3; index += 1) {
      const capture = await h.svc(svc =>
        svc.dissect(asUser(index), { text: 'متن' }, NOW),
      )
      expect(capture.status).toBe('parsed')
    }

    const limited = await h.svc(svc =>
      Effect.flip(svc.dissect(asUser(3), { text: 'متن' }, NOW)),
    )
    expect(limited._tag).toBe('CaptureRateLimited')
    assert(limited._tag === 'CaptureRateLimited')
    expect(limited.retryAfterSeconds).toBeGreaterThanOrEqual(1)
    expect(limited.retryAfterSeconds).toBeLessThanOrEqual(24 * 60 * 60)
    expect(h.count('capture')).toBe(3)
  })

  it('reads the global daily budget from CAPTURE_DAILY_BUDGET', () => {
    expect(captureConfigOf({}).dailyBudget).toBe(500)
    expect(captureConfigOf({ CAPTURE_DAILY_BUDGET: ' 40 ' }).dailyBudget).toBe(
      40,
    )
    expect(captureConfigOf({ CAPTURE_DAILY_BUDGET: 'zero' }).dailyBudget).toBe(
      500,
    )
  })

  it('runs the model once for two identical submissions in flight together', async () => {
    let modelRuns = 0
    const h = makeHarness(
      Layer.succeed(Extractor, {
        dissect: input =>
          Effect.gen(function* () {
            modelRuns += 1
            // Still running when the twin arrives: its row is `pending`.
            yield* Effect.sleep('20 millis')
            return [noteDraftFromText(input.text)]
          }),
      }),
    )

    const [first, second] = await h.svc(svc =>
      Effect.all(
        [
          svc.dissect(viewer, { text: FIVE_TEXT }, NOW),
          svc.dissect(viewer, { text: FIVE_TEXT }, NOW),
        ],
        { concurrency: 'unbounded' },
      ),
    )

    expect(second.id).toBe(first.id)
    expect(modelRuns).toBe(1)
    expect(h.count('capture')).toBe(1)
  })

  it('returns the in-flight capture to an identical submission', async () => {
    let modelRuns = 0
    const h = makeHarness(
      Layer.succeed(Extractor, {
        dissect: input =>
          Effect.gen(function* () {
            modelRuns += 1
            yield* Effect.sleep('50 millis')
            return [noteDraftFromText(input.text)]
          }),
      }),
    )

    const [first, second] = await h.svc(svc =>
      Effect.all(
        [
          svc.dissect(viewer, { text: FIVE_TEXT }, NOW),
          // Arrives after the first row is written, while its model runs.
          Effect.delay(
            svc.dissect(viewer, { text: FIVE_TEXT }, NOW),
            '10 millis',
          ),
        ],
        { concurrency: 'unbounded' },
      ),
    )

    expect(second.id).toBe(first.id)
    expect(modelRuns).toBe(1)
    expect(h.count('capture')).toBe(1)
    // The twin spent no rate-limit slot either.
    expect(
      (
        h.db
          .prepare('SELECT count FROM capture_attempts WHERE key = ?')
          .get(USER_A) as { readonly count: number }
      ).count,
    ).toBe(1)
  })

  it('still runs again after an identical failed submission', async () => {
    const h = makeHarness(replayLayer(FIVE_TEXT, fiveDrafts))
    // A failed twin from the same instant does not dedupe a retry.
    h.db
      .prepare(
        `INSERT INTO capture (id, owner_id, text, status, dedupe_key, created_at)
         VALUES ('failed-twin', ?, ?, 'failed', ?, ?)`,
      )
      .run(USER_A, FIVE_TEXT, captureDedupeKey(FIVE_TEXT), NOW)

    const capture = await h.svc(svc =>
      svc.dissect(viewer, { text: FIVE_TEXT }, NOW),
    )

    expect(capture.id).not.toBe('failed-twin')
    expect(capture.status).toBe('parsed')
    expect(h.count('capture')).toBe(2)
  })
})

describe('CaptureService.commit', () => {
  it("commits five drafts with the services' defaults and rules", async () => {
    const h = makeHarness(replayLayer(FIVE_TEXT, fiveDrafts))
    const capture = await h.svc(svc =>
      svc.dissect(viewer, { text: FIVE_TEXT }, NOW),
    )

    const result = await h.svc(svc =>
      svc.commit(
        viewer,
        { captureId: capture.id, drafts: capture.drafts },
        NOW,
      ),
    )

    expect(result.failure).toBeNull()
    expect(result.remaining).toBe(0)
    expect(result.capture.status).toBe('committed')
    expect(result.created).toHaveLength(5)
    expect(result.created.map(row => row.type)).toEqual([
      'task',
      'event',
      'note',
      'habit',
      'reminder',
    ])

    const task = h.db.prepare('SELECT * FROM tasks').get() as Record<
      string,
      unknown
    >
    expect(task.visibility).toBe('shared')
    expect(task.status).toBe('todo')
    expect(JSON.parse(task.recurrence as string)).toEqual({
      frequency: 'weekly',
      interval: 1,
      byDay: [6],
      end: { _tag: 'never' },
    })

    const event = h.db.prepare('SELECT * FROM events').get() as Record<
      string,
      unknown
    >
    expect(event.visibility).toBe('shared')

    const note = h.db.prepare('SELECT * FROM notes').get() as Record<
      string,
      unknown
    >
    expect(note.visibility).toBe('private')

    const habit = h.db.prepare('SELECT * FROM habits').get() as Record<
      string,
      unknown
    >
    expect(habit.visibility).toBe('private')
    expect(habit.started_on).toBe(localDateIn(NOW, TZ))

    const reminder = h.db.prepare('SELECT * FROM reminders').get() as Record<
      string,
      unknown
    >
    expect(reminder.visibility).toBe('private')
    expect(reminder.tier).toBe('critical')
    expect(reminder.fire_at).toBe(
      reminderFireAt({
        repeat: { _tag: 'daily', time: '08:00' },
        timeZone: TZ,
        now: NOW,
      }),
    )
  })

  it('blocks while a visible card has an unanswered Needs Input', async () => {
    const h = makeHarness(replayLayer(FIVE_TEXT, fiveDrafts))
    const capture = await h.svc(svc =>
      svc.dissect(viewer, { text: FIVE_TEXT }, NOW),
    )
    const eventDraft = fiveDrafts[1]
    assert(eventDraft !== undefined && isEventCaptureDraft(eventDraft))
    const blocked: CaptureDraft = {
      ...eventDraft,
      timing: undefined,
      missing: [
        {
          field: 'timing',
          shape: 'localDate',
          question: 'این رویداد چه روزی است؟',
        },
      ],
    }

    const error = await h.svc(svc =>
      Effect.flip(
        svc.commit(
          viewer,
          { captureId: capture.id, drafts: [fiveDrafts[0]!, blocked] },
          NOW,
        ),
      ),
    )

    expect(error._tag).toBe('DraftIncomplete')
    expect(h.count('tasks')).toBe(0)
    expect(h.count('events')).toBe(0)
  })

  it('validates every draft before writing any row', async () => {
    const h = makeHarness(replayLayer(FIVE_TEXT, fiveDrafts))
    const capture = await h.svc(svc =>
      svc.dissect(viewer, { text: FIVE_TEXT }, NOW),
    )
    const malformed = {
      ...fiveDrafts[0]!,
      dueDate: '2026/11/09',
    } as unknown as CaptureDraft

    const error = await h.svc(svc =>
      Effect.flip(
        svc.commit(
          viewer,
          { captureId: capture.id, drafts: [fiveDrafts[1]!, malformed] },
          NOW,
        ),
      ),
    )

    expect(error._tag).toBe('InvalidDraft')
    expect(h.count('tasks')).toBe(0)
    expect(h.count('events')).toBe(0)
  })

  it('is idempotent: a second commit creates no duplicate rows', async () => {
    const h = makeHarness(replayLayer(FIVE_TEXT, fiveDrafts))
    const capture = await h.svc(svc =>
      svc.dissect(viewer, { text: FIVE_TEXT }, NOW),
    )

    const first = await h.svc(svc =>
      svc.commit(
        viewer,
        { captureId: capture.id, drafts: capture.drafts },
        NOW,
      ),
    )
    const second = await h.svc(svc =>
      svc.commit(
        viewer,
        { captureId: capture.id, drafts: capture.drafts },
        NOW,
      ),
    )

    expect(second.created.map(row => row.id)).toEqual(
      first.created.map(row => row.id),
    )
    expect(h.count('tasks')).toBe(1)
    expect(h.count('events')).toBe(1)
    expect(h.count('notes')).toBe(1)
    expect(h.count('habits')).toBe(1)
    expect(h.count('reminders')).toBe(1)
  })

  it('reports a mid-way failure and replays the earlier rows on retry', async () => {
    const h = makeHarness(replayLayer(FIVE_TEXT, fiveDrafts))
    const capture = await h.svc(svc =>
      svc.dissect(viewer, { text: FIVE_TEXT }, NOW),
    )

    const drafts: ReadonlyArray<CaptureDraft> = [
      { _tag: 'task', title: 'اول', sourceQuote: 'خرید نان', missing: [] },
      { _tag: 'task', title: 'دوم', sourceQuote: 'خرید نان', missing: [] },
      {
        _tag: 'task',
        title: 'سوم',
        dueAt: '2026-11-09T13:30:00.000Z',
        dueDate: '2026-11-09',
        sourceQuote: 'خرید نان',
        missing: [],
      },
      {
        _tag: 'note',
        title: 'چهارم',
        body: 'متن',
        sourceQuote: 'یک ایده‌ی تازه',
        missing: [],
      },
    ]

    const partial = await h.svc(svc =>
      svc.commit(viewer, { captureId: capture.id, drafts }, NOW),
    )
    expect(partial.failure).toMatchObject({ draftIndex: 2 })
    expect(partial.remaining).toBe(2)
    expect(partial.created).toHaveLength(2)
    expect(partial.capture.status).toBe('parsed')
    expect(h.count('tasks')).toBe(2)
    expect(h.count('notes')).toBe(0)

    const repaired: ReadonlyArray<CaptureDraft> = [
      drafts[0]!,
      drafts[1]!,
      {
        _tag: 'task',
        title: 'سوم',
        dueDate: '2026-11-09',
        sourceQuote: 'خرید نان',
        missing: [],
      },
      drafts[3]!,
    ]
    const retried = await h.svc(svc =>
      svc.commit(viewer, { captureId: capture.id, drafts: repaired }, NOW),
    )

    expect(retried.failure).toBeNull()
    expect(retried.capture.status).toBe('committed')
    expect(retried.created).toHaveLength(4)
    // The two earlier rows were replayed, not duplicated.
    expect(h.count('tasks')).toBe(3)
    expect(h.count('notes')).toBe(1)
  })

  it("refuses another owner's capture", async () => {
    const h = makeHarness(replayLayer(FIVE_TEXT, fiveDrafts))
    const capture = await h.svc(svc =>
      svc.dissect(viewer, { text: FIVE_TEXT }, NOW),
    )

    const error = await h.svc(svc =>
      Effect.flip(
        svc.commit(
          { ...viewer, userId: 'user-b' as UserId },
          { captureId: capture.id, drafts: capture.drafts },
          NOW,
        ),
      ),
    )
    expect(error._tag).toBe('CaptureNotFound')
  })
})

describe('CaptureService.list', () => {
  it("lists only the owner's captures, newest first", async () => {
    const h = makeHarness(replayLayer(FIVE_TEXT, fiveDrafts))
    await h.svc(svc => svc.dissect(viewer, { text: FIVE_TEXT }, NOW))
    await h.svc(svc =>
      svc.dissect(
        { ...viewer, userId: 'user-b' as UserId },
        { text: FIVE_TEXT },
        NOW,
      ),
    )

    const rows = await h.svc(svc => svc.list(viewer, {}))
    expect(rows).toHaveLength(1)
    expect(rows[0]?.ownerId).toBe(USER_A)
  })
  it('reports a run that never settled (the isolate died mid-call) as failed', async () => {
    const h = makeHarness(replayLayer(FIVE_TEXT, fiveDrafts))
    const insertPending = (text: string, ageMs: number) =>
      h.db
        .prepare(
          `INSERT INTO capture (id, owner_id, text, status, drafts, created_ids,
             dedupe_key, created_at)
           VALUES (?, ?, ?, 'pending', '[]', '[]', ?, ?)`,
        )
        .run(
          uuidV7(),
          USER_A,
          text,
          text,
          new Date(Date.now() - ageMs).toISOString(),
        )
    // Past the 60-second model budget plus margin: no run can still settle it.
    insertPending('stuck', 5 * 60_000)
    // Inside the budget: a live run may still settle it.
    insertPending('live', 10_000)

    const rows = await h.svc(svc => svc.list(viewer, {}))
    const byId = new Map(rows.map(row => [row.text, row]))
    expect(byId.get('stuck')).toMatchObject({ status: 'failed' })
    expect(byId.get('stuck')?.error).not.toBeNull()
    expect(byId.get('live')).toMatchObject({ status: 'pending', error: null })
  })
})

describe('CaptureService.remove', () => {
  it("drops the owner's history row", async () => {
    const h = makeHarness(replayLayer(FIVE_TEXT, fiveDrafts))
    const capture = await h.svc(svc =>
      svc.dissect(viewer, { text: FIVE_TEXT }, NOW),
    )

    const removed = await h.svc(svc =>
      svc.remove(viewer, { captureId: capture.id }),
    )

    expect(removed.id).toBe(capture.id)
    expect(h.count('capture')).toBe(0)
    expect(await h.svc(svc => svc.list(viewer, {}))).toEqual([])
  })

  it("refuses another owner's capture and keeps it", async () => {
    const h = makeHarness(replayLayer(FIVE_TEXT, fiveDrafts))
    const capture = await h.svc(svc =>
      svc.dissect(viewer, { text: FIVE_TEXT }, NOW),
    )

    const error = await h.svc(svc =>
      Effect.flip(
        svc.remove(
          { ...viewer, userId: 'user-b' as UserId },
          { captureId: capture.id },
        ),
      ),
    )

    expect(error._tag).toBe('CaptureNotFound')
    expect(h.count('capture')).toBe(1)
  })
})

describe('CaptureService tracing', () => {
  const recordingTracer = (spans: Array<Tracer.NativeSpan>): Tracer.Tracer =>
    Tracer.make({
      span: options => {
        const span = new Tracer.NativeSpan(options)
        spans.push(span)
        return span
      },
    })

  it('names the Dissect, model, and Commit spans without user text', async () => {
    const spans: Array<Tracer.NativeSpan> = []
    const h = makeHarness(
      replayLayer(FIVE_TEXT, fiveDrafts),
      recordingTracer(spans),
    )

    const capture = await h.svc(svc =>
      svc.dissect(viewer, { text: FIVE_TEXT }, NOW),
    )
    await h.svc(svc =>
      svc.commit(
        viewer,
        { captureId: capture.id, drafts: capture.drafts },
        NOW,
      ),
    )

    const dissect = spans.find(span => span.name === 'capture.dissect')
    const commit = spans.find(span => span.name === 'capture.commit')
    expect(dissect).toBeDefined()
    expect(commit).toBeDefined()

    const dissectAttributes = Object.fromEntries(dissect!.attributes)
    expect(dissectAttributes['capture.id']).toBe(capture.id)
    expect(dissectAttributes['capture.outcome']).toBe('ok')
    expect(dissectAttributes['capture.proposal_count']).toBe(5)
    expect(dissectAttributes['capture.chars']).toBe(FIVE_TEXT.length)

    const commitAttributes = Object.fromEntries(commit!.attributes)
    expect(commitAttributes['capture.id']).toBe(capture.id)
    expect(commitAttributes['capture.outcome']).toBe('ok')
    expect(commitAttributes['capture.commit.created_count']).toBe(5)
    expect(commitAttributes['capture.commit.remaining_count']).toBe(0)

    const exported = JSON.stringify(spans.map(span => [...span.attributes]))
    expect(exported).not.toContain(FIVE_TEXT)
    expect(exported).not.toContain('خرید نان')
    expect(exported).not.toContain('نوبت دکتر')
  })
})
