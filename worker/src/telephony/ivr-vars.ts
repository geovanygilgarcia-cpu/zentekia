/*
  Datos de una llamada en el IVR (v25): lo que marcó quien llama y lo que respondió la API del cliente.

  En cualquier texto se usan entre llaves: «Tu saldo es de {saldo}». Siempre existen {telefono} (10 dígitos),
  {telefono_internacional} (+52…) y {numero_marcado}. Los demás los crean los pasos «Pedir dato» y «Consultar API».

  Se guardan en cc_calls.ivr_data y los ve el asesor. Los marcados como privados (NIP) van aparte, en
  cc_calls.ivr_secret, que se borra en cuanto la llamada sale del menú; nunca se muestran ni se registran.
*/
import { parseJson } from '../db/types'
import type { CallRow } from './dialer'

export const FORMATS = ['text', 'money', 'date', 'digits'] as const
export type VarFormat = (typeof FORMATS)[number]
export interface VarValue {
  /** Valor como llegó: es lo que se manda a la API y con lo que se compara */
  v: string
  label: string
  format: VarFormat
  /** ¿Lo ve el asesor? */
  show: boolean
}
export const BUILTIN = ['telefono', 'telefono_internacional', 'numero_marcado'] as const
export const VAR_NAME = /^[a-z][a-z0-9_]{0,29}$/

/** Nombres entre llaves que usa un texto. {cliente:numero} manda el valor como número en JSON */
const PLACE = /\{([a-z][a-z0-9_]*)(:numero)?\}/g
export const placeholders = (text: string) => [...new Set([...text.matchAll(PLACE)].map((m) => m[1]!))]

export class CallVars {
  private data: Record<string, VarValue>
  private secret: Record<string, string>
  constructor(private call: Pick<CallRow, 'to_num' | 'did' | 'ivr_data' | 'ivr_secret'>) {
    this.data = parseJson<Record<string, VarValue>>(call.ivr_data, {})
    this.secret = parseJson<Record<string, string>>(call.ivr_secret, {})
  }
  get(name: string): string {
    if (name === 'telefono') return this.call.to_num.replace(/\D/g, '').slice(-10)
    if (name === 'telefono_internacional') return /^\+\d+$/.test(this.call.to_num) ? this.call.to_num : ''
    if (name === 'numero_marcado') return this.call.did ?? ''
    return this.secret[name] ?? this.data[name]?.v ?? ''
  }
  set(name: string, v: string, o: { label: string; format?: VarFormat; show?: boolean; secret?: boolean }) {
    delete this.data[name]
    delete this.secret[name]
    if (o.secret) this.secret[name] = v.slice(0, 200)
    else this.data[name] = { v: v.slice(0, 300), label: o.label, format: o.format ?? 'text', show: o.show ?? true }
  }
  clear(name: string) {
    delete this.data[name]
    delete this.secret[name]
  }
  /** Para la voz: con su formato. Un dato privado nunca se dice */
  say(text: string): string {
    return text.replace(PLACE, (_m, k: string) => (k in this.secret ? '' : spoken(this.get(k), this.data[k]?.format ?? (k === 'telefono' ? 'digits' : 'text'))))
  }
  /** Con el valor tal cual, pasado por `enc` (URL, formulario…) */
  fill(text: string, enc: (s: string) => string = (s) => s): string {
    return text.replace(PLACE, (_m, k: string) => enc(this.get(k)))
  }
  /** Rellena los textos de un JSON ya leído: el valor nunca puede romper la estructura */
  fillJson(x: unknown): unknown {
    if (typeof x === 'string') {
      const n = x.match(/^\{([a-z][a-z0-9_]*):numero\}$/)
      if (n) {
        const v = Number(this.get(n[1]!))
        return Number.isFinite(v) ? v : null
      }
      return this.fill(x)
    }
    if (Array.isArray(x)) return x.map((y) => this.fillJson(y))
    if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, this.fillJson(v)]))
    return x
  }
  json() {
    return { data: Object.keys(this.data).length ? JSON.stringify(this.data) : null, secret: Object.keys(this.secret).length ? JSON.stringify(this.secret) : null }
  }
}

/** «1,250.5» o 1250.5 → 1250.5; null = no es un número */
export function toNumber(v: string): number | null {
  const s = v.trim().replace(/[$\s]/g, '').replace(/,(?=\d{3}(\D|$))/g, '')
  return s !== '' && Number.isFinite(Number(s)) ? Number(s) : null
}
function dateOf(v: string): Date | null {
  const m = v.match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (!m) return null
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])))
  return d.getUTCMonth() === Number(m[2]) - 1 ? d : null
}
const longDate = (d: Date) => new Intl.DateTimeFormat('es-MX', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(d)

/** Cómo lo dice la voz */
export function spoken(v: string, f: VarFormat): string {
  if (f === 'money') {
    const n = toNumber(v)
    if (n == null) return v
    const cents = Math.round(Math.abs(n) * 100)
    const pesos = Math.floor(cents / 100)
    const c = cents % 100
    return `${n < 0 ? 'menos ' : ''}${pesos.toLocaleString('en-US', { useGrouping: false })} ${pesos === 1 ? 'peso' : 'pesos'}${c ? ` con ${c} ${c === 1 ? 'centavo' : 'centavos'}` : ''}`
  }
  if (f === 'date') {
    const d = dateOf(v)
    return d ? longDate(d) : v
  }
  if (f === 'digits') return [...v.replace(/\s/g, '')].join(' ')
  return v
}
/** Cómo lo lee el asesor */
export function shown(v: string, f: VarFormat): string {
  if (f === 'money') {
    const n = toNumber(v)
    return n == null ? v : new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' }).format(n)
  }
  const d = f === 'date' ? dateOf(v) : null
  return d ? longDate(d) : v
}
/** Datos del IVR para la pantalla del asesor */
export const publicVars = (c: Pick<CallRow, 'ivr_data'>) =>
  Object.entries(parseJson<Record<string, VarValue>>(c.ivr_data, {})).filter(([, x]) => x.show).map(([key, x]) => ({ key, label: x.label, value: shown(x.v, x.format) }))
