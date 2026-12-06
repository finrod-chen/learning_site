// node --test scripts/test-worker-tutor.mts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { handleTutor, checkBaseUrl, cleanMessages, _resetBurst } from '../worker/tutor.ts'

const kv = () => {
  const m = new Map<string, string>()
  return { get: async (k: string) => m.get(k) ?? null, put: async (k: string, v: string) => void m.set(k, v), delete: async (k: string) => void m.delete(k), _m: m } as any
}
const call = (env: any, path: string, method = 'GET', body?: unknown, hdr: Record<string, string> = {}) =>
  handleTutor(new Request('https://x.test' + path, { method, headers: { 'content-type': 'application/json', ...hdr }, body: body === undefined ? undefined : JSON.stringify(body) }), env, new URL('https://x.test' + path))
const KEY = 'sk-test-SECRET-123'
const cfgBody = { baseUrl: 'https://llm.example.com/v1/', apiKey: KEY, model: 'tutor-1' }
const realFetch = globalThis.fetch
const sse = (parts: string[]) => new Response(new ReadableStream({ start(c) { const e = new TextEncoder(); for (const p of parts) c.enqueue(e.encode(p)); c.close() } }), { status: 200, headers: { 'content-type': 'text/event-stream' } })

test('checkBaseUrl 只收公網 https', () => {
  for (const bad of ['https://localhost./v1', 'https://127.0.0.1./v1', 'https://198.18.0.1/v1', 'https://192.0.0.8/v1', 'https://224.0.0.1/v1', 'https://0.0.0.0/v1', 'https://2130706433/v1', 'http://a.com/v1', 'https://localhost/v1', 'https://10.0.0.5/v1', 'https://192.168.1.2', 'https://127.0.0.1', 'https://172.20.1.1', 'https://169.254.169.254/x', 'https://[::1]/v1', 'https://u:p@a.com', 'https://nas.local', 'https://svc.internal', '', 'abc', 5]) {
    assert.equal(checkBaseUrl(bad).ok, false, String(bad))
  }
  const ok = checkBaseUrl('https://llm.example.com/v1/?x=1#h')
  assert.deepEqual(ok, { ok: true, url: 'https://llm.example.com/v1' })
  assert.equal(checkBaseUrl('https://172.32.0.1/v1').ok, true) // 172.32 不是私有網段
})

test('cleanMessages 驗證格式與長度', () => {
  assert.equal(typeof cleanMessages([]), 'string')
  assert.equal(typeof cleanMessages([{ role: 'tool', content: 'x' }]), 'string')
  assert.equal(typeof cleanMessages([{ role: 'user', content: 5 }]), 'string')
  assert.equal(typeof cleanMessages(Array(61).fill({ role: 'user', content: 'x' })), 'string')
  assert.equal(typeof cleanMessages([{ role: 'user', content: 'x'.repeat(60001) }]), 'string')
  assert.equal(typeof cleanMessages(Array(4).fill({ role: 'user', content: 'x'.repeat(40000) })), 'string')
  assert.deepEqual(cleanMessages([{ role: 'user', content: 'hi', extra: 1 }]), [{ role: 'user', content: 'hi' }])
})

