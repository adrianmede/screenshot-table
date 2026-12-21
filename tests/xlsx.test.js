const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const ts = require('typescript')

// Exercise the actual mini-program module without Node's Buffer or TextEncoder globals.
const source = fs.readFileSync(require.resolve('../src/xlsx.ts'), 'utf8')
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2019 }
})
const { toXlsx } = vm.runInNewContext(outputText + '\nexports', { exports: {} })

// Follow the ZIP directory to each stored file, checking offsets and byte lengths.
function parts(table) {
  const bytes = toXlsx(table)
  const zip = Buffer.from(bytes.buffer)
  assert.equal(bytes.byteLength, zip.length)
  const footer = zip.length - 22
  assert.equal(zip.readUInt32LE(footer), 0x06054b50)
  let cursor = zip.readUInt32LE(footer + 16)
  assert.equal(cursor + zip.readUInt32LE(footer + 12), footer)
  const entries = {}
  for (let i = 0; i < zip.readUInt16LE(footer + 10); i++) {
    assert.equal(zip.readUInt32LE(cursor), 0x02014b50)
    assert.equal(zip.readUInt16LE(cursor + 10), 0)
    const size = zip.readUInt32LE(cursor + 24)
    const length = zip.readUInt16LE(cursor + 28)
    const name = zip.toString('utf8', cursor + 46, cursor + 46 + length)
    const local = zip.readUInt32LE(cursor + 42)
    assert.equal(zip.readUInt32LE(local), 0x04034b50)
    assert.equal(zip.readUInt32LE(local + 22), size)
    const dataStart = local + 30 + length
    assert.equal(zip.toString('utf8', local + 30, dataStart), name)
    entries[name] = zip.toString('utf8', dataStart, dataStart + size)
    cursor += 46 + length
  }
  assert.equal(cursor, footer)
  return entries
}

test('exports editable OOXML cells and keeps leading zeros and formula-like text literal', () => {
  const values = ['000123', '=SUM(A1:A5)', '+86123', '-0012', '@abc', '  中文  ']
  const files = parts({ headers: ['编号', '内容', '电话', '序号', '账户', '备注'], rows: [values] })
  assert.match(files['[Content_Types].xml'], /spreadsheetml\.sheet\.main\+xml/)
  assert.match(files['_rels/.rels'], /Target="xl\/workbook.xml"/)
  assert.match(files['xl/workbook.xml'], /name="识别结果"/)
  assert.match(files['xl/_rels/workbook.xml.rels'], /Target="worksheets\/sheet1.xml"/)
  assert.match(files['xl/styles.xml'], /numFmtId="49"/)
  const sheet = files['xl/worksheets/sheet1.xml']
  assert.doesNotMatch(sheet, /<f\b|<sheetProtection/)
  assert.equal(sheet.match(/t="inlineStr"/g).length, 12)
  for (const value of values) assert.ok(sheet.includes(`<t xml:space="preserve">${value}</t>`))
})

test('escapes XML, rejects invalid code units and keeps tabs, newlines and supplementary characters', () => {
  const files = parts({ headers: ['列<&>'], rows: [['甲\u0000\u000b\u001f\ud800\ufffe\uffff\t乙\r\n😀</t><f>1</f>_x0041_']] })
  const sheet = files['xl/worksheets/sheet1.xml']
  assert.ok(sheet.includes('列&lt;&amp;&gt;'))
  assert.ok(sheet.includes('甲\t乙\n😀&lt;/t&gt;&lt;f&gt;1&lt;/f&gt;_x005F_x0041_'))
})

test('sizes Chinese columns, wraps long text and addresses columns after Z in uneven rows', () => {
  const files = parts({ headers: ['姓名', '说明'], rows: [['张三'], ['中文'.repeat(5), 'a'.repeat(100), ...Array(24).fill(''), '末列']] })
  const sheet = files['xl/worksheets/sheet1.xml']
  assert.match(sheet, /<col min="1" max="1" width="23"/)
  assert.match(sheet, /<col min="2" max="2" width="48"/)
  assert.match(files['xl/styles.xml'], /wrapText="1"/)
  assert.match(sheet, /<c r="AA3"[^>]*><is><t[^>]*>末列<\/t>/)
  assert.match(sheet, /<autoFilter ref="A1:AA3"/)
})

test('refuses cells and dimensions Excel cannot store without loss', () => {
  assert.throws(() => toXlsx({ headers: ['列'], rows: [['a'.repeat(32768)]] }), /A2/)
  assert.throws(() => toXlsx({ headers: Array(16385), rows: [] }), /列数/)
  assert.throws(() => toXlsx({ headers: ['列'], rows: Array(1048576) }), /行数/)
})
