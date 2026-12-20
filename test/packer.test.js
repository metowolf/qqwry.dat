import assert from 'node:assert/strict'
import test from 'node:test'
import QQWryPacker from '../src/packer.js'
import iconv from 'iconv-lite'

const readOffset = (buffer, position) => buffer.readUIntLE(position, 3)

function decodeRecords(buffer) {
  const firstIndex = buffer.readUInt32LE(0)
  const lastIndex = buffer.readUInt32LE(4)
  const count = Math.floor((lastIndex - firstIndex) / 7) + 1
  return Array.from({ length: count }, (_, i) => {
    const index = firstIndex + i * 7
    const offset = readOffset(buffer, index + 4)
    return { start: buffer.readUInt32LE(index), offset, end: buffer.readUInt32LE(offset) }
  })
}

test('合并相邻相同网段并保持索引边界', () => {
  const packer = new QQWryPacker()
  packer.insert('10.0.0.0', '10.0.0.1', '中国', '北京')
  packer.insert('10.0.0.2', '10.0.0.3', '中国', '北京')
  packer.insert('10.0.0.4', '10.0.0.4', '中国', '上海')
  const data = packer.build()
  const records = decodeRecords(data)
  assert.equal(records.length, 2)
  assert.equal(records[0].end, 0x0a000003)
  assert.equal(records[1].end, 0x0a000004)
  assert.equal(data.readUInt32LE(0), data.length - records.length * 7)
})

test('重复组合使用 0x01，共享字符串池且指针未截断', () => {
  const packer = new QQWryPacker()
  packer.insert('1.1.1.0', '1.1.1.0', 'A very long country', 'A very long area')
  packer.insert('1.1.1.1', '1.1.1.1', 'A very long country', 'A very long area')
  const data = packer.build()
  const records = decodeRecords(data)
  assert.equal(records.length, 1, '相邻相同记录会先合并')

  const second = new QQWryPacker()
  second.insert('1.1.1.0', '1.1.1.0', 'A very long country', 'A very long area')
  second.insert('1.1.1.2', '1.1.1.2', 'A very long country', 'A very long area')
  const data2 = second.build()
  const records2 = decodeRecords(data2)
  const mode = data2[records2[0].offset + 4]
  assert.equal(mode, 1)
  assert.equal(readOffset(data2, records2[0].offset + 5), readOffset(data2, records2[1].offset + 5))
})

test('所有 24 位偏移统一拒绝越界，避免静默截断', () => {
  const packer = new QQWryPacker()
  const boundary = Buffer.alloc(4)
  packer._writeOffset(boundary, 1, 0xFFFFFF, 'test')
  assert.equal(boundary.readUIntLE(1, 3), 0xFFFFFF)
  assert.throws(() => packer._writeOffset(Buffer.alloc(4), 1, 0x1000000, 'test'), /24-bit/)
})

test('无效地址和反向区间在插入时失败', () => {
  const packer = new QQWryPacker()
  assert.throws(() => packer.insert('256.0.0.1', '1.0.0.1', 'a', 'b'), /Invalid IPv4/)
  assert.throws(() => packer.insert('2.0.0.0', '1.0.0.0', 'a', 'b'), /Invalid IPv4 range/)
})

test('容量回退选项裁剪 slash 后缀且仍生成标准文件', () => {
  const packer = new QQWryPacker({ areaPolicy: 'slash-prefix' })
  packer.insert('2.2.2.0', '2.2.2.0', 'Country', '电信/区域详情')
  const data = packer.build()
  const firstIndex = data.readUInt32LE(0)
  const recordOffset = data.readUIntLE(firstIndex + 4, 3)
  const countryEnd = data.indexOf(0, recordOffset + 4)
  const areaEnd = data.indexOf(0, countryEnd + 1)
  assert.equal(iconv.decode(data.subarray(countryEnd + 1, areaEnd), 'gbk'), '电信')
})
