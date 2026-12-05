/**
 * Story 13.29: "Fora do link" on a Marcos row whose milestone stays out of the public link,
 * with the reason in a tooltip. The row is a button, so the marker can't hold its own
 * focusable control: the tooltip opens on hover and when the row gets keyboard focus, and the
 * reason is also in the row's accessible name. Left out of the PDF export (client-facing).
 */
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge, Tooltip } from '../../design-system'
import type { PublicLinkExclusion } from '../../lib/items'

export function PublicLinkMarker({ reason }: { reason: PublicLinkExclusion }) {
  const { t } = useTranslation('project')
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLSpanElement>(null)

  useEffect(() => {
    const row = ref.current?.closest('button')
    if (!row) return
    const onFocus = () => {
      try {
        setOpen(row.matches(':focus-visible'))
      } catch {
        setOpen(false) // engines without :focus-visible: hover still works
      }
    }
    const onBlur = () => setOpen(false)
    row.addEventListener('focus', onFocus)
    row.addEventListener('blur', onBlur)
    return () => {
      row.removeEventListener('focus', onFocus)
      row.removeEventListener('blur', onBlur)
    }
  }, [])

  const text = t(`timeline.publicLink.reason.${reason}`)
  return (
    <Tooltip content={text} open={open} onOpenChange={setOpen}>
      <span ref={ref} className="inline-flex print:hidden" data-export-exclude data-public-link-exclusion={reason}>
        <Badge tone="neutral">{t('timeline.publicLink.marker')}</Badge>
        <span className="sr-only">{text}</span>
      </span>
    </Tooltip>
  )
}
