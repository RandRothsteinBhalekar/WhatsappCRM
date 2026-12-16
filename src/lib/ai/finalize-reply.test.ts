import { describe, expect, it } from 'vitest'
import { toCatalogueItem } from '@/lib/woocommerce/catalogue'
import { fixtureProduct } from '@/lib/woocommerce/catalogue-fixtures'
import { planConversation } from '@/lib/woocommerce/query-planner'
import {
  cleanPhotoIntro,
  finalizeOutbound,
  toWhatsAppText,
} from './finalize-reply'
import { PHOTO_INTRO_FALLBACK, PHOTOS_ALREADY_SENT } from './product-images'

const ink = toCatalogueItem(
  fixtureProduct(100, 'Vintage Ink Bloom 7-Piece Set – Rosewood Petal', 'king', 154.99),
)
const heritage = toCatalogueItem(
  fixtureProduct(6, 'Heritage Motif 7-Piece Set – Stone Grey', 'king', 155),
)
const leafora = toCatalogueItem(
  fixtureProduct(7, 'Leafora Serenity 7-Piece Set – Sage Whisper', 'king', 155),
)
const gridline = toCatalogueItem(
  fixtureProduct(8, 'Gridline Luxe 7-Piece Set – Black & White', 'king', 155),
)
const crimson = toCatalogueItem(
  fixtureProduct(9, 'Crimson Bloom 7-Piece Set – Crisp White', 'super-king', 165),
)
const wildflower = toCatalogueItem(
  fixtureProduct(10, 'Wildflower Whisper 3-Piece Quilt Cover Set – Ivory Bloom', 'queen', 89),
)
const heritageQueen = toCatalogueItem(
  fixtureProduct(11, 'Heritage Motif 7-Piece Set – Sage Green', 'queen', 145),
)

function retrieval(
  items = [ink, heritage],
  opts: {
    wantsPhotos?: boolean
    turns?: string[]
    headline?: string
    photoMatchIds?: number[]
    patch?: (plan: ReturnType<typeof planConversation>) => void
  } = {},
) {
  const plan = planConversation(opts.turns ?? (opts.wantsPhotos ? ['show me pictures'] : ['hi']))
  if (opts.wantsPhotos) plan.wantsPhotos = true
  opts.patch?.(plan)
  return {
    items,
    plan,
    headline: opts.headline ?? 'Here are some products from our store:',
    photoMatchIds: opts.photoMatchIds,
  }
}

describe('toWhatsAppText', () => {
  it('converts markdown bold and links, drops headings and placeholders', () => {
    const out = toWhatsAppText(
      '## Hello\n**Bold** name [Heritage](https://shop.example/p/1) [PRODUCT LINK]',
    )
    expect(out).toContain('*Bold*')
    expect(out).toContain('Heritage: https://shop.example/p/1')
    expect(out).not.toContain('##')
    expect(out).not.toContain('[PRODUCT LINK]')
    expect(out).not.toContain('**')
  })
})

describe('cleanPhotoIntro', () => {
  it('drops empty parentheses left after a stripped link', () => {
    expect(cleanPhotoIntro('This looks like our Vintage Ink Bloom for $154.99 ().')).toBe(
      'This looks like our Vintage Ink Bloom for $154.99.',
    )
  })

  it('collapses a dangling designs-here line to a short ack', () => {
    const out = cleanPhotoIntro('Sure! 😊 You can explore our other designs here')
    expect(out.toLowerCase()).toMatch(/^sure/)
    expect(out).not.toMatch(/\bhere\b/i)
  })
})

