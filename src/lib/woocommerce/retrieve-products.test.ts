import { describe, expect, it } from 'vitest'
import { buildSnapshot } from './catalogue'
import { fixtureProduct, fixtureSnapshot } from './catalogue-fixtures'
import { planConversation } from './query-planner'
import { formatCatalogueExcerpt, selectFromCatalogue } from './retrieve-products'

const snap = fixtureSnapshot()
const select = (turns: string[]) =>
  selectFromCatalogue(snap.items, planConversation(turns, { designs: snap.designs }))

describe('selectFromCatalogue — search', () => {
  it('returns only queen orange-family products for "light orange, queen"', () => {
    const res = select(['Light orange color, queen size bed'])
    expect(res.match).toBe('exact')
    expect(res.items.map((i) => i.colorName)).toEqual(['Marigold Ember', 'Clay Ember'])
    expect(res.items.every((i) => i.sizeSlug === 'queen')).toBe(true)
  })

  it('filters queen pink quilt covers under 100 and explains comforter sizing', () => {
    const res = select([
      'Give me bedspread under 100 dollars',
      'Queen size, light pink color',
      'give me link',
    ])
    expect(res.match).toBe('exact')
    expect(res.items.length).toBeGreaterThan(0)
    for (const item of res.items) {
      expect(item.sizeSlug).toBe('queen')
      expect(item.type).toBe('quilt_cover')
      expect(item.colorFamilies).toContain('pink')
      expect(item.priceAmount).toBeLessThanOrEqual(100)
    }
    expect(res.items[0].priceAmount).toBe(59)
    expect(res.facts.join(' ')).toMatch(/Comforters come in one Standard size/)
  })

  it('says purple super king is unavailable and offers super king alternatives', () => {
    const res = select(['Do you have purple bed sheets in super king?'])
    expect(res.match).toBe('none')
    expect(res.items.every((i) => i.sizeSlug === 'super-king')).toBe(true)
    expect(res.facts.join(' ')).toMatch(/do not have .*purple/i)
    expect(res.headline).toMatch(/closest/)
  })

  it('says a sold-out design is out of stock and offers in-stock options in the same size', () => {
    const res = select(['Herbarium Bloom in queen'])
    expect(res.soldOutNote).toMatch(/Herbarium Bloom .* is out of stock right now/)
    expect(res.match).toBe('partial')
    expect(res.headline).toMatch(/out of stock right now\. Here is what we have in stock instead:/)
    const [first, ...rest] = res.items
    expect(first.inStock).toBe(true)
    expect(first.sizeSlug).toBe('queen')
    expect(rest.some((i) => i.design === 'Herbarium Bloom' && !i.inStock)).toBe(true)
    expect(res.facts.join(' ')).toMatch(/Out of stock: all 1 matching .* is sold out/)
  })

  it('does not add a sold-out note when something matching is in stock', () => {
    expect(select(['queen sheet sets']).soldOutNote).toBeUndefined()
  })

  it('finds a named design in the requested size', () => {
    const res = select(['Do you have Heritage Motif in king?'])
    expect(res.match).toBe('exact')
    expect(res.items.map((i) => i.colorName).sort()).toEqual(['Azure Blue', 'Stone Grey'])
  })

  it('marks a budget miss as partial and states the lowest price', () => {
    const res = select(['king sheets under 50'])
    expect(res.match).toBe('partial')
    expect(res.facts.join(' ')).toMatch(/lowest price there is \$155/)
  })

  it('treats an unstocked size as no match', () => {
    const res = select(['king single quilt cover'])
    expect(res.match).toBe('none')
  })

  it('keeps comforters for an explicit comforter ask in a bed size', () => {
    const res = select(['queen comforter'])
    expect(res.items.map((i) => i.type)).toEqual(['comforter'])
    expect(res.facts.join(' ')).toMatch(/Standard size only/)
    expect(res.facts.join(' ')).toMatch(/Do not say a Queen comforter is out of stock/)
    expect(res.facts.join(' ')).not.toMatch(/Queen comforters/)
  })
})

