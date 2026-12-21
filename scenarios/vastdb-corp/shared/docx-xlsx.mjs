/**
 * Pure-Node OpenXML (.docx & .xlsx) binary archive generator (zero external dependencies).
 * Produces standard ZIP archives with valid WordprocessingML / SpreadsheetML that
 * neigong-data's parseDocument (yauzl + xlsx) parses cleanly with chapters & sheets intact.
 */
import zlib from 'node:zlib'

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    t[i] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function buildZip(entries) {
  const localParts = []
  const centralParts = []
  let offset = 0

  for (const { name, content } of entries) {
    const nameBuf = Buffer.from(name, 'utf8')
    const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8')
    const compBuf = zlib.deflateRawSync(rawBuf)
    const crc = crc32(rawBuf)

    const localHdr = Buffer.alloc(30)
    localHdr.writeUInt32LE(0x04034b50, 0)
    localHdr.writeUInt16LE(20, 4)
    localHdr.writeUInt16LE(0, 6)
    localHdr.writeUInt16LE(8, 8) // deflate
    localHdr.writeUInt16LE(0, 10)
    localHdr.writeUInt16LE(0, 12)
    localHdr.writeUInt32LE(crc, 14)
    localHdr.writeUInt32LE(compBuf.length, 18)
    localHdr.writeUInt32LE(rawBuf.length, 22)
    localHdr.writeUInt16LE(nameBuf.length, 26)
    localHdr.writeUInt16LE(0, 28)

    localParts.push(localHdr, nameBuf, compBuf)

    const centralHdr = Buffer.alloc(46)
    centralHdr.writeUInt32LE(0x02014b50, 0)
    centralHdr.writeUInt16LE(20, 4)
    centralHdr.writeUInt16LE(20, 6)
    centralHdr.writeUInt16LE(0, 8)
    centralHdr.writeUInt16LE(8, 10)
    centralHdr.writeUInt16LE(0, 12)
    centralHdr.writeUInt16LE(0, 14)
    centralHdr.writeUInt32LE(crc, 16)
    centralHdr.writeUInt32LE(compBuf.length, 20)
    centralHdr.writeUInt32LE(rawBuf.length, 24)
    centralHdr.writeUInt16LE(nameBuf.length, 28)
    centralHdr.writeUInt16LE(0, 30)
    centralHdr.writeUInt16LE(0, 32)
    centralHdr.writeUInt16LE(0, 34)
    centralHdr.writeUInt16LE(0, 36)
    centralHdr.writeUInt32LE(0, 38)
    centralHdr.writeUInt32LE(offset, 42)

    centralParts.push(centralHdr, nameBuf)
    offset += localHdr.length + nameBuf.length + compBuf.length
  }

  const centralBuf = Buffer.concat(centralParts)
  const endHdr = Buffer.alloc(22)
  endHdr.writeUInt32LE(0x06054b50, 0)
  endHdr.writeUInt16LE(0, 4)
  endHdr.writeUInt16LE(0, 6)
  endHdr.writeUInt16LE(entries.length, 8)
  endHdr.writeUInt16LE(entries.length, 10)
  endHdr.writeUInt32LE(centralBuf.length, 12)
  endHdr.writeUInt32LE(offset, 16)
  endHdr.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, centralBuf, endHdr])
}

function xmlEsc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/**
 * Build a valid multi-section .docx buffer.
 * @param {{ title: string, docNo?: string, effectiveDate?: string, sections: Array<{ heading: string, paragraphs: string[], pageBreakBefore?: boolean }> }} spec
 */
export function buildDocxBuffer(spec) {
  const parts = []
  parts.push(
    `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>${xmlEsc(spec.title)}</w:t></w:r></w:p>`,
  )
  if (spec.docNo || spec.effectiveDate) {
    parts.push(
      `<w:p><w:r><w:t>${xmlEsc(`文件编号：${spec.docNo || '-'} ｜ 生效日期：${spec.effectiveDate || '-'}`)}</w:t></w:r></w:p>`,
    )
  }
  for (const sec of spec.sections || []) {
    if (sec.pageBreakBefore) {
      parts.push(`<w:p><w:r><w:br w:type="page"/></w:r></w:p>`)
    }
    if (sec.heading) {
      parts.push(
        `<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>${xmlEsc(sec.heading)}</w:t></w:r></w:p>`,
      )
    }
    for (const para of sec.paragraphs || []) {
      parts.push(`<w:p><w:r><w:t xml:space="preserve">${xmlEsc(para)}</w:t></w:r></w:p>`)
    }
  }

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${parts.join('\n    ')}
    <w:sectPr/>
  </w:body>
</w:document>`

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`

  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`

  return buildZip([
    { name: '[Content_Types].xml', content: contentTypes },
    { name: '_rels/.rels', content: rels },
    { name: 'word/document.xml', content: documentXml },
  ])
}

function colLetter(idx) {
  let n = idx + 1
  let s = ''
  while (n > 0) {
    const r = (n - 1) % 26
    s = String.fromCharCode(65 + r) + s
    n = Math.floor((n - 1) / 26)
  }
  return s
}

/**
 * Build a valid multi-sheet .xlsx buffer.
 * @param {Array<{ name: string, rows: Array<Array<string|number>> }>} sheets
 */
export function buildXlsxBuffer(sheets) {
  const entries = []
  const overrides = [
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
  ]
  const wbSheets = []
  const wbRels = []

  sheets.forEach((sh, i) => {
    const idx = i + 1
    overrides.push(`<Override PartName="/xl/worksheets/sheet${idx}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`)
    wbSheets.push(`<sheet name="${xmlEsc(sh.name)}" sheetId="${idx}" r:id="rId${idx}"/>`)
    wbRels.push(`<Relationship Id="rId${idx}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${idx}.xml"/>`)

    const rowXml = (sh.rows || []).map((row, rIdx) => {
      const cells = row.map((val, cIdx) => {
        const ref = `${colLetter(cIdx)}${rIdx + 1}`
        if (typeof val === 'number' && Number.isFinite(val)) {
          return `<c r="${ref}"><v>${val}</v></c>`
        }
        return `<c r="${ref}" t="inlineStr"><is><t>${xmlEsc(val)}</t></is></c>`
      }).join('')
      return `<row r="${rIdx + 1}">${cells}</row>`
    }).join('\n')

    entries.push({
      name: `xl/worksheets/sheet${idx}.xml`,
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    ${rowXml}
  </sheetData>
</worksheet>`,
    })
  })

  entries.push({
    name: '[Content_Types].xml',
    content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  ${overrides.join('\n  ')}
</Types>`,
  })
  entries.push({
    name: '_rels/.rels',
    content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`,
  })
  entries.push({
    name: 'xl/workbook.xml',
    content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    ${wbSheets.join('\n    ')}
  </sheets>
</workbook>`,
  })
  entries.push({
    name: 'xl/_rels/workbook.xml.rels',
    content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${wbRels.join('\n  ')}
</Relationships>`,
  })

  return buildZip(entries)
}
