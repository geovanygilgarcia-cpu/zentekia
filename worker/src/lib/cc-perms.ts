/*
  Permisos del Contact Center (v13).

  Cada persona tiene un rol base (users.role: owner · editor · supervisor · agent · backoffice) y, opcionalmente,
  un rol personalizado del Contact Center (users.cc_role_id) que REEMPLAZA los permisos del rol base por los que
  elija el administrador. El rol base sigue decidiendo lo de siempre (bandeja, licencias, equipo); los permisos
  deciden los módulos nuevos: campañas, supervisión, reportes, backoffice, calidad, marcador, flujos y plantillas.

  Ajustes de acceso por Contact Center (contact_centers.settings_json):
    mfa_required    sus usuarios deben usar verificación en dos pasos (TOTP)
    single_session  una sola sesión abierta por persona (al entrar se cierran las demás)
    break_alert_min alerta a supervisión cuando un descanso pasa de N minutos
*/
import type { ContactCenterRow, UserRow } from '../db/types'
import { parseJson } from '../db/types'

export const PERMS = [
  'workspace', // atender: bandeja, estados, tipificar, derivar casos
  'supervision.view', // supervisión en vivo
  'supervision.act', // forzar estados, mensajes, susurrar, intervenir
  'campaigns.manage', // campañas, tipificaciones y formularios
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
  supervisor: ['workspace', 'supervision.view', 'supervision.act', 'reports.view', 'backoffice.cases', 'quality.evaluate', 'dialer.manage'],
  agent: ['workspace'],
  backoffice: ['backoffice.cases'],
}

/** Roles base que se pueden asignar dentro de un Contact Center */
export const CC_BASE_ROLES = ['agent', 'supervisor', 'backoffice', 'editor'] as const

export interface CcSettings {
  mfa_required: boolean
  single_session: boolean
  break_alert_min: number
}

export function ccSettings(cc: Pick<ContactCenterRow, 'settings_json'> | null | undefined): CcSettings {
  const s = parseJson<Partial<CcSettings>>(cc?.settings_json, {})
  return {
    mfa_required: s.mfa_required === true,
    single_session: s.single_session === true,
    break_alert_min: Math.max(1, Math.min(240, Math.floor(Number(s.break_alert_min ?? 10)) || 10)),
  }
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
