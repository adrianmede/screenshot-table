const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const ts = require('typescript')

const filename = require.resolve('../src/services.ts')
const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2019 }
})
const load = vm.compileFunction(outputText, ['require', 'exports', 'wx'], { filename })
const prefix = 'screenshots/' + 'a'.repeat(64) + '/'
function setup() {
  const saved = new Map()
  const calls = []
  const wx = {}
  const service = {}
  const cloud = {
    async callFunction({ name, data }) {
      calls.push({ name, ...data })
      return { result: await cloud.reply(data) }
    },
    async uploadFile({ cloudPath }) {
      assert.ok(cloudPath.startsWith(prefix))
      assert.match(cloudPath.slice(prefix.length), /^\d+-[a-z0-9]+\.png$/)
      return { fileID: 'cloud://demo.bucket/' + cloudPath }
    }
  }
  const taro = {
    cloud, login: async () => ({ code: 'fresh' }),
    getStorageSync: key => saved.get(key), setStorageSync: (key, value) => saved.set(key, value),
    removeStorageSync: key => saved.delete(key)
  }
  load(() => ({ default: taro }), service, wx)
  return { service, cloud, calls, saved, wx }
}

test('upload uses the profile directory, returns the table, and retries unconfirmed deletion', async () => {
  const { service, saved, cloud, calls } = setup()
  const result = { headers: ['编号'], rows: [['001']] }
  cloud.reply = ({ action }) => action === 'profile' ? { ok: true, uploadPrefix: prefix }
    : { ok: true, result, cleanupPending: true }
  cloud.deleteFile = async ({ fileList }) => ({ fileList: [{ fileID: fileList[0], status: -1 }] })
  const info = await service.profile()
  assert.deepEqual(await service.recognize('sample.png', info.uploadPrefix), result)
  assert.deepEqual(service.outstanding(prefix), [calls[1].fileID])
  assert.deepEqual(service.outstanding('another/'), [])
  cloud.deleteFile = async ({ fileList }) => ({ fileList: [{ fileID: fileList[0], status: 0 }] })
  assert.equal(await service.retryCleanup(prefix), 0)
  assert.equal(saved.size, 0)
})

test('client removes its upload if the cloud call never starts, and preserves the original error', async () => {
  const { service, saved, cloud, calls } = setup()
  cloud.reply = () => { throw new Error('offline') }
  const removed = []
  cloud.deleteFile = async ({ fileList }) => {
    removed.push(...fileList)
    return { fileList: [{ fileID: fileList[0], status: -503003 }] }
  }
  await assert.rejects(service.recognize('example.png', prefix), /offline/)
  assert.deepEqual(removed, [calls[0].fileID])
  assert.equal(saved.size, 0)
})

test('client payment success alone never confirms a purchase, recovery queries without buying again', async () => {
  const { service, cloud, calls, wx } = setup()
  const order = { outTradeNo: 'a', mock: false, paymentOrder: { mode: 'short_series_goods', signData: 'test' } }
  let payments = 0
  wx.requestVirtualPayment = ({ mode, signData, success }) => {
    assert.equal(mode, 'short_series_goods')
    assert.equal(signData, 'test')
    payments++
    success()
  }
  cloud.reply = data => {
    if (data.action === 'create') return { ok: true, ...order }
    throw new Error('offline')
  }
  await assert.rejects(service.purchase('monthly'), /ORDER_UNCERTAIN/)
  assert.deepEqual(calls[0], { name: 'payment', action: 'create', code: 'fresh', plan: 'monthly' })
  assert.equal(calls[1].outTradeNo, 'a')
  cloud.reply = data => {
    if (data.action === 'pending') return { ok: true, orders: ['a', 'b', 'c', 'd'].map(outTradeNo => ({ outTradeNo })) }
    if (data.outTradeNo === 'b') throw new Error('offline')
    if (data.outTradeNo === 'c') return { ok: false, error: 'ORDER_VOID' }
    return { ok: true, paid: true, deliveryPending: data.outTradeNo === 'd' }
  }
  assert.deepEqual(await service.recover(), { paid: 2, uncertain: 1, delivery: 1, fullBatch: false })
  assert.equal(payments, 1)
  assert.equal(calls.filter(item => item.action === 'create').length, 1)
})

test('cancelled payment does not claim a credit or issue a query', async () => {
  const { service, cloud, wx, calls } = setup()
  cloud.reply = () => ({ ok: true, outTradeNo: 'a', mock: false, paymentOrder: { mode: 'short_series_goods' } })
  wx.requestVirtualPayment = ({ fail }) => fail({ errMsg: 'requestVirtualPayment:fail cancel' })
  await assert.rejects(service.purchase('single'), /PAYMENT_CANCELLED/)
  assert.equal(calls.length, 1)
})
