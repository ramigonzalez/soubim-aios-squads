/**
 * Meeting summary (Source.ai_summary) as blocks (Story 13.22).
 *
 * Since 13.22 the extraction prompt writes one context line, then "Decisões" and
 * "Pendências" with `- ` list lines. Older summaries are one paragraph; they come
 * back as a single text block.
 */

export type SummaryBlock =
  | { kind: 'text'; text: string }
  | { kind: 'list'; heading?: string; items: string[] }

const LIST_LINE = /^\s*-\s+(.*)$/
const HEADING_MAX = 40

const isHeading = (line: string) => line.length <= HEADING_MAX && !/[.!?]$/.test(line)

export function parseSummary(summary?: string | null): SummaryBlock[] {
  const blocks: SummaryBlock[] = []
  let text: string[] = []
  const flushText = () => {
    if (text.length) blocks.push({ kind: 'text', text: text.join('\n') })
    text = []
  }
  for (const raw of (summary ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    const bullet = LIST_LINE.exec(raw)
    if (bullet) {
      const last = blocks[blocks.length - 1]
      if (!text.length && last?.kind === 'list') {
        last.items.push(bullet[1].trim())
        continue
      }
      // a short single line right before the list ("Decisões") is its heading
      const heading = text.length === 1 && isHeading(text[0]) ? text[0].replace(/:$/, '') : undefined
      if (heading === undefined) flushText()
      text = []
      blocks.push({ kind: 'list', heading, items: [bullet[1].trim()] })
    } else if (line) {
      text.push(line)
    } else {
      flushText()
    }
  }
  flushText()
  return blocks
}

/** First line of a summary: the context line, or the start of an older one-paragraph summary. */
export function summaryLead(summary?: string | null): string | undefined {
  const first = (summary ?? '').split(/\r?\n/).find((line) => line.trim())
  return first?.trim() || undefined
}
