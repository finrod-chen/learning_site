// node --import ./scripts/ts-resolve.mjs --test scripts/test-tutor-client.mts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readSse, deltaOf, streamChat, TutorError } from '../src/lib/tutor-client.ts'

const enc = new TextEncoder()
const stream = (chunks: (string | Uint8Array)[]) => new ReadableStream<Uint8Array>({ start(c) { for (const x of chunks) c.enqueue(typeof x === 'string' ? enc.encode(x) : x); c.close() } })
const ev = (t: string) => `data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`

test('readSse：基本、[DONE] 之後忽略', async () => {
  const seen: string[] = []
  const full = await readSse(stream([ev('你'), ev('好'), 'data: [DONE]\n\n', ev('不該出現')]), s => seen.push(s))
  assert.equal(full, '你好')
  assert.deepEqual(seen, ['你', '你好'])
})

test('readSse：分段切在一行中間、CRLF、data: 後沒空白', async () => {
  const a = ev('一二'), b = ev('三')
  const chunks = [a.slice(0, 15), a.slice(15) + b.slice(0, 7), b.slice(7).replace(/\n/g, '\r\n'), 'data:[DONE]\r\n\r\n']
  assert.equal(await readSse(stream(chunks), () => {}), '一二三')
})

test('readSse：一個中文字被切成兩個位元組區塊', async () => {
  const bytes = enc.encode(ev('碳'))
  const cut = bytes.indexOf(0xe7) + 1 // 在「碳」的第一個位元組之後切開
  assert.equal(await readSse(stream([bytes.slice(0, cut), bytes.slice(cut)]), () => {}), '碳')
})

test('readSse：最後一行沒有換行也能讀；忽略註解、event、壞 JSON、空 delta', async () => {
  const full = await readSse(stream([': ping\n', 'event: x\n', 'data: {壞掉\n', 'data: {"choices":[{"delta":{}}]}\n', 'data: {"choices":[{"delta":{"content":null}}]}\n', ev('A'), ev('B').trimEnd()]), () => {})
  assert.equal(full, 'AB')
})

test('readSse：串流中途回報錯誤會丟出例外', async () => {
  await assert.rejects(readSse(stream([ev('a'), 'data: {"error":{"message":"quota exceeded"}}\n\n']), () => {}), /quota exceeded/)
})

test('deltaOf：delta 與非串流 message 兩種格式', () => {
  assert.equal(deltaOf({ choices: [{ delta: { content: 'x' } }] }), 'x')
  assert.equal(deltaOf({ choices: [{ message: { content: 'y' } }] }), 'y')
  assert.equal(deltaOf({ choices: [] }), '')
  assert.equal(deltaOf(null), '')
  assert.throws(() => deltaOf({ error: 'boom' }), /boom/)
})

const withFetch = async (impl: (u: string, i?: any) => Promise<Response>, fn: () => Promise<void>) => {
  const real = globalThis.fetch
  globalThis.fetch = impl as any
  try { await fn() } finally { globalThis.fetch = real }
}
const sse = (chunks: string[]) => new Response(stream(chunks), { status: 200, headers: { 'content-type': 'text/event-stream' } })

test('streamChat：正常串流', async () => {
  await withFetch(async (u, i) => { assert.equal(u, '/api/tutor/chat'); assert.equal(i.redirect, 'manual'); assert.equal(JSON.parse(i.body).messages[0].content, 'hi'); return sse([ev('你'), ev('好'), 'data: [DONE]\n\n']) }, async () => {
    const seen: string[] = []
    assert.equal(await streamChat([{ role: 'user', content: 'hi' }], s => seen.push(s)), '你好')
    assert.deepEqual(seen, ['你', '你好'])
  })
})

test('streamChat：對方沒有串流、直接回 JSON 也能用', async () => {
  await withFetch(async () => new Response(JSON.stringify({ choices: [{ message: { content: '整段' } }] }), { status: 200, headers: { 'content-type': 'application/json' } }), async () => {
    assert.equal(await streamChat([{ role: 'user', content: 'hi' }], () => {}), '整段')
  })
})

test('streamChat：錯誤的各種樣子', async () => {
  const cases: [Response | (() => Promise<never>), RegExp, string][] = [
    [new Response(JSON.stringify({ error: 'not_configured' }), { status: 409 }), /還沒有設定/, 'not_configured'],
    [new Response(JSON.stringify({ error: 'upstream', status: 401, hint: 'API Token 不正確或沒有權限。', detail: 'bad' }), { status: 502 }), /Token.*bad/, 'upstream'],
    [new Response(JSON.stringify({ error: 'rate_limited' }), { status: 429 }), /密集/, 'rate_limited'],
    [new Response('<html>', { status: 500 }), /500/, 'error'],
    [sse(['data: [DONE]\n\n']), /空白/, 'empty'],
  ]
  for (const [res, re, code] of cases as [Response, RegExp, string][]) {
    await withFetch(async () => res, async () => {
      await assert.rejects(streamChat([{ role: 'user', content: 'hi' }], () => {}), (e: any) => e instanceof TutorError && re.test(e.message) && e.code === code, String(re))
    })
  }
  await withFetch(async () => { throw new TypeError('Failed to fetch') }, async () => {
    await assert.rejects(streamChat([{ role: 'user', content: 'hi' }], () => {}), (e: any) => e instanceof TutorError && e.code === 'network')
  })
  // Access 登入過期（轉址）
  await withFetch(async () => ({ type: 'opaqueredirect', ok: false, status: 0 }) as any, async () => {
    await assert.rejects(streamChat([{ role: 'user', content: 'hi' }], () => {}), (e: any) => e.code === 'auth')
  })
  // 使用者按停止：AbortError 原樣丟出，不包成 TutorError
  await withFetch(async () => { throw new DOMException('x', 'AbortError') }, async () => {
    await assert.rejects(streamChat([{ role: 'user', content: 'hi' }], () => {}), (e: any) => e.name === 'AbortError')
  })
})
