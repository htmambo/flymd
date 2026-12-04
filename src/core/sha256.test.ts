import { describe, it, expect } from 'vitest'
import { sha256Hex, sha256HexBytes, normalizeSha256Hex } from './sha256'

// node:crypto 只用于交叉验证。tsconfig 未引入 @types/node，因此用变量 specifier
// 动态导入（TS 不解析该模块，类型为 any），并全程使用 Uint8Array 而非 Buffer。
async function nodeSha256Hex(bytes: Uint8Array): Promise<string> {
  const spec = 'node:crypto'
  const { createHash } = (await import(/* @vite-ignore */ spec)) as any
  return createHash('sha256').update(bytes).digest('hex') as string
}

describe('sha256Hex — 标准向量', () => {
  it('空串', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  })

  it('abc', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  })

  it('跨块边界（56 字节，填充后占两块）', () => {
    expect(sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    )
  })

  it('一百万个 a', () => {
    expect(sha256Hex('a'.repeat(1_000_000))).toBe(
      'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0',
    )
  })
})

describe('sha256Hex — 与 node:crypto 交叉验证', () => {
  it('UTF-8 多字节按字节而非码元计算', async () => {
    const bytes = new TextEncoder().encode('中文 — flymd')
    expect(sha256HexBytes(bytes)).toBe(await nodeSha256Hex(bytes))
  })

  it('随机长度与随机内容的字节串结果一致', async () => {
    // 覆盖 0 / 单块 / 恰好 55、56、63、64 字节 / 多块 / 非 4 对齐长度
    const lengths = [0, 1, 3, 55, 56, 63, 64, 65, 119, 120, 128, 1000, 4097]
    for (const n of lengths) {
      const bytes = new Uint8Array(n)
      for (let i = 0; i < n; i++) bytes[i] = (i * 31 + n * 7) & 0xff
      expect(sha256HexBytes(bytes), 'length=' + n).toBe(await nodeSha256Hex(bytes))
    }
  })

  it('全 0xff 与全 0x00 字节', async () => {
    for (const fill of [0x00, 0xff]) {
      const bytes = new Uint8Array(300).fill(fill)
      expect(sha256HexBytes(bytes)).toBe(await nodeSha256Hex(bytes))
    }
  })
})

describe('normalizeSha256Hex', () => {
  it('接受 64 位十六进制（大小写不敏感）', () => {
    const hex = 'BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD'
    expect(normalizeSha256Hex(hex)).toBe(hex.toLowerCase())
    expect(normalizeSha256Hex('  ' + hex.toLowerCase() + '  ')).toBe(hex.toLowerCase())
  })

  it('接受 sha256: / sha256- 前缀', () => {
    const hex = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    expect(normalizeSha256Hex('sha256:' + hex)).toBe(hex)
    expect(normalizeSha256Hex('SHA256-' + hex.toUpperCase())).toBe(hex)
  })

  it('拒绝长度不对、含非十六进制字符、base64 与非字符串', () => {
    expect(normalizeSha256Hex('abc')).toBeNull()
    expect(normalizeSha256Hex('z'.repeat(64))).toBeNull()
    expect(normalizeSha256Hex('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b85')).toBeNull()
    expect(normalizeSha256Hex('47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=')).toBeNull()
    expect(normalizeSha256Hex(null)).toBeNull()
    expect(normalizeSha256Hex(12345)).toBeNull()
    expect(normalizeSha256Hex({ sha256: 'x' })).toBeNull()
  })
})
