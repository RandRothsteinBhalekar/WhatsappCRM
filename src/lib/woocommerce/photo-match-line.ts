/**
 * The `[Closest catalogue match: ...]` line that visual matching adds to
 * an inbound photo's text. Kept in a pure module so the planner and the
 * enrichment step can share the format without importing the image stack.
 */

export const MATCH_LINE_LABEL = 'Closest catalogue match'
const NAME_SEP = ' | '
const MATCH_BLOCK_RE = /\[Closest catalogue match:([^\]]*)\]/gi

/** `[Closest catalogue match: A | B]`, or null when there is nothing to show. */
export function formatMatchLine(names: string[]): string | null {
  const clean = names.map((n) => n.trim()).filter(Boolean)
  if (clean.length === 0) return null
  return `[${MATCH_LINE_LABEL}: ${clean.join(NAME_SEP)}]`
}

/** Product names listed in every match line of the text, in order, de-duplicated. */
export function parseMatchNames(text: string): string[] {
  const names: string[] = []
  for (const match of text.matchAll(MATCH_BLOCK_RE)) {
    for (const part of match[1].split('|')) {
      const name = part.trim()
      if (name && !names.includes(name)) names.push(name)
    }
  }
  return names
}

/** The text with match lines removed, so their product names never read as a request. */
export function stripMatchLines(text: string): string {
  return text.replace(MATCH_BLOCK_RE, ' ')
}

/**
 * The `[Customer replied to: "..."]` line the AI context adds when the
 * customer swipe-replies to an earlier message. It names the product the
 * customer means ("in similar pattern…"), but its colour words belong to
 * that product, not to what the customer is asking for now.
 */
export const QUOTE_LINE_LABEL = 'Customer replied to'
const QUOTE_BLOCK_RE = /\[Customer replied to: "([^"\n]*)"\]/i
/** A quote line at the start of a turn, with the newline that follows it. */
export const QUOTE_LINE_PREFIX_RE = /^\[Customer replied to: "[^"\n]*"\]\n?/i

/** `[Customer replied to: "..."]` for the quoted text. */
export function formatQuoteLine(quoted: string): string {
  return `[${QUOTE_LINE_LABEL}: "${quoted}"]`
}

/** Text quoted by the turn, or null. */
export function parseQuotedText(text: string): string | null {
  const m = text.match(QUOTE_BLOCK_RE)
  return m?.[1]?.trim() || null
}

/** The text with quote lines removed, so quoted colours never read as a request. */
export function stripQuoteLines(text: string): string {
  return text.replace(new RegExp(QUOTE_BLOCK_RE.source, 'gi'), ' ')
}
