/*
  Permisos del Contact Center (v13).

  Cada persona tiene un rol base (users.role: owner · editor · supervisor · agent · backoffice) y, opcionalmente,
  un rol personalizado del Contact Center (users.cc_role_id) que REEMPLAZA los permisos del rol base por los que
  elija el administrador. El rol base sigue decidiendo lo de siempre (bandeja, licencias, equipo); los permisos
  deciden los módulos nuevos: campañas, supervisión, reportes, backoffice, calidad, marcador, flujos y plantillas.

  Ajustes de acceso por Contact Center (contact_centers.settings_json):
    mfa_required    sus usuarios deben usar verificación en dos pasos (TOTP)
    single_session  una sola sesión abierta por persona (al entrar se cierran las demás)
    break_alert_min alerta a supervisión cuando un descanso pasa de N minutos (si el motivo no tiene límite propio)
    pauses          motivos de pausa propios del Contact Center (además de los de siempre): [{ id: 'p_…', label }]
    limits          minutos máximos por estado o motivo de pausa ({ break: 15, lunch: 60, p_cafe: 10 }); 0 = sin alerta
    alerts          umbrales de alerta de supervisión: espera en cola (s), postllamada larga (min),
                    atención larga (min) y ocupación alta (%); null = regla por defecto
    recording_days  días que se conservan las grabaciones de llamadas (90 por defecto)
    chat_enabled    canal de chat (chat web y WhatsApp) encendido o apagado por el administrador; sin valor = según el uso (lib/cc-chat.ts)
*/
import type { ContactCenterRow, UserRow } from '../db/types'
import { parseJson } from '../db/types'

export const PERMS = [
  'workspace', // atender: bandeja, estados, tipificar, derivar casos
  'supervision.view', // supervisión en vivo
  'supervision.act', // forzar estados, mensajes, susurrar, intervenir
  'campaigns.manage', // campañas, tipificaciones y formularios
  'recordings.listen', // ver y escuchar las llamadas de todos (cada asesor siempre ve las suyas)
  'reports.view', // reportería y exportación
  'backoffice.cases', // trabajar casos derivados
  'quality.evaluate', // evaluaciones de calidad y muestreo
  'dialer.manage', // listas de contactos, exclusiones y envíos de plantillas
  'flows.manage', // editor de flujos
  'templates.manage', // plantillas de WhatsApp (HSM)
  'access.manage', // roles personalizados, alta masiva, MFA y sesión única
] as const
export type Perm = (typeof PERMS)[number]

export const PERM_LABEL: Record<Perm, string> = {
  workspace: 'Atender interacciones',
  'supervision.view': 'Ver supervisión en vivo',
  'supervision.act': 'Acciones de supervisión',
  'campaigns.manage': 'Configurar campañas',
  'recordings.listen': 'Ver y escuchar llamadas de todos',
  'reports.view': 'Ver y exportar reportes',
  'backoffice.cases': 'Trabajar casos de backoffice',
  'quality.evaluate': 'Evaluar calidad',
  'dialer.manage': 'Listas y marcador',
  'flows.manage': 'Editar flujos',
  'templates.manage': 'Plantillas de WhatsApp',
  'access.manage': 'Roles y acceso',
}

const ALL = [...PERMS] as Perm[]
export const BASE_PERMS: Record<string, Perm[]> = {
  owner: ALL,
  editor: ALL,
  supervisor: ['workspace', 'supervision.view', 'supervision.act', 'recordings.listen', 'reports.view', 'backoffice.cases', 'quality.evaluate', 'dialer.manage'],
  agent: ['workspace'],
  backoffice: ['backoffice.cases'],
}

/** Roles base que se pueden asignar dentro de un Contact Center */
export const CC_BASE_ROLES = ['agent', 'supervisor', 'backoffice', 'editor'] as const

export interface CcPause {
  id: string
  label: string
}
export interface CcAlerts {
  /** Alerta cuando alguien espera en cola más de N segundos (null = umbral del nivel de servicio) */
  queue_wait_sec: number | null
  /** Alerta cuando una postllamada dura más de N minutos (null = sin alerta) */
  wrap_max_min: number | null
  /** Alerta cuando una conversación lleva más de N minutos en atención (null = sin alerta) */
  handle_max_min: number | null
  /** Alerta cuando la ocupación en vivo pasa de N % (null = sin alerta) */
  occupancy_max: number | null
}
export interface CcSettings {
  mfa_required: boolean
  single_session: boolean
  break_alert_min: number
  pauses: CcPause[]
  limits: Record<string, number>
  alerts: CcAlerts
  recording_days: number
  chat_enabled: boolean | null
}

export const RECORDING_DAYS = { default: 90, min: 1, max: 3650 }

/** Id de un motivo de pausa propio: p_ + letras, números o guion bajo */
export const PAUSE_ID_RE = /^p_[a-z0-9_]{1,30}$/
export const MAX_PAUSES = 12

