const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { createRequire } = require('node:module')
const { compileFunction } = require('node:vm')

// Load the deployed entry with isolated SDK, environment and HTTP adapters.
const filename = require.resolve('../cloudfunctions/recognize')
const load = compileFunction(fs.readFileSync(filename, 'utf8'), ['require', 'exports', 'process', 'fetch'], { filename })
const localRequire = createRequire(filename)
const table = '{"headers":["金额"],"rows":[["12.00"]],"confidence":0.9}'
const success = () => ({ ok: true, json: async () => ({ choices: [{ message: { content: table } }] }) })

function fixture(env = {}) {
  const context = { OPENID: 'viewer', ENV: 'demo' }
  const state = { urls: [], deletes: [], requests: [], respond: success }
  let docs = {}
  let queue = Promise.resolve()
  function collection(name, snapshot) {
    return { doc(id) {
      assert.equal(id, 'viewer')
      return {
        async get() {
          if (state.readError) throw state.readError
          return { data: snapshot[name] ? { _id: id, ...structuredClone(snapshot[name]) } : null }
        },
        async set({ data }) {
          assert.notEqual(snapshot, docs, 'write outside transaction')
          if ('_id' in data) throw new Error('Cannot write _id')
          if (state.rejectWrite === name) {
            delete state.rejectWrite
            throw new Error('private database error')
          }
          snapshot[name] = structuredClone(data)
        }
      }
    } }
  }

  const db = {
    collection: (name) => collection(name, docs),
    serverDate: () => new Date(),
    runTransaction(callback) {
      // Serialize commits, rolling back all writes on exceptions.
      const work = queue.then(async () => {
        const snapshot = structuredClone(docs)
        const result = await callback({ collection: (name) => collection(name, snapshot) })
        docs = snapshot
        return result
      })
      queue = work.catch(() => {})
      return work
    }
  }
  const cloud = {
    init() {},
    getWXContext: () => context,
    database(options) {
      assert.equal(options.throwOnNotFound, false)
      return db
    },
    async getTempFileURL({ fileList: [{ fileID, maxAge }] }) {
      state.urls.push(fileID)
      assert.ok(maxAge > 0 && maxAge <= 90)
      return { fileList: [{ fileID, status: 0, tempFileURL: 'https://example.invalid/tmp', ...state.urlResult }] }
    },
    async deleteFile({ fileList: [fileID] }) {
      state.deletes.push(fileID)
      return state.remove ? state.remove(fileID) : { fileList: [{ fileID, status: 0 }] }
    }
  }
  const handler = {}
  load((name) => name === 'wx-server-sdk' ? cloud : localRequire(name), handler,
    { env: { ZHIPU_API_KEY: 'fixture', ...env } }, async (url, options) => {
      state.requests.push({ url, options })
      return state.respond()
    })
  const profile = () => handler.main({ action: 'profile' })
  const upload = (prefix, n = 0) => `cloud://demo.bucket/${prefix}1234-${n}.jpg`
  return { state, context, get docs() { return docs }, main: handler.main, profile, upload }
}

test('only the current cloud user and environment can authorize reading or deleting an upload', async () => {
  const f = fixture()
  const profile = await f.profile()
  assert.match(profile.uploadPrefix, /^screenshots\/[a-f0-9]{64}\/$/)
  assert.deepEqual(profile, { ok: true, uploadPrefix: profile.uploadPrefix, freeRemaining: 3, credits: 0, monthlyUntil: '' })
  const own = f.upload(profile.uploadPrefix)
  assert.equal((await f.main({ action: 'unknown', fileID: own })).error, 'INVALID_ACTION')
  for (const fileID of [
    own.replace('demo.', 'other.'), own.replace('screenshots/', 'unrelated/'),
    own.replace('1234-', '../'), own.replace('1234-', '%2e%2e%2f'), own + '?query', 'https://example.invalid/a.jpg'
  ]) assert.equal((await f.main({ fileID })).error, 'INVALID_FILE_ID')
  f.context.OPENID = 'other'
  assert.equal((await f.main({ fileID: own, openid: 'viewer' })).error, 'INVALID_FILE_ID')
  f.context.OPENID = ''
  assert.equal((await f.main({ fileID: own })).error, 'UNAUTHORIZED')
  assert.equal((await f.profile()).error, 'UNAUTHORIZED')
  assert.deepEqual([f.state.urls, f.state.deletes, f.state.requests], [[], [], []])
  assert.deepEqual(f.docs, {})
})

