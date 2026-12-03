import * as RadixTooltip from '@radix-ui/react-tooltip'
import { useState, type ReactNode } from 'react'
import { cn } from '../cn'
import { Icons } from '../icons'

export interface TooltipProps {
  content: ReactNode
  children: ReactNode
  side?: 'top' | 'right' | 'bottom' | 'left'
  /** Controlled open state (InfoTip opens on tap too) */
  open?: boolean
  onOpenChange?: (open: boolean) => void
}

/** Ink tooltip, caption white, radius sm (COMPONENTS.md §2). Needs a TooltipProvider above. */
export function Tooltip({ content, children, side = 'top', open, onOpenChange }: TooltipProps) {
  return (
    <RadixTooltip.Root delayDuration={300} open={open} onOpenChange={onOpenChange}>
      <RadixTooltip.Trigger asChild>{children}</RadixTooltip.Trigger>
      <RadixTooltip.Portal>
        <RadixTooltip.Content
          side={side}
          sideOffset={4}
          className="ds-fade-in z-50 max-w-xs rounded-sm bg-ink px-2 py-1 text-caption text-on-dark"
        >
          {content}
        </RadixTooltip.Content>
      </RadixTooltip.Portal>
    </RadixTooltip.Root>
  )
}

export const TooltipProvider = RadixTooltip.Provider

export interface InfoTipProps {
  /** What the icon explains, read by screen readers (e.g. "Como funciona a revisão") */
  label: string
  content: ReactNode
  side?: TooltipProps['side']
  className?: string
}

/**
 * ⓘ button that explains a feature in a Tooltip (Story 13.22). Opens on hover and keyboard
 * focus like any tooltip, and on tap/click, since touch screens have no hover.
 */
export function InfoTip({ label, content, side, className }: InfoTipProps) {
  const [open, setOpen] = useState(false)
  const Info = Icons.info
  return (
    <Tooltip content={content} side={side} open={open} onOpenChange={setOpen}>
      <button
        type="button"
        aria-label={label}
        onClick={() => setOpen((value) => !value)}
        className={cn(
          'ds-touch inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-sm text-ink-3',
          'transition-colors duration-fast ease-promem hover:text-ink',
          className,
        )}
      >
        <Info className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden />
      </button>
    </Tooltip>
  )
}
