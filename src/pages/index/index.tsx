import { useState } from 'react'
import { Button, Image, Text, View } from '@tarojs/components'
import Taro, { useShareAppMessage } from '@tarojs/taro'
import './index.scss'

type Row = string[]
type Result = { headers: string[], rows: Row[], confidence: number, reviewRequired: boolean }

const toXls = (result: Result) => {
  const esc = (value: string) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  const rows = [result.headers, ...result.rows].map((row) => `<tr>${row.map((cell) => `<td>${esc(cell)}</td>`).join('')}</tr>`).join('')
  return `\ufeff<html><meta charset="utf-8"><table>${rows}</table></html>`
}

export default function Index() {
  const [imagePath, setImagePath] = useState('')
  const [result, setResult] = useState<Result | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  useShareAppMessage(() => ({ title: '截图变表格，拍照自动整理成 Excel', path: '/pages/index/index' }))

  const choose = async () => {
    const picked = await Taro.chooseImage({ count: 1, sizeType: ['compressed'], sourceType: ['album', 'camera'] })
    setImagePath(picked.tempFilePaths[0])
    setResult(null)
    setMessage('')
  }

  const recognize = async () => {
    if (!imagePath) return setMessage('请先拍照或选择截图')
    setBusy(true); setMessage('正在识别，请稍候…')
    try {
      const uploaded = await Taro.cloud.uploadFile({ cloudPath: `screenshots/${Date.now()}-${Math.random().toString(16).slice(2)}.jpg`, filePath: imagePath })
      const response = await Taro.cloud.callFunction({ name: 'recognize', data: { fileID: uploaded.fileID } })
      const data = response.result as { ok: boolean, result?: Result, error?: string }
      if (!data.ok || !data.result) throw new Error(data.error || '识别失败')
      setResult(data.result); setMessage(data.result.reviewRequired ? '已生成，黄色单元格请人工核对。' : '识别完成，可下载表格。')
      await Taro.cloud.deleteFile({ fileList: [uploaded.fileID] }).catch(() => undefined)
    } catch (error) { setMessage(error instanceof Error ? error.message : '识别失败，请稍后重试') }
    finally { setBusy(false) }
  }

  const download = async () => {
    if (!result) return
    const filePath = `${Taro.env.USER_DATA_PATH}/截图变表格-${Date.now()}.xls`
    try {
      const fs = Taro.getFileSystemManager()
      fs.writeFileSync(filePath, toXls(result), 'utf8')
      await Taro.openDocument({ filePath, fileType: 'xls', showMenu: true })
    } catch { setMessage('表格已生成，但当前微信版本不支持直接打开，请在文件管理中查看。') }
  }

  const buy = async (plan: 'single' | 'monthly') => {
    try {
      const login = await Taro.login()
      const created = await Taro.cloud.callFunction({ name: 'payment', data: { action: 'create', plan, code: login.code } })
      const order = created.result as { ok: boolean, outTradeNo?: string, mock?: boolean, paymentOrder?: Record<string, unknown>, error?: string }
      if (!order.ok || !order.outTradeNo) throw new Error(order.error || '订单创建失败')
      const requestVirtualPayment = typeof wx !== 'undefined' ? wx.requestVirtualPayment : undefined
      if (!order.mock) {
        if (!order.paymentOrder || !requestVirtualPayment) throw new Error('当前环境不支持微信虚拟支付或支付配置不完整')
        await new Promise((resolve, reject) => requestVirtualPayment({ ...(order.paymentOrder as object), success: resolve, fail: reject }))
      }
      const confirmed = await Taro.cloud.callFunction({ name: 'payment', data: { action: 'query', outTradeNo: order.outTradeNo } })
      const paid = confirmed.result as { ok: boolean, paid?: boolean, error?: string }
      if (!paid.ok || !paid.paid) throw new Error(paid.error || '支付尚未确认')
      setMessage('权益已到账，可以继续识别。')
    } catch (error) { setMessage(error instanceof Error ? error.message : '支付失败') }
  }

  return <View className='page'>
    <View className='hero'><Text className='title'>截图变表格</Text><Text className='subtitle'>拍一张表格截图，自动整理成可编辑 Excel</Text></View>
    <View className='card'><Button className='primary' onClick={choose}>拍照 / 选择截图</Button>{imagePath && <Image className='preview' src={imagePath} mode='aspectFit' />}{imagePath && <Button loading={busy} disabled={busy} onClick={recognize}>{busy ? '识别中' : '开始识别'}</Button>}</View>
    {message && <View className='notice'><Text>{message}</Text></View>}
    {result && <View className='card'><View className='resultHead'><Text>识别结果</Text><Text className='confidence'>置信度 {Math.round(result.confidence * 100)}%</Text></View><View className='table'>{[result.headers, ...result.rows].map((row, ri) => <View className={ri === 0 ? 'tr th' : `tr ${result.reviewRequired ? 'review' : ''}`} key={ri}>{row.map((cell, ci) => <Text className='td' key={ci}>{cell}</Text>)}</View>)}</View><Button className='primary' onClick={download}>下载 Excel</Button></View>}
    <View className='card'><Text>识别权益</Text><Text className='muted'>免费 3 次，用完后可购买单次或月卡。</Text><View className='payRow'><Button onClick={() => buy('single')}>单次 ¥2.9</Button><Button onClick={() => buy('monthly')}>月卡 ¥19.9</Button></View></View>
    <View className='foot'>免费试用 3 次 · 单次 ¥2.9 · 月卡 ¥19.9<br /><Text>图片识别后立即删除，不用于其他用途</Text></View>
  </View>
}
