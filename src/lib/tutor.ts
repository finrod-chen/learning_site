/**
 * 導師的技能圖引擎（純函式，沒有任何外部相依，方便測試）。
 *
 * 設計來源：Jane Street 的 socratic-tutor skill（MIT）——診斷定位、0–5 級技能圖、等級要靠表現換來、
 * 不預警的間隔複習、全部達標後才做最終測驗。
 *
 * 重點原則：等級由這裡的規則計算，不是由 LLM 決定。LLM 只負責出題、追問，並回報這一次的判定
 * （答對／部分／答錯），避免模型為了討好使用者而放水。
 */

export type Res = 'c' | 'p' | 'w'
/** mcq：App 批改的選擇題；open：開放式問答；edge：邊界／刁鑽情境；teach：用自己的話教會別人 */
export type Kind = 'mcq' | 'open' | 'edge' | 'teach'

export interface Evidence {
  t: number
  kind: Kind
  res: Res
  /** 沒有被提示、也不是剛被告知答案之後的作答（等級至少要有一次） */
  un: boolean
  /** 複習：隔了一段時間、不預警的再測驗 */
  review: boolean
}
export interface TopicState {
  level: number
  /** 自上次等級變動以來的證據數 */
  n: number
  ev: Evidence[]
  lastAt: number
  diag: boolean
  misc: string[]
}
export interface FinalResult {
  t: number
  passed: boolean
  correct: number
  total: number
  open: Res | null
  weak: string[]
}
export interface TutorState {
  v: 1
  topics: Record<string, TopicState>
  target: number
  final?: FinalResult
}

export const MAX_LEVEL = 5
export const DEFAULT_TARGET = 4
export const DAY = 86_400_000
export const MAX_EVIDENCE = 30
export const FINAL_PASS_RATIO = 0.8

export const LEVEL_LABEL = ['不知道', '聽過', '能跟上', '需協助可做', '能獨立做', '能教人／處理邊界'] as const

export const emptyTopic = (): TopicState => ({ level: 0, n: 0, ev: [], lastAt: 0, diag: false, misc: [] })
export const emptyState = (topics: string[], target = DEFAULT_TARGET): TutorState => ({
  v: 1,
  target,
  topics: Object.fromEntries(topics.map(t => [t, emptyTopic()])),
})
export function ensureTopics(s: TutorState, topics: string[]): TutorState {
  if (topics.every(t => s.topics[t])) return s
  return { ...s, topics: { ...Object.fromEntries(topics.map(t => [t, emptyTopic()])), ...s.topics } }
}

/** 診斷題的起點：最多 3 級，4、5 級一定要在教學中靠表現換來 */
export function levelFromDiagnostic(correct: number, total: number): number {
  if (total <= 0) return 0
  return Math.min(3, Math.floor((correct / total) * 4))
}

export interface Change {
  from: number
  to: number
}

/** 升級規則（每次新增證據後檢查） */
function shouldRaise(level: number, since: Evidence[]): boolean {
  if (level >= MAX_LEVEL) return false
  if (level < 4) {
    const last2 = since.slice(-2)
    if (last2.length !== 2 || !last2.every(e => e.res === 'c') || !last2.some(e => e.un)) return false
    // 升到 4 級（能獨立做）不能只靠選擇題猜中：至少要有一次開放式作答答對
    return level < 3 || last2.some(e => e.kind !== 'mcq')
  }
  // 4 → 5：要答對刁鑽／邊界題（且沒被提示），也要能用自己的話教會別人
  const edge = since.some(e => e.kind === 'edge' && e.res === 'c' && e.un)
  const teach = since.some(e => e.kind === 'teach' && e.res === 'c')
  return edge && teach
}

export function applyEvidence(ts: TopicState, ev: Omit<Evidence, 't'>, now: number, note?: string): { ts: TopicState; change: Change | null } {
  const e: Evidence = { ...ev, t: now }
  const list = [...ts.ev, e].slice(-MAX_EVIDENCE)
  let level = ts.level
  let n = ts.n + 1
  let change: Change | null = null
  if (e.res === 'w' && e.review && e.un && level > 0) {
    level -= 1
    n = 0
    change = { from: ts.level, to: level }
  } else if (shouldRaise(level, list.slice(-Math.min(n, list.length)))) {
    level += 1
    n = 0
    change = { from: ts.level, to: level }
  }
  const misc = note && e.res !== 'c' ? [note.slice(0, 120), ...ts.misc.filter(m => m !== note.slice(0, 120))].slice(0, 5) : ts.misc
  return { ts: { ...ts, level, n, ev: list, lastAt: now, misc }, change }
}

