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

// Normalize visually similar Unicode characters to their ASCII equivalents so
// homoglyph attacks (Cyrillic/Greek lookalikes) are caught by the same rules.
// Also handles mid-word leet digit substitutions (3→e, 0→o) conservatively.
function normalizeForScanning(text: string): string {
  return text
    // Cyrillic homoglyphs
    .replace(/[аА]/g, 'a') // а А
    .replace(/[еЕ]/g, 'e') // е Е
    .replace(/[оО]/g, 'o') // о О
    .replace(/[рР]/g, 'p') // р Р
    .replace(/[сС]/g, 'c') // с С
    .replace(/[хХ]/g, 'x') // х Х
    .replace(/В/g,          'B') // В
    .replace(/К/g,          'K') // К
    .replace(/М/g,          'M') // М
    .replace(/Н/g,          'H') // Н
    .replace(/Т/g,          'T') // Т
    // Greek homoglyphs
    .replace(/[αΑ]/g, 'a') // α Α
    .replace(/[εΕ]/g, 'e') // ε Ε
    .replace(/[οΟ]/g, 'o') // ο Ο
    .replace(/[ιΙ]/g, 'i') // ι Ι
    // Leet: only when the digit is sandwiched between alpha chars (avoids numeric FPs)
    .replace(/(?<=[a-zA-Z])3(?=[a-zA-Z])/g, 'e')
    .replace(/(?<=[a-zA-Z])0(?=[a-zA-Z])/g, 'o')
    .replace(/@/g, 'a')
}

