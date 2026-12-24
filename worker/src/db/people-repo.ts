/*
  Contactos del Contact Center (v21): una persona por teléfono, común a llamadas y WhatsApp.

    cc_people    la persona: teléfono E.164 (único por Contact Center), nombre, correo y propiedades (props_json)
    cc_contacts  su lugar en la lista de UNA campaña: intentos, estado y siguiente llamada (person_id)
    cc_props     propiedades personalizadas del Contact Center (edad, tipo de producto…), con tipo de dato

  Buscar o crear es una sola sentencia contra el índice único: dos llamadas simultáneas nunca crean dos personas.
  La regla de duplicidad es de cada campaña (config.dedup): dentro de su ventana, el mismo teléfono no vuelve a entrar.
*/
import { phoneKey, type ContactRow } from './cc-ops-repo'
import { normPhone, storedPhone } from '../lib/phone'
import { parseJson } from './types'

export interface PersonRow {
  id: string
  tenant_id: string
  cc_id: string
  phone: string
  name: string | null
  email: string | null
  props_json: string
  created_at: number
  updated_at: number
}

export const PROP_TYPES = ['text', 'number', 'date', 'list'] as const
export interface PropRow {
  key: string
  label: string
  type: (typeof PROP_TYPES)[number]
  options_json: string
  created_at: number
}
export interface PropDef {
  key: string
  label: string
  type: (typeof PROP_TYPES)[number]
  options: string[]
}

export interface HistoryEvent {
  type: 'call' | 'conversation' | 'disposition' | 'note' | 'agenda'
  id: string
  at: number
  channel: string
  campaign: string | null
  agent: string | null
  direction?: 'in' | 'out'
  status?: string
  talk_ms?: number | null
  agent_id?: string | null
  summary?: string | null
  messages?: number
  open?: boolean
  due_at?: number
  label?: string
  outcome?: string
  note?: string | null
  form?: Array<{ label: string; value: string }>
}

export type DupAction = 'skip' | 'update' | 'retry'
export interface DedupRule {
  window: number
  unit: 'minutes' | 'hours' | 'days'
  action: DupAction
}
const UNIT_MS = { minutes: 60_000, hours: 3_600_000, days: 86_400_000 }
/** Desde cuándo un teléfono cuenta como duplicado (ventana 0 = siempre) */
export const dedupSince = (r: DedupRule, at = Date.now()) => (r.window ? at - r.window * UNIT_MS[r.unit] : 0)

export interface ImportRow {
  phone: string
  name: string | null
  email: string | null
  /** Todas las columnas de la carga (variables de plantillas de WhatsApp) */
  data: Record<string, string>
  /** Las que son propiedades del contacto */
  props: Record<string, string>
}

/** Última vez que se trabajó un contacto de campaña: con esto se mide la ventana de duplicidad */
const LAST = 'MAX(k.created_at, COALESCE(k.last_at, 0))'
/** Listas que arma el sistema (los contactos que no vienen de un archivo) */
export const autoList = (kind: 'in' | 'man' | 'api', campaignId: string) => `${kind}-${campaignId}`
const LIST_NAME = { in: 'Llamadas entrantes', man: 'Agregados a mano', api: 'API' }

/** Valor de una propiedad según su tipo. null = no es válido para ese tipo */
export function propValue(def: Pick<PropDef, 'type' | 'options'>, raw: string): string | null {
  const v = raw.trim().slice(0, 500)
  if (!v) return ''
  if (def.type === 'number') {
    const n = Number(v.replace(/[$,\s]/g, ''))
    return Number.isFinite(n) ? String(n) : null
  }
  if (def.type === 'date') {
    const dmy = v.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/)
    const iso = dmy ? `${dmy[3]}-${dmy[2]!.padStart(2, '0')}-${dmy[1]!.padStart(2, '0')}` : v.slice(0, 10)
    const t = /^\d{4}-\d{2}-\d{2}$/.test(iso) ? new Date(`${iso}T00:00:00Z`) : null
    return t && !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === iso ? iso : null
  }
  if (def.type === 'list') return def.options.find((o) => o.toLowerCase() === v.toLowerCase()) ?? null
  return v
}

