import { Effect, Layer } from 'effect'
import { FetchHttpClient } from 'effect/http'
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
 * It provides only platform Layers: the Router over `window.history`, the
 * HTTP client, and the session store the root reads before its first render.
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
    FetchHttpClient.layer,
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

// A route page is a lazy chunk. If the browser cached a failed chunk request,
// Vite reports it here and a reload is the only recovery.
window.addEventListener('vite:preloadError', () => location.reload())

Layer.launch(Main).pipe(Effect.runFork)
