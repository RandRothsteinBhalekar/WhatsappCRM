import { describe, expect, it } from 'vitest'
import { toCatalogueItem } from '@/lib/woocommerce/catalogue'
import { fixtureProduct } from '@/lib/woocommerce/catalogue-fixtures'
import { PHOTO_INTRO_FALLBACK, productImageCaption, stripImagedProducts } from './product-images'

const comforter = toCatalogueItem(
  fixtureProduct(10, 'Coastal Geo Comforter – Oceanic Blue', 'standard', 129),
)
const heritage = toCatalogueItem(
  fixtureProduct(6, 'Heritage Motif 7-Piece Set – Stone Grey', 'king', 155),
)

describe('productImageCaption', () => {
  it('is name, then size and price, then the store link', () => {
    const [name, detail, link] = productImageCaption(comforter).split('\n')
    expect(name).toBe(comforter.name)
    expect(detail).toBe(`${comforter.size} — ${comforter.priceLabel}`)
    expect(link).toBe(comforter.permalink)
  })

  it('marks a sold-out product in the caption', () => {
    const soldOut = toCatalogueItem(
      fixtureProduct(14, 'Herbarium Bloom 4-Piece Set – Nightshade Violet', 'queen', 89, false),
    )
    expect(productImageCaption(soldOut).split('\n')[1]).toBe(
      `${soldOut.size} — ${soldOut.priceLabel} — Out of stock`,
    )
  })
})

describe('stripImagedProducts', () => {
  it('returns the text unchanged when no product is sent as a photo', () => {
    const text = `Here it is: ${comforter.permalink}`
    expect(stripImagedProducts(text, [])).toBe(text)
  })

  it('drops inline bullets for imaged products, keeping the intro', () => {
    const text =
      `Here are some of our comforter designs! 😊 ` +
      `• ${comforter.name} — ${comforter.size} — ${comforter.priceLabel} — ${comforter.permalink} ` +
      `• ${heritage.name} — ${heritage.size} — ${heritage.priceLabel} — ${heritage.permalink}`
    expect(stripImagedProducts(text, [comforter, heritage])).toBe(
      'Here are some of our comforter designs! 😊',
    )
  })

  it('keeps inline bullets for products that are not sent as photos', () => {
    const text =
      `Here are two options: ` +
      `• ${comforter.name} — ${comforter.permalink} ` +
      `• ${heritage.name} — ${heritage.permalink}`
    const out = stripImagedProducts(text, [comforter])
    expect(out).not.toContain(comforter.permalink)
    expect(out).toContain(heritage.permalink)
    expect(out).toContain('Here are two options:')
  })

  it('drops a bullet line about an imaged product and keeps the others', () => {
    const text = [
      'Here are a few:',
      `- ${comforter.name} — ${comforter.permalink}`,
      `- ${heritage.name} — ${heritage.permalink}`,
    ].join('\n')
    expect(stripImagedProducts(text, [comforter])).toBe(
      ['Here are a few:', `- ${heritage.name} — ${heritage.permalink}`].join('\n'),
    )
  })

  it('removes a bare link in prose and the separator before it', () => {
    const text = `Here it is: ${comforter.permalink}`
    const out = stripImagedProducts(text, [comforter])
    expect(out).not.toContain(comforter.permalink)
    expect(out).toBe('Here it is')
  })

  it('matches the link even with trailing punctuation or a different case in the host', () => {
    const shouted = comforter.permalink.replace('shop.example', 'SHOP.example')
    const text = `Lovely choice ${shouted}.`
    expect(stripImagedProducts(text, [comforter])).toBe('Lovely choice')
  })

  it('falls back to the photo intro when nothing meaningful is left', () => {
    const text = `• ${comforter.name} — ${comforter.permalink}`
    expect(stripImagedProducts(text, [comforter])).toBe(PHOTO_INTRO_FALLBACK)
  })
})
