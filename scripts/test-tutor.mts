// node --test scripts/test-tutor.mts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as T from '../src/lib/tutor.ts'

const TOPICS = ['甲', '乙', '丙']
const D = T.DAY
let now = 1_000_000_000_000
const ev = (res: T.Res, o: Partial<T.Evidence> = {}) => ({ kind: 'open' as T.Kind, res, un: true, review: false, ...o })
const step = (s: T.TutorState, topic: string, e: Omit<T.Evidence, 't'>, dt = 1000) => { now += dt; return T.applyToTopic(s, topic, e, now) }

test('診斷起點最多 3 級', () => {
  assert.equal(T.levelFromDiagnostic(0, 4), 0)
  assert.equal(T.levelFromDiagnostic(1, 4), 1)
  assert.equal(T.levelFromDiagnostic(2, 4), 2)
  assert.equal(T.levelFromDiagnostic(3, 4), 3)
  assert.equal(T.levelFromDiagnostic(4, 4), 3)
  assert.equal(T.levelFromDiagnostic(0, 0), 0)
})

test('診斷只在第一次生效，並留下證據', () => {
  let s = T.emptyState(TOPICS)
  s = T.applyDiagnostic(s, '甲', [true, true, true, false], now)
  assert.equal(s.topics['甲'].level, 3)
  assert.equal(s.topics['甲'].diag, true)
  assert.equal(s.topics['甲'].ev.length, 4)
  const again = T.applyDiagnostic(s, '甲', [false, false], now + 1)
  assert.equal(again, s)
})

test('升級：連續兩次答對且至少一次未被提示', () => {
  let s = T.emptyState(TOPICS)
  s = T.applyDiagnostic(s, '甲', [false, false, false, false], now) // 0 級
  let r = step(s, '甲', ev('c', { un: false })); assert.equal(r.state.topics['甲'].level, 0); assert.equal(r.change, null)
  r = step(r.state, '甲', ev('c', { un: false })); assert.equal(r.state.topics['甲'].level, 0, '兩次都被提示 → 不升級')
  r = step(r.state, '甲', ev('c', { un: true })); assert.equal(r.state.topics['甲'].level, 1); assert.deepEqual(r.change, { from: 0, to: 1 })
  assert.equal(r.state.topics['甲'].n, 0)
})

test('部分正確或答錯會打斷連續答對', () => {
  let s = T.applyDiagnostic(T.emptyState(TOPICS), '甲', [true, true, false, false], now) // 2 級
  let r = step(s, '甲', ev('c'))
  r = step(r.state, '甲', ev('p'))
  r = step(r.state, '甲', ev('c'))
  assert.equal(r.state.topics['甲'].level, 2)
  r = step(r.state, '甲', ev('c'))
  assert.equal(r.state.topics['甲'].level, 3)
})

test('複習答錯（未被提示）降一級；一般答錯不降', () => {
  let s = T.applyDiagnostic(T.emptyState(TOPICS), '甲', [true, true, true, false], now) // 3 級
  let r = step(s, '甲', ev('w'))
  assert.equal(r.state.topics['甲'].level, 3)
  r = step(r.state, '甲', ev('w', { review: true, un: false }))
  assert.equal(r.state.topics['甲'].level, 3, '被提示過的複習不降')
  r = step(r.state, '甲', ev('w', { review: true }))
  assert.equal(r.state.topics['甲'].level, 2)
  assert.deepEqual(r.change, { from: 3, to: 2 })
  // 0 級不會變負
  let z = T.applyDiagnostic(T.emptyState(TOPICS), '乙', [false, false, false, false], now)
  z = step(z, '乙', ev('w', { review: true })).state
  assert.equal(z.topics['乙'].level, 0)
})

test('3 → 4 不能只靠選擇題：兩題選擇題猜中不會升級，要有開放式答對', () => {
  let s = T.emptyState(TOPICS)
  s = { ...s, topics: { ...s.topics, 甲: { ...T.emptyTopic(), level: 3, diag: true } } }
  let r = step(s, '甲', ev('c', { kind: 'mcq' })); r = step(r.state, '甲', ev('c', { kind: 'mcq' }))
  assert.equal(r.state.topics['甲'].level, 3)
  r = step(r.state, '甲', ev('c', { kind: 'open' }))
  assert.equal(r.state.topics['甲'].level, 4, '選擇題 + 開放題連續答對 → 升級')
  // 3 級以下仍可用選擇題升級
  let low = { ...T.emptyState(TOPICS), topics: { ...T.emptyState(TOPICS).topics, 乙: { ...T.emptyTopic(), level: 1, diag: true } } }
  let q = step(low, '乙', ev('c', { kind: 'mcq' })); q = step(q.state, '乙', ev('c', { kind: 'mcq' }))
  assert.equal(q.state.topics['乙'].level, 2)
})