describe('selectFromCatalogue — facets and browse', () => {
  it('lists queen colours only, grouped by family', () => {
    const res = select(['queen size bed', 'What are the different colors do we have?'])
    const facts = res.facts.join('\n')
    expect(facts).toMatch(/Colours available for Queen/)
    expect(facts).toContain('Marigold Ember')
    expect(facts).toContain('Ocean Blue')
    expect(facts).not.toContain('Orchid Blush')
  })

  it('lists sizes', () => {
    const res = select(['What sizes do you have?'])
    expect(res.facts.join(' ')).toMatch(/Double \(\d+\), Queen \(\d+\), King \(\d+\), Super King \(\d+\)/)
  })

  it('answers "Different size?" on a quoted product with that design\'s sizes', () => {
    const quote = '[Customer replied to: "Heritage Motif 7-Piece Set – Sage Green (Super King, green)"]'
    const res = select(['Show me green sheets', `${quote}\nDifferent size?`])
    expect(res.items.length).toBeGreaterThan(0)
    expect(res.items.every((i) => i.design === 'Heritage Motif')).toBe(true)
    expect(res.facts.join(' ')).toMatch(/Sizes available for Heritage Motif .*: King \(2\), Super King \(1\)/)
  })

  it('says a quoted design comes in one size when asked "Only one size?"', () => {
    const quote = '[Customer replied to: "Gridline Luxe 7-Piece Set – Black & White (Super King, black)"]'
    const res = select([`${quote}\nDifferent size?`, 'Only one size?'])
    expect(res.items.map((i) => i.design)).toEqual(['Gridline Luxe'])
    expect(res.facts.join(' ')).toMatch(/Sizes available for Gridline Luxe .*: Super King \(1\)\./)
  })

  it('uses the single product linked in the last reply for "what sizes does it come in?"', () => {
    const prism = snap.items.find((i) => i.colorName === 'Ocean Blue')!
    const res = selectFromCatalogue(
      snap.items,
      planConversation(['blue quilt cover', 'what sizes does it come in?'], { designs: snap.designs }),
      { anchorUrls: [prism.permalink] },
    )
    expect(res.items.every((i) => i.design === 'Prism Luxe')).toBe(true)
    expect(res.facts.join(' ')).toMatch(/Sizes available for Prism Luxe .*: Queen \(2\)/)
  })

  it('browses across product types', () => {
    const res = select(['What products do you have?'])
    expect(new Set(res.items.map((i) => i.type)).size).toBeGreaterThanOrEqual(3)
    expect(res.facts[0]).toMatch(/Product types/)
  })

  it('returns nothing for a none intent', () => {
    expect(select(['Thanks!']).items).toEqual([])
  })
})

describe('selectFromCatalogue — order', () => {
  it('checks out the product the bot just linked, even with a typo in the name', () => {
    const comforter = snap.items.find((item) => item.type === 'comforter')!
    const plan = planConversation([
      'What is comforters?',
      'Ok I like the olive Grover comforter',
      'Ok looks good need to place order',
    ])
    const res = selectFromCatalogue(snap.items, plan, {
      citedPermalinks: [comforter.permalink],
    })
    expect(plan.intent).toBe('order')
    expect(res.items.map((item) => item.id)).toEqual([comforter.id])
    expect(res.facts.join('\n')).toContain(
      `https://shop.example/checkout/?add-to-cart=${comforter.id}`,
    )
    expect(res.facts.join('\n')).toMatch(/Do not hand off/)
    expect(res.facts.join('\n')).not.toMatch(/Ask for their full name/)
  })

  describe('a product named in the order message', () => {
    const byId = (id: number) => snap.items.find((i) => i.id === id)!
    const earlier = 'Heritage Motif 7 piece set in super king'
    const order = (turns: string[], cited: number[] = [8, 6]) =>
      selectFromCatalogue(snap.items, planConversation(turns, { designs: snap.designs }), {
        citedPermalinks: cited.map((id) => byId(id).permalink),
        customerTurns: turns,
      }).items.map((i) => i.id)

    it('wins over products shown earlier', () => {
      expect(order([earlier, 'I want to buy the Peacock Grove 4-Piece Set Clay Ember'])).toEqual([2])
      expect(order([earlier, 'I want to buy only the Prism Luxe Ocean Blue'])).toEqual([9])
    })

    it('still wins when the order comes one message later', () => {
      expect(
        order([earlier, 'Prism Luxe Ocean Blue please', 'I want to buy this'], []),
      ).toEqual([9])
    })

    it('uses the quoted product', () => {
      expect(
        order([earlier, `[Customer replied to: "${byId(7).name}"]\nI want to buy this`]),
      ).toEqual([7])
    })

    it('recognises a product from an earlier Buy now button', () => {
      const turns = ['I want to buy this']
      const res = selectFromCatalogue(snap.items, planConversation(turns), {
        anchorUrls: ['https://shop.example/checkout/?add-to-cart=13'],
      })
      expect(res.items.map((i) => i.id)).toEqual([13])
    })

    it('does not offer a sold-out product', () => {
      expect(order(['I want to buy the Herbarium Bloom'])).toEqual([])
    })
  })

  it('asks which product when nothing has been chosen', () => {
    const res = select(['I want to place an order'])
    expect(res.items).toHaveLength(3)
    expect(res.facts.join('\n')).toMatch(/More than one product still fits/)
    expect(res.facts.join('\n')).toContain('checkout/?add-to-cart=')
    expect(res.facts.join('\n')).not.toContain('/checkout/\n')
  })

  it('does not invent a checkout link when the requested product is not stocked', () => {
    const res = select(['purple bed sheets in super king', 'I want to buy this'])
    expect(res.items).toEqual([])
    expect(res.facts.join('\n')).toMatch(/Do not invent a checkout link/)
  })
})

