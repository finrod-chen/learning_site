import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, Send, Settings2, Square } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { EmptyState } from '@/ui/EmptyState'
import { ConfirmDialog } from '@/ui/Dialogs'
import { toast } from '@/ui/toaster'
import { Prog, TextField } from '@/ui/kit'
import { parseQuiz, seededShuffle, type QuizQuestion } from '@/lib/quiz'
import { TOPICS, UNCLASSIFIED } from '@/lib/topics'
import { getDoc, listItems, putDoc, updateProgress, useDB } from '@/lib/store'
import { href, go } from '@/lib/router'
import { TYPE_ROUTE } from '@/lib/types'
import { applyAnswer } from './Quiz'
import {
  LEVEL_LABEL,
  applyDiagnostic,
  applyFinal,
  applyToTopic,
  emptyState,
  emptyTopic,
  ensureTopics,
  exportState,
  finalReady,
  importState,
  isDue,
  overall,
  pickNext,
  renderMap,
  hideTag,
  parseReply,
  type Kind,
  type Res,
  type TopicState,
  type TutorState,
} from '@/lib/tutor'
import { TOPIC_VISUAL, buildMessages, buildSystem, describeAttempt, extractCaptions, formatMaterial, type ChatMsg, type Phase } from '@/lib/tutor-prompt'
import { TutorError, getConfig, removeConfig, saveConfig, streamChat, testConnection, type TutorConfig } from '@/lib/tutor-client'

type Q = QuizQuestion & { src: string }
interface ChatSave {
  topic: string
  msgs: ChatMsg[]
  reviewPending: boolean
  diff: number
}
interface TutorDoc {
  state: TutorState
}
const EMPTY_CHAT: ChatSave = { topic: '', msgs: [], reviewPending: false, diff: 0 }
const FINAL_TOPIC = '最終綜合測驗'
const MAX_SAVED = 14

const numSeed = (s: string) => [...s].reduce((a, c) => (a * 31 + c.charCodeAt(0)) | 0, 7)
const sample = <T,>(xs: T[], n: number): T[] => seededShuffle(xs, Date.now() + xs.length).slice(0, n)
const lvText = (n: number) => `${n}/5・${LEVEL_LABEL[n]}`

/* ---------------------------- 選擇題卡片（由 App 批改） ---------------------------- */
function McqCard({ q, onResult, label }: { q: Q; onResult: (chosen: string, ok: boolean) => void; label?: string }) {
  const opts = useMemo(() => (q.fixedOrder ? q.options : seededShuffle(q.options, numSeed(q.key))), [q])
  const [picked, setPicked] = useState<string | null>(null)
  const pick = (k: string) => {
    if (picked) return
    setPicked(k)
    onResult(k, k === q.answer)
  }
  return (
    <div className="tutor-mcq">
      {label && <p className="muted">{label}</p>}
      <p className="tutor-stem">{q.stem}</p>
      <div className="tutor-opts" role="group" aria-label="選項">
        {opts.map(o => {
          const state = !picked ? '' : o.k === q.answer ? 'right' : o.k === picked ? 'wrong' : 'dim'
          return (
            <button key={o.k} type="button" className="tutor-opt" data-state={state} disabled={!!picked} onClick={() => pick(o.k)}>
              <span className="tutor-opt-k">{o.k}</span>
              <span>{o.text}</span>
            </button>
          )
        })}
      </div>
      {picked && (
        <p className={picked === q.answer ? 'tutor-ok' : 'tutor-no'} role="status">
          {picked === q.answer ? '答對了。' : `答錯了，官方答案是 (${q.answer})。`}
          {q.explain && <span className="muted"> {q.ai ? '解析（AI 撰寫，僅供參考）：' : '解析：'}{q.explain}</span>}
        </p>
      )}
    </div>
  )
}

