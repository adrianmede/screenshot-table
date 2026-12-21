import { useRef, useState } from 'react'
import { Button, Image, ScrollView, Text, Textarea, View } from '@tarojs/components'
import Taro, { useLoad, useShareAppMessage } from '@tarojs/taro'
import { explain, outstanding, profile, purchase, recognize, recover, retryCleanup } from '../../services'
import type { Plan, Profile, Table } from '../../services'
import { toXlsx } from '../../xlsx'
import './index.scss'

const pageSize = 10
type Edit = { row: number, column: number, value: string }

function TablePreview({ table, onChange }: { table: Table, onChange: (value: Table) => void }) {
  const [page, setPage] = useState(0)
  const [edit, setEdit] = useState<Edit | null>(null)
  const [error, setError] = useState('')
  const [opening, setOpening] = useState(false)
  const start = page * pageSize
  const pages = Math.ceil(table.rows.length / pageSize)
  const columns = Math.max(table.headers.length, ...table.rows.map(row => row.length))

  function save() {
    if (!edit) return
    const rows = [table.headers, ...table.rows]
    const values = rows[edit.row].slice()
    while (values.length <= edit.column) values.push('')
    values[edit.column] = edit.value
    rows[edit.row] = values
    onChange({ ...table, headers: rows[0], rows: rows.slice(1) })
    setEdit(null)
    setError('')
  }

  function showRow(values: string[], row: number) {
    return <View className={row === 0 ? 'tr th' : 'tr'} key={row}>
      <Text className='rowNumber'>{row || '#'}</Text>
      {Array.from({ length: columns }, (_, column) =>
        <Text className='td' key={column} onClick={() => setEdit({ row, column, value: values[column] || '' })}>
          {values[column] || '　'}
        </Text>)}
    </View>
  }

  async function download() {
    setError('')
    // Reuse one file so a new export replaces the previous private local copy.
    const filePath = Taro.env.USER_DATA_PATH + '/截图变表格.xlsx'
    try {
      const bytes = toXlsx(table)
      Taro.getFileSystemManager().writeFileSync(filePath, bytes.buffer as ArrayBuffer)
    } catch (failure) {
      setError(failure instanceof RangeError ? failure.message : '写入 Excel 失败，请检查手机存储空间。')
      return
    }
    setOpening(true)
    try {
      await Taro.openDocument({ filePath, fileType: 'xlsx', showMenu: true })
    } catch {
      setError('表格已写入本机，微信未能打开。请更新微信后重试。')
    } finally { setOpening(false) }
  }

  return <View className='card'>
    <View className='line'>
      <Text className='heading'>校对表格</Text>
      <Text className='detail'>{table.rows.length} 行 · {columns} 列</Text>
    </View>
    <Text className='hint'>点单元格修改，左右滑动查看各列。识别置信度 {Math.round(table.confidence * 100)}%</Text>
    {table.reviewRequired && <View className='warning'>置信度偏低或列数不一致，请核对原图后导出。</View>}
    <ScrollView className='sheet' scrollX>
      {showRow(table.headers, 0)}
      {table.rows.slice(start, start + pageSize).map((row, index) => showRow(row, start + index + 1))}
    </ScrollView>
    {pages > 1 && <View className='line pager'>
      <Button disabled={page === 0} onClick={() => setPage(page - 1)}>上一页</Button>
      <Text>{page + 1} / {pages}</Text>
      <Button disabled={page + 1 === pages} onClick={() => setPage(page + 1)}>下一页</Button>
    </View>}
    <Button className='primary' disabled={opening || !!edit} loading={opening} onClick={download}>导出 Excel</Button>
    {error && <Text className='warning'>{error}</Text>}
    {edit && <View className='overlay'>
      <View className='editor'>
        <Text className='heading'>{edit.row ? '第 ' + edit.row + ' 行' : '表头'} · 第 {edit.column + 1} 列</Text>
        <Textarea className='field' value={edit.value} maxlength={32767} focus autoHeight={false}
          onInput={event => setEdit({ ...edit, value: event.detail.value })} />
        <View className='pair'>
          <Button onClick={() => setEdit(null)}>取消</Button>
          <Button className='primary' onClick={save}>保存修改</Button>
        </View>
      </View>
    </View>}
  </View>
}

