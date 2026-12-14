import { expect } from '@playwright/test'
import {
  BASE,
  HOUSEHOLD_HEADING,
  PASSWORD,
  createHousehold,
  isExpectedNetworkNoise,
  launchApp,
  log,
  preflight,
  register,
  waitForHeading,
} from './smoke-support.mjs'

/**
 * The P2.4 sync smoke check against the Effect UI app on :3001.
 *
 * Run `pnpm dev` first. The script registers an account through the Vite
 * proxy, creates a household, writes one task online, switches the browser to
 * the app's offline state, writes a second task, reloads twice, reconnects,
 * and verifies:
 *
 * - both rows survive the offline reload from IndexedDB;
 * - the status pill reports "آفلاین" while the API is cut and "همگام" after
 *   reconnecting;
 * - both rows reached the server's pull feed;
 * - a second signed-in device pulls both rows.
 */

const stamp = Date.now()
const email = `sync+${stamp}@example.com`
const onlineTitle = `نان ${stamp}`
const offlineTitle = `شیر ${stamp}`

const { browser, context, page, consoleErrors, pageErrors, close } =
  await launchApp(isExpectedNetworkNoise)

const status = () => page.locator("header span[role='status']")
const todayList = target => target.getByRole('list', { name: 'کارهای امروز' })
const taskList = () => todayList(page)
const waitForStatus = async text => {
  await status().filter({ hasText: text }).waitFor({ timeout: 30_000 })
}

/**
 * Today's quick-add, as the gate flow drives it: the floating «ساختن چیز تازه»
 * menu → «کار تازه», due «امروز», so the task lands in «کارهای امروز».
 */
const addTask = async title => {
  await page.getByRole('button', { name: 'ساختن چیز تازه' }).click()
  await page.getByRole('menuitem', { name: 'کار تازه' }).click()
  const dialog = page.getByRole('dialog', { name: 'کار تازه' })
  await dialog.getByLabel('عنوان کار').fill(title)
  await dialog.getByRole('button', { name: 'موعد' }).click()
  const picker = page.getByRole('dialog', { name: 'انتخاب تاریخ موعد' })
  await picker.getByRole('button', { name: 'امروز', exact: true }).click()
  await picker.getByRole('button', { name: 'تأیید' }).click()
  await expect(picker).toBeHidden()
  await dialog.getByRole('button', { name: 'ساختن', exact: true }).click()
  await expect(dialog).toBeHidden()
  await taskList().filter({ hasText: title }).waitFor({ timeout: 15_000 })
}

const pullAll = async request => {
  const rows = []
  let cursor = 0

  for (;;) {
    const response = await request.get(
      `${BASE}/sync/pull?cursor=${cursor}&limit=500`,
    )
    if (!response.ok()) {
      throw new Error(`pull failed: ${response.status()}`)
    }
    const body = await response.json()
    rows.push(...body.items)
    if (!body.hasMore) return rows
    cursor = body.nextCursor
  }
}

try {
  await preflight()

  await register('مالک', email)
  await page.waitForURL(`${BASE}/household`, { timeout: 20_000 })
  await waitForHeading(HOUSEHOLD_HEADING)
  await createHousehold(`خانه ${stamp}`)
  await page.getByRole('button', { name: 'ادامه به امروز' }).click()
  await page.waitForURL(`${BASE}/today`, { timeout: 15_000 })
  await waitForHeading('امروز')
  await waitForStatus('همگام')
  log('sign-in lands on /today with a synced status')

  await addTask(onlineTitle)
  await waitForStatus('همگام')
  log('an online quick-add is acknowledged and the queue drains')

  // The SW keeps only a built app shell, not Vite's dev modules, so a real
  // offline reload cannot load the document in dev. Flip navigator.onLine (the app's own signal) and cut the API
  // paths instead; Vite still serves the document.
  await context.addInitScript(() => {
    let online = false
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      get: () => online,
    })
    window.__taliSetOnline = next => {
      online = next
      window.dispatchEvent(new Event(next ? 'online' : 'offline'))
    }
  })
  await context.route(/\/auth\//, route => route.abort('connectionrefused'))
  await context.route(/\/sync\/(pull|push|bootstrap)/, route =>
    route.abort('connectionrefused'),
  )
  await context.route(/\/rpc$/, route => route.abort('connectionrefused'))
  await page.reload()
  await waitForHeading('امروز')
  await waitForStatus('آفلاین')
  await taskList().filter({ hasText: onlineTitle }).waitFor({ timeout: 15_000 })
  log('the acknowledged task survives an offline reload from IndexedDB')

  await addTask(offlineTitle)
  await waitForStatus('آفلاین')
  log('an offline quick-add is written locally while the API is unreachable')

  await page.reload()
  await waitForHeading('امروز')
  await taskList().filter({ hasText: onlineTitle }).waitFor({ timeout: 15_000 })
  await taskList()
    .filter({ hasText: offlineTitle })
    .waitFor({ timeout: 15_000 })
  await waitForStatus('آفلاین')
  log('both tasks survive a second offline reload')

  await context.unroute(/\/auth\//)
  await context.unroute(/\/sync\/(pull|push|bootstrap)/)
  await context.unroute(/\/rpc$/)
  await page.evaluate(() => window.__taliSetOnline(true))
  await waitForStatus('همگام')
  log('reconnecting drains the outbox and returns to the synced status')

  const rows = await pullAll(context.request)
  const titles = rows
    .filter(row => row.entityType === 'task')
    .map(row => row.data.title)
  if (!titles.includes(onlineTitle) || !titles.includes(offlineTitle)) {
    throw new Error(
      `the server feed is missing a task: ${JSON.stringify(titles)}`,
    )
  }
  log('both tasks reached the household sync feed')

  const second = await browser.newContext({
    locale: 'fa-IR',
    timezoneId: 'Asia/Tehran',
    viewport: { width: 1280, height: 800 },
  })
  const secondPage = await second.newPage()
  try {
    await secondPage.goto(`${BASE}/login`)
    await secondPage.getByLabel('ایمیل').fill(email)
    await secondPage.getByLabel('گذرواژه').fill(PASSWORD)
    await secondPage.getByRole('button', { name: 'ورود' }).click()
    await secondPage.waitForURL(`${BASE}/today`, { timeout: 20_000 })
    await todayList(secondPage)
      .filter({ hasText: onlineTitle })
      .waitFor({ timeout: 20_000 })
    await todayList(secondPage)
      .filter({ hasText: offlineTitle })
      .waitFor({ timeout: 20_000 })
    log('a second device pulls both tasks and converges')
  } finally {
    await second.close()
  }

  await page.reload()
  await waitForHeading('امروز')
  // The init script starts every document offline; a reload must reconnect
  // explicitly, exactly like the real browser's online event.
  await page.evaluate(() => window.__taliSetOnline(true))
  await taskList().filter({ hasText: onlineTitle }).waitFor({ timeout: 15_000 })
  await taskList()
    .filter({ hasText: offlineTitle })
    .waitFor({ timeout: 15_000 })
  await waitForStatus('همگام')
  log('a final online reload still renders both rows and stays synced')

  if (consoleErrors.length > 0) {
    throw new Error(`Console errors:\n${consoleErrors.join('\n')}`)
  }
  if (pageErrors.length > 0) {
    throw new Error(`Page errors:\n${pageErrors.join('\n')}`)
  }

  console.log('SYNC SMOKE PASS')
} finally {
  await close()
}