/* ---------------------------- 連線設定 ---------------------------- */
function ConnectionPanel({ cfg, onChange }: { cfg: TutorConfig | null; onChange: () => void }) {
  const [open, setOpen] = useState(false)
  const [baseUrl, setBaseUrl] = useState('')
  const [model, setModel] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [confirmDel, setConfirmDel] = useState(false)

  useEffect(() => {
    if (cfg && !cfg.configured) setOpen(true)
    if (cfg) {
      setBaseUrl(cfg.baseUrl)
      setModel(cfg.model)
    }
  }, [cfg])

  const save = async () => {
    setBusy(true)
    setMsg(null)
    try {
      await saveConfig({ baseUrl, model, apiKey: apiKey || undefined })
      setApiKey('')
      const t = await testConnection()
      setMsg({ ok: true, text: `連線成功（${t.model}，${t.ms} ms）。` })
      onChange()
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : '連線失敗。' })
      onChange()
    } finally {
      setBusy(false)
    }
  }
  const test = async () => {
    setBusy(true)
    setMsg(null)
    try {
      const t = await testConnection()
      setMsg({ ok: true, text: `連線成功（${t.model}，${t.ms} ms）。` })
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : '連線失敗。' })
    } finally {
      setBusy(false)
    }
  }
  const host = cfg?.baseUrl ? new URL(cfg.baseUrl).host : ''
  const envLocked = cfg?.source === 'env'
  return (
    <div className="tutor-card">
      <div className="tutor-row">
        <div>
          <strong>導師連線</strong>{' '}
          {cfg === null ? <span className="muted">檢查中…</span> : cfg.configured ? <Badge variant="success" size="sm">已設定</Badge> : <Badge variant="warning" size="sm">尚未設定</Badge>}
          {cfg?.configured && <p className="muted">{host}・{cfg.model}{cfg.source === 'env' ? '（由環境變數設定）' : ''}</p>}
        </div>
        <Button variant="outline" size="sm" onClick={() => setOpen(o => !o)} aria-expanded={open}>
          <Settings2 aria-hidden="true" /> {open ? '收起' : '設定'}
        </Button>
      </div>
      {open && (
        <div className="tutor-form">
          {envLocked ? (
            <p className="muted">目前由環境變數設定連線（TUTOR_BASE_URL、TUTOR_MODEL、TUTOR_API_KEY），要更改請改環境變數。</p>
          ) : (
            <>
              <p className="muted">填入你的 LLM 服務（OpenAI 相容的 /chat/completions，用 API Token 連線）。Token 只存在 Worker，不會傳回瀏覽器。更換 API 網址的主機時，必須重新輸入 Token。</p>
              <TextField label="API 網址" value={baseUrl} onChange={e => setBaseUrl(e.target.value)} placeholder="https://你的網域/v1" autoComplete="off" />
              <TextField label="模型名稱" value={model} onChange={e => setModel(e.target.value)} placeholder="例如 gpt-4o-mini" autoComplete="off" />
              <TextField label={cfg?.keySet ? 'API Token（同一個主機可留空，沿用已儲存的）' : 'API Token'} type="password" value={apiKey} onChange={e => setApiKey(e.target.value)} autoComplete="off" />
            </>
          )}
          <div className="tutor-row">
            {!envLocked && <Button onClick={save} disabled={busy || !baseUrl || !model || (!apiKey && !cfg?.keySet)}>{busy ? '連線中…' : '儲存並測試'}</Button>}
            {cfg?.configured && <Button variant="outline" onClick={test} disabled={busy}>只測試連線</Button>}
            {cfg?.configured && cfg.source === 'kv' && <Button variant="ghost" onClick={() => setConfirmDel(true)} disabled={busy}>清除設定</Button>}
          </div>
          {msg && <p className={msg.ok ? 'tutor-ok' : 'tutor-no'} role="status">{msg.text}</p>}
        </div>
      )}
      <ConfirmDialog
        open={confirmDel}
        title="清除導師連線設定？"
        description="Worker 上儲存的網址、模型與 Token 都會刪除。技能圖進度不受影響。"
        confirmLabel="清除"
        onConfirm={async () => {
          setConfirmDel(false)
          try {
            await removeConfig()
            onChange()
          } catch (e) {
            toast('清除失敗', e instanceof Error ? e.message : undefined)
          }
        }}
        onClose={() => setConfirmDel(false)}
      />
    </div>
  )
}

