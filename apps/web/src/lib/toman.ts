const DECIMAL_DIGIT_OFFSET = 0x06f0
const ARABIC_DIGIT_OFFSET = 0x0660
const PERSIAN_DIGIT_ZERO = 0x06f0
const PERSIAN_DIGIT_NINE = 0x06f9
const ARABIC_DIGIT_ZERO = 0x0660
const ARABIC_DIGIT_NINE = 0x0669

const latinizeDigits = (value: string): string =>
  [...value]
    .map(character => {
      const code = character.charCodeAt(0)

      if (code >= PERSIAN_DIGIT_ZERO && code <= PERSIAN_DIGIT_NINE) {
        return String(code - DECIMAL_DIGIT_OFFSET)
      }

      if (code >= ARABIC_DIGIT_ZERO && code <= ARABIC_DIGIT_NINE) {
        return String(code - ARABIC_DIGIT_OFFSET)
      }

      return character
    })
    .join('')

/**
 * Parse a whole-toman amount typed with Latin, Persian or Arabic digits and
 * optional grouping separators. Zero is accepted; callers decide whether the
 * field requires a positive amount.
 */
export const parseTomanInput = (raw: string): number | null => {
  const normalized = latinizeDigits(raw).replace(/[,\s٬،_]/g, '')

  if (!/^\d+$/.test(normalized)) {
    return null
  }

  const amount = Number(normalized)

  return Number.isSafeInteger(amount) ? amount : null
}
