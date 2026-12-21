const { createHmac } = require('node:crypto')

const PLANS = {
  single: { price: 290, productEnv: 'WX_PAY_SINGLE_PRODUCT_ID' },
  monthly: { price: 1990, productEnv: 'WX_PAY_MONTHLY_PRODUCT_ID' }
}

class PaymentError extends Error {}
function check(condition, code) {
  if (!condition) throw new PaymentError(code)
}

function planByName(name) {
  check(typeof name === 'string' && Object.hasOwn(PLANS, name), 'INVALID_PLAN')
  return PLANS[name]
}

function paymentContext({ OPENID: openid, APPID }, config) {
  check(typeof openid === 'string' && openid.trim(), 'LOGIN_REQUIRED')
  const mock = config.MOCK_PAYMENT === '1'
  const env = config.WX_PAY_ENV ?? '0'
  check(['0', '1'].includes(env), 'WECHAT_PAYMENT_CONFIG_REQUIRED')
  return {
    openid, appid: APPID, env: Number(env), mock,
    mode: mock ? 'mock' : 'provider-ready',
    users: mock ? 'mock_users' : env === '1' ? 'sandbox_users' : 'users'
  }
}

function provider(context, plan, config) {
  const read = key => (config[key] || '').trim()
  const appid = read('WX_APPID')
  const secret = read('WX_APP_SECRET')
  const appKey = read('WX_PAY_APP_KEY')
  const offerId = read('WX_PAY_OFFER_ID')
  const single = read(PLANS.single.productEnv)
  const monthly = read(PLANS.monthly.productEnv)
  check(appid && secret && appKey && offerId && single && monthly && single !== monthly &&
    (!context.appid || context.appid === appid), 'WECHAT_PAYMENT_CONFIG_REQUIRED')
  return { appid, secret, appKey, offerId, productId: read(plan.productEnv) }
}

const sign = (key, data) => createHmac('sha256', key).update(data).digest('hex')

async function request(path, params, body, failure) {
  try {
    const url = new URL(path, 'https://api.weixin.qq.com')
    url.search = new URLSearchParams(params)
    const response = await fetch(url, {
      method: body ? 'POST' : 'GET', body, redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: body ? { 'content-type': 'application/json' } : {}
    })
    check(response.ok, failure)
    const raw = await response.text()
    if (!raw.trim() && path === '/xpay/notify_provide_goods' && [200, 204].includes(response.status)) {
      return { errcode: 0 }
    }
    const result = JSON.parse(raw)
    check(result && (result.errcode === undefined || result.errcode === 0), failure)
    return result
  } catch {
    // Keep credentials, request URLs and provider error text out of client responses.
    throw new PaymentError(failure)
  }
}

async function paymentOrder(order, code, wx) {
  check(typeof code === 'string' && code.trim(), 'LOGIN_REQUIRED')
  const session = await request('/sns/jscode2session', {
    appid: wx.appid, secret: wx.secret, js_code: code, grant_type: 'authorization_code'
  }, undefined, 'LOGIN_FAILED')
  check(session.openid === order.openid && typeof session.session_key === 'string' && session.session_key, 'LOGIN_FAILED')
  const signData = JSON.stringify({
    offerId: wx.offerId, buyQuantity: 1, env: order.env, currencyType: 'CNY',
    productId: wx.productId, goodsPrice: order.amount, outTradeNo: order.outTradeNo,
    attach: JSON.stringify({ plan: order.plan })
  })
  return {
    mode: 'short_series_goods', signData,
    paySig: sign(wx.appKey, 'requestVirtualPayment&' + signData),
    signature: sign(session.session_key, signData)
  }
}

async function queryWechatOrder(order, wx) {
  const token = await request('/cgi-bin/stable_token', {}, JSON.stringify({
    grant_type: 'client_credential', appid: wx.appid, secret: wx.secret
  }), 'PAYMENT_QUERY_FAILED')
  const access_token = token.access_token
  check(typeof access_token === 'string' && access_token, 'PAYMENT_QUERY_FAILED')
  const path = '/xpay/query_order'
  const body = JSON.stringify({ openid: order.openid, env: order.env, order_id: order.outTradeNo })
  const value = await request(path, { access_token, pay_sig: sign(wx.appKey, path + '&' + body) }, body, 'PAYMENT_QUERY_FAILED')
  const receipt = value.order
  check(value.errcode === 0 && receipt, 'PAYMENT_QUERY_FAILED')
  // WeChat scopes the lookup by openid, but does not normally echo it. env_type is 1/2, not 0/1.
  check(receipt.order_id === order.outTradeNo && receipt.env_type === order.env + 1 &&
    [value, receipt].every(item =>
      (item.openid === undefined || item.openid === order.openid) &&
      (item.env === undefined || item.env === order.env) &&
      (item.appid === undefined || item.appid === order.appid) &&
      (item.productId === undefined || item.productId === order.productId) &&
      (item.product_id === undefined || item.product_id === order.productId)), 'PAYMENT_MISMATCH')
  if ([2, 3, 4].includes(receipt.status)) {
    check([0, 7].includes(receipt.order_type) && receipt.order_fee === order.amount &&
      receipt.paid_fee === order.amount && (receipt.refund_fee ?? 0) === 0 &&
      (receipt.left_fee === undefined || receipt.left_fee === order.amount), 'PAYMENT_MISMATCH')
  }
  return { status: receipt.status, access_token }
}

async function notifyDelivered(order, access_token) {
  const body = JSON.stringify({ order_id: order.outTradeNo, env: order.env })
  const result = await request('/xpay/notify_provide_goods', { access_token }, body, 'DELIVERY_FAILED')
  check(result.errcode === 0, 'DELIVERY_FAILED')
}

module.exports = { PaymentError, check, planByName, paymentContext, provider, paymentOrder, queryWechatOrder, notifyDelivered }
