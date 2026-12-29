import type { Html } from 'effect/ui/html'
import { Checkbox } from 'effect/ui/kit'

import { inlineSpans, noteLine } from '../../lib/note-markdown'

const inline = <M>(h: Html.H<M>, text: string) =>
  inlineSpans(text).map(span => {
    if (span.kind === 'bold') return h.strong.children(span.text)

    if (span.kind === 'italic') return h.em.children(span.text)

    if (span.kind === 'link')
      return h.a
        .attr('href', span.href)
        .attr('target', '_blank')
        .attr('rel', 'noopener noreferrer')
        .class('text-primary underline underline-offset-4')
        .children(span.text)

    return h.span.children(span.text)
  })

export const noteReader = <M>(
  h: Html.H<M>,
  source: string,
  disabled: boolean,
  toggle: (index: number) => M,
) => {
  const lines = source.split('\n').map(noteLine)

  return h.article
    .class(
      'grid min-w-0 content-start gap-1 text-[1.05rem] leading-9 whitespace-pre-wrap [overflow-wrap:anywhere]',
    )
    .children(
      lines.map((line, i) => {
        if (line.kind === 'heading')
          return h.h2
            .attr('dir', 'auto')
            .class('mt-3 mb-1 text-xl font-bold')
            .children(inline(h, line.text))

        if (line.kind === 'subheading')
          return h.h3
            .attr('dir', 'auto')
            .class('mt-2 text-lg font-semibold')
            .children(inline(h, line.text))

        if (line.kind === 'check') {
          return h.div.class('flex min-w-0 items-start gap-2').children(
            Checkbox(h, {
              key: `check-${i}`,
              props: { checked: line.checked, disabled },
              onEmit: { Toggled: () => toggle(i) },
              view: checkbox =>
                checkbox
                  .root(
                    h.button
                      .attr('aria-label', line.text || 'انجام شد')
                      .class(
                        'grid size-11 shrink-0 place-items-center rounded-xl hover:bg-base-200',
                      ),
                  )
                  .children(
                    h.span
                      .class(
                        line.checked
                          ? 'grid size-6 place-items-center rounded-lg bg-primary text-primary-content'
                          : 'size-6 rounded-lg border-2 border-base-content/50',
                      )
                      .children(checkbox.indicator(h.span).children('✓')),
                  ),
            }),
            h.span
              .attr('dir', 'auto')
              .class(
                line.checked
                  ? 'min-w-0 pt-1 text-base-content/65 line-through'
                  : 'min-w-0 pt-1',
              )
              .children(inline(h, line.text)),
          )
        }

        if (line.kind === 'ordered' || line.kind === 'bullet') {
          if (lines[i - 1]?.kind === line.kind) return undefined

          const items = []
          let cursor = i

          while (lines[cursor]?.kind === line.kind) {
            const item = lines[cursor]

            if (item)
              items.push(
                h.li.attr('dir', 'auto').children(inline(h, item.text)),
              )
            cursor++
          }

          return line.kind === 'ordered'
            ? h.ol
                .attr('start', String(line.number))
                .class('mx-6 list-decimal')
                .children(items)
            : h.ul.class('mx-6 list-disc').children(items)
        }

        return h.p
          .attr('dir', 'auto')
          .class('m-0 min-h-5')
          .children(inline(h, line.text))
      }),
    )
}
