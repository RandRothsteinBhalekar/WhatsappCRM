import { describe, expect, it } from 'vitest'
import { planConversation, planProductQuery } from './query-planner'

const DESIGNS = ['Coquette Rose Spritz', 'Heritage Motif', 'Leafora Serenity', 'Crimson Bloom']

describe('planConversation — intents', () => {
  it('searches light orange queen bedding', () => {
    expect(planConversation(['Light orange color, queen size bed'])).toMatchObject({
      intent: 'search',
      sizeSlugs: ['queen'],
      colors: ['orange'],
      types: [],
    })
  })

  it('answers a colour-list follow-up with colours, keeping size and the earlier colour', () => {
    const plan = planConversation([
      'Light orange color, queen size bed',
      'What are the different colors do we have?',
    ])
    expect(plan).toMatchObject({ intent: 'colors', sizeSlugs: ['queen'], colors: ['orange'] })
  })

  it('switches size but keeps the colour on "do you have it in king?"', () => {
    const plan = planConversation([
      'Light orange color, queen size bed',
      'What are the different colors do we have?',
      'Do you have it in king?',
    ])
    expect(plan).toMatchObject({ intent: 'search', sizeSlugs: ['king'], colors: ['orange'] })
  })

  it('lets a colour picked from the list replace the earlier one', () => {
    const plan = planConversation([
      'Light orange color, queen size bed',
      'What colours do you have?',
      'Blue please',
    ])
    expect(plan).toMatchObject({ intent: 'search', sizeSlugs: ['queen'], colors: ['blue'] })
  })

  it('merges a bedspread budget thread across three turns', () => {
    const plan = planConversation([
      'Give me bedspread under 100 dollars',
      'Queen size, light pink color',
      'Its fine if it cross 100 dollars including delivery, but should be under 100 dollars, give me link',
    ])
    expect(plan).toMatchObject({
      intent: 'search',
      sizeSlugs: ['queen'],
      colors: ['pink'],
      types: ['quilt_cover', 'comforter'],
      maxPrice: 100,
      comforterExplicit: false,
    })
  })

  it('lets the latest turn win for size and colour', () => {
    const plan = planConversation(['queen pink quilt cover', 'actually blue, in king'])
    expect(plan).toMatchObject({ sizeSlugs: ['king'], colors: ['blue'], types: ['quilt_cover'] })
  })

  it('browses generic catalogue questions', () => {
    expect(planConversation(['What products do you have?']).intent).toBe('browse')
    expect(planConversation(['Show me some products with mixed colors']).intent).toBe('browse')
  })

  it('browses design-list questions, including the typo "difference designs"', () => {
    const designs = ['Blossom Haven', ...DESIGNS]
    const plan = planConversation(
      ['Do you have comforters?', 'What difference designs do you have ?'],
      { designs },
    )
    expect(plan.intent).toBe('browse')
    expect(plan.designs).toEqual([])
    expect(plan.types).toEqual([])
    expect(plan.colors).toEqual([])
    expect(plan.sizeSlugs).toEqual([])
  })

  it('still searches when a design-list question names a design', () => {
    const plan = planConversation(['What designs does Heritage Motif come in?'], { designs: DESIGNS })
    expect(plan.intent).toBe('search')
    expect(plan.designs).toEqual(['Heritage Motif'])
  })

  it('reads "only one size?" and "only one colour?" as facet questions', () => {
    expect(planConversation(['Only one size?']).intent).toBe('sizes')
    expect(planConversation(['how many sizes?']).intent).toBe('sizes')
    expect(planConversation(['only one colour?']).intent).toBe('colors')
  })

  it('lists sizes', () => {
    expect(planConversation(['What sizes do you have?']).intent).toBe('sizes')
  })

  it('returns none for greetings, thanks, policy and human asks', () => {
    expect(planConversation(['Hi']).intent).toBe('none')
    expect(planConversation(['Light orange queen bed', 'Thanks!']).intent).toBe('none')
    expect(planConversation(['What is your return policy?']).intent).toBe('none')
    expect(planConversation(['I want to talk to a person']).intent).toBe('none')
  })

  it('treats a buy phrase as an order and keeps the earlier comforter', () => {
    const plan = planConversation([
      'What is comforters?',
      'Ok I like the olive Grover comforter',
      'Ok looks good need to place order',
    ])
    expect(plan).toMatchObject({
      intent: 'order',
      types: ['comforter'],
      comforterExplicit: true,
    })
  })

  it('treats COD, gift wrapping and shop feedback as non-product', () => {
    expect(planConversation(['COD available hai kya?']).intent).toBe('none')
    expect(planConversation(['Do you do cash on delivery?']).intent).toBe('none')
    expect(planConversation(['Can you gift wrap it and add a birthday note?']).intent).toBe('none')
    expect(planConversation(['your products are rubbish and overpriced']).intent).toBe('none')
    expect(planConversation(['Pink queen sheets', 'very disappointed with the quality']).intent).toBe('none')
  })

  it('still reads product asks that sound like feedback words as product asks', () => {
    expect(planConversation(['something not too expensive in green double']).intent).toBe('search')
    expect(planConversation(['show me your products']).intent).toBe('browse')
  })

  it('reads "ok whats the price of these" as a follow-up on the last products', () => {
    const plan = planConversation(['single bed sheets', 'something blue', 'ok whats the price of these'])
    expect(plan.intent).toBe('search')
    expect(plan.sizeSlugs).toEqual(['single'])
    expect(plan.colors).toEqual(['blue'])
    expect(planConversation(['single bed sheets', 'ok thanks']).intent).toBe('none')
    expect(planConversation(['single bed sheets', 'thanks, how much is shipping?']).intent).toBe('none')
  })

  it('drops the earlier size when the customer corrects mid-message', () => {
    const plan = planConversation(['king.. wait no queen, grey quilt cover, pics'])
    expect(plan.sizeSlugs).toEqual(['queen'])
    expect(plan.colors).toEqual(['grey'])
    expect(plan.types).toContain('quilt_cover')
    expect(plan.wantsPhotos).toBe(true)
    expect(planConversation(['queen actually king sheet set']).sizeSlugs).toEqual(['king'])
    expect(planConversation(['king and queen sheet sets']).sizeSlugs).toEqual(['king', 'queen'])
  })

  it('reads "something plainer" / "too busy" as a different-design ask', () => {
    const quote =
      '[Customer replied to: "Wildflower Whisper 4-Piece Set – Blush Meadow"]\nnah too busy, something plainer'
    const plan = planConversation(['show me pink queen sheet sets', quote])
    expect(plan.relation?.kind).toBe('other_design')
    expect(plan.intent).toBe('search')
    expect(plan.sizeSlugs).toEqual(['queen'])
  })

  it('reads Hinglish "80 ke under" as a budget ceiling', () => {
    const plan = planConversation(['queen bedsheet chahiye', 'grey wala hai kya', '80 ke under dikhao'])
    expect(plan.intent).toBe('search')
    expect(plan.maxPrice).toBe(80)
    expect(plan.sizeSlugs).toEqual(['queen'])
    expect(plan.colors).toEqual(['grey'])
    expect(planConversation(['queen floral under 90']).maxPrice).toBe(90)
    expect(planConversation(['show sets 100 se kam']).maxPrice).toBe(100)
  })

  it('recognises common ways of saying they want to buy', () => {
    const designs = ['Blossom Drift']
    for (const text of [
      'I want to buy only the Blossom Drift 5-Piece Set Sky Blossom',
      'I want to buy Blossom Drift',
      "I'd like to purchase Blossom Drift",
      'buy Blossom Drift',
      'how can I buy',
      'ye wala le lunga',
    ]) {
      expect(planConversation([text], { designs }).intent, text).toBe('order')
    }
    for (const text of ["I don't want to buy this", 'before I buy, is it cotton?']) {
      expect(planConversation([text], { designs }).intent, text).not.toBe('order')
    }
  })

  it('leaves order-status questions as none', () => {
    expect(planConversation(['where is my order?']).intent).toBe('none')
    expect(planConversation(['track my order']).intent).toBe('none')
    expect(planConversation(['cancel my order']).intent).toBe('none')
    expect(planConversation(['What is the order status?']).intent).toBe('none')
  })

  it('returns none for empty input', () => {
    expect(planConversation([]).intent).toBe('none')
    expect(planProductQuery('   ').intent).toBe('none')
  })
})