describe('formatCatalogueExcerpt', () => {
  it('includes type, size, colour, price, stock, link and image', () => {
    const line = formatCatalogueExcerpt(snap.items[0])
    expect(line).toContain('Quilt cover set')
    expect(line).toContain('Size: Queen')
    expect(line).toContain('Colour: Marigold Ember')
    expect(line).toContain('$89.00 AUD')
    expect(line).toContain('In stock')
    expect(line).toContain('https://shop.example/product/')
    expect(line).toContain(`Image URL (use [[IMAGE:${snap.items[0].id}]] to send): yes`)
  })

  it('omits Image when imageUrl is missing', () => {
    const line = formatCatalogueExcerpt({ ...snap.items[0], imageUrl: null })
    expect(line).not.toContain('Image:')
  })
})

const AUTUMN_PHOTO =
  'Customer sent a product photo. Caption: Can I get this pattern and color bed sheets\n\n' +
  '[Photo looks like: This is a 5-piece cotton 3D bedding set featuring a cream base with a dense floral pattern in shades of orange, red, and yellow, shown styled on a double-sized bed.]'

describe('selectFromCatalogue — product photo', () => {
  const photoSnap = buildSnapshot('https://bajajhomeandliving.com.au', [
    {
      ...fixtureProduct(
        1452,
        'Autumn Petals 5-Piece Cotton 3D Set – Autumn Glow',
        'queen',
        119,
      ),
      permalink: 'https://bajajhomeandliving.com.au/product/autumn-petals-cotton-bedsheet-set/',
      sku: 'L1-PC-AP-AG-QN-5P',
      blurb:
        '3D digital print artistry: High-definition autumn florals in burnt orange, golden yellow, and earthy beige',
    },
    {
      ...fixtureProduct(2000, 'Meadow Line 5-Piece Cotton 3D Set – Crisp White', 'queen', 119),
      blurb: 'Plain crisp cotton with a simple woven stripe',
    },
    fixtureProduct(3704, 'Pastel Meadow Spritz 4-Piece Set – Blossom Green', 'double', 69),
    fixtureProduct(3705, 'Coquette Rose Spritz 4-Piece Set – Olive Blush', 'double', 69),
  ])

  const selectPhoto = (turns: string[]) =>
    selectFromCatalogue(
      photoSnap.items,
      planConversation(turns, { designs: photoSnap.designs }),
      { customerTurns: turns },
    )

  it('returns Autumn Petals first for the orange floral photo, not the Double sets', () => {
    const res = selectPhoto([AUTUMN_PHOTO])
    expect(res.match).toBe('exact')
    expect(res.items[0]?.permalink).toContain('autumn-petals-cotton-bedsheet-set')
    expect(res.items[0]?.sizeSlug).toBe('queen')
    expect(res.facts.join('\n')).toMatch(/Closest match \(same colour and pattern\): Autumn Petals/i)
  })

  it('does not offer the Queen-only set when the customer asked for double', () => {
    const res = selectPhoto(['double size bed sheets'])
    expect(res.items.length).toBeGreaterThan(0)
    expect(res.items.every((item) => item.sizeSlug === 'double')).toBe(true)
    expect(res.items.some((item) => item.permalink.includes('autumn-petals'))).toBe(false)
  })
})

