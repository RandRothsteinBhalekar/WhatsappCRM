/**
 * What a customer message means beyond product search: asking for a person,
 * complaining, chasing an order, or declining. Shared by the handoff rules
 * and the catalogue planner so they read a message the same way. Pure.
 */

/** The customer's own words: no quote line, vision description or system hint. */
export function customerWords(text: string): string {
  return (text ?? '')
    .replace(/\[(?:Customer replied to|Photo looks like|Closest catalogue match|System):[^\]]*\]/gi, ' ')
    .replace(/Customer sent a product photo\.?(?:\s*Caption:)?/gi, ' ')
    .replace(/[‘’]/g, "'")
    .trim()
}

const PERSON = String.raw`(?:human(?:\s+being)?|person|agent|someone|somebody|staff(?:\s+member)?|manager|owner|representative|rep|team(?:\s+member)?|operator|customer\s+(?:service|care|support)|support(?:\s+team)?|sales\s*(?:person|team|rep)?)`
const ASKS_HUMAN_RE = new RegExp(
  [
    String.raw`\b(?:talk|talking|speak|speaking|chat|chatting)\s+(?:to|with)\s+(?:an?\s+|the\s+|your\s+|some\s+|one\s+of\s+your\s+)?(?:real\s+|live\s+|actual\s+)?${PERSON}\b`,
    String.raw`\b(?:connect|transfer|put)\s+me\s+(?:through\s+)?(?:to|with|on\s+to)\b`,
    String.raw`\b(?:is\s+there|can\s+i\s+(?:get|have)|i\s+(?:want|need)|get\s+me|give\s+me|need|want)\s+(?:an?\s+|the\s+|your\s+)?(?:(?:real|live|actual)\s+(?:person|human|agent)|human(?:\s+(?:agent|being|support|help))?|agent|manager|representative|operator|customer\s+(?:service|care|support))\b`,
    String.raw`\b(?:real|live|actual)\s+(?:person|human|agent)\b`,
    String.raw`^\s*(?:please\s+)?(?:team|human|agent|someone|staff|speak\s+to\s+team|talk\s+to\s+team)(?:\s+please)?\s*[!.?]*\s*$|\b(?:ask|check\s+with|get)\s+(?:your|the)\s+team\b|\bteam\s+se\s+(?:baat|pooch|puch)\w*`,
    String.raw`\b(?:someone|somebody|a\s+person|an?\s+agent|staff|manager|owner)\b[^.?!\n]{0,20}\b(?:i\s+can\s+(?:talk|speak|chat)|to\s+(?:talk|speak|chat|call|contact)|(?:please\s+)?(?:call|contact|ring|phone)\s+me)\b`,
    String.raw`\b(?:call|ring|phone)\s+me\b|\bgive\s+me\s+a\s+call\b|\bcall\s*back\b`,
    String.raw`^\s*(?:please\s+|pls\s+)?(?:human|agent|live\s+agent|manager|operator|representative|customer\s+(?:service|care|support)|staff)(?:\s+(?:please|pls|plz|now))?\s*[!.?]*\s*$`,
    String.raw`\b(?:insaan|insan)\b|\b(?:kisi|manager|owner|agent|staff|team|banda|bande|aadmi)\s+se\s+baat\b|\bbaat\s+kar(?:wao|ao|wa)\b|\bcall\s+kar(?:o|iye|na|do)\b`,
    String.raw`(?:किसी|इंसान|मैनेजर)\s*(?:से)?\s*बात`,
  ].join('|'),
  'i',
)
/** "Are you a real person?" asks what the bot is. */
const ASKS_IF_BOT_RE =
  /^\s*(?:hi|hello|hey)?[\s,!.]*(?:are|r)\s+(?:you|u)\b[^.?!]*\b(?:human|person|bot|robot|ai|real|live)\b[^.?!]*[?.!]*\s*$|^\s*(?:am\s+i\s+(?:talking|speaking|chatting)\s+(?:to|with)|is\s+this)\s+(?:an?\s+)?(?:real\s+|live\s+)?(?:human|person|bot|robot|ai)\b[^.?!]*[?.!]*\s*$/i

export function asksForHuman(text: string): boolean {
  const words = customerWords(text)
  if (!words || ASKS_IF_BOT_RE.test(words)) return false
  return ASKS_HUMAN_RE.test(words)
}

