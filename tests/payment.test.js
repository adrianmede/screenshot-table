const test = require('node:test')
const assert = require('node:assert/strict')
const { compileFunction } = require('node:vm')
const { readFileSync } = require('node:fs')
const { createRequire } = require('node:module')
const { createHmac } = require('node:crypto')

// Run the real entry point with per-test cloud state and a fake HTTPS transport.
const filename = require.resolve('../cloudfunctions/payment/index.js')
const load = compileFunction(readFileSync(filename, 'utf8'), ['exports', 'require', 'process'], { filename })
const localRequire = createRequire(filename)
const corePath = localRequire.resolve('./core')
const loadCore = compileFunction(readFileSync(corePath, 'utf8'), ['module', 'require', 'fetch'], { filename: corePath })

function database() {
  const tables = { payment_orders: {}, users: {}, sandbox_users: {}, mock_users: {} }
  const faults = {}
  function collection(name, state = tables) {
    function doc(id) {
      function write(data, update) {
        if (faults.write === name) throw new Error('private database error')
        assert.ok(!Object.hasOwn(data, '_id'))
        if (update) assert.ok(state[name][id])
        state[name][id] = { _id: id, ...(update && state[name][id]), ...data }
      }
      return {
        get() {
          if (faults.read === name) throw new Error('document store unavailable')
          return { data: structuredClone(state[name][id] ?? null) }
        },
        set: ({ data }) => write(data, false),
        update: ({ data }) => write(data, true)
      }
    }
    return {
      doc,
      add({ data: { _id, ...data } }) {
        assert.ok(!state[name][_id])
        doc(_id).set({ data })
      },
      where(filter) {
        const matches = Object.values(state[name]).filter(item => Object.entries(filter)
          .every(([field, value]) => Array.isArray(value) ? value.includes(item[field]) : item[field] === value))
        return {
          update: ({ data }) => matches.forEach(item => doc(item._id).update({ data })),
          orderBy: key => ({ limit: n => ({ get: () => ({
            data: matches.sort((a, b) => a[key] - b[key]).slice(0, n)
          }) }) })
        }
      }
    }
  }
  let queue = Promise.resolve()
  const db = {
    collection, command: { exists: () => undefined, in: ids => ids }, serverDate: () => new Date(),
    runTransaction(run) {
      const tx = queue.then(async () => {
        const draft = structuredClone(tables)
        const result = await run({ collection: name => collection(name, draft) })
        Object.assign(tables, draft)
        return result
      })
      queue = tx.catch(() => {})
      return tx
    }
  }
  return { db, tables, faults }
}

function setup() {
  const { db, tables, faults } = database()
  const env = {
    WX_APPID: 'test-app', WX_APP_SECRET: 'test-secret', WX_PAY_APP_KEY: 'test-key',
    WX_PAY_OFFER_ID: 'test-offer', WX_PAY_SINGLE_PRODUCT_ID: 'one', WX_PAY_MONTHLY_PRODUCT_ID: 'month',
    WX_PAY_ENV: '1'
  }
  const context = { OPENID: 'alice', APPID: 'test-app' }
  const cloud = {
    init() {}, getWXContext: () => context,
    database(options) { assert.equal(options.throwOnNotFound, false); return db }
  }
  const api = {}
  const replies = {
    '/sns/jscode2session': { openid: 'alice', session_key: 'test-session' },
    '/cgi-bin/stable_token': { access_token: 'test-token' },
    '/xpay/notify_provide_goods': { errcode: 0 }
  }
  const calls = []
  const core = {}
  loadCore(core, localRequire, async (url, options) => {
    const { pathname, searchParams } = new URL(url)
    calls.push({ pathname, searchParams, body: options.body })
    const reply = replies[pathname]
    if (reply === undefined) throw new Error('transport failed ' + url)
    return { ok: true, status: 200, text: () => typeof reply === 'string' ? reply : JSON.stringify(reply) }
  })
  load(api, name => {
    if (name === 'wx-server-sdk') return cloud
    if (name === './core') return core.exports
    return localRequire(name)
  }, { env })
  const create = (plan = 'single') => api.main({ action: 'create', plan, code: 'test-code' })
  const query = outTradeNo => api.main({ action: 'query', outTradeNo })
  const pending = () => api.main({ action: 'pending' })
  function receipt(order, overrides = {}) {
    replies['/xpay/query_order'] = { errcode: 0, order: {
      order_id: order.outTradeNo, env_type: Number(env.WX_PAY_ENV) + 1, order_type: 0,
      order_fee: order.amount, paid_fee: order.amount, status: 2, ...overrides
    } }
  }
  return { env, context, tables, faults, replies, calls, create, query, pending, receipt }
}