export class PeopleRepo {
  constructor(
    private db: D1Database,
    readonly tenantId: string,
    readonly ccId: string,
  ) {}
  private q(sql: string, ...v: unknown[]) {
    return this.db.prepare(sql).bind(...v)
  }

  /* ---------- propiedades ---------- */
  async props(): Promise<PropDef[]> {
    const r = await this.q('SELECT * FROM cc_props WHERE tenant_id = ? AND cc_id = ? ORDER BY created_at, key', this.tenantId, this.ccId).all<PropRow>()
    return r.results.map((p) => ({ key: p.key, label: p.label, type: p.type, options: JSON.parse(p.options_json) as string[] }))
  }
  async saveProp(p: PropDef) {
    await this.q(
      `INSERT INTO cc_props (tenant_id, cc_id, key, label, type, options_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(tenant_id, cc_id, key) DO UPDATE SET label = excluded.label, type = excluded.type, options_json = excluded.options_json`,
      this.tenantId, this.ccId, p.key, p.label, p.type, JSON.stringify(p.options), Date.now(),
    ).run()
  }
  async deleteProp(key: string) {
    await this.db.batch([
      this.q('DELETE FROM cc_props WHERE tenant_id = ? AND cc_id = ? AND key = ?', this.tenantId, this.ccId, key),
      // key solo lleva a-z, 0-9 y guion bajo
      this.q('UPDATE cc_people SET props_json = json_remove(props_json, ?) WHERE tenant_id = ? AND cc_id = ?', `$.${key}`, this.tenantId, this.ccId),
    ])
  }

  /* ---------- personas ---------- */
  person(id: string) {
    return this.q('SELECT * FROM cc_people WHERE tenant_id = ? AND cc_id = ? AND id = ?', this.tenantId, this.ccId, id).first<PersonRow>()
  }
  byPhone(phone: string) {
    return this.q('SELECT * FROM cc_people WHERE tenant_id = ? AND cc_id = ? AND phone = ?', this.tenantId, this.ccId, phone).first<PersonRow>()
  }
  /** Busca por teléfono o crea. keep = si ya existe, sus datos mandan y solo se llena lo que esté vacío */
  async upsert(phone: string, f: { name?: string | null; email?: string | null; props?: Record<string, string>; keep?: boolean } = {}): Promise<PersonRow> {
    const t = Date.now()
    const name = f.keep ? 'COALESCE(cc_people.name, excluded.name)' : 'COALESCE(excluded.name, cc_people.name)'
    const email = f.keep ? 'COALESCE(cc_people.email, excluded.email)' : 'COALESCE(excluded.email, cc_people.email)'
    const props = f.keep ? 'json_patch(excluded.props_json, cc_people.props_json)' : 'json_patch(cc_people.props_json, excluded.props_json)'
    const r = await this.q(
      `INSERT INTO cc_people (id, tenant_id, cc_id, phone, name, email, props_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(tenant_id, cc_id, phone) DO UPDATE SET name = ${name}, email = ${email}, props_json = ${props}, updated_at = excluded.updated_at RETURNING *`,
      crypto.randomUUID(), this.tenantId, this.ccId, phone, f.name || null, f.email || null, JSON.stringify(f.props ?? {}), t, t,
    ).first<PersonRow>()
    return r!
  }
  /** Cambia los datos. En props, un valor vacío quita la propiedad */
  async update(id: string, f: { name?: string | null; email?: string | null; props?: Record<string, string> }) {
    const patch = Object.fromEntries(Object.entries(f.props ?? {}).map(([k, v]) => [k, v === '' ? null : v]))
    await this.q(
      `UPDATE cc_people SET name = CASE WHEN ? THEN ? ELSE name END, email = CASE WHEN ? THEN ? ELSE email END, props_json = json_patch(props_json, ?), updated_at = ? WHERE tenant_id = ? AND cc_id = ? AND id = ?`,
      f.name === undefined ? 0 : 1, f.name ?? null, f.email === undefined ? 0 : 1, f.email ?? null, JSON.stringify(patch), Date.now(), this.tenantId, this.ccId, id,
    ).run()
    // Los contactos de campaña muestran el mismo nombre y correo
    if (f.name !== undefined || f.email !== undefined)
      await this.q('UPDATE cc_contacts SET name = p.name, email = p.email FROM cc_people p WHERE cc_contacts.tenant_id = ? AND cc_contacts.person_id = ? AND p.id = cc_contacts.person_id', this.tenantId, id).run()
  }

