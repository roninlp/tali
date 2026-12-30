import type { Html } from 'effect/ui/html'
import { Checkbox } from 'effect/ui/kit'

import { inlineSpans, noteLine } from '../../lib/note-markdown'
import { checkIcon } from '../ui/icons'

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

  return h.article.class('note-prose').children(
    lines.map((line, i) => {
      if (line.kind === 'heading')
        return h.h2
          .attr('dir', 'auto')
          .class('note-prose-heading text-2xl font-bold')
          .children(inline(h, line.text))

      if (line.kind === 'subheading')
        return h.h3
          .attr('dir', 'auto')
          .class('note-prose-heading text-xl font-bold')
          .children(inline(h, line.text))

      if (line.kind === 'check') {
        return h.div.class('note-check-row').children(
          Checkbox(h, {
            key: `check-${i}`,
            props: { checked: line.checked, disabled },
            onEmit: { Toggled: () => toggle(i) },
            view: checkbox =>
              checkbox
                .root(
                  h.button
                    .attr('aria-label', line.text || 'انجام شد')
                    .class('btn btn-ghost size-11 shrink-0 p-0'),
                )
                .children(
                  checkbox
                    .indicator(h.span.class('note-check'))
                    .children(
                      line.checked ? checkIcon(h, 'size-4') : undefined,
                    ),
                ),
          }),
          h.span
            .attr('dir', 'auto')
            .class(
              line.checked
                ? 'note-check-text text-base-content/70 line-through'
                : 'note-check-text',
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
            items.push(h.li.attr('dir', 'auto').children(inline(h, item.text)))
          cursor++
        }

        return line.kind === 'ordered'
          ? h.ol
              .attr('start', String(line.number))
              .class('mx-6 list-decimal')
              .children(items)
          : h.ul.class('mx-6 list-disc').children(items)
      }

      if (line.text === '')
        return h.div.class('note-paragraph-break').attr('aria-hidden', 'true')

      return h.p.attr('dir', 'auto').class('m-0').children(inline(h, line.text))
    }),
  )
}
