/**
 * Export utilities for Milestone Timeline (Story 8.4).
 *
 * Provides PDF and JPEG export using html2canvas + jsPDF.
 * Captures the DOM element directly for WYSIWYG output.
 *
 * Story 13.30: the capture no longer depends on the clone iframe loading the app CSS
 * by itself (when that request fails, the export comes out unstyled). The CSS rules the
 * page already has are written into the clone, the fonts are awaited, and html2canvas's
 * baseline probe is kept away from Tailwind's `img { display: block }`.
 */

import html2canvas from 'html2canvas'
import { jsPDF } from 'jspdf'
import i18n, { dateLocale } from '../i18n'

/**
 * Format current date as YYYY-MM-DD for file names.
 */
function formatFileDate(): string {
  return new Date().toISOString().split('T')[0]
}

/**
 * Header line with today's date in the current language.
 */
function exportedOnText(): string {
  const date = new Date().toLocaleDateString(dateLocale(), {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  })
  return i18n.t('milestones:export.exportedOn', { date })
}

/**
 * The 1x1 image html2canvas 1.4.1 puts next to a sample text, in the live document, to
 * find the text baseline. Tailwind's preflight makes every `img` a block, which pushes the
 * probe onto its own line: html2canvas then draws all text too low and the bottom of
 * badges and pills gets clipped. Pinned to html2canvas 1.4.1 (`SMALL_IMAGE` in its source).
 */
const HTML2CANVAS_PROBE_IMAGE = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'

/** CSS text of a stylesheet, or null when the browser does not let us read it (cross-origin). */
function stylesheetText(sheet: CSSStyleSheet): string | null {
  try {
    return Array.from(sheet.cssRules, rule => rule.cssText).join('\n')
  } catch {
    return null
  }
}

/**
 * Replace each `<link rel="stylesheet">` of the clone with a `<style>` holding the rules
 * the live page already loaded, so the clone never has to fetch the CSS again.
 * (html2canvas already does this for `<style>` elements, but not for links.)
 * Links whose rules can't be read (cross-origin) are left as they are.
 */
export function inlineStylesheets(
  clonedDoc: Document,
  sourceSheets: ArrayLike<CSSStyleSheet> = document.styleSheets
): void {
  const byHref = new Map<string, string>()
  Array.from(sourceSheets).forEach(sheet => {
    if (!sheet.href) return
    const css = stylesheetText(sheet)
    if (css !== null) byHref.set(sheet.href, css)
  })
  clonedDoc.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet"]').forEach(link => {
    const css = byHref.get(link.href)
    if (css === undefined) return
    const style = clonedDoc.createElement('style')
    style.setAttribute('data-export-inline-css', link.getAttribute('href') ?? '')
    style.textContent = css
    link.replaceWith(style)
  })
}

/**
 * Load in the clone the font faces the live page uses, so text is laid out with the brand
 * font (otherwise the clone measures with a fallback font while the canvas draws with the
 * real one: overlapping or cut text). A face that fails to load falls back quietly.
 */
async function loadFonts(clonedDoc: Document): Promise<void> {
  const fonts = clonedDoc.fonts
  if (!fonts || !document.fonts) return
  const used: string[] = []
  document.fonts.forEach(face => {
    if (face.status === 'loaded') {
      used.push(`${face.style} ${face.weight} 16px "${face.family.replace(/["']/g, '')}"`)
    }
  })
  await Promise.allSettled(used.map(font => fonts.load(font)))
  await fonts.ready
}

/**
 * Prepare a cloned DOM tree for export:
 * - Write the page's CSS into the clone (Story 13.30)
 * - Remove elements marked with data-export-exclude (filter bars, star toggles, Today marker)
 * - Remove text truncation so full milestone statements are visible
 * - Set a minimum width to ensure wide layout
 * - Wait for the brand font in the clone
 */
async function prepareForExport(clonedEl: HTMLElement): Promise<void> {
  const doc = clonedEl.ownerDocument

  inlineStylesheets(doc)

  // Remove elements marked for export exclusion
  doc.querySelectorAll('[data-export-exclude]').forEach(el => el.remove())

  // Remove text truncation classes so full milestone text is visible
  doc.querySelectorAll('.truncate').forEach(el => {
    el.classList.remove('truncate')
    el.classList.add('whitespace-nowrap')
  })
  // Remove max-width constraints that clip milestone text
  doc.querySelectorAll('[class*="max-w-xs"], [class*="max-w-md"]').forEach(el => {
    el.classList.forEach(cls => {
      if (cls.startsWith('max-w-') || cls.includes(':max-w-')) {
        el.classList.remove(cls)
      }
    })
  })

  // Ensure the cloned element is wide enough for full content
  clonedEl.style.minWidth = '1600px'

  await loadFonts(doc)
}

