import type { Api, AppState } from '../shared.ts'

declare global {
  interface Window { api: Api; host: { onState(fn: (s: AppState) => void): void; pathOf(f: File): string } }
}
export const api = window.api
export const say = (e: unknown) => (e instanceof Error ? e.message : String(e))

export function bytes(n: number): string {
  if (n < 1000) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let i = -1
  do { n /= 1024; i++ } while (n >= 999.5 && i < units.length - 1)
  return `${n < 10 ? n.toFixed(1) : Math.round(n)} ${units[i]}`
}
const day = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
export const date = (ms: number) => day.format(ms)
export const count = (n: number, one: string, many = one + 's') => `${n.toLocaleString()} ${n === 1 ? one : many}`