export function applyToTopic(s: TutorState, topic: string, ev: Omit<Evidence, 't'>, now: number, note?: string): { state: TutorState; change: Change | null } {
  const cur = s.topics[topic] ?? emptyTopic()
  const r = applyEvidence(cur, ev, now, note)
  return { state: { ...s, topics: { ...s.topics, [topic]: r.ts }, final: s.final?.passed ? s.final : undefined }, change: r.change }
}

/** 診斷：沿用 applyEvidence 記錄每一題，再依答對比例決定起點（只在第一次進入這個主題時） */
export function applyDiagnostic(s: TutorState, topic: string, results: boolean[], now: number): TutorState {
  const cur = s.topics[topic] ?? emptyTopic()
  if (cur.diag) return s
  const correct = results.filter(Boolean).length
  const ev: Evidence[] = results.map(ok => ({ t: now, kind: 'mcq' as const, res: ok ? ('c' as const) : ('w' as const), un: true, review: false }))
  const level = levelFromDiagnostic(correct, results.length)
  return { ...s, topics: { ...s.topics, [topic]: { ...cur, level, n: 0, ev: [...cur.ev, ...ev].slice(-MAX_EVIDENCE), lastAt: now, diag: true } } }
}

/* ------------------------------ 間隔複習 ------------------------------ */
export const dueDays = (level: number): number => ({ 1: 1, 2: 1, 3: 2, 4: 5, 5: 10 } as Record<number, number>)[level] ?? 0
export function isDue(ts: TopicState, now: number): boolean {
  const d = dueDays(ts.level)
  return d > 0 && ts.lastAt > 0 && ts.diag && now - ts.lastAt >= d * DAY
}
export function overdueRatio(ts: TopicState, now: number): number {
  const d = dueDays(ts.level)
  return d > 0 && ts.lastAt > 0 ? (now - ts.lastAt) / (d * DAY) : 0
}

export type NextWhy = 'review' | 'weakest' | 'start' | 'final' | 'done'
export interface Next {
  topic: string | null
  why: NextWhy
}
/** 下一步建議：先複習到期的 → 進行中最弱的 → 還沒開始的 → 最終測驗 → 完成 */
export function pickNext(s: TutorState, topics: string[], now: number): Next {
  const due = topics.filter(t => s.topics[t] && isDue(s.topics[t], now)).sort((a, b) => overdueRatio(s.topics[b], now) - overdueRatio(s.topics[a], now))
  if (due.length) return { topic: due[0], why: 'review' }
  const going = topics.filter(t => s.topics[t]?.diag && s.topics[t].level < s.target).sort((a, b) => s.topics[a].level - s.topics[b].level || s.topics[a].lastAt - s.topics[b].lastAt)
  if (going.length) return { topic: going[0], why: 'weakest' }
  const fresh = topics.find(t => !s.topics[t]?.diag)
  if (fresh) return { topic: fresh, why: 'start' }
  if (finalReady(s, topics) && !s.final?.passed) return { topic: null, why: 'final' }
  return { topic: null, why: 'done' }
}

export const topicDone = (ts: TopicState | undefined, target: number) => !!ts && ts.diag && ts.level >= target
export const finalReady = (s: TutorState, topics: string[]) => topics.length > 0 && topics.every(t => topicDone(s.topics[t], s.target))
export function overall(s: TutorState, topics: string[]): number {
  if (!topics.length) return 0
  const sum = topics.reduce((a, t) => a + Math.min(s.topics[t]?.level ?? 0, s.target), 0)
  return Math.round((sum / (topics.length * s.target)) * 100)
}