export default function Index() {
  const [image, setImage] = useState('')
  const [table, setTable] = useState<Table | null>(null)
  const [account, setAccount] = useState<Profile | null>(null)
  const [pending, setPending] = useState(0)
  const [notice, setNotice] = useState('')
  const [action, setAction] = useState('')
  const lock = useRef(false)
  const monthly = account && Date.parse(account.monthlyUntil) > Date.now()
  const busy = !!action

  useShareAppMessage(() => ({
    title: '截图变表格，拍照整理成可编辑 Excel', path: '/pages/index/index', imageUrl: '/assets/share.png'
  }))

  async function refresh(clean = false) {
    const next = await profile()
    setAccount(next)
    setPending(clean ? await retryCleanup(next.uploadPrefix) : outstanding(next.uploadPrefix).length)
    return next
  }

  async function run(name: string, task: () => Promise<string>, fallback: string) {
    if (lock.current) return
    lock.current = true
    setAction(name)
    setNotice('')
    try { setNotice(await task()) }
    catch (error) { setNotice(explain(error, fallback)) }
    finally {
      if (['recognize', 'single', 'monthly', 'recover'].includes(name)) {
        try { await refresh() } catch { setAccount(null) }
      }
      lock.current = false
      setAction('')
    }
  }

  const sync = () => run('sync', async () => {
    await refresh(true)
    return ''
  }, '未能读取权益，请检查网络与云环境后刷新。')

  useLoad(() => { void sync() })

  const choose = () => run('choose', async () => {
    try {
      const picked = await Taro.chooseMedia({
        count: 1, mediaType: ['image'], sizeType: ['compressed'], sourceType: ['album', 'camera']
      })
      setImage(picked.tempFiles[0].tempFilePath)
      setTable(null)
    } catch (error) {
      if (!/cancel/i.test(String((error as {errMsg?: string})?.errMsg))) throw error
    }
    return ''
  }, '选图失败，请检查相机或相册权限。')

  const scan = () => run('recognize', async () => {
    const current = await refresh()
    if (!current.credits && !current.freeRemaining && !(Date.parse(current.monthlyUntil) > Date.now())) {
      throw new Error('PAYMENT_REQUIRED')
    }
    try {
      const result = await recognize(image, current.uploadPrefix)
      setTable(result)
    } finally {
      setPending(outstanding(current.uploadPrefix).length)
    }
    return ''
  }, '未能取得识别结果，请检查网络并刷新权益后再试。')

  const buy = (plan: Plan) => run(plan, async () => {
    const receipt = await purchase(plan)
    const label = receipt.mock ? '模拟订单已确认，仅用于开发测试。' : '已确认付款，权益已到账。'
    return label + (receipt.deliveryPending ? '微信发货通知待重试，请点「恢复购买」。' : '')
  }, '支付未完成。如已扣款，请先恢复购买，切勿重复付款。')

  const restore = () => run('recover', async () => {
    const { paid, uncertain, delivery, fullBatch } = await recover()
    if (!paid && !uncertain && !fullBatch) return '没有待恢复的订单，已刷新权益。'
    return '已确认 ' + paid + ' 笔订单。' +
      (uncertain ? '还有 ' + uncertain + ' 笔未确认，如已扣款请稍后再查。' : '') +
      (delivery ? '微信发货通知仍待重试。' : '') +
      (fullBatch ? '本次查了 20 笔，可再次恢复以查询其余订单。' : '')
  }, '暂时无法查单。若已扣款，请稍后再试，切勿重复付款。')

  return <View className='page'>
    <View className='hero'>
      <Text className='title'>把图片转成 Excel</Text>
      <Text className='subtitle'>拍照或选图，识别后可逐格校对。</Text>
    </View>
    <View className='card'>
      {image && <Image className='preview' src={image} mode='aspectFit' onClick={() => Taro.previewImage({ urls: [image] })} />}
      {!image && <Button disabled={busy} className='primary' onClick={choose}>拍照或选择截图</Button>}
      {image && <View className='pair'>
        <Button disabled={busy} onClick={choose}>重新选图</Button>
        {!table && <Button className='primary' loading={action === 'recognize'} disabled={busy} onClick={scan}>
          {action === 'recognize' ? '识别中' : '开始识别'}
        </Button>}
      </View>}
      <Text className='hint'>{table ? '重新选图将清空当前表格，请先导出保存。' : '点「开始识别」后，图片会上传到微信云存储，交由智谱识别。请先遮挡敏感信息。'}</Text>
    </View>
    {notice && <View className='notice'>{notice}</View>}
    {pending > 0 && <View className='warning'>
      有 {pending} 张临时图片尚未确认删除，请联网后重试。
      <Button className='link' disabled={busy} onClick={sync}>重试删除</Button>
    </View>}
    {table && <TablePreview table={table} onChange={setTable} />}
    <View className='card'>
      <View className='line'>
        <Text className='heading'>识别权益</Text>
        <Button className='link' disabled={busy} loading={action === 'sync'} onClick={sync}>刷新</Button>
      </View>
      <Text className='balance'>{account ? '免费剩余 ' + account.freeRemaining + ' 次 · 已购剩余 ' + account.credits + ' 次' : '权益待刷新'}</Text>
      <Text className='hint'>{monthly ? '月卡有效至 ' + new Date(account.monthlyUntil).toLocaleDateString() : '免费试用 3 次，成功识别才扣次。月卡 30 天不限次。'}</Text>
      <View className='pair'>
        <Button disabled={busy} loading={action === 'single'} onClick={() => buy('single')}>单次 ¥2.90</Button>
        <Button disabled={busy} loading={action === 'monthly'} onClick={() => buy('monthly')}>{monthly ? '续月卡' : '月卡'} ¥19.90</Button>
      </View>
      <Button className='link restore' disabled={busy} loading={action === 'recover'} onClick={restore}>已付款未到账？恢复购买</Button>
    </View>
    <View className='foot'>
      <Text>识别结束后会请求删除云端临时图片。导出的文件保存在本机，下次导出会覆盖，请及时另存。</Text>
      <Button className='link' openType='share'>分享小程序</Button>
    </View>
  </View>
}
