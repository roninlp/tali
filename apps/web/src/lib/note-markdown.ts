/** A read-only projection of the editor source. Unknown syntax stays literal. */
export type LineKind =
  | 'heading'
  | 'subheading'
  | 'bullet'
  | 'ordered'
  | 'check'
  | 'paragraph'

export interface NoteLine {
  readonly kind: LineKind
  readonly source: string
  readonly text: string
  readonly checked: boolean
  readonly number: number
}

export const noteLine = (source: string): NoteLine => {
  const match =
    /^(?:((?:[-+*]\s+)?\[([ xX])\])|(#|#{2,6})|([-*+])|(\d{1,9})\.)\s+/.exec(
      source,
    )

  return {
    source,
    kind: match?.[1]
      ? 'check'
      : match?.[3] === '#'
        ? 'heading'
        : match?.[3]
          ? 'subheading'
          : match?.[4]
            ? 'bullet'
            : match?.[5]
              ? 'ordered'
              : 'paragraph',
    checked: match?.[2]?.toLowerCase() === 'x',
    number: Number(match?.[5] ?? '1'),
    text: source.slice(match?.[0].length ?? 0),
  }
}

export const toggleChecklist = (source: string, index: number): string => {
  const lines = source.split('\n')
  const line = noteLine(lines[index] ?? '')

  if (line.kind !== 'check') return source

  lines[index] = line.source.replace(/\[[ xX]\]/, line.checked ? '[ ]' : '[x]')

  return lines.join('\n')
}

export interface InlineSpan {
  readonly text: string
  readonly kind: 'text' | 'bold' | 'italic' | 'link'
  readonly href?: string
}

/** No HTML interpolation. Only absolute HTTP(S) URLs can create anchors. */
export const inlineSpans = (source: string): ReadonlyArray<InlineSpan> => {
  const spans: Array<InlineSpan> = []

  const pattern =
    /\*\*([^*\n]+)\*\*|\*([^*\n]+)\*|\[([^[\]\n]+)\]\((https?:\/\/[^\s()]+)\)/gi

  let offset = 0

  for (const match of source.matchAll(pattern)) {
    if (match.index > offset)
      spans.push({ kind: 'text', text: source.slice(offset, match.index) })

    if (match[1]) spans.push({ kind: 'bold', text: match[1] })
    else if (match[2]) spans.push({ kind: 'italic', text: match[2] })
    else if (match[3] && match[4] && URL.canParse(match[4]))
      spans.push({ kind: 'link', text: match[3], href: match[4] })
    else spans.push({ kind: 'text', text: match[0] })

    offset = match.index + match[0].length
  }

  if (offset < source.length)
    spans.push({ kind: 'text', text: source.slice(offset) })

  return spans
}

export const cleanPreview = (source: string) =>
  source
    .split('\n')
    .map(line =>
      inlineSpans(noteLine(line).text)
        .map(span => span.text)
        .join(''),
    )
    .join(' ')
    .replace(/\s+/gu, ' ')
    .trim()

export type Format =
  | 'heading'
  | 'bold'
  | 'italic'
  | 'bullet'
  | 'ordered'
  | 'check'
  | 'link'

/** Textarea offsets are UTF-16 offsets, as are JS string slices. */
export const formatSelection = (
  source: string,
  start: number,
  end: number,
  format: Format,
) => {
  if (format === 'bold' || format === 'italic' || format === 'link') {
    const marker = format === 'bold' ? '**' : '*'
    const selected = source.slice(start, end)
    const link = format === 'link'

    const value = link
      ? `[${selected}](https://)`
      : `${marker}${selected}${marker}`

    const from = link
      ? selected
        ? start + selected.length + 3
        : start + 1
      : start + marker.length

    return {
      start,
      end,
      value,
      from,
      to: from + (link ? (selected ? 8 : 0) : selected.length),
    }
  }

  const first = start === 0 ? 0 : source.lastIndexOf('\n', start - 1) + 1
  const stop = end > start && source[end - 1] === '\n' ? end - 1 : end
  const next = source.indexOf('\n', stop)
  const last = next < 0 ? source.length : next
  const lines = source.slice(first, last).split('\n').map(noteLine)
  const remove = lines.every(line => line.kind === format)

  const value = lines
    .map((line, i) => {
      const marker = {
        heading: '# ',
        check: '- [ ] ',
        bullet: '- ',
        ordered: `${i + 1}. `,
      }[format]

      return remove
        ? line.text
        : line.kind === format
          ? line.source
          : marker + line.text
    })
    .join('\n')

  return {
    start: first,
    end: last,
    value,
    from: start === end ? first + value.length : first,
    to: first + value.length,
  }
}