/* ---------------------------- 診斷 ---------------------------- */
function Diagnostic({ topic, pool, onDone }: { topic: string; pool: Q[]; onDone: (results: boolean[]) => void }) {
  const [qs] = useState(() => sample(pool, 4))
  const [i, setI] = useState(0)
  const [res, setRes] = useState<boolean[]>([])
  const [answered, setAnswered] = useState(false)
  const q = qs[i]
  if (!q) return null
  return (
    <div className="tutor-card">
      <div className="tutor-row">
        <strong>診斷：{topic}</strong>
        <span className="muted">第 {i + 1} / {qs.length} 題</span>
      </div>
      <p className="muted">先做幾題看看你目前的程度。診斷完成之前，導師不會教任何東西。</p>
      <McqCard
        key={q.key}
        q={q}
        onResult={(_, ok) => {
          setAnswered(true)
          updateProgress(q.src, prev => applyAnswer(prev, q.key, ok))
          setRes(r => [...r, ok])
        }}
      />
      {answered && (
        <Button
          onClick={() => {
            if (i + 1 >= qs.length) onDone(res)
            else {
              setI(i + 1)
              setAnswered(false)
            }
          }}
        >
          {i + 1 >= qs.length ? '看結果' : '下一題'}
        </Button>
      )}
    </div>
  )
}

/* ---------------------------- 對話 ---------------------------- */
interface ChatProps {
  topic: string
  ts: TopicState
  material: string
  pool: Q[]
  configured: boolean
  initial?: ChatSave
  mode: 'topic' | 'final'
  finalTopics?: string[]
  state: TutorState
  topics: string[]
  onJudge: (res: Res, kind: Kind, un: boolean, review: boolean, note: string) => { from: number; to: number } | null
  onMcq: (q: Q, ok: boolean, un: boolean) => { from: number; to: number } | null
  onSave: (c: ChatSave) => void
  onFinalOpen?: (res: Res) => void
}

