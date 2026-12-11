import { describe, expect, it } from 'vitest'
import { patternFamiliesOf } from './patterns'

describe('patternFamiliesOf', () => {
  it('maps damask and ornamental motifs to the ornamental family', () => {
    expect(patternFamiliesOf('classic white damask pattern')).toContain('ornamental')
    expect(patternFamiliesOf('Classic ornamental motifs paired with Sage Green')).toContain(
      'ornamental',
    )
    expect(patternFamiliesOf('Heritage Motif 7-Piece Set – Sage Green')).toContain('ornamental')
  })

  it('maps botanical, floral, geometric, abstract and plain terms', () => {
    expect(patternFamiliesOf('botanical leaf print')).toContain('botanical')
    expect(patternFamiliesOf('dense orange floral petals')).toContain('floral')
    expect(patternFamiliesOf('Greek key geometric grid')).toContain('geometric')
    expect(patternFamiliesOf('soft watercolour marble')).toContain('abstract')
    expect(patternFamiliesOf('Crisp White minimalist solid colour')).toContain('plain')
  })
})
