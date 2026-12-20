const cloud = require('wx-server-sdk')
const crypto = require('crypto')
const https = require('https')
const { planByName, verifyPaymentOrder } = require('./core')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

exports.main = async (event) => {
  const { OPENID: openid } = cloud.getWXContext()
  if (event.action === 'create') {
    try {
      const plan = planByName(event.plan); const outTradeNo = `st_${Date.now()}_${Math.random().toString(16).slice(2)}`
      const order = { outTradeNo, openid, plan: plan.name, amount: plan.price, status: 'created', expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(), createdAt: db.serverDate() }
      const response = { ok: true, outTradeNo, amount: plan.price, mock: process.env.MOCK_PAYMENT === '1', mode: process.env.MOCK_PAYMENT === '1' ? 'mock' : 'provider-ready' }
      if (!response.mock) {
        const appKey = String(process.env.WX_PAY_APP_KEY || '').trim(); const offerId = String(process.env.WX_PAY_OFFER_ID || '').trim(); const productId = String(process.env[plan.productEnv] || '').trim(); const env = Number(process.env.WX_PAY_ENV || 0)
        const sessionKey = await getSessionKey(String(event.code || ''))
        if (!appKey || !offerId || !productId || !sessionKey) throw new Error('WECHAT_PAYMENT_CONFIG_REQUIRED')
        const signData = JSON.stringify({ offerId, buyQuantity: 1, env, currencyType: 'CNY', productId, goodsPrice: plan.price, outTradeNo, attach: JSON.stringify({ plan: plan.name }) })
        response.paymentOrder = { signData, paySig: crypto.createHmac('sha256', appKey).update(`requestVirtualPayment&${signData}`).digest('hex'), signature: crypto.createHmac('sha256', sessionKey).update(signData).digest('hex'), mode: process.env.WX_VIRTUAL_PAYMENT_MODE || 'short_series_goods', env, offerId, productId, goodsPrice: plan.price, goodsCount: 1 }
        order.productId = productId; order.env = env
      }
      await db.collection('payment_orders').doc(outTradeNo).set({ data: order }); return response
    } catch (error) { return { ok: false, error: error.message } }
  }
  if (event.action === 'query') {
    const order = await db.collection('payment_orders').doc(String(event.outTradeNo || '')).get().catch(() => null)
    if (!order?.data || order.data.openid !== openid) return { ok: false, error: 'ORDER_NOT_FOUND' }
    if (order.data.expiresAt && new Date(order.data.expiresAt).getTime() <= Date.now() && order.data.status !== 'paid') return { ok: false, error: 'ORDER_EXPIRED' }
    if (order.data.status === 'paid') return { ok: true, paid: true, plan: order.data.plan, idempotent: true }
    const query = process.env.MOCK_PAYMENT === '1' ? { openid, out_trade_no: order.data.outTradeNo, amount: order.data.amount, trade_state: 'SUCCESS' } : await queryWechatOrder(order.data)
    if (!verifyPaymentOrder(order.data, { ...query, openid })) return { ok: false, error: 'PAYMENT_NOT_CONFIRMED' }
    const granted = await grantPaymentOrder(order.data, openid)
    return { ok: true, paid: true, plan: granted.plan, idempotent: granted.idempotent }
  }
  return { ok: false, error: 'INVALID_ACTION' }
}

async function grantPaymentOrder(order, openid) {
  if (typeof db.runTransaction !== 'function') throw new Error('ATOMIC_PAYMENT_UNAVAILABLE')
  return db.runTransaction(async (transaction) => {
    const orderRef = transaction.collection('payment_orders').doc(order.outTradeNo); const currentSnap = await orderRef.get(); const current = currentSnap.data || order
    if (current.openid !== openid) throw new Error('ORDER_NOT_FOUND')
    if (current.status === 'paid' || current.status === 'consumed') return { plan: current.plan, idempotent: true }
    if (current.expiresAt && new Date(current.expiresAt).getTime() <= Date.now()) throw new Error('ORDER_EXPIRED')
    const userRef = transaction.collection('users').doc(openid); const userSnap = await userRef.get().catch((error) => { if (isMissingDocument(error)) return { data: {} }; throw error }); const user = userSnap.data || {}
    const entitlement = current.plan === 'monthly' ? { ...user, monthlyUntil: new Date(Date.now() + 30 * 86400000).toISOString() } : { ...user, credits: Number(user.credits || 0) + 1 }
    await userRef.set({ data: entitlement }); await orderRef.update({ data: { status: 'paid', paidAt: db.serverDate() } })
    return { plan: current.plan, idempotent: false }
  })
}

function isMissingDocument(error) {
  const text = String(error && (error.errCode || error.message) || '').toLowerCase()
  return text.includes('not exist') || text.includes('not found') || text.includes('document_not_found')
}

async function queryWechatOrder(order) {
  const token = await getAccessToken(); const appKey = String(process.env.WX_PAY_APP_KEY || '').trim(); if (!token || !appKey) throw new Error('WECHAT_PAYMENT_CONFIG_REQUIRED')
  const payload = JSON.stringify({ openid: order.openid, env: Number(order.env || 0), order_id: order.outTradeNo }); const paySig = crypto.createHmac('sha256', appKey).update(`/xpay/query_order&${payload}`).digest('hex')
  const response = await requestJson(`https://api.weixin.qq.com/xpay/query_order?access_token=${encodeURIComponent(token)}&pay_sig=${encodeURIComponent(paySig)}`, payload); if (Number(response.errcode || 0) !== 0) throw new Error(`PAYMENT_QUERY_FAILED_${response.errcode || 'UNKNOWN'}`)
  const value = response.order || response; return { openid: order.openid, out_trade_no: value.order_id || value.out_trade_no || order.outTradeNo, amount: Number(value.paid_fee), trade_state: [2, 3, 4].includes(Number(value.status)) ? 'SUCCESS' : 'NOTPAY' }
}

function requestJson(url, body = '', method = 'POST') { return new Promise((resolve, reject) => { const headers = method === 'GET' ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }; const req = https.request(url, { method, headers }, (res) => { let raw = ''; res.setEncoding('utf8'); res.on('data', (chunk) => { raw += chunk }); res.on('end', () => { try { resolve(JSON.parse(raw || '{}')) } catch (error) { reject(error) } }) }); req.on('error', reject); if (method !== 'GET' && body) req.write(body); req.end() }) }
async function getAccessToken() { const appId = process.env.WX_APPID; const secret = process.env.WX_APP_SECRET; if (!appId || !secret) return ''; const value = await requestJson(`https://api.weixin.qq.com/cgi-bin/token?grant_type=client_credential&appid=${encodeURIComponent(appId)}&secret=${encodeURIComponent(secret)}`, '', 'GET'); return value.access_token || '' }
async function getSessionKey(code) { const appId = process.env.WX_APPID; const secret = process.env.WX_APP_SECRET; if (!appId || !secret || !code) return ''; const value = await requestJson(`https://api.weixin.qq.com/sns/jscode2session?appid=${encodeURIComponent(appId)}&secret=${encodeURIComponent(secret)}&js_code=${encodeURIComponent(code)}&grant_type=authorization_code`, '', 'GET'); return value.session_key || '' }