test('4 → 5 要答對邊界題（未被提示）並教會別人', () => {
  let s = T.emptyState(TOPICS)
  s = { ...s, topics: { ...s.topics, 甲: { ...T.emptyTopic(), level: 4, diag: true } } }
  let r = step(s, '甲', ev('c', { kind: 'open' })); r = step(r.state, '甲', ev('c', { kind: 'open' }))
  assert.equal(r.state.topics['甲'].level, 4, '一般題答對不能升到 5')
  r = step(r.state, '甲', ev('c', { kind: 'edge', un: false }))
  r = step(r.state, '甲', ev('c', { kind: 'teach' }))
  assert.equal(r.state.topics['甲'].level, 4, '邊界題被提示過 → 不算')
  r = step(r.state, '甲', ev('c', { kind: 'edge', un: true }))
  assert.equal(r.state.topics['甲'].level, 5)
  r = step(r.state, '甲', ev('c')); r = step(r.state, '甲', ev('c'))
  assert.equal(r.state.topics['甲'].level, 5, '不會超過 5')
})

test('只缺教學這一項時不會升到 5', () => {
  let s = T.emptyState(TOPICS)
  s = { ...s, topics: { ...s.topics, 甲: { ...T.emptyTopic(), level: 4, diag: true } } }
  const r = step(s, '甲', ev('c', { kind: 'edge', un: true }))
  assert.equal(r.state.topics['甲'].level, 4)
})

test('證據只保留最近 30 筆，誤解最多 5 條且不重複', () => {
  let s = T.applyDiagnostic(T.emptyState(TOPICS), '甲', [false, false, false, false], now)
  for (let i = 0; i < 40; i++) s = T.applyToTopic(s, '甲', ev('p'), now += 10, `誤解${i % 7}`).state
  assert.equal(s.topics['甲'].ev.length, 30)
  assert.equal(s.topics['甲'].misc.length, 5)
  assert.equal(new Set(s.topics['甲'].misc).size, 5)
})

test('複習排程：間隔隨等級拉長', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5].map(T.dueDays), [0, 1, 1, 2, 5, 10])
  const mk = (level: number, ago: number) => ({ ...T.emptyTopic(), level, diag: true, lastAt: now - ago })
  assert.equal(T.isDue(mk(3, D * 1.5), now), false)
  assert.equal(T.isDue(mk(3, D * 2), now), true)
  assert.equal(T.isDue(mk(4, D * 4), now), false)
  assert.equal(T.isDue(mk(4, D * 5), now), true)
  assert.equal(T.isDue(mk(0, D * 99), now), false, '0 級不排複習')
  assert.equal(T.isDue({ ...mk(3, D * 9), diag: false }, now), false)
})

test('下一步建議：複習 → 最弱 → 新主題 → 最終測驗 → 完成', () => {
  let s = T.emptyState(TOPICS)
  assert.deepEqual(T.pickNext(s, TOPICS, now), { topic: '甲', why: 'start' })
  s = { ...s, topics: { 甲: { ...T.emptyTopic(), level: 2, diag: true, lastAt: now }, 乙: { ...T.emptyTopic(), level: 1, diag: true, lastAt: now }, 丙: T.emptyTopic() } }
  assert.deepEqual(T.pickNext(s, TOPICS, now), { topic: '乙', why: 'weakest' })
  s = { ...s, topics: { ...s.topics, 甲: { ...s.topics['甲'], lastAt: now - 3 * D } } }
  assert.deepEqual(T.pickNext(s, TOPICS, now), { topic: '甲', why: 'review' })
  const all = (lv: number): T.TutorState => ({ ...s, topics: Object.fromEntries(TOPICS.map(t => [t, { ...T.emptyTopic(), level: lv, diag: true, lastAt: now }])) })
  s = all(4)
  assert.deepEqual(T.pickNext(s, TOPICS, now), { topic: null, why: 'final' })
  assert.equal(T.finalReady(s, TOPICS), true)
  assert.equal(T.finalReady(all(3), TOPICS), false)
  const passed = { ...s, final: { t: now, passed: true, correct: 3, total: 3, open: 'c' as T.Res, weak: [] } }
  assert.deepEqual(T.pickNext(passed, TOPICS, now), { topic: null, why: 'done' })
})

