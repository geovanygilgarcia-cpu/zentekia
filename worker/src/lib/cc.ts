/*
  Contact Center «actual» de una petición (v12).
    - Usuario de un Contact Center (users.cc_id): siempre el suyo, no puede ver otros.
    - Dueño o administrador del cliente (cc_id null): el que elija en /cc/ (encabezado X-CC o ?cc=), o ninguno = todos.
*/
import type { ContactCenterRow, TenantRow, UserRow } from '../db/types'
import { ContactCenterRepo } from '../db/cc-repo'
import { fail } from './http'

export async function currentCc(db: D1Database, tenant: TenantRow, user: Pick<UserRow, 'cc_id'>, request: Request, url: URL): Promise<ContactCenterRow | null> {
  const repo = new ContactCenterRepo(db)
  if (user.cc_id) {
    const own = await repo.byId(tenant.id, user.cc_id)
    if (!own || own.status !== 'active') fail(403, 'cc_disabled', 'Tu Contact Center no está activo. Contacta a tu administrador.')
    return own!
  }
  const want = request.headers.get('X-CC') || url.searchParams.get('cc')
  if (!want) return null
  const c = await repo.byId(tenant.id, want)
  if (!c) fail(404, 'cc_not_found', 'Contact Center no encontrado.')
  return c!
}
