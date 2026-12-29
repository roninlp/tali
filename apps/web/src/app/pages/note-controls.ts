import { Array, Option, Schema } from 'effect'
import { Html } from 'effect/ui/html'
import { Menu, Select } from 'effect/ui/kit'

import { buildVariantInsensitivePattern } from '@tali/domain'

import { type NoteSearchSegment } from '../../lib/note-search'
import type { TagRow } from '../../mirror'
import { pendingIdsOf } from '../../mirror'
import { Preferences } from '../../preferences-model'
import { moreIcon, checkIcon, chevronDownIcon } from '../ui/icons'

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
              .class('float-card w-56 p-1')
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
          menu.popup(h.div.class('float-card w-56 p-1')).children(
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
