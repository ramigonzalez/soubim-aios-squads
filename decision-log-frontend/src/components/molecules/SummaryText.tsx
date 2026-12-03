/**
 * A meeting's AI summary (Story 13.22): keeps its line breaks and renders `- ` lines as
 * lists, with the line before a list ("Decisões", "Pendências") as its heading.
 * Older one-paragraph summaries render as one paragraph.
 */
import { cn } from '../../design-system'
import { parseSummary } from '../../lib/summary'

export interface SummaryTextProps {
  summary: string
  /** reading: serif, in the meeting viewer · small: popovers */
  size?: 'reading' | 'small'
  className?: string
}

export function SummaryText({ summary, size = 'reading', className }: SummaryTextProps) {
  const text = size === 'reading' ? 'font-serif text-reading text-ink' : 'text-small text-ink'
  return (
    <div className={cn('flex flex-col gap-3', className)} data-testid="summary-text">
      {parseSummary(summary).map((block, i) =>
        block.kind === 'text' ? (
          <p key={i} className={cn('whitespace-pre-line [text-wrap:pretty]', text)}>
            {block.text}
          </p>
        ) : (
          <div key={i} className="flex flex-col gap-1">
            {block.heading && <p className="text-label uppercase text-ink-2">{block.heading}</p>}
            <ul className={cn('flex list-disc flex-col gap-1 pl-5 [text-wrap:pretty]', text)}>
              {block.items.map((entry, j) => (
                <li key={j}>{entry}</li>
              ))}
            </ul>
          </div>
        ),
      )}
    </div>
  )
}