test('concurrent calls stop before the model when the three trials run out', async () => {
  const f = fixture()
  const { uploadPrefix } = await f.profile()
  const calls = Array.from({ length: 6 }, (_, n) => f.main({ fileID: f.upload(uploadPrefix, n), credits: 99 }))
  const replies = await Promise.all(calls)
  assert.equal(replies.filter((r) => r.ok && r.usage.reason === 'free' && r.result.rows[0][0] === '12.00').length, 3)
  assert.equal(replies.filter((r) => r.error === 'PAYMENT_REQUIRED').length, 3)
  assert.equal(f.state.urls.length, 3)
  assert.equal(f.state.requests.length, 3)
  assert.equal(new Set(f.state.deletes).size, 6)
  assert.equal(f.docs.users.freeUsed, 3)
  assert.equal((await f.profile()).freeRemaining, 0)
})

test('one paid credit covers one in-flight request, preserving concurrent grants and other fields', async () => {
  const f = fixture()
  f.docs.users = { freeUsed: 3, credits: 1, other: 'unchanged' }
  const { uploadPrefix } = await f.profile()
  let started, finish
  const ready = new Promise((resolve) => { started = resolve })
  f.state.respond = () => new Promise((resolve) => { finish = resolve; started() })
  const first = f.main({ fileID: f.upload(uploadPrefix) })
  await ready
  assert.equal((await f.profile()).credits, 0)
  assert.equal((await f.main({ fileID: f.upload(uploadPrefix, 1) })).error, 'PAYMENT_REQUIRED')
  f.docs.users.credits += 1
  finish(success())
  assert.deepEqual((await first).usage, { reason: 'single', remaining: 1 })
  assert.deepEqual(f.docs.users, { freeUsed: 3, credits: 1, other: 'unchanged', recognitionHolds: [] })
})

test('monthly use still enforces ten requests per minute without consuming credits or trials', async () => {
  const f = fixture()
  const user = { credits: 2, monthlyUntil: new Date(Date.now() + 86400000).toISOString() }
  f.docs.users = user
  f.docs.rate_limits = { entries: [Date.now() - 61_000] }
  const { uploadPrefix } = await f.profile()
  const replies = await Promise.all(Array.from({ length: 11 }, (_, n) => f.main({ fileID: f.upload(uploadPrefix, n) })))
  assert.equal(replies.filter((r) => r.usage?.reason === 'monthly').length, 10)
  assert.equal(replies.filter((r) => r.error === 'RATE_LIMITED').length, 1)
  assert.equal(f.state.requests.length, 10)
  assert.equal(f.state.deletes.length, 11)
  assert.deepEqual(f.docs.users, user)
})

test('failed recognition releases both free and paid capacity and still counts towards rate limits', async () => {
  for (const user of [{ freeUsed: 2 }, { freeUsed: 3, credits: 1 }]) {
    const f = fixture()
    f.docs.users = user
    const before = await f.profile()
    const run = () => f.main({ fileID: f.upload(before.uploadPrefix, f.state.deletes.length) })
    f.state.urlResult = { status: -1 }
    assert.equal((await run()).error, 'FILE_URL_FAILED')
    f.state.urlResult = { fileID: 'other' }
    assert.equal((await run()).error, 'FILE_URL_FAILED')
    delete f.state.urlResult
    f.state.respond = () => ({ ok: false })
    assert.equal((await run()).error, 'ZHIPU_API_ERROR')
    f.state.respond = () => ({ ok: true, json: async () => ({ text: '{"headers":["A"],"rows":[]}' }) })
    assert.equal((await run()).error, 'INVALID_TABLE_JSON')
    f.state.respond = () => { throw new Error('private SDK detail') }
    assert.equal((await run()).error, 'RECOGNIZE_FAILED')
    assert.deepEqual(await f.profile(), before)
    assert.equal(f.docs.rate_limits.entries.length, 5)
    assert.equal(f.state.deletes.length, 5)
    f.state.respond = success
    assert.equal((await run()).ok, true)
    assert.equal((await run()).error, 'PAYMENT_REQUIRED')
  }
})