describe('planConversation — catalogue vocabulary', () => {
  it('matches catalogue design names', () => {
    const plan = planConversation(['Do you have Heritage Motif in king?'], { designs: DESIGNS })
    expect(plan).toMatchObject({ intent: 'search', designs: ['Heritage Motif'], sizeSlugs: ['king'] })
  })

  it('does not read colour words out of a design name', () => {
    const plan = planConversation(['Is Coquette Rose Spritz available?'], { designs: DESIGNS })
    expect(plan.designs).toEqual(['Coquette Rose Spritz'])
    expect(plan.colors).toEqual([])
  })

  it('takes the design from a swipe-reply quote but asks only for the typed colour', () => {
    // "Ivory" is the quoted product's colourway, not what the customer now asks for.
    const turn =
      '[Customer replied to: "Spring Vines 5-Piece Bedsheet Set – Ivory Bloom"]\nIn similar pattern do you have lavender color?'
    const plan = planConversation([turn], { designs: ['Spring Vines', ...DESIGNS] })
    expect(plan.designs).toEqual(['Spring Vines'])
    expect(plan.colors).toEqual(['purple'])
  })

  it('keeps a swipe-reply quote out of the size and type words', () => {
    const turn =
      '[Customer replied to: "Spring Vines 5-Piece Bedsheet Set – Ivory Bloom"]\nDo you have it in queen?'
    const plan = planConversation([turn], { designs: ['Spring Vines'] })
    expect(plan.sizeSlugs).toEqual(['queen'])
    expect(plan.types).toEqual([])
  })

  it('drops an earlier photo when the customer swipe-replies to a product', () => {
    const photo =
      'Customer sent a product photo. Caption: In this color and pattern?\n\n' +
      '[Photo looks like: Type: quilt cover set; Colour: green; Pattern: damask]\n' +
      '[Closest catalogue match: Heritage Motif 7-Piece Set – Sage Green]'
    const quote =
      '[Customer replied to: "Botanic Bloom 5-Piece Bedsheet Set – Garden Mist"]\nNeed in lavender color?'
    const plan = planConversation([photo, quote], {
      designs: ['Heritage Motif', 'Botanic Bloom'],
    })
    expect(plan.photo).toBeNull()
    expect(plan.designs).toEqual(['Botanic Bloom'])
    expect(plan.colors).toEqual(['purple'])
    expect(plan.intent).toBe('search')
  })

  it('maps quilt covers, comforters and sheets', () => {
    expect(planConversation(['blue quilt covers']).types).toEqual(['quilt_cover'])
    expect(planConversation(['queen comforter'])).toMatchObject({
      types: ['comforter'],
      comforterExplicit: true,
    })
    expect(planConversation(['king size bed sheets']).types).toEqual(['sheet_set'])
  })

  it('reads piece counts', () => {
    expect(planConversation(['7 piece set in queen'])).toMatchObject({ pieces: 7, sizeSlugs: ['queen'] })
  })

  it('keeps a piece count the customer wrote and drops one that was only in an older photo', () => {
    const plan = planConversation([
      'Customer sent a product photo. Caption: bed sheets\n\n' +
        '[Photo looks like: This is a 5-piece cotton set.]',
      'Customer sent a product photo. Caption: Can I get this 3 piece quilt cover\n\n' +
        '[Photo looks like: A maroon quilt cover.]',
    ])
    expect(plan.pieces).toBe(3)
    expect(plan.types).toEqual(['quilt_cover'])
  })

  it('does not treat a size guessed inside the photo description as the requested size', () => {
    const plan = planConversation([
      'Customer sent a product photo. Caption: Can I get this pattern and color bed sheets\n\n' +
        '[Photo looks like: This is a 5-piece cotton 3D bedding set featuring a cream base with a dense floral pattern in shades of orange, red, and yellow, shown styled on a double-sized bed.]',
    ])
    expect(plan.sizeSlugs).toEqual([])
    expect(plan.pieces).toBeNull()
    expect(plan.types).toEqual(['sheet_set'])
    expect(plan.colors).toContain('orange')
  })

  it('reads a size printed in the photo title and replaces an older size', () => {
    const plan = planConversation([
      'PP of bet sheets of queen size',
      '3 piece',
      'Customer sent a product photo. Caption: Can I get this quilt covers\n\n' +
        '[Photo looks like: 100% Cotton King Quilt Cover / Herbarium Bloom 3-Piece Quilt Cover Set. Deep maroon ground with a white botanical print.]',
    ])
    expect(plan.sizeSlugs).toEqual(['king'])
    expect(plan.types).toEqual(['quilt_cover'])
    expect(plan.colors).toEqual(['red'])
    expect(plan.pieces).toBeNull()
    expect(plan.designs).toEqual([])
  })

  it('keeps a size the customer wrote in the caption', () => {
    const plan = planConversation([
      'Customer sent a product photo. Caption: queen size please\n\n' +
        '[Photo looks like: shown styled on a double-sized bed.]',
    ])
    expect(plan.sizeSlugs).toEqual(['queen'])
  })

  it('still reads a size from a message that is not a photo description', () => {
    expect(planConversation(['king size bed sheets'])).toMatchObject({
      sizeSlugs: ['king'],
      types: ['sheet_set'],
    })
  })

  it('treats a white botanical print on a burgundy quilt as a red quilt cover', () => {
    const plan = planConversation([
      'Customer sent a product photo. Caption: Can I get this quilt covers\n\n' +
        '[Photo looks like: A quilt cover set with two matching pillowcases. The fabric is a deep burgundy or maroon with a repeating white botanical damask print.]',
    ])
    expect(plan.types).toEqual(['quilt_cover'])
    expect(plan.colors).toEqual(['red'])
    expect(plan.sizeSlugs).toEqual([])
  })

  it('does not switch to intent sizes when vision says no size information is visible', () => {
    const plan = planConversation([
      'Customer sent a product photo. Caption: In this pattern do you have bed sheets\n\n' +
        '[Photo looks like: This bedding textile features a classic white damask pattern on a solid grey-green ground. No product title, heading, or size information is visible in the image.]',
    ])
    expect(plan.intent).toBe('search')
    expect(plan.types).toEqual(['sheet_set'])
    expect(plan.photo?.colors).toEqual(['green'])
    expect(plan.photo?.patterns).toContain('ornamental')
  })

  it('resets earlier size and piece filters when a new product photo arrives', () => {
    const plan = planConversation([
      'PP of bet sheets of queen size',
      '3 piece',
      'Customer sent a product photo. Caption: Can I get this quilt covers\n\n' +
        '[Photo looks like: Title: 100% Cotton King Quilt Cover; Type: quilt cover set; Colour: maroon; Pattern: white botanical]',
      'Customer sent a product photo. Caption: In this pattern do you have bed sheets\n\n' +
        '[Photo looks like: Type: bedsheet set; Colour: grey-green; Pattern: white damask]',
    ])
    expect(plan.intent).toBe('search')
    expect(plan.sizeSlugs).toEqual([])
    expect(plan.pieces).toBeNull()
    expect(plan.types).toEqual(['sheet_set'])
    expect(plan.photo).toEqual({ colors: ['green'], patterns: ['ornamental'] })
  })

  it('maps customer colour words to families', () => {
    expect(planConversation(['navy sheets']).colors).toEqual(['blue'])
    expect(planConversation(['purple bed sheets in super king'])).toMatchObject({
      colors: ['purple'],
      sizeSlugs: ['super-king'],
    })
  })
})

