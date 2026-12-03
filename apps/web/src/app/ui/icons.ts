import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

/**
 * The stroke icon set, ported to the Effect UI HTML vocabulary.
 *
 * Each icon is a plain view function: it reads no Model and emits nothing, so
 * it takes the caller's `h` and returns content for whatever message type the
 * caller is rendering. Sizing and colour stay at the call site through the
 * `className`, exactly as in the Foldkit app.
 */
const strokeIcon = <M>(
  h: Html.H<M>,
  className: string,
  children: ReadonlyArray<View.Content<M>>,
): View.Content<M> =>
  h.svg
    .class(className)
    .attr('aria-hidden', 'true')
    .attr('xmlns', 'http://www.w3.org/2000/svg')
    .attr('viewBox', '0 0 24 24')
    .attr('fill', 'none')
    .attr('stroke', 'currentColor')
    .attr('stroke-width', '1.75')
    .attr('stroke-linecap', 'round')
    .attr('stroke-linejoin', 'round')
    .children(children)

const path = <M>(h: Html.H<M>, d: string): View.Content<M> =>
  h.path.attr('d', d)

export const sunIcon = <M>(h: Html.H<M>, className: string) =>
  strokeIcon(h, className, [
    h.circle.attr('cx', '12').attr('cy', '12').attr('r', '4'),
    path(
      h,
      'M12 2v2M12 20v2M4.93 4.93l1.42 1.42M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41',
    ),
  ])

export const moonIcon = <M>(h: Html.H<M>, className: string) =>
  strokeIcon(h, className, [
    path(h, 'M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5Z'),
  ])

export const todayIcon = <M>(h: Html.H<M>, className: string) =>
  strokeIcon(h, className, [
    h.rect
      .attr('x', '3')
      .attr('y', '4')
      .attr('width', '18')
      .attr('height', '17')
      .attr('rx', '3'),
    path(h, 'M8 2v4M16 2v4M3 10h18M8 14h3M8 17h6'),
  ])

export const calendarIcon = <M>(h: Html.H<M>, className: string) =>
  strokeIcon(h, className, [
    h.rect
      .attr('x', '3')
      .attr('y', '4')
      .attr('width', '18')
      .attr('height', '17')
      .attr('rx', '3'),
    path(h, 'M8 2v4M16 2v4M3 10h18'),
  ])

export const tasksIcon = <M>(h: Html.H<M>, className: string) =>
  strokeIcon(h, className, [
    h.rect
      .attr('x', '3')
      .attr('y', '3')
      .attr('width', '18')
      .attr('height', '18')
      .attr('rx', '4'),
    path(h, 'm8 12 2.5 2.5L16 9'),
  ])

export const habitsIcon = <M>(h: Html.H<M>, className: string) =>
  strokeIcon(h, className, [
    path(h, 'M17 2l4 4-4 4'),
    path(h, 'M3 11v-1a4 4 0 0 1 4-4h14'),
    path(h, 'M7 22l-4-4 4-4'),
    path(h, 'M21 13v1a4 4 0 0 1-4 4H3'),
  ])

export const listsIcon = <M>(h: Html.H<M>, className: string) =>
  strokeIcon(h, className, [
    path(h, 'M8 6h13M8 12h13M8 18h13'),
    path(h, 'M3 6h.01M3 12h.01M3 18h.01'),
  ])

export const moreIcon = <M>(h: Html.H<M>, className: string) =>
  strokeIcon(h, className, [
    h.circle
      .attr('cx', '5')
      .attr('cy', '12')
      .attr('r', '1.5')
      .attr('fill', 'currentColor')
      .attr('stroke', 'none'),
    h.circle
      .attr('cx', '12')
      .attr('cy', '12')
      .attr('r', '1.5')
      .attr('fill', 'currentColor')
      .attr('stroke', 'none'),
    h.circle
      .attr('cx', '19')
      .attr('cy', '12')
      .attr('r', '1.5')
      .attr('fill', 'currentColor')
      .attr('stroke', 'none'),
  ])

export const notesIcon = <M>(h: Html.H<M>, className: string) =>
  strokeIcon(h, className, [
    path(h, 'M6 2h9l5 5v15H6z'),
    path(h, 'M15 2v5h5M9 12h8M9 16h6'),
  ])

export const remindersIcon = <M>(h: Html.H<M>, className: string) =>
  strokeIcon(h, className, [
    path(h, 'M18 8a6 6 0 1 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9'),
    path(h, 'M10 21h4'),
  ])

export const settingsIcon = <M>(h: Html.H<M>, className: string) =>
  strokeIcon(h, className, [
    h.circle.attr('cx', '12').attr('cy', '12').attr('r', '3'),
    path(
      h,
      'M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09A1.7 1.7 0 0 0 9 19.31a1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.7 1.7 0 0 0 .34-1.87 1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.69 9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.69h.08A1.7 1.7 0 0 0 10.08 3.14V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.55 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.31 9v.08a1.7 1.7 0 0 0 1.55 1h.09a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.55 1Z',
    ),
  ])

export const userIcon = <M>(h: Html.H<M>, className: string) =>
  strokeIcon(h, className, [
    h.circle.attr('cx', '12').attr('cy', '8').attr('r', '4'),
    path(h, 'M4 21a8 8 0 0 1 16 0'),
  ])

export const logoutIcon = <M>(h: Html.H<M>, className: string) =>
  strokeIcon(h, className, [
    path(h, 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4'),
    path(h, 'M16 17l5-5-5-5M21 12H9'),
  ])

export const searchIcon = <M>(h: Html.H<M>, className: string) =>
  strokeIcon(h, className, [
    h.circle.attr('cx', '11').attr('cy', '11').attr('r', '7'),
    path(h, 'm20 20-3.5-3.5'),
  ])

export const monitorIcon = <M>(h: Html.H<M>, className: string) =>
  strokeIcon(h, className, [
    h.rect
      .attr('x', '3')
      .attr('y', '4')
      .attr('width', '18')
      .attr('height', '13')
      .attr('rx', '2'),
    path(h, 'M8 21h8M12 17v4'),
  ])

export const checkIcon = <M>(h: Html.H<M>, className: string) =>
  strokeIcon(h, className, [path(h, 'm5 12 4.5 4.5L19 7')])

export const chevronLeftIcon = <M>(h: Html.H<M>, className: string) =>
  strokeIcon(h, className, [path(h, 'M15 18l-6-6 6-6')])

export const chevronRightIcon = <M>(h: Html.H<M>, className: string) =>
  strokeIcon(h, className, [path(h, 'M9 6l6 6-6 6')])

export const closeIcon = <M>(h: Html.H<M>, className: string) =>
  strokeIcon(h, className, [path(h, 'M6 6l12 12M18 6L6 18')])

export const chevronDownIcon = <M>(h: Html.H<M>, className: string) =>
  strokeIcon(h, className, [path(h, 'm6 9 6 6 6-6')])

export const plusIcon = <M>(h: Html.H<M>, className: string) =>
  strokeIcon(h, className, [path(h, 'M12 5v14M5 12h14')])

export const sparklesIcon = <M>(h: Html.H<M>, className: string) =>
  strokeIcon(h, className, [
    path(h, 'M12 3l1.6 4.4L18 9l-4.4 1.6L12 15l-1.6-4.4L6 9l4.4-1.6L12 3Z'),
    path(h, 'M18 15l.8 2.2L21 18l-2.2.8L18 21l-.8-2.2L15 18l2.2-.8L18 15Z'),
  ])