describe('finalizeOutbound', () => {
  it('keeps newlines between intro and bullets when stripping IMAGE markers', () => {
    const raw = [
      'Here are a few of our current products:',
      '',
      `• ${heritage.name} — ${heritage.permalink}`,
      `[[IMAGE:${heritage.id}]]`,
    ].join('\n')
    const out = finalizeOutbound({ text: raw, retrieval: retrieval([heritage]) })
    expect(out.text).not.toMatch(/products:\s*•/)
    expect(out.images).toHaveLength(1)
    expect(out.images[0].item.id).toBe(heritage.id)
  })

  it('removes empty () after stripping an imaged product link (screenshot bug)', () => {
    const raw = `This looks like our ${ink.name} for $154.99 (${ink.permalink}).\n[[IMAGE:${ink.id}]]`
    const out = finalizeOutbound({ text: raw, retrieval: retrieval([ink]) })
    expect(out.text).not.toContain('()')
    expect(out.text).not.toContain(ink.permalink)
    expect(out.images).toHaveLength(1)
  })

  it('auto-attaches photos when wantsPhotos and the model forgot IMAGE markers', () => {
    const out = finalizeOutbound({
      text: 'Sure, here are a few options.',
      retrieval: retrieval([ink, heritage], { wantsPhotos: true }),
      wantsPhotos: true,
    })
    expect(out.images.length).toBeGreaterThan(0)
    expect(out.images.length).toBeLessThanOrEqual(3)
    expect(out.text).toBeTruthy()
    expect(out.text).not.toBe(PHOTO_INTRO_FALLBACK)
    expect(out.text.toLowerCase()).not.toBe('sure')
  })

  it('replaces a bare Sure with a descriptive photo intro', () => {
    const out = finalizeOutbound({
      text: `Sure\n[[IMAGE:${ink.id}]]`,
      retrieval: retrieval([ink], {
        turns: ['Customer sent a product photo.\n[Closest catalogue match: Vintage Ink Bloom]'],
        photoMatchIds: [ink.id],
        patch: (p) => {
          p.photo = { colors: ['white'], patterns: ['floral'], matchNames: [ink.name] }
        },
      }),
    })
    expect(out.text).toMatch(/looks like our/i)
    expect(out.text).not.toMatch(/^sure$/i)
    expect(out.images).toHaveLength(1)
  })

  it('photo match keeps only the match and drops alternative product lines', () => {
    const raw = [
      `This looks like our ${ink.name}:`,
      `• ${crimson.name} — ${crimson.permalink}`,
      `• ${wildflower.name} — ${wildflower.permalink}`,
      `[[IMAGE:${ink.id}]]`,
      `[[IMAGE:${crimson.id}]]`,
    ].join('\n')
    const out = finalizeOutbound({
      text: raw,
      retrieval: retrieval([ink, crimson, wildflower], {
        photoMatchIds: [ink.id],
        patch: (p) => {
          p.photo = { colors: ['white'], patterns: ['floral'], matchNames: [ink.name] }
        },
      }),
    })
    expect(out.images).toHaveLength(1)
    expect(out.images[0].item.id).toBe(ink.id)
    expect(out.text).not.toContain('Crimson')
    expect(out.text).not.toContain('Wildflower')
    expect(out.text).not.toContain(crimson.permalink)
  })

  it('other-design turn tops up to 3 distinct designs', () => {
    const out = finalizeOutbound({
      text: `Sure\n[[IMAGE:${heritage.id}]]`,
      retrieval: retrieval([heritage, leafora, gridline, ink], {
        turns: ['different products?'],
        patch: (p) => {
          p.relation = { kind: 'other_design', keepColor: false }
          p.wantsPhotos = true
        },
      }),
      wantsPhotos: true,
    })
    expect(out.images.length).toBe(3)
    const designs = new Set(out.images.map((i) => i.item.design.toLowerCase()))
    expect(designs.size).toBe(3)
    expect(out.text).toMatch(/other designs/i)
  })

  it('never re-sends a photo already delivered', () => {
    const out = finalizeOutbound({
      text: `Here are more\n[[IMAGE:${heritage.id}]]\n[[IMAGE:${leafora.id}]]`,
      retrieval: retrieval([heritage, leafora, gridline], { wantsPhotos: true }),
      wantsPhotos: true,
      sentPhotoUrls: [heritage.permalink],
    })
    expect(out.images.every((i) => i.item.id !== heritage.id)).toBe(true)
    expect(out.images.map((i) => i.item.id)).not.toContain(heritage.id)
  })

  it('drops wrong-size photos when plan.sizeSlugs is set', () => {
    const out = finalizeOutbound({
      text: `[[IMAGE:${crimson.id}]]\n[[IMAGE:${heritage.id}]]`,
      retrieval: retrieval([crimson, heritage], {
        turns: ['king quilt covers'],
        patch: (p) => {
          p.sizeSlugs = ['king']
          p.wantsPhotos = true
        },
      }),
      wantsPhotos: true,
    })
    expect(out.images.every((i) => i.item.sizeSlug === 'king')).toBe(true)
    expect(out.images.map((i) => i.item.id)).not.toContain(crimson.id)
  })

  it('names the attached match when the model named a different product', () => {
    const raw =
      'This looks like our Meadow Blossom Drift 5-Piece Set – Desert Bloom. Would you like to see similar designs?'
    const out = finalizeOutbound({
      text: raw,
      retrieval: retrieval([leafora], {
        turns: [
          'Customer sent a product photo. Caption: In this pattern and color?\n' +
            '[Photo looks like: Colour: cream; Pattern: floral]\n' +
            `[Closest catalogue match: ${leafora.name}]`,
        ],
        photoMatchIds: [leafora.id],
        patch: (p) => {
          p.photo = { colors: ['beige'], patterns: ['floral'], matchNames: [leafora.name] }
        },
      }),
      sentPhotoUrls: [gridline.permalink],
    })
    expect(out.images).toHaveLength(1)
    expect(out.images[0].item.id).toBe(leafora.id)
    expect(out.text).toContain(leafora.name)
    expect(out.text).not.toContain('Meadow Blossom')
    expect(out.text).not.toBe(PHOTOS_ALREADY_SENT)
  })

  it('names the match with its link when that product has no image', () => {
    const noImage = { ...leafora, imageUrl: null }
    const out = finalizeOutbound({
      text: 'Those are the photos above. Would you like to see other designs?',
      retrieval: retrieval([noImage], {
        turns: ['Customer sent a product photo. Caption: This design?'],
        photoMatchIds: [noImage.id],
        patch: (p) => {
          p.photo = { colors: ['teal'], patterns: ['botanical'], matchNames: [noImage.name] }
        },
      }),
      sentPhotoUrls: [gridline.permalink],
    })
    expect(out.images).toHaveLength(0)
    expect(out.text).toContain(noImage.name)
    expect(out.text).toContain(noImage.permalink)
    expect(out.text).toContain(noImage.priceLabel)
    expect(out.text).not.toBe(PHOTOS_ALREADY_SENT)
  })

  it('points to photos above when every candidate was already sent', () => {
    const out = finalizeOutbound({
      text: 'pics please',
      retrieval: retrieval([heritage], { wantsPhotos: true }),
      wantsPhotos: true,
      sentPhotoUrls: [heritage.permalink],
    })
    expect(out.images).toHaveLength(0)
    expect(out.text).toBe(PHOTOS_ALREADY_SENT)
  })

  it('falls back to a descriptive intro when only markers remain', () => {
    const out = finalizeOutbound({
      text: `[[IMAGE:${ink.id}]]`,
      retrieval: retrieval([ink]),
    })
    expect(out.text).not.toBe('')
    expect(out.text).not.toMatch(/^sure$/i)
    expect(out.images).toHaveLength(1)
  })

  it('still allows pics please after a text-only list (not yet photographed)', () => {
    const out = finalizeOutbound({
      text: 'pics please',
      retrieval: retrieval([heritage, heritageQueen], { wantsPhotos: true }),
      wantsPhotos: true,
      shownUrls: [heritage.permalink],
      sentPhotoUrls: [],
    })
    expect(out.images.length).toBeGreaterThan(0)
  })

  it('lists already-sent photo picks as text instead of a bare "Here"', () => {
    const out = finalizeOutbound({
      text: `Here [[IMAGE:${heritage.id}]] [[IMAGE:${heritageQueen.id}]]`,
      retrieval: retrieval([heritage, heritageQueen], { turns: ['Only one size?'] }),
      sentPhotoUrls: [heritage.permalink, heritageQueen.permalink],
    })
    expect(out.images).toHaveLength(0)
    expect(out.text.split('\n')[0]).toBe('Here they are again:')
    expect(out.text).toContain(`• ${heritage.name} — King — ${heritage.priceLabel} — ${heritage.permalink}`)
    expect(out.text).toContain(heritageQueen.permalink)
  })

  it('appends the already-sent picks under an intro that ends with a colon', () => {
    const out = finalizeOutbound({
      text: `We have it in King and Queen: [[IMAGE:${heritage.id}]]`,
      retrieval: retrieval([heritage], { turns: ['other sizes?'] }),
      sentPhotoUrls: [heritage.permalink],
    })
    expect(out.text.startsWith('We have it in King and Queen:\n• ')).toBe(true)
  })

  it('keeps a full answer when its photo picks were already sent', () => {
    const out = finalizeOutbound({
      text: `We have Heritage Motif in King and Queen. [[IMAGE:${heritage.id}]]`,
      retrieval: retrieval([heritage], { turns: ['Only one size?'] }),
      sentPhotoUrls: [heritage.permalink],
    })
    expect(out.text).toBe('We have Heritage Motif in King and Queen.')
  })
})

