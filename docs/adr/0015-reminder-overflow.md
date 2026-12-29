# ADR-0015 · Deliver burst traffic through a queue

Accepted 2026-12-29. This changes the throughput and overflow decisions in
[ADR-0005](0005-reminder-firing.md) for the active D1 scheduler. The separate
[reminder pilot](0014-reminder-firing-domain-model.md) stays inactive.

## Decision

One hundred due reminders used to occupy ten consecutive one-minute ticks
even with a single responsive device. Keep the existing clock, recurrence,
quiet hours, delivery deadline and inbox. Give the API Worker a
`REMINDER_DELIVERIES` queue binding and attach the same Worker as the consumer.
[Alchemy](../../infra/alchemy.run.ts) provisions both.

1. The minute sweep discovers up to 100 due fires. Two statements in a single
   D1 batch insert the claim page and advance the winning recurring series.
   The insert checks the original fire time and live status. Only a matching
   dispatch ID can advance that fire. Suppressed fires advance without a claim.
2. Select up to 100 eligible dispatches, including older retries and snoozes.
   Finalize expired and inbox-only rows together. Keep up to ten device sends
   inline, packing the remaining dispatches into messages with the same bound.
   One owner's devices stay together for each dispatch. The first group takes
   no queue operations. Overflow uses one batch publication.
3. Each message contains a tick timestamp and dispatch IDs. No note text,
   notification payloads, endpoints or keys travel through the queue. Each
   consumer re-reads live reminders and subscriptions. It skips work after
   the source minute and leaves newly oversized groups to the next tick.
4. The ledger controls attempts. An atomic update checks the answer, live
   reminder, retry budget and one-minute attempt interval before allowing a
   send. Results match the attempt number and timestamp, so a late outcome
   cannot overwrite a newer one. A transport timeout is transient. A crash
   after a successful POST and before recording its result can still repeat
   that POST on a later tick. The push topic and browser tag coalesce retries.

## Boundaries and operation

- Consumer batch size is one message. Up to eight consumers can run at once,
  each with four concurrent dispatches and at most ten device POSTs. Queue
  retries handle consumer errors. Push retries remain the scheduler's job.
  [Worker limits](https://developers.cloudflare.com/workers/platform/limits/),
  [queue limits](https://developers.cloudflare.com/queues/platform/limits/) and
  [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) apply
  independently. Recheck CPU time on the deployed plan with real push keys.
- Publication failure leaves the unsent rows eligible. A missing binding
  falls back to ten inline claims per minute. Test the binding and consumer
  together on deployment. Keep the scheduled trigger active during cutover.
  Rolling back requires draining or detaching the consumer before deploying
  a Worker without the queue handler. No additional database migration is needed.
- Watch `reminder.enqueue.failed`, `reminder.backlog` and `reminder.delivery`.
  Alert on persistent full pages, increasing delivery age, missed deadlines
  or queue age approaching one minute. Count accepted dispatches across
  direct and queued delivery. Queued work has not yet been accepted.
- The [service tests](../../apps/api/test/reminder-delivery.test.ts) exercise
  device fan-out, retry races, failed publication, delayed messages, deleted
  reminders, recurrence, answers, and a 205-fire backlog. The
  [workerd test](../../apps/api/test/boundary/reminder-queue.boundary.test.ts)
  checks a real local D1 page and message acknowledgements without push keys.
  Neither test predicts production queue latency or device display time.
