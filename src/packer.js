import iconv from 'iconv-lite'

const MAX_OFFSET = 0xFFFFFF
const DEFAULT_AREA = 'CZ88.NET'

/**
 * 生成兼容 QQWry 客户端的 v4 数据文件。
 *
 * QQWry 的索引和两种重定向指针都只有 24 位，所有记录和字符串池必须
 * 放在文件偏移 0xFFFFFF 以内。记录在 build 阶段才生成，这样可以先排序、
 * 合并相邻网段，再决定使用直接字符串、0x01 组合重定向或 0x02 字符串重定向。
 */
class QQWryPacker {
  constructor(options = {}) {
    this.ipTree = new Map()
    this.areaMaxChars = options.areaMaxChars ?? null
  }

  insert(startIP, endIP, country, area = DEFAULT_AREA) {
    const startIPInt = this._ipToInt(startIP)
    const endIPInt = this._ipToInt(endIP)
    if (endIPInt < startIPInt) {
      throw new RangeError(`Invalid IPv4 range: ${startIP}-${endIP}`)
    }
    this.ipTree.set(startIPInt, {
      endIPInt,
      country: country == null ? '' : String(country),
      area: this._normalizeArea(area ? String(area) : DEFAULT_AREA),
    })
  }

  build() {
    const entries = this._mergeAdjacent(this._sortedEntries())
    if (entries.length === 0) {
      throw new Error('Cannot build an empty QQWry database')
    }

    const pairFrequency = new Map()
    const singletonStringFrequency = new Map()
    for (const entry of entries) {
      const key = this._pairKey(entry.country, entry.area)
      pairFrequency.set(key, (pairFrequency.get(key) || 0) + 1)
    }
    for (const entry of entries) {
      const key = this._pairKey(entry.country, entry.area)
      if (pairFrequency.get(key) === 1) {
        singletonStringFrequency.set(entry.country, (singletonStringFrequency.get(entry.country) || 0) + 1)
        singletonStringFrequency.set(entry.area, (singletonStringFrequency.get(entry.area) || 0) + 1)
      }
    }

    const plans = entries.map(entry => {
      const country = this._encode(entry.country)
      const area = this._encode(entry.area)
      const pairKey = this._pairKey(entry.country, entry.area)
      // 重复组合使用 0x01。组合块只进池一次，比 0x02 少 4 字节/记录。
      if (pairFrequency.get(pairKey) > 1) {
        return { ...entry, kind: 'pair', pairKey, country, area, length: 8 }
      }
      // 单次出现时直接内嵌总是比 0x02 加两个池指针少 8 字节。
      // 首字节为 0x01/0x02 时必须走 0x02，避免被客户端误判为重定向。
      const direct = Buffer.concat([country, Buffer.from([0]), area, Buffer.from([0])])
      const stringsAreUnique = singletonStringFrequency.get(entry.country) === 1 &&
        singletonStringFrequency.get(entry.area) === 1
      if ((direct.length <= 8 || stringsAreUnique) && country[0] !== 0x01 && country[0] !== 0x02) {
        return { ...entry, kind: 'direct', direct, length: 4 + direct.length }
      }
      return { ...entry, kind: 'strings', country, area, length: 12 }
    })

    const recordBuffers = []
    const recordOffsets = []
    let offset = 8
    for (const plan of plans) {
      recordOffsets.push(offset)
      const record = Buffer.alloc(plan.length)
      record.writeUInt32LE(plan.endIPInt, 0)
      if (plan.kind === 'direct') {
        plan.direct.copy(record, 4)
      } else if (plan.kind === 'pair') {
        record[4] = 0x01
        plan.record = record
      } else {
        record[4] = 0x02
        record[8] = 0x02
        plan.record = record
      }
      recordBuffers.push(record)
      offset += record.length
    }

    // 字符串池紧跟记录区。池中的每个块均以 NUL 结尾，符合现有客户端读取方式。
    const poolParts = []
    const pairOffsets = new Map()
    const stringOffsets = new Map()
    const suffixOffsets = new Map()
    let poolLength = 0
    const registerString = (bytes, stringOffset) => {
      const exactKey = `s:${bytes.toString('hex')}`
      if (!stringOffsets.has(exactKey)) stringOffsets.set(exactKey, stringOffset)
      // 只登记以 NUL 结尾的后缀，指针落在后缀起点仍是合法字符串。
      for (let i = 0; i < bytes.length; i++) {
        const suffixKey = bytes.subarray(i).toString('hex')
        if (!suffixOffsets.has(suffixKey)) suffixOffsets.set(suffixKey, stringOffset + i)
      }
    }
    const appendString = bytes => {
      const exactKey = `s:${bytes.toString('hex')}`
      const existing = suffixOffsets.get(bytes.toString('hex'))
      if (existing !== undefined) {
        stringOffsets.set(exactKey, existing)
        return existing
      }
      const stringOffset = offset + poolLength
      const block = Buffer.concat([bytes, Buffer.from([0])])
      poolParts.push(block)
      poolLength += block.length
      registerString(bytes, stringOffset)
      return stringOffset
    }
    for (const plan of plans) {
      if (plan.kind === 'pair' && !pairOffsets.has(plan.pairKey)) {
        const block = Buffer.concat([plan.country, Buffer.from([0]), plan.area, Buffer.from([0])])
        const pairOffset = offset + poolLength
        poolParts.push(block)
        poolLength += block.length
        pairOffsets.set(plan.pairKey, pairOffset)
        registerString(plan.country, pairOffset)
        registerString(plan.area, pairOffset + plan.country.length + 1)
      }
    }
    const singletonStrings = new Map()
    for (const plan of plans) {
      if (plan.kind === 'strings') {
        singletonStrings.set(plan.country.toString('hex'), plan.country)
        singletonStrings.set(plan.area.toString('hex'), plan.area)
      }
    }
    // 先放长字符串，短字符串若是其后缀即可直接复用，减少区域名称的重复尾部。
    const stringsByLength = [...singletonStrings.values()].sort((a, b) => b.length - a.length)
    for (const bytes of stringsByLength) appendString(bytes)

    const poolBuffer = Buffer.concat(poolParts)
    let maxPointerOffset = 0
    for (const recordOffset of recordOffsets) maxPointerOffset = Math.max(maxPointerOffset, recordOffset)
    if (poolBuffer.length > 0) maxPointerOffset = Math.max(maxPointerOffset, offset + poolBuffer.length - 1)
    if (maxPointerOffset > MAX_OFFSET) {
      const error = new Error(`QQWry 24-bit address limit exceeded: max=${maxPointerOffset}, records=${plans.reduce((size, plan) => size + plan.length, 0)}, pool=${poolBuffer.length}`)
      error.code = 'ERR_QQWRY_OFFSET_OVERFLOW'
      throw error
    }
    for (const [i, plan] of plans.entries()) {
      if (plan.kind === 'pair') {
        this._writeOffset(recordBuffers[i], 5, pairOffsets.get(plan.pairKey), 'pair redirect')
      } else if (plan.kind === 'strings') {
        this._writeOffset(recordBuffers[i], 5, stringOffsets.get(`s:${plan.country.toString('hex')}`), 'country redirect')
        this._writeOffset(recordBuffers[i], 9, stringOffsets.get(`s:${plan.area.toString('hex')}`), 'area redirect')
      }
    }

    const recordBuffer = Buffer.concat(recordBuffers)
    const firstIndex = 8 + recordBuffer.length + poolBuffer.length
    const lastIndex = firstIndex + (plans.length - 1) * 7
    for (const recordOffset of recordOffsets) {
      this._assertOffset(recordOffset, 'index record')
    }
    const indexBuffers = plans.map((plan, i) => {
      const index = Buffer.alloc(7)
      index.writeUInt32LE(plan.startIPInt, 0)
      this._writeOffset(index, 4, recordOffsets[i], 'index pointer')
      return index
    })

    const header = Buffer.alloc(8)
    header.writeUInt32LE(firstIndex, 0)
    header.writeUInt32LE(lastIndex, 4)
    const result = Buffer.concat([header, recordBuffer, poolBuffer, ...indexBuffers])
    if (result.length - 1 > 0xFFFFFFFF) {
      throw new Error('QQWry file exceeds 32-bit size')
    }
    console.log([
      '文件头长度:', header.length,
      '记录区长度:', recordBuffer.length,
      '字符串池长度:', poolBuffer.length,
      '索引区长度:', plans.length * 7,
      '记录数:', plans.length,
    ])
    return result
  }