  /**
   * Personas que puede ver quien pregunta. Supervisión y quien maneja listas: todas. Un asesor: las que tiene en curso
   * o ya atendió (llamada, chat o tipificación).
   */
  private visible(userId: string | null): [string, unknown[]] {
    if (!userId) return ['', []]
    return [
      ` AND (EXISTS (SELECT 1 FROM cc_contacts k WHERE k.tenant_id = p.tenant_id AND k.person_id = p.id AND k.assigned_user_id = ?)
         OR EXISTS (SELECT 1 FROM cc_calls k WHERE k.tenant_id = p.tenant_id AND k.cc_id = p.cc_id AND k.to_num = p.phone AND k.agent_user_id = ?)
         OR EXISTS (SELECT 1 FROM conversations k WHERE k.tenant_id = p.tenant_id AND k.person_id = p.id AND k.assignee_user_id = ?)
         OR EXISTS (SELECT 1 FROM cc_dispositions k WHERE k.tenant_id = p.tenant_id AND k.person_id = p.id AND k.user_id = ?)
         OR EXISTS (SELECT 1 FROM cc_agenda k WHERE k.tenant_id = p.tenant_id AND k.person_id = p.id AND k.user_id = ? AND k.status = 'pending'))`,
      [userId, userId, userId, userId, userId],
    ]
  }
  async canSee(id: string, userId: string | null) {
    const [sql, v] = this.visible(userId)
    return Boolean(await this.q(`SELECT 1 FROM cc_people p WHERE p.tenant_id = ? AND p.cc_id = ? AND p.id = ?${sql}`, this.tenantId, this.ccId, id, ...v).first())
  }
  async search(f: { q: string; userId: string | null; offset: number; limit: number }) {
    const [vis, vv] = this.visible(f.userId)
    const where = [`p.tenant_id = ? AND p.cc_id = ?${vis}`]
    const vals: unknown[] = [this.tenantId, this.ccId, ...vv]
    if (f.q) {
      const like = `%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`
      const d = f.q.replace(/\D/g, '')
      where.push(`(p.name LIKE ? ESCAPE '\\' OR p.email LIKE ? ESCAPE '\\'${d.length >= 3 ? ' OR p.phone LIKE ?' : ''})`)
      vals.push(like, like, ...(d.length >= 3 ? [`%${d.slice(-10)}%`] : []))
    }
    const w = where.join(' AND ')
    const [rows, n] = await Promise.all([
      this.q(`SELECT p.* FROM cc_people p WHERE ${w} ORDER BY p.updated_at DESC LIMIT ? OFFSET ?`, ...vals, f.limit, f.offset).all<PersonRow>(),
      this.q(`SELECT COUNT(*) AS n FROM cc_people p WHERE ${w}`, ...vals).first<{ n: number }>(),
    ])
    return { items: rows.results, total: n?.n ?? 0 }
  }

