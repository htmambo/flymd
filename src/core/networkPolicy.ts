import { invoke } from '@tauri-apps/api/core'

export const networkOptions = ['offline', 'announcements', 'pluginUpdates', 'onlineAI', 'logRequests'] as const
export type NetworkOption = typeof networkOptions[number]
const prefix = 'flymd:network:'
const log: string[] = []
let offlineUntilRestart = false

export function networkOption(key: NetworkOption): boolean {
  const fallback = key !== 'offline' && key !== 'logRequests'
  try {
    const saved = localStorage.getItem(prefix + key)
    return saved === null ? fallback : saved === 'true'
  } catch { return fallback }
}

export function networkAllowed(key?: NetworkOption): boolean {
  return !offlineUntilRestart && !networkOption('offline') && (!key || networkOption(key))
}

export function setNetworkOption(key: NetworkOption, enabled: boolean) {
  localStorage.setItem(prefix + key, String(enabled))
  applyPolicy()
}

export function requestLog(): string {
  return log.join('\n')
}

export function checkRequest(input: RequestInfo | URL) {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, globalThis.location?.href ?? 'http://localhost/')
  if (!/^https?:$/.test(url.protocol) || url.origin === globalThis.location?.origin || ['ipc.localhost', 'asset.localhost'].includes(url.hostname)) return
  if (networkOption('logRequests')) {
    log.push(new Date().toLocaleTimeString() + ' ' + url.origin)
    if (log.length > 100) log.shift()
  }
  if (!networkAllowed()) throw new Error('已启用离线模式')
}

function applyPolicy() {
  if (!networkOption('logRequests')) log.length = 0
  offlineUntilRestart ||= networkOption('offline')
  const offline = offlineUntilRestart
  void invoke('set_network_policy', { offline, onlineAi: networkOption('onlineAI') }).catch(() => {})
  if (offline && typeof document !== 'undefined' && !document.getElementById('flymd-offline-csp')) {
    const policy = document.createElement('meta')
    policy.id = 'flymd-offline-csp'
    policy.httpEquiv = 'Content-Security-Policy'
    policy.content = "connect-src 'self' ipc: http://ipc.localhost asset: http://asset.localhost blob: data:; img-src 'self' asset: http://asset.localhost blob: data:; media-src 'self' asset: http://asset.localhost blob: data:"
    document.head.appendChild(policy)
  }
}

export function initNetworkPolicy() {
  applyPolicy()
  window.addEventListener('storage', event => {
    if (event.key === null || event.key.startsWith(prefix)) applyPolicy()
  })
  if (typeof window.fetch !== 'function') return
  const original = window.fetch.bind(window)
  window.fetch = async (input, init) => {
    checkRequest(input)
    return original(input, init)
  }
}
