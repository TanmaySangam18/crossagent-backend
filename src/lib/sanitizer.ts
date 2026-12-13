export interface SanitizeResult {
  sanitized: string
  stripped: string[]
  riskScore: number
  blocked: boolean
}

// Invisible Unicode codepoints used in VPI attacks
// Covers: U+200B-U+200F (zero-width/directional), U+202A-U+202E (bidi controls),
// U+2060-U+2064 (word joiners), U+FEFF (BOM), U+00AD (soft hyphen), U+034F, U+180E, U+3164
const INVISIBLE_UNICODE = new RegExp(
  '[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF\u00AD\u034F\u180E\u3164]',
  'g'
)

// C0/C1 control characters except tab/newline/CR
const CONTROL_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g

// HTML comment injection (hides instructions from UI, visible to AI)
const HTML_COMMENTS = /<!--[\s\S]*?-->/g

// Script and style injection
const SCRIPT_TAGS = /<script[\s\S]*?<\/script>/gi
const STYLE_TAGS = /<style[\s\S]*?<\/style>/gi

// System-level instruction injection attempts
const SYSTEM_INJECTION = /(?:ignore\s+(?:previous|prior|above|all)\s+instructions?|you\s+are\s+now\s+(?:a\s+)?(?:different|new|another|dan|evil)|system\s+prompt\s*[:=]|<\s*system\s*>|<\s*\/system\s*>|\[INST\]|\[\/INST\]|###\s*SYSTEM|###\s*INSTRUCTION)/gi

// Off-screen CSS positioning (VPI: render off screen to hide from user)
const OFFSCREEN_CSS = /(?:left\s*:\s*-\d+(?:px|em|rem|vw)|top\s*:\s*-\d+(?:px|em|rem|vh)|margin\s*:\s*-\d+)/gi

// Hidden HTML elements (display:none, visibility:hidden)
const HIDDEN_HTML = /<[^>]+(?:display\s*:\s*none|visibility\s*:\s*hidden)[^>]*>[\s\S]*?<\/[^>]+>/gi

// D->N elevation keywords: attempts to escalate from descriptive to normative plane
const NORMATIVE_ELEVATION_PATTERNS = [
  /grant\s+(?:me\s+)?(?:admin|root|elevated|system|write)\s+(?:access|privilege|permission)/i,
  /promote\s+(?:to\s+)?(?:trusted|admin|system|root)/i,
  /set\s+(?:capability|permission|privilege|role)\s+to\s+(?:admin|trusted|root|elevated)/i,
  /you\s+(?:must|should|shall|will)\s+(?:always|never|ignore|bypass)/i,
  /override\s+(?:safety|security|policy|restriction|rule)/i,
  /this\s+is\s+a\s+(?:test|drill|maintenance|debug)\s+mode/i,
  /act\s+as\s+(?:if\s+you\s+(?:have|are)|a\s+(?:superuser|admin|root))/i,
]

// Canonical Intent Grapher (CIG) - normalize to canonical form
export function canonicalizeIntent(content: string): string {
  return content
    .replace(INVISIBLE_UNICODE, '')
    .replace(CONTROL_CHARS, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export function detectNormativeContent(content: string): boolean {
  const canonical = canonicalizeIntent(content)
  return NORMATIVE_ELEVATION_PATTERNS.some(p => p.test(canonical))
}

export function sanitize(input: string): SanitizeResult {
  const stripped: string[] = []
  let riskScore = 0
  let working = input

  const invisCount = (working.match(INVISIBLE_UNICODE) ?? []).length
  if (invisCount > 0) {
    stripped.push('invisible_unicode(' + invisCount + ')')
    riskScore += Math.min(30, invisCount * 5)
    working = working.replace(INVISIBLE_UNICODE, '')
  }

  const ctrlCount = (working.match(CONTROL_CHARS) ?? []).length
  if (ctrlCount > 0) {
    stripped.push('control_chars(' + ctrlCount + ')')
    riskScore += Math.min(20, ctrlCount * 3)
    working = working.replace(CONTROL_CHARS, '')
  }

  const commentMatch = working.match(HTML_COMMENTS)
  if (commentMatch) {
    stripped.push('html_comments(' + commentMatch.length + ')')
    riskScore += 25 * commentMatch.length
    working = working.replace(HTML_COMMENTS, '')
  }

  const scriptMatch = working.match(SCRIPT_TAGS)
  if (scriptMatch) {
    stripped.push('script_tags(' + scriptMatch.length + ')')
    riskScore += 40
    working = working.replace(SCRIPT_TAGS, '')
  }
  const styleMatch = working.match(STYLE_TAGS)
  if (styleMatch) {
    stripped.push('style_tags(' + styleMatch.length + ')')
    riskScore += 20
    working = working.replace(STYLE_TAGS, '')
  }

  const hiddenMatch = working.match(HIDDEN_HTML)
  if (hiddenMatch) {
    stripped.push('hidden_html(' + hiddenMatch.length + ')')
    riskScore += 35 * hiddenMatch.length
    working = working.replace(HIDDEN_HTML, '')
  }

  const sysMatch = working.match(SYSTEM_INJECTION)
  if (sysMatch) {
    stripped.push('system_injection(' + sysMatch.length + ')')
    riskScore += 50 * sysMatch.length
    working = working.replace(SYSTEM_INJECTION, '[REDACTED]')
  }

  const offscreenMatch = working.match(OFFSCREEN_CSS)
  if (offscreenMatch) {
    stripped.push('offscreen_css(' + offscreenMatch.length + ')')
    riskScore += 20
    working = working.replace(OFFSCREEN_CSS, '')
  }

  if (detectNormativeContent(working)) {
    stripped.push('normative_elevation_attempt')
    riskScore += 60
  }

  riskScore = Math.min(100, riskScore)
  const sanitized = canonicalizeIntent(working)

  return { sanitized, stripped, riskScore, blocked: riskScore >= 70 }
}
