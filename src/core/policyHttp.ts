import { fetch as nativeFetch } from '@tauri-apps/plugin-http'
import { checkRequest } from './networkPolicy'

export * from '@tauri-apps/plugin-http'
export const fetch: typeof nativeFetch = async (input, init) => {
  checkRequest(input)
  return nativeFetch(input, init)
}