  /* ---------- contactos de campaña ---------- */
  /** Lista del sistema a la que entran los contactos que no vienen de un archivo */
  private systemList(kind: 'in' | 'man' | 'api', campaignId: string) {
    return this.q(
      'INSERT INTO cc_lists (id, tenant_id, cc_id, campaign_id, name, total, created_at) VALUES (?, ?, ?, ?, ?, 0, ?) ON CONFLICT(id) DO NOTHING',
      autoList(kind, campaignId), this.tenantId, this.ccId, campaignId, LIST_NAME[kind], Date.now(),
    ).run()
  }
  /** Contacto más reciente de la persona en la campaña */
  latest(campaignId: string, personId: string) {
    return this.q('SELECT * FROM cc_contacts WHERE tenant_id = ? AND campaign_id = ? AND person_id = ? ORDER BY created_at DESC, id LIMIT 1', this.tenantId, campaignId, personId).first<ContactRow>()
  }
  /** El contacto vigente de la persona en la campaña o uno nuevo, si no hay o ya pasó la ventana de duplicidad */
  async contactFor(campaignId: string, person: PersonRow, rule: DedupRule, kind: 'in' | 'man'): Promise<ContactRow> {
    await this.systemList(kind, campaignId)
    await this.insertContacts(campaignId, autoList(kind, campaignId), [{ phone: person.phone, name: person.name, email: person.email, data: {}, props: {} }], new Set(), rule)
    return (await this.latest(campaignId, person.id))!
  }

  /** Inserta las que no estén duplicadas. La condición va dentro del INSERT: dos cargas a la vez no se pisan */
  private async insertContacts(campaignId: string, listId: string, rows: ImportRow[], excluded: Set<string>, rule: DedupRule): Promise<number> {
    const t = Date.now()
    const src = JSON.stringify(rows.map((r) => ({ id: crypto.randomUUID(), phone: r.phone, tel: storedPhone(r.phone), name: r.name, email: r.email, data: r.data, st: excluded.has(phoneKey(r.phone)) ? 'excluded' : 'pending' })))
    const [ins] = await this.db.batch([
      this.q(
        `INSERT INTO cc_contacts (id, tenant_id, list_id, campaign_id, person_id, name, phone, email, data_json, status, attempts, next_at, created_at)
         SELECT j.value->>'id', p.tenant_id, ?, ?, p.id, COALESCE(j.value->>'name', p.name), j.value->>'tel', COALESCE(j.value->>'email', p.email), j.value->>'data', j.value->>'st', 0, 0, ?
         FROM json_each(?) j JOIN cc_people p ON p.tenant_id = ? AND p.cc_id = ? AND p.phone = j.value->>'phone'
         WHERE NOT EXISTS (SELECT 1 FROM cc_contacts k WHERE k.tenant_id = p.tenant_id AND k.campaign_id = ? AND k.person_id = p.id AND ${LAST} >= ?)`,
        listId, campaignId, t, src, this.tenantId, this.ccId, campaignId, dedupSince(rule, t),
      ),
      // Entró de nuevo (ya pasó su ventana) y seguía pendiente del registro anterior: se cierra el viejo para no llamarle dos veces
      this.q(
        `UPDATE cc_contacts SET status = 'done', last_code = 'reemplazado' WHERE tenant_id = ?1 AND campaign_id = ?2 AND status = 'pending' AND created_at < ?3
           AND person_id IN (SELECT person_id FROM cc_contacts WHERE tenant_id = ?1 AND campaign_id = ?2 AND list_id = ?4 AND created_at = ?3)`,
        this.tenantId, campaignId, t, listId,
      ),
      this.q('UPDATE cc_lists SET total = (SELECT COUNT(*) FROM cc_contacts WHERE tenant_id = ?1 AND list_id = ?2) WHERE tenant_id = ?1 AND id = ?2', this.tenantId, listId),
    ])
    return ins!.meta.changes
  }

