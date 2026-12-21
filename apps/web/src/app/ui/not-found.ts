import type { Html } from 'effect/ui/html'

import { AppRoute } from '../routes'
import { EmptyState } from './feedback'
import { PageHeader } from './page'

/** The catch-all route, with a way back to the landing screen. */
export const NotFoundPage = <M>(h: Html.H<M>, path: string) =>
  h.div.class('page-wrap grid max-w-2xl gap-5').children(
    PageHeader(h, {
      title: 'این نشانی پیدا نشد',
      subtitle: 'شاید پیوند قدیمی است یا نشانی ناقص کپی شده است.',
    }),
    EmptyState(h, path === '' ? 'نشانی خالی است.' : `نشانی: ${path}`),
    h.a
      .attr('href', AppRoute.Today.href())
      .class('btn btn-primary w-fit')
      .children('بازگشت به امروز'),
  )
