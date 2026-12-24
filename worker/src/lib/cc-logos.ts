/*
  Logos (v26). El del Contact Center está en cc_logos; los de campañas y proyectos, en cc_owner_logos. En el formulario
  del asesor sale el de la campaña; sin él, el de su proyecto y, sin ese, el del Contact Center.
*/
import { z } from 'zod'
import { parseJson, type ContactCenterRow } from '../db/types'
import type { CampaignRow } from '../db/cc-ops-repo'
import { fail } from './http'

const MAX_LOGO = 200_000
/** Tope de la solicitud que trae un logo */
export const LOGO_REQUEST = 300_000
/** data URL de PNG, JPG o WEBP */
export const logoBody = z.string().max(Math.ceil(MAX_LOGO * 1.4))

/** Data URL → bytes. Solo imágenes de mapa de bits, y que de verdad lo sean */
export function decodeLogo(dataUrl: string): { type: string; bytes: Uint8Array } | null {
  const mm = dataUrl.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/)
  if (!mm) return null
  let bin: string
  try {
    bin = atob(mm[2]!)
  } catch {
    return null
  }
  const ok = mm[1] === 'image/png' ? bin.startsWith('\x89PNG') : mm[1] === 'image/jpeg' ? bin.startsWith('\xff\xd8\xff') : bin.startsWith('RIFF') && bin.slice(8, 12) === 'WEBP'
  return ok ? { type: mm[1]!, bytes: Uint8Array.from(bin, (c) => c.charCodeAt(0)) } : null
}

export function checkLogo(dataUrl: string) {
  const img = decodeLogo(dataUrl)
  if (!img) return fail(400, 'logo_type', 'El logo debe ser una imagen PNG, JPG o WEBP.')
  if (img.bytes.length > MAX_LOGO) fail(400, 'logo_size', 'El logo pesa demasiado. Usa una imagen más chica.')
}

/** Guarda el logo de una campaña o un proyecto (null lo quita) */
export async function saveOwnerLogo(db: D1Database, cc: ContactCenterRow, ownerId: string, logo: string | null) {
  if (logo) checkLogo(logo)
  const q = logo
    ? db.prepare('INSERT OR REPLACE INTO cc_owner_logos (tenant_id, cc_id, owner_id, data_url, updated_at) VALUES (?, ?, ?, ?, ?)').bind(cc.tenant_id, cc.id, ownerId, logo, Date.now())
    : db.prepare('DELETE FROM cc_owner_logos WHERE tenant_id = ? AND cc_id = ? AND owner_id = ?').bind(cc.tenant_id, cc.id, ownerId)
  await q.run()
}

/** Direcciones (sin la base de la API) de los logos del Contact Center */
export async function logosOf(db: D1Database, cc: ContactCenterRow) {
  const rows = await db.prepare('SELECT owner_id, updated_at FROM cc_owner_logos WHERE tenant_id = ? AND cc_id = ?').bind(cc.tenant_id, cc.id).all<{ owner_id: string; updated_at: number }>()
  const by = new Map(rows.results.map((r) => [r.owner_id, r.updated_at]))
  const own = (id: string | null | undefined) => (id && by.has(id) ? `cc/logo?cc=${cc.id}&of=${id}&v=${by.get(id)}` : null)
  const v = parseJson<{ logo_v?: number | null }>(cc.settings_json, {}).logo_v
  return { own, campaign: (c: Pick<CampaignRow, 'id' | 'project_id'>) => own(c.id) ?? own(c.project_id) ?? (v ? `cc/logo?cc=${cc.id}&v=${v}` : null) }
}
