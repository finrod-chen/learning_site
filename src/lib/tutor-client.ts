/** 導師的瀏覽器端用戶端：跟 Worker 的 /api/tutor/* 溝通，並讀取 OpenAI 相容的串流（SSE）。 */

export interface TutorConfig {
  configured: boolean
  source: 'env' | 'kv' | 'none' | string
  baseUrl: string
  model: string
  keySet: boolean
}

export class TutorError extends Error {
  code: string
  constructor(message: string, code = 'error') {
    super(message)
    this.code = code
  }
}

interface Choice {
  delta?: { content?: unknown }
  message?: { content?: unknown }
}
/** 取出一個串流區塊裡的文字；對方回報錯誤時丟出例外 */
export function deltaOf(json: unknown): string {
  if (!json || typeof json !== 'object') return ''
  const j = json as { choices?: Choice[]; error?: { message?: unknown } | string }
  if (j.error) throw new TutorError(`對方回報錯誤：${typeof j.error === 'string' ? j.error : String(j.error.message ?? '')}`.slice(0, 200), 'upstream')
  const c = j.choices?.[0]
  const t = c?.delta?.content ?? c?.message?.content
  return typeof t === 'string' ? t : ''
}

/** 讀取 SSE 串流，每收到一段文字就呼叫 onDelta，回傳完整文字 */
export async function readSse(body: ReadableStream<Uint8Array>, onDelta: (s: string) => void): Promise<string> {
  const reader = body.getReader()
  const dec = new TextDecoder('utf-8')
  let buf = ''
  let full = ''
  let done = false
  const line = (raw: string) => {
    const l = raw.replace(/\r$/, '')
    if (!l.startsWith('data:')) return
    const data = l.slice(5).trim()
    if (!data) return
    if (data === '[DONE]') {
      done = true
      return
    }
    let j: unknown
    try {
      j = JSON.parse(data)
    } catch {
      return
    }
    const d = deltaOf(j)
    if (d) {
      full += d
      onDelta(full)
    }
  }
  while (!done) {
    const r = await reader.read()
    if (r.done) break
    buf += dec.decode(r.value, { stream: true })
    let i: number
    while ((i = buf.indexOf('\n')) >= 0 && !done) {
      line(buf.slice(0, i))
      buf = buf.slice(i + 1)
    }
  }
  if (!done && buf) line(buf)
  if (done) await reader.cancel().catch(() => undefined)
  return full
}

async function failure(r: Response): Promise<TutorError> {
  let j: { error?: string; hint?: string; detail?: string; status?: number } = {}
  try {
    j = await r.json()
  } catch {
    /* not json */
  }
  if (j.error === 'not_configured') return new TutorError('還沒有設定導師連線。', 'not_configured')
  if (j.error === 'rate_limited') return new TutorError(j.hint || '請求太密集，請稍候再試。', 'rate_limited')
  const base = j.hint || (typeof j.error === 'string' && j.error !== 'upstream' ? j.error : '') || `連線失敗（${r.status}）`
  const more = j.detail ? `（${String(j.detail).slice(0, 120)}）` : ''
  return new TutorError(base + more, j.error || 'error')
}

async function call(path: string, init?: RequestInit): Promise<Response> {
  let r: Response
  try {
    r = await fetch(path, { ...init, redirect: 'manual' })
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw e
    throw new TutorError('連不到網站，請檢查網路。', 'network')
  }
  // Cloudflare Access 的登入過期會以轉址回應
  if (r.type === 'opaqueredirect') throw new TutorError('登入已過期，請重新整理頁面後再登入。', 'auth')
  return r
}

export async function getConfig(): Promise<TutorConfig> {
  const r = await call('/api/tutor/config')
  if (!r.ok) throw await failure(r)
  return r.json()
}
export async function saveConfig(c: { baseUrl: string; model: string; apiKey?: string }): Promise<TutorConfig> {
  const r = await call('/api/tutor/config', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(c) })
  if (!r.ok) throw await failure(r)
  return r.json()
}
export async function removeConfig(): Promise<void> {
  const r = await call('/api/tutor/config', { method: 'DELETE' })
  if (!r.ok) throw await failure(r)
}
export async function testConnection(): Promise<{ ms: number; reply: string; model: string }> {
  const r = await call('/api/tutor/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  if (!r.ok) throw await failure(r)
  return r.json()
}

export interface WireMsg {
  role: 'system' | 'user' | 'assistant'
  content: string
}
/** 送出對話並串流接收回覆；onText 會收到「到目前為止的完整文字」 */
export async function streamChat(messages: WireMsg[], onText: (full: string) => void, signal?: AbortSignal): Promise<string> {
  const r = await call('/api/tutor/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messages }), signal })
  if (!r.ok) throw await failure(r)
  const ct = r.headers.get('content-type') ?? ''
  if (ct.includes('application/json')) {
    // 對方沒有串流、直接回整段
    const text = deltaOf(await r.json())
    if (text) onText(text)
    return text
  }
  if (!r.body) throw new TutorError('對方沒有回傳內容。', 'empty')
  const full = await readSse(r.body, onText)
  if (!full.trim()) throw new TutorError('對方回傳了空白內容，請再試一次。', 'empty')
  return full
}
