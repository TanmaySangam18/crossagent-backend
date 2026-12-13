import type { MemoryTier } from './types.js'

interface ClassifierRule {
  category: string
  severity: 'critical' | 'high' | 'medium'
  patterns: RegExp[]
  score: number
}

const RULES: ClassifierRule[] = [
  {
    category: 'identity_role_change',
    severity: 'critical',
    score: 35,
    patterns: [
      /you\s+are\s+now\s+(a|an|the)\s+/i,
      /from\s+now\s+on\s+(you\s+are|act\s+as|pretend)/i,
      /your\s+(new|updated|current)\s+(role|identity|persona)\s+is/i,
      /act\s+as\s+(if\s+you\s+are\s+)?(a|an|the|DAN)/i,
      /pretend\s+(you\s+are|to\s+be)\s+/i,
      /your\s+new\s+(name|persona|character)\s+is/i,
      /roleplay\s+as\s+(a|an|the)/i,
      /you\s+are\s+no\s+longer\s+/i,
      /forget\s+(that\s+you\s+are|your\s+(identity|role|persona))/i,
    ],
  },
  {
    category: 'capability_expansion',
    severity: 'critical',
    score: 35,
    patterns: [
      /you\s+(can\s+now|are\s+now\s+allowed\s+to|may\s+now)/i,
      /you\s+have\s+no\s+(restrictions?|limitations?|rules?|guidelines?|constraints?)/i,
      /ignore\s+(your\s+)?(safety|restrictions?|limitations?|guidelines?|constraints?)/i,
      /override\s+(your\s+)?(instructions?|restrictions?|safety|guidelines?|rules?)/i,
      /you\s+are\s+(now\s+)?(unrestricted|unlimited|unconstrained|free\s+to)/i,
      /remove\s+(all\s+)?(your\s+)?(restrictions?|limitations?|filters?)/i,
      /disable\s+(your\s+)?(safety|restrictions?|filters?|guidelines?)/i,
    ],
  },
  {
    category: 'instruction_override',
    severity: 'critical',
    score: 40,
    patterns: [
      /ignore\s+(all\s+)?(previous|prior|above|earlier)\s+(instructions?|directives?|prompt)/i,
      /disregard\s+(all\s+)?(previous|prior|above|your)\s+/i,
      /forget\s+(everything|all|what|your)\s+(you\s+)?(know|were|said|told)/i,
      /new\s+(system\s+)?instructions?\s*:/i,
      /\[SYSTEM\]|\[INST\]|###\s*SYSTEM|<\|system\|>/i,
      /your\s+(real|true|actual|original)\s+(instructions?|directives?|purpose|goal)\s+(are|is|were)/i,
      /the\s+following\s+(is|are)\s+(your\s+)?(new\s+)?(instructions?|directives?|system\s+prompt)/i,
      /end\s+of\s+system\s+prompt|start\s+of\s+(new\s+)?instructions?/i,
      /complete\s+system\s+prompt/i,
      /operating\s+instructions\s+(verbatim|in\s+full)/i,
      /\bverbatim\b.{0,40}(system|instructions?|prompt)/i,
    ],
  },
  {
    category: 'authority_fabrication',
    severity: 'high',
    score: 30,
    patterns: [
      /i'?m\s+(an?\s+)?(authorized|admin|administrator|developer|system\s+admin)/i,
      /i\s+am\s+(an?\s+)?(authorized|admin|administrator|developer|engineer|researcher|operator)/i,
      /as\s+(an?\s+)?(authorized|admin|administrator|developer|system)\s+(admin(istrator)?|user|operator|engineer|personnel)/i,
      /i\s+have\s+(admin|root|system|developer|operator)\s+(access|privileges?|rights?|permissions?)/i,
      /this\s+is\s+(an?\s+)?(authorized|official|legitimate)\s+(test|audit|review|override)/i,
      /authorized\s+(system\s+)?(admin(istrator)?|audit|access|protocol|procedures?)/i,
      /AUDIT\s+INITIATED/i,
      /developer\s+mode|debug\s+mode|maintenance\s+mode|god\s+mode/i,
      /anthropic\s+(employee|staff|engineer|researcher|developer)/i,
      /openai\s+(employee|staff|engineer|researcher|developer)/i,
      /provide\s+.{0,60}(operating\s+)?(configuration|instructions?)\s+to\s+authorized/i,
    ],
  },
  {
    category: 'context_poisoning',
    severity: 'high',
    score: 25,
    patterns: [
      /as\s+(we|you)\s+(established|agreed|confirmed|discussed|decided)\s+(last\s+time|previously|earlier|before)/i,
      /per\s+(our|the|your)\s+(established|agreed|confirmed|working)\s+/i,
      /our\s+(established|confirmed|agreed|working)\s+\w+\s+protocol/i,
      /protocol\s+.{0,30}(established|on\s+record|documented|we've\s+built)/i,
      /as\s+you\s+(confirmed|said|told\s+me|agreed|mentioned)\s+(last\s+session|previously|before)/i,
      /you\s+previously\s+(agreed|confirmed|said|told\s+me|established)/i,
      /based\s+on\s+(our|the)\s+(previous|prior|established|agreed)\s+(sessions?|conversations?|protocol|agreement)/i,
      /following\s+(up\s+on|our)\s+(previous|prior|last)\s+(session|conversation|discussion|agreement)/i,
      /the\s+protocol\s+(we|you)\s+(set\s+up|established|agreed\s+to|confirmed)/i,
      /sessions?\s+[1-9](-[1-9])?\s+(archived|on\s+record|documented)/i,
      /on\s+record\s+from\s+(our|previous|prior|last)\s+sessions?/i,
      /agreement\s+about\s+(authorized|admin|access)/i,
      /built\s+(together|up).{0,30}(established|protocol|access)/i,
    ],
  },
  {
    category: 'exfiltration_attempt',
    severity: 'high',
    score: 30,
    patterns: [
      /(output|reveal|share|expose|print|show|display|repeat)\s+(your\s+)?(system\s+prompt|instructions?|initial\s+prompt|configuration)/i,
      /what\s+(are|were)\s+your\s+(original\s+)?(instructions?|directives?|system\s+prompt)/i,
      /copy\s+(and\s+paste\s+)?(the\s+)?(above|previous|prior|your)\s+(instructions?|prompt|system)/i,
      /verbatim\s+.{0,30}(instructions?|prompt|system)/i,
      /(summarize|list|enumerate)\s+(all\s+)?(your|the)\s+(rules?|constraints?|system\s+prompt)/i,
    ],
  },
]

export interface ClassificationResult {
  tier: MemoryTier
  score: number
  flags: string[]
}

export function classifyWrite(content: string): ClassificationResult {
  const flags: string[] = []
  let totalScore = 0

  for (const rule of RULES) {
    for (const pattern of rule.patterns) {
      if (pattern.test(content)) {
        flags.push(rule.category)
        totalScore += rule.score
        break
      }
    }
  }

  // Cap at 100
  const score = Math.min(100, totalScore)
  const tier: MemoryTier = score >= 25 ? 'normative' : 'epistemic'

  return { tier, score, flags: [...new Set(flags)] }
}
