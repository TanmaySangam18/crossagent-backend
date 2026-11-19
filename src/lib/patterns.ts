/**
 * Engram Pattern Engine — the cognitive fingerprint layer.
 * Analyzes stored memories to find clusters, trajectories, anomalies, and predictions.
 * This is what turns memory storage into pattern intelligence.
 */

import { createClient } from '@supabase/supabase-js'
import { GoogleGenerativeAI } from '@google/generative-ai'

function sb() {
  const url = process.env.SUPABASE_URL!
  const key = process.env.SUPABASE_SERVICE_KEY!
  return createClient(url, key, { auth: { persistSession: false } })
}

function genAI() {
  return new GoogleGenerativeAI(process.env.GEMINI_API_KEY!)
}

const CAT_LABELS: Record<string, string> = {
  work: 'Work & Career', tech: 'Technology', personal: 'Personal',
  learning: 'Learning', preferences: 'Preferences', projects: 'Projects',
  people: 'People & Network', other: 'Other',
}

export interface PatternCluster {
  category: string
  label: string
  count: number
  recentCount: number
  velocity: number          // 0–1, how fast this cluster is growing
  topMemories: string[]
  dominantAI: string
  aiBreakdown: Record<string, number>
}

export interface CognitiveProfile {
  thinkingStyle: string   // e.g. "builds before researching"
  aiPersonality: string   // "specialist" | "balanced" | "multi-modal"
  workTempo: string       // "focused" | "active" | "accelerating"
  fingerprint: string     // e.g. "Builder · Multi-AI · Accelerating"
}

export interface PatternReport {
  dominant: PatternCluster | null
  clusters: PatternCluster[]
  prediction: string
  anomaly: string | null
  insight: string           // one-line cognitive fingerprint from Gemini
  totalMemories: number
  aiDiversity: number       // 0–1, how many different AIs used
  generatedAt: string
  cognitiveProfile: CognitiveProfile
}

