import { Option, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Component } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { MirrorQuery, type SyncSnapshot } from '../data/sync'

/**
 * The one place the app answers "am I offline, and is anything waiting?".
 *
 * It reads the sync service's snapshot through `MirrorQuery`, so it stays
 * truthful while a request is in flight and needs no prop threading.
 */

const faNumber = new Intl.NumberFormat('fa-IR')

const toneOf = (snapshot: SyncSnapshot): 'success' | 'warning' | 'error' => {
  if (snapshot.status === 'failed') return 'error'

  if (snapshot.isHalted || snapshot.failed > 0) return 'error'

  if (!snapshot.isOnline) return 'warning'

  if (snapshot.pending > 0) return 'warning'

  return 'success'
}

const labelOf = (snapshot: SyncSnapshot): string => {
  if (snapshot.status === 'idle' || snapshot.status === 'opening') {
    return 'در حال آماده‌سازی…'
  }

  if (snapshot.status === 'failed') return 'حافظه‌ی محلی در دسترس نیست'

  if (snapshot.isHalted) return 'نشست منقضی شد'

  if (snapshot.failed > 0) {
    return `${faNumber.format(snapshot.failed)} تغییر ذخیره نشد`
  }

  if (!snapshot.isOnline) return 'آفلاین'

  if (snapshot.pending > 0) {
    return `${faNumber.format(snapshot.pending)} تغییر در انتظار ارسال`
  }

  return snapshot.hasHousehold ? 'همگام' : 'حافظه‌ی محلی فعال'
}

const dotClass = (snapshot: SyncSnapshot): string => {
  const tone = toneOf(snapshot)

  if (tone === 'error') return 'bg-error'

  if (tone === 'warning') return 'bg-warning'

  return 'bg-success'
}

const SyncPill = Html.component({
  name: 'SyncPill',
  model: Schema.Struct({}),
  message: Schema.Never,
  queries: {
    mirror: { query: MirrorQuery, args: () => ({}) },
  },
}).make({
  init: () => ({}),
  update: $ => $.model,
  view: h =>
    AsyncResult.match(h.queries.mirror, {
      onInitial: () =>
        h.span
          .attr('role', 'status')
          .class(
            'badge badge-sm h-7 gap-1.5 border-base-300 bg-base-100 px-2.5 text-[0.72rem] whitespace-nowrap text-base-content/70',
          )
          .children(
            h.span
              .attr('aria-hidden', 'true')
              .class('size-1.5 rounded-full bg-base-content/30'),
            'در حال آماده‌سازی…',
          ),
      onFailure: () => h.span.class('sr-only').children(''),
      onSuccess: ({ value }) =>
        h.span
          .attr('role', 'status')
          .attr('aria-live', 'polite')
          .attr('data-sync-tone', toneOf(value))
          .attr('title', Option.getOrUndefined(value.maybeError))
          .class(
            'badge badge-sm h-7 gap-1.5 border-base-300 bg-base-100 px-2.5 text-[0.72rem] whitespace-nowrap text-base-content/70',
          )
          .children(
            h.span
              .attr('aria-hidden', 'true')
              .class(`size-1.5 rounded-full ${dotClass(value)}`),
            labelOf(value),
            value.isSyncing ? '…' : undefined,
          ),
    }),
})

export const SyncStatus = <M>(h: Html.H<M>) => SyncPillProvided(h, {})

const SyncPillProvided = Component.provide(SyncPill, MirrorQuery.layer)
