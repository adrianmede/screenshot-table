import { useState } from 'react'
import { Button, Image, Text, View } from '@tarojs/components'
import Taro, { useShareAppMessage } from '@tarojs/taro'
import './index.scss'

type Row = string[]
type Result = { headers: string[], rows: Row[], confidence: number, reviewRequired: boolean }

const utf8 = (value: string) => { const encoded = encodeURIComponent(value); const bytes: number[] = []; for (let index = 0; index < encoded.length; index += 1) { if (encoded[index] === '%') { bytes.push(Number.parseInt(encoded.slice(index + 1, index + 3), 16)); index += 2 } else bytes.push(encoded.charCodeAt(index)) } return Uint8Array.from(bytes) }
const joinBytes = (parts: Uint8Array[]) => { const size = parts.reduce((sum, part) => sum + part.length, 0); const output = new Uint8Array(size); let offset = 0; parts.forEach((part) => { output.set(part, offset); offset += part.length }); return output }
const put16 = (buffer: Uint8Array, offset: number, value: number) => { buffer[offset] = value & 255; buffer[offset + 1] = (value >>> 8) & 255 }
const put32 = (buffer: Uint8Array, offset: number, value: number) => { buffer[offset] = value & 255; buffer[offset + 1] = (value >>> 8) & 255; buffer[offset + 2] = (value >>> 16) & 255; buffer[offset + 3] = (value >>> 24) & 255 }
const crc32 = (data: Uint8Array) => { let crc = 0xffffffff; for (const byte of data) { crc ^= byte; for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0) } return (crc ^ 0xffffffff) >>> 0 }
const createZip = (files: { name: string, content: string }[]) => {
  const locals: Uint8Array[] = []; const centrals: Uint8Array[] = []; let offset = 0
  files.forEach((file) => { const name = utf8(file.name); const data = utf8(file.content); const crc = crc32(data); const local = new Uint8Array(30); put32(local, 0, 0x04034b50); put16(local, 4, 20); put16(local, 6, 0x800); put16(local, 8, 0); put32(local, 14, crc); put32(local, 18, data.length); put32(local, 22, data.length); put16(local, 26, name.length); locals.push(local, name, data); const central = new Uint8Array(46); put32(central, 0, 0x02014b50); put16(central, 4, 20); put16(central, 6, 20); put16(central, 8, 0x800); put16(central, 10, 0); put32(central, 16, crc); put32(central, 20, data.length); put32(central, 24, data.length); put16(central, 28, name.length); put32(central, 42, offset); centrals.push(central, name); offset += local.length + name.length + data.length })
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0); const end = new Uint8Array(22); put32(end, 0, 0x06054b50); put16(end, 8, files.length); put16(end, 10, files.length); put32(end, 12, centralSize); put32(end, 16, offset); return joinBytes([...locals, ...centrals, end])
}
const toXlsx = (result: Result) => {
  const esc = (value: string) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
  const col = (index: number) => { let value = ''; let current = index + 1; while (current) { const remainder = (current - 1) % 26; value = String.fromCharCode(65 + remainder) + value; current = Math.floor((current - 1) / 26) } return value }
  const rows = [result.headers, ...result.rows].map((row, rowIndex) => `<row r="${rowIndex + 1}">${row.map((cell, columnIndex) => `<c r="${col(columnIndex)}${rowIndex + 1}" t="inlineStr"><is><t xml:space="preserve">${esc(cell)}</t></is></c>`).join('')}</row>`).join('')
  const sheet = `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`
  const workbook = '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="识别结果" sheetId="1" r:id="rId1"/></sheets></workbook>'
  const contentTypes = '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>'
  const rootRels = '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>'
  const workbookRels = '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'
  const core = '<?xml version="1.0" encoding="UTF-8"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>截图识别结果</dc:title></cp:coreProperties>'
  const app = '<?xml version="1.0" encoding="UTF-8"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>截图变表格</Application></Properties>'
  return createZip([{ name: '[Content_Types].xml', content: contentTypes }, { name: '_rels/.rels', content: rootRels }, { name: 'xl/workbook.xml', content: workbook }, { name: 'xl/_rels/workbook.xml.rels', content: workbookRels }, { name: 'xl/worksheets/sheet1.xml', content: sheet }, { name: 'docProps/core.xml', content: core }, { name: 'docProps/app.xml', content: app }])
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
    const filePath = `${Taro.env.USER_DATA_PATH}/截图变表格-${Date.now()}.xlsx`
    try {
      const fs = Taro.getFileSystemManager()
      fs.writeFileSync(filePath, toXlsx(result).buffer as ArrayBuffer)
      await Taro.openDocument({ filePath, fileType: 'xlsx', showMenu: true })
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