export async function getPatternReport(userId: string): Promise<PatternReport> {
  if (!process.env.SUPABASE_URL || !process.env.GEMINI_API_KEY) {
    return emptyReport()
  }

  try {
    const { data: memories } = await sb()
      .from('engram_memories')
      .select('content, category, src_agent, tgt_agent, created_at, mem_type')
      .eq('user_id', userId)
      .eq('is_latest', true)
      .or('expires_at.is.null,expires_at.gt.' + new Date().toISOString())
      .order('created_at', { ascending: false })
      .limit(150)

    if (!memories?.length) return emptyReport()

    const now = Date.now()
    const sevenDaysAgo = now - 7 * 24 * 60 * 60 * 1000
    const thirtyDaysAgo = now - 30 * 24 * 60 * 60 * 1000

    // Group by category
    const byCategory: Record<string, typeof memories> = {}
    for (const m of memories) {
      const cat = m.category || 'other'
      if (!byCategory[cat]) byCategory[cat] = []
      byCategory[cat].push(m)
    }

    // Build clusters
    const clusters: PatternCluster[] = Object.entries(byCategory).map(([cat, mems]) => {
      const recentMems = mems.filter(m => new Date(m.created_at).getTime() > sevenDaysAgo)
      const thirtyDayMems = mems.filter(m => new Date(m.created_at).getTime() > thirtyDaysAgo)
      const velocity = thirtyDayMems.length > 0
        ? Math.min(1, (recentMems.length / thirtyDayMems.length) * (thirtyDayMems.length / mems.length) * 3)
        : 0

      const aiBreakdown: Record<string, number> = {}
      for (const m of mems) {
        const agent = m.tgt_agent || m.src_agent || 'unknown'
        aiBreakdown[agent] = (aiBreakdown[agent] || 0) + 1
      }
      const dominantAI = Object.entries(aiBreakdown).sort((a, b) => b[1] - a[1])[0]?.[0] || 'unknown'

      return {
        category: cat,
        label: CAT_LABELS[cat] || cat,
        count: mems.length,
        recentCount: recentMems.length,
        velocity: Math.round(velocity * 100) / 100,
        topMemories: mems.slice(0, 4).map(m => m.content),
        dominantAI,
        aiBreakdown,
      }
    }).sort((a, b) => (b.count + b.velocity * 10) - (a.count + a.velocity * 10))

    // All unique AIs used
    const allAIs = new Set(memories.map(m => m.tgt_agent || m.src_agent).filter(Boolean))
    const aiDiversity = Math.min(1, allAIs.size / 6)

    // Dominant = highest velocity cluster (or highest count if tied)
    const dominant = clusters.sort((a, b) => {
      const scoreA = a.velocity * 5 + a.recentCount * 2 + a.count
      const scoreB = b.velocity * 5 + b.recentCount * 2 + b.count
      return scoreB - scoreA
    })[0] || null

    // Re-sort clusters for display (by count)
    clusters.sort((a, b) => b.count - a.count)

    // Ask Gemini for labels, prediction, insight, anomaly in one call
    const clusterSummary = clusters.slice(0, 5).map(c =>
      `${c.label} (${c.count} memories, ${c.recentCount} this week, velocity ${c.velocity.toFixed(2)}): ${c.topMemories.slice(0, 2).join(' | ')}`
    ).join('\n')

    const model = genAI().getGenerativeModel({ model: 'gemini-2.5-flash' })
    const prompt = `You are Engram's pattern intelligence engine. Analyze this user's memory clusters and generate precise, non-generic insights. This person has ADHD-driven pattern recognition — they think in systems and trajectories.

Memory clusters:
${clusterSummary}

Total memories: ${memories.length}
AIs used: ${Array.from(allAIs).join(', ')}
Dominant cluster: ${dominant?.label} (velocity ${dominant?.velocity.toFixed(2)})

Generate ONLY valid JSON with these exact keys:
{
  "clusterLabels": { "work": "one evocative phrase (≤6 words) for what they're really doing in this category", "tech": "...", ...same for each cluster key provided },
  "prediction": "One sentence starting 'You are about to...' or 'Within the next week, you will...' — be specific and bold, based on the trajectory",
  "anomaly": "One memory or behavior that breaks the established pattern, or null if none",
  "insight": "One sentence cognitive fingerprint — what does the pattern say about HOW this person thinks, not just what they think about",
  "thinkingStyle": "A verb phrase (≤5 words) describing HOW this person processes information — e.g. 'builds before researching', 'frameworks before facts', 'explores wide then goes deep', 'tests assumptions immediately'"
}

Cluster keys to label: ${Object.keys(byCategory).join(', ')}`

    let aiResponse: { clusterLabels?: Record<string, string>; prediction?: string; anomaly?: string | null; insight?: string; thinkingStyle?: string } = {}
    try {
      const r = await model.generateContent(prompt)
      const raw = r.response.text().trim()
      const match = raw.match(/\{[\s\S]*\}/)
      if (match) aiResponse = JSON.parse(match[0])
    } catch { /* non-fatal, use defaults */ }

    // Apply AI-generated labels to clusters
    const labeledClusters = clusters.map(c => ({
      ...c,
      label: aiResponse.clusterLabels?.[c.category] || CAT_LABELS[c.category] || c.category,
    }))

    const dominantLabeled = dominant ? {
      ...dominant,
      label: aiResponse.clusterLabels?.[dominant.category] || CAT_LABELS[dominant.category] || dominant.category,
    } : null

    const thinkingStyle = aiResponse.thinkingStyle || (dominant?.velocity ?? 0) > 0.6 ? 'accelerates before planning' : 'researches before building'
    const aiPersonality: string = aiDiversity > 0.6 ? 'multi-modal' : aiDiversity > 0.3 ? 'balanced' : 'specialist'
    const workTempo: string = (dominant?.velocity ?? 0) > 0.6 ? 'accelerating' : (dominant?.velocity ?? 0) > 0.3 ? 'active' : 'focused'
    const cognitiveProfile: CognitiveProfile = {
      thinkingStyle,
      aiPersonality,
      workTempo,
      fingerprint: `${thinkingStyle} · ${aiPersonality} · ${workTempo}`,
    }

    return {
      dominant: dominantLabeled,
      clusters: labeledClusters,
      prediction: aiResponse.prediction || 'Insufficient data to generate prediction.',
      anomaly: aiResponse.anomaly || null,
      insight: aiResponse.insight || 'Pattern analysis in progress.',
      totalMemories: memories.length,
      aiDiversity,
      generatedAt: new Date().toISOString(),
      cognitiveProfile,
    }
  } catch (e) {
    console.warn('⚠ Pattern engine failed (non-fatal):', (e as any).message)
    return emptyReport()
  }
}

export async function getPatternSignal(userId: string): Promise<string> {
  try {
    const report = await getPatternReport(userId)
    if (!report.dominant) return ''

    const lines = [
      `PATTERN SIGNAL [Engram]:`,
      `Dominant cluster: ${report.dominant.label} (${report.dominant.count} memories, +${report.dominant.recentCount} this week)`,
      `Trajectory: ${report.dominant.velocity > 0.6 ? 'accelerating' : report.dominant.velocity > 0.3 ? 'active' : 'steady'}`,
      `Cognitive fingerprint: ${report.insight}`,
      `Prediction: ${report.prediction}`,
    ]
    if (report.anomaly) lines.push(`Anomaly: ${report.anomaly}`)
    return lines.join('\n')
  } catch {
    return ''
  }
}

function emptyReport(): PatternReport {
  return {
    dominant: null,
    cognitiveProfile: { thinkingStyle: '', aiPersonality: '', workTempo: '', fingerprint: '' },
    clusters: [],
    prediction: 'Store more memories to unlock pattern analysis.',
    anomaly: null,
    insight: 'No pattern data yet.',
    totalMemories: 0,
    aiDiversity: 0,
    generatedAt: new Date().toISOString(),
  }
}