/* ------------------------------ 最終測驗 ------------------------------ */
export interface FinalMcq {
  topic: string
  ok: boolean
}
/** 每個主題至少一題選擇題 + 一題整合題。答錯的主題降一級，回到教學迴圈。 */
export function applyFinal(s: TutorState, mcq: FinalMcq[], open: Res | null, now: number): TutorState {
  const correct = mcq.filter(m => m.ok).length
  const weak = [...new Set(mcq.filter(m => !m.ok).map(m => m.topic))]
  const passed = mcq.length > 0 && correct / mcq.length >= FINAL_PASS_RATIO && open === 'c'
  let st = s
  // 通過時，答錯的題目只記錄、不降級（否則會出現「已通過、卻有主題掉到目標以下」）；沒通過才降級，回到教學
  for (const m of mcq) {
    st = applyToTopic(st, m.topic, { kind: 'mcq', res: m.ok ? 'c' : 'w', un: true, review: !passed }, now).state
  }
  return { ...st, final: { t: now, passed, correct, total: mcq.length, open, weak } }
}

/* ------------------------------ 技能圖文字 ------------------------------ */
export function renderMap(s: TutorState, topics: string[], focus?: string | null): string {
  const bar = (lv: number) => '█'.repeat(lv * 2) + '░'.repeat((MAX_LEVEL - lv) * 2)
  const pct = overall(s, topics)
  const w = Math.max(8, ...topics.map(t => [...t].length * 2))
  const pad = (t: string) => t + '　'.repeat(Math.max(0, Math.ceil((w - [...t].length * 2) / 2)))
  const lines = [`主題：iPAS 淨零碳規劃管理師　整體進度 ${'█'.repeat(Math.round(pct / 10))}${'░'.repeat(10 - Math.round(pct / 10))} ${pct}%`, '-'.repeat(60)]
  for (const t of topics) {
    const ts = s.topics[t] ?? emptyTopic()
    const mark = focus === t ? '← 目前重點' : ts.level >= s.target && ts.diag ? '✓ 達標' : ''
    lines.push(`${pad(t)} [${bar(ts.level)}] ${ts.level}/5 ${mark}`.trimEnd())
  }
  lines.push('-'.repeat(60))
  return lines.join('\n')
}

/* ------------------------------ 儲存／還原 ------------------------------ */
const HEADER = 'JUSTNOTE-TUTOR-STATE v1'
export function exportState(s: TutorState, topics: string[]): string {
  return [HEADER, JSON.stringify(s), '', renderMap(s, topics)].join('\n')
}
const num = (x: unknown, lo: number, hi: number, d = 0) => (typeof x === 'number' && Number.isFinite(x) ? Math.min(hi, Math.max(lo, Math.round(x))) : d)
export function sanitizeState(raw: unknown): TutorState | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  if (o.v !== 1 || !o.topics || typeof o.topics !== 'object') return null
  const topics: Record<string, TopicState> = {}
  for (const [k, v] of Object.entries(o.topics as Record<string, unknown>)) {
    if (!v || typeof v !== 'object' || k.length > 80) continue
    const t = v as Record<string, unknown>
    const ev = Array.isArray(t.ev)
      ? (t.ev as Record<string, unknown>[])
          .filter(e => e && typeof e === 'object' && ['c', 'p', 'w'].includes(e.res as string) && ['mcq', 'open', 'edge', 'teach'].includes(e.kind as string))
          .slice(-MAX_EVIDENCE)
          .map(e => ({ t: num(e.t, 0, Number.MAX_SAFE_INTEGER), kind: e.kind as Kind, res: e.res as Res, un: !!e.un, review: !!e.review }))
      : []
    topics[k] = {
      level: num(t.level, 0, MAX_LEVEL),
      n: num(t.n, 0, MAX_EVIDENCE),
      ev,
      lastAt: num(t.lastAt, 0, Number.MAX_SAFE_INTEGER),
      diag: !!t.diag,
      misc: Array.isArray(t.misc) ? (t.misc as unknown[]).filter((m): m is string => typeof m === 'string').map(m => m.slice(0, 120)).slice(0, 5) : [],
    }
  }
  let final: FinalResult | undefined
  const f = o.final as Record<string, unknown> | undefined
  if (f && typeof f === 'object') {
    final = {
      t: num(f.t, 0, Number.MAX_SAFE_INTEGER),
      passed: !!f.passed,
      correct: num(f.correct, 0, 1000),
      total: num(f.total, 0, 1000),
      open: ['c', 'p', 'w'].includes(f.open as string) ? (f.open as Res) : null,
      weak: Array.isArray(f.weak) ? (f.weak as unknown[]).filter((m): m is string => typeof m === 'string').slice(0, 30) : [],
    }
  }
  return { v: 1, topics, target: num(o.target, 1, MAX_LEVEL, DEFAULT_TARGET), ...(final ? { final } : {}) }
}
export function importState(text: string): TutorState | null {
  const i = text.indexOf(HEADER)
  const rest = i >= 0 ? text.slice(i + HEADER.length) : text
  const start = rest.indexOf('{')
  if (start < 0) return null
  // 從第一個 { 找到對應的 }（JSON 內的字串可能含大括號，所以逐字掃描）
  let depth = 0
  let inStr = false
  let esc = false
  for (let k = start; k < rest.length; k++) {
    const c = rest[k]
    if (inStr) {
      if (esc) esc = false
      else if (c === '\\') esc = true
      else if (c === '"') inStr = false
      continue
    }
    if (c === '"') inStr = true
    else if (c === '{') depth++
    else if (c === '}' && --depth === 0) {
      try {
        return sanitizeState(JSON.parse(rest.slice(start, k + 1)))
      } catch {
        return null
      }
    }
  }
  return null
}