test('real create signs the exact direct-purchase payload and binds a login to its owner', async () => {
  const { create, env, replies, tables, context } = setup()
  assert.equal((await create('__proto__')).error, 'INVALID_PLAN')
  env.WX_PAY_MONTHLY_PRODUCT_ID = ' one '
  assert.equal((await create()).error, 'WECHAT_PAYMENT_CONFIG_REQUIRED')
  env.WX_PAY_MONTHLY_PRODUCT_ID = ''
  assert.equal((await create()).error, 'WECHAT_PAYMENT_CONFIG_REQUIRED')
  env.WX_PAY_MONTHLY_PRODUCT_ID = 'month'
  env.WX_PAY_ENV = '2'
  assert.equal((await create()).error, 'WECHAT_PAYMENT_CONFIG_REQUIRED')
  env.WX_PAY_ENV = '1'
  context.OPENID = ''
  assert.equal((await create()).error, 'LOGIN_REQUIRED')
  context.OPENID = 'bob'
  assert.equal((await create()).error, 'LOGIN_FAILED')
  context.OPENID = 'alice'
  assert.deepEqual(tables.payment_orders, {})
  const order = await create('monthly')
  assert.equal(order.mode, 'provider-ready')
  assert.match(order.outTradeNo, /^st_[a-f0-9]{28}$/)
  const { signData, paySig, signature, mode } = order.paymentOrder
  assert.equal(mode, 'short_series_goods')
  assert.deepEqual(JSON.parse(signData), {
    offerId: 'test-offer', buyQuantity: 1, env: 1, currencyType: 'CNY', productId: 'month',
    goodsPrice: 1990, outTradeNo: order.outTradeNo, attach: '{"plan":"monthly"}'
  })
  const hmac = (key, data) => createHmac('sha256', key).update(data).digest('hex')
  assert.equal(paySig, hmac(env.WX_PAY_APP_KEY, 'requestVirtualPayment&' + signData))
  assert.equal(signature, hmac(replies['/sns/jscode2session'].session_key, signData))
  assert.doesNotMatch(JSON.stringify([order, tables]), /test-secret|test-key|test-session/)
})

test('wrong caller, environment, receipt, refunded or mismatched product cannot grant credit', async () => {
  const { create, query, pending, receipt, context, env, tables, replies } = setup()
  const order = await create()
  context.OPENID = 'bob'
  assert.equal((await query(order.outTradeNo)).error, 'ORDER_NOT_FOUND')
  assert.deepEqual((await pending()).orders, [])
  context.OPENID = 'alice'
  env.WX_PAY_ENV = '0'
  assert.equal((await query(order.outTradeNo)).error, 'ORDER_NOT_FOUND')
  env.WX_PAY_ENV = '1'
  env.MOCK_PAYMENT = '1'
  assert.equal((await query(order.outTradeNo)).error, 'ORDER_NOT_FOUND')
  env.MOCK_PAYMENT = '0'
  for (const bad of [
    { order_id: undefined }, { order_id: 'forged' }, { openid: 'bob' }, { env_type: 1 },
    { product_id: 'month' }, { paid_fee: 1 }, { order_fee: 1990 }, { paid_fee: '290' },
    { order_type: 1 }, { left_fee: 0 }, { refund_fee: 1 }
  ]) {
    receipt(order, bad)
    assert.equal((await query(order.outTradeNo)).error, 'PAYMENT_MISMATCH')
  }
  delete replies['/xpay/query_order']
  assert.deepEqual(await query(order.outTradeNo), { ok: false, error: 'PAYMENT_QUERY_FAILED' })
  assert.equal((await pending()).orders[0].outTradeNo, order.outTradeNo)
  receipt(order, { status: 6 })
  assert.equal((await query(order.outTradeNo)).error, 'ORDER_VOID')
  assert.deepEqual((await pending()).orders, [])
  assert.deepEqual(tables.sandbox_users, {})
})

test('expired checkout accepts verified late payment once, then retries delivery independently', async () => {
  const { create, query, pending, receipt, tables, replies, calls } = setup()
  const order = await create()
  const no = order.outTradeNo
  receipt(order, { status: 1, paid_fee: 0 })
  assert.equal((await query(no)).error, 'PAYMENT_NOT_CONFIRMED')
  tables.payment_orders[no].expiresAt = new Date(0).toISOString()
  assert.equal((await pending()).orders.length, 1)
  assert.equal((await query(no)).error, 'ORDER_EXPIRED')
  assert.equal(tables.payment_orders[no].status, 'expired')
  assert.equal((await pending()).orders[0].outTradeNo, no)
  receipt(order)
  replies['/xpay/notify_provide_goods'] = { errcode: -1 }
  const first = await query(no)
  assert.deepEqual(first, { ok: true, paid: true, plan: 'single', idempotent: false, deliveryPending: true })
  assert.equal((await pending()).orders[0].status, 'paid')
  assert.equal(tables.sandbox_users.alice.credits, 1)
  delete replies['/xpay/query_order']
  assert.deepEqual(await query(no), { ...first, idempotent: true })
  const check = calls.find(call => call.pathname === '/xpay/query_order')
  assert.deepEqual(JSON.parse(check.body), { openid: 'alice', env: 1, order_id: no })
  assert.equal(check.searchParams.get('pay_sig'), createHmac('sha256', 'test-key')
    .update('/xpay/query_order&' + check.body).digest('hex'))
  replies['/xpay/notify_provide_goods'] = ''
  receipt(order, { status: 3 })
  assert.deepEqual(await query(no), { ...first, idempotent: true, deliveryPending: false })
  assert.equal((await query(no)).idempotent, true)
  const deliveries = calls.filter(call => call.pathname === '/xpay/notify_provide_goods')
  assert.equal(deliveries.length, 2)
  assert.deepEqual(JSON.parse(deliveries[0].body), { order_id: no, env: 1 })
  assert.equal(tables.sandbox_users.alice.credits, 1)
  assert.deepEqual(tables.users, {})
  assert.deepEqual((await pending()).orders, [])
})

