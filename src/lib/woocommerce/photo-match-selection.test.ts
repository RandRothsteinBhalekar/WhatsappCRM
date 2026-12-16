import { describe, expect, it } from 'vitest'
import { buildSnapshot } from './catalogue'
import { fixtureProduct } from './catalogue-fixtures'
import { includedItemsFrom, includesQuiltCoverFrom } from './infer-size'
import { formatMatchLine, formatQuoteLine } from './photo-match-line'
import { planConversation } from './query-planner'
import { formatCatalogueExcerpt, selectFromCatalogue } from './retrieve-products'

const SAGE = 'Heritage Motif 7-Piece Set – Sage Green'
const GREY = 'Heritage Motif 7-Piece Set – Stone Grey'
const DAMASK = 'Urban Damask Stripe 3-Piece Quilt Cover Set – Slate Whisper'

const snapshot = buildSnapshot(
  'https://shop.example',
  [
    fixtureProduct(11, DAMASK, 'queen', 119),
    fixtureProduct(8, SAGE, 'super-king', 165),
    fixtureProduct(6, GREY, 'king', 155),
  ],
  0,
)

/** The photo turn as enrichment writes it for the real damask photo. */
const PHOTO = 'Customer sent a product photo. [Photo looks like: Colour: grey; Pattern: white damask]'

function run(turns: string[]) {
  const plan = planConversation(turns, { designs: snapshot.designs })
  const selection = selectFromCatalogue(snapshot.items, plan, { customerTurns: turns })
  return { plan, names: selection.items.map((i) => i.name), selection }
}

