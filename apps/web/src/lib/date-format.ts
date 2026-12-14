/**
 * One `Intl.DateTimeFormat` per locale and options.
 *
 * Constructing a formatter is the slow part (it loads locale and zone data),
 * and the row helpers that format due chips and wall times run per row on
 * every render, some inside a sort comparator. The options are a handful of
 * literals, so their JSON is a cheap, exact key. A zone `Intl` rejects throws
 * here as it would from the constructor, and is never cached.
 */
const formatters = new Map<string, Intl.DateTimeFormat>()

export const dateTimeFormat = (
  locale: string,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat => {
  const key = `${locale}|${JSON.stringify(options)}`
  const cached = formatters.get(key)

  if (cached !== undefined) {
    return cached
  }

  const formatter = new Intl.DateTimeFormat(locale, options)
  formatters.set(key, formatter)

  return formatter
}
