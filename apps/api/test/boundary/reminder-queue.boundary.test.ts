import {
  createExecutionContext,
  createMessageBatch,
  createScheduledController,
  waitOnExecutionContext,
  getQueueResult,
} from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { expect, it } from 'vite-plus/test'
import { uuidV7 } from '@tali/domain'
import { CRON } from '@tali/config'
import worker from '../../src/index.js'
import type { DeliveryBatch } from '../../src/reminder-sweep.js'
import { sessionWithHousehold } from './support.js'

// Exercise workerd's D1, the real queue handler and actual ack semantics.
// No VAPID credentials are provisioned, so every delivery stays inbox-only.
it('claims a full burst and consumes the overflow once in workerd', async () => {
  const { session, household } = await sessionWithHousehold()
  const at = new Date().toISOString()
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO push_subscriptions
      (id,user_id,endpoint,p256dh,auth,created_at,updated_at)
      VALUES (?,?,?,'fake','fake',?,?)`).bind(
      uuidV7(),
      session.userId,
      'https://push.example.net/test',
      at,
      at,
    ),
    ...Array.from({ length: 100 }, () =>
      env.DB.prepare(`INSERT INTO reminders
        (id,title,owner_id,household_id,visibility,kind,tier,repeat,fire_at,time_zone,created_at,updated_at,version)
        VALUES (?, 'آزمون', ?, ?, 'private', 'medication', 'critical', ?, ?, 'UTC', ?, ?, 1)`).bind(
        uuidV7(),
        session.userId,
        household.id,
        JSON.stringify({ _tag: 'once' }),
        at,
        at,
        at,
      ),
    ),
  ])
  const queued: Array<DeliveryBatch> = []
  const context = createExecutionContext()
  await worker.scheduled(
    createScheduledController({
      cron: CRON.reminder,
      scheduledTime: Date.parse(at),
    }),
    {
      DB: env.DB,
      REMINDER_DELIVERIES: {
        async sendBatch(messages) {
          for (const message of messages) {
            expect(message.contentType).toBe('json')
            queued.push(structuredClone(message.body))
          }
          return {
            metadata: {
              metrics: { backlogCount: queued.length, backlogBytes: 0 },
            },
          }
        },
        async send() {
          throw new Error('expected one batch publication')
        },
        async metrics() {
          return { backlogCount: queued.length, backlogBytes: 0 }
        },
      },
    },
    context,
  )
  await waitOnExecutionContext(context)
  expect(
    await env.DB.prepare(
      'SELECT count(*) AS n FROM reminder_dispatches WHERE user_id = ? AND attempts = 1',
    )
      .bind(session.userId)
      .first('n'),
  ).toBe(10)
  expect(queued).toHaveLength(9)
  for (const body of [...queued, queued[0]!]) {
    const id = uuidV7()
    const batch = createMessageBatch('deliveries', [
      { id, timestamp: new Date(), attempts: 1, body },
    ])
    const ctx = createExecutionContext()
    await worker.queue(batch, env)
    expect((await getQueueResult(batch, ctx)).explicitAcks).toEqual([id])
  }
  expect(
    await env.DB.prepare(`SELECT count(*) AS n FROM reminder_dispatches
    WHERE user_id = ? AND attempts = 1 AND push_outcome = 'expired'`)
      .bind(session.userId)
      .first('n'),
  ).toBe(100)
})