describe('photo matching in product selection', () => {
  it('reproduces the miss: colour-and-pattern text alone picks the damask set first', () => {
    const { names } = run([PHOTO])
    expect(names[0]).toBe(DAMASK)
  })

  it('puts the visually matched product first, ahead of the text tiers', () => {
    const turns = [`${PHOTO}\n${formatMatchLine([SAGE, GREY])}`]
    const { names, selection } = run(turns)
    expect(names[0]).toBe(SAGE)
    expect(names[1]).toBe(GREY)
    expect(selection.match).toBe('exact')
    expect(selection.facts.join('\n')).toContain('Closest match to the photo (visual comparison)')
  })

  it('still applies the size filter to visually matched products and explains the drop', () => {
    const turns = [`Do you have this in king size\n${PHOTO}\n${formatMatchLine([SAGE, GREY])}`]
    const { names, selection } = run(turns)
    expect(names).not.toContain(SAGE)
    expect(names[0]).toBe(GREY)
    expect(selection.facts.join('\n')).toContain(SAGE)
    expect(selection.facts.join('\n')).toContain('Super King')
  })

  it('10:26 turn: bedspreads caption + Type: quilt cover set still puts Heritage Motif Sage Green first', () => {
    const turn =
      'Customer sent a product photo. Caption: Do sell bedspreads in this pattern and color?\n\n' +
      '[Photo looks like: Type: quilt cover set; Colour: green; Pattern: white damask]\n' +
      formatMatchLine([SAGE])
    const { names, selection } = run([turn])
    expect(names[0]).toBe(SAGE)
    expect(formatCatalogueExcerpt(selection.items[0])).toContain(selection.items[0].permalink)
  })

  it('09:54 turn: guessed Type: fitted sheet never drops the matched product', () => {
    const turn =
      'Customer sent a product photo. Caption: Do sell bedspreads in this pattern and color?\n\n' +
      '[Photo looks like: Type: fitted sheet; Colour: green; Pattern: white damask]\n' +
      formatMatchLine([SAGE])
    const { plan, names } = run([turn])
    expect(plan.types).toEqual(['quilt_cover', 'comforter'])
    expect(names[0]).toBe(SAGE)
  })

  it('comforter caption still shows the visual match first with a type note', () => {
    const turn =
      'Customer sent a product photo. Caption: Do you sell comforters in this pattern?\n\n' +
      '[Photo looks like: Type: quilt cover set; Colour: green; Pattern: white damask]\n' +
      formatMatchLine([SAGE])
    const { names, selection } = run([turn])
    expect(names[0]).toBe(SAGE)
    expect(selection.facts.join('\n')).toMatch(/The photo matches Heritage Motif 7-Piece Set – Sage Green/i)
  })

  it('parses the store Included list without triggering on upsells or size tables', () => {
    const sevenPieceHtml =
      '<p><strong>Included</strong></p><p>1 Fitted Sheet, 1 Flat Sheet, 4 Pillowcases, 1 Quilt Cover (Matching Design)</p>'
    const fourPieceHtml =
      '<p>Included :</p><p>1 Fitted Sheet, 1 Flat Sheet, 2 Pillowcases</p>' +
      '<p>Just $50 more for the full 7-piece set — quilt cover + 2 extra pillowcases included.</p>' +
      '<table><tr><td>Quilt Cover (L x W)</td><td>210 x 210 cm</td></tr></table>'

    const sevenIncluded = includedItemsFrom(sevenPieceHtml, null)
    const fourIncluded = includedItemsFrom(fourPieceHtml, null)
    expect(sevenIncluded).toContain('1 Quilt Cover')
    expect(fourIncluded).toBe('1 Fitted Sheet, 1 Flat Sheet, 2 Pillowcases')
    expect(includesQuiltCoverFrom(sevenIncluded, 'sheet_set', 7)).toBe(true)
    expect(includesQuiltCoverFrom(fourIncluded, 'sheet_set', 4)).toBe(false)
    expect(includesQuiltCoverFrom(null, 'sheet_set', 5)).toBe(true)
    expect(includesQuiltCoverFrom(null, 'sheet_set', 4)).toBe(false)
  })

  it('a match line never adds colour, design, or size filters', () => {
    const without = run([PHOTO]).plan
    const withLine = run([`${PHOTO}\n${formatMatchLine([SAGE])}`]).plan
    expect(withLine.colors).toEqual(without.colors)
    expect(withLine.designs).toEqual(without.designs)
    expect(withLine.sizeSlugs).toEqual(without.sizeSlugs)
    expect(withLine.types).toEqual(without.types)
    expect(withLine.photo?.colors).toEqual(without.photo?.colors)
    expect(withLine.photo?.patterns).toEqual(without.photo?.patterns)
    expect(withLine.photo?.matchNames).toEqual([SAGE])
  })

  it('a match line alone can start a photo search', () => {
    const { plan } = run([`Customer sent a product photo.\n${formatMatchLine([SAGE])}`])
    expect(plan.photo?.matchNames).toEqual([SAGE])
  })

  it('without a match line, the plan carries no match names', () => {
    expect(run([PHOTO]).plan.photo?.matchNames).toBeUndefined()
  })

  it('sells the matched colourway when the customer says this design only', () => {
    const sage = 'Leafora Serenity 7-Piece Set – Sage Whisper'
    const marigold = 'Leafora Serenity 7-Piece Set – Marigold Ember'
    const snap = buildSnapshot(
      'https://shop.example',
      [
        fixtureProduct(21, sage, 'super-king', 165),
        fixtureProduct(22, marigold, 'super-king', 165),
        fixtureProduct(23, sage, 'queen', 145),
      ],
      0,
    )
    const photo =
      'Customer sent a product photo. Caption: This design? ' +
      '[Photo looks like: Type: quilt cover set; Colour: teal; Pattern: white botanical leaf] ' +
      formatMatchLine([sage])
    const follow = `${formatQuoteLine(photo)}\nNo I want this design only`
    const plan = planConversation([photo, follow], { designs: snap.designs })
    const selection = selectFromCatalogue(snap.items, plan, { customerTurns: [photo, follow] })
    expect(plan.colors).toEqual([])
    expect(plan.designs).toEqual([])
    expect(plan.anchorRef).toContain('Sage Whisper')
    expect(selection.items.map((i) => i.colorName)).not.toContain('Marigold Ember')
    expect(selection.items.every((i) => i.name === sage)).toBe(true)
    expect(selection.items.map((i) => i.sizeSlug).sort()).toEqual(['queen', 'super-king'])
  })

  it('keeps that colourway when the follow-up only changes size', () => {
    const sage = 'Leafora Serenity 7-Piece Set – Sage Whisper'
    const marigold = 'Leafora Serenity 7-Piece Set – Marigold Ember'
    const snap = buildSnapshot(
      'https://shop.example',
      [
        fixtureProduct(21, sage, 'super-king', 165),
        fixtureProduct(22, marigold, 'super-king', 165),
        fixtureProduct(23, sage, 'queen', 145),
      ],
      0,
    )
    const photo =
      'Customer sent a product photo. Caption: This design? ' +
      '[Photo looks like: Type: quilt cover set; Colour: teal; Pattern: white botanical leaf] ' +
      formatMatchLine([sage])
    const follow = `${formatQuoteLine(photo)}\nDo you have it in queen?`
    const plan = planConversation([photo, follow], { designs: snap.designs })
    const selection = selectFromCatalogue(snap.items, plan, { customerTurns: [photo, follow] })
    expect(plan.sizeSlugs).toEqual(['queen'])
    expect(plan.colors).toEqual([])
    expect(selection.items.map((i) => i.name)).toEqual([sage])
    expect(selection.items[0]?.sizeSlug).toBe('queen')
  })

  it('searches the new colour instead of locking the old colourway', () => {
    const sage = 'Leafora Serenity 7-Piece Set – Sage Whisper'
    const snap = buildSnapshot('https://shop.example', [fixtureProduct(21, sage, 'super-king', 165)], 0)
    const photo =
      'Customer sent a product photo. Caption: This design? ' +
      '[Photo looks like: Colour: teal; Pattern: botanical leaf] ' +
      formatMatchLine([sage])
    const follow = `${formatQuoteLine(photo)}\nNeed in lavender?`
    const plan = planConversation([photo, follow], { designs: snap.designs })
    expect(plan.colors).toEqual(['purple'])
    expect(plan.designs).toContain('Leafora Serenity')
    expect(plan.anchorRef ?? '').not.toContain('Sage Whisper')
  })
})
