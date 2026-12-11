import { describe, expect, it } from 'vitest'
import { buildSnapshot, type CatalogueItem } from './catalogue'
import { fixtureProduct } from './catalogue-fixtures'
import { planConversation } from './query-planner'
import { resolveAnchor, selectFromCatalogue } from './retrieve-products'

/** Small catalogue: one anchor design in several colours and sizes, plus other designs. */
const snap = buildSnapshot(
  'https://shop.example',
  [
    fixtureProduct(21, 'Pebble Sketch 3-Piece Quilt Cover Set – Blush Veil', 'double', 79),
    fixtureProduct(22, 'Pebble Sketch 3-Piece Quilt Cover Set – Sage Green', 'double', 79),
    fixtureProduct(23, 'Pebble Sketch 3-Piece Quilt Cover Set – Blush Veil', 'king', 99),
    fixtureProduct(24, 'Rosalia Bloom 3-Piece Quilt Cover Set – Orchid Blush', 'double', 79),
    fixtureProduct(25, 'Coquette Rose Spritz 3-Piece Quilt Cover Set – Olive Blush', 'double', 69),
    fixtureProduct(26, 'Heritage Motif 3-Piece Quilt Cover Set – Azure Blue', 'double', 85),
    fixtureProduct(27, 'Rosalia Bloom 3-Piece Quilt Cover Set – Stone Grey', 'double', 60),
    fixtureProduct(40, 'Pebble Sketch Bedsheet Set – Blush Veil', 'double', 50),
  ],
  0,
)
const items = snap.items
const byId = (id: number): CatalogueItem => {
  const found = items.find((i) => i.id === id)
  if (!found) throw new Error(`missing fixture ${id}`)
  return found
}
const ids = (list: CatalogueItem[]) => list.map((i) => i.id).sort((a, b) => a - b)

const ANCHOR_NAME = 'Pebble Sketch 3-Piece Quilt Cover Set – Blush Veil'
const withQuote = (turn: string, name = `${ANCHOR_NAME} (Double, pink)`) =>
  `[Customer replied to: "${name}"]\n${turn}`

function select(turns: string[], opts: Parameters<typeof selectFromCatalogue>[2] = {}) {
  const plan = planConversation(turns, { designs: snap.designs })
  return { plan, sel: selectFromCatalogue(items, plan, opts) }
}

describe('fixtures', () => {
  it('parses the sheet set as a sheet set so the type scope is real', () => {
    expect(byId(40).type).toBe('sheet_set')
    expect(byId(21).type).toBe('quilt_cover')
    expect(byId(21).colorFamilies).toContain('pink')
    expect(byId(26).colorFamilies).toContain('blue')
  })
})

describe('resolveAnchor', () => {
  it('uses a product link inside the quote', () => {
    const link = byId(24).permalink
    expect(resolveAnchor(items, `Rosalia link ${link}`)?.id).toBe(24)
  })

  it('uses the longest catalogue name found in the quote', () => {
    expect(resolveAnchor(items, `${ANCHOR_NAME} (Double, pink)`)?.name).toBe(ANCHOR_NAME)
    expect(resolveAnchor(items, 'Rosalia Bloom 3-Piece Quilt Cover Set – Stone Grey (Double, grey)')?.id).toBe(27)
  })

  it('falls back to the single product linked in the last bot turn', () => {
    expect(resolveAnchor(items, null, [byId(26).permalink])?.id).toBe(26)
  })

  it('returns null when the last bot turn linked several products', () => {
    expect(resolveAnchor(items, null, [byId(26).permalink, byId(24).permalink])).toBeNull()
    expect(resolveAnchor(items, null, [])).toBeNull()
  })

  it('ignores links that are not in the catalogue', () => {
    expect(resolveAnchor(items, null, ['https://elsewhere.example/product/x/'])).toBeNull()
  })
})

describe('selectFromCatalogue — same colour, different pattern', () => {
  it('lists other pink designs in the same size and type, never the anchor design', () => {
    const { plan, sel } = select([withQuote('I want same color but different pattern')])
    expect(plan.relation).toEqual({ kind: 'other_design', keepColor: true })
    expect(sel.items.every((i) => i.design !== 'Pebble Sketch')).toBe(true)
    expect(ids(sel.items)).toEqual([24, 25])
    expect(sel.items.every((i) => i.colorFamilies.includes('pink'))).toBe(true)
    expect(sel.items.every((i) => i.type === 'quilt_cover' && i.sizeSlug === 'double')).toBe(true)
    expect(sel.match).toBe('exact')
    expect(sel.headline).toMatch(/other .* in pink/i)
  })

  it('names the anchor in the facts so the model knows which product is meant', () => {
    const { sel } = select([withQuote('I want same color but different pattern')])
    expect(sel.facts.join('\n')).toContain(`The customer means ${ANCHOR_NAME}`)
  })

  it('does not return the quoted design colour list or any blue or grey product', () => {
    const { sel } = select([withQuote('I want same color but different pattern')])
    expect(ids(sel.items)).not.toContain(26)
    expect(ids(sel.items)).not.toContain(27)
    expect(ids(sel.items)).not.toContain(40)
  })

  it('keeps the colour family from the anchor on a later turn that repeats the ask', () => {
    const { sel } = select([
      withQuote('I want same color but different pattern'),
      'I want same color but different pattern',
    ])
    expect(ids(sel.items)).toEqual([24, 25])
  })

  it('honest miss: no other pattern in blue, so the closest options with a miss fact', () => {
    const { sel } = select([withQuote('same color but different pattern', `${byId(26).name} (Double, blue)`)])
    expect(sel.match).toBe('none')
    expect(sel.facts.join('\n')).toMatch(/do not have another pattern in blue/i)
    expect(sel.items.length).toBeGreaterThan(0)
    expect(sel.items.every((i) => i.design !== 'Heritage Motif')).toBe(true)
  })
})

