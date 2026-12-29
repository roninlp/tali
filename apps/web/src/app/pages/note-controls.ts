import { Array, Option, Schema } from 'effect'
import { Html } from 'effect/ui/html'
import { Menu, Select } from 'effect/ui/kit'

import { buildVariantInsensitivePattern } from '@tali/domain'

import type { Format } from '../../lib/note-markdown'
import { type NoteSearchSegment } from '../../lib/note-search'
import type { TagRow } from '../../mirror'
import { pendingIdsOf } from '../../mirror'
import { Preferences } from '../../preferences-model'
import { actionButton } from '../ui/button'
import { moreIcon, checkIcon, chevronDownIcon, sparklesIcon } from '../ui/icons'

// VIEW HELPERS

export const searchGate = (query: string): string | undefined => {
  const trimmed = query.trim()

  return buildVariantInsensitivePattern(trimmed) === undefined
    ? undefined
    : trimmed
}

export const liveRegion = <M>(h: Html.H<M>, text: string) =>
  h.p
    .attr('role', 'status')
    .attr('aria-live', 'polite')
    .class('sr-only')
    .children(text)

const tagNameOf = (tags: ReadonlyArray<TagRow>, tagId: string): string =>
  Option.match(
    Array.findFirst(tags, tag => tag.id === tagId),
    {
      onNone: () => '',
      onSome: tag => tag.name,
    },
  )

const tagItems = (tags: ReadonlyArray<TagRow>) =>
  Array.map(tags, tag => ({ value: tag.id, label: tag.name }))

const asSelectionList = Schema.decodeUnknownOption(Schema.Array(Schema.String))

const asSelectionOne = Schema.decodeUnknownOption(Schema.String)

const selectionOf = (
  value: string | ReadonlyArray<string> | null,
): ReadonlyArray<string> =>
  Option.match(asSelectionOne(value), {
    onSome: one => [one],
    onNone: () => Option.getOrElse(asSelectionList(value), () => []),
  })

export const pendingSet = (keys: ReadonlyArray<string>): ReadonlySet<string> =>
  new Set(pendingIdsOf('note', keys))

export const markedSegments = <M>(
  h: Html.H<M>,
  segments: ReadonlyArray<NoteSearchSegment>,
) =>
  h.span.children(
    Array.map(segments, segment =>
      segment.match
        ? h.mark
            .class('rounded-sm bg-warning/30 px-0.5 text-base-content')
            .children(segment.text)
        : h.span.children(segment.text),
    ),
  )

export const tagPicker = <M>(
  h: Html.H<M>,
  tags: ReadonlyArray<TagRow>,
  config: {
    readonly key: string
    readonly open: boolean
    readonly value: ReadonlyArray<string>
    readonly label: string
    readonly placeholder: string
    readonly disabled?: boolean
    readonly onOpen: M
    readonly onClose: M
    readonly onPick: (tagIds: ReadonlyArray<string>) => M
  },
) =>
  Select(h, {
    key: config.key,
    props: {
      open: config.open,
      value: config.value,
      items: tagItems(tags),
      multiple: true,
      placeholder: config.placeholder,
      disabled: config.disabled,
    },
    onEmit: {
      RequestedOpen: () => config.onOpen,
      RequestedClose: () => config.onClose,
      Picked: ({ value }) => config.onPick(selectionOf(value)),
      Settled: () => undefined,
    },
    view: select =>
      h.div.class('grid min-w-0').children(
        select.label(h.div.class('sr-only')).children(config.label),
        h.div.children(
          select
            .trigger(
              h.button
                .attr('type', 'button')
                .class(
                  'btn btn-outline min-h-11 max-w-full justify-between gap-2 [&>span]:truncate',
                ),
            )
            .children(
              select.value(h.span),
              select.icon(h.span).children(chevronDownIcon(h, 'size-4')),
            ),
          select.positioner(h.div).children(
            select
              .popup(h.div)
              .class(
                'float-card z-50 max-h-[60dvh] w-56 max-w-[85vw] overflow-y-auto p-1',
              )
              .children(
                Array.map(tagItems(tags), item =>
                  select
                    .item({ element: h.div, value: item.value })
                    .class('menu-option')
                    .children(
                      select.itemText(h.div).children(item.label),
                      select
                        .itemIndicator({ element: h.span, value: item.value })
                        ?.children(checkIcon(h, 'size-4')),
                    ),
                ),
                tags.length === 0
                  ? h.p
                      .class('m-0 px-2 py-3 text-xs text-base-content/70')
                      .children('برچسبی ساخته نشده است.')
                  : undefined,
              ),
          ),
        ),
      ),
  })