test('an ambiguous delivery response is not acknowledged until WeChat confirms delivery', async () => {
  const { create, query, pending, receipt, replies, calls, tables } = setup()
  const order = await create()
  receipt(order)
  replies['/xpay/notify_provide_goods'] = {}
  assert.equal((await query(order.outTradeNo)).deliveryPending, true)
  assert.equal((await pending()).orders.length, 1)
  receipt(order, { status: 4 })
  const retry = await query(order.outTradeNo)
  assert.ok(retry.idempotent && !retry.deliveryPending)
  assert.equal(tables.sandbox_users.alice.credits, 1)
  assert.equal(calls.filter(c => c.pathname === '/xpay/notify_provide_goods').length, 1)
  assert.deepEqual((await pending()).orders, [])
})

test('concurrent confirmations extend existing membership once, preserving other user fields', async () => {
  const { create, query, receipt, tables, env, calls } = setup()
  env.WX_PAY_ENV = '0'
  const until = Date.now() + 24 * 3600_000
  const user = { _id: 'alice', freeUsed: 3, credits: 2, monthlyUntil: new Date(until).toISOString() }
  tables.users.alice = user
  const order = await create('monthly')
  receipt(order, { status: 4, order_type: 7 })
  const results = await Promise.all(Array.from({ length: 8 }, () => query(order.outTradeNo)))
  assert.ok(results.every(x => x.paid))
  assert.equal(results.filter(x => !x.idempotent).length, 1)
  assert.deepEqual(tables.users.alice, { ...user, monthlyUntil: new Date(until + 30 * 86400000).toISOString() })
  assert.ok(!calls.some(call => call.pathname === '/xpay/notify_provide_goods'))
})

test('database faults abort credit writes and keep the order available for retry', async () => {
  const { create, query, receipt, tables, faults, calls } = setup()
  const order = await create()
  receipt(order)
  faults.read = 'sandbox_users'
  assert.equal((await query(order.outTradeNo)).error, 'PAYMENT_SERVICE_FAILED')
  delete faults.read
  faults.write = 'payment_orders'
  assert.equal((await query(order.outTradeNo)).error, 'PAYMENT_SERVICE_FAILED')
  assert.deepEqual(tables.sandbox_users, {})
  assert.equal(tables.payment_orders[order.outTradeNo].status, 'created')
  assert.ok(!calls.some(call => call.pathname === '/xpay/notify_provide_goods'))
  delete faults.write
  assert.ok((await query(order.outTradeNo)).paid)
  assert.equal(tables.sandbox_users.alice.credits, 1)
})

test('explicit mock never calls WeChat or grants real credits, and unsigned legacy orders are void', async () => {
  const { create, query, pending, env, tables, calls } = setup()
  env.MOCK_PAYMENT = '1'
  tables.payment_orders.old = { _id: 'old', outTradeNo: 'old', openid: 'alice', status: 'created' }
  const order = await create()
  assert.equal(order.mode, 'mock')
  assert.equal((await pending()).orders.length, 1)
  assert.equal(tables.payment_orders.old.status, 'void')
  assert.equal((await query('old')).error, 'ORDER_VOID')
  assert.equal((await query(order.outTradeNo)).paid, true)
  assert.equal(tables.mock_users.alice.credits, 1)
  assert.deepEqual(tables.users, {})
  assert.deepEqual(tables.sandbox_users, {})
  delete env.MOCK_PAYMENT
  assert.equal((await query(order.outTradeNo)).error, 'ORDER_NOT_FOUND')
  assert.deepEqual(calls, [])
})

test('repeated recovery reaches every pending order even when the first batch stays unresolved', async () => {
  const { create, pending, context } = setup()
  const orders = await Promise.all(Array.from({ length: 23 }, () => create()))
  context.OPENID = 'bob'
  assert.deepEqual((await pending()).orders, [])
  context.OPENID = 'alice'
  const first = await pending()
  const second = await pending()
  assert.equal(first.orders.length, 20)
  assert.deepEqual(new Set([...first.orders, ...second.orders].map(x => x.outTradeNo)),
    new Set(orders.map(x => x.outTradeNo)))
})