/* ------------------------------ 導師回覆中的判定標籤 ------------------------------ */
export interface Verdict {
  /** 對學生「最新一則回答」的判定 */
  verdict: Res | 'none'
  /** 這則回覆「所提出的新問題」的類型 */
  kind: Kind
  /** 這則回覆所提出的新問題，在問之前有沒有先給提示或剛講解過答案 */
  hinted: boolean
  /** 學生這次回答所暴露的誤解 */
  note: string
}
const TAG_OPEN = '[[TUTOR'
const VERDICTS: Record<string, Res | 'none'> = { correct: 'c', partial: 'p', wrong: 'w', none: 'none', c: 'c', p: 'p', w: 'w' }
/** 串流顯示用：把還沒收完的標籤藏起來（包含只收到 "[" 、"[[T" 之類的前綴） */
/** 部分模型（推理型）會把思考過程放在 <think>…</think>；不顯示、也不送回對話歷史 */
export function stripThink(t: string): string {
  return t.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<think>[\s\S]*$/i, '')
}
const FENCE = '```'
/** 標籤被包在程式碼區塊裡時，移除留下的空區塊或落單的 ``` */
function tidy(t: string): string {
  let x = t.replace(/```[a-z]*\s*```/gi, '')
  if ((x.match(/```/g) ?? []).length % 2 === 1) {
    const k = x.lastIndexOf(FENCE)
    x = x.slice(0, k) + x.slice(k + FENCE.length).replace(/^[a-z]*/i, '')
  }
  return x.replace(/\n{3,}/g, '\n\n').trim()
}
/** 串流顯示用：把還沒收完的標籤藏起來（包含只收到 "[" 、"[[T" 之類的前綴） */
export function hideTag(raw: string): string {
  const text = stripThink(raw)
  const i = text.lastIndexOf(TAG_OPEN)
  if (i >= 0) return tidy(text.slice(0, i))
  for (let k = Math.min(TAG_OPEN.length - 1, text.length); k > 0; k--) {
    if (text.endsWith(TAG_OPEN.slice(0, k))) return text.slice(0, text.length - k).trimEnd()
  }
  return text
}
/** 標籤可以放在開頭、中間或結尾；標籤前後的文字都保留給學生看 */
export function parseReply(raw: string): { text: string; tag: Verdict | null } {
  const text = stripThink(raw)
  const i = text.lastIndexOf(TAG_OPEN)
  if (i < 0) return { text: tidy(text), tag: null }
  const end = text.indexOf(']]', i)
  const body = text.slice(i + TAG_OPEN.length, end < 0 ? undefined : end).trim()
  const before = text.slice(0, i)
  const after = end < 0 ? '' : text.slice(end + 2)
  const clean = tidy(before + (after.trim() ? '\n' + after : ''))
  try {
    const j = JSON.parse(body) as Record<string, unknown>
    const verdict = VERDICTS[String(j.verdict ?? 'none').toLowerCase()] ?? 'none'
    const kind: Kind = ['open', 'edge', 'teach'].includes(String(j.kind)) ? (j.kind as Kind) : 'open'
    return { text: clean, tag: { verdict, kind, hinted: !!j.hinted, note: typeof j.note === 'string' ? j.note.slice(0, 120) : '' } }
  } catch {
    return { text: clean, tag: null }
  }
}
