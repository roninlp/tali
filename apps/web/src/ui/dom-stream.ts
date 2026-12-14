import { Clock, Duration, Stream } from 'effect'

/**
 * The shared clock Stream for screens that re-render on a timer. Connectivity
 * and visibility come from the host's `HtmlSubscription` entries, not from
 * here.
 */

const DEFAULT_CLOCK_INTERVAL_MS = 60_000

/**
 * A clock that emits the current time every `intervalMs` (one minute by
 * default).
 *
 * `immediate` (the default) emits one tick as soon as the subscription starts,
 * so returning to a screen renders a fresh "now" instead of the value left
 * over from the previous visit. The interval ticks follow at `intervalMs` from
 * the start.
 */
export const clockEvents = <M>(
  toMessage: (now: number) => M,
  options?: Readonly<{
    intervalMs?: number
    immediate?: boolean
  }>,
): Stream.Stream<M> => {
  const intervalMs = options?.intervalMs ?? DEFAULT_CLOCK_INTERVAL_MS
  const immediate = options?.immediate ?? true

  const ticks = Stream.tick(Duration.millis(intervalMs))
  const stream = immediate ? ticks : Stream.drop(ticks, 1)

  return stream.pipe(
    Stream.mapEffect(() => Clock.currentTimeMillis),
    Stream.map(toMessage),
  )
}