/**
 * Render the element to a canvas. Waits for the page fonts first and, during the capture
 * only, keeps html2canvas's baseline probe inline (see HTML2CANVAS_PROBE_IMAGE).
 */
async function captureElement(element: HTMLElement): Promise<HTMLCanvasElement> {
  if (document.fonts) await document.fonts.ready
  const probeFix = document.createElement('style')
  probeFix.setAttribute('data-export-probe-fix', '')
  probeFix.textContent = `img[src="${HTML2CANVAS_PROBE_IMAGE}"]{display:inline !important}`
  document.head.appendChild(probeFix)
  try {
    return await html2canvas(element, {
      scale: 2,
      backgroundColor: '#FFFFFF',
      useCORS: true,
      logging: false,
      windowWidth: 1800,
      onclone: (_doc, clonedEl) => prepareForExport(clonedEl),
    })
  } finally {
    probeFix.remove()
  }
}

/**
 * Export the milestone timeline element as a PDF file.
 *
 * - A4 portrait with 20mm margins
 * - Header: project name + export date
 * - Footer: page number + "Generated by DecisionLog"
 * - 2x scale for retina quality
 * - Multi-page support for tall timelines
 */
export async function exportAsPDF(element: HTMLElement, projectName: string): Promise<void> {
  const canvas = await captureElement(element)

  const pdf = new jsPDF('p', 'mm', 'a4')
  const pageWidth = pdf.internal.pageSize.getWidth()
  const pageHeight = pdf.internal.pageSize.getHeight()
  const margin = 20
  const imgWidth = pageWidth - margin * 2
  const imgHeight = (canvas.height * imgWidth) / canvas.width

  const headerHeight = 28 // space for header text
  const footerHeight = 15 // space for footer text
  const usableHeight = pageHeight - headerHeight - footerHeight

  // If content fits on one page
  if (imgHeight <= usableHeight) {
    // Header
    pdf.setFontSize(12)
    pdf.text(projectName, margin, 15)
    pdf.setFontSize(8)
    pdf.text(exportedOnText(), margin, 20)

    // Timeline image
    pdf.addImage(
      canvas.toDataURL('image/jpeg', 0.95),
      'JPEG',
      margin,
      headerHeight,
      imgWidth,
      imgHeight
    )

    // Footer
    pdf.setFontSize(8)
    pdf.text(
      i18n.t('milestones:export.footerSingle', { appName: i18n.t('common:appName') }),
      margin,
      pageHeight - 10
    )
  } else {
    // Multi-page: slice the canvas into page-sized chunks
    const totalPages = Math.ceil(imgHeight / usableHeight)
    const sliceHeight = Math.ceil(canvas.height / totalPages)

    for (let page = 0; page < totalPages; page++) {
      if (page > 0) pdf.addPage()

      // Header
      pdf.setFontSize(12)
      pdf.text(projectName, margin, 15)
      pdf.setFontSize(8)
      pdf.text(exportedOnText(), margin, 20)

      // Slice canvas for this page
      const sliceCanvas = document.createElement('canvas')
      sliceCanvas.width = canvas.width
      const thisSliceHeight = Math.min(sliceHeight, canvas.height - page * sliceHeight)
      sliceCanvas.height = thisSliceHeight

      const ctx = sliceCanvas.getContext('2d')
      if (ctx) {
        ctx.fillStyle = '#FFFFFF'
        ctx.fillRect(0, 0, sliceCanvas.width, sliceCanvas.height)
        ctx.drawImage(
          canvas,
          0,
          page * sliceHeight,
          canvas.width,
          thisSliceHeight,
          0,
          0,
          canvas.width,
          thisSliceHeight
        )
      }

      const sliceImgHeight = (thisSliceHeight * imgWidth) / canvas.width
      pdf.addImage(
        sliceCanvas.toDataURL('image/jpeg', 0.95),
        'JPEG',
        margin,
        headerHeight,
        imgWidth,
        sliceImgHeight
      )

      // Footer
      pdf.setFontSize(8)
      pdf.text(
        i18n.t('milestones:export.footerMulti', {
          page: page + 1,
          total: totalPages,
          appName: i18n.t('common:appName'),
        }),
        margin,
        pageHeight - 10
      )
    }
  }

  pdf.save(`${projectName}-milestones-${formatFileDate()}.pdf`)
}

/**
 * Export the milestone timeline element as a JPEG image.
 *
 * - 2x scale for retina quality
 * - White background
 * - 90% JPEG compression
 * - Wide rendering to avoid text truncation
 */
export async function exportAsJPEG(element: HTMLElement, projectName: string): Promise<void> {
  const canvas = await captureElement(element)

  const link = document.createElement('a')
  link.download = `${projectName}-milestones-${formatFileDate()}.jpg`
  link.href = canvas.toDataURL('image/jpeg', 0.9)
  link.click()
}
