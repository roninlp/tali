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

type SyncTone = 'success' | 'warning' | 'error'

const DOT_CLASS: Readonly<Record<SyncTone, string>> = {
  success: 'bg-success',
  warning: 'bg-warning',
  error: 'bg-error',
}

type SyncDescription = Readonly<{
  tone: SyncTone
  label: string
}>

const describe = (snapshot: SyncSnapshot): SyncDescription => {
  if (snapshot.status === 'idle' || snapshot.status === 'opening') {
    return { tone: 'warning', label: 'در حال آماده‌سازی…' }
  }

  if (snapshot.status === 'failed') {
    return { tone: 'error', label: 'حافظه‌ی محلی در دسترس نیست' }
  }

  if (snapshot.isHalted) {
    return { tone: 'error', label: 'نشست منقضی شد' }
  }

  if (snapshot.failed > 0) {
    return {
      tone: 'error',
      label: `${faNumber.format(snapshot.failed)} تغییر ذخیره نشد`,
    }
  }

  if (!snapshot.isOnline) {
    return { tone: 'warning', label: 'آفلاین' }
  }

  if (snapshot.pending > 0) {
    return {
      tone: 'warning',
      label: `${faNumber.format(snapshot.pending)} تغییر در انتظار ارسال`,
    }
  }

  return {
    tone: 'success',
    label: snapshot.hasHousehold ? 'همگام' : 'حافظه‌ی محلی فعال',
  }
}

const PILL_CLASS =
  'inline-flex min-h-8 min-w-0 items-center gap-1.5 rounded-xl px-1.5 py-1 text-xs font-medium leading-relaxed wrap-anywhere text-base-content/75 data-[sync-tone=warning]:bg-warning/10 data-[sync-tone=warning]:text-warning data-[sync-tone=error]:bg-error/10 data-[sync-tone=error]:text-error'

export const SyncPill = Html.component({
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
          .class(PILL_CLASS)
          .children(
            h.span
              .attr('aria-hidden', 'true')
              .class('size-1.5 rounded-full bg-base-content/30'),
            'در حال آماده‌سازی…',
          ),
      onFailure: () =>
        h.span
          .attr('role', 'status')
          .attr('data-sync-tone', 'error')
          .class(PILL_CLASS)
          .children(
            h.span
              .attr('aria-hidden', 'true')
              .class('size-1.5 rounded-full bg-error'),
            'حافظه‌ی محلی در دسترس نیست',
          ),
      onSuccess: ({ value }) => {
        const { tone, label } = describe(value)

        // Only the label is the live region, so a screen reader hears a state
        // change ("offline", "3 waiting"), not every pass toggling the "…".
        return h.span
          .attr('data-sync-tone', tone)
          .attr('title', Option.getOrUndefined(value.maybeError))
          .class(PILL_CLASS)
          .children(
            h.span
              .attr('aria-hidden', 'true')
              .class(`size-1.5 rounded-full ${DOT_CLASS[tone]}`),
            h.span.attr('role', 'status').children(label),
            value.isSyncing
              ? h.span.attr('aria-hidden', 'true').children('…')
              : undefined,
          )
      },
    }),
})

export const SyncStatus = <M>(h: Html.H<M>) => SyncPillProvided(h, {})

const SyncPillProvided = Component.provide(SyncPill, MirrorQuery.layer)
