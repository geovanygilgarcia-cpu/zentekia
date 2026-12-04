/*
  Productos que Zentekia le activa a cada cliente desde el panel de administración:
    - Agentes virtuales (va): asistentes de IA (portal actual).
    - Contact center (cc): agentes humanos que inician sesión en /cc/ y atienden chat web y WhatsApp.
      Se cobra por licencia de agente humano: cada usuario con rol «agente» o «supervisor» ocupa una.
      Opcional: un nombre propio corto (p. ej. «helados»): se ve en el encabezado de /cc/ y es el dominio de los
      usuarios de agentes y supervisores, que entran como erik@helados sin necesitar correo. También un límite de usuarios simultáneos
      (cuántas personas pueden estar «En línea» a la vez; null = sin límite aparte de las licencias).
  Un cliente puede tener uno, otro o los dos.
*/
import type { TenantRow } from '../db/types'

export interface Products {
  va: boolean
  cc: boolean
  /** Licencias de agente humano contratadas */
  cc_seats: number
  /** Precio mensual por licencia (micro-USD); null = el general */
  cc_seat_price_micro: number | null
  /** Nombre corto del Contact Center (encabezado de /cc/ y dominio de usuarios: erik@helados); null = sin nombre */
  cc_name: string | null
  /** Máximo de personas «En línea» al mismo tiempo en la bandeja; null = sin límite */
  cc_concurrent: number | null
}

export const CC_NAME_MAX = 40
/** Nombre del Contact Center: minúsculas, números y guiones (es el dominio de los usuarios: erik@helados) */
export const CC_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/
/** Parte del usuario antes de la arroba: erik, ana.lopez, agente-01 */
export const CC_USER_RE = /^[a-z0-9](?:[a-z0-9._-]{0,30}[a-z0-9])?$/
/** Login de un agente o supervisor: usuario@nombre-del-contact-center */
export const ccLogin = (user: string, ccName: string) => `${user}@${ccName}`

/** Precio general por licencia de agente humano (micro-USD al mes) si el cliente no tiene uno especial */
export const DEFAULT_SEAT_PRICE_MICRO = 25_000_000

/** Clientes anteriores a los productos: solo agentes virtuales */
export function productsOf(t: Pick<TenantRow, 'products_json'>): Products {
  let p: Partial<Products> = {}
  try {
    p = t.products_json ? (JSON.parse(t.products_json) as Partial<Products>) : {}
  } catch {
    p = {}
  }
  return {
    va: p.va !== false,
    cc: p.cc === true,
    cc_seats: Math.max(0, Math.min(10_000, Math.floor(Number(p.cc_seats ?? 0)) || 0)),
    cc_seat_price_micro: p.cc_seat_price_micro == null ? null : Math.max(0, Math.floor(Number(p.cc_seat_price_micro)) || 0),
    cc_name: typeof p.cc_name === 'string' && p.cc_name.trim() ? p.cc_name.trim().slice(0, CC_NAME_MAX) : null,
    cc_concurrent: p.cc_concurrent == null ? null : Math.max(1, Math.min(10_000, Math.floor(Number(p.cc_concurrent)) || 1)),
  }
}

/** Nombre que se muestra en el Contact Center: el propio o, si no tiene, el del cliente */
export function ccDisplayName(t: Pick<TenantRow, 'products_json' | 'name'>): string {
  return productsOf(t).cc_name ?? t.name
}

/** Límite de personas «En línea» a la vez; null = sin límite (también si el cliente no tiene Contact Center) */
export function ccConcurrentLimit(t: Pick<TenantRow, 'products_json'>): number | null {
  const p = productsOf(t)
  return p.cc ? p.cc_concurrent : null
}

/** Roles que ocupan licencia del contact center */
export const LICENSED_ROLES = ['agent', 'supervisor', 'backoffice'] as const
export const isLicensedRole = (r: string) => (LICENSED_ROLES as readonly string[]).includes(r)
