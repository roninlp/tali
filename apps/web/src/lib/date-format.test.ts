import { describe, expect, test } from 'vite-plus/test'

import { dateTimeFormat } from './date-format'

describe('dateTimeFormat', () => {
  test('builds one formatter per locale and options', () => {
    const options = { timeZone: 'Asia/Tehran', hour: '2-digit' } as const

    expect(dateTimeFormat('en-GB', options)).toBe(
      dateTimeFormat('en-GB', { ...options }),
    )
    expect(dateTimeFormat('en-GB', options)).not.toBe(
      dateTimeFormat('en-GB', { ...options, timeZone: 'UTC' }),
    )
  })

  test('rejects an unknown zone like the constructor does', () => {
    expect(() => dateTimeFormat('en-GB', { timeZone: 'Mars/Base' })).toThrow(
      RangeError,
    )
  })
})