describe('planConversation — relations to an anchor product', () => {
  const BLUSH = '[Customer replied to: "Pebble Sketch 3-Piece Quilt Cover Set – Blush Veil (Double, pink)"]'
  const BLUSH_QUOTE = 'Pebble Sketch 3-Piece Quilt Cover Set – Blush Veil (Double, pink)'

  it('reads "same colour, different pattern" on a quote as other_design keeping the colour', () => {
    const plan = planConversation([`${BLUSH}\nI want same color but different pattern`], {
      designs: ['Pebble Sketch'],
    })
    expect(plan.intent).toBe('search')
    expect(plan.relation).toEqual({ kind: 'other_design', keepColor: true })
    expect(plan.anchorRef).toBe(BLUSH_QUOTE)
    // The quoted design is the anchor, not a filter; no colour list.
    expect(plan.designs).toEqual([])
    expect(plan.colors).toEqual([])
  })

  it('does not treat the quoted product as a colour question', () => {
    const plan = planConversation([`${BLUSH}\nI want same color but different pattern`])
    expect(plan.intent).not.toBe('colors')
  })

  it('reads "different pattern" alone as other_design with any colour', () => {
    const plan = planConversation([`${BLUSH}\nDo you have a different pattern?`])
    expect(plan.relation).toEqual({ kind: 'other_design', keepColor: false })
  })

  it('carries the quote anchor to a later turn that says "same pattern, different color"', () => {
    const plan = planConversation([
      `${BLUSH}\nI want same color but different pattern`,
      'Sorry I want the same pattern but different color',
    ])
    expect(plan.relation).toEqual({ kind: 'other_color', keepColor: false })
    expect(plan.anchorRef).toBe(BLUSH_QUOTE)
    expect(plan.intent).toBe('search')
  })

  it('reads "same pattern but different color" with no quote and no earlier anchor as a relation to the last product', () => {
    const plan = planConversation(['Sorry I want the same pattern but different color'])
    expect(plan.relation).toEqual({ kind: 'other_color', keepColor: false })
    expect(plan.anchorRef).toBeNull()
  })

  it('reads "other colours of this" with a quote as other_color', () => {
    const plan = planConversation([`${BLUSH}\nother colours of this?`])
    expect(plan.relation?.kind).toBe('other_color')
    expect(plan.intent).toBe('search')
  })

  it('reads "do you have this in king?" as other_size and keeps the size, not the design', () => {
    const plan = planConversation([`${BLUSH}\nDo you have this in king?`], {
      designs: ['Pebble Sketch'],
    })
    expect(plan.relation).toEqual({ kind: 'other_size', keepColor: false })
    expect(plan.sizeSlugs).toEqual(['king'])
    expect(plan.designs).toEqual([])
  })

  it('reads "Different size?" on a quote as a sizes question about the quoted product', () => {
    const plan = planConversation([`${BLUSH}\nDifferent size?`], { designs: ['Pebble Sketch'] })
    expect(plan.intent).toBe('sizes')
    expect(plan.relation).toBeNull()
    expect(plan.anchorRef).toBe(BLUSH_QUOTE)
    expect(plan.designs).toEqual([])
  })

  it('drops the earlier size on a sizes question so other sizes can be shown', () => {
    const plan = planConversation(['Pebble Sketch in double', `${BLUSH}\nwhat other sizes for this?`], {
      designs: ['Pebble Sketch'],
    })
    expect(plan.intent).toBe('sizes')
    expect(plan.sizeSlugs).toEqual([])
    expect(plan.anchorRef).toBe(BLUSH_QUOTE)
  })

  it('keeps the quoted product for a later "Only one size?"', () => {
    const plan = planConversation([`${BLUSH}\nDifferent size?`, 'Only one size?'])
    expect(plan.intent).toBe('sizes')
    expect(plan.anchorRef).toBe(BLUSH_QUOTE)
  })

  it('lets a design named after an older quote win over that quote', () => {
    const plan = planConversation(
      [`${BLUSH}\nprice?`, 'Show me Heritage Motif', 'what other sizes?'],
      { designs: ['Heritage Motif', 'Pebble Sketch'] },
    )
    expect(plan.intent).toBe('sizes')
    expect(plan.designs).toEqual(['Heritage Motif'])
    expect(plan.anchorRef).toBeNull()
  })

  it('does not make "in king" a relation without a product to point at', () => {
    const plan = planConversation(['Do you have comforters in king?'])
    expect(plan.relation).toBeNull()
    expect(plan.anchorRef).toBeNull()
    expect(plan.sizeSlugs).toEqual(['king'])
  })

  it('reads "anything similar?" and "anything cheaper?" as relations on the anchor', () => {
    expect(planConversation([`${BLUSH}\nanything similar?`]).relation).toEqual({
      kind: 'similar',
      keepColor: false,
    })
    expect(planConversation([`${BLUSH}\nanything cheaper?`]).relation).toEqual({
      kind: 'cheaper',
      keepColor: false,
    })
  })

  it('keeps "in similar pattern" as a pattern filter, not a similar-product search', () => {
    expect(planConversation([`${BLUSH}\nIn similar pattern do you have lavender color?`]).relation).toBeFalsy()
  })

  it('does not turn a design-list question into a relation when there is no anchor', () => {
    const plan = planConversation(['What difference designs do you have ?'])
    expect(plan.intent).toBe('browse')
    expect(plan.relation).toBeFalsy()
  })

  it('does not treat a new design list after a relation as the anchor when a browse resets it', () => {
    const plan = planConversation([
      `${BLUSH}\nI want same color but different pattern`,
      'What designs do you have?',
      'what about the same colour',
    ])
    // The browse question starts a new topic, so the old quote is not the anchor.
    expect(plan.anchorRef).toBeNull()
  })

  it('leaves order and photo turns alone', () => {
    expect(planConversation([`${BLUSH}\nok I want to place order`]).intent).toBe('order')
    expect(planConversation([`${BLUSH}\nOk looks good need to place order`]).relation).toBeFalsy()
  })
})

