import Taro from '@tarojs/taro'

export type Profile = { uploadPrefix: string, freeRemaining: number, credits: number, monthlyUntil: string }
export type Table = { headers: string[], rows: string[][], confidence: number, reviewRequired: boolean }
export type Plan = 'single' | 'monthly'
type Reply<T> = (({ ok: true } & T) | { ok: false, error: string }) & { cleanupPending?: boolean }
type Order = { outTradeNo: string, mock: boolean, paymentOrder?: Record<string, unknown> }
type Confirmation = { paid: boolean, deliveryPending: boolean }
const errors: Record<string, string> = {
  INVALID_TABLE_JSON: '没能识别出完整表格，请换一张更清晰的图片。',
  RATE_LIMITED: '识别太频繁，请等一分钟再试。',
  PAYMENT_REQUIRED: '当前没有可用次数。如已付款，请恢复购买。',
  INVALID_FILE_ID: '图片路径不匹配，请重新选择图片。',
  ZHIPU_API_KEY_REQUIRED: '识别服务尚未配置，请联系管理员。',
  ZHIPU_API_ERROR: '识别服务暂时不可用，请稍后再试。',
  WECHAT_PAYMENT_CONFIG_REQUIRED: '微信支付尚未配置，请联系管理员。',
  LOGIN_FAILED: '微信登录失效，请重新进入小程序。',
  PAYMENT_MISMATCH: '微信回单与订单不匹配，请联系管理员核对。',
  PAYMENT_UNSUPPORTED: '当前微信版本或设备不支持虚拟支付。',
  PAYMENT_CANCELLED: '已取消支付。如果已扣款，请恢复购买。',
  ORDER_EXPIRED: '订单已过期。如已扣款，请联系管理员。',
  ORDER_VOID: '订单已作废。',
  ORDER_UNCERTAIN: '暂未确认到账。若已支付，请用「恢复购买」查单，切勿重复付款。'
}

export function explain(error: unknown, fallback: string) {
  return error instanceof Error ? errors[error.message] || fallback : fallback
}

async function call<T>(name: 'recognize' | 'payment', data: Record<string, string>) {
  const options = { name, data, timeout: 70000 }
  const { result } = await Taro.cloud.callFunction(options)
  if (!result || typeof result !== 'object' || typeof result.ok !== 'boolean') throw new Error('INVALID_RESPONSE')
  return result as Reply<T>
}

export async function profile() {
  const info = await call<Profile>('recognize', { action: 'profile' })
  if (!info.ok) throw new Error(info.error)
  if (!/^screenshots\/[a-f0-9]{64}\/$/.test(info.uploadPrefix)) throw new Error('INVALID_FILE_ID')
  return info
}

// Store only outstanding file IDs. An interrupted call can retry removal next launch.
const cleanupKey = (prefix: string) => 'cleanup:' + prefix
export function outstanding(prefix: string): string[] {
  const saved = Taro.getStorageSync(cleanupKey(prefix))
  return Array.isArray(saved) ? saved.filter(id => typeof id === 'string' && id.includes('/' + prefix)) : []
}

function remember(prefix: string, fileID: string, keep: boolean) {
  const ids = outstanding(prefix).filter(id => id !== fileID)
  if (keep) ids.push(fileID)
  if (ids.length) Taro.setStorageSync(cleanupKey(prefix), ids)
  else Taro.removeStorageSync(cleanupKey(prefix))
}

async function removeFile(fileID: string) {
  try {
    const { fileList } = await Taro.cloud.deleteFile({ fileList: [fileID] })
    const item = fileList?.[0]
    return item?.fileID === fileID && [0, -503003].includes(item.status)
  } catch { return false }
}

export async function retryCleanup(prefix: string) {
  for (const fileID of outstanding(prefix)) {
    if (await removeFile(fileID)) remember(prefix, fileID, false)
  }
  return outstanding(prefix).length
}

export async function recognize(path: string, prefix: string) {
  const ext = /\.(png|jpe?g|webp)$/i.exec(path)?.[1].toLowerCase() || 'jpg'
  const cloudPath = prefix + Date.now() + '-' + Math.random().toString(36).slice(2) + '.' + ext
  const { fileID } = await Taro.cloud.uploadFile({ cloudPath, filePath: path })
  let deleted = false
  try {
    remember(prefix, fileID, true)
    const response = await call<{ result: Table }>('recognize', { fileID })
    deleted = response.ok === true && !response.cleanupPending
    if (!response.ok) throw new Error(response.error)
    return response.result
  } finally {
    // Also cover rejected IDs and failed invocations before the cloud finally block ran.
    if (deleted || await removeFile(fileID)) remember(prefix, fileID, false)
  }
}

async function confirm(outTradeNo: string) {
  const data = await call<Confirmation>('payment', { action: 'query', outTradeNo })
  if (!data.ok) throw new Error(data.error)
  if (!data.paid) throw new Error('PAYMENT_NOT_CONFIRMED')
  return data
}

export async function purchase(plan: Plan) {
  const { code } = await Taro.login()
  const order = await call<Order>('payment', { action: 'create', plan, code })
  if (!order.ok) throw new Error(order.error)
  if (order.mock !== true) {
    const pay = typeof wx !== 'undefined' && wx.requestVirtualPayment
    if (!pay || order.paymentOrder?.mode !== 'short_series_goods') throw new Error('PAYMENT_UNSUPPORTED')
    await new Promise<void>((resolve, reject) => pay({
      ...order.paymentOrder, success: () => resolve(),
      fail: error => reject(new Error(/cancel/i.test(String((error as {errMsg?: string})?.errMsg))
        ? 'PAYMENT_CANCELLED' : 'ORDER_UNCERTAIN'))
    }))
  }
  try {
    const receipt = await confirm(order.outTradeNo)
    return { mock: order.mock, deliveryPending: receipt.deliveryPending }
  } catch (error) {
    if (error instanceof Error && errors[error.message]) throw error
    throw new Error('ORDER_UNCERTAIN')
  }
}

export async function recover() {
  const pending = await call<{ orders: { outTradeNo: string }[] }>('payment', { action: 'pending' })
  if (!pending.ok) throw new Error(pending.error)
  let paid = 0, uncertain = 0, delivery = 0
  async function checkOrder(order: { outTradeNo: string }) {
    try {
      const receipt = await confirm(order.outTradeNo)
      paid++
      if (receipt.deliveryPending) delivery++
    } catch (error) {
      if (!(error instanceof Error && ['ORDER_EXPIRED', 'ORDER_VOID'].includes(error.message))) uncertain++
    }
  }
  for (let i = 0; i < pending.orders.length; i += 3) {
    await Promise.all(pending.orders.slice(i, i + 3).map(checkOrder))
  }
  return { paid, uncertain, delivery, fullBatch: pending.orders.length === 20 }
}
