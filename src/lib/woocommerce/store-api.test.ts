import { describe, it, expect } from 'vitest'
import {
  formatProductExcerpt,
  formatStorePrice,
  mapStoreProduct,
} from './store-api'

describe('formatStorePrice', () => {
  it('formats minor units with currency code', () => {
    expect(
      formatStorePrice({
        price: '15500',
        currency_code: 'AUD',
        currency_prefix: '$',
        currency_suffix: '',
        currency_minor_unit: 2,
      }),
    ).toBe('$155.00 AUD')
  })

  it('handles missing prices', () => {
    expect(formatStorePrice(undefined)).toBe('Price unavailable')
  })
})

describe('mapStoreProduct', () => {
  it('maps Store API fields including size slug and image', () => {
    const product = mapStoreProduct({
      id: 4263,
      name: 'Heritage Motif 7-Piece Set – Stone Grey',
      permalink:
        'https://bajajhomeandliving.com.au/product/heritage-motif-7-piece-set-stone-grey/',
      prices: {
        price: '15500',
        currency_code: 'AUD',
        currency_prefix: '$',
        currency_minor_unit: 2,
      },
      is_in_stock: true,
      images: [{ src: 'https://cdn.example/heritage.jpg' }],
      sku: 'HM-KING-SG',
      attributes: [
        {
          name: 'Size',
          taxonomy: 'pa_size',
          terms: [{ name: 'King', slug: 'king' }],
        },
        {
          name: 'Thread Count',
          taxonomy: 'pa_thread-count',
          terms: [{ name: '100% Cotton — 250 TC', slug: '100-cotton-250-tc' }],
        },
      ],
    })
    expect(product).toMatchObject({
      id: 4263,
      size: 'King',
      sizeSlug: 'king',
      threadCount: '100% Cotton — 250 TC',
      inStock: true,
      priceLabel: '$155.00 AUD',
      priceAmount: 155,
      imageUrl: 'https://cdn.example/heritage.jpg',
      sku: 'HM-KING-SG',
    })
  })

  it('returns null when required fields are missing', () => {
    expect(mapStoreProduct({ id: 1, name: 'x' })).toBeNull()
  })
})

describe('formatProductExcerpt', () => {
  it('joins the fields agents see in the prompt', () => {
    const excerpt = formatProductExcerpt({
      id: 1,
      name: 'Heritage Motif',
      permalink: 'https://example.com/p/1',
      priceLabel: '$155.00 AUD',
      priceAmount: 155,
      size: 'King',
      sizeSlug: 'king',
      threadCount: '100% Cotton — 250 TC',
      inStock: true,
    })
    expect(excerpt).toContain('id:1')
    expect(excerpt).toContain('Heritage Motif')
    expect(excerpt).toContain('Size: King')
    expect(excerpt).toContain('$155.00 AUD')
    expect(excerpt).toContain('In stock')
    expect(excerpt).toContain('https://example.com/p/1')
  })
})

describe('mapStoreProduct — missing Size term', () => {
  it('reads Queen from the SKU when pa_size has no terms', () => {
    const product = mapStoreProduct({
      id: 1452,
      name: 'Autumn Petals 5-Piece Cotton 3D Set – Autumn Glow',
      permalink: 'https://bajajhomeandliving.com.au/product/autumn-petals-cotton-bedsheet-set/',
      sku: 'L1-PC-AP-AG-QN-5P',
      prices: { price: '11900', currency_minor_unit: 2, currency_prefix: '$', currency_code: 'AUD' },
      is_in_stock: true,
      short_description:
        '<p>High-definition autumn florals in burnt orange, golden yellow, and earthy beige.</p>',
      attributes: [{ name: 'Size', taxonomy: 'pa_size', terms: [] }],
      categories: [
        { name: '100% Cotton Collection', slug: '3d-print-cotton-250-tc-queen-only-5-piece-sets' },
      ],
    })
    expect(product).toMatchObject({
      id: 1452,
      size: 'Queen',
      sizeSlug: 'queen',
      sku: 'L1-PC-AP-AG-QN-5P',
    })
    expect(product?.blurb).toContain('burnt orange')
    expect(product?.blurb).toContain('golden yellow')
  })

  it('keeps an explicit Size term ahead of the SKU', () => {
    const product = mapStoreProduct({
      id: 9,
      name: 'Heritage Motif 7-Piece Set – Stone Grey',
      permalink: 'https://bajajhomeandliving.com.au/product/heritage-motif/',
      sku: 'L1-PC-HM-SG-QN-7P',
      prices: { price: '15500', currency_minor_unit: 2, currency_prefix: '$' },
      attributes: [{ taxonomy: 'pa_size', terms: [{ name: 'King', slug: 'king' }] }],
    })
    expect(product?.sizeSlug).toBe('king')
  })
})