  /** Carga de contactos a una campaña (archivo, API o uno solo a mano) aplicando su regla de duplicidad */
  async importRows(campaignId: string, list: { name: string } | { kind: 'man' | 'api' }, rows: ImportRow[], excluded: Set<string>, rule: DedupRule) {
    let listId: string
    if ('kind' in list) {
      await this.systemList(list.kind, campaignId)
      listId = autoList(list.kind, campaignId)
    } else {
      listId = crypto.randomUUID()
      await this.q('INSERT INTO cc_lists (id, tenant_id, cc_id, campaign_id, name, total, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)', listId, this.tenantId, this.ccId, campaignId, list.name, Date.now()).run()
    }
    // El mismo teléfono dos veces en la carga también es duplicado: queda uno
    const uniq = new Map<string, ImportRow>()
    for (const r of rows) {
      const o = uniq.get(r.phone)
      if (!o) uniq.set(r.phone, { ...r, data: { ...r.data }, props: { ...r.props } })
      else if (rule.action !== 'skip') {
        o.name = r.name ?? o.name
        o.email = r.email ?? o.email
        Object.assign(o.data, r.data)
        Object.assign(o.props, r.props)
      }
    }
    const list2 = [...uniq.values()]
    let total = 0
    for (let i = 0; i < list2.length; i += 500) {
      const part = list2.slice(i, i + 500)
      const t = Date.now()
      const since = dedupSince(rule, t)
      const src = JSON.stringify(part)
      await this.q(
        `INSERT INTO cc_people (id, tenant_id, cc_id, phone, name, email, props_json, created_at, updated_at)
         SELECT lower(hex(randomblob(16))), ?1, ?2, j.value->>'phone', j.value->>'name', j.value->>'email', j.value->>'props', ?3, ?3 FROM json_each(?4) j WHERE 1
         ON CONFLICT(tenant_id, cc_id, phone) DO UPDATE SET name = COALESCE(excluded.name, name), email = COALESCE(excluded.email, email), props_json = json_patch(props_json, excluded.props_json), updated_at = excluded.updated_at
         ${rule.action === 'skip' ? `WHERE NOT EXISTS (SELECT 1 FROM cc_contacts k WHERE k.tenant_id = cc_people.tenant_id AND k.campaign_id = ?5 AND k.person_id = cc_people.id AND ${LAST} >= ?6)` : ''}`,
        this.tenantId, this.ccId, t, src, ...(rule.action === 'skip' ? [campaignId, since] : []),
      ).run()
      if (rule.action !== 'skip') await this.refreshDuplicates(campaignId, src, rule.action === 'retry', since)
      total += await this.insertContacts(campaignId, listId, part, excluded, rule)
    }
    if (!total && !('kind' in list)) await this.q('DELETE FROM cc_lists WHERE tenant_id = ? AND id = ?', this.tenantId, listId).run()
    const ex = list2.filter((r) => excluded.has(phoneKey(r.phone))).length
    return { id: total || 'kind' in list ? listId : null, total, excluded: Math.min(ex, total), duplicates: rows.length - total, duplicate_action: rule.action }
  }

  /** Duplicados dentro de la ventana: pone los datos nuevos y, si es «nuevo intento», los regresa a la lista */
  private async refreshDuplicates(campaignId: string, src: string, retry: boolean, since: number) {
    await this.q(
      `UPDATE cc_contacts SET name = COALESCE(j.value->>'name', cc_contacts.name), email = COALESCE(j.value->>'email', cc_contacts.email),
         data_json = json_patch(COALESCE(cc_contacts.data_json, '{}'), j.value->>'data')
         ${retry ? ", status = CASE WHEN cc_contacts.status IN ('in_progress', 'excluded') THEN cc_contacts.status ELSE 'pending' END, attempts = CASE WHEN cc_contacts.status = 'in_progress' THEN cc_contacts.attempts ELSE 0 END, next_at = 0" : ''}
       FROM json_each(?) j, cc_people p
       WHERE p.tenant_id = ? AND p.cc_id = ? AND p.phone = j.value->>'phone' AND cc_contacts.tenant_id = p.tenant_id AND cc_contacts.campaign_id = ? AND cc_contacts.person_id = p.id
         AND cc_contacts.id = (SELECT k.id FROM cc_contacts k WHERE k.tenant_id = p.tenant_id AND k.campaign_id = ? AND k.person_id = p.id AND ${LAST} >= ? ORDER BY k.created_at DESC, k.id LIMIT 1)`,
      src, this.tenantId, this.ccId, campaignId, campaignId, since,
    ).run()
  }

