import {
  expect,
  pullAll,
  syncStatus,
  tehranToday,
  test,
  uniqueTag,
} from './support'

/** One burst in a single composer. Each destination is deliberately created
 * here even when another gate has already populated the shared household. */
test('Today stores a shopping run, an expense, tasks and a private thought once', async ({
  alicePage: page,
  aliceApi,
  bobApi,
}) => {
  const tag = uniqueTag()
  const list = 'خرید ' + tag
  const category = 'خوراک ' + tag
  const items = ['نان', 'شیر', 'برنج'].map(name => name + ' ' + tag)
  const tasks = ['کار اول', 'کار دوم'].map(name => name + ' ' + tag)
  const thought = 'یادداشت ' + tag + '\n\nپیگیری ایمیل ABC'
  const main = page.getByRole('main')
  const button = (name: string) =>
    main.getByRole('button', { name, exact: true })
  const field = (name: string) =>
    main.getByRole('textbox', { name, exact: true })
  const submit = button('افزودن')

  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/today')
  await expect(syncStatus(page)).toHaveText('همگام')
  await field('چه کاری؟').click()
  // The first receipt must fit without moving the next entry or the agenda.
  const entryPositions = async () => {
    const agenda = main.locator('.agenda')
    return {
      input: await field('چه کاری؟').boundingBox(),
      submit: await submit.boundingBox(),
      agendaTop: await agenda.evaluate(
        element => element.getBoundingClientRect().top,
      ),
    }
  }
  const initial = await entryPositions()
  for (const task of tasks) {
    await field('چه کاری؟').fill(task)
    await field('چه کاری؟').press('Enter')
    await expect(main.getByText(task, { exact: true })).toBeVisible()
    await expect(field('چه کاری؟')).toBeFocused()
    expect(await entryPositions()).toEqual(initial)
  }
  await button('خرید').click()

  if (await button('فهرست تازه').isVisible()) await button('فهرست تازه').click()

  await field('نام فهرست').fill(list)
  await button('ساخت فهرست').click()
  await expect(main.getByRole('combobox', { name: 'انتخاب فهرست' })).toHaveText(
    list,
  )
  for (const item of items) {
    await field('چه چیزی بخریم؟').fill(item)
    await expect(submit).toBeEnabled()
    await field('چه چیزی بخریم؟').press('Enter')
    await expect(field('چه چیزی بخریم؟')).toHaveValue('')
  }
  await button('هزینه').click()
  await field('مبلغ به تومان').fill('۱۲۵٬۰۰۰')

  if (!(await field('نام دستهٔ هزینه').isVisible()))
    await button('جزئیات').click()

  await field('نام دستهٔ هزینه').fill(category)
  await button('ساخت دسته').click()
  await expect(field('نام دستهٔ هزینه')).toBeHidden()
  await expect(field('مبلغ به تومان')).toHaveValue('۱۲۵٬۰۰۰')
  await submit.dblclick()
  await expect(
    main.getByText('بودجه · ' + category, { exact: false }),
  ).toBeVisible()
  await button('یادداشت').click()
  await field('متن یادداشت').fill(thought)
  await field('متن یادداشت').press('Control+Enter')
  await expect(
    main.getByText('یادداشت‌های خصوصی', { exact: false }),
  ).toBeVisible()
  await expect(page).toHaveURL(/\/today$/)
  await expect(syncStatus(page)).toHaveText('همگام')

  const rows = await pullAll(aliceApi)
  const listId = rows.find(
    row => row.entityType === 'list' && row.data.title === list,
  )?.entityId
  const categoryId = rows.find(
    row => row.entityType === 'budgetCategory' && row.data.name === category,
  )?.entityId
  expect(listId).toBeDefined()
  expect(categoryId).toBeDefined()
  const groceries = rows
    .filter(row => row.entityType === 'listItem' && row.data.listId === listId)
    .sort((a, b) => Number(a.data.order) - Number(b.data.order))
  expect(groceries.map(row => row.data.name)).toEqual(items)
  expect(groceries.map(row => row.data.order)).toEqual([1, 2, 3])
  const charges = rows.filter(
    row =>
      row.entityType === 'budgetTransaction' &&
      row.data.categoryId === categoryId,
  )
  expect(charges).toHaveLength(1)
  expect(charges[0]?.data).toMatchObject({
    amount: 125000,
    date: tehranToday(),
  })
  const notes = rows.filter(
    row => row.entityType === 'note' && row.data.plainText === thought,
  )
  expect(notes).toHaveLength(1)
  expect(notes[0]?.data.visibility).toBe('private')
  const other = await pullAll(bobApi)
  expect(other.some(row => row.entityId === notes[0]?.entityId)).toBe(false)
  for (const title of tasks) {
    const matching = other.filter(
      row => row.entityType === 'task' && row.data.title === title,
    )
    expect(matching).toHaveLength(1)
    expect(matching[0]?.data).toMatchObject({
      visibility: 'shared',
      dueDate: tehranToday(),
    })
  }

  for (const width of [320, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 844 })
    await expect(button('ذخیره یادداشت')).toBeInViewport()
    await expect
      .poll(() =>
        page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        ),
      )
      .toBeLessThanOrEqual(0)
  }
  await page.reload()
  await field('چه کاری؟').click()
  await button('خرید').click()
  await expect(main.getByRole('combobox', { name: 'انتخاب فهرست' })).toHaveText(
    list,
  )
})
