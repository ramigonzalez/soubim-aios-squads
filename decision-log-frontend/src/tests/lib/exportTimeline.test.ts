/**
 * Story 13.30: the export no longer depends on the clone loading the app CSS by itself.
 * html2canvas is mocked: the mock builds a "clone" document, runs `onclone` on it like the
 * library does, and records what the clone looks like when html2canvas would render it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import html2canvas from 'html2canvas'
import { exportAsJPEG, exportAsPDF, inlineStylesheets } from '../../lib/exportTimeline'

vi.mock('html2canvas', () => ({ default: vi.fn() }))
vi.mock('jspdf', () => ({
  jsPDF: class {
    internal = { pageSize: { getWidth: () => 210, getHeight: () => 297 } }
    setFontSize() {}
    text() {}
    addImage() {}
    addPage() {}
    save() {}
  },
}))

// The fake clone documents carry a stylesheet link; happy-dom must not try to fetch it
// (and its "loading is disabled" notice for that link is test noise).
const happyDOM = (window as unknown as { happyDOM?: { settings: { disableCSSFileLoading: boolean } } }).happyDOM
if (happyDOM) happyDOM.settings.disableCSSFileLoading = true
const consoleError = console.error.bind(console)
const isLinkLoadNotice = (arg: unknown) => String(arg).includes('CSS file loading is disabled')

const capture = vi.mocked(html2canvas)
const APP_CSS_URL = `${window.location.origin}/assets/index-abc123.css`
const APP_RULES = ['.flex { display: flex; }', '.text-ink { color: rgb(26, 26, 26); }']

/** A stylesheet as the live page sees it in document.styleSheets. */
function sheet(href: string | null, rules: string[] | 'cross-origin'): CSSStyleSheet {
  return {
    href,
    get cssRules() {
      if (rules === 'cross-origin') throw new DOMException('Cannot access rules', 'SecurityError')
      return rules.map(cssText => ({ cssText }))
    },
  } as unknown as CSSStyleSheet
}

/** The document html2canvas would clone: the app stylesheet link plus the Marcos timeline. */
function cloneDocument(): { doc: Document; target: HTMLElement } {
  const doc = new DOMParser().parseFromString(
    `<!doctype html><html><head><link rel="stylesheet" crossorigin href="${APP_CSS_URL}"></head><body></body></html>`,
    'text/html'
  )
  doc.body.innerHTML = `
    <header data-export-exclude><button>Exportar PDF</button></header>
    <div id="target">
      <div data-export-exclude>filtros</div>
      <ol>
        <li>Estudo Preliminar
          <button>Marco de exemplo <span data-export-exclude>Fora do link</span></button>
          <div role="note" data-export-exclude>HOJE · 04/12</div>
          <span class="truncate max-w-xs">Texto longo do marco</span>
        </li>
      </ol>
    </div>`
  return { doc, target: doc.getElementById('target') as HTMLElement }
}

function fakeCanvas(): HTMLCanvasElement {
  return { width: 1600, height: 400, toDataURL: () => 'data:image/jpeg;base64,AAAA' } as unknown as HTMLCanvasElement
}

describe('Story 13.30 — export keeps its styles in any browser', () => {
  let probeFixDuringCapture: string | null
  let cloned: { doc: Document; target: HTMLElement }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation((...args) => {
      if (!isLinkLoadNotice(args[0])) consoleError(...args)
    })
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    vi.spyOn(document, 'styleSheets', 'get').mockReturnValue([sheet(APP_CSS_URL, APP_RULES)] as unknown as StyleSheetList)
    probeFixDuringCapture = null
    capture.mockImplementation(async (_el, options) => {
      probeFixDuringCapture = document.querySelector('style[data-export-probe-fix]')?.textContent ?? null
      cloned = cloneDocument()
      await options?.onclone?.(cloned.doc, cloned.target)
      return fakeCanvas()
    })
  })
  afterEach(() => vi.restoreAllMocks())

  it('writes the page CSS into the clone instead of its stylesheet link', async () => {
    await exportAsJPEG(document.createElement('div'), 'Casa Exemplo')

    const { doc } = cloned
    expect(doc.querySelector('link[rel~="stylesheet"]')).toBeNull()
    const inline = doc.querySelector('style[data-export-inline-css]')
    expect(inline?.getAttribute('data-export-inline-css')).toBe(APP_CSS_URL)
    expect(inline?.textContent).toBe(APP_RULES.join('\n'))
    expect(inline?.parentElement).toBe(doc.head)
  })

  it('removes every element marked data-export-exclude (header, filters, "Fora do link", "Hoje")', async () => {
    await exportAsJPEG(document.createElement('div'), 'Casa Exemplo')

    const { doc, target } = cloned
    expect(doc.querySelectorAll('[data-export-exclude]')).toHaveLength(0)
    expect(doc.body.textContent).not.toMatch(/Exportar PDF|filtros|Fora do link|HOJE/)
    expect(target.textContent).toContain('Marco de exemplo')
  })

  it('still un-truncates text and widens the clone', async () => {
    await exportAsJPEG(document.createElement('div'), 'Casa Exemplo')

    const text = cloned.doc.querySelector('span')!
    expect(text.className).toBe('whitespace-nowrap')
    expect(cloned.target.style.minWidth).toBe('1600px')
  })

  it('keeps html2canvas baseline probe inline during the capture only', async () => {
    await exportAsJPEG(document.createElement('div'), 'Casa Exemplo')

    expect(probeFixDuringCapture).toContain('img[src="data:image/gif;base64,')
    expect(probeFixDuringCapture).toContain('display:inline !important')
    expect(document.querySelector('style[data-export-probe-fix]')).toBeNull()
  })

  it('uses the same capture for the PDF', async () => {
    await exportAsPDF(document.createElement('div'), 'Casa Exemplo')

    expect(capture).toHaveBeenCalledTimes(1)
    expect(cloned.doc.querySelector('style[data-export-inline-css]')?.textContent).toBe(APP_RULES.join('\n'))
    expect(cloned.doc.querySelectorAll('[data-export-exclude]')).toHaveLength(0)
  })

  it('rejects when the capture fails and leaves no probe style behind (the header shows the retry toast)', async () => {
    capture.mockRejectedValueOnce(new Error('canvas failed'))

    await expect(exportAsJPEG(document.createElement('div'), 'Casa Exemplo')).rejects.toThrow('canvas failed')
    expect(document.querySelector('style[data-export-probe-fix]')).toBeNull()
  })

  describe('inlineStylesheets', () => {
    it('leaves a link alone when its rules cannot be read (cross-origin)', () => {
      const { doc } = cloneDocument()
      inlineStylesheets(doc, [sheet(APP_CSS_URL, 'cross-origin')])

      expect(doc.querySelector('link[rel~="stylesheet"]')).not.toBeNull()
      expect(doc.querySelector('style')).toBeNull()
    })

    it('ignores <style> sheets (html2canvas already copies those) and unrelated links', () => {
      const { doc } = cloneDocument()
      inlineStylesheets(doc, [sheet(null, ['.a { color: red; }']), sheet(`${window.location.origin}/other.css`, ['.b { color: blue; }'])])

      expect(doc.querySelector('link[rel~="stylesheet"]')).not.toBeNull()
      expect(doc.querySelector('style')).toBeNull()
    })
  })
})
