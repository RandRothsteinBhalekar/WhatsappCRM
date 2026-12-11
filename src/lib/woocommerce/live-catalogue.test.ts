import { beforeAll, describe, expect, it } from 'vitest'
import { loadCatalogue, type CatalogueSnapshot } from './catalogue'
import { planConversation } from './query-planner'
import { selectFromCatalogue } from './retrieve-products'

const STORE = 'https://bajajhomeandliving.com.au'
const live = process.env.WOO_LIVE_TEST === '1'

/**
 * Reads the whole public Bajaj catalogue (Store API) and runs the same
 * planner + local filters as auto-reply. Opt-in: WOO_LIVE_TEST=1.
 */
describe.skipIf(!live)('live Bajaj catalogue snapshot', () => {
  let snap: CatalogueSnapshot
  const select = (turns: string[]) =>
    selectFromCatalogue(snap.items, planConversation(turns, { designs: snap.designs }), {
      customerTurns: turns,
    })

  beforeAll(async () => {
    snap = await loadCatalogue({ storeUrl: STORE, consumerKey: null, consumerSecret: null })
  }, 60_000)

  it('loads every page, not just the newest 20', () => {
    expect(snap.items.length).toBeGreaterThan(100)
    expect(snap.items.filter((i) => i.sizeSlug === 'queen').length).toBeGreaterThan(50)
  })

  it('light orange queen returns only queen orange-family products', () => {
    const res = select(['Light orange color, queen size bed'])
    expect(res.match).toBe('exact')
    expect(res.items.length).toBeGreaterThan(0)
    for (const item of res.items) {
      expect(item.sizeSlug).toBe('queen')
      expect(item.colorFamilies).toContain('orange')
    }
  })

  it('queen colour question lists real queen colour names', () => {
    const res = select(['Light orange color, queen size bed', 'What are the different colors do we have?'])
    const facts = res.facts.join('\n')
    expect(facts).toMatch(/Colours available for Queen/)
    expect(facts).toContain('Marigold Ember')
  })

  it('bedspread under 100, queen, pink returns queen pink quilt covers under $100', () => {
    const res = select([
      'Give me bedspread under 100 dollars',
      'Queen size, light pink color',
      'give me link',
    ])
    expect(res.match).toBe('exact')
    for (const item of res.items) {
      expect(item.sizeSlug).toBe('queen')
      expect(item.type).toBe('quilt_cover')
      expect(item.colorFamilies).toContain('pink')
      expect(item.priceAmount ?? Infinity).toBeLessThanOrEqual(100)
    }
  })

  it('Heritage Motif in king returns Heritage Motif king sets', () => {
    const res = select(['Do you have Heritage Motif in king?'])
    expect(res.items.length).toBeGreaterThan(0)
    expect(res.items.every((i) => i.design === 'Heritage Motif' && i.sizeSlug === 'king')).toBe(true)
  })

  it('every permalink is recognised as known', () => {
    expect(snap.items.every((i) => snap.isKnownPermalink(i.permalink))).toBe(true)
  })

  it('matches the Autumn Petals photo to the Queen set, not the Double substitutes', () => {
    const autumn = snap.items.find((item) =>
      item.permalink.includes('autumn-petals-cotton-bedsheet-set'),
    )
    expect(autumn).toMatchObject({ id: 1452, sizeSlug: 'queen', pieces: 5 })
    expect(autumn?.blurb ?? '').toMatch(/orange/i)

    const res = select([
      'Customer sent a product photo. Caption: Can I get this pattern and color bed sheets\n\n' +
        '[Photo looks like: This is a 5-piece cotton 3D bedding set featuring a cream base with a dense floral pattern in shades of orange, red, and yellow, shown styled on a double-sized bed.]',
    ])
    expect(res.items.some((item) => item.permalink.includes('autumn-petals-cotton-bedsheet-set'))).toBe(
      true,
    )
    expect(
      res.items.some((item) => item.permalink.includes('pastel-meadow-spritz-4-piece-set-blossom-green')),
    ).toBe(false)
    expect(
      res.items.some((item) => item.permalink.includes('coquette-rose-spritz-4-piece-set-olive-blush')),
    ).toBe(false)
  })

  it('matches the terracotta botanical quilt photo to Herbarium Bloom Terracotta Glow', () => {
    const herbarium = snap.items.find((item) =>
      item.permalink.includes('herbarium-bloom-3-piece-quilt-cover-set-terracotta-glow'),
    )
    expect(herbarium).toMatchObject({ id: 2852, sizeSlug: 'king', pieces: 3, type: 'quilt_cover' })
    expect(herbarium?.colorFamilies ?? []).toEqual(expect.arrayContaining(['orange', 'red']))

    expect(herbarium?.blurb ?? '').toMatch(/damask/i)

    const res = select([
      'Customer sent a product photo. Caption: Can I get this quilt covers\n\n' +
        '[Photo looks like: A maroon quilt cover and matching pillowcases feature a white, symmetrical tree-like botanical pattern.]',
    ])
    expect(res.items[0]?.permalink).toContain(
      'herbarium-bloom-3-piece-quilt-cover-set-terracotta-glow',
    )
  })

  it('matches a King Herbarium screenshot after an earlier queen request', () => {
    const res = select([
      'PP of bet sheets of queen size',
      '3 piece',
      'Customer sent a product photo. Caption: Can I get this quilt covers\n\n' +
        '[Photo looks like: 100% Cotton King Quilt Cover / Herbarium Bloom 3-Piece Quilt Cover Set. Deep maroon ground with a white botanical print.]',
    ])
    expect(res.items[0]?.permalink).toContain(
      'herbarium-bloom-3-piece-quilt-cover-set-terracotta-glow',
    )
    expect(res.items.some((item) => item.permalink.includes('coquette-rose'))).toBe(false)
  })

  it('matches the grey-green damask photo to Heritage Motif Sage Green in both legacy and structured formats', () => {
    const priorTurns = [
      'PP of bet sheets of queen size',
      '3 piece',
      'Customer sent a product photo. Caption: Can I get this quilt covers\n\n' +
        '[Photo looks like: 100% Cotton King Quilt Cover / Warakana: This quilt cover features a maroon ground with a white floral block print pattern.]',
      'Customer sent a product photo. Caption: Do you have bed sheets in this color?\n\n' +
        '[Photo looks like: This bedding textile features a geometric pattern of Greek key borders and concentric circle medallions on a rust-orange ground.]',
    ]

    for (const damaskTurn of [
      'Customer sent a product photo. Caption: In this pattern do you have bed sheets\n\n' +
        '[Photo looks like: This bedding textile features a classic white damask pattern on a solid grey-green ground. No product title, heading, or size information is visible in the image.]',
      'Customer sent a product photo. Caption: In this pattern do you have bed sheets\n\n' +
        '[Photo looks like: Type: bedsheet set; Colour: grey-green; Pattern: white damask]',
    ]) {
      const res = select([...priorTurns, damaskTurn])
      expect(res.match).toBe('exact')
      expect(res.items[0]?.permalink).toContain('heritage-motif-7-piece-set-sage-green')
      const facts = res.facts.join('\n')
      expect(facts).toMatch(/Closest match \(same colour and pattern\)/i)
      expect(facts).toMatch(/Same colour, other patterns|Same pattern, similar colours/i)
    }
  })

  it('tags most live catalogue items with at least one pattern family', () => {
    const tagged = snap.items.filter((i) => (i.patterns?.length ?? 0) > 0).length
    expect(tagged / snap.items.length).toBeGreaterThan(0.7)
  })
})
