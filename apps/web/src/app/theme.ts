import { Option, Schema } from 'effect'

/**
 * The device-local theme choice, shared by the document head and Settings.
 *
 * `theme` is the house palette or `auto`; `mode` is what `auto` follows. The
 * resolved id is written to `<html data-theme>` through `HtmlHead.htmlData`,
 * so every token in `styles.css` follows it without imperative DOM writes.
 * `public/theme-boot.js` applies the same ids before first paint.
 */

export const HOUSE_LIGHT = 'tali'
export const HOUSE_DARK = 'talidark'

export const ThemeId = Schema.Literals([HOUSE_LIGHT, HOUSE_DARK])

export type ThemeId = typeof ThemeId.Type

export const ThemeMode = Schema.Literals(['light', 'dark', 'system'])

export type ThemeMode = typeof ThemeMode.Type

export const ThemeChoice = Schema.Literals(['auto', HOUSE_LIGHT, HOUSE_DARK])

export type ThemeChoice = typeof ThemeChoice.Type

const THEME_KEY = 'tali.theme'
const MODE_KEY = 'tali.mode'

const storage = (): Storage | undefined =>
  typeof localStorage === 'undefined' ? undefined : localStorage

const readKey = (key: string): string | undefined => {
  try {
    return storage()?.getItem(key) ?? undefined
  } catch {
    return undefined
  }
}

const writeKey = (key: string, value: string): void => {
  try {
    storage()?.setItem(key, value)
  } catch {
    return
  }
}

export const parseThemeChoice = (value: string | undefined): ThemeChoice =>
  Option.getOrElse(
    Schema.decodeUnknownOption(ThemeChoice)(value ?? ''),
    () => 'auto',
  )

export const parseThemeMode = (value: string | undefined): ThemeMode =>
  Option.getOrElse(
    Schema.decodeUnknownOption(ThemeMode)(value ?? ''),
    () => 'system',
  )

export const readStoredThemeChoice = (): ThemeChoice =>
  parseThemeChoice(readKey(THEME_KEY))

export const readStoredMode = (): ThemeMode => parseThemeMode(readKey(MODE_KEY))

export const storeThemeChoice = (choice: ThemeChoice): void => {
  writeKey(THEME_KEY, choice)
}

export const storeMode = (mode: ThemeMode): void => {
  writeKey(MODE_KEY, mode)
}

/** The id `<html data-theme>` should carry for the current choice. */
export const resolvedThemeId = (
  choice: ThemeChoice,
  mode: ThemeMode,
  isSystemDark: boolean,
): ThemeId => {
  if (choice !== 'auto') {
    return choice
  }

  if (mode === 'system') {
    return isSystemDark ? HOUSE_DARK : HOUSE_LIGHT
  }

  return mode === 'dark' ? HOUSE_DARK : HOUSE_LIGHT
}
