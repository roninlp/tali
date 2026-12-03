import { Clock, Duration, Stream } from 'effect'

/**
 * DOM event subscriptions as Streams.
 *
 * The clock, connectivity, and tab-visibility listeners are the same shape on
 * every screen, so a screen gets a named helper here instead of a private copy
 * per module. Connectivity and visibility come from the host's
 * `HtmlSubscription` entries inside a component; the helpers below are for the
 * app-level services that have no component to declare them.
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
