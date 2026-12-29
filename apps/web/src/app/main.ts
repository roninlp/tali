import { Effect, Layer } from 'effect'
import { BrowserHost, BrowserRouter } from 'effect/ui/html'
import { Toaster } from 'effect/ui/kit'

import { App, appProps } from './App'
import { CredentialDeriver } from './credentials'
import { PushService } from './data/push'
import { Sync } from './data/sync'
import { AppRoute } from './routes'
import { SessionStore } from './session'

/**
 * The Effect UI browser entry.
 *
 * It provides only platform Layers: the Router over `window.history` and the
 * session store the root reads before its first render.
 * Feature Layers are provided by the components that own them. The Effect
 * DevTools tracer is a development-only Layer. The `import.meta.env.DEV`
 * branch is static, so a production build drops the module and its chunk.
 */
const devTools = import.meta.env.DEV
  ? Layer.unwrap(
      Effect.tryPromise(() =>
        import('./devtools').then(module => module.devToolsLayer(true)),
      ).pipe(Effect.orElseSucceed(() => Layer.empty)),
    )
  : Layer.empty

const Main = BrowserHost.mount(
  App,
  appProps,
  document.getElementById('root')!,
).pipe(
  Layer.provide([
    BrowserRouter.layer({ routes: AppRoute }),
    SessionStore.layer,
    // Sync and Push are built beside the mount, not inside it, so they need
    // the browser host for the document's `Query.Connectivity` and
    // `Query.Visibility`. Without it both read the always-true defaults and
    // never see the device go offline, come back, or hide the tab.
    Layer.mergeAll(Sync.layer, PushService.layer).pipe(
      Layer.provide(BrowserHost.layer()),
    ),
    Toaster.layer,
    CredentialDeriver.layer,
    devTools,
  ]),
)

// Share the deployed Worker's retry budget. A disconnected device should
// keep the current view until a retry can reach the new deployment.
window.addEventListener('vite:preloadError', event => {
  const recover = () => {
    try {
      const key = 'tali:asset-heal'
      const attempts = Number(sessionStorage.getItem(key) ?? 0)

      if (attempts >= 2) return
      sessionStorage.setItem(key, String(attempts + 1))
      location.reload()
    } catch {
      // Storage disabled. Automatic reload would have no durable loop guard.
    }
  }

  if (navigator.onLine) recover()
  else {
    event.preventDefault()
    window.addEventListener('online', recover, { once: true })
  }
})

Layer.launch(Main).pipe(Effect.runFork)