test('最終測驗：80% 以上且整合題答對才通過；答錯的主題降級', () => {
  const s0: T.TutorState = { ...T.emptyState(TOPICS), topics: Object.fromEntries(TOPICS.map(t => [t, { ...T.emptyTopic(), level: 4, diag: true, lastAt: now - 20 * D }])) }
  const ok = T.applyFinal(s0, [{ topic: '甲', ok: true }, { topic: '乙', ok: true }, { topic: '丙', ok: true }], 'c', now)
  assert.equal(ok.final?.passed, true)
  const noOpen = T.applyFinal(s0, [{ topic: '甲', ok: true }, { topic: '乙', ok: true }, { topic: '丙', ok: true }], 'p', now)
  assert.equal(noOpen.final?.passed, false)
  const bad = T.applyFinal(s0, [{ topic: '甲', ok: true }, { topic: '乙', ok: false }, { topic: '丙', ok: true }], 'c', now)
  assert.equal(bad.final?.passed, false)
  assert.deepEqual(bad.final?.weak, ['乙'])
  assert.equal(bad.topics['乙'].level, 3)
  assert.equal(T.finalReady(bad, TOPICS), false, '降級後要回頭教學')
  assert.equal(T.applyFinal(s0, [], 'c', now).final?.passed, false)
  // 通過時，答錯的題只記錄、不降級；不會出現「已通過卻有主題掉到目標以下」
  const five = ['甲', '乙', '丙', '丁', '戊']
  const s5: T.TutorState = { ...T.emptyState(five), topics: Object.fromEntries(five.map(t => [t, { ...T.emptyTopic(), level: 4, diag: true, lastAt: now - 20 * D }])) }
  const pass5 = T.applyFinal(s5, five.map(t => ({ topic: t, ok: t !== '戊' })), 'c', now)
  assert.equal(pass5.final?.passed, true)
  assert.deepEqual(pass5.final?.weak, ['戊'])
  assert.equal(pass5.topics['戊'].level, 4)
  assert.equal(T.finalReady(pass5, five), true)
  // 通過後再答題，不會洗掉通過紀錄
  const after = T.applyToTopic(ok, '甲', ev('c'), now + 5).state
  assert.equal(after.final?.passed, true)
})

test('技能圖文字', () => {
  const s = { ...T.emptyState(TOPICS), topics: { 甲: { ...T.emptyTopic(), level: 4, diag: true }, 乙: { ...T.emptyTopic(), level: 3, diag: true }, 丙: T.emptyTopic() } }
  const m = T.renderMap(s, TOPICS, '乙')
  assert.match(m, /甲.*\[████████░░\] 4\/5 ✓ 達標/)
  assert.match(m, /乙.*\[██████░░░░\] 3\/5 ← 目前重點/)
  assert.match(m, /整體進度/)
  assert.equal(T.overall(s, TOPICS), Math.round(((4 + 3 + 0) / 12) * 100))
})

