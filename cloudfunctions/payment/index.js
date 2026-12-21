const cloud = require('wx-server-sdk')
const { randomBytes } = require('node:crypto')
const {
  PaymentError, check, planByName, paymentContext, provider,
  paymentOrder, queryWechatOrder, notifyDelivered
} = require('./core')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database({ throwOnNotFound: false })
const orders = db.collection('payment_orders')

exports.main = async (event = {}) => {
  try {
    const context = paymentContext(cloud.getWXContext(), process.env)
    if (event.action === 'create') return await create(event, context)
    if (event.action === 'pending') return await pending(context)
    if (event.action === 'query') return await query(event.outTradeNo, context)
    throw new PaymentError('INVALID_ACTION')
  } catch (error) {
    return { ok: false, error: error instanceof PaymentError ? error.message : 'PAYMENT_SERVICE_FAILED' }
  }
}

async function create({ plan, code }, context) {
  const { openid, env, mode, mock } = context
  const product = planByName(plan)
  const outTradeNo = 'st_' + randomBytes(14).toString('hex')
  const order = {
    outTradeNo, openid, plan, amount: product.price, env, mode,
    status: 'created', needsQuery: true, lastListedAt: 0, createdAt: db.serverDate(),
    expiresAt: new Date(Date.now() + 15 * 60_000).toISOString()
  }
  const result = { ok: true, outTradeNo, amount: order.amount, mock, mode }
  if (!mock) {
    const wx = provider(context, product, process.env)
    Object.assign(order, { appid: wx.appid, offerId: wx.offerId, productId: wx.productId })
    result.paymentOrder = await paymentOrder(order, code, wx)
  }
  await orders.add({ data: { _id: outTradeNo, ...order } })
  return result
}

async function pending({ openid, mode, env }) {
  // Pre-migration orders cannot prove whether they came from the mock provider.
  await orders.where({ openid, status: 'created', mode: db.command.exists(false) })
    .update({ data: { status: 'void', needsQuery: false } })
  const filter = { openid, mode, env, needsQuery: true }
  const { data } = await orders.where(filter).orderBy('lastListedAt', 'asc').limit(20).get()
  // Rotate full batches so unconfirmed orders cannot permanently hide older payments.
  if (data.length === 20) {
    await orders.where({ ...filter, _id: db.command.in(data.map(item => item._id)) })
      .update({ data: { lastListedAt: Date.now() } })
  }
  return {
    ok: true,
    orders: data.map(({ outTradeNo, plan, status, expiresAt }) => ({ outTradeNo, plan, status, expiresAt }))
  }
}

function assertOwner(order, outTradeNo, openid) {
  check(order && order.openid === openid && order.outTradeNo === outTradeNo, 'ORDER_NOT_FOUND')
}

async function query(outTradeNo, context) {
  check(typeof outTradeNo === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(outTradeNo), 'ORDER_NOT_FOUND')
  const ref = orders.doc(outTradeNo)
  const { data: order } = await ref.get()
  assertOwner(order, outTradeNo, context.openid)
  if (!order.mode && order.status === 'created') {
    await ref.update({ data: { status: 'void', needsQuery: false } })
  }
  check(order.mode && ['created', 'expired', 'paid'].includes(order.status), 'ORDER_VOID')
  check(order.mode === context.mode && order.env === context.env, 'ORDER_NOT_FOUND')
  const product = planByName(order.plan)
  check(order.amount === product.price && Number.isFinite(Date.parse(order.expiresAt)), 'PAYMENT_MISMATCH')
  const paid = { ok: true, paid: true, plan: order.plan, idempotent: true, deliveryPending: false }
  if (order.status === 'paid' && !order.needsQuery) return paid

  let receipt
  if (context.mock) {
    receipt = { status: Date.parse(order.expiresAt) <= Date.now() ? 1 : 4 }
  } else {
    const wx = provider(context, product, process.env)
    check(order.appid === wx.appid && order.productId === wx.productId && order.offerId === wx.offerId, 'PAYMENT_MISMATCH')
    try {
      receipt = await queryWechatOrder(order, wx)
    } catch (error) {
      if (order.status === 'paid' && error.message === 'PAYMENT_QUERY_FAILED') {
        return { ...paid, deliveryPending: true }
      }
      throw error
    }
  }

  // A local timeout does not override a verified payment or close the checkout on WeChat.
  const result = await reconcile(order, receipt.status, context.users)
  if (result.error) return { ok: false, error: result.error }
  if (result.notify) {
    try {
      await notifyDelivered(order, receipt.access_token)
    } catch {
      return { ...paid, idempotent: result.idempotent, deliveryPending: true }
    }
    await ref.update({ data: { needsQuery: false, deliveredAt: db.serverDate() } })
  }
  return { ...paid, idempotent: result.idempotent, deliveryPending: Boolean(result.deliveryPending) }
}

function grant(plan, user) {
  if (plan === 'single') {
    const credits = user?.credits ?? 0
    check(Number.isSafeInteger(credits) && credits >= 0, 'INVALID_ENTITLEMENT')
    return { credits: credits + 1 }
  }
  const until = user?.monthlyUntil ? new Date(user.monthlyUntil).getTime() : 0
  check(Number.isFinite(until), 'INVALID_ENTITLEMENT')
  return { monthlyUntil: new Date(Math.max(Date.now(), until) + 30 * 86400000).toISOString() }
}

async function reconcile(order, status, users) {
  check(typeof db.runTransaction === 'function', 'ATOMIC_PAYMENT_UNAVAILABLE')
  return db.runTransaction(async transaction => {
    const ref = transaction.collection('payment_orders').doc(order.outTradeNo)
    const { data: current } = await ref.get()
    assertOwner(current, order.outTradeNo, order.openid)
    const same = ['mode', 'env', 'appid', 'offerId', 'productId', 'plan', 'amount', 'expiresAt']
    check(same.every(key => order[key] === current[key]), 'PAYMENT_MISMATCH')
    const idempotent = current.status === 'paid'
    if (idempotent && (!current.needsQuery || order.status !== 'paid')) {
      return { idempotent, deliveryPending: current.needsQuery }
    }
    check(idempotent || ['created', 'expired'].includes(current.status), 'ORDER_VOID')
    if (![2, 3, 4].includes(status)) {
      if (idempotent) return { idempotent, deliveryPending: true }
      if ([5, 6, 7, 8, 9, 10].includes(status)) {
        await ref.update({ data: { status: 'void', needsQuery: false } })
        return { error: 'ORDER_VOID' }
      }
      if ([0, 1].includes(status) && Date.parse(order.expiresAt) <= Date.now()) {
        const stillOpen = status === 1 && order.mode === 'provider-ready'
        await ref.update({ data: { status: 'expired', needsQuery: stillOpen } })
        return { error: 'ORDER_EXPIRED' }
      }
      return { error: 'PAYMENT_NOT_CONFIRMED' }
    }

    if (!idempotent) {
      const userRef = transaction.collection(users).doc(order.openid)
      const { data: user } = await userRef.get()
      const data = grant(order.plan, user)
      if (user) await userRef.update({ data })
      else await userRef.set({ data })
    }
    const notify = status !== 4
    await ref.update({ data: {
      status: 'paid', needsQuery: notify,
      ...(!idempotent && { paidAt: db.serverDate() }),
      ...(!notify && { deliveredAt: db.serverDate() })
    } })
    return { idempotent, notify }
  })
}