function Chat(p: ChatProps) {
  const due = p.mode === 'topic' && isDue(p.ts, Date.now())
  const [msgs, setMsgs] = useState<ChatMsg[]>(p.initial?.msgs ?? [])
  const [phase, setPhase] = useState<Phase>(p.mode === 'final' ? 'final' : p.initial?.msgs.length ? (p.initial.reviewPending ? 'review' : 'learning') : due ? 'review' : 'learning')
  const reviewPending = useRef(p.initial?.msgs.length ? p.initial.reviewPending : due)
  const [reviewOn, setReviewOn] = useState(reviewPending.current)
  /** 學生剛被告知答案或給過提示：下一個被評分的回答一律不算「未被提示」，不管模型怎麼標 */
  const told = useRef(false)
  const [announce, setAnnounce] = useState('')
  const [finalVerdict, setFinalVerdict] = useState<Res | null>(null)
  const logRef = useRef<HTMLDivElement>(null)
  const cardRef = useRef<HTMLDivElement>(null)
  const wasBusy = useRef(false)
  const [diff, setDiff] = useState(p.initial?.diff ?? 0)
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [live, setLive] = useState('')
  const [err, setErr] = useState('')
  const [change, setChange] = useState<{ from: number; to: number } | null>(null)
  const [mcq, setMcq] = useState<Q | null>(null)
  const [mcqRes, setMcqRes] = useState<{ q: Q; chosen: string; ok: boolean } | null>(null)
  const abort = useRef<AbortController | null>(null)
  const last = useRef<{ history: ChatMsg[]; phase: Phase; judge: boolean; justTell: boolean } | null>(null)
  const bottom = useRef<HTMLDivElement>(null)
  const finalDone = useRef(false)

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'nearest' })
  }, [msgs, live, mcq, mcqRes])
  useEffect(() => () => abort.current?.abort(), [])
  // 回覆結束後，把游標放回輸入框（除非使用者已經去操作別的東西）
  useEffect(() => {
    if (wasBusy.current && !busy) {
      const a = document.activeElement
      if (!a || a === document.body || cardRef.current?.contains(a)) cardRef.current?.querySelector('textarea')?.focus()
    }
    wasBusy.current = busy
  }, [busy])

  const persist = (m: ChatMsg[], rp = reviewPending.current, d = diff) => {
    if (p.mode === 'final') return
    p.onSave({ topic: p.topic, msgs: m.slice(-MAX_SAVED).map(x => ({ ...x, text: x.text.slice(0, 3000) })), reviewPending: rp, diff: d })
  }

  const request = async (history: ChatMsg[], ph: Phase, judge: boolean, justTell: boolean) => {
    last.current = { history, phase: ph, judge, justTell }
    setBusy(true)
    setErr('')
    setLive('')
    const ac = new AbortController()
    abort.current = ac
    try {
      const sys = buildSystem({ topic: p.topic, ts: p.ts, phase: ph, material: p.material, difficulty: diff, finalTopics: p.finalTopics, justTell })
      const full = await streamChat(buildMessages(sys, history), t => setLive(hideTag(t)), ac.signal)
      const { text, tag } = parseReply(full)
      // 這則回覆「提出的新問題」的旗標存在訊息上；學生下一次回答時，用上一則導師訊息的旗標來判定
      const prev = [...history].reverse().find(m => m.role === 'assistant' && !m.local)
      const graded = judge && !!tag && tag.verdict !== 'none'
      let nextPhase = ph
      if (graded && tag) {
        const un = !prev?.hinted && !told.current && !justTell
        const kind = prev?.kind ?? 'open'
        if (p.mode === 'final') {
          setFinalVerdict(tag.verdict as Res)
        } else {
          const ch = p.onJudge(tag.verdict as Res, kind, un, reviewPending.current, tag.note)
          if (ch) setChange(ch)
          reviewPending.current = false
          setReviewOn(false)
        }
        // 答錯或只對一半時，導師接下來通常會引導或提示 → 下一個回答不算「未被提示」
        told.current = tag.verdict !== 'c'
      }
      // 開場題（複習、討論）送出之後，後續就回到一般教學階段
      if (p.mode === 'topic' && (ph === 'review' || ph === 'discuss')) nextPhase = 'learning'
      const next: ChatMsg[] = [...history, { role: 'assistant', text: text || '（導師沒有回覆文字）', hinted: tag?.hinted, kind: tag?.kind === 'edge' || tag?.kind === 'teach' ? tag.kind : 'open', ungraded: judge && !tag ? true : undefined }]
      setPhase(nextPhase)
      setMsgs(next)
      setAnnounce(text)
      persist(next)
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') {
        setMsgs(history)
        persist(history)
        setErr('已停止。要重新取得回覆，請按「重試」。')
      } else setErr(e instanceof TutorError ? e.message : '連線失敗，請再試一次。')
    } finally {
      setBusy(false)
      setLive('')
      abort.current = null
    }
  }

  const send = (text: string, o: { hidden?: boolean; phase?: Phase; judge?: boolean; justTell?: boolean } = {}) => {
    if (busy) return
    if (o.justTell || o.phase === 'discuss') told.current = true
    const history = [...msgs, { role: 'user' as const, text, hidden: o.hidden }]
    setMsgs(history)
    setMcqRes(null)
    void request(history, o.phase ?? phase, o.judge ?? true, !!o.justTell)
  }

  const showMap = () => {
    const m: ChatMsg = { role: 'assistant', text: '```\n' + renderMap(p.state, p.topics, p.topic) + '\n```', local: true }
    setMsgs(x => [...x, m])
  }
  const askMcq = () => {
    const seen = new Set(p.pool.filter(q => msgs.some(m => m.text.includes(q.stem.slice(0, 30)))).map(q => q.key))
    const fresh = p.pool.filter(q => !seen.has(q.key))
    const pick = sample(fresh.length ? fresh : p.pool, 1)[0]
    setMcqRes(null)
    setMcq(pick ?? null)
  }
  const stuck = msgs.length > 0 && msgs[msgs.length - 1].role === 'user'
  const startReview = () => {
    reviewPending.current = true
    setReviewOn(true)
    told.current = false
    setPhase('review')
    send('開始複習。', { hidden: true, judge: false, phase: 'review' })
  }

  return (
    <div className="tutor-card tutor-chat" ref={cardRef}>
      <div className="sr-only" role="status" aria-live="polite">{announce}</div>
      {due && !reviewOn && msgs.length > 0 && !busy && (
        <div className="tutor-review">
          <span>這個主題到了複習時間。</span>
          <Button size="sm" onClick={startReview} disabled={!p.configured}>開始複習（不預警考一題）</Button>
        </div>
      )}
      <div className="tutor-log" ref={logRef}>
        {msgs.length === 0 && !busy && (
          <div className="tutor-empty">
            <p>{p.mode === 'final' ? '最後一關：一題整合題，需要同時運用多個主題的觀念。' : due ? '這個主題到了複習時間，導師會不預警地考你一題之前學過的重點。' : '導師會先出一題，你回答後再追問。不要查資料，用自己的話回答。'}</p>
            <Button onClick={() => { if (due) { reviewPending.current = true; setReviewOn(true); send('開始複習。', { hidden: true, judge: false, phase: 'review' }) } else send('開始。', { hidden: true, judge: false }) }} disabled={!p.configured}>
              {p.mode === 'final' ? '出整合題' : due ? '開始複習' : '開始'}
            </Button>
            {!p.configured && <p className="tutor-no">請先在上方完成導師連線設定。</p>}
          </div>
        )}
        {msgs.map((m, i) =>
          m.hidden ? null : (
            <div key={i} className="tutor-msg" data-role={m.role} data-local={m.local ? '1' : undefined}>
              <div className="tutor-bubble">{m.text}</div>
              {m.ungraded && <span className="tutor-ungraded muted">這一輪沒有收到評分標籤，沒有計分。</span>}
            </div>
          ),
        )}
        {busy && (
          <div className="tutor-msg" data-role="assistant">
            <div className="tutor-bubble">{live || '導師思考中…'}</div>
          </div>
        )}
        {mcq && (
          <div className="tutor-msg" data-role="card">
            <McqCard
              key={mcq.key}
              q={mcq}
              label="選擇題（由 App 批改）"
              onResult={(chosen, ok) => {
                updateProgress(mcq.src, prev => applyAnswer(prev, mcq.key, ok))
                const lastA = [...msgs].reverse().find(m => m.role === 'assistant' && !m.local)
                const ch = p.onMcq(mcq, ok, !lastA?.hinted && !told.current)
                if (ch) setChange(ch)
                setMcqRes({ q: mcq, chosen, ok })
              }}
            />
            {mcqRes && (
              <div className="tutor-row">
                {!mcqRes.ok && p.configured && (
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      setMcq(null)
                      send(describeAttempt(mcqRes.q, mcqRes.chosen), { phase: 'discuss', judge: false })
                    }}
                  >
                    跟導師討論這題
                  </Button>
                )}
                <Button size="sm" variant="outline" onClick={() => { setMcq(null); setMcqRes(null) }}>關閉</Button>
              </div>
            )}
          </div>
        )}
        <div ref={bottom} />
      </div>

      {change && (
        <p className={change.to > change.from ? 'tutor-ok' : 'tutor-no'} role="status">
          {change.to > change.from ? '升級！' : '降級。'}等級 {change.from} → {change.to}（{LEVEL_LABEL[change.to]}）
        </p>
      )}
      {err && (
        <div className="tutor-err" role="alert">
          <span>{err}</span>
          {last.current && <Button size="sm" variant="outline" onClick={() => request(last.current!.history, last.current!.phase, last.current!.judge, last.current!.justTell)}>重試</Button>}
        </div>
      )}

      {p.mode === 'final' && finalVerdict && (
        <div className="tutor-review">
          <span>整合題評分：{finalVerdict === 'c' ? '答對' : finalVerdict === 'p' ? '只對一部分' : '答錯'}（以第一次評分為準）。</span>
          <Button size="sm" onClick={() => p.onFinalOpen?.(finalVerdict)}>看最終結果</Button>
        </div>
      )}
      {p.mode === 'topic' && (
        <div className="tutor-chips">
          <Button size="sm" variant="outline" onClick={showMap}>顯示進度</Button>
          <Button size="sm" variant="outline" onClick={() => { const d = Math.min(1, diff + 1); setDiff(d); persist(msgs, reviewPending.current, d); toast('下一題會更難') }}>更難</Button>
          <Button size="sm" variant="outline" onClick={() => { const d = Math.max(-1, diff - 1); setDiff(d); persist(msgs, reviewPending.current, d); toast('下一題會更簡單') }}>更簡單</Button>
          <Button size="sm" variant="outline" disabled={busy || !p.configured || msgs.length === 0} onClick={() => send('這題請直接告訴我答案。', { justTell: true, judge: false })}>直接告訴我</Button>
          <Button size="sm" variant="outline" disabled={busy || p.pool.length === 0} onClick={askMcq}>考我一題選擇題</Button>
        </div>
      )}

      <form
        className="tutor-input"
        onSubmit={e => {
          e.preventDefault()
          const t = input.trim()
          if (!t || busy || !p.configured) return
          setInput('')
          send(t)
        }}
      >
        <Textarea
          value={input}
          onChange={e => setInput(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) e.currentTarget.form?.requestSubmit()
          }}
          placeholder={stuck ? '導師還沒回覆，可以按上面的「重試」。' : '用自己的話回答（Ctrl/⌘ + Enter 送出）'}
          aria-label="你的回答"
          rows={3}
          disabled={!p.configured || (msgs.length === 0 && !busy) || (p.mode === 'final' && !!finalVerdict)}
        />
        {busy ? (
          <Button type="button" variant="outline" onClick={() => abort.current?.abort()}>
            <Square aria-hidden="true" /> 停止
          </Button>
        ) : (
          <Button type="submit" disabled={!input.trim() || !p.configured || msgs.length === 0 || (p.mode === 'final' && !!finalVerdict)}>
            <Send aria-hidden="true" /> 送出
          </Button>
        )}
      </form>
    </div>
  )
}

