import type { Locator } from '@playwright/test'

import { expect, syncStatus, test, WEB_URL } from './support'

// Browser scroll to reveal a control is independent of its layout position.
const geometry = (controls: Locator) =>
  controls.evaluateAll(elements =>
    elements.map(element => {
      const { x, y, width, height } = element.getBoundingClientRect()
      return [x + scrollX, y + scrollY, width, height].map(Math.round)
    }),
  )

test('settings controls stay put and open beside the field on phone and desktop', async ({
  alicePage: page,
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.goto('/settings')

  const week = page.locator('#settings-week-start')
  const digits = page.locator('#settings-digits')
  const options = page.getByRole('listbox')

  await expect(week).toBeVisible()
  await page.evaluate(() => document.fonts.ready)

  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 844 })
    await week.evaluate(element => element.scrollIntoView({ block: 'center' }))
    const before = await week.boundingBox()

    if (!before) throw new Error('Missing week field')

    await week.click()
    await expect(options).toBeVisible()
    await expect
      .poll(async () => {
        const after = await week.boundingBox()
        const popup = await options.boundingBox()
        return (
          after !== null &&
          popup !== null &&
          Math.abs(after.y - before.y) < 1 &&
          Math.abs(after.x - before.x) < 1 &&
          Math.abs(after.width - popup.width) < 1 &&
          Math.abs(after.x - popup.x) < 1 &&
          (popup.y >= after.y + after.height ||
            popup.y + popup.height <= after.y)
        )
      })
      .toBe(true)
    await page.keyboard.press('Escape')
    await expect(week).toBeFocused()
    await expect(options).toBeHidden()

    await digits.press('ArrowDown')
    await page.keyboard.press('End')
    await page.keyboard.press('Enter')
    await expect(digits).toContainText('لاتین')
    await expect(options).toBeHidden()
    await expect(digits).toBeFocused()
  }
})

test('time zone suggestions support keyboard picking and free text', async ({
  alicePage: page,
}) => {
  await page.goto('/settings')
  const zone = page.getByLabel('منطقه‌ی زمانی (IANA)', { exact: true })
  await zone.fill('Berli')
  await expect(
    page.getByRole('option', { name: 'Europe/Berlin' }),
  ).toBeVisible()
  await zone.press('ArrowDown')
  await zone.press('Enter')
  await expect(zone).toHaveValue('Europe/Berlin')
  await expect(page.getByRole('listbox')).toBeHidden()
  await zone.fill('Etc/GMT+3')
  await zone.press('Tab')
  await expect(zone).toHaveValue('Etc/GMT+3')
  await expect(page.getByRole('listbox')).toBeHidden()
})

test('pressing a button and opening a time dialog never scale their content', async ({
  alicePage: page,
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/today')
  const details = page.getByRole('button', { name: 'جزئیات', exact: true })
  await details.hover()
  await page.mouse.down()
  try {
    const press = await details.evaluate(element => {
      const css = getComputedStyle(element)
      return {
        scale: css.scale,
        transform: css.transform,
        moving: element
          .getAnimations()
          .some(
            animation =>
              animation instanceof CSSTransition &&
              ['scale', 'transform'].includes(animation.transitionProperty),
          ),
      }
    })
    expect(press).toEqual({ scale: 'none', transform: 'none', moving: false })
  } finally {
    await page.mouse.up()
  }

  await page.getByRole('button', { name: 'افزودن ساعت' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog).not.toHaveCSS(
    'transition-property',
    /transform|scale|all/,
  )
  const before = await geometry(dialog)
  const hour = dialog.getByRole('textbox').first()
  await hour.fill('')
  await expect(hour).toHaveAttribute('aria-invalid', 'true')
  expect(await geometry(dialog)).toEqual(before)
  await hour.fill('09')
  expect(await geometry(dialog)).toEqual(before)
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
})

test('mobile More opens above its tab and dismisses on Escape or a second tap', async ({
  alicePage: page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/today')
  const more = page.getByRole('button', { name: 'بیشتر', exact: true })
  const panel = page.locator('.more-positioner .menu-panel')
  await more.click()
  await expect(panel).toBeVisible()
  await expect
    .poll(async () => {
      const tab = await more.boundingBox()
      const menu = await panel.boundingBox()
      if (!tab || !menu) return false
      const center = tab.x + tab.width / 2
      const gap = tab.y - menu.y - menu.height
      return (
        menu.x < center && center < menu.x + menu.width && gap > 0 && gap <= 12
      )
    })
    .toBe(true)
  await page.keyboard.press('Escape')
  await expect(panel).toBeHidden()
  await expect(more).toBeFocused()
  await more.click()
  await expect(panel).toBeVisible()
  await more.click()
  await expect(panel).toBeHidden()
})

test('registration validation leaves every input and the submit button in place', async ({
  browser,
}) => {
  const page = await browser.newPage({
    baseURL: WEB_URL,
    viewport: { width: 320, height: 844 },
  })
  try {
    await page.goto('/register')
    const submit = page.locator('button[type="submit"]')
    await expect(submit).toBeVisible()
    const controls = page.locator('form input, form button')
    const before = await geometry(controls)
    await submit.click()
    await expect(page.getByRole('alert').first()).toBeVisible()
    expect(await geometry(controls)).toEqual(before)
  } finally {
    await page.close()
  }
})

test('connection state and time zone validation do not move Settings controls', async ({
  alicePage: page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/settings')
  await expect(syncStatus(page)).toHaveText('همگام')
  const zone = page.locator('#settings-timezone')
  const week = page.locator('#settings-week-start')
  const save = page.getByRole('button', { name: 'ذخیره‌ی تنظیمات نمایش' })
  await expect(week).toBeVisible()
  const controls = zone.or(week).or(save)
  const before = await geometry(controls)
  const account = page.getByRole('button', { name: 'حساب کاربری' })
  const anchor = await account.boundingBox()
  await page.context().setOffline(true)
  try {
    await expect(syncStatus(page)).toHaveText('آفلاین')
    expect(await account.boundingBox()).toEqual(anchor)
    await zone.fill('Mars/Olympus')
    await zone.press('Tab')
    await save.click()
    await expect(zone).toHaveAttribute('aria-invalid', 'true')
    expect(await geometry(controls)).toEqual(before)
    await zone.fill('Asia/Tehran')
    await zone.press('Tab')
    await expect(zone).not.toHaveAttribute('aria-invalid', 'true')
    expect(await geometry(controls)).toEqual(before)
  } finally {
    await page.context().setOffline(false)
  }
})
