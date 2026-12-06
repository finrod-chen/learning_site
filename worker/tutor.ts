/// <reference types="@cloudflare/workers-types" />

/**
 * 導師後端：把瀏覽器的對話轉發給使用者自己的 LLM agent（OpenAI 相容的 /chat/completions，Bearer token）。
 * 金鑰只存在 Worker（環境變數或 KV），永遠不會回傳給瀏覽器。
 * 整站在 Cloudflare Access 後面，這裡不另做登入。
 */

export interface TutorEnv {
  KV: KVNamespace
  TUTOR_BASE_URL?: string
  TUTOR_API_KEY?: string
  TUTOR_MODEL?: string
}

interface Cfg {
  baseUrl: string
  apiKey: string
  model: string
}

const CFG_KEY = 'tutor:config:v1'
const MAX_MESSAGES = 60
const MAX_MSG_CHARS = 60_000
const MAX_TOTAL_CHARS = 150_000
const UPSTREAM_TIMEOUT_MS = 180_000
/** 沒有每日上限；只擋程式出錯造成的暴衝（每個 isolate 每分鐘最多 60 次）。 */
const BURST_LIMIT = 60
const BURST_WINDOW_MS = 60_000

/** 擋跨站請求（CSRF）：瀏覽器一定會帶 Sec-Fetch-Site／Origin；沒帶的是非瀏覽器用戶端（curl），照常放行。 */
export function sameOrigin(request: Request, url: URL): boolean {
  const site = request.headers.get('sec-fetch-site')
  if (site && site !== 'same-origin' && site !== 'none') return false
  const origin = request.headers.get('origin')
  if (origin && origin !== url.origin) return false
  return true
}
const isJson = (request: Request) => (request.headers.get('content-type') ?? '').toLowerCase().includes('application/json')
const MAX_STREAM_BYTES = 300_000

const jsonRes = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })

/** 只允許公網 https：擋 localhost、內網與私有位址，避免把 Worker 當成內網跳板。 */
export function checkBaseUrl(raw: unknown): { ok: true; url: string } | { ok: false; error: string } {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 300) return { ok: false, error: '請輸入 API 網址（例如 https://example.com/v1）。' }
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    return { ok: false, error: 'API 網址格式不正確。' }
  }
  if (u.protocol !== 'https:') return { ok: false, error: 'API 網址必須是 https。' }
  if (u.username || u.password) return { ok: false, error: 'API 網址不能包含帳號密碼，請把金鑰填在 API Token 欄位。' }
  const h = u.hostname.toLowerCase().replace(/\.+$/, '')
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  const privateV4 =
    v4 &&
    (() => {
      const [a, b, c] = [Number(v4[1]), Number(v4[2]), Number(v4[3])]
      return (
        a === 0 || a === 10 || a === 127 || a >= 224 ||
        (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
        (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)) || (a === 192 && b === 0 && c === 0)
      )
    })()
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.includes(':') || privateV4) {
    return { ok: false, error: '只能連到公網的 https 位址（不能是 localhost、內網或 IPv6 位址）。' }
  }
  u.hash = ''
  u.search = ''
  return { ok: true, url: u.toString().replace(/\/+$/, '') }
}

async function loadCfg(env: TutorEnv): Promise<{ cfg: Cfg | null; source: 'env' | 'kv' | 'none'; partial?: Partial<Cfg> }> {
  if (env.TUTOR_BASE_URL && env.TUTOR_API_KEY && env.TUTOR_MODEL) {
    return { cfg: { baseUrl: env.TUTOR_BASE_URL, apiKey: env.TUTOR_API_KEY, model: env.TUTOR_MODEL }, source: 'env' }
  }
  const raw = await env.KV.get(CFG_KEY)
  if (!raw) return { cfg: null, source: 'none' }
  try {
    const c = JSON.parse(raw) as Partial<Cfg>
    if (c.baseUrl && c.apiKey && c.model) return { cfg: { baseUrl: c.baseUrl, apiKey: c.apiKey, model: c.model }, source: 'kv' }
    return { cfg: null, source: 'none', partial: c }
  } catch {
    return { cfg: null, source: 'none' }
  }
}

const publicCfg = (cfg: Cfg | null, source: string, partial?: Partial<Cfg>) => ({
  configured: !!cfg,
  source,
  baseUrl: cfg?.baseUrl ?? partial?.baseUrl ?? '',
  model: cfg?.model ?? partial?.model ?? '',
  keySet: !!(cfg?.apiKey || partial?.apiKey),
})

