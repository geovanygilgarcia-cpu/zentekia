/*
  Recuperar la contraseña por correo.
    Superadmin               → a su correo (es su usuario).
    Dueño y administradores  → a su correo de recuperación (users.recovery_email, confirmado con un código desde
    del cliente o del CC       «Mi cuenta») o, si entran con correo, a ese mismo.
    Asesores, supervisores   → no: se la restablece su administrador (POST team/:id/password).
    y backoffice
*/
import type { Env } from '../env'
import { PlatformRepo } from '../db/platform-repo'
import type { TenantRow, UserRow } from '../db/types'
import { sendEmail } from '../lib/email'
import { adminUrl, portalUrl } from '../lib/hosts'
import { randomToken, sha256Hex } from '../lib/http'
import { productsOf } from '../lib/products'

export const RESET_TTL_MS = 30 * 60_000

/** El nombre de un Contact Center no lleva punto: jefe@nieves es un usuario, ana@nieves.com es un correo */
export const loginIsEmail = (login: string) => (login.split('@')[1] ?? '').includes('.')

export const canRecover = (u: UserRow, kind: 'admin' | 'portal') =>
  u.status === 'active' && (kind === 'admin' ? u.role === 'superadmin' : u.role === 'owner' || u.role === 'editor')

function recoveryAddress(u: UserRow, kind: 'admin' | 'portal'): string | null {
  if (kind === 'admin') return u.email
  return u.recovery_email || (loginIsEmail(u.email) ? u.email : null)
}

/** Manda la liga de un solo uso. No hace nada si la persona no puede recuperarla o no tiene a dónde mandarla. */
export async function sendResetLink(env: Env, url: URL, user: UserRow | null, kind: 'admin' | 'portal', tenant: TenantRow | null, ip: string): Promise<void> {
  if (!env.RESEND_API_KEY || !user || !canRecover(user, kind)) return
  const to = recoveryAddress(user, kind)
  if (!to) return
  const repo = new PlatformRepo(env.DB)
  const token = randomToken(32)
  await repo.insertOneTime({ token_hash: await sha256Hex(token), kind: 'reset', user_id: user.id, tenant_id: tenant?.id ?? null, data: null, expires_at: Date.now() + RESET_TTL_MS })
  const toCc = Boolean(tenant && (user.cc_id || !productsOf(tenant).va))
  const app = tenant ? `${portalUrl(env, url, tenant.slug)}${toCc ? 'cc/' : ''}` : adminUrl(env, url)
  const where = !tenant ? 'del panel de Zentekia' : toCc ? `del Contact Center de ${tenant.name}` : `del portal de ${tenant.name}`
  // El token va en el fragmento (#): no viaja en logs de servidores ni en el Referer
  const sent = await sendEmail(
    env,
    [to],
    `Recupera tu contraseña · ${tenant ? 'Zentekia' : 'Zentekia Admin'}`,
    `Hola,\n\nAlguien pidió cambiar la contraseña ${where} para ${user.email}.\n\nEntra aquí para crear una nueva (la liga sirve una sola vez y vence en 30 minutos):\n${app}#/recuperar/${token}\n\nSi no fuiste tú, ignora este correo: tu contraseña no cambia.`,
  )
  if (!sent) console.error('reset_email_failed', user.id)
  await repo.audit({ actor_id: user.id, actor_email: user.email, tenant_id: tenant?.id ?? null, action: 'auth.reset_requested', detail: { sent }, ip })
}
