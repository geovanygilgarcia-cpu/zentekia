/*
  Conexiones a las API del cliente (v25). El administrador del Contact Center da de alta la suya (dirección y llave) y
  la usa en el IVR con «Consultar API», sin que Zentekia programe nada.

  La dirección la escribe el cliente y la llama este Worker, así que:
    - Solo https y dominios públicos: nada de localhost, IP, redes internas ni el propio dominio de Zentekia.
    - El destino siempre es el mismo servidor de la conexión: ni la ruta ni los datos de la llamada pueden cambiarlo, y
      no se siguen redirecciones (la llave no viaja a otro lado).
    - La llave se guarda cifrada con la llave del cliente, no se devuelve nunca y se borra de lo que se muestra al probar.
    - Tiempo y tamaño de respuesta con tope.
*/
import type { Env } from '../env'
import { decryptForTenant } from '../auth/crypto'
import { PlatformRepo } from '../db/platform-repo'
import { parseJson } from '../db/types'
import { CallVars } from '../telephony/ivr-vars'
import { checkWebhookUrl } from '../tools/webhook'

export const AUTH_TYPES = ['none', 'bearer', 'header', 'basic', 'query', 'oauth2'] as const
export type ApiAuth = (typeof AUTH_TYPES)[number]
export const METHODS = ['GET', 'POST', 'PUT', 'PATCH'] as const

export interface ApiConnRow {
  id: string
  tenant_id: string
  cc_id: string
  name: string
  base_url: string
  auth_type: ApiAuth
  /** Encabezado, parámetro, usuario o client_id, según auth_type */
  auth_name: string | null
  secret_enc: string | null
  /** { headers: [{ name, value }], token_url, scope }  nada de esto es secreto */
  config_json: string
  created_at: number
  updated_at: number
}
export interface ApiConnConfig {
  headers: Array<{ name: string; value: string }>
  token_url: string
  scope: string
}
export const connConfig = (r: Pick<ApiConnRow, 'config_json'>): ApiConnConfig => ({ headers: [], token_url: '', scope: '', ...parseJson<Partial<ApiConnConfig>>(r.config_json, {}) })

export interface ApiRequest {
  method: (typeof METHODS)[number]
  /** Lo que va después de la dirección de la conexión, con sus datos entre llaves */
  path: string
  body_type: 'json' | 'form'
  body: string
}
export interface ApiResult {
  ok: boolean
  status: number | null
  ms: number
  /** Respuesta ya leída como JSON */
  data: unknown
  /** Texto de la respuesta, recortado (solo para «Probar») */
  text: string
  error: string | null
}

export const API_TIMEOUT_MS = 7000
const MAX_BYTES = 256 * 1024
/** Encabezados que no se pueden poner a mano: los maneja la conexión o la red */
const RESERVED = /^(host|content-length|content-type|transfer-encoding|connection|upgrade|te|trailer|expect|cookie|cf-.*|x-forwarded-.*|x-real-ip|proxy-.*)$/i
export const headerProblem = (name: string) => (!/^[A-Za-z0-9-]{1,60}$/.test(name) ? 'El nombre del encabezado solo lleva letras, números y guiones.' : RESERVED.test(name) ? `El encabezado «${name}» no se puede cambiar.` : null)

/** Dirección pública permitida, normalizada, o el motivo por el que no se acepta */
export function checkApiUrl(env: Pick<Env, 'BASE_DOMAIN' | 'CC_API_TEST_ORIGIN'>, raw: string): { url: string } | { error: string } {
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    return { error: 'Escribe la dirección completa, por ejemplo https://api.tuempresa.com/v1' }
  }
  if (env.CC_API_TEST_ORIGIN && u.origin === env.CC_API_TEST_ORIGIN) return { url: u.toString() }
  if (u.protocol !== 'https:') return { error: 'La dirección debe empezar con https://' }
  const c = checkWebhookUrl(raw)
  if ('error' in c) return c
  const h = u.hostname.toLowerCase().replace(/\.+$/, '')
  // Una IP escrita directo no tiene certificado propio y es la forma más común de apuntar a una red interna
  if (/^[\d.]+$/.test(h)) return { error: 'Usa el dominio de tu API, no una dirección IP.' }
  const own = env.BASE_DOMAIN?.trim().toLowerCase()
  if (own && (h === own || h.endsWith(`.${own}`))) return { error: 'Ese dominio no está permitido: usa la dirección de tu propia API.' }
  if (u.port && u.port !== '443' && Number(u.port) < 1024) return { error: 'Ese puerto no está permitido.' }
  return { url: u.toString() }
}