const scrub = (s: string, key: string) => (key ? s.split(key).join('***') : s).slice(0, 500)

const hits: number[] = []
function burst(now = Date.now()): boolean {
  while (hits.length && now - hits[0] > BURST_WINDOW_MS) hits.shift()
  if (hits.length >= BURST_LIMIT) return false
  hits.push(now)
  return true
}
export const _resetBurst = () => void (hits.length = 0)

interface Msg {
  role: 'system' | 'user' | 'assistant'
  content: string
}
export function cleanMessages(raw: unknown): Msg[] | string {
  if (!Array.isArray(raw) || raw.length === 0) return '沒有訊息。'
  if (raw.length > MAX_MESSAGES) return '對話太長。'
  let total = 0
  const out: Msg[] = []
  for (const m of raw) {
    if (!m || typeof m !== 'object') return '訊息格式不正確。'
    const { role, content } = m as Record<string, unknown>
    if ((role !== 'system' && role !== 'user' && role !== 'assistant') || typeof content !== 'string') return '訊息格式不正確。'
    if (content.length > MAX_MSG_CHARS) return '單則訊息太長。'
    total += content.length
    out.push({ role, content })
  }
  if (total > MAX_TOTAL_CHARS) return '對話內容太長。'
  return out
}

const endpoint = (base: string) => (/\/chat\/completions$/.test(base) ? base : `${base}/chat/completions`)

