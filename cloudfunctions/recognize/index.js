const cloud = require('wx-server-sdk')
const { entitlement, applyEntitlement, checkRateLimit, parseModelJson } = require('./core')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

async function zhipuRecognize(fileUrl) {
  const key = String(process.env.ZHIPU_API_KEY || '').trim()
  if (!key) throw new Error('ZHIPU_API_KEY_REQUIRED')
  const response = await fetch('https://open.bigmodel.cn/api/paas/v4/chat/completions', { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ model: process.env.ZHIPU_VISION_MODEL || 'glm-4v-flash', temperature: 0, messages: [{ role: 'system', content: '你是表格识别器，只输出 JSON。格式为 {"headers":["列名"],"rows":[["单元格"]],"confidence":0到1}。保留原始文字和数字，不要补写不存在的内容。' }, { role: 'user', content: [{ type: 'text', text: '识别截图中的表格，返回 JSON。' }, { type: 'image_url', image_url: { url: fileUrl } }] }] }) })
  const payload = await response.json()
  if (!response.ok) throw new Error(`ZHIPU_API_ERROR_${response.status}`)
  const content = payload.choices?.[0]?.message?.content || payload.text
  return parseModelJson(content)
}

exports.main = async (event) => {
  const wxContext = cloud.getWXContext(); const openid = wxContext.OPENID
  if (!event || typeof event.fileID !== 'string' || !event.fileID) return { ok: false, error: 'FILE_REQUIRED' }
  const rateRef = db.collection('rate_limits').doc(openid)
  const rateSnap = await rateRef.get().catch(() => ({ data: {} })); const rate = checkRateLimit(rateSnap.data || {})
  if (!rate.allowed) return { ok: false, error: 'RATE_LIMITED' }
  await rateRef.set({ data: { entries: rate.entries, updatedAt: db.serverDate() } }).catch(() => undefined)
  const userRef = db.collection('users').doc(openid); const userSnap = await userRef.get().catch(() => ({ data: { freeUsed: 0, credits: 0 } })); const user = userSnap.data || {}
  const access = entitlement(user)
  if (!access.allowed) return { ok: false, error: 'PAYMENT_REQUIRED' }
  try {
    const temp = await cloud.getTempFileURL({ fileList: [event.fileID] }); const url = temp.fileList?.[0]?.tempFileURL
    if (!url) throw new Error('FILE_URL_FAILED')
    const result = await zhipuRecognize(url)
    await userRef.set({ data: applyEntitlement(user, access.reason) })
    return { ok: true, result, usage: { reason: access.reason, remaining: access.remaining } }
  } catch (error) { return { ok: false, error: error.message || 'RECOGNIZE_FAILED' } }
}