/** Dirección final. Falla si algo la saca del servidor de la conexión */
function targetUrl(base: string, path: string, vars: CallVars): URL {
  const seg = (s: string) => {
    if (/^\.+$/.test(s)) throw new ApiError('Uno de los datos no es válido para la dirección.')
    return encodeURIComponent(s)
  }
  const b = new URL(base)
  const clean = vars.fill(path.trim(), seg).replace(/\\/g, '/').replace(/^\/+/, '')
  const dir = b.pathname.replace(/\/+$/, '')
  const u = new URL(b.origin + (!clean ? dir || '/' : clean.startsWith('?') ? (dir || '/') + clean : `${dir}/${clean}`))
  if (u.origin !== b.origin) throw new ApiError('La ruta debe ser del mismo servidor de la conexión.')
  for (const [k, v] of b.searchParams) if (!u.searchParams.has(k)) u.searchParams.set(k, v)
  u.hash = ''
  return u
}
class ApiError extends Error {}

/** Lee el cuerpo sin pasar del tope */
async function readCapped(r: Response): Promise<string> {
  if (!r.body) return ''
  const reader = r.body.getReader()
  const parts: Uint8Array[] = []
  let n = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    n += value.byteLength
    if (n > MAX_BYTES) {
      await reader.cancel()
      throw new ApiError('La respuesta es demasiado grande (máximo 256 KB). Pide menos datos.')
    }
    parts.push(value)
  }
  const all = new Uint8Array(n)
  let at = 0
  for (const p of parts) (all.set(p, at), (at += p.byteLength))
  return new TextDecoder().decode(all)
}

/** Fichas de OAuth2 vivas, por conexión y versión. Solo en memoria */
const tokens = new Map<string, { t: string; exp: number }>()
async function oauthToken(env: Env, conn: ApiConnRow, secret: string, signal: AbortSignal): Promise<string> {
  const key = `${conn.id}:${conn.updated_at}`
  const hit = tokens.get(key)
  if (hit && hit.exp > Date.now()) return hit.t
  const cfg = connConfig(conn)
  const c = checkApiUrl(env, cfg.token_url)
  if ('error' in c) throw new ApiError(`Dirección para pedir el token: ${c.error}`)
  const r = await fetch(c.url, {
    method: 'POST', redirect: 'manual', signal,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: conn.auth_name ?? '', client_secret: secret, ...(cfg.scope ? { scope: cfg.scope } : {}) }),
  })
  const d = parseJson<{ access_token?: string; expires_in?: number }>(await readCapped(r), {})
  if (!r.ok || !d.access_token) throw new ApiError(`No se pudo obtener el token (HTTP ${r.status}). Revisa el client_id, el secreto y la dirección.`)
  if (tokens.size > 500) tokens.clear()
  tokens.set(key, { t: d.access_token, exp: Date.now() + Math.max(0, (d.expires_in ?? 300) - 30) * 1000 })
  return d.access_token
}

/** Lee el cuerpo que escribió el cliente. Vacío = sin cuerpo */
export function bodyProblem(q: Pick<ApiRequest, 'method' | 'body_type' | 'body'>): string | null {
  if (q.method === 'GET' || q.body_type !== 'json' || !q.body.trim()) return null
  try {
    JSON.parse(q.body)
    return null
  } catch {
    return 'El cuerpo no es un JSON válido. Los datos van entre comillas: {"cliente": "{cliente}"}.'
  }
}