async function callUpstream(cfg: Cfg, messages: Msg[], opts: { stream: boolean; maxTokens?: number }): Promise<Response> {
  const body: Record<string, unknown> = { model: cfg.model, messages, stream: opts.stream }
  if (opts.maxTokens) body.max_tokens = opts.maxTokens
  return fetch(endpoint(cfg.baseUrl), {
    method: 'POST',
    headers: {
      authorization: `Bearer ${cfg.apiKey}`,
      'content-type': 'application/json',
      accept: opts.stream ? 'text/event-stream' : 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    // Workers 不支援 redirect:'error'。用 manual 並把轉址當錯誤，避免 Token 被帶到轉址的目的地。
    redirect: 'manual',
  }).then(r => {
    if (r.status >= 300 && r.status < 400) throw new Error('對方回應了轉址（請改用最終的 API 網址）')
    return r
  })
}

async function upstreamError(r: Response, cfg: Cfg): Promise<Response> {
  let detail = ''
  try {
    detail = scrub(await r.text(), cfg.apiKey)
  } catch {
    /* ignore */
  }
  const hint = r.status === 401 || r.status === 403 ? 'API Token 不正確或沒有權限。' : r.status === 404 ? '找不到這個 API 路徑或模型名稱。' : r.status === 429 ? '對方回報請求太頻繁或額度不足。' : '對方的服務回應錯誤。'
  return jsonRes({ error: 'upstream', status: r.status, hint, detail }, 502)
}

export async function handleTutor(request: Request, env: TutorEnv, url: URL): Promise<Response> {
  const path = url.pathname

  if (path === '/api/tutor/config') {
    if (request.method === 'GET') {
      const { cfg, source, partial } = await loadCfg(env)
      return jsonRes(publicCfg(cfg, source, partial))
    }
    if (!sameOrigin(request, url)) return jsonRes({ error: '不接受跨站請求。' }, 403)
    if (request.method === 'DELETE') {
      await env.KV.delete(CFG_KEY)
      return jsonRes(publicCfg(null, 'none'))
    }
    if (request.method === 'POST') {
      if (!isJson(request)) return jsonRes({ error: '格式不正確。' }, 415)
      if (env.TUTOR_BASE_URL && env.TUTOR_API_KEY && env.TUTOR_MODEL) {
        return jsonRes({ error: '目前由環境變數設定連線，頁面上的設定不會生效。請改環境變數，或先移除它們。' }, 409)
      }
      let b: Record<string, unknown>
      try {
        b = (await request.json()) as Record<string, unknown>
      } catch {
        return jsonRes({ error: '格式不正確。' }, 400)
      }
      const base = checkBaseUrl(b.baseUrl)
      if (!base.ok) return jsonRes({ error: base.error }, 400)
      const model = typeof b.model === 'string' ? b.model.trim() : ''
      if (!model || model.length > 200) return jsonRes({ error: '請輸入模型名稱。' }, 400)
      const prev = await env.KV.get(CFG_KEY)
      let prevKey = ''
      let prevBase = ''
      try {
        const pc = prev ? (JSON.parse(prev) as Partial<Cfg>) : {}
        prevKey = pc.apiKey ?? ''
        prevBase = pc.baseUrl ?? ''
      } catch {
        /* ignore */
      }
      const typed = typeof b.apiKey === 'string' ? b.apiKey.trim() : ''
      // 換到別的主機時，不能沿用舊 Token（避免 Token 被送到新的位址）
      if (!typed && prevKey && prevBase && new URL(prevBase).origin !== new URL(base.url).origin) {
        return jsonRes({ error: '更換 API 網址的主機時，請重新輸入 API Token。' }, 400)
      }
      const apiKey = typed || prevKey
      if (!apiKey) return jsonRes({ error: '請輸入 API Token。' }, 400)
      if (apiKey.length > 500 || /[\s]/.test(apiKey)) return jsonRes({ error: 'API Token 格式不正確。' }, 400)
      const cfg: Cfg = { baseUrl: base.url, apiKey, model }
      await env.KV.put(CFG_KEY, JSON.stringify(cfg))
      return jsonRes(publicCfg(cfg, 'kv'))
    }
    return jsonRes({ error: 'method not allowed' }, 405)
  }

  if (request.method !== 'POST') return jsonRes({ error: 'method not allowed' }, 405)
  if (!sameOrigin(request, url)) return jsonRes({ error: '不接受跨站請求。' }, 403)
  const { cfg } = await loadCfg(env)
  if (!cfg) return jsonRes({ error: 'not_configured', hint: '請先設定導師連線（API 網址、模型、Token）。' }, 409)

  if (path === '/api/tutor/test') {
    if (!burst()) return jsonRes({ error: 'rate_limited' }, 429)
    const t0 = Date.now()
    try {
      const r = await callUpstream(cfg, [{ role: 'user', content: '請只回覆 OK' }], { stream: false, maxTokens: 16 })
      if (!r.ok) return upstreamError(r, cfg)
      const j = (await r.json().catch(() => null)) as { choices?: { message?: { content?: string } }[] } | null
      const reply = j?.choices?.[0]?.message?.content
      if (typeof reply !== 'string') return jsonRes({ error: 'upstream', status: 200, hint: '對方的回應不是 OpenAI 相容格式。', detail: '' }, 502)
      return jsonRes({ ok: true, ms: Date.now() - t0, reply: reply.slice(0, 80), model: cfg.model })
    } catch (e) {
      return jsonRes({ error: 'unreachable', hint: '連不到對方的服務。', detail: scrub(String(e instanceof Error ? e.message : e), cfg.apiKey) }, 502)
    }
  }

  if (path === '/api/tutor/chat') {
    if (!isJson(request)) return jsonRes({ error: '格式不正確。' }, 415)
    let b: Record<string, unknown>
    try {
      b = (await request.json()) as Record<string, unknown>
    } catch {
      return jsonRes({ error: '格式不正確。' }, 400)
    }
    const messages = cleanMessages(b.messages)
    if (typeof messages === 'string') return jsonRes({ error: messages }, 400)
    if (!burst()) return jsonRes({ error: 'rate_limited', hint: '請求太密集，請稍候再試。' }, 429)
    try {
      const r = await callUpstream(cfg, messages, { stream: true })
      if (!r.ok) return upstreamError(r, cfg)
      if (!r.body) return jsonRes({ error: 'upstream', status: 200, hint: '對方沒有回傳內容。', detail: '' }, 502)
      let total = 0
      const capped = r.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, ctrl) {
            total += chunk.byteLength
            if (total > MAX_STREAM_BYTES) ctrl.error(new Error('回覆太長'))
            else ctrl.enqueue(chunk)
          },
        }),
      )
      const json = (r.headers.get('content-type') ?? '').toLowerCase().includes('application/json')
      return new Response(capped, {
        status: 200,
        headers: {
          'content-type': json ? 'application/json; charset=utf-8' : 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          'x-accel-buffering': 'no',
          'x-content-type-options': 'nosniff',
        },
      })
    } catch (e) {
      return jsonRes({ error: 'unreachable', hint: '連不到對方的服務。', detail: scrub(String(e instanceof Error ? e.message : e), cfg.apiKey) }, 502)
    }
  }

  return jsonRes({ error: 'not found' }, 404)
}
