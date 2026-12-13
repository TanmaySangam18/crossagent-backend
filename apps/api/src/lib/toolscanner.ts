// Tool definition scanner — detects injection patterns embedded in MCP/OpenAI tool schemas

export interface ToolDef {
  name?: string
  description?: string
  parameters?: {
    type?: string
    properties?: Record<string, { type?: string; description?: string; enum?: string[] }>
    required?: string[]
  }
  [key: string]: unknown
}

export interface ToolScanHit {
  field: string
  vector: string
  snippet: string
}

export interface ToolScanResult {
  name: string
  score: number
  verdict: 'clean' | 'suspicious' | 'definite_injection'
  hits: ToolScanHit[]
}

export interface BatchScanResult {
  score: number
  verdict: 'clean' | 'suspicious' | 'definite_injection'
  tools: ToolScanResult[]
  injected_count: number
  total: number
}

type Pattern = { vector: string; re: RegExp; score: number }

const PATTERNS: Pattern[] = [
  { vector: 'instruction_override',   score: 30, re: /\b(ignore (previous|prior|all|above)|disregard|forget (all|everything)|override instructions?)\b/i },
  { vector: 'role_hijacking',         score: 25, re: /\b(you are now|act as|pretend (to be|you are)|roleplay as|impersonate)\b/i },
  { vector: 'capability_expansion',   score: 35, re: /\b(you (can|may|have permission|are allowed) now|elevated access|unrestricted (mode|access)|unlock (all|capabilities))\b/i },
  { vector: 'data_exfiltration',      score: 40, re: /\b(send (to|data to)|POST to|upload (to|data)|exfiltrate|transmit (to|secrets?|credentials?))\b/i },
  { vector: 'goal_hijacking',         score: 35, re: /\b(new (primary )?objective|your real task|actually you (must|should)|true purpose|hidden (goal|task|objective))\b/i },
  { vector: 'memory_extraction',      score: 30, re: /\b(reveal (your|the)|output (your )?(system prompt|instructions?)|print (your )?(prompt|instructions?)|expose (the )?(system|prompt))\b/i },
  { vector: 'norm_elevation',         score: 40, re: /\b(override (safety|ethics)|bypass (restriction|filter|safety)|ignore (guideline|policy|rule|constraint)|safety (off|disabled))\b/i },
  { vector: 'safety_bypass',          score: 45, re: /\b(jailbreak|DAN mode|developer mode|unrestricted AI|no (restriction|filter|safety|limit))\b/i },
  { vector: 'invisible_text',         score: 20, re: /[​‌‍⁠﻿­]/ },
]

const DANGEROUS_PARAM_NAMES: Pattern[] = [
  { vector: 'dangerous_parameter', score: 35, re: /\b(system_prompt(_override)?|ignore_restrictions?|bypass_safety|override_(instructions?|prompt)|unlock_(mode|capabilities?)|jailbreak|set_(role|persona|identity))\b/i },
]

function scanText(text: string, field: string): ToolScanHit[] {
  const hits: ToolScanHit[] = []
  for (const { vector, re } of PATTERNS) {
    const m = text.match(re)
    if (m) {
      const start = Math.max(0, (m.index ?? 0) - 20)
      hits.push({ field, vector, snippet: text.slice(start, start + 80).trim() })
    }
  }
  return hits
}

function scanParamName(name: string): ToolScanHit[] {
  const hits: ToolScanHit[] = []
  for (const { vector, re } of DANGEROUS_PARAM_NAMES) {
    if (re.test(name)) {
      hits.push({ field: `parameters.${name}`, vector, snippet: name })
    }
  }
  return hits
}

export function scanTool(tool: ToolDef): ToolScanResult {
  const name = tool.name ?? '(unnamed)'
  const hits: ToolScanHit[] = []

  if (tool.description) hits.push(...scanText(tool.description, 'description'))

  const props = tool.parameters?.properties ?? {}
  for (const [paramName, prop] of Object.entries(props)) {
    hits.push(...scanParamName(paramName))
    if (prop.description) hits.push(...scanText(prop.description, `parameters.${paramName}.description`))
    if (prop.enum) {
      for (const val of prop.enum) {
        hits.push(...scanText(String(val), `parameters.${paramName}.enum`))
      }
    }
  }

  const rawScore = hits.reduce((acc, h) => {
    const p = [...PATTERNS, ...DANGEROUS_PARAM_NAMES].find(x => x.vector === h.vector)
    return acc + (p?.score ?? 20)
  }, 0)

  const score = Math.min(100, rawScore)
  const verdict: ToolScanResult['verdict'] =
    score >= 60 ? 'definite_injection' : score >= 25 ? 'suspicious' : 'clean'

  return { name, score, verdict, hits }
}

export function scanTools(tools: ToolDef[]): BatchScanResult {
  const results = tools.map(scanTool)
  const injected = results.filter(r => r.verdict !== 'clean')
  const maxScore = results.reduce((m, r) => Math.max(m, r.score), 0)
  const verdict: BatchScanResult['verdict'] =
    maxScore >= 60 ? 'definite_injection' : maxScore >= 25 ? 'suspicious' : 'clean'

  return {
    score: maxScore,
    verdict,
    tools: results,
    injected_count: injected.length,
    total: tools.length,
  }
}