describe('selectFromCatalogue — several designs in one ask', () => {
  it('keeps each design to the size and type it comes in', () => {
    const turns = ['I want Heritage Motif king and Coastal Geo comforter — total?']
    const plan = planConversation(turns, { designs: snap.designs })
    expect(plan.designs).toEqual(expect.arrayContaining(['Heritage Motif', 'Coastal Geo']))
    const res = selectFromCatalogue(snap.items, plan)
    const names = res.items.map((i) => i.name)
    expect(names.some((n) => n.startsWith('Heritage Motif') && n.includes('Set'))).toBe(true)
    expect(res.items.filter((i) => i.design === 'Heritage Motif').every((i) => i.sizeSlug === 'king')).toBe(true)
    expect(names).toContain('Coastal Geo Comforter – Oceanic Blue')
    const facts = res.facts.join('\n')
    expect(facts).toMatch(/asked about 2 products/)
    expect(facts).toMatch(/Heritage Motif: Heritage Motif 7-Piece Set – \w+ \w+ \(\$155/)
    expect(facts).toMatch(/Coastal Geo: Coastal Geo Comforter – Oceanic Blue \(\$129/)
    expect(res.match).toBe('exact')
  })

  it('says when a named design is not in the asked size', () => {
    const plan = planConversation(['Heritage Motif and Coastal Geo in queen'], { designs: snap.designs })
    const res = selectFromCatalogue(snap.items, plan)
    expect(res.match).toBe('partial')
    expect(res.facts.join('\n')).toMatch(/Heritage Motif is not available in Queen\. It comes in: .*King/)
  })
})
describe('selectFromCatalogue — quilt covers and pillowcases', () => {
  it('does not offer bedsheet sets when the customer asked for quilt covers', () => {
    const res = select(['Show design for quilt covera'])
    expect(res.items.length).toBeGreaterThan(0)
    expect(res.items.every((item) => item.type === 'quilt_cover')).toBe(true)
    expect(res.items.some((item) => /bedsheet|7-piece/i.test(item.name))).toBe(false)
    expect(res.facts.join('\n')).toMatch(/quilt cover sets only/)
  })

  it('says pillow covers are not sold on their own and lists nothing', () => {
    for (const say of [
      'I need only pillow cases only',
      "I said only pillowcases don't show bedsheets again",
      'Sorry I need only pillow covers only',
    ]) {
      const res = select(['Show design for quilt covera', say])
      expect(res.items, say).toEqual([])
      expect(res.headline, say).toMatch(/not sold on their own/)
    }
  })
})

describe('selectFromCatalogue — plainer / other design', () => {
  it('excludes the quoted design when the customer wants something plainer', () => {
    const anchor = snap.items.find((i) => i.design === 'Prism Luxe' && i.colorName === 'Blush Rose')
    expect(anchor).toBeTruthy()
    const quote = `[Customer replied to: "${anchor!.name}"]\nnah too busy, something plainer`
    const turns = ['pink queen quilt cover', quote]
    const plan = planConversation(turns, { designs: snap.designs })
    expect(plan.relation?.kind).toBe('other_design')
    const res = selectFromCatalogue(snap.items, plan, {
      anchorUrls: [anchor!.permalink],
      shownUrls: [anchor!.permalink],
    })
    expect(res.items.length).toBeGreaterThan(0)
    expect(res.items.every((i) => i.design !== 'Prism Luxe')).toBe(true)
    expect(res.facts.join('\n')).toMatch(/different pattern/i)
  })
})