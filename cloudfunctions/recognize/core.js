const FREE_TRIALS = 3

function cells(row) {
  if (!Array.isArray(row) || row.length > 50) throw new Error('INVALID_TABLE_JSON')
  return row.map((value) => {
    if (value != null && typeof value === 'object') throw new Error('INVALID_TABLE_JSON')
    return String(value ?? '').trim()
  })
}

function normalizeResult(payload) {
  const headers = cells(payload?.headers)
  if (!headers.some(Boolean) || !Array.isArray(payload.rows) || payload.rows.length > 500) {
    throw new Error('INVALID_TABLE_JSON')
  }
  const rows = payload.rows.map(cells).filter((row) => row.some(Boolean))
  if (!rows.length) throw new Error('INVALID_TABLE_JSON')
  const value = Number(payload.confidence)
  const confidence = Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0
  const reviewRequired = confidence < 0.85 || rows.some((row) => row.length !== headers.length)
  return { headers, rows, confidence, reviewRequired }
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

// In-flight calls hold capacity. Charge completed results in order, free trials first.
function balance(user, pending = 0) {
  const freeUsed = Number(user.freeUsed ?? 0)
  const credits = Number(user.credits ?? 0)
  if (![freeUsed, credits].every((n) => Number.isSafeInteger(n) && n >= 0)) throw new Error('INVALID_BALANCE')
  const free = Math.max(0, FREE_TRIALS - freeUsed)
  return {
    freeRemaining: Math.max(0, free - pending),
    credits: Math.max(0, credits - Math.max(0, pending - free)),
    monthlyUntil: user.monthlyUntil ? new Date(user.monthlyUntil).toISOString() : ''
  }
}

function reserveEntitlement(user = {}, now = Date.now(), pending = 0) {
  const available = balance(user, pending)
  if (Date.parse(available.monthlyUntil) > now) return { allowed: true, reason: 'monthly', next: user }
  if (available.freeRemaining) return { allowed: true, reason: 'free', next: { ...user, freeUsed: Number(user.freeUsed || 0) + 1 } }
  if (available.credits) return { allowed: true, reason: 'single', next: { ...user, credits: user.credits - 1 } }
  return { allowed: false, reason: 'payment_required', next: user }
}

module.exports = { FREE_TRIALS, normalizeResult, parseModelJson, checkRateLimit, balance, reserveEntitlement }
