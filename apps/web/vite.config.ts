import { createHash } from 'node:crypto'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { defineConfig, lazyPlugins } from 'vite-plus'

import tailwindcss from '@tailwindcss/vite'

/**
 * `/household`, `/push-health`, and `/reminders` are SPA routes whose prefixes
 * also belong to the api Worker. A browser navigation gets the app; API calls
 * still proxy.
 */
const spaDocumentBypass = (request: {
  method?: string
  headers: { accept?: string }
}) =>
  request.method === 'GET' &&
  request.headers.accept?.includes('text/html') === true
    ? '/index.html'
    : undefined

export default defineConfig({
  plugins: lazyPlugins(() => [
    tailwindcss(),
    {
      name: 'tali-offline-shell',
      apply: 'build',
      async writeBundle(options, bundle) {
        const dir = options.dir ?? 'dist'
        const paths = [
          'index.html',
          'theme-boot.js',
          'manifest.webmanifest',
          ...(await readdir(join(dir, 'icons'))).map(name => 'icons/' + name),
          ...Object.keys(bundle).filter(
            file => file.startsWith('assets/') && !file.endsWith('.map'),
          ),
        ]
        const files = await Promise.all(
          paths.sort().map(async path => {
            const bytes = await readFile(join(dir, path))
            return {
              url: path === 'index.html' ? '/' : '/' + path,
              integrity:
                'sha256-' + createHash('sha256').update(bytes).digest('base64'),
            }
          }),
        )
        const worker = await readFile(
          new URL('./public/sw.js', import.meta.url),
          'utf8',
        )
        const version = createHash('sha256')
          .update(JSON.stringify(files))
          .update(worker)
          .digest('hex')
          .slice(0, 20)
        await writeFile(
          join(dir, 'sw.js'),
          'self.TALI_BUILD = ' +
            JSON.stringify({ version, files }) +
            '\n' +
            worker,
        )
      },
    },
  ]),
  optimizeDeps: {
    // `effect/schema` arrives through `@tali/domain`'s branded ids. The Vite 8
    // optimizer chokes when it bundles `effect` and `effect/schema` as two
    // entries, so leave the subpath unbundled in dev. That means the RPC client
    // can decode a domain Model class with a second Schema instance; callers
    // that need the returned row should treat a missing `Model` variant field
    // as "wait for the sync pull" (see the calendar's scope command).
    exclude: ['effect/schema'],
  },
  server: {
    // The api Worker owns :8787. Pin the app to its own port so the two
    // origins stay explicit, exactly like the deployed service-binding split.
    port: 3001,
    strictPort: true,
    // Keep the browser on :3001 while the api Worker stays on :8787. This
    // mirrors the deployed `/api/*` service-binding hop: one origin for the
    // app, no CORS allowlist to widen, and cookies behave like production.
    // Paths are the api Worker's public routes (see apps/api/src/http-layer.ts).
    proxy: {
      '/auth': 'http://localhost:8787',
      '/health': 'http://localhost:8787',
      // `/household` is both the SPA onboarding route and the API's create
      // endpoint.
      '/household': {
        target: 'http://localhost:8787',
        bypass: spaDocumentBypass,
      },
      // `/push-health` shares the `/push` prefix with the push API.
      '/push': {
        target: 'http://localhost:8787',
        bypass: spaDocumentBypass,
      },
      '/preferences': 'http://localhost:8787',
      '/search': 'http://localhost:8787',
      // `/today` is both the dashboard route and the read-model endpoint.
      '/today': {
        target: 'http://localhost:8787',
        bypass: spaDocumentBypass,
      },
      // `/reminders` is both the SPA route a notification tap opens and the
      // respond endpoint the service worker flushes queued actions to.
      '/reminders': {
        target: 'http://localhost:8787',
        bypass: spaDocumentBypass,
      },
      '/rpc': 'http://localhost:8787',
      '/sync': 'http://localhost:8787',
      // The calendar's server read models. Both are API-only paths, so no
      // document bypass is needed.
      '/week': 'http://localhost:8787',
      '/month': 'http://localhost:8787',
    },
  },
  test: {
    include: ['src/**/*.{test,spec}.ts', 'worker.test.ts'],
    environment: 'happy-dom',
  },
})
