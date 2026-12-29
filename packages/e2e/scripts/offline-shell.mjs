// Run after a web build. Serve only the built app on loopback. A failed
// replacement must leave every route of the last verified build bootable.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'

const root = fileURLToPath(new URL('../../../apps/web/dist/', import.meta.url))
const types = {
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.html': 'text/html',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
}
let broken = false
const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname
  const file = resolve(root, '.' + (extname(path) ? path : '/index.html'))
  if (!file.startsWith(resolve(root) + sep) || path.startsWith('/api/')) {
    res.writeHead(503).end()
    return
  }
  try {
    let data = await readFile(file)
    if (broken && path === '/sw.js')
      data = data.toString().replace(/"version":"[^"]+"/, '"version":"broken"')
    if (broken && path.includes('/notes-')) data = Buffer.from('bad release')
    res.writeHead(200, {
      'content-type': types[extname(file)] ?? 'application/octet-stream',
      'cache-control': 'no-cache',
    })
    res.end(data)
  } catch {
    res.writeHead(404).end()
  }
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const baseURL = 'http://127.0.0.1:' + server.address().port
const browser = await chromium.launch({
  channel: process.env.E2E_BROWSER_CHANNEL ?? 'chrome',
})
try {
  const context = await browser.newContext({ baseURL })
  const page = await context.newPage()
  page.setDefaultTimeout(12000)
  await page.goto('/today')
  await page.evaluate(async () => {
    localStorage.setItem(
      'tali.session.v1',
      JSON.stringify({
        user: {
          id: 'test',
          email: 'offline@example.test',
          displayName: 'آزمون',
          timeZone: 'Asia/Tehran',
          weekStart: 'saturday',
          digits: 'fa',
        },
        householdId: 'offline',
      }),
    )
    await navigator.serviceWorker.ready
  })
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
  const cached = await page.evaluate(async () => {
    const name = (await caches.keys()).find(key => key.startsWith('tali-app-'))
    return (await (await caches.open(name)).keys()).map(
      request => new URL(request.url).pathname,
    )
  })
  assert(cached.some(path => path.includes('/notes-')))
  assert(!cached.some(path => path.startsWith('/api/')))
  broken = true
  await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready
    const installing = new Promise(resolve => {
      registration.addEventListener('updatefound', () => {
        const worker = registration.installing
        worker.addEventListener('statechange', () => {
          if (worker.state === 'redundant' || worker.state === 'activated')
            resolve(worker.state)
        })
      })
    })
    await registration.update()
    if ((await installing) !== 'redundant')
      throw new Error('incomplete update activated')
  })
  await page.close()
  await context.setOffline(true)
  const cold = await context.newPage()
  cold.setDefaultTimeout(12000)
  await cold.goto('/notes')
  await cold.locator('#root main').waitFor()
  await cold.getByRole('button', { name: 'یادداشت تازه' }).first().click()
  await cold.locator('#create-note-body').fill('یادداشت آفلاین')
  await cold.getByRole('button', { name: 'ساختن یادداشت', exact: true }).click()
  await cold.waitForURL(/\/notes\/[^/]+$/)
  await cold.reload()
  await cold.getByText('یادداشت آفلاین', { exact: true }).first().waitFor()
  for (const path of [
    '/today',
    '/notes',
    '/notes/trash',
    '/habits',
    '/calendar',
    '/lists',
    '/settings',
    '/budget',
    '/push-health',
    '/reminders',
    '/capture',
    '/tasks',
  ]) {
    await cold.setViewportSize({ width: 320, height: 844 })
    await cold.goto(path)
    await cold.locator('main').waitFor()
    await cold.waitForTimeout(300)
    for (const size of ['100%', '200%']) {
      const overflow = await cold.evaluate(size => {
        document.documentElement.style.fontSize = size
        document.documentElement.dataset.theme =
          size === '200%' ? 'talidark' : 'tali'
        return document.documentElement.scrollWidth - window.innerWidth
      }, size)
      assert(
        overflow <= 0,
        path + ' at ' + size + ' overflows by ' + overflow + 'px',
      )
    }
  }
  console.log(
    'Cold offline launch, unvisited route, write, reload and interrupted upgrade passed',
  )
} finally {
  await browser.close()
  server.close()
}
