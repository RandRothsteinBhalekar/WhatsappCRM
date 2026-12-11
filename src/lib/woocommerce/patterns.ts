/**
 * Pattern families for bedding / home-textiles photo-to-catalogue matching.
 *
 * Bridges the gap between how a customer or vision model describes a photo
 * ("damask", "medallion", "Greek key") and how the store copy describes the
 * same design ("ornamental motifs", "Pattern: Heritage Motif", "geometric").
 */
export const PATTERN_FAMILIES: Record<string, string[]> = {
  ornamental: [
    'damask',
    'ornamental',
    'medallion',
    'paisley',
    'baroque',
    'mandala',
    'filigree',
    'heritage',
    'motif',
    'motifs',
    'traditional',
    'brocade',
    'scrollwork',
    'block print',
    'block-print',
  ],
  floral: [
    'floral',
    'florals',
    'flower',
    'flowers',
    'blossom',
    'blossoms',
    'bloom',
    'blooms',
    'rose',
    'roses',
    'petal',
    'petals',
    'wildflower',
    'wildflowers',
    'meadow',
    'daisy',
    'daisies',
    'peony',
    'garden',
  ],
  botanical: [
    'botanical',
    'leaf',
    'leaves',
    'leafy',
    'fern',
    'ferns',
    'vine',
    'vines',
    'foliage',
    'herbarium',
    'olive branch',
    'olive branches',
    'sprig',
    'sprigs',
    'palm',
    'tropical',
    'eucalyptus',
    'branch',
    'branches',
    'leafora',
  ],
  geometric: [
    'geometric',
    'grid',
    'gridline',
    'stripe',
    'stripes',
    'striped',
    'check',
    'checked',
    'gingham',
    'plaid',
    'chevron',
    'herringbone',
    'greek key',
    'lattice',
    'prism',
    'strata',
    'diamond',
    'diamonds',
    'trellis',
    'hexagon',
    'zigzag',
  ],
  abstract: [
    'abstract',
    'watercolour',
    'watercolor',
    'marble',
    'marbled',
    'ombre',
    'tie dye',
    'tie-dye',
    'brushstroke',
    'swirl',
    'speckled',
    'terrazzo',
    'spritz',
  ],
  plain: [
    'plain',
    'solid colour',
    'solid color',
    'solid-colour',
    'solid-color',
    'minimalist',
    'crisp white',
    'unpatterned',
  ],
}

const PATTERN_REGEXES: { family: string; re: RegExp }[] = Object.entries(
  PATTERN_FAMILIES,
).map(([family, terms]) => ({
  family,
  re: new RegExp(
    `\\b(?:${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`,
    'i',
  ),
}))

/** Pattern families matched in `text`, in `PATTERN_FAMILIES` order. */
export function patternFamiliesOf(text: string | null | undefined): string[] {
  if (!text) return []
  const normalized = text.replace(/[\u2010-\u2014]/g, '-')
  const out: string[] = []
  for (const { family, re } of PATTERN_REGEXES) {
    if (re.test(normalized)) out.push(family)
  }
  return out
}
