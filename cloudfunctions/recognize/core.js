const FREE_TRIALS = 3
const PLANS = { single: { price: 290, units: 1, productEnv: 'WX_PAY_SINGLE_PRODUCT_ID' }, monthly: { price: 1990, units: -1, productEnv: 'WX_PAY_MONTHLY_PRODUCT_ID' } }

function normalizeRows(value) {
  const rows = Array.isArray(value) ? value : []
  return rows.filter(Array.isArray).map((row) => row.map((cell) => String(cell ?? '').trim())).filter((row) => row.some(Boolean)).slice(0, 500)
}
function normalizeResult(payload) {
  const value = payload && typeof payload === 'object' ? payload : {}
  const headers = Array.isArray(value.headers) ? value.headers.map((cell) => String(cell ?? '').trim()).slice(0, 50) : []
  const rows = normalizeRows(value.rows)
  const confidence = Math.max(0, Math.min(1, Number(value.confidence || 0)))
  if (!headers.length || !rows.length) throw new Error('EMPTY_TABLE_RESULT')
  return { headers, rows, confidence, reviewRequired: confidence < 0.85 }
}
function parseModelJson(content) {
  const text = String(content || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
  try { return normalizeResult(JSON.parse(text)) } catch { throw new Error('INVALID_TABLE_JSON') }
}
function checkRateLimit(state, now = Date.now(), limit = 10, windowMs = 60_000) {
  const entries = Array.isArray(state.entries) ? state.entries.filter((item) => now - item < windowMs) : []
  if (entries.length >= limit) return { allowed: false, entries }
  entries.push(now)
  return { allowed: true, entries }
}
function entitlement(user = {}, now = Date.now()) {
  if (user.monthlyUntil && new Date(user.monthlyUntil).getTime() > now) return { allowed: true, reason: 'monthly' }
  const used = Number(user.freeUsed || 0)
  if (used < FREE_TRIALS) return { allowed: true, reason: 'free', remaining: FREE_TRIALS - used }
  const credits = Number(user.credits || 0)
  if (credits > 0) return { allowed: true, reason: 'single', remaining: credits }
  return { allowed: false, reason: 'payment_required' }
}
function planByName(plan) { if (!PLANS[plan]) throw new Error('INVALID_PLAN'); return { name: plan, ...PLANS[plan] } }
function applyEntitlement(user, reason) {
  const next = { ...user }
  if (reason === 'free') next.freeUsed = Number(next.freeUsed || 0) + 1
  if (reason === 'single') next.credits = Math.max(0, Number(next.credits || 0) - 1)
  return next
}
function reserveEntitlement(user = {}, now = Date.now()) {
  if (user.monthlyUntil && new Date(user.monthlyUntil).getTime() > now) return { allowed: true, reason: 'monthly', next: { ...user } }
  const used = Number(user.freeUsed || 0)
  if (used < FREE_TRIALS) return { allowed: true, reason: 'free', next: { ...user, freeUsed: used + 1 } }
  const credits = Number(user.credits || 0)
  if (credits > 0) return { allowed: true, reason: 'single', next: { ...user, credits: credits - 1 } }
  return { allowed: false, reason: 'payment_required', next: { ...user } }
}
function verifyPaymentOrder(order, query) {
  if (!order || !query || order.openid !== query.openid) return false
  if (order.status === 'consumed' || query.trade_state !== 'SUCCESS') return false
  return Number(order.amount) === Number(query.amount) && String(order.outTradeNo) === String(query.out_trade_no)
}
module.exports = { FREE_TRIALS, PLANS, normalizeResult, parseModelJson, checkRateLimit, entitlement, reserveEntitlement, planByName, applyEntitlement, verifyPaymentOrder }