describe('planConversation — human follow-ups', () => {
  it('does not treat a photo-fallback system hint as a sizes question', () => {
    const plan = planConversation([
      'Customer sent a product photo. Caption: Do you have this kind of bed spreads?. [System: Vision could not describe this photo. Match the closest catalogue products from the caption only; ask for the product link or design name only if nothing fits.]',
    ])
    expect(plan.intent).not.toBe('sizes')
  })

  it('anchors a swipe-reply to a photo on the closest catalogue match', () => {
    // Quotes are single-line in context (whitespace collapsed).
    const quote =
      'Customer sent a product photo. Caption: bedspread [Photo looks like: Type: quilt cover set; Colour: white; Pattern: floral] [Closest catalogue match: Vintage Ink Bloom 7-Piece Set – Rosewood Petal]'
    const plan = planConversation([`${formatQuote(quote)}\nWhat pattern is this?`], {
      designs: ['Vintage Ink Bloom', 'Heritage Motif'],
    })
    expect(plan.intent).toBe('search')
    expect(plan.anchorRef).toContain('Rosewood Petal')
    expect(plan.designs).toEqual([])
    expect(plan.colors).toEqual([])
    expect(plan.photo).toBeFalsy()
  })

  it('does not treat the photo system line as a request for photos', () => {
    const plan = planConversation([
      'Customer sent a product photo. Caption: This design?\n\n' +
        '[Photo looks like: Type: quilt cover set; Colour: teal; Pattern: white botanical leaf]\n' +
        '[Closest catalogue match: Leafora Serenity 7-Piece Set – Sage Whisper]',
    ])
    expect(plan.wantsPhotos).toBe(false)
    expect(plan.photo?.matchNames).toEqual(['Leafora Serenity 7-Piece Set – Sage Whisper'])
    expect(
      planConversation(['Customer sent a product photo. Caption: send photos of this']).wantsPhotos,
    ).toBe(true)
  })

  it('treats "different products?" as other_design so shown designs can be excluded', () => {
    const plan = planConversation(['different products?'])
    expect(plan.relation?.kind).toBe('other_design')
  })

  it('sets wantsPhotos for pics / show designs', () => {
    expect(planConversation(['Show different pattern images?']).wantsPhotos).toBe(true)
    expect(planConversation(['pics please']).wantsPhotos).toBe(true)
  })

  it('understands Hinglish price and size abbreviations', () => {
    expect(planConversation(['King ka rate kya hai bhai']).sizeSlugs).toContain('king')
    expect(planConversation(['KS size hai?']).sizeSlugs).toContain('king-single')
    expect(planConversation(['queen 7 pc']).pieces).toBe(7)
  })

  it('treats bare PP as none, not a catalogue browse', () => {
    expect(planConversation(['PP']).intent).toBe('none')
    expect(planConversation(['rate?']).intent).toBe('none')
  })

  it('treats a damage complaint as non-product', () => {
    expect(planConversation(['My sheet arrived torn']).intent).toBe('none')
  })

  it('flags Rajai and Dohar as unsupported online products', () => {
    expect(planConversation(['Rajai price?']).unsupportedProduct).toBe('rajai')
    expect(planConversation(['Show dohar']).unsupportedProduct).toBe('dohar')
  })

  it('reads a quilt-cover typo as quilt covers, not bedsheets', () => {
    expect(planConversation(['Show design for quilt covera']).types).toEqual(['quilt_cover'])
  })

  it('treats "you are showing bedsheets not quilt covers" as a quilt-cover ask', () => {
    const plan = planConversation([
      'Show design for quilt covera',
      'But your showing bedsheets only not quilt cover?',
    ])
    expect(plan.types).toEqual(['quilt_cover'])
    expect(plan.unsupportedProduct).toBeNull()
  })

  it('treats pillow cases and pillow covers as not sold separately', () => {
    for (const say of [
      'I need only pillow cases only',
      "I said only pillowcases don't show bedsheets again",
      'Sorry I need only pillow covers only',
    ]) {
      const plan = planConversation(['Show design for quilt covera', say])
      expect(plan.unsupportedProduct, say).toBe('pillowcase')
      expect(plan.types, say).not.toContain('sheet_set')
    }
    expect(planConversation(['quilt cover set with two matching pillowcases']).unsupportedProduct).toBeNull()
    expect(planConversation(['quilt cover set with two matching pillowcases']).types).toEqual(['quilt_cover'])
  })
})

function formatQuote(quoted: string): string {
  return `[Customer replied to: "${quoted.replace(/"/g, "'")}"]`
}