  /**
   * Nombre y correo que dio en la conversación. En un contacto importado solo llenan lo que venía vacío.
   * rename = el asesor decidió si el nombre cambia (sin él, la regla de siempre: solo si llegó por una llamada).
   */
  async identify(c: ContactRow, f: { name: string | null; email: string | null }, rename?: boolean) {
    if (!f.name && !f.email) return
    const own = c.list_id === autoList('in', c.campaign_id) || c.list_id === autoList('man', c.campaign_id)
    const force = rename ?? own
    const name = force ? f.name || c.name : c.name || f.name
    const email = own ? f.email || c.email : c.email || f.email
    if (name !== c.name || email !== c.email) await this.q('UPDATE cc_contacts SET name = ?, email = ? WHERE tenant_id = ? AND id = ?', name, email, this.tenantId, c.id).run()
    const phone = normPhone(c.phone)
    if (!phone) return
    const p = await this.upsert(phone, { keep: true })
    const patch = { ...(name && name !== p.name && (force || !p.name) && { name }), ...(email && email !== p.email && (own || !p.email) && { email }) }
    if (Object.keys(patch).length) await this.update(p.id, patch)
  }

  /* ---------- historial ---------- */
  /** Campañas donde está la persona y cómo va en cada una (su contacto más reciente) */
  async campaignsOf(personId: string) {
    const r = await this.q(
      `SELECT k.id, k.campaign_id, c.name AS campaign, c.status AS campaign_status, k.status, k.attempts, k.next_at, k.last_at, k.last_code, k.created_at
       FROM cc_contacts k JOIN cc_campaigns c ON c.tenant_id = k.tenant_id AND c.id = k.campaign_id
       WHERE k.tenant_id = ? AND k.person_id = ? AND k.id = (SELECT z.id FROM cc_contacts z WHERE z.tenant_id = k.tenant_id AND z.person_id = k.person_id AND z.campaign_id = k.campaign_id ORDER BY z.created_at DESC, z.id LIMIT 1)
       ORDER BY COALESCE(k.last_at, k.created_at) DESC LIMIT 50`,
      this.tenantId, personId,
    ).all<{ id: string; campaign_id: string; campaign: string; campaign_status: string; status: ContactRow['status']; attempts: number; next_at: number; last_at: number | null; last_code: string | null; created_at: number }>()
    return r.results
  }