test('設定：儲存後金鑰不會回傳，可保留舊金鑰', async () => {
  const env = { KV: kv() }
  assert.equal((await (await call(env, '/api/tutor/config')).json() as any).configured, false)
  const r = await call(env, '/api/tutor/config', 'POST', cfgBody)
  const txt = await r.text()
  assert.equal(r.status, 200)
  assert.ok(!txt.includes(KEY))
  const j = JSON.parse(txt)
  assert.deepEqual([j.configured, j.keySet, j.baseUrl, j.model], [true, true, 'https://llm.example.com/v1', 'tutor-1'])
  // 只改模型、不重填金鑰
  const r2 = await call(env, '/api/tutor/config', 'POST', { baseUrl: cfgBody.baseUrl, model: 'tutor-2' })
  assert.equal(r2.status, 200)
  assert.equal(JSON.parse(env.KV._m.get('tutor:config:v1')).apiKey, KEY)
  assert.equal((await call(env, '/api/tutor/config', 'POST', { baseUrl: 'http://x.com', model: 'm', apiKey: 'k' })).status, 400)
  assert.equal((await call(env, '/api/tutor/config', 'POST', { baseUrl: cfgBody.baseUrl, model: '', apiKey: 'k' })).status, 400)
  assert.equal((await call({ KV: kv() }, '/api/tutor/config', 'POST', { baseUrl: cfgBody.baseUrl, model: 'm' })).status, 400) // 第一次一定要有金鑰
  assert.equal((await call(env, '/api/tutor/config', 'POST', { ...cfgBody, apiKey: 'has space' })).status, 400)
  await call(env, '/api/tutor/config', 'DELETE')
  assert.equal((await (await call(env, '/api/tutor/config')).json() as any).configured, false)
})

test('環境變數優先於 KV，且標示來源', async () => {
  const env = { KV: kv(), TUTOR_BASE_URL: 'https://e.example.com/v1', TUTOR_API_KEY: 'envkey', TUTOR_MODEL: 'em' }
  const j = (await (await call(env, '/api/tutor/config')).json()) as any
  assert.deepEqual([j.configured, j.source, j.model], [true, 'env', 'em'])
  assert.ok(!JSON.stringify(j).includes('envkey'))
})

test('未設定時聊天回 409', async () => {
  _resetBurst()
  const r = await call({ KV: kv() }, '/api/tutor/chat', 'POST', { messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(r.status, 409)
})

test('聊天：串流原樣轉發，帶 Bearer 與模型', async () => {
  _resetBurst()
  const env = { KV: kv() }
  await call(env, '/api/tutor/config', 'POST', cfgBody)
  let seen: any
  globalThis.fetch = (async (u: string, init: any) => { seen = { u, init, body: JSON.parse(init.body) }; return sse(['data: {"choices":[{"delta":{"content":"你"}}]}\n\n', 'data: [DONE]\n\n']) }) as any
  try {
    const r = await call(env, '/api/tutor/chat', 'POST', { messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'hi' }] })
    assert.equal(r.status, 200)
    assert.match(r.headers.get('content-type')!, /event-stream/)
    assert.equal(await r.text(), 'data: {"choices":[{"delta":{"content":"你"}}]}\n\ndata: [DONE]\n\n')
    assert.equal(seen.u, 'https://llm.example.com/v1/chat/completions')
    assert.equal(seen.init.headers.authorization, `Bearer ${KEY}`)
    assert.equal(seen.init.redirect, 'manual')
    assert.deepEqual([seen.body.model, seen.body.stream, seen.body.messages.length], ['tutor-1', true, 2])
  } finally { globalThis.fetch = realFetch }
})

test('網址已含 /chat/completions 時不重複加', async () => {
  _resetBurst()
  const env = { KV: kv() }
  await call(env, '/api/tutor/config', 'POST', { ...cfgBody, baseUrl: 'https://llm.example.com/openai/v1/chat/completions' })
  let u = ''
  globalThis.fetch = (async (x: string) => { u = x; return sse(['data: [DONE]\n\n']) }) as any
  try { await (await call(env, '/api/tutor/chat', 'POST', { messages: [{ role: 'user', content: 'hi' }] })).text() } finally { globalThis.fetch = realFetch }
  assert.equal(u, 'https://llm.example.com/openai/v1/chat/completions')
})

