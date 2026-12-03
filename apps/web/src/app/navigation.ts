import { Router } from 'effect/ui'

import { AppRoute } from './routes'

/**
 * The navigation constructors for code that actually navigates.
 *
 * `Router.navigable` closes over the `Push`/`Replace` Commands, so it lives
 * beside the router imports rather than in `routes.ts`, which every page
 * imports just for `href()`. Keeping it out of that module keeps the Command
 * runner out of every page chunk.
 */
export const AppNavigation = Router.navigable(AppRoute)
