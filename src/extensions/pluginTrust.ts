import type { InstalledPlugin } from './runtime'
import market from '../../index.json'

export function bundledCode(p: InstalledPlugin, digest: string): boolean {
  return market.items.some(item => item.id === p.id && item.install.sha256 === digest &&
    item.install.ref.startsWith('https://raw.githubusercontent.com/htmambo/flymd/main/public/plugins/'))
}

export function grantKey(p: InstalledPlugin, digest: string): string {
  return 'extension:' + JSON.stringify([p.id, digest, [...(p.permissions ?? [])].sort()])
}