  _sortedEntries() {
    return Array.from(this.ipTree.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([startIPInt, value]) => ({ startIPInt, ...value }))
  }

  _mergeAdjacent(entries) {
    const merged = []
    for (const entry of entries) {
      const previous = merged[merged.length - 1]
      if (previous && previous.endIPInt + 1 === entry.startIPInt &&
          previous.country === entry.country && previous.area === entry.area) {
        previous.endIPInt = entry.endIPInt
      } else {
        merged.push({ ...entry })
      }
    }
    return merged
  }

  _pairKey(country, area) {
    return JSON.stringify([country, area])
  }

  _encode(value) {
    return iconv.encode(value, 'gbk')
  }

  _normalizeArea(area) {
    if (!this.areaMaxChars || area.length <= this.areaMaxChars) return area
    return Array.from(area).slice(0, this.areaMaxChars).join('')
  }

  _assertOffset(offset, label) {
    if (!Number.isInteger(offset) || offset < 0 || offset > MAX_OFFSET) {
      throw new Error(`${label} offset ${offset} exceeds 24-bit QQWry limit`)
    }
  }

  _writeOffset(buffer, position, offset, label) {
    this._assertOffset(offset, label)
    buffer.writeUIntLE(offset, position, 3)
  }

  _ipToInt(ip) {
    const parts = String(ip).split('.')
    if (parts.length !== 4 || parts.some(part => !/^\d+$/.test(part) || Number(part) > 255)) {
      throw new TypeError(`Invalid IPv4 address: ${ip}`)
    }
    return (((Number(parts[0]) << 24) | (Number(parts[1]) << 16) |
      (Number(parts[2]) << 8) | Number(parts[3])) >>> 0)
  }
}

export default QQWryPacker
