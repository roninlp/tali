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
  short?: string
}>

const describe = (snapshot: SyncSnapshot): SyncDescription => {
  if (snapshot.status === 'idle' || snapshot.status === 'opening') {
    return { tone: 'warning', label: 'در حال آماده‌سازی…', short: 'آماده‌سازی' }
  }

  if (snapshot.status === 'failed') {
    return {
      tone: 'error',
      label: 'حافظه‌ی محلی در دسترس نیست',
      short: 'خطای حافظه',
    }
  }

  if (snapshot.isHalted) {
    return { tone: 'error', label: 'نشست منقضی شد', short: 'پایان نشست' }
  }

  if (snapshot.failed > 0) {
    return {
      tone: 'error',
      label: `${faNumber.format(snapshot.failed)} تغییر ذخیره نشد`,
      short: `${faNumber.format(snapshot.failed)} ناموفق`,
    }
  }

  if (!snapshot.isOnline) {
    return { tone: 'warning', label: 'آفلاین' }
  }

  if (snapshot.pending > 0) {
    return {
      tone: 'warning',
      label: `${faNumber.format(snapshot.pending)} تغییر در انتظار ارسال`,
      short: `${faNumber.format(snapshot.pending)} در صف`,
    }
  }

  return {
    tone: 'success',
    label: snapshot.hasHousehold ? 'همگام' : 'حافظه‌ی محلی فعال',
    short: snapshot.hasHousehold ? 'همگام' : 'محلی',
  }
}

const PILL_CLASS =
  'sync-pill relative inline-flex min-h-8 min-w-0 items-center gap-1.5 rounded-xl px-2 py-1 text-xs font-medium leading-relaxed wrap-anywhere text-base-content/75 data-[sync-tone=warning]:bg-warning/10 data-[sync-tone=warning]:text-warning data-[sync-tone=error]:bg-error/10 data-[sync-tone=error]:text-error'

const pill = <M>(
  h: Html.H<M>,
  { tone, label, short }: SyncDescription,
  syncing = false,
  details?: string,
) =>
  h.span
    .attr('data-sync-tone', tone)
    .attr('title', details ?? label)
    .class(PILL_CLASS)
    .children(
      h.span
        .attr('aria-hidden', 'true')
        .class(`size-1.5 shrink-0 rounded-full ${DOT_CLASS[tone]}`),
      h.span.attr('role', 'status').class('sr-only').children(label),
      h.span
        .key(short ?? label)
        .attr('aria-hidden', 'true')
        .class('min-w-0 flex-1')
        .children(short ?? label),
      // A polling pass must neither resize the pill nor announce a new state.
      syncing
        ? h.span
            .attr('aria-hidden', 'true')
            .class('absolute end-1 top-0 text-[0.625rem]')
            .children('…')
        : undefined,
    )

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
        pill(h, {
          tone: 'warning',
          label: 'در حال آماده‌سازی…',
          short: 'آماده‌سازی',
        }),
      onFailure: () =>
        pill(h, {
          tone: 'error',
          label: 'حافظه‌ی محلی در دسترس نیست',
          short: 'خطای حافظه',
        }),
      onSuccess: ({ value }) =>
        pill(
          h,
          describe(value),
          value.isSyncing,
          Option.getOrUndefined(value.maybeError),
        ),
    }),
})

export const SyncStatus = <M>(h: Html.H<M>) => SyncPillProvided(h, {})

const SyncPillProvided = Component.provide(SyncPill, MirrorQuery.layer)
