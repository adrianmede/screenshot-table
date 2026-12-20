const test = require('node:test')
const assert = require('node:assert/strict')
const { normalizeResult, parseModelJson, checkRateLimit, entitlement, applyEntitlement, planByName, verifyPaymentOrder } = require('../src/core')

test('normalizes model table output and marks low confidence for review', () => { const result = normalizeResult({ headers: ['姓名', '金额'], rows: [['甲', '12']], confidence: 0.7 }); assert.deepEqual(result.headers, ['姓名', '金额']); assert.equal(result.reviewRequired, true) })
test('parses fenced JSON from vision model', () => { assert.equal(parseModelJson('```json\n{"headers":["A"],"rows":[["B"]],"confidence":0.9}\n```').rows[0][0], 'B') })
test('rate limit and entitlement enforce free three times', () => { let state = {}; for (let i = 0; i < 10; i += 1) { const next = checkRateLimit(state, 1000); assert.equal(next.allowed, true); state = { entries: next.entries } } assert.equal(checkRateLimit(state, 1000).allowed, false); assert.equal(entitlement({ freeUsed: 3, credits: 0 }).allowed, false); assert.equal(entitlement({ freeUsed: 2 }).remaining, 1) })
test('payment plans and server-side order verification', () => { assert.equal(planByName('single').price, 290); const order = { openid: 'u', outTradeNo: 'o', amount: 290, status: 'created' }; assert.equal(verifyPaymentOrder(order, { openid: 'u', out_trade_no: 'o', amount: 290, trade_state: 'SUCCESS' }), true); assert.equal(verifyPaymentOrder(order, { openid: 'x', out_trade_no: 'o', amount: 290, trade_state: 'SUCCESS' }), false) })
test('consumes free or paid entitlement', () => { assert.equal(applyEntitlement({ freeUsed: 1 }, 'free').freeUsed, 2); assert.equal(applyEntitlement({ credits: 1 }, 'single').credits, 0) })
