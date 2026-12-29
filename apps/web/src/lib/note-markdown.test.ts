import { describe, expect, test } from 'vite-plus/test'

import { noteTextFromBody, textToNoteBody } from './note-body'
import {
  cleanPreview,
  formatSelection,
  inlineSpans,
  noteLine,
  toggleChecklist,
} from './note-markdown'

describe('Markdown reader', () => {
  test('preserves long mixed-script source including blank lines while toggling one marker', () => {
    const source =
      '# رشت\n\n- [ ] می‌روم به API-12\n- [x] ☕️\n\n' + 'ن'.repeat(16000) + '\n'

    expect(noteLine('# رشت').kind).toBe('heading')
    expect(noteLine('1. نان').kind).toBe('ordered')
    expect(noteLine('- [x] ☕️').checked).toBe(true)
    const toggled = toggleChecklist(source, 2)
    expect(toggled).toBe(source.replace('[ ]', '[x]'))
    expect(toggleChecklist(noteTextFromBody(textToNoteBody(toggled)), 2)).toBe(
      source,
    )
  })
  test('only turns valid absolute HTTP links into anchors, retaining arbitrary markup literally', () => {
    const source =
      '[ناامن](javascript:alert(1)) <script>a</script> [سفر](https://example.com/سفر)'

    expect(inlineSpans(source).filter(span => span.kind === 'link')).toEqual([
      { kind: 'link', text: 'سفر', href: 'https://example.com/سفر' },
    ])
    expect(cleanPreview('# **تیتر**\n- [x] *متن*')).toBe('تیتر متن')
  })
  test('formats selected lines without touching adjacent lines or Persian half-spaces', () => {
    const source = 'نان\nمی‌روم\nAPI-۱\nبعد'
    const range = formatSelection(source, 4, source.indexOf('بعد'), 'check')
    expect(range.value).toBe('- [ ] می‌روم\n- [ ] API-۱')
    expect(source.slice(range.end)).toBe('\nبعد')
    const bold = formatSelection(source, 4, source.indexOf('\nAPI'), 'bold')
    expect(bold.value).toBe('**می‌روم**')
  })
})