const intOrNull = (v: unknown, min: number, max: number): number | null => {
  if (v == null || v === '') return null
  const n = Math.floor(Number(v))
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : null
}

export function ccSettings(cc: Pick<ContactCenterRow, 'settings_json'> | null | undefined): CcSettings {
  const s = parseJson<Partial<CcSettings>>(cc?.settings_json, {})
  const pauses = (Array.isArray(s.pauses) ? s.pauses : [])
    .filter((p): p is CcPause => Boolean(p && typeof p.id === 'string' && PAUSE_ID_RE.test(p.id) && typeof p.label === 'string' && p.label.trim()))
    .slice(0, MAX_PAUSES)
    .map((p) => ({ id: p.id, label: p.label.trim().slice(0, 40) }))
  const limits: Record<string, number> = {}
  for (const [k, v] of Object.entries(s.limits && typeof s.limits === 'object' ? s.limits : {})) {
    const n = intOrNull(v, 0, 480)
    if (n != null && /^[a-z0-9_]{1,32}$/.test(k)) limits[k] = n
  }
  const a = (s.alerts ?? {}) as Partial<CcAlerts>
  return {
    mfa_required: s.mfa_required === true,
    single_session: s.single_session === true,
    break_alert_min: Math.max(1, Math.min(240, Math.floor(Number(s.break_alert_min ?? 10)) || 10)),
    pauses,
    limits,
    alerts: {
      queue_wait_sec: intOrNull(a.queue_wait_sec, 5, 3600),
      wrap_max_min: intOrNull(a.wrap_max_min, 1, 120),
      handle_max_min: intOrNull(a.handle_max_min, 1, 480),
      occupancy_max: intOrNull(a.occupancy_max, 10, 100),
    },
    recording_days: intOrNull(s.recording_days, RECORDING_DAYS.min, RECORDING_DAYS.max) ?? RECORDING_DAYS.default,
    chat_enabled: typeof s.chat_enabled === 'boolean' ? s.chat_enabled : null,
  }
}

/**
 * Límite en minutos para un estado o motivo de pausa (null = sin alerta).
 * Sin límite propio, descanso, comida y ausente usan break_alert_min (la regla de siempre).
 */
export function stateLimitMin(s: CcSettings, state: string): number | null {
  if (state in s.limits) return s.limits[state]! > 0 ? s.limits[state]! : null
  if (state === 'break' || state === 'lunch' || state === 'away') return s.break_alert_min
  return null
}

/** Permisos efectivos. customPerms = permisos del rol personalizado (si la persona tiene uno). */
export function permsOf(role: string, customPerms: string[] | null, impersonating = false): Set<Perm> {
  if (impersonating) return new Set(ALL)
  // Dueño y administradores del cliente siempre lo pueden todo (no se les puede quitar acceso con un rol)
  if (role === 'owner' || role === 'editor') return new Set(ALL)
  if (customPerms) return new Set(customPerms.filter((p): p is Perm => (PERMS as readonly string[]).includes(p)))
  return new Set(BASE_PERMS[role] ?? [])
}

export async function loadPerms(db: D1Database, user: Pick<UserRow, 'role' | 'cc_role_id' | 'tenant_id'>, impersonating: boolean): Promise<Set<Perm>> {
  let custom: string[] | null = null
  if (user.cc_role_id && user.tenant_id && !impersonating) {
    const r = await db.prepare('SELECT perms_json FROM cc_roles WHERE tenant_id = ? AND id = ?').bind(user.tenant_id, user.cc_role_id).first<{ perms_json: string }>()
    if (r) custom = parseJson<string[]>(r.perms_json, [])
  }
  return permsOf(user.role, custom, impersonating)
}

/** ¿El Contact Center de esta persona exige MFA? (los usuarios del dueño del cliente no tienen Contact Center propio) */
export async function ccForcesMfa(db: D1Database, user: Pick<UserRow, 'tenant_id' | 'cc_id'>): Promise<boolean> {
  if (!user.cc_id || !user.tenant_id) return false
  const r = await db.prepare('SELECT settings_json FROM contact_centers WHERE tenant_id = ? AND id = ?').bind(user.tenant_id, user.cc_id).first<{ settings_json: string | null }>()
  return ccSettings(r).mfa_required
}

/** ¿El Contact Center de esta persona permite solo una sesión abierta? */
export async function ccSingleSession(db: D1Database, user: Pick<UserRow, 'tenant_id' | 'cc_id'>): Promise<boolean> {
  if (!user.cc_id || !user.tenant_id) return false
  const r = await db.prepare('SELECT settings_json FROM contact_centers WHERE tenant_id = ? AND id = ?').bind(user.tenant_id, user.cc_id).first<{ settings_json: string | null }>()
  return ccSettings(r).single_session
}
