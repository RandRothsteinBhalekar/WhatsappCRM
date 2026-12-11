import { describe, expect, it } from 'vitest'
import {
  buildRestProductsUrl,
  mapRestProduct,
  restAuthorizationHeader,
  stripHtml,
} from './rest-api'

describe('restAuthorizationHeader', () => {
  it('builds a Basic header and does not put the secret on a URL', () => {
    const header = restAuthorizationHeader('test-key', 'test-secret')
    expect(header.startsWith('Basic ')).toBe(true)
    expect(header).not.toContain('test-secret')
    const url = buildRestProductsUrl('https://shop.example', {
      search: 'quilt',
      perPage: 5,
    })
    expect(url.pathname).toBe('/wp-json/wc/v3/products')
    expect(url.searchParams.get('search')).toBe('quilt')
    expect(url.searchParams.get('status')).toBe('publish')
    expect(url.searchParams.has('consumer_key')).toBe(false)
    expect(url.searchParams.has('consumer_secret')).toBe(false)
    expect(url.toString()).not.toContain('test-secret')
  })
})

describe('mapRestProduct', () => {
  it('maps price, stock, permalink, attributes, and strips HTML from the blurb', () => {
    const product = mapRestProduct({
      id: 12,
      name: 'Meadow Sprig 4-Piece Set',
      permalink: 'https://shop.example/product/meadow-sprig/',
      price: '79.99',
      regular_price: '159.99',
      stock_status: 'instock',
      short_description: '<p>Soft cotton&amp;nbsp;feel</p>',
      attributes: [
        { name: 'Size', options: ['Queen'] },
        { name: 'Color', options: ['Blush', 'Olive'] },
        { name: 'Thread Count', options: ['250 TC'] },
      ],
      categories: [{ name: 'Quilt covers' }],
    })
    expect(product).toMatchObject({
      id: 12,
      priceAmount: 79.99,
      priceLabel: '$79.99',
      size: 'Queen',
      sizeSlug: 'queen',
      threadCount: '250 TC',
      inStock: true,
      color: 'blush',
      permalink: 'https://shop.example/product/meadow-sprig/',
    })
    expect(product?.attributesLine).toContain('Color: Blush, Olive')
    expect(product?.attributesLine).toContain('Quilt covers')
    expect(product?.blurb).toBe('Soft cotton feel')
    expect(product?.blurb).not.toContain('<p>')
  })

  it('returns null without a permalink', () => {
    expect(mapRestProduct({ id: 1, name: 'x' })).toBeNull()
  })

  it('reads Queen from the SKU when the Size attribute is empty', () => {
    const product = mapRestProduct({
      id: 1452,
      name: 'Autumn Petals 5-Piece Cotton 3D Set – Autumn Glow',
      permalink: 'https://bajajhomeandliving.com.au/product/autumn-petals-cotton-bedsheet-set/',
      sku: 'L1-PC-AP-AG-QN-5P',
      price: '119.00',
      stock_status: 'instock',
      attributes: [{ name: 'Size', options: [] }],
      categories: [
        { name: '100% Cotton Collection', slug: '3d-print-cotton-250-tc-queen-only-5-piece-sets' },
      ],
      short_description: '<p>autumn florals in burnt orange and golden yellow</p>',
    })
    expect(product?.sizeSlug).toBe('queen')
    expect(product?.blurb).toContain('golden yellow')
  })
})

describe('stripHtml', () => {
  it('drops tags and decodes a common entity', () => {
    expect(stripHtml('<strong>A &amp; B</strong>')).toBe('A & B')
  })
})