/* ---------------------------- 最終測驗 ---------------------------- */
function FinalExam({ topics, byTopic, material, state, configured, onFinish, onCancel }: { topics: string[]; byTopic: Record<string, Q[]>; material: string; state: TutorState; configured: boolean; onFinish: (mcq: { topic: string; ok: boolean }[], open: Res | null) => void; onCancel: () => void }) {
  const [qs] = useState(() => topics.map(t => ({ topic: t, q: sample(byTopic[t], 1)[0] })))
  const [i, setI] = useState(0)
  const [res, setRes] = useState<{ topic: string; ok: boolean }[]>([])
  const [answered, setAnswered] = useState(false)
  const inMcq = i < qs.length
  const ts = state.topics[topics[0]] ?? emptyTopic()
  return (
    <div className="tutor-card">
      <div className="tutor-row">
        <strong>最終綜合測驗</strong>
        <Button variant="ghost" size="sm" onClick={onCancel}>先離開</Button>
      </div>
      {inMcq ? (
        <>
          <p className="muted">第 {i + 1} / {qs.length} 題・{qs[i].topic}・通過標準：選擇題 80% 以上，且整合題答對。</p>
          <McqCard
            key={qs[i].q.key}
            q={qs[i].q}
            onResult={(_, ok) => {
              updateProgress(qs[i].q.src, prev => applyAnswer(prev, qs[i].q.key, ok))
              setRes(r => [...r, { topic: qs[i].topic, ok }])
              setAnswered(true)
            }}
          />
          {answered && (
            <Button
              onClick={() => {
                setI(i + 1)
                setAnswered(false)
              }}
            >
              下一題
            </Button>
          )}
        </>
      ) : (
        <>
          <p className="muted">選擇題答對 {res.filter(r => r.ok).length} / {res.length}。接下來是整合題，由導師評分。</p>
          <Chat
            topic={FINAL_TOPIC}
            ts={ts}
            material={material}
            pool={[]}
            configured={configured}
            mode="final"
            finalTopics={topics}
            state={state}
            topics={topics}
            onJudge={() => null}
            onMcq={() => null}
            onSave={() => undefined}
            onFinalOpen={r => onFinish(res, r)}
          />
        </>
      )}
    </div>
  )
}