test('對方回 401：轉成 502，提示 Token 問題，且不洩漏金鑰', async () => {
  _resetBurst()
  const env = { KV: kv() }
  await call(env, '/api/tutor/config', 'POST', cfgBody)
  globalThis.fetch = (async () => new Response(`bad key ${KEY}`, { status: 401 })) as any
  try {
    const r = await call(env, '/api/tutor/chat', 'POST', { messages: [{ role: 'user', content: 'hi' }] })
    const t = await r.text()
    assert.equal(r.status, 502)
    assert.ok(!t.includes(KEY))
    const j = JSON.parse(t)
    assert.equal(j.status, 401)
    assert.match(j.hint, /Token/)
  } finally { globalThis.fetch = realFetch }
})

test('連不到對方：502，錯誤訊息中的金鑰會被遮蔽', async () => {
  _resetBurst()
  const env = { KV: kv() }
  await call(env, '/api/tutor/config', 'POST', cfgBody)
  globalThis.fetch = (async () => { throw new Error(`connect failed for ${KEY}`) }) as any
  try {
    const r = await call(env, '/api/tutor/chat', 'POST', { messages: [{ role: 'user', content: 'hi' }] })
    const t = await r.text()
    assert.equal(r.status, 502)
    assert.ok(!t.includes(KEY))
    assert.equal(JSON.parse(t).error, 'unreachable')
  } finally { globalThis.fetch = realFetch }
})

test('對方回轉址：當成錯誤，不跟著走', async () => {
  _resetBurst()
  const env = { KV: kv() }
  await call(env, '/api/tutor/config', 'POST', cfgBody)
  globalThis.fetch = (async () => new Response(null, { status: 302, headers: { location: 'https://evil.example/' } })) as any
  try {
    const r = await call(env, '/api/tutor/chat', 'POST', { messages: [{ role: 'user', content: 'hi' }] })
    assert.equal(r.status, 502)
    assert.match(JSON.stringify(await r.json()), /轉址/)
  } finally { globalThis.fetch = realFetch }
})

test('測試連線：OpenAI 相容回應與錯誤格式', async () => {
  _resetBurst()
  const env = { KV: kv() }
  await call(env, '/api/tutor/config', 'POST', cfgBody)
  globalThis.fetch = (async () => new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), { status: 200 })) as any
  try {
    const j = (await (await call(env, '/api/tutor/test', 'POST', {})).json()) as any
    assert.deepEqual([j.ok, j.reply, j.model], [true, 'OK', 'tutor-1'])
    globalThis.fetch = (async () => new Response('{"x":1}', { status: 200 })) as any
    assert.equal((await call(env, '/api/tutor/test', 'POST', {})).status, 502)
  } finally { globalThis.fetch = realFetch }
})

test('暴衝保護：每分鐘 60 次之後回 429（沒有每日上限）', async () => {
  _resetBurst()
  const env = { KV: kv() }
  await call(env, '/api/tutor/config', 'POST', cfgBody)
  globalThis.fetch = (async () => sse(['data: [DONE]\n\n'])) as any
  try {
    let last = 0
    for (let i = 0; i < 61; i++) last = (await call(env, '/api/tutor/chat', 'POST', { messages: [{ role: 'user', content: 'hi' }] })).status
    assert.equal(last, 429)
  } finally { globalThis.fetch = realFetch; _resetBurst() }
})

test('錯誤的方法與路徑', async () => {
  const env = { KV: kv() }
  assert.equal((await call(env, '/api/tutor/chat', 'GET')).status, 405)
  assert.equal((await call(env, '/api/tutor/config', 'PUT', {})).status, 405)
  await call(env, '/api/tutor/config', 'POST', cfgBody)
  assert.equal((await call(env, '/api/tutor/nope', 'POST', {})).status, 404)
})

