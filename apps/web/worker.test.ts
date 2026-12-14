import { describe, expect, it, vi } from 'vite-plus/test'

import worker from './worker'

/**
 * The deployed web Worker's stale-asset answer. A tab left open across a
 * deploy asks for a chunk the new build no longer has; the Worker must hand
 * back a module that reloads into the new shell without touching the service
 * worker, whose registration carries the Web Push subscription.
 */

const htmlShell = () =>
  new Response('<!doctype html>', {
    headers: { 'content-type': 'text/html; charset=utf-8' },
  })

const env = {
  API: { fetch: () => Promise.resolve(new Response('api')) },
  ASSETS: { fetch: () => Promise.resolve(htmlShell()) },
}

const recoveryModule = async (): Promise<string> => {
  const response = await worker.fetch(
    new Request('https://tali.example/assets/page-old.js'),
    env,
  )

  expect(response.headers.get('content-type')).toContain('text/javascript')
  expect(response.headers.get('cache-control')).toBe('no-store')

  return response.text()
}

/** Run the module against a fake tab: its session storage and its reload. */
const runInTab = (source: string, storage: Map<string, string>) => {
  const reload = vi.fn()

  const sessionStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  }

  new Function('sessionStorage', 'location', source)(sessionStorage, {
    reload,
  })

  return reload
}

describe('worker stale-asset recovery', () => {
  it('reloads without clearing caches or unregistering the service worker', async () => {
    const source = await recoveryModule()

    expect(source).not.toContain('unregister')
    expect(source).not.toContain('caches')

    const storage = new Map<string, string>()

    expect(runInTab(source, storage)).toHaveBeenCalledOnce()
    expect(runInTab(source, storage)).toHaveBeenCalledOnce()
    // The attempt guard stops a reload loop when the new build is broken too.
    expect(runInTab(source, storage)).not.toHaveBeenCalled()
  })

  it('serves a present asset unchanged', async () => {
    const script = new Response('export {}', {
      headers: { 'content-type': 'text/javascript' },
    })

    const response = await worker.fetch(
      new Request('https://tali.example/assets/page-new.js'),
      { ...env, ASSETS: { fetch: () => Promise.resolve(script) } },
    )

    expect(await response.text()).toBe('export {}')
  })
})
