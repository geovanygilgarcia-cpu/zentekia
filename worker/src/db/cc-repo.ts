/*
  Contact Centers de un cliente (v12). Cada cliente puede tener varios; solo el superadmin los da de alta.
  Cada uno tiene un nombre único en toda la plataforma, que es el dominio de sus usuarios (asesor1@nieves),
  sus propias licencias (se cobran por Contact Center), usuarios simultáneos y modo con o sin IA.
*/
import { parseJson, type ContactCenterRow } from './types'
import { DEFAULT_SEAT_PRICE_MICRO, isLicensedRole } from '../lib/products'

export class ContactCenterRepo {
  constructor(private db: D1Database) {}

  private q(sql: string, ...params: unknown[]) {
    return this.db.prepare(sql).bind(...params)
  }

  list(tenantId: string) {
    return this.q('SELECT * FROM contact_centers WHERE tenant_id = ? ORDER BY created_at', tenantId)
      .all<ContactCenterRow>()
      .then((r) => r.results)
  }
  /** Contact Centers de varios clientes a la vez (cierre de periodo) */
  all() {
    return this.q("SELECT * FROM contact_centers WHERE status = 'active' ORDER BY tenant_id, created_at")
      .all<ContactCenterRow>()
      .then((r) => r.results)
  }
  byId(tenantId: string, id: string) {
    return this.q('SELECT * FROM contact_centers WHERE tenant_id = ? AND id = ?', tenantId, id).first<ContactCenterRow>()
  }
  /** Por nombre en toda la plataforma (entrada única: asesor1@nieves → nieves) */
  byName(name: string) {
    return this.q('SELECT * FROM contact_centers WHERE name = ?', name).first<ContactCenterRow>()
  }

  async create(c: Omit<ContactCenterRow, 'id' | 'created_at' | 'status'>): Promise<string> {
    const id = crypto.randomUUID()
    await this.q(
      "INSERT INTO contact_centers (id, tenant_id, name, label, ai, seats, seat_price_micro, concurrent, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)",
      id, c.tenant_id, c.name, c.label, c.ai, c.seats, c.seat_price_micro, c.concurrent, Date.now(),
    ).run()
    return id
  }

  async update(tenantId: string, id: string, f: Partial<Pick<ContactCenterRow, 'name' | 'label' | 'ai' | 'seats' | 'seat_price_micro' | 'concurrent' | 'status' | 'settings_json'>>) {
    const sets: string[] = []
    const vals: unknown[] = []
    for (const [k, v] of Object.entries(f)) {
      if (v === undefined) continue
      sets.push(`${k} = ?`)
      vals.push(v)
    }
    if (!sets.length) return
    await this.q(`UPDATE contact_centers SET ${sets.join(', ')} WHERE tenant_id = ? AND id = ?`, ...vals, tenantId, id).run()
  }

  /** Al renombrar: asesor1@viejo pasa a asesor1@nuevo (solo usuarios de ese Contact Center o del cliente) */
  async renameLogins(tenantId: string, from: string, to: string) {
    await this.q('UPDATE users SET email = substr(email, 1, length(email) - ?) || ? WHERE tenant_id = ? AND email LIKE ?', from.length, to, tenantId, `%@${from}`).run()
  }

  /** Personas de un Contact Center que ocupan licencia (asesores y supervisores) */
  async seatsUsed(tenantId: string, ccId: string): Promise<number> {
    const r = await this.q('SELECT role FROM users WHERE tenant_id = ? AND cc_id = ?', tenantId, ccId).all<{ role: string }>()
    return r.results.filter((u) => isLicensedRole(u.role)).length
  }

  /** Personas «En línea» en ese Contact Center */
  async onlineCount(tenantId: string, ccId: string): Promise<number> {
    const r = await this.q(
      `SELECT COUNT(*) AS n FROM agent_presence p JOIN users u ON u.tenant_id = p.tenant_id AND u.id = p.user_id AND u.status = 'active'
       WHERE p.tenant_id = ? AND p.status = 'online' AND u.cc_id = ?`,
      tenantId, ccId,
    ).first<{ n: number }>()
    return r?.n ?? 0
  }
}

/** Lo que ve el portal y el admin de un Contact Center */
export function publicCc(c: ContactCenterRow, extra: { seats_used?: number; online?: number } = {}) {
  return {
    id: c.id,
    name: c.name,
    label: c.label,
    display_name: c.label || c.name,
    /** Versión del logo (GET cc/logo?v=); null = sin logo */
    logo_v: parseJson<{ logo_v?: number | null }>(c.settings_json, {}).logo_v ?? null,
    ai: Boolean(c.ai),
    seats: c.seats,
    seat_price_micro: c.seat_price_micro,
    effective_seat_price_micro: c.seat_price_micro ?? DEFAULT_SEAT_PRICE_MICRO,
    concurrent: c.concurrent,
    status: c.status,
    created_at: c.created_at,
    ...extra,
  }
}
