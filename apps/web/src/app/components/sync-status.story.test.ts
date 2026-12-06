import { Effect } from 'effect'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { it } from '@effect/vitest'

import { initialSnapshot } from '../data/sync'
import { SyncPill } from './sync-status'

const synced = {
  ...initialSnapshot(),
  status: 'ready' as const,
  hasHousehold: true,
  isOnline: true,
}

it.effect('announces the sync state, not each pass', () =>
  Effect.gen(function* () {
    const scene = yield* HtmlScene.make(SyncPill, {})

    scene.loaded('mirror', synced)
    scene.expect(HtmlLocator.role('status')).toHaveText('همگام')

    // A pass starting shows the "…" without touching the live region.
    scene.loaded('mirror', { ...synced, isSyncing: true })
    scene.expect(HtmlLocator.role('status')).toHaveText('همگام')
    scene.expect(Locator.text('…')).toExist()
  }),
)
