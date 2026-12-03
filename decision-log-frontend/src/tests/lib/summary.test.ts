import { describe, expect, it } from 'vitest'
import { parseSummary, summaryLead } from '../../lib/summary'

const NEW = 'Revisão do pódio com a construtora.\n\nDecisões\n- Concreto C50 nos pilares\n- Manter a malha\n\nPendências\n- Carlos envia o memorial'

describe('parseSummary (Story 13.22)', () => {
  it('splits the context line and the headed lists', () => {
    expect(parseSummary(NEW)).toEqual([
      { kind: 'text', text: 'Revisão do pódio com a construtora.' },
      { kind: 'list', heading: 'Decisões', items: ['Concreto C50 nos pilares', 'Manter a malha'] },
      { kind: 'list', heading: 'Pendências', items: ['Carlos envia o memorial'] },
    ])
  })

  it('keeps an older one-paragraph summary as one text block', () => {
    const legacy = 'Definição da estrutura do pódio. Carlos envia o memorial até sexta.'
    expect(parseSummary(legacy)).toEqual([{ kind: 'text', text: legacy }])
  })

  it('keeps line breaks inside a text block', () => {
    expect(parseSummary('Primeira linha.\nSegunda linha.')).toEqual([{ kind: 'text', text: 'Primeira linha.\nSegunda linha.' }])
  })

  it('omits a list the summary does not have, and accepts a heading with a colon', () => {
    expect(parseSummary('Contexto.\n\nPendências:\n- Enviar memorial')).toEqual([
      { kind: 'text', text: 'Contexto.' },
      { kind: 'list', heading: 'Pendências', items: ['Enviar memorial'] },
    ])
  })

  it('does not take a sentence right before a list as its heading', () => {
    expect(parseSummary('Reunião sobre o pódio.\n- Concreto C50')).toEqual([
      { kind: 'text', text: 'Reunião sobre o pódio.' },
      { kind: 'list', heading: undefined, items: ['Concreto C50'] },
    ])
  })

  it('handles empty and missing summaries', () => {
    expect(parseSummary('')).toEqual([])
    expect(parseSummary(null)).toEqual([])
  })
})

describe('summaryLead', () => {
  it('is the first non-empty line', () => {
    expect(summaryLead(NEW)).toBe('Revisão do pódio com a construtora.')
    expect(summaryLead('\n  Só um parágrafo.  ')).toBe('Só um parágrafo.')
    expect(summaryLead(null)).toBeUndefined()
  })
})