test('儲存與還原：往返一致，亂改的值會被修正', () => {
  const s = T.applyDiagnostic(T.emptyState(TOPICS), '甲', [true, true, true, true], now)
  const text = T.exportState(s, TOPICS)
  assert.match(text, /^JUSTNOTE-TUTOR-STATE v1\n\{/)
  assert.deepEqual(T.importState('前面隨便貼了一些字\n' + text + '\n後面也有字'), s)
  const bad = JSON.stringify({ v: 1, target: 99, topics: { 甲: { level: 99, n: -5, diag: 1, lastAt: 'x', ev: [{ res: 'z', kind: 'mcq' }, { res: 'c', kind: 'open', t: 5, un: 1 }], misc: ['a'.repeat(500), 3] } } })
  const r = T.importState('JUSTNOTE-TUTOR-STATE v1\n' + bad)!
  assert.equal(r.target, 5)
  assert.deepEqual([r.topics['甲'].level, r.topics['甲'].n, r.topics['甲'].ev.length, r.topics['甲'].misc.length, r.topics['甲'].misc[0].length], [5, 0, 1, 1, 120])
  assert.equal(T.importState('沒有 JSON'), null)
  assert.equal(T.importState('JUSTNOTE-TUTOR-STATE v1\n{壞掉'), null)
  assert.equal(T.importState('{"v":2,"topics":{}}'), null)
  // 字串裡含大括號
  const withBrace = JSON.stringify({ v: 1, target: 4, topics: { '甲{乙}': { level: 1, n: 0, ev: [], lastAt: 0, diag: true, misc: ['}{'] } } })
  assert.equal(T.importState(withBrace + ' 後面還有 }')!.topics['甲{乙}'].level, 1)
})

test('導師回覆標籤：解析與串流隱藏', () => {
  const full = '不完全正確。你說的 A 為什麼成立？\n[[TUTOR {"verdict":"partial","kind":"edge","hinted":true,"note":"把 A 和 B 搞混"}]]'
  const p = T.parseReply(full)
  assert.equal(p.text, '不完全正確。你說的 A 為什麼成立？')
  assert.deepEqual(p.tag, { verdict: 'p', kind: 'edge', hinted: true, note: '把 A 和 B 搞混' })
  assert.deepEqual(T.parseReply('只有文字').tag, null)
  assert.equal(T.parseReply('只有文字').text, '只有文字')
  assert.deepEqual(T.parseReply('x [[TUTOR 壞掉]]').tag, null)
  assert.equal(T.parseReply('x [[TUTOR 壞掉]]').text, 'x')
  assert.equal(T.parseReply('a [[TUTOR {"verdict":"correct"}]]').tag?.verdict, 'c')
  assert.equal(T.parseReply('a [[TUTOR {"verdict":"亂寫"}]]').tag?.verdict, 'none')
  assert.equal(T.parseReply('a [[TUTOR {"verdict":"wrong","kind":"x"}]]').tag?.kind, 'open')
  // 沒收完整的標籤（模型被截斷）也能解析出前面的文字
  assert.equal(T.parseReply('問題？ [[TUTOR {"verdict":"wro').text, '問題？')
  // 串流中途不顯示標籤的任何片段
  assert.equal(T.hideTag('你好'), '你好')
  for (const cut of ['你好 [', '你好 [[', '你好 [[T', '你好 [[TUTOR', '你好 [[TUTOR {"ver']) assert.equal(T.hideTag(cut), '你好', cut)
  assert.equal(T.hideTag('用 [1] 表示'), '用 [1] 表示')
})

test('標籤放在開頭或中間：前後的文字都保留', () => {
  const tag = '[[TUTOR {"verdict":"wrong","kind":"open","hinted":false,"note":"x"}]]'
  const head = T.parseReply(tag + '\n不太對。為什麼會這樣？')
  assert.equal(head.text, '不太對。為什麼會這樣？')
  assert.equal(head.tag?.verdict, 'w')
  const mid = T.parseReply('不太對。\n' + tag + '\n為什麼會這樣？')
  assert.equal(mid.text, '不太對。\n\n為什麼會這樣？')
  assert.equal(mid.tag?.verdict, 'w')
})

test('標籤被包在程式碼區塊裡：不留下多餘的 ```', () => {
  const tag = '[[TUTOR {"verdict":"correct","kind":"open","hinted":false,"note":""}]]'
  assert.equal(T.parseReply('答對了。\n```\n' + tag + '\n```').text, '答對了。')
  assert.equal(T.parseReply('答對了。\n```json\n' + tag + '\n```').text, '答對了。')
  assert.equal(T.parseReply('答對了。\n```\n' + tag).text, '答對了。')
  assert.equal(T.hideTag('答對了。\n```\n[[TUTOR {"ver'), '答對了。')
  // 正常的程式碼區塊不受影響
  assert.equal(T.parseReply('範例：\n```\na=1\n```\n' + tag).text, '範例：\n```\na=1\n```')
})

test('推理模型的 <think>…</think> 不顯示、也不進入判定', () => {
  const tag = '[[TUTOR {"verdict":"correct","kind":"open","hinted":false,"note":""}]]'
  const p = T.parseReply('<think>他說得對嗎？[[TUTOR {"verdict":"wrong"}]]</think>答對了。\n' + tag)
  assert.equal(p.text, '答對了。')
  assert.equal(p.tag?.verdict, 'c')
  assert.equal(T.hideTag('<think>還在想'), '')
  assert.equal(T.hideTag('<think>想完了</think>你好'), '你好')
  assert.equal(T.stripThink('a<think>b</think>c<THINK>d</THINK>e'), 'ace')
})