describe('finalizeOutbound — restock waitlist', () => {
  const soldOut = toCatalogueItem(
    fixtureProduct(14, 'Herbarium Bloom 4-Piece Set – Nightshade Violet', 'queen', 89, false),
  )

  it('turns an unasked-for signup claim into an offer and drops the marker', () => {
    const out = finalizeOutbound({
      text: `That one is out of stock, but I've added you to the waitlist and we'll notify you as soon as it's back! 😊 [[WAITLIST:${soldOut.id}]]`,
      retrieval: retrieval([soldOut]),
      waitlistConsent: false,
    })
    expect(out.waitlistIds).toEqual([])
    expect(out.text).toBe(
      "That one is out of stock! 😊\nWould you like me to let you know when it's back in stock?",
    )
  })

  it('replaces a reply that was only the claim with the offer', () => {
    const out = finalizeOutbound({
      text: "We've added you to the waitlist and will notify you as soon as it is back in stock! 😊",
      retrieval: retrieval([soldOut]),
      waitlistConsent: false,
    })
    expect(out.text).toBe("Would you like me to let you know when it's back in stock?")
  })

  it('keeps the claim and the marker when the customer asked', () => {
    const out = finalizeOutbound({
      text: `I'll let you know as soon as it's back in stock! [[WAITLIST:${soldOut.id}]]`,
      retrieval: retrieval([soldOut]),
      waitlistConsent: true,
    })
    expect(out.waitlistIds).toEqual([soldOut.id])
    expect(out.text).toBe("I'll let you know as soon as it's back in stock!")
  })

  it('enrolls the one sold-out product when the model promised but forgot the marker', () => {
    const out = finalizeOutbound({
      text: "We'll notify you when it's back in stock.",
      retrieval: retrieval([heritage, soldOut]),
      waitlistConsent: true,
    })
    expect(out.waitlistIds).toEqual([soldOut.id])
  })
})