describe('selectFromCatalogue — different pattern alone', () => {
  it('lists other designs in any colour, same type and size (one row per design)', () => {
    const { plan, sel } = select([withQuote('Do you have a different pattern?')])
    expect(plan.relation).toEqual({ kind: 'other_design', keepColor: false })
    // 24 and 27 are both Rosalia Bloom — only one colourway is kept.
    expect(ids(sel.items)).toEqual([24, 25, 26])
    const designs = sel.items.map((i) => i.design.toLowerCase())
    expect(new Set(designs).size).toBe(designs.length)
  })
})

describe('selectFromCatalogue — same pattern, different colour', () => {
  it('honest miss offers the rest of the design, not the anchor the customer already has', () => {
    // Anchor is the only Pebble Sketch in double with no other double colour.
    const onlyDouble = buildSnapshot(
      'https://shop.example',
      [
        fixtureProduct(21, 'Pebble Sketch 3-Piece Quilt Cover Set – Blush Veil', 'double', 79),
        fixtureProduct(23, 'Pebble Sketch 3-Piece Quilt Cover Set – Blush Veil', 'king', 99),
      ],
      0,
    ).items
    const plan = planConversation([withQuote('Sorry I want the same pattern but different color')], {
      designs: snap.designs,
    })
    const sel = selectFromCatalogue(onlyDouble, plan)
    expect(sel.match).toBe('none')
    expect(sel.items.map((i) => i.id)).toEqual([23])
    expect(sel.facts.join('\n')).toMatch(/not in another colour in Double quilt cover sets/)
  })

  it('lists the anchor design in other colours, same size', () => {
    const { plan, sel } = select([
      withQuote('I want same color but different pattern'),
      'Sorry I want the same pattern but different color',
    ])
    expect(plan.relation?.kind).toBe('other_color')
    expect(ids(sel.items)).toEqual([22])
    expect(sel.items.every((i) => i.design === 'Pebble Sketch')).toBe(true)
  })

  it('uses the last bot-turn product when there is no quote', () => {
    const { sel } = select(['Sorry I want the same pattern but different color'], {
      anchorUrls: [byId(21).permalink],
    })
    expect(ids(sel.items)).toEqual([22])
  })

  it('asks which product when there is no quote and the last bot turn showed several', () => {
    const { sel } = select(['Sorry I want the same pattern but different color'], {
      anchorUrls: [byId(21).permalink, byId(24).permalink],
    })
    expect(sel.items).toEqual([])
    expect(sel.facts.join('\n')).toMatch(/Ask which product/)
    expect(sel.facts.join('\n')).toMatch(/Do not guess/)
  })
})

describe('selectFromCatalogue — other size', () => {
  it('keeps the same design and colour and returns the requested size', () => {
    const { plan, sel } = select([withQuote('Do you have this in king?')])
    expect(plan.relation).toEqual({ kind: 'other_size', keepColor: false })
    expect(ids(sel.items)).toEqual([23])
    expect(sel.match).toBe('exact')
  })

  it('honest miss when the size is not stocked for that design', () => {
    const { sel } = select([withQuote('Do you have this in super king?')])
    expect(sel.match).toBe('none')
    expect(sel.facts.join('\n')).toMatch(/Pebble Sketch 3-Piece Quilt Cover Set – Blush Veil is not stocked in Super King/)
    expect(sel.items.every((i) => i.design === 'Pebble Sketch')).toBe(true)
  })
})

describe('selectFromCatalogue — similar and cheaper', () => {
  it('similar: never the anchor product, ranked with the shared colour first', () => {
    const { plan, sel } = select([withQuote('anything similar?')])
    expect(plan.relation?.kind).toBe('similar')
    expect(ids(sel.items)).not.toContain(21)
    expect(ids(sel.items)).not.toContain(23)
    expect(sel.items[0].colorFamilies).toContain('pink')
  })

  it('cheaper: lower price only, cheapest first, same type and size', () => {
    const { plan, sel } = select([withQuote('anything cheaper?')])
    expect(plan.relation?.kind).toBe('cheaper')
    expect(sel.items.map((i) => i.id)).toEqual([27, 25])
    expect(sel.items.every((i) => (i.priceAmount ?? 0) < 79)).toBe(true)
  })

  it('cheaper honest miss when nothing is below the anchor price', () => {
    const { sel } = select([withQuote('anything cheaper?', `${byId(27).name} (Double, grey)`)])
    expect(sel.match).toBe('none')
    expect(sel.facts.join('\n')).toMatch(/Nothing in Double quilt cover sets is cheaper than \$60/)
  })
})

describe('selectFromCatalogue — no anchor', () => {
  it('lists other designs when there is no anchor (excludes already-shown when provided)', () => {
    const { plan, sel } = select(['Same colour but different pattern'])
    expect(plan.relation).toEqual({ kind: 'other_design', keepColor: true })
    expect(sel.items.length).toBeGreaterThan(0)
    expect(sel.facts.join('\n')).toMatch(/different designs/i)
  })

  it('returns at most one row per design for other_design', () => {
    const { plan, sel } = select(['different products?'])
    expect(plan.relation?.kind).toBe('other_design')
    const designs = sel.items.map((i) => i.design.toLowerCase())
    expect(new Set(designs).size).toBe(designs.length)
  })
})

describe('regressions', () => {
  it('a plain design-list question with no quote still browses', () => {
    const { plan } = select(['What difference designs do you have ?'])
    expect(plan.intent).toBe('browse')
  })
})