/* ---------------------------- 頁面 ---------------------------- */
export function TutorPage({ courseId }: { courseId: string }) {
  const db = useDB()
  const course = db.courses[courseId]
  const [cfg, setCfg] = useState<TutorConfig | null>(null)
  const [topic, setTopic] = useState<string | null>(null)
  const [finalOn, setFinalOn] = useState(false)
  const [restoreText, setRestoreText] = useState('')
  const [confirmRestore, setConfirmRestore] = useState<TutorState | null>(null)
  const [resultNote, setResultNote] = useState('')
  const sessionRef = useRef<HTMLDivElement>(null)

  const refreshCfg = () => void getConfig().then(setCfg, () => setCfg({ configured: false, source: 'none', baseUrl: '', model: '', keySet: false }))
  useEffect(refreshCfg, [])
  // 點選主題後，把教學區捲到畫面上（手機上技能圖很長）
  useEffect(() => {
    if (topic) sessionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }, [topic])

  const quizItems = listItems(db, courseId, 'quiz')
  const sig = quizItems.map(i => `${i.id}:${i.updatedAt}`).join('|')
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const all = useMemo(() => quizItems.flatMap(it => parseQuiz(it.content).questions.map(q => ({ ...q, src: it.id }) as Q)), [sig])
  const byTopic = useMemo(() => {
    const m: Record<string, Q[]> = {}
    for (const q of all) if (q.topic !== UNCLASSIFIED) (m[q.topic] ??= []).push(q)
    return m
  }, [all])
  const topics = useMemo(() => [...TOPICS.filter(t => byTopic[t]?.length), ...Object.keys(byTopic).filter(t => !(TOPICS as readonly string[]).includes(t))], [byTopic])

  const docId = `tutor:${courseId}`
  const doc = getDoc<TutorDoc>(db, docId)
  const chatId = `tutor-chat:${courseId}`
  const chatDoc = getDoc<ChatSave>(db, chatId)
  const state = useMemo(() => ensureTopics(doc?.state ?? emptyState(topics), topics), [doc?.state, topics])
  const update = <R,>(fn: (d: TutorDoc) => { doc: TutorDoc; out: R }): R => {
    let out!: R
    putDoc<TutorDoc>(docId, prev => {
      const r = fn({ ...prev, state: ensureTopics(prev?.state ?? emptyState(topics), topics) })
      out = r.out
      return r.doc
    })
    return out
  }

  const captionsOf = (t: string) => (TOPIC_VISUAL[t] ?? []).flatMap(id => (db.items[id] && !db.items[id].deleted ? extractCaptions(db.items[id].content) : []))
  const materialOf = (t: string) => formatMaterial(t, byTopic[t] ?? [], captionsOf(t))
  const finalMaterial = () => topics.map(t => formatMaterial(t, (byTopic[t] ?? []).slice(0, 4), captionsOf(t).slice(0, 5), 4)).join('\n\n')

  if (!course || course.deleted) return <section className="page"><EmptyState title="找不到這個課程" description="它可能已被刪除。" action={<Button variant="outline" onClick={() => go('/')}>回到課程列表</Button>} /></section>

  const now = Date.now()
  const next = pickNext(state, topics, now)
  const ready = finalReady(state, topics)
  const ts = topic ? state.topics[topic] ?? emptyTopic() : null
  const nextText = { review: '到複習時間了', weakest: '建議接著練最弱的主題', start: '建議從這個主題開始', final: '全部主題達標，可以挑戰最終測驗', done: '全部完成' }[next.why]

  const judge = (t: string) => (res: Res, kind: Kind, un: boolean, review: boolean, note: string) =>
    update(d => {
      const r = applyToTopic(d.state, t, { kind, res, un, review }, Date.now(), note)
      return { doc: { ...d, state: r.state }, out: r.change }
    })
  const mcqEvidence = (t: string) => (q: Q, ok: boolean, un: boolean) =>
    update(d => {
      const r = applyToTopic(d.state, t, { kind: 'mcq', res: ok ? 'c' : 'w', un, review: false }, Date.now())
      return { doc: { ...d, state: r.state }, out: r.change }
    })

  return (
    <section className="page tutor">
      <a className="back" href={href(`/c/${courseId}/${TYPE_ROUTE.quiz}`)}>
        <ArrowLeft size={16} strokeWidth={1.75} aria-hidden="true" /> 題庫
      </a>
      <header className="page-head">
        <div>
          <h1>導師</h1>
          <p className="muted">用提問帶你學會。先診斷程度，再一次一題追問；等級要靠表現換來，答錯不會直接給答案。</p>
        </div>
      </header>

      <ConnectionPanel cfg={cfg} onChange={refreshCfg} />

      {topics.length === 0 ? (
        <EmptyState title="這個課程還沒有已分類的題庫" description="導師需要題庫題目（有「主題」分類）作為教材。" action={<Button variant="outline" onClick={() => go(`/c/${courseId}/${TYPE_ROUTE.quiz}`)}>回到題庫</Button>} />
      ) : finalOn ? (
        <FinalExam
          topics={topics}
          byTopic={byTopic}
          material={finalMaterial()}
          state={state}
          configured={!!cfg?.configured}
          onCancel={() => setFinalOn(false)}
          onFinish={(mcq, open) => {
            update(d => ({ doc: { ...d, state: applyFinal(d.state, mcq, open, Date.now()) }, out: null }))
            setFinalOn(false)
            setTopic(null)
          }}
        />
      ) : (
        <>
          <div className="tutor-card">
            <Prog label="整體進度" value={overall(state, topics)} showValue />
            <p className="tutor-next">
              {nextText}
              {next.topic ? `：${next.topic}` : ''}
              {next.topic && <Button size="sm" variant="outline" onClick={() => setTopic(next.topic)}>前往</Button>}
              {next.why === 'final' && <Button size="sm" onClick={() => setFinalOn(true)}>最終測驗</Button>}
            </p>
            {state.final && (
              <p className={state.final.passed ? 'tutor-ok' : 'tutor-no'} role="status">
                {state.final.passed ? '最終測驗通過！' : '最終測驗未通過。'}選擇題 {state.final.correct}/{state.final.total}，整合題{state.final.open === 'c' ? '答對' : state.final.open ? '未達標' : '未作答'}
                {state.final.weak.length ? `。需要加強：${state.final.weak.join('、')}` : ''}
              </p>
            )}
            {resultNote && <p className="muted">{resultNote}</p>}
            <ul className="tutor-map">
              {topics.map(t => {
                const s = state.topics[t] ?? emptyTopic()
                return (
                  <li key={t} data-active={topic === t ? '1' : undefined}>
                    <div className="tutor-map-head">
                      <button type="button" className="tutor-topic" onClick={() => setTopic(t)} aria-current={topic === t}>{t}</button>
                      <span className="muted">{byTopic[t].length} 題</span>
                      {isDue(s, now) && <Badge variant="warning" size="sm">該複習</Badge>}
                      {s.diag && s.level >= state.target && <Badge variant="success" size="sm">達標</Badge>}
                    </div>
                    <Prog label={s.diag ? lvText(s.level) : '尚未診斷'} value={s.level} max={5} />
                  </li>
                )
              })}
            </ul>
            {!ready && <p className="muted">每個主題都達到 {state.target} 級之後，會解鎖最終綜合測驗。</p>}
            {ready && !state.final?.passed && <Button onClick={() => setFinalOn(true)}>開始最終綜合測驗</Button>}
          </div>

          {topic && ts && (
            <div className="tutor-session" ref={sessionRef}>
              <div className="tutor-row">
                <h2>{topic}</h2>
                <Button variant="ghost" size="sm" onClick={() => setTopic(null)}>收起</Button>
              </div>
              {!ts.diag ? (
                <Diagnostic
                  key={topic}
                  topic={topic}
                  pool={byTopic[topic]}
                  onDone={results => {
                    update(d => ({ doc: { ...d, state: applyDiagnostic(d.state, topic, results, Date.now()) }, out: null }))
                    const lv = results.filter(Boolean).length
                    toast('診斷完成', `答對 ${lv} / ${results.length}，已定出起點。`)
                  }}
                />
              ) : (
                <Chat
                  key={topic}
                  topic={topic}
                  ts={ts}
                  material={materialOf(topic)}
                  pool={byTopic[topic]}
                  configured={!!cfg?.configured}
                  initial={chatDoc?.topic === topic ? chatDoc : undefined}
                  mode="topic"
                  state={state}
                  topics={topics}
                  onJudge={judge(topic)}
                  onMcq={mcqEvidence(topic)}
                  onSave={c => putDoc<ChatSave>(chatId, () => c)}
                />
              )}
            </div>
          )}

          <details className="tutor-card tutor-save">
            <summary>儲存與還原進度</summary>
            <p className="muted">進度會自動同步到你的所有裝置。這裡可以複製一份備份，之後貼回來還原。</p>
            <div className="tutor-row">
              <Button size="sm" variant="outline" onClick={() => { void navigator.clipboard?.writeText(exportState(state, topics)).then(() => toast('已複製進度'), () => toast('無法複製', '請手動選取下方文字')); setRestoreText(exportState(state, topics)) }}>複製目前進度</Button>
              <Button size="sm" variant="outline" disabled={!restoreText.trim()} onClick={() => { const s = importState(restoreText); if (!s) toast('無法還原', '找不到有效的進度內容。'); else setConfirmRestore(s) }}>用下方文字還原</Button>
            </div>
            <Textarea value={restoreText} onChange={e => setRestoreText(e.target.value)} rows={5} aria-label="進度備份文字" placeholder="貼上先前複製的進度，再按「用下方文字還原」" />
          </details>
        </>
      )}

      <ConfirmDialog
        open={!!confirmRestore}
        title="還原這份進度？"
        description="目前的技能圖會被取代。"
        confirmLabel="還原"
        danger
        onConfirm={() => {
          if (confirmRestore) {
            const s = confirmRestore
            update(d => ({ doc: { ...d, state: ensureTopics(s, topics) }, out: null }))
            putDoc<ChatSave>(chatId, () => EMPTY_CHAT)
            setResultNote('已還原進度。')
            setTopic(null)
          }
          setConfirmRestore(null)
        }}
        onClose={() => setConfirmRestore(null)}
      />
    </section>
  )
}