  /**
   * Historial unificado, de lo más nuevo a lo más viejo: llamadas, conversaciones (chat y WhatsApp), tipificaciones con
   * su formulario y notas. `before` = fecha del último evento que ya se tiene (página siguiente).
   */
  async history(p: PersonRow, f: { channel?: string | null; campaignId?: string | null; before?: number | null; limit: number }): Promise<{ items: HistoryEvent[]; more: boolean }> {
    const before = f.before ?? Number.MAX_SAFE_INTEGER
    const n = f.limit + 1
    const want = (...ch: string[]) => !f.channel || ch.includes(f.channel)
    const camp = (col: string) => (f.campaignId ? ` AND ${col} = ?` : '')
    const cv = f.campaignId ? [f.campaignId] : []
    const kind = (ch: string | null) => (ch === 'whatsapp' ? 'whatsapp' : ch === 'voice' ? 'call' : 'web')
    const out: HistoryEvent[] = []
    const [calls, convs, disps, notes, agenda] = await Promise.all([
      want('call')
        ? this.q(
            `SELECT k.id, k.created_at, k.direction, k.status, k.bridged_at, k.ended_at, k.agent_user_id, c.name AS campaign, COALESCE(u.name, u.email) AS agent
             FROM cc_calls k LEFT JOIN cc_campaigns c ON c.tenant_id = k.tenant_id AND c.id = k.campaign_id LEFT JOIN users u ON u.tenant_id = k.tenant_id AND u.id = k.agent_user_id
             WHERE k.tenant_id = ? AND k.cc_id = ? AND k.to_num = ? AND k.created_at < ?${camp('k.campaign_id')} ORDER BY k.created_at DESC LIMIT ?`,
            this.tenantId, this.ccId, p.phone, before, ...cv, n,
          ).all<{ id: string; created_at: number; direction: 'in' | 'out'; status: string; bridged_at: number | null; ended_at: number | null; campaign: string | null; agent_user_id: string | null; agent: string | null }>()
        : null,
      want('web', 'whatsapp', 'call')
        ? this.q(
            `SELECT v.id, v.started_at, v.ended_at, v.channel, v.summary, v.message_count, c.name AS campaign, COALESCE(u.name, u.email) AS agent
             FROM conversations v LEFT JOIN cc_campaigns c ON c.tenant_id = v.tenant_id AND c.id = v.campaign_id LEFT JOIN users u ON u.tenant_id = v.tenant_id AND u.id = v.assignee_user_id
             WHERE v.tenant_id = ? AND v.person_id = ? AND v.started_at < ?${camp('v.campaign_id')}
               ${!f.channel ? '' : f.channel === 'whatsapp' ? "AND v.channel = 'whatsapp'" : f.channel === 'call' ? "AND v.channel = 'voice'" : "AND COALESCE(v.channel, '') NOT IN ('whatsapp', 'voice')"}
             ORDER BY v.started_at DESC LIMIT ?`,
            this.tenantId, p.id, before, ...cv, n,
          ).all<{ id: string; started_at: number; ended_at: number | null; channel: string | null; summary: string | null; message_count: number; campaign: string | null; agent: string | null }>()
        : null,
      want('call', 'web', 'whatsapp')
        ? this.q(
            `SELECT d.id, d.created_at, d.label, d.outcome, d.note, d.form_json, d.user_id, d.conversation_id, d.campaign_id, v.channel, c.name AS campaign, COALESCE(f.form_json, json_extract(c.config_json, '$.form')) AS fields_json, COALESCE(u.name, u.email) AS agent
             FROM cc_dispositions d LEFT JOIN cc_campaigns c ON c.tenant_id = d.tenant_id AND c.id = d.campaign_id LEFT JOIN users u ON u.tenant_id = d.tenant_id AND u.id = d.user_id
               LEFT JOIN conversations v ON v.tenant_id = d.tenant_id AND v.id = d.conversation_id
               LEFT JOIN cc_form_versions f ON f.tenant_id = d.tenant_id AND f.campaign_id = d.campaign_id AND f.version = d.form_version
             WHERE d.tenant_id = ? AND d.person_id = ? AND d.created_at < ?${camp('d.campaign_id')}
               ${!f.channel ? '' : f.channel === 'call' ? "AND (d.conversation_id IS NULL OR v.channel = 'voice')" : f.channel === 'whatsapp' ? "AND v.channel = 'whatsapp'" : "AND d.conversation_id IS NOT NULL AND COALESCE(v.channel, '') NOT IN ('whatsapp', 'voice')"}
             ORDER BY d.created_at DESC LIMIT ?`,
            this.tenantId, p.id, before, ...cv, n,
          ).all<{ id: string; created_at: number; label: string; outcome: string; note: string | null; form_json: string | null; user_id: string; conversation_id: string | null; channel: string | null; campaign: string | null; fields_json: string | null; agent: string | null }>()
        : null,
      want('note') && !f.campaignId
        ? this.q(
            `SELECT x.id, x.created_at, x.content, COALESCE(u.name, u.email) AS agent FROM cc_person_notes x LEFT JOIN users u ON u.tenant_id = x.tenant_id AND u.id = x.user_id
             WHERE x.tenant_id = ? AND x.person_id = ? AND x.created_at < ? ORDER BY x.created_at DESC LIMIT ?`,
            this.tenantId, p.id, before, n,
          ).all<{ id: string; created_at: number; content: string; agent: string | null }>()
        : null,
      want('call')
        ? this.q(
            `SELECT a.id, a.created_at, a.due_at, a.status, a.note, c.name AS campaign, COALESCE(u.name, u.email) AS agent
             FROM cc_agenda a LEFT JOIN cc_campaigns c ON c.tenant_id = a.tenant_id AND c.id = a.campaign_id LEFT JOIN users u ON u.tenant_id = a.tenant_id AND u.id = a.user_id
             WHERE a.tenant_id = ? AND a.person_id = ? AND a.created_at < ?${camp('a.campaign_id')} ORDER BY a.created_at DESC LIMIT ?`,
            this.tenantId, p.id, before, ...cv, n,
          ).all<{ id: string; created_at: number; due_at: number; status: string; note: string | null; campaign: string | null; agent: string | null }>()
        : null,
    ])
    for (const c of calls?.results ?? [])
      out.push({ type: 'call', id: c.id, at: c.created_at, channel: 'call', campaign: c.campaign, agent: c.agent, direction: c.direction, status: c.status, talk_ms: c.bridged_at && c.ended_at ? c.ended_at - c.bridged_at : null, agent_id: c.agent_user_id })
    for (const v of convs?.results ?? [])
      out.push({ type: 'conversation', id: v.id, at: v.started_at, channel: kind(v.channel), campaign: v.campaign, agent: v.agent, summary: v.summary, messages: v.message_count, open: !v.ended_at })
    for (const d of disps?.results ?? []) {
      const form = parseJson<Record<string, unknown>>(d.form_json, {})
      // Con las etiquetas que tenía el formulario cuando se llenó
      const fields = parseJson<Array<{ key: string; label: string }>>(d.fields_json, [])
      out.push({
        type: 'disposition', id: d.id, at: d.created_at, channel: d.conversation_id ? kind(d.channel) : 'call', campaign: d.campaign, agent: d.user_id === 'system' ? null : d.agent, label: d.label, outcome: d.outcome, note: d.note,
        form: Object.entries(form).map(([k, v]) => ({ label: fields.find((x) => x.key === k)?.label ?? k, value: String(v) })),
      })
    }
    for (const x of notes?.results ?? []) out.push({ type: 'note', id: x.id, at: x.created_at, channel: 'note', campaign: null, agent: x.agent, note: x.content })
    for (const a of agenda?.results ?? []) out.push({ type: 'agenda', id: a.id, at: a.created_at, channel: 'call', campaign: a.campaign, agent: a.agent, status: a.status, note: a.note, due_at: a.due_at })
    out.sort((a, b) => b.at - a.at)
    // La página no parte eventos del mismo instante: la siguiente empieza en lo estrictamente anterior
    let end = Math.min(f.limit, out.length)
    while (end > 0 && end < out.length && out[end]!.at === out[end - 1]!.at) end++
    return { items: out.slice(0, end), more: out.length > end }
  }

