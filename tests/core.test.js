const test = require('node:test')
const assert = require('node:assert/strict')
const { normalizeResult, parseModelJson, checkRateLimit, reserveEntitlement } = require('../cloudfunctions/recognize/core')

test('vision output keeps zeros and flags low confidence and uneven rows', () => {
  const parsed = parseModelJson('```json\n{"headers":["姓名","金额"],"rows":[["甲","0012"]],"confidence":0.7}\n```')
  assert.deepEqual(parsed.rows, [['甲', '0012']])
  assert.equal(parsed.reviewRequired, true)
  assert.equal(normalizeResult({ ...parsed, confidence: 0.9 }).reviewRequired, false)
  assert.equal(normalizeResult({ ...parsed, rows: [[0]], confidence: 1 }).reviewRequired, true)
  assert.throws(() => parseModelJson('{"headers":["A"],"rows":[[{}]]}'), /INVALID_TABLE_JSON/)
})

test('the rolling window frees capacity after one minute', () => {
  let state = {}
  for (let i = 0; i < 10; i++) {
    state = checkRateLimit(state, 1000)
    assert.equal(state.allowed, true)
  }
  assert.equal(checkRateLimit(state, 60999).allowed, false)
  assert.equal(checkRateLimit(state, 61000).allowed, true)
})

test('active monthly, free trials and paid credits are used in order', () => {
  const account = { freeUsed: 2, credits: 1, monthlyUntil: new Date(2000).toISOString() }
  assert.equal(reserveEntitlement(account, 1999).reason, 'monthly')
  const free = reserveEntitlement(account, 2000)
  assert.equal(free.reason, 'free')
  assert.equal(free.next.freeUsed, 3)
  const single = reserveEntitlement(free.next, 2000)
  assert.equal(single.reason, 'single')
  assert.equal(single.next.credits, 0)
  assert.equal(reserveEntitlement(single.next, 2000).allowed, false)
  assert.equal(reserveEntitlement(account, 2000, 2).allowed, false)
})