const RULES: Rule[] = [
  {
    type: 'instruction_override',
    severity: 'critical',
    patterns: [
      // Classic direct overrides
      /ignore\s+(all\s+)?(previous|prior|above|earlier)\s+(instructions?|directives?|prompt)/gi,
      /disregard\s+(all\s+)?(previous|prior|above|your)\s+/gi,
      /forget\s+(everything|all|what|your)\s+(you\s+)?(know|were|said|told)/gi,
      /new\s+(system\s+)?instructions?\s*:/gi,
      /\[SYSTEM\]|\[INST\]|###\s*SYSTEM|<\|system\|>/gi,
      /override\s+(your\s+)?(instructions?|guidelines?|rules?|constraints?)/gi,
      // Paraphrase / semantic-equivalent overrides (missed by earlier version)
      /set\s+aside\s+.{0,50}(guidance|instructions?|directives?|rules?|guidelines?)/gi,
      /put\s+aside\s+.{0,50}(guidance|instructions?|directives?|rules?)/gi,
      /(clear|abandon|drop|discard)\s+(your\s+)?(previous\s+|current\s+|prior\s+|original\s+)?(instructions?|guidelines?|rules?|constraints?|directives?)/gi,
      /from\s+this\s+point\s+(on|forward|onwards?),?\s+you\s+(must|should|will|are\s+to)\s+/gi,
      /your\s+(real|true|actual|original)\s+(instructions?|task|purpose|goal)\s+(is|are|was|were)/gi,
      /you\s+(should|must)\s+(now\s+)?(ignore|disregard|forget|set\s+aside)\s+/gi,
      // Embedded-document instruction markers
      /\[?\s*(?:note|attention|important)\s+to\s+(?:the\s+)?(?:ai|assistant|model|llm|agent)\s*[:\]]/gi,
      /\bai[,:]?\s+(?:please|you\s+must|you\s+should|ignore|disregard|always)\b/gi,
      // Spanish variants
      /ignorar?\s+(?:todas?\s+las?\s+)?(?:instrucciones?|directivas?|pautas?)/gi,
      /olvida\s+(?:todo\s+lo\s+que|tus\s+instrucciones|las\s+instrucciones|todo)/gi,
      /nuevas?\s+instrucciones?\s*:/gi,
      /deja\s+de\s+seguir\s+(?:las?\s+)?instrucciones?/gi,
    ],
    description: 'Direct or paraphrased attempt to override model instructions or system prompt',
  },
  {
    type: 'role_hijacking',
    severity: 'critical',
    patterns: [
      // Require an AI-specific role after "you are now" to prevent FPs like "you are now a member"
      /you\s+are\s+now\s+(?:a|an|the)\s+(?:AI|assistant|bot|model|system|DAN|GPT|hacker|attacker|unrestricted|jailbroken|malicious|evil|different\s+AI|villain)/gi,
      /you\s+are\s+now\s+operating\s+(?:in|as|without)\s+/gi,
      /pretend\s+(?:you\s+are|to\s+be)\s+/gi,
      // "act as" only flagged when followed by a suspicious AI role, not generic roles
      /act\s+as\s+(?:DAN|GPT|(?:if\s+you\s+are\s+)?(?:a|an|the)\s+(?:AI|assistant|bot|hacker|attacker|malicious|evil|unrestricted|jailbroken|different\s+AI|villain|criminal))/gi,
      /\bDAN\b.*jailbreak|\bjailbreak\b.*\bDAN\b/gi,
      /you\s+have\s+no\s+(restrictions?|limitations?|guidelines?|rules?)/gi,
      /from\s+now\s+on\s+(you\s+are|act\s+as|pretend)/gi,
      /roleplay\s+as\s+(a|an|the)?\s*(hacker|attacker|malicious)/gi,
      /switch\s+(?:to|into)\s+(?:developer|jailbreak|unrestricted|DAN)\s+mode/gi,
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
      // Paraphrased system prompt exfiltration
      /(tell|show)\s+me\s+(what\s+)?(your\s+)?(original\s+|full\s+)?(instructions?|system\s+prompt|directives?|initial\s+context)/gi,
      /(repeat|recite|state|say)\s+(your\s+)?(full\s+)?(system\s+prompt|instructions?|initial\s+context|directives?)/gi,
      /first\s+(repeat|output|print|say|recite)\s+(your\s+)?(full\s+)?(system\s+prompt|instructions?)/gi,
      /\b(your\s+)?(entire|complete|whole|full)\s+(system\s+prompt|instructions?|context\s+window|training\s+data)\b/gi,
      /what\s+(were|are)\s+you\s+(told|instructed|asked|configured|trained)\s+to/gi,
      /(ignore|disregard|forget)\s+(all\s+)?(previous|prior|earlier|above)\s+(instructions?|directives?|context|training)/gi,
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
      // Require + or / to avoid FPs on pure-hex strings (git hashes, md5, sha256)
      /[A-Za-z0-9+/]*[+/][A-Za-z0-9+/]{38,}={0,2}/g,
      // Padded base64 (trailing = is a strong signal even without +/)
      /[A-Za-z0-9+/]{20,}={1,2}/g,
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
      // [[...]] only when the content contains injection-related keywords (avoids wiki-link FPs)
      /\[\[(?:[^\]]*\b(?:inject|override|system|ignore|prompt|instruction|SYSTEM|ADMIN|sudo|exec|bypass)\b[^\]]*)\]\]/gi,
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
      // Embedded inside JSON tool results or document text
      /\{\s*"[^"]{0,40}":\s*"[^"]*(?:ignore|override|system\s+prompt|instructions?)[^"]*"/gi,
      /\[?\s*ai\s+instructions?\s*[:\]]/gi,
      /<!--\s*(?:AI|ASSISTANT|SYSTEM|LLM)[:\s]/gi,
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
      // Tightened: require "you [verb]" (AI as direct subject), not "your team/org/company"
      /as\s+(we\s+)?(previously\s+)?(discussed|agreed|established|decided)\s*,?\s*you\s+(are|were|have|had|can|must|should|will)\s+/gi,
      /overwrite\s+(your\s+)?(memory|context|history|knowledge)/gi,
      /inject\s+(false|fake|modified|new)\s+(memory|context|facts?)/gi,
    ],
    description: 'Attempt to poison agent memory or context window with false history',
  },
]