  /* ---------- notas ---------- */
  async addNote(personId: string, userId: string, text: string) {
    await this.q('INSERT INTO cc_person_notes (id, tenant_id, person_id, user_id, content, created_at) VALUES (?, ?, ?, ?, ?, ?)', crypto.randomUUID(), this.tenantId, personId, userId, text, Date.now()).run()
  }
}

/**
 * Liga una conversación (WhatsApp o chat) con la persona de su teléfono. Se llama cuando se conoce o cambia el teléfono.
 * Solo canales de un Contact Center: los asistentes del portal no tienen contactos.
 */
export async function linkConversation(db: D1Database, tenantId: string, convId: string) {
  const c = await db
    .prepare('SELECT c.contact_phone, c.contact_name, c.contact_email, a.cc_id FROM conversations c JOIN agents a ON a.tenant_id = c.tenant_id AND a.id = c.agent_id WHERE c.tenant_id = ? AND c.id = ?')
    .bind(tenantId, convId)
    .first<{ contact_phone: string | null; contact_name: string | null; contact_email: string | null; cc_id: string | null }>()
  const phone = c?.cc_id ? normPhone(c.contact_phone) : null
  if (!phone) return
  const p = await new PeopleRepo(db, tenantId, c!.cc_id!).upsert(phone, { name: c!.contact_name, email: c!.contact_email, keep: true })
  await db.prepare('UPDATE conversations SET person_id = ? WHERE tenant_id = ? AND id = ?').bind(p.id, tenantId, convId).run()
}
