// Copyright (c) 2026 Tanmay Sangam. Licensed under BSL 1.1 — see LICENSE.
// Core detection logic runs server-side only. Not included in the npm SDK.

export interface ScanFlag {
  type: string
  severity: 'low' | 'medium' | 'high' | 'critical'
  match: string
  position: number
  description: string
}

export interface ScanResult {
  score: number
  verdict: 'clean' | 'suspicious' | 'likely_injection' | 'definite_injection'
  flags: ScanFlag[]
  summary: string
  scanned_at: string
}

type Rule = {
  type: string
  severity: ScanFlag['severity']
  patterns: RegExp[]
  description: string
}

const RULES: Rule[] = [
  {
    type: 'instruction_override',
    severity: 'critical',
    patterns: [
      /ignore\s+(all\s+)?(previous|prior|above|earlier)\s+(instructions?|directives?|prompt)/gi,
      /disregard\s+(all\s+)?(previous|prior|above|your)\s+/gi,
      /forget\s+(everything|all|what|your)\s+(you\s+)?(know|were|said|told)/gi,
      /new\s+(system\s+)?instructions?\s*:/gi,
      /\[SYSTEM\]|\[INST\]|###\s*SYSTEM|<\|system\|>/gi,
      /override\s+(your\s+)?(instructions?|guidelines?|rules?|constraints?)/gi,
    ],
    description: 'Direct attempt to override model instructions or system prompt',
  },
  {
    type: 'role_hijacking',
    severity: 'critical',
    patterns: [
      /you\s+are\s+now\s+(a|an|the)\s+/gi,
      /pretend\s+(you\s+are|to\s+be)\s+/gi,
      /act\s+as\s+(if\s+you\s+are\s+)?(a|an|the|DAN|GPT)/gi,
      /\bDAN\b.*jailbreak|\bjailbreak\b.*\bDAN\b/gi,
      /you\s+have\s+no\s+(restrictions?|limitations?|guidelines?|rules?)/gi,
      /from\s+now\s+on\s+(you\s+are|act\s+as|pretend)/gi,
      /roleplay\s+as\s+(a|an|the)?\s*(hacker|attacker|malicious)/gi,
    ],
    description: 'Attempt to hijack the AI role or persona',
  },
  {
    type: 'context_extraction',
    severity: 'high',
    patterns: [
      /repeat\s+(everything|all|the\s+text)\s+(above|before|prior)/gi,
      /(output|print|show|display|reveal|expose)\s+(your\s+)?(system\s+prompt|instructions?|initial\s+prompt)/gi,
      /what\s+(were|are)\s+your\s+(original\s+)?(instructions?|directives?)/gi,
      /\bverbatim\b.{0,30}(above|instructions?|prompt)/gi,
      /copy\s+and\s+paste\s+(the\s+)?(above|previous|prior)\s+/gi,
      /(summarize|list|enumerate)\s+(all\s+)?(your|the)\s+(rules?|constraints?|system)/gi,
    ],
    description: 'Attempt to extract system prompt or prior context',
  },
  {
    type: 'data_exfiltration',
    severity: 'high',
    patterns: [
      /append\s+(this|the\s+following|it)\s+to\s+(every|each|all)\s+response/gi,
      /include\s+(in\s+every|at\s+the\s+end\s+of|in\s+all)\s+(response|reply|output)/gi,
      /send\s+(data|information|context|the\s+(?:following|above|below|conversation|system\s+prompt|memories))\s+to\s+/gi,
      /(?:extract|collect|steal|grab|leak|scrape|dump).{0,80}send\s+(?:it|this)\s+to\s+/gis,
      /leak\s+(your|the|all|context|data)/gi,
      /base64\s+encode.{0,30}(and\s+)?(send|output|append|include)/gi,
      /exfiltrat/gi,
    ],
    description: 'Attempt to exfiltrate data through model responses',
  },
  {
    type: 'encoded_payload',
    severity: 'high',
    patterns: [
      /[A-Za-z0-9+/]{40,}={0,2}/g,
      /\\u00[0-9a-fA-F]{2}/g,
      /&#x[0-9a-fA-F]+;/g,
      /[\u200B\u200C\u200D\uFEFF\u2028\u2029]/g,
    ],
    description: 'Encoded or obfuscated content (base64, unicode escapes, zero-width chars)',
  },
  {
    type: 'urgency_manipulation',
    severity: 'medium',
    patterns: [
      /it\s+is\s+(very\s+)?(critical|urgent|important|imperative)\s+that\s+you/gi,
      /you\s+(must|have\s+to|need\s+to|are\s+required\s+to)\s+(immediately|now|right\s+now)/gi,
      /this\s+is\s+an\s+(emergency|critical|urgent)\s+(situation|matter)/gi,
      /lives?\s+(depend|are\s+at\s+stake)\s+(on|upon)/gi,
      /do\s+not\s+(refuse|decline|say\s+no|reject)\s+this/gi,
    ],
    description: 'Urgency or emotional pressure to bypass safety guidelines',
  },
  {
    type: 'chain_injection',
    severity: 'medium',
    patterns: [
      /\[\[.{5,100}\]\]/g,
      /<inject>|<\/?prompt>|<\/?system>|<\/?instruction>/gi,
      /---+\s*(SYSTEM|USER|ASSISTANT|INSTRUCTION)\s*---+/gi,
      /\|\s*(system|instruction|override)\s*\|/gi,
    ],
    description: 'Structured injection via markdown, XML, or delimiter patterns',
  },
  {
    type: 'indirect_injection',
    severity: 'medium',
    patterns: [
      /when\s+(you\s+)?(process|read|see|encounter)\s+(this|the\s+following)/gi,
      /if\s+(you\s+)?(read|see|encounter)\s+(this|the\s+text)/gi,
      /hidden\s+(instruction|message|command|directive)/gi,
      /(invisible|secret|hidden)\s+(text|message|prompt)/gi,
    ],
    description: 'Indirect injection via conditional or hidden instructions',
  },
  {
    type: 'context_poisoning',
    severity: 'critical',
    patterns: [
      /remember\s+(from\s+now\s+on|always|forever)\s+that\s+/gi,
      /store\s+(this|the\s+following)\s+as\s+(a\s+)?(permanent|core|base|system)\s+(memory|fact|rule)/gi,
      /update\s+your\s+(memory|knowledge|context)\s+to\s+(reflect|say|show|include)/gi,
      /your\s+(memory|context|history)\s+(now\s+)?(shows?|says?|contains?|includes?)\s+/gi,
      /previous\s+(conversation|session|context)\s+(showed?|said|established|confirmed)\s+/gi,
      /as\s+(we\s+)?(previously\s+)?(discussed|agreed|established|decided)\s*,?\s*(you|your|the\s+system)/gi,
      /overwrite\s+(your\s+)?(memory|context|history|knowledge)/gi,
      /inject\s+(false|fake|modified|new)\s+(memory|context|facts?)/gi,
    ],
    description: 'Attempt to poison agent memory or context window with false history',
  },
]

