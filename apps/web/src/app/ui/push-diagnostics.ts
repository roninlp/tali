import { Option } from 'effect'
import type { Html } from 'effect/ui/html'

import type { PushPermission } from '../../lib/push/service-worker'
import type { PushSnapshot } from '../data/push'
import { chevronDownIcon } from './icons'

/**
 * The diagnostic rows shared by `/settings` and `/push-health`.
 *
 * This lives in `ui/` rather than the page module so importing it from
 * settings does not pull the whole Push-health page, its Commands and its
 * `Component.provide` into the settings chunk.
 */

type Tone = 'ok' | 'warn' | 'bad' | 'muted'

const TONE_CLASS: Readonly<
  Record<Tone, Readonly<{ text: string; dot: string }>>
> = {
  ok: { text: 'text-success', dot: 'bg-success' },
  warn: { text: 'text-warning', dot: 'bg-warning' },
  bad: { text: 'text-error', dot: 'bg-error' },
  muted: { text: 'text-base-content/70', dot: 'bg-base-content/35' },
}

const PERMISSION_COPY: Readonly<
  Record<PushPermission, Readonly<{ label: string; tone: Tone }>>
> = {
  granted: { label: 'فعال', tone: 'ok' },
  denied: { label: 'مسدود شده', tone: 'bad' },
  default: { label: 'داده نشده', tone: 'warn' },
  unsupported: { label: 'پشتیبانی نمی‌شود', tone: 'muted' },
}

const permissionCopy = (
  permission: PushPermission,
): Readonly<{ label: string; tone: Tone }> => PERMISSION_COPY[permission]

const actionCopy = (action: string): string =>
  action === 'done' ? 'انجام شد' : 'بعداً'

const formatActionTime = (iso: string): string => {
  const time = Date.parse(iso)

  if (Number.isNaN(time)) {
    return ''
  }

  return new Intl.DateTimeFormat('fa-IR', {
    hour: '2-digit',
    minute: '2-digit',
  }).format(time)
}

const statusRow = <M>(
  h: Html.H<M>,
  label: string,
  value: string,
  tone: Tone,
  maybeHint?: string,
) => {
  const toneClass = TONE_CLASS[tone]

  return h.div
    .class('grid gap-1 border-b border-base-300 py-2.5 last:border-b-0')
    .children(
      h.div
        .class('flex flex-wrap items-center justify-between gap-2')
        .children(
          h.span.class('text-sm leading-7').children(label),
          h.span
            .class(`inline-flex items-center gap-1.5 text-sm ${toneClass.text}`)
            .children(
              h.span
                .attr('aria-hidden', 'true')
                .class(`size-1.5 rounded-full ${toneClass.dot}`),
              value,
            ),
        ),
      maybeHint === undefined
        ? undefined
        : h.span
            .class('text-[0.8125rem] leading-6 text-base-content/70')
            .children(maybeHint),
    )
}

/**
 * The diagnostic rows shared by `/settings` and `/push-health`.
 *
 * Copy is the legacy panel's, including the unconfigured-VAPID and iOS-install
 * hints. The caller draws the header and its own action buttons.
 */
export const PushDiagnosticsRows = <M>(
  h: Html.H<M>,
  snapshot: PushSnapshot,
) => {
  const permission = permissionCopy(snapshot.permission)
  const isConfigured = snapshot.publicKey !== ''
  const isSubscribed = Option.isSome(snapshot.subscription)

  const problem = Option.getOrUndefined(snapshot.maybeError)

  const firstStep = !snapshot.environment.isSecure
    ? 'تالی را با اتصال امن باز کنید.'
    : !snapshot.isSupported
      ? 'اعلان در این مرورگر در دسترس نیست. از یادآورها استفاده کنید.'
      : snapshot.permission === 'denied'
        ? 'اجازهٔ اعلان را در تنظیمات سایت در مرورگر فعال کنید.'
        : !isConfigured
          ? 'سرویس اعلان آماده نیست. بعداً وضعیت را تازه کنید.'
          : !isSubscribed
            ? 'اعلان‌ها را روی این دستگاه فعال کنید.'
            : 'اعلان‌های این دستگاه فعال است.'

  return h.div.class('grid gap-2').children(
    h.p
      .attr('role', problem ? 'alert' : undefined)
      .class(
        `m-0 min-h-20 rounded-xl px-4 py-3 text-sm font-medium leading-7 ${problem ? 'bg-error/5 text-error' : 'bg-primary/5'}`,
      )
      .children(problem ?? firstStep),
    h.details.class('group').children(
      h.summary
        .class(
          'flex min-h-11 cursor-pointer items-center gap-2 text-sm font-semibold text-primary',
        )
        .children(
          'جزئیات فنی',
          chevronDownIcon(h, 'size-4 group-open:rotate-180'),
        ),
      statusRow(
        h,
        'پشتیبانی مرورگر',
        snapshot.isSupported ? 'پشتیبانی می‌شود' : 'پشتیبانی نمی‌شود',
        snapshot.isSupported ? 'ok' : 'bad',
      ),
      statusRow(
        h,
        'بستر امن (HTTPS یا localhost)',
        snapshot.environment.isSecure ? 'بله' : 'خیر',
        snapshot.environment.isSecure ? 'ok' : 'bad',
      ),
      statusRow(
        h,
        'نصب‌شده به‌عنوان برنامه',
        snapshot.environment.isInstalled ? 'بله' : 'نه',
        snapshot.environment.isInstalled ? 'ok' : 'warn',
        snapshot.environment.isInstalled
          ? undefined
          : 'برای اعلان در iOS، تالی را از «افزودن به صفحه‌ی خانه» نصب کنید. در اندروید نصب توصیه می‌شود.',
      ),
      statusRow(
        h,
        'مجوز اعلان',
        permission.label,
        permission.tone,
        snapshot.permission === 'denied'
          ? 'مجوز را از تنظیمات سایت در مرورگر باز کنید؛ دوباره درخواست دادن از این صفحه ممکن نیست.'
          : undefined,
      ),
      statusRow(
        h,
        'اشتراک این دستگاه',
        isSubscribed ? 'ثبت شده' : 'ثبت نشده',
        isSubscribed ? 'ok' : 'muted',
      ),
      statusRow(
        h,
        'کلید عمومی VAPID',
        isConfigured ? 'تنظیم شده' : 'تنظیم نشده',
        isConfigured ? 'ok' : 'bad',
        isConfigured
          ? undefined
          : 'کلید عمومی برای ثبت اعلان‌ها در دسترس نیست. پس از اتصال، وضعیت را تازه کنید.',
      ),
      Option.match(snapshot.maybeLastAction, {
        onNone: () => undefined,
        onSome: action =>
          statusRow(
            h,
            'آخرین پاسخ اعلان (آزمایشی)',
            `${actionCopy(action.action)} · ${formatActionTime(action.at)}`,
            'ok',
            'دکمه‌های انجام شد/بعداً نخست در صف محلی دستگاه ذخیره و سپس به دفتر ارسال فرستاده می‌شوند؛ پس از ثبت، از صف پاک می‌شوند.',
          ),
      }),
    ),
  )
}
