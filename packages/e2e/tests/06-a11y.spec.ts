import AxeBuilder from '@axe-core/playwright'
import type { Page } from '@playwright/test'
import type { AxeResults, Result } from 'axe-core'

import { expect, test, WEB_URL } from './support'

/**
 * The single accessibility pass from the verification strategy (#81/#86).
 *
 * One axe run per primary route, in the signed-in shell a real user sees, plus
 * the two guest screens. It is a *gate*, not an audit: the assertion is zero
 * WCAG 2.1 A/AA violations, so a regression fails the nightly run the same way
 * a broken flow does.
 *
 * What axe cannot see stays manual (the two-user acceptance week in
 * `docs/verification.md`): keyboard-only ordering, focus visibility on touch,
 * screen-reader phrasing in Persian, and RTL reading order.
 */

const describeViolation = (violation: Result): string => {
  const nodes = violation.nodes
    .slice(0, 3)
    .map(node => `      ${node.target.join(' ')}`)
    .join('\n')
  const more =
    violation.nodes.length > 3
      ? `\n      …and ${violation.nodes.length - 3} more`
      : ''
  return [
    `  ${violation.id} (${violation.impact ?? 'n/a'}): ${violation.help}`,
    `    ${violation.helpUrl}`,
    nodes + more,
  ].join('\n')
}

const expectNoViolations = (results: AxeResults, route: string): void => {
  const violations = results.violations.filter(
    violation => violation.impact !== 'minor',
  )
  const report = violations.map(describeViolation).join('\n\n')
  expect(
    violations.map(violation => violation.id),
    violations.length === 0
      ? ''
      : `${route}: ${violations.length} accessibility violation(s)\n\n${report}`,
  ).toEqual([])
}

const audit = async (page: Page, route: string): Promise<void> => {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze()
  expectNoViolations(results, route)
}

/**
 * The signed-in destinations, in navigation order. `main` must be visible, so
 * a screen that failed to render fails here instead of passing an empty audit.
 */
const SIGNED_IN_ROUTES: ReadonlyArray<readonly [path: string, name: string]> = [
  ['/today', 'today'],
  ['/calendar', 'calendar'],
  ['/tasks', 'tasks'],
  ['/habits', 'habits'],
  ['/lists', 'lists'],
  ['/notes', 'notes'],
  ['/notes/trash', 'notes trash'],
  ['/budget', 'budget'],
  ['/push-health', 'push health'],
  ['/reminders', 'reminders'],
  ['/settings', 'settings'],
  ['/household', 'household'],
  ['/capture', 'capture'],
]

for (const [path, name] of SIGNED_IN_ROUTES) {
  test(`a11y: ${name} has no A/AA violations`, async ({ alicePage }) => {
    await alicePage.goto(path)
    await expect(alicePage.locator('main')).toBeVisible()
    // Let the local-first screen settle: an optimistic row that appears after
    // the audit would otherwise be audited on the next run only.
    await alicePage.waitForTimeout(500)
    await audit(alicePage, path)
  })
}

test('a11y: login has no A/AA violations', async ({ browser }) => {
  const context = await browser.newContext({ baseURL: WEB_URL })
  try {
    const page = await context.newPage()
    await page.goto('/login')
    await expect(page.locator('main')).toBeVisible()
    await audit(page, '/login')
  } finally {
    await context.close()
  }
})

test('a11y: register has no A/AA violations', async ({ browser }) => {
  const context = await browser.newContext({ baseURL: WEB_URL })
  try {
    const page = await context.newPage()
    await page.goto('/register')
    await expect(page.locator('main')).toBeVisible()
    await audit(page, '/register')
  } finally {
    await context.close()
  }
})

test('note edits survive immediate navigation, reopen and sync at phone widths', async ({
  alicePage: page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/notes')
  await page.getByRole('button', { name: 'یادداشت تازه' }).first().click()
  await page.locator('#create-note-body').fill('خرید\n- [ ] Milk')
  await page.getByRole('button', { name: 'ساختن یادداشت', exact: true }).click()
  await page.waitForURL(/\/notes\/[^/]+$/)
  const url = page.url()
  const edit = async () => {
    const button = page.getByRole('button', { name: 'ویرایش', exact: true })
    await button.or(page.locator('#note-title')).first().waitFor()
    if (await button.isVisible()) await button.click()
  }
  await edit()
  await audit(page, 'note editor')
  for (const ms of [0, 40, 260, 800]) {
    const title = 'خرید ' + ms
    const text = 'فهرست ' + ms + '\n- [ ] Milk\nhttps://example.test/abc'
    await page.locator('#note-title').fill(title)
    await page.locator('#note-body').fill(text)
    if (ms > 0) await page.waitForTimeout(ms)
    await page
      .locator('main a[href="/notes"]')
      .first()
      .evaluate(element => {
        if (element instanceof HTMLElement) element.click()
      })
    await page.waitForURL('**/notes')
    await page.goto(url)
    await edit()
    await expect(page.locator('#note-title')).toHaveValue(title)
    await expect(page.locator('#note-body')).toHaveValue(text)
  }
  await page.getByRole('button', { name: 'خواندن', exact: true }).click()
  await audit(page, 'note reader')
  for (const path of [
    '/notes',
    '/today',
    '/calendar',
    '/budget',
    '/lists',
    '/habits',
  ]) {
    await page.goto(path)
    await expect(page.locator('main')).toBeVisible()
    await page.waitForTimeout(300)
    if (path === '/notes') await audit(page, 'populated notes')
    for (const width of [320, 390, 430, 768, 1440]) {
      await page.setViewportSize({ width, height: 844 })
      await expect
        .poll(
          () =>
            page.evaluate(
              () => document.documentElement.scrollWidth - window.innerWidth,
            ),
          { message: path + ' ' + width, timeout: 2500 },
        )
        .toBeLessThanOrEqual(1)
    }
  }
})