export const tagChips = <M>(
  h: Html.H<M>,
  tags: ReadonlyArray<TagRow>,
  tagIds: ReadonlyArray<string>,
) =>
  tagIds.length === 0
    ? undefined
    : h.span
        .class('flex flex-wrap items-center gap-1')
        .children(
          Array.map(tagIds, tagId =>
            h.span
              .key(tagId)
              .class('badge badge-ghost badge-sm max-w-full truncate')
              .children(tagNameOf(tags, tagId)),
          ),
        )

export const noteMenu = <M>(
  h: Html.H<M>,
  config: {
    key: string
    label: string
    open: boolean
    show: M
    hide: M
    actions: ReadonlyArray<{ value: string; label: string; message: M }>
  },
) =>
  Menu(h, {
    key: config.key,
    props: {
      open: config.open,
      modal: false,
      items: config.actions.map(({ value, label }) => ({ value, label })),
    },
    onEmit: {
      RequestedOpen: () => config.show,
      RequestedClose: () => config.hide,
      Picked: ({ value }) =>
        config.actions.find(action => action.value === value)?.message,
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
    },
    view: menu =>
      h.div.class('shrink-0').children(
        menu
          .trigger({ element: h.button.class('btn btn-ghost size-11 p-0') })
          .attr('aria-label', config.label)
          .children(moreIcon(h, 'size-5')),
        menu.positioner(h.div).children(
          menu
            .popup(
              h.div.class(
                'float-card z-50 max-h-[60dvh] w-56 max-w-[85vw] overflow-y-auto p-1',
              ),
            )
            .children(
              config.actions.map(action =>
                menu
                  .item({
                    element: h.div.class(
                      action.value === 'trash'
                        ? 'menu-option min-h-11 text-error'
                        : 'menu-option min-h-11',
                    ),
                    value: action.value,
                  })
                  .children(action.label),
              ),
            ),
        ),
      ),
  })

export const ContextProps = {
  today: Schema.optional(Schema.String),
  preferences: Schema.optional(Preferences),
  householdId: Schema.optional(Schema.String),
}

const formats: ReadonlyArray<{ format: Format; label: string; path: string }> =
  [
    { format: 'heading', label: 'تیتر', path: 'M5 5v14M19 5v14M5 12h14' },
    {
      format: 'bold',
      label: 'پررنگ',
      path: 'M6 4h7a4 4 0 0 1 0 8H6zM6 12h9a4 4 0 0 1 0 8H6z',
    },
    { format: 'italic', label: 'مورب', path: 'M10 4h9M5 20h9M15 4 9 20' },
    {
      format: 'link',
      label: 'پیوند',
      path: 'M10 14l4-4M7.5 10 5 12.5a4.6 4.6 0 0 0 6.5 6.5l2.5-2.5M10 7.5 12.5 5a4.6 4.6 0 0 1 6.5 6.5L16.5 14',
    },
    {
      format: 'bullet',
      label: 'فهرست',
      path: 'M4 5h11M4 12h11M4 19h11M20 5h.3M20 12h.3M20 19h.3',
    },
    {
      format: 'ordered',
      label: 'فهرست شماره‌دار',
      path: 'M3 7h10M3 17h10M17 5l1-1v6M16.5 15a2 2 0 1 1 3.5 1.5L16.5 20h4',
    },
    {
      format: 'check',
      label: 'چک‌لیست',
      path: 'M3 6.5h9M3 17.5h9m3-12 2 2 4-4m-6 13 2 2 4-4',
    },
  ]

export const noteToolbar = <M>(
  h: Html.H<M>,
  options: {
    readonly onFormat: (format: Format) => M
    readonly onConvert?: M | undefined
    readonly disabled: boolean
  },
) =>
  h.div
    .attr('role', 'group')
    .attr('aria-label', 'قالب‌بندی نوشته')
    .class('note-tools')
    .children(
      formats.map(({ format, label, path }) =>
        actionButton(h, {
          variant: 'ghost',
          ariaLabel: label,
          title: label,
          disabled: options.disabled,
          onClick: options.onFormat(format),
        }).children(
          h.svg
            .class('size-5')
            .attr('aria-hidden', 'true')
            .attr('viewBox', '0 0 24 24')
            .attr('fill', 'none')
            .attr('stroke', 'currentColor')
            .attr('stroke-linecap', 'round')
            .attr('stroke-linejoin', 'round')
            .attr('stroke-width', format === 'bold' ? '3' : '1.85')
            .children(h.path.attr('d', path)),
        ),
      ),
      options.onConvert === undefined
        ? undefined
        : actionButton(h, {
            variant: 'ghost',
            class: 'note-convert',
            ariaLabel: 'تبدیل انتخاب…',
            title: 'تبدیل متن انتخاب‌شده به کار یا خرید',
            disabled: options.disabled,
            onClick: options.onConvert,
          }).children(
            sparklesIcon(h, 'size-5'),
            h.span.children('تبدیل انتخاب…'),
          ),
    )
