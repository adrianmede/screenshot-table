// The mini-program runtime need not provide Buffer, TextEncoder or a ZIP library.
function utf8(value: string): Uint8Array {
  const encoded = encodeURIComponent(value)
  const bytes = new Uint8Array(encoded.length)
  let size = 0
  for (let i = 0; i < encoded.length; i++) {
    if (encoded[i] === '%') {
      bytes[size++] = parseInt(encoded.slice(i + 1, i + 3), 16)
      i += 2
    } else {
      bytes[size++] = encoded.charCodeAt(i)
    }
  }
  return bytes.subarray(0, size)
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

// ZIP method 0 (stored). The shared block from "version needed" through
// "extra field length" has the same layout in both kinds of header.
function createZip(files: Record<string, string>): Uint8Array {
  const localParts: Uint8Array[] = []
  const directory: Uint8Array[] = []
  const paths = Object.keys(files)
  let offset = 0
  let directorySize = 0
  for (const path of paths) {
    const name = utf8(path)
    const data = utf8(files[path])
    const local = new Uint8Array(30)
    const header = new DataView(local.buffer)
    header.setUint32(0, 0x04034b50, true)
    header.setUint16(4, 20, true)
    header.setUint16(6, 0x800, true) // UTF-8
    header.setUint16(12, 0x21, true) // DOS date 1980-01-01
    header.setUint32(14, crc32(data), true)
    header.setUint32(18, data.length, true)
    header.setUint32(22, data.length, true)
    header.setUint16(26, name.length, true)
    localParts.push(local, name, data)

    const central = new Uint8Array(46)
    const entry = new DataView(central.buffer)
    entry.setUint32(0, 0x02014b50, true)
    entry.setUint16(4, 20, true)
    central.set(local.subarray(4), 6)
    entry.setUint32(42, offset, true)
    directory.push(central, name)
    offset += local.length + name.length + data.length
    directorySize += central.length + name.length
  }

  const end = new Uint8Array(22)
  const footer = new DataView(end.buffer)
  footer.setUint32(0, 0x06054b50, true)
  footer.setUint16(8, paths.length, true)
  footer.setUint16(10, paths.length, true)
  footer.setUint32(12, directorySize, true)
  footer.setUint32(16, offset, true)
  const output = new Uint8Array(offset + directorySize + end.length)
  let cursor = 0
  for (const part of [...localParts, ...directory, end]) {
    output.set(part, cursor)
    cursor += part.length
  }
  return output
}

function columnName(index: number): string {
  let name = ''
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    name = String.fromCharCode(65 + (n - 1) % 26) + name
  }
  return name
}

function escapeText(value: string): string {
  return value
    .replace(/_(?=x[\da-f]{4}_)/gi, '_x005F_') // Literal Excel escape sequences
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const rels = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const packageNS = 'http://schemas.openxmlformats.org/package/2006'
const styles = `<styleSheet xmlns="${main}">
  <fonts count="2">
    <font><sz val="10"/><name val="Helvetica Neue"/></font>
    <font><b/><sz val="10"/><name val="Helvetica Neue"/></font>
  </fonts>
  <fills count="3">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFE6F4EF"/><bgColor indexed="64"/></patternFill></fill>
  </fills>
  <borders count="1"><border/></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="3">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="49" fontId="1" fillId="2" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyAlignment="1">
      <alignment horizontal="center" vertical="center" wrapText="1"/>
    </xf>
    <xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1">
      <alignment vertical="center" wrapText="1"/>
    </xf>
  </cellXfs>
  <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`

export function toXlsx(result: { headers: string[], rows: string[][] }): Uint8Array {
  if (result.rows.length >= 1048576) throw new RangeError('表格超出 Excel 行数限制')
  const widths: number[] = []
  const rows = [result.headers, ...result.rows].map((row, i) => {
    if (row.length > 16384) throw new RangeError('表格超出 Excel 列数限制')
    const cells = row.map((cell, j) => {
      // XML 1.0 disallows most control characters and unpaired UTF-16 surrogates.
      const value = String(cell ?? '').replace(/\r\n?/g, '\n')
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uD800-\uDFFF\uFFFE\uFFFF]/gu, '')
      const address = columnName(j) + (i + 1)
      if (value.length > 32767) throw new RangeError(`单元格 ${address} 超出 Excel 字数限制`)
      for (const line of value.split('\n')) {
        const width = line.replace(/[^\x00-\x7F]/gu, 'xx').length
        widths[j] = Math.max(widths[j] || 12, Math.min(48, width + (i === 0 ? 6 : 3)))
      }
      // Never infer numbers or formulas from OCR. Text format also preserves zeros on edit.
      return `<c r="${address}" t="inlineStr" s="${i === 0 ? 1 : 2}"><is><t xml:space="preserve">${escapeText(value)}</t></is></c>`
    }).join('')
    return `<row r="${i + 1}">${cells}</row>`
  }).join('')
  const cols = widths.map((width, i) =>
    `<col min="${i + 1}" max="${i + 1}" width="${width}" customWidth="1"/>`
  ).join('')
  const range = widths.length ? `A1:${columnName(widths.length - 1)}${result.rows.length + 1}` : 'A1'
  const sheet = `<worksheet xmlns="${main}">
    <dimension ref="${range}"/>
    <sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
    ${cols ? `<cols>${cols}</cols>` : ''}
    <sheetData>${rows}</sheetData>
    ${cols && result.rows.length ? `<autoFilter ref="${range}"/>` : ''}
  </worksheet>`
  return createZip({
    '[Content_Types].xml': `<Types xmlns="${packageNS}/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
      <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
      <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
      <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
      <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
    </Types>`,
    '_rels/.rels': `<Relationships xmlns="${packageNS}/relationships">
      <Relationship Id="rId1" Type="${rels}/officeDocument" Target="xl/workbook.xml"/>
      <Relationship Id="rId2" Type="${packageNS}/relationships/metadata/core-properties" Target="docProps/core.xml"/>
      <Relationship Id="rId3" Type="${rels}/extended-properties" Target="docProps/app.xml"/>
    </Relationships>`,
    'docProps/core.xml': `<cp:coreProperties xmlns:cp="${packageNS}/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">
      <dc:title>截图识别结果</dc:title>
    </cp:coreProperties>`,
    'docProps/app.xml': `<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">
      <Application>截图变表格</Application>
    </Properties>`,
    'xl/workbook.xml': `<workbook xmlns="${main}" xmlns:r="${rels}">
      <bookViews><workbookView/></bookViews>
      <sheets><sheet name="识别结果" sheetId="1" r:id="rId1"/></sheets>
    </workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${packageNS}/relationships">
      <Relationship Id="rId1" Type="${rels}/worksheet" Target="worksheets/sheet1.xml"/>
      <Relationship Id="rId2" Type="${rels}/styles" Target="styles.xml"/>
    </Relationships>`,
    'xl/styles.xml': styles,
    'xl/worksheets/sheet1.xml': sheet
  })
}