/** Consulta la API de una conexión. Nunca lanza: el IVR sigue por la salida de «no responde» */
export async function callApi(env: Env, conn: ApiConnRow, q: ApiRequest, vars: CallVars): Promise<ApiResult> {
  const t0 = Date.now()
  const out = (o: Partial<ApiResult>): ApiResult => ({ ok: false, status: null, data: null, text: '', error: null, ...o, ms: Date.now() - t0 })
  let secret = ''
  let token = ''
  // Una API que repite lo que recibe no debe enseñar la llave
  const hide = (s: string) => {
    const forms = [secret, token, conn.auth_type === 'basic' ? b64(`${conn.auth_name ?? ''}:${secret}`) : ''].filter((x) => x.length >= 4)
    return forms.flatMap((x) => [x, encodeURIComponent(x), JSON.stringify(x).slice(1, -1)]).reduce((a, x) => a.replaceAll(x, '••••'), s)
  }
  try {
    const checked = checkApiUrl(env, conn.base_url)
    if ('error' in checked) return out({ error: checked.error })
    if (conn.secret_enc) {
      const tenant = await new PlatformRepo(env.DB).tenantById(conn.tenant_id)
      if (!tenant?.data_key_enc) return out({ error: 'Falta la llave de cifrado del cliente.' })
      secret = await decryptForTenant(env, conn.tenant_id, tenant.data_key_enc, `api:${conn.id}`, conn.secret_enc)
    }
    const url = targetUrl(checked.url, q.path, vars)
    const signal = AbortSignal.timeout(API_TIMEOUT_MS)
    const headers = new Headers({ Accept: 'application/json', 'User-Agent': 'Zentekia-IVR/1.0' })
    for (const h of connConfig(conn).headers) if (!headerProblem(h.name)) headers.set(h.name, h.value)
    if (conn.auth_type === 'bearer') headers.set('Authorization', `Bearer ${secret}`)
    else if (conn.auth_type === 'basic') headers.set('Authorization', `Basic ${b64(`${conn.auth_name ?? ''}:${secret}`)}`)
    else if (conn.auth_type === 'header') headers.set(conn.auth_name!, secret)
    else if (conn.auth_type === 'query') url.searchParams.set(conn.auth_name!, secret)
    else if (conn.auth_type === 'oauth2') headers.set('Authorization', `Bearer ${(token = await oauthToken(env, conn, secret, signal))}`)
    let body: string | undefined
    if (q.method !== 'GET' && q.body.trim()) {
      const bad = bodyProblem(q)
      if (bad) return out({ error: bad })
      body = q.body_type === 'form' ? vars.fill(q.body.trim(), encodeURIComponent) : JSON.stringify(vars.fillJson(JSON.parse(q.body)))
      headers.set('Content-Type', q.body_type === 'form' ? 'application/x-www-form-urlencoded' : 'application/json')
    }
    const r = await fetch(url.toString(), { method: q.method, headers, body, redirect: 'manual', signal })
    if (r.status >= 300 && r.status < 400) return out({ status: r.status, error: 'La API respondió con una redirección. Usa la dirección final.' })
    if (r.status === 401 && conn.auth_type === 'oauth2') tokens.delete(`${conn.id}:${conn.updated_at}`)
    const text = hide(await readCapped(r))
    let data: unknown = null
    let json = true
    try {
      data = JSON.parse(text)
    } catch {
      json = false
    }
    const res = { status: r.status, data, text: text.slice(0, 20_000) }
    if (!r.ok) return out({ ...res, error: r.status === 401 || r.status === 403 ? `La API rechazó la llave (HTTP ${r.status}).` : `La API respondió HTTP ${r.status}.` })
    if (!json) return out({ ...res, error: 'La respuesta no es JSON: el IVR no puede leerla.' })
    return out({ ...res, ok: true })
  } catch (e) {
    if (e instanceof ApiError) return out({ error: e.message })
    const slow = e instanceof Error && /timeout|abort/i.test(e.name + e.message)
    return out({ error: slow ? `La API tardó más de ${API_TIMEOUT_MS / 1000} segundos en responder.` : 'No se pudo conectar con la API. Revisa la dirección.' })
  }
}
const b64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)))

/** Valor en una ruta como «cliente.saldo» o «datos[0].nombre». null = no viene (o viene vacío) */
export function pick(data: unknown, path: string): string | null {
  let x: unknown = data
  for (const k of path.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean)) {
    if (x == null || typeof x !== 'object' || !Object.prototype.hasOwnProperty.call(x, k)) return null
    x = (x as Record<string, unknown>)[k]
  }
  if (x == null || typeof x === 'object') return null
  const s = String(x).trim()
  return s === '' ? null : s
}
/** Todos los datos sueltos de una respuesta, para elegirlos con un clic */
export function flatten(data: unknown, max = 60): Array<{ path: string; value: string }> {
  const out: Array<{ path: string; value: string }> = []
  const walk = (x: unknown, path: string, depth: number) => {
    if (out.length >= max || depth > 8) return
    if (Array.isArray(x)) return x.slice(0, 3).forEach((y, i) => walk(y, `${path}[${i}]`, depth + 1))
    if (x && typeof x === 'object') return Object.entries(x).forEach(([k, v]) => !/[.[\]]/.test(k) && walk(v, path ? `${path}.${k}` : k, depth + 1))
    if (path) out.push({ path, value: x == null ? '' : String(x).slice(0, 120) })
  }
  walk(data, '', 0)
  return out
}
