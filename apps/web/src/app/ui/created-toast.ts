import { Option, Schema } from 'effect'

import { AppRoute } from '../routes'

/**
 * The "created" toast convention shared by the Today page, the toast host and
 * the root.
 *
 * Today posts a success toast after every create, naming the new entity in
 * the toast id. The host draws an «باز کردن» action for the kinds that do not
 * appear on the dashboard (note, event, occasion); the action's click reaches
 * the root, which parses the id back into the route to open. Task and habit
 * creates stay action-less: their rows are already on screen.
 */

const ToastKind = Schema.Literals([
  'task',
  'habit',
  'event',
  'occasion',
  'note',
])

type ToastKind = typeof ToastKind.Type

const PREFIX = 'today-created:'

export const createdToastId = (kind: ToastKind, entityId: string): string =>
  `${PREFIX}${kind}:${entityId}`

const asKind = Schema.decodeUnknownOption(ToastKind)

/** The route an «باز کردن» action opens, or `none` for an action-less toast. */
export const createdToastTarget = (id: string): Option.Option<AppRoute> => {
  if (!id.startsWith(PREFIX)) {
    return Option.none()
  }

  const [kindRaw, ...rest] = id.slice(PREFIX.length).split(':')
  const entityId = rest.join(':')

  if (entityId === '') {
    return Option.none()
  }

  return Option.match(asKind(kindRaw), {
    onNone: () => Option.none(),
    onSome: kind => {
      if (kind === 'note') {
        return Option.some(AppRoute.Note({ params: { noteId: entityId } }))
      }

      if (kind === 'event' || kind === 'occasion') {
        return Option.some(AppRoute.Calendar())
      }

      return Option.none()
    },
  })
}