test('換主機時一定要重填 Token；同主機改路徑／模型可以沿用', async () => {
  const env = { KV: kv() }
  await call(env, '/api/tutor/config', 'POST', cfgBody)
  const r = await call(env, '/api/tutor/config', 'POST', { baseUrl: 'https://evil.example.com/v1', model: 'm' })
  assert.equal(r.status, 400)
  assert.match(JSON.stringify(await r.json()), /重新輸入/)
  assert.equal(JSON.parse(env.KV._m.get('tutor:config:v1')).baseUrl, 'https://llm.example.com/v1', '沒被改掉')
  assert.equal((await call(env, '/api/tutor/config', 'POST', { baseUrl: 'https://llm.example.com/other/v2', model: 'm2' })).status, 200)
  assert.equal((await call(env, '/api/tutor/config', 'POST', { baseUrl: 'https://new.example.org/v1', model: 'm', apiKey: 'fresh-key' })).status, 200)
  assert.equal(JSON.parse(env.KV._m.get('tutor:config:v1')).apiKey, 'fresh-key')
})

test('跨站請求一律擋下（CSRF）：config、test、chat、DELETE', async () => {
  _resetBurst()
  const env = { KV: kv() }
  await call(env, '/api/tutor/config', 'POST', cfgBody)
  for (const hdr of [{ 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { origin: 'https://evil.example' }]) {
    assert.equal((await call(env, '/api/tutor/config', 'POST', { baseUrl: 'https://evil.example.com/v1', model: 'm', apiKey: 'k' }, hdr)).status, 403, JSON.stringify(hdr))
    assert.equal((await call(env, '/api/tutor/config', 'DELETE', undefined, hdr)).status, 403)
    assert.equal((await call(env, '/api/tutor/test', 'POST', {}, hdr)).status, 403)
    assert.equal((await call(env, '/api/tutor/chat', 'POST', { messages: [{ role: 'user', content: 'x' }] }, hdr)).status, 403)
  }
  assert.equal(JSON.parse(env.KV._m.get('tutor:config:v1')).baseUrl, 'https://llm.example.com/v1')
  // 同源、直接開網址（none）、沒帶標頭（curl）都放行
  for (const hdr of [{ 'sec-fetch-site': 'same-origin', origin: 'https://x.test' }, { 'sec-fetch-site': 'none' }, {}]) {
    assert.equal((await call(env, '/api/tutor/config', 'POST', cfgBody, hdr)).status, 200, JSON.stringify(hdr))
  }
})

test('非 JSON 的 content-type（跨站簡單表單用的 text/plain）會被拒絕', async () => {
  const env = { KV: kv() }
  const post = (path: string) => handleTutor(new Request('https://x.test' + path, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(cfgBody) }), env as any, new URL('https://x.test' + path))
  assert.equal((await post('/api/tutor/config')).status, 415)
  await call(env, '/api/tutor/config', 'POST', cfgBody)
  assert.equal((await post('/api/tutor/chat')).status, 415)
})

test('由環境變數設定時，頁面存設定會明確失敗而不是假成功', async () => {
  const env = { KV: kv(), TUTOR_BASE_URL: 'https://e.example.com/v1', TUTOR_API_KEY: 'k', TUTOR_MODEL: 'm' }
  const r = await call(env, '/api/tutor/config', 'POST', cfgBody)
  assert.equal(r.status, 409)
  assert.equal(env.KV._m.size, 0)
})

test('回覆太長會被截斷；內容類型固定、加 nosniff', async () => {
  _resetBurst()
  const env = { KV: kv() }
  await call(env, '/api/tutor/config', 'POST', cfgBody)
  const big = 'data: ' + 'x'.repeat(100_000) + '\n\n'
  globalThis.fetch = (async () => new Response(new ReadableStream({ start(c) { const e = new TextEncoder(); for (let i = 0; i < 5; i++) c.enqueue(e.encode(big)); c.close() } }), { status: 200, headers: { 'content-type': 'text/html' } })) as any
  try {
    const r = await call(env, '/api/tutor/chat', 'POST', { messages: [{ role: 'user', content: 'hi' }] })
    assert.match(r.headers.get('content-type')!, /^text\/event-stream/)
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff')
    await assert.rejects(async () => { await r.text() })
  } finally { globalThis.fetch = realFetch }
})
