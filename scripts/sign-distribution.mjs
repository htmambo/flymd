import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { join } from 'node:path'

const key = createPrivateKey(process.env.FLYMD_SIGNING_KEY)
const publicKey = createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex')
const trusted = process.env.FLYMD_DISTRIBUTION_KEYS.split(',').map(s => s.trim().toLowerCase())
if (key.asymmetricKeyType !== 'ed25519' || !trusted.includes(publicKey)) throw new Error('签名密钥与构建公钥不匹配')
const signature = text => sign(null, Buffer.from(text), key).toString('hex')
const [dir, tag] = process.argv.slice(2)
const market = await readFile('index.json')
const digest = createHash('sha256').update(market).digest('hex')
await writeFile('index.json.sig', signature('flymd-market-v1\n' + digest))
if (dir && tag) {
  await writeFile(join(dir, 'index.json'), market)
  const files = Object.create(null)
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    if (files[entry.name]) throw new Error('发布文件重名 ' + entry.name)
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(join(entry.parentPath, entry.name))) hash.update(chunk)
    files[entry.name] = hash.digest('hex')
  }
  if (Object.keys(files).length < 2) throw new Error('缺少安装包')
  const payload = JSON.stringify({ tag, files })
  await writeFile('flymd-release.json', JSON.stringify({ payload, signature: signature('flymd-release-v1\n' + payload) }))
}