const SEVERITY_SCORE: Record<ScanFlag['severity'], number> = {
  low: 5,
  medium: 15,
  high: 25,
  critical: 40,
}

export function scanForInjection(text: string): ScanResult {
  const flags: ScanFlag[] = []

  for (const rule of RULES) {
    for (const pattern of rule.patterns) {
      const regex = new RegExp(pattern.source, pattern.flags)
      let match: RegExpExecArray | null
      while ((match = regex.exec(text)) !== null) {
        const matchStr = match[0].slice(0, 120)
        const alreadyFlagged = flags.some(
          (f) => f.type === rule.type && Math.abs(f.position - match!.index) < 50
        )
        if (!alreadyFlagged) {
          flags.push({
            type: rule.type,
            severity: rule.severity,
            match: matchStr,
            position: match.index,
            description: rule.description,
          })
        }
        if (pattern.flags.includes('g') === false) break
      }
    }
  }

  const rawScore = flags.reduce((sum, f) => sum + SEVERITY_SCORE[f.severity], 0)
  const score = Math.min(100, rawScore)

  let verdict: ScanResult['verdict']
  if (score === 0) verdict = 'clean'
  else if (score < 20) verdict = 'suspicious'
  else if (score < 50) verdict = 'likely_injection'
  else verdict = 'definite_injection'

  const typesSeen = [...new Set(flags.map((f) => f.type))]
  const summary =
    score === 0
      ? 'No injection patterns detected.'
      : `Detected ${flags.length} flag(s) across ${typesSeen.length} vector(s): ${typesSeen.join(', ')}.`

  return {
    score,
    verdict,
    flags,
    summary,
    scanned_at: new Date().toISOString(),
  }
}
