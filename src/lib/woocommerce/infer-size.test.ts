import { describe, expect, it } from 'vitest'
import { inferSize } from './infer-size'

describe('inferSize', () => {
  it('reads the SKU token before the piece count', () => {
    expect(inferSize({ sku: 'L1-PC-AP-AG-QN-5P' })?.sizeSlug).toBe('queen')
    expect(inferSize({ sku: 'L3-CF-PMS-BG-DB-4P' })?.sizeSlug).toBe('double')
    expect(inferSize({ sku: 'L4-PC-HM-STG-SK-7P' })?.sizeSlug).toBe('super-king')
    expect(inferSize({ sku: 'L4-PC-HM-STG-K-7P' })?.sizeSlug).toBe('king')
    expect(inferSize({ sku: 'L2-CF-PMS-BG-KG-4P' })?.sizeSlug).toBe('king')
  })

  it('uses a queen-only category when the SKU has no size token', () => {
    expect(
      inferSize({
        sku: 'AP-AG',
        categories: [
          { name: '100% Cotton Collection', slug: '3d-print-cotton-250-tc-queen-only-5-piece-sets' },
        ],
      })?.sizeSlug,
    ).toBe('queen')
  })

  it('uses an exclusive description phrase and ignores a size chart', () => {
    expect(
      inferSize({
        text: 'Mattress fit Single Double Queen King. Size: Queen only. Sized for Queen beds.',
      })?.sizeSlug,
    ).toBe('queen')
    expect(inferSize({ text: 'Compare Single, Double, Queen and King measurements.' })).toBeNull()
  })
})