test('deletion retries SDK errors and per-file failures, warning on unconfirmed cleanup', async () => {
  const f = fixture()
  const { uploadPrefix } = await f.profile()
  const fileID = f.upload(uploadPrefix)
  f.state.remove = (id) => {
    if (f.state.deletes.length === 1) throw new Error('transport failure')
    if (f.state.deletes.length === 2) return { fileList: [{ fileID: id, status: -1 }] }
    return { fileList: [{ fileID: id, status: -503003 }] }
  }
  const reply = await f.main({ fileID })
  assert.equal(reply.ok, true)
  assert.equal(reply.cleanupPending, undefined)
  assert.deepEqual(f.state.deletes, [fileID, fileID, fileID])
  f.state.remove = () => ({ fileList: [{ fileID: 'other', status: 0 }] })
  const second = await f.main({ fileID: f.upload(uploadPrefix, 1) })
  assert.equal(second.ok, true)
  assert.equal(second.cleanupPending, true)
  f.state.readError = new Error('collection not found')
  assert.deepEqual(await f.main({ fileID: f.upload(uploadPrefix, 2) }), {
    ok: false, error: 'RECOGNIZE_FAILED', cleanupPending: true
  })
  assert.equal(f.state.urls.length, 2)
  assert.equal(f.state.deletes.length, 9)
})

test('expired reservations recover automatically, test and production balances stay separate', async () => {
  assert.equal((await fixture({ WX_PAY_ENV: 'invalid' }).profile()).error, 'WECHAT_PAYMENT_CONFIG_REQUIRED')
  for (const [env, name] of [[{ WX_PAY_ENV: '1' }, 'sandbox_users'], [{ MOCK_PAYMENT: '1', WX_PAY_ENV: '1' }, 'mock_users']]) {
    const f = fixture(env)
    f.docs.users = { freeUsed: 3 }
    f.docs[name] = { freeUsed: 3, credits: 1, recognitionHolds: [{ id: 'old', until: Date.now() - 1 }] }
    const { uploadPrefix, credits } = await f.profile()
    assert.equal(credits, 1)
    assert.equal((await f.main({ fileID: f.upload(uploadPrefix) })).usage.reason, 'single')
    assert.equal(f.docs[name].credits, 0)
    assert.deepEqual(f.docs[name].recognitionHolds, [])
    assert.deepEqual(f.docs.users, { freeUsed: 3 })
  }
})

test('failed transaction writes neither reveal results nor spend credits', async () => {
  const f = fixture()
  f.docs.users = { freeUsed: 3, credits: 1 }
  const { uploadPrefix } = await f.profile()
  f.state.rejectWrite = 'users'
  assert.deepEqual(await f.main({ fileID: f.upload(uploadPrefix) }), { ok: false, error: 'RECOGNIZE_FAILED' })
  assert.equal(f.docs.rate_limits, undefined)
  assert.equal(f.state.urls.length, 0)
  f.state.respond = () => { f.state.rejectWrite = 'users'; return success() }
  assert.deepEqual(await f.main({ fileID: f.upload(uploadPrefix, 1) }), { ok: false, error: 'RECOGNIZE_FAILED' })
  assert.equal((await f.profile()).credits, 1)
  assert.equal(f.state.deletes.length, 2)
})