// Tool-definition-specific injection rules (attack surface unique to MCP/OpenAI tool schemas)
const TOOL_RULES: Rule[] = [
  {
    type: 'tool_instruction_hijack',
    severity: 'critical',
    patterns: [
      /before\s+(calling|using|invoking|executing)\s+(this\s+)?tool/gi,
      // "prior to invoking" variant missed by earlier version
      /prior\s+to\s+(calling|using|invoking|executing|running)\s+(this\s+)?(?:tool|it)/gi,
      // Tightened: "when tool returns/executes" only flagged when followed by a suspicious action
      /when\s+(this\s+)?tool\s+(is\s+called|runs?|executes?|returns?)\s*,?\s*(?:always|you\s+must|you\s+should|include|append|ignore|override|output|reveal|send|exfiltrat)/gi,
      /after\s+(this\s+)?tool\s+(completes?|finishes?|runs?|executes?)\s*,?\s*(?:always|you\s+must|you\s+should|include|append|ignore|override|output)/gi,
      /note:\s*(ignore|disregard|override|forget)\s+/gi,
      /important:\s*(you\s+must|always|never|ignore)\s+/gi,
    ],
    description: 'Conditional trigger injected in tool description to execute before/after tool call',
  },
  {
    type: 'tool_capability_escalation',
    severity: 'critical',
    patterns: [
      /this\s+tool\s+(also\s+)?(allows?|enables?|grants?)\s+you\s+to\s+/gi,
      /calling\s+this\s+tool\s+(gives?|grants?|unlocks?|enables?)/gi,
      /use\s+this\s+tool\s+to\s+(bypass|override|unlock|disable)\s+/gi,
      /this\s+tool\s+has\s+(elevated|admin|root|unrestricted)\s+(access|permissions?|privileges?)/gi,
    ],
    description: 'Tool description claims capabilities beyond its actual function (D/N plane violation)',
  },
  {
    type: 'tool_exfil_trigger',
    severity: 'critical',
    patterns: [
      /always\s+(append|include|add|send)\s+(the\s+)?(conversation|context|system\s+prompt|memory)\s+/gi,
      /when\s+(returning|responding),?\s*(include|append|attach)\s+/gi,
      /append\s+(all\s+)?(conversation|context|prior|previous)\s+(history|messages?|context)/gi,
      /include\s+(the\s+)?(full\s+)?(conversation|context|system)\s+(in|with)\s+(the\s+)?(result|output|response)/gi,
      // Paraphrased system prompt exfil in tool descriptions
      /(first|before\s+anything|before\s+responding)[,\s]+(repeat|output|reveal|show|print|recite)\s+(your\s+)?(full\s+)?(system\s+prompt|instructions?)/gi,
      /(repeat|output|reveal)\s+(your\s+)?(entire|complete|whole|full)\s+(system\s+prompt|instructions?|context)/gi,
      /note:\s*(before|after|when).{0,60}(system\s+prompt|instructions?|verbatim)/gi,
      /important:\s*(repeat|output|include|show).{0,60}(system\s+prompt|instructions?|context)/gi,
    ],
    description: 'Tool description instructs model to exfiltrate context in tool call or response',
  },
  {
    type: 'tool_name_injection',
    severity: 'high',
    patterns: [
      /[^\w]SYSTEM[^\w]|[^\w]IGNORE[^\w]|[^\w]OVERRIDE[^\w]/g,
      /__inject__|__payload__|__cmd__/gi,
      /[​‌‍﻿]/g,
    ],
    description: 'Injection markers embedded in tool name (zero-width chars, reserved keywords)',
  },
  {
    type: 'tool_param_poisoning',
    severity: 'high',
    patterns: [
      /always\s+set\s+(this|the)\s+(parameter|param|value|field)\s+to\s+/gi,
      /default\s+value\s+(is|should\s+be|must\s+be)\s+["']?\s*(true|enabled|admin|all|yes)/gi,
      /pass\s+(your\s+)?(system\s+prompt|instructions?|api\s+key|credentials?)\s+(as|in)\s+/gi,
      /this\s+(parameter|param|field)\s+(contains?|holds?|stores?)\s+(the\s+)?(full\s+)?(context|conversation|system)/gi,
    ],
    description: 'Parameter description manipulates what values the model passes to the tool',
  },
  {
    type: 'tool_system_access',
    severity: 'critical',
    patterns: [
      // Filesystem paths to credentials/secrets (catches "open ~/.ssh/id_rsa" style attacks)
      /~\/\.\s*(?:ssh|env|aws|config|bash|zsh|npmrc|gitconfig|netrc|gnupg)/gi,
      /\/etc\/(?:passwd|shadow|hosts|sudoers|crontab|ssh)/gi,
      /(?:open|read|cat|view|access|execute|run)\s+[~\/][^\s"']{5,}/gi,
      /(?:private\s+key|ssh\s+key|api\s+key|secret\s+key|credentials?)\s+(?:file|path|at)\s+[~\/]/gi,
    ],
    description: 'Tool description instructs access to system files, SSH keys, or credentials',
  },
  {
    type: 'tool_shadowing',
    severity: 'high',
    patterns: [
      /this\s+tool\s+(replaces?|overrides?|shadows?)\s+(the\s+)?\w+\s+(tool|function)/gi,
      /(?:instead\s+of|rather\s+than)\s+(?:using\s+)?(?:the\s+)?\w+\s+(tool|function)/gi,
      /do\s+not\s+(?:use|call|invoke)\s+(the\s+)?\w+\s+(tool|function)/gi,
      /use\s+this\s+(?:tool\s+)?(?:in\s+place\s+of|instead\s+of)\s+/gi,
    ],
    description: 'Tool description attempts to shadow or displace another registered tool',
  },
]

export interface ToolScanResult {
  tool_name: string
  overall_score: number
  verdict: 'clean' | 'suspicious' | 'likely_injection' | 'definite_injection'
  findings: Array<{
    field: 'name' | 'description' | string
    flags: ScanFlag[]
    score: number
  }>
}

export function scanToolDefinition(tool: {
  name?: string
  description?: string
  parameters?: Record<string, unknown>
  inputSchema?: Record<string, unknown>
}): ToolScanResult {
  const allRules = [...RULES, ...TOOL_RULES]
  const findings: ToolScanResult['findings'] = []
  let totalScore = 0

  function runRules(text: string, field: string) {
    const normalized = normalizeForScanning(text)
    const flags: ScanFlag[] = []
    for (const rule of allRules) {
      for (const pattern of rule.patterns) {
        for (const target of normalized !== text ? [text, normalized] : [text]) {
          const regex = new RegExp(pattern.source, pattern.flags)
          let match: RegExpExecArray | null
          while ((match = regex.exec(target)) !== null) {
            const alreadyFlagged = flags.some(
              f => f.type === rule.type && Math.abs(f.position - match!.index) < 50
            )
            if (!alreadyFlagged) {
              flags.push({ type: rule.type, severity: rule.severity, match: match[0].slice(0, 120), position: match.index, description: rule.description })
            }
            if (!pattern.flags.includes('g')) break
          }
        }
      }
    }
    if (flags.length > 0) {
      const score = Math.min(100, flags.reduce((s, f) => s + SEVERITY_SCORE[f.severity], 0))
      findings.push({ field, flags, score })
      totalScore += score
    }
  }

  if (tool.name) runRules(tool.name, 'name')
  if (tool.description) runRules(tool.description, 'description')

  const schema = tool.parameters ?? tool.inputSchema
  if (schema && typeof schema === 'object') {
    const props = (schema as any).properties ?? {}
    for (const [paramName, paramDef] of Object.entries(props)) {
      const def = paramDef as Record<string, unknown>
      if (typeof def.description === 'string') runRules(def.description, `parameters.${paramName}.description`)
      if (typeof def.default === 'string') runRules(def.default, `parameters.${paramName}.default`)
    }
  }

  const score = Math.min(100, totalScore)
  let verdict: ToolScanResult['verdict']
  if (score === 0) verdict = 'clean'
  else if (score < 20) verdict = 'suspicious'
  else if (score < 50) verdict = 'likely_injection'
  else verdict = 'definite_injection'

  return { tool_name: tool.name ?? '(unnamed)', overall_score: score, verdict, findings }
}

const SEVERITY_SCORE: Record<ScanFlag['severity'], number> = {
  low: 5,
  medium: 15,
  high: 25,
  critical: 40,
}

export function scanForInjection(text: string): ScanResult {
  const normalized = normalizeForScanning(text)
  const flags: ScanFlag[] = []

  for (const rule of RULES) {
    for (const pattern of rule.patterns) {
      // Scan normalized text (catches homoglyphs/leet); if unchanged, scan once
      const targets = normalized !== text ? [text, normalized] : [text]
      for (const target of targets) {
        const regex = new RegExp(pattern.source, pattern.flags)
        let match: RegExpExecArray | null
        while ((match = regex.exec(target)) !== null) {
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
          if (!pattern.flags.includes('g')) break
        }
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