const DAMAGE_RE = new RegExp(
  [
    String.raw`\b(?:torn|ripped|damaged|defect(?:ive|s)?|faulty|broken|stained(?!\s+glass)|stains?|(?:has|have|it|they|colou?rs?)\s+faded|discolou?red|shrunk|shrank|frayed|unravel\w*|pilling)\b`,
    String.raw`\b(?:a|the|this)\s+(?:tear|rip|hole|damage)\b|\bholes?\s+in\b|\bthreads?\s+(?:is\s+|are\s+)?(?:coming|came|loose)\b|\bloose\s+threads?\b|\bcolou?r\s+(?:came|ran|bled|is\s+(?:coming|running|bleeding))\b`,
    String.raw`\bwrong\s+(?:item|items|product|size|colou?r|design|order|set|one|thing|sheets?|bedsheets?|parcel|package)\b`,
    String.raw`\b(?:sent|received|got|delivered)\s+(?:me\s+)?(?:the\s+|a\s+)?wrong\b|\bnot\s+what\s+i\s+ordered\b|\b(?:missing|incomplete)\s+(?:item|items|piece|pieces|pillow\w*|sheet|part)\b|\b(?:item|items|pieces?|pillow\w*|sheets?|cover)\s+(?:is|are|was|were)\s+missing\b`,
    String.raw`\b(?:this|that)\s+is\s+what\s+(?:arrived|came|i\s+(?:got|received))\b|\b(?:arrived|came|delivered)\s+(?:like\s+this|in\s+this\s+condition|dirty|wet|with\s+(?:a|an)?\s*(?:hole|stain|tear|mark))\b`,
    String.raw`\bcomplain(?:t|ts|ing)?\b|\bchargeback\b|\b(?:charged|paid|debited)\s+(?:me\s+)?twice\b|\bdouble[\s-]?charg\w*|\bmoney\s+(?:was\s+|has\s+been\s+|got\s+)?(?:deducted|taken)\b`,
    String.raw`\b(?:nikal|utar|phat|fat|chhoot|chut)\s*(?:gaya|gayi|gai|gya)\b|\b(?:galat|kharab|phata|fata|phati|fati)\b|\bpaise\s+kat\b`,
  ].join('|'),
  'i',
)
/** Pre-sale worries ("will it shrink?", "stain resistant") are product questions. */
const PRE_SALE_WORRY_RE =
  /\bstain[\s-]?(?:resistant|proof|free|repellent)\b|\b(?:will|does|do|would|can)\s+(?:it|they|this|these|the\s+colou?r)\s+(?:fade|shrink|stain|pill|get\s+damaged)\b|\b(?:prone\s+to|resistant\s+to)\b|\b(?:hides?|hiding|shows?|showing|avoid)\s+(?:the\s+|any\s+)?stains?\b|\b(?:won'?t|doesn'?t|don'?t)\s+(?:show|stain|fade)\b/i

const RETURN_REQUEST_RE =
  /\b(?:i\s+(?:want|need|would\s+like)|i'd\s+like|want|need|wanting)\s+(?:to\s+(?:get\s+)?)?(?:a\s+|my\s+|an?\s+)?(?:refund|return|exchange|replacement|cancel)\b|\b(?:want|need)\s+to\s+replace\s+(?:it|this|them)\b|\b(?:my|the)\s+(?:refund|return|exchange)\b|\bwhere(?:'s|\s+is)\s+my\s+(?:refund|money)\b|\b(?:refund|return|exchange)\s+(?:my|this|it|them|me)\b|\bplease\s+replace\b|\b(?:want|need|get)\s+my\s+money\s+back\b|\bmoney\s+back\b|\bcancel\s+(?:my|the|this)\s+order\b|\bchange\s+(?:my|the)\s+(?:delivery\s+|shipping\s+)?address\b|\b(?:refund|return|exchange|replace)\s+(?:chahiye|karna|kar\s*do|karni)\b|\bpaise\s+wapas\b/i
/** "Can I return it if I change my mind?" is a policy question. */
const POLICY_QUESTION_RE =
  /\b(?:policy|policies)\b|\bwhat\s+if\b|\bif\s+(?:i|it|they|the|we)\b|\bbefore\s+(?:i|buying|ordering)\b|\bdo\s+you\s+(?:accept|offer|allow|do|have)\b|\bcan\s+(?:i|you|we)\s+(?:return|exchange)\b/i

export function isComplaint(text: string): boolean {
  const words = customerWords(text)
  if (!words) return false
  if (DAMAGE_RE.test(words) && !PRE_SALE_WORRY_RE.test(words)) return true
  return RETURN_REQUEST_RE.test(words) && !POLICY_QUESTION_RE.test(words)
}

const THING = String.raw`(?:order|parcel|package|delivery|shipment|item|items|stuff|sheets|bedsheets?|purchase)`
const TRACKING_RE = new RegExp(
  [
    String.raw`\bwhere(?:'s|\s+is|\s+are)\s+(?:my|the|our)\s+${THING}\b`,
    String.raw`\btrack(?:ing)?\s+(?:my|the|an?|this)?\s*${THING}\b|\b(?:tracking|track)\s*(?:number|link|id|info|details|status)?\s*\??$|\bmy\s+tracking\b`,
    String.raw`\b(?:order|delivery|parcel|shipping)\s+(?:status|update)\b|\bstatus\s+of\s+(?:my|the)\s+${THING}\b`,
    String.raw`\b(?:hasn't|hasnt|has\s+not|haven't|havent|have\s+not|didn't|didnt|did\s+not|never|not\s+yet|still\s+not|not)\s+(?:been\s+|yet\s+)?(?:arrived|arrive|delivered|received|receive|shipped|dispatched|come|turned\s+up|shown\s+up)\b`,
    String.raw`\b(?:still\s+)?waiting\s+(?:for|on)\s+(?:my|the|our)\s+${THING}\b|\b${THING}\s+(?:is\s+)?(?:late|delayed|overdue|lost|missing)\b|\b(?:late|delayed|lost|missing)\s+(?:order|parcel|package|delivery)\b`,
    String.raw`\b(?:when\s+will|has|is)\s+my\s+${THING}\b|\bsupposed\s+to\s+(?:come|arrive)\b`,
    String.raw`\border\s+(?:kahan|kaha|kab|nahi|nahin|nhi|abhi)\b|\babhi\s+tak\s+(?:nahi|nahin|nhi)\b`,
  ].join('|'),
  'i',
)

export function isTracking(text: string): boolean {
  return TRACKING_RE.test(customerWords(text))
}

export function isSupportIssue(text: string): boolean {
  return isComplaint(text) || isTracking(text)
}

const ORDER_REF_RE =
  /\b(?:order|invoice|receipt|ref(?:erence)?)\s*(?:number|num|no\.?|id|#)?\s*(?:is|:|-)?\s*#?\s*[a-z]{0,4}-?\d{3,}\b|\border\b[^.?!\n$]{0,24}(?<![$\d])#?\d{3,}(?!\s*(?:cm|mm|tc|thread|%|dollars?|aud|gsm))|\b\d{3,}\b[^.?!\n]{0,16}\border\b|(?:^|\s)#\d{3,}\b/i
const BARE_REF_RE =
  /^\s*(?:(?:it'?s|its|it\s+is|here(?:'s|\s+is)?|yes|yeah|sure|ok(?:ay)?|my|the|number|no\.?|is|order|num)[\s,.:]*)*#?\s*[a-z]{0,4}-?\d{3,}\s*[.!]*\s*$/i

/** An order number in the message. A bare number only counts when one was expected. */
export function hasOrderRef(text: string, allowBare = false): boolean {
  const words = customerWords(text)
  if (ORDER_REF_RE.test(words.replace(/\b(?:under|below|around|about|within|over|above|budget(?:\s+of)?)\s*\$?\d+/gi, ' '))) return true
  return allowBare && BARE_REF_RE.test(words)
}

const CHECKOUT_TROUBLE_RE =
  /\b(?:link|button|checkout|check\s*out|payment|website|site|page|cart|code|coupon)\b[^.?!\n]{0,25}\b(?:not\s+work\w*|isn'?t\s+work\w*|doesn'?t\s+work|won'?t\s+(?:work|open|load|go\s+through|let)|failed|failing|fails|declined|error|broken|invalid|expired|keeps?\s+failing|nahi\s+chal|kaam\s+nahi)\b|\b(?:can'?t|cannot|unable\s+to|couldn'?t)\s+(?:pay|check\s*out|open\s+the\s+link|place\s+(?:an?|the|my)\s+order|complete\s+(?:my|the)?\s*(?:order|payment|checkout))\b|\bfailed\s+payment\b/i

export function hasCheckoutTrouble(text: string): boolean {
  return CHECKOUT_TROUBLE_RE.test(customerWords(text))
}

const DECLINES_RE =
  /\b(?:not\s+interested|no\s+longer\s+interested|i'?ll\s+pass|don'?t\s+want\s+(?:it|this|them|anything)|nahi\s+chahiye|nahin\s+chahiye|nhi\s+chahiye|rehne\s+do|rahne\s+do)\b|\b(?:already\s+)?(?:bought|purchased|ordered|got)\s+(?:it\s+|one\s+|them\s+)?(?:elsewhere|somewhere\s+else|from\s+(?:another|somewhere))\b/i
const BOUGHT_RE =
  /\b(?:i|we)(?:'ve|\s+have)?\s+(?:just\s+|already\s+)?(?:paid|ordered|purchased|bought|checked\s+out|placed\s+(?:the|my|an)\s+order|made\s+(?:the\s+)?payment)\b|\b(?:payment|order)\s+(?:is\s+)?(?:done|complete|completed|placed|successful)\b|\b(?:order|payment)\s+(?:kar\s+diya|ho\s+gaya)\b/i

/** The customer turned the offer down or says they already bought. */
export function endsPurchase(text: string): boolean {
  const words = customerWords(text)
  return DECLINES_RE.test(words) || BOUGHT_RE.test(words)
}

const HINGLISH_RE =
  /\b(?:hai|hain|kya|chahiye|chaiye|kitne|kitna|kitni|wala|wali|wale|vala|dikhao|dikha|bhejo|bhej|batao|bata|mujhe|mera|meri|aap|apka|aapka|kaise|kaisa|karna|karo|kare|karein|lunga|lungi|loonga|accha|acha|achha|nahi|nahin|nhi|koi|aur|sasta|sasti|mehenga|mehnga|bhai|yeh|ye|iska|iski|hoga|milega|milegi|lena|dena)\b/gi

export function isHinglish(text: string): boolean {
  const hits = customerWords(text).match(HINGLISH_RE) ?? []
  return new Set(hits.map((h) => h.toLowerCase())).size >= 2 || /\b(?:chahiye|dikhao|bhejo|batao|kitne|kitna|lunga|lungi|mujhe)\b/i.test(text)
}
