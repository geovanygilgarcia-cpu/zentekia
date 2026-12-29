/*
  Agendas (v23): llamadas acordadas con un contacto, a una hora, para un asesor o para la cola de la campaña.
  Una persona tiene a lo más una agenda pendiente por campaña: la nueva reemplaza a la anterior.
*/
export interface AgendaRow {
  id: string
  tenant_id: string
  cc_id: string
  campaign_id: string
  person_id: string
  /** null = la cola de la campaña */
  user_id: string | null
  due_at: number
  tz: string
  note: string | null
  status: 'pending' | 'calling' | 'done' | 'canceled'
  call_id: string | null
  notified_at: number | null
  created_by: string
  created_at: number
  closed_at: number | null
  /** De dónde salió, si no la creó una persona: dejó un mensaje de voz, pidió que le devolvieran la llamada o colgó sin dejar nada */
  source: 'voicemail' | 'callback' | 'missed' | null
  voice_call_id: string | null
}
export interface AgendaItem extends AgendaRow {
  campaign: string
  config_json: string
  person_name: string | null
  phone: string
  user_name: string | null
  /** Mensaje de voz que se puede oír */
  recording_id: string | null
  recording_sec: number | null
}
/** Después de este tiempo sin atenderse, la agenda está vencida y la ve el supervisor */
export const OVERDUE_MS = 5 * 60_000

const SELECT = `SELECT a.*, c.name AS campaign, c.config_json, p.name AS person_name, p.phone, COALESCE(u.name, u.email) AS user_name, r.id AS recording_id, r.duration_sec AS recording_sec
  FROM cc_agenda a JOIN cc_campaigns c ON c.tenant_id = a.tenant_id AND c.id = a.campaign_id
  JOIN cc_people p ON p.tenant_id = a.tenant_id AND p.id = a.person_id LEFT JOIN users u ON u.tenant_id = a.tenant_id AND u.id = a.user_id
  LEFT JOIN cc_recordings r ON a.source = 'voicemail' AND r.id = (SELECT x.id FROM cc_recordings x WHERE x.tenant_id = a.tenant_id AND x.call_id = a.voice_call_id AND x.status IN ('remote','stored') ORDER BY x.created_at DESC LIMIT 1)`

export class AgendaRepo {
  constructor(
    private db: D1Database,
    readonly tenantId: string,
    readonly ccId: string,
  ) {}
  private q(sql: string, ...v: unknown[]) {
    return this.db.prepare(sql).bind(...v)
  }
  async create(a: Pick<AgendaRow, 'campaign_id' | 'person_id' | 'user_id' | 'due_at' | 'tz' | 'note' | 'created_by'>): Promise<string> {
    const id = crypto.randomUUID()
    const t = Date.now()
    await this.db.batch([
      this.q("UPDATE cc_agenda SET status = 'canceled', closed_at = ? WHERE tenant_id = ? AND campaign_id = ? AND person_id = ? AND status = 'pending'", t, this.tenantId, a.campaign_id, a.person_id),
      this.q(
        "INSERT INTO cc_agenda (id, tenant_id, cc_id, campaign_id, person_id, user_id, due_at, tz, note, status, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)",
        id, this.tenantId, this.ccId, a.campaign_id, a.person_id, a.user_id, a.due_at, a.tz, a.note, a.created_by, t,
      ),
    ])
    return id
  }
  /**
   * Pendiente que deja quien llamó y nadie contestó. Si ya tenía una agenda en la campaña no se pierde lo acordado:
   * se le suma la nota y se adelanta si hace falta.
   */
  async fromCall(a: Pick<AgendaRow, 'campaign_id' | 'person_id' | 'due_at' | 'tz' | 'note' | 'source'> & { call_id: string }) {
    // Colgó sin decir nada: si ya hay un pendiente con esa persona, no lo cambia ni lo adelanta
    if (a.source === 'missed' && (await this.q("SELECT 1 FROM cc_agenda WHERE tenant_id = ? AND campaign_id = ? AND person_id = ? AND status = 'pending'", this.tenantId, a.campaign_id, a.person_id).first())) return
    const r = await this.q(
      `UPDATE cc_agenda SET note = substr(? || CASE WHEN note IS NULL THEN '' ELSE ' · ' || note END, 1, 500), due_at = MIN(due_at, ?), notified_at = NULL, source = CASE WHEN source = 'voicemail' THEN source ELSE ? END, voice_call_id = CASE WHEN ? = 'voicemail' OR voice_call_id IS NULL THEN ? ELSE voice_call_id END
       WHERE tenant_id = ? AND campaign_id = ? AND person_id = ? AND status = 'pending'`,
      a.note, a.due_at, a.source, a.source, a.call_id, this.tenantId, a.campaign_id, a.person_id,
    ).run()
    if (r.meta.changes) return
    await this.q(
      "INSERT INTO cc_agenda (id, tenant_id, cc_id, campaign_id, person_id, user_id, due_at, tz, note, status, created_by, created_at, source, voice_call_id) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, 'pending', 'system', ?, ?, ?)",
      crypto.randomUUID(), this.tenantId, this.ccId, a.campaign_id, a.person_id, a.due_at, a.tz, a.note, Date.now(), a.source, a.call_id,
    ).run()
  }
  get(id: string) {
    return this.q(`${SELECT} WHERE a.tenant_id = ? AND a.cc_id = ? AND a.id = ?`, this.tenantId, this.ccId, id).first<AgendaItem>()
  }
  /** Pendientes, por hora. userId = solo las suyas y las de la cola */
  async pending(f: { userId?: string | null; before?: number; campaignId?: string | null; limit?: number } = {}): Promise<AgendaItem[]> {
    const where = ["a.tenant_id = ? AND a.cc_id = ? AND a.status = 'pending' AND c.status = 'active'"]
    const v: unknown[] = [this.tenantId, this.ccId]
    if (f.userId) where.push('(a.user_id = ? OR a.user_id IS NULL)'), v.push(f.userId)
    if (f.before) where.push('a.due_at <= ?'), v.push(f.before)
    if (f.campaignId) where.push('a.campaign_id = ?'), v.push(f.campaignId)
    return (await this.q(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY a.due_at LIMIT ?`, ...v, f.limit ?? 200).all<AgendaItem>()).results
  }
  async update(id: string, f: { due_at: number; tz: string; user_id: string | null; note: string | null }) {
    await this.q("UPDATE cc_agenda SET due_at = ?, tz = ?, user_id = ?, note = ?, notified_at = NULL WHERE tenant_id = ? AND id = ? AND status = 'pending'", f.due_at, f.tz, f.user_id, f.note, this.tenantId, id).run()
  }
  /** Aparta la agenda para llamar: solo uno la toma */
  async take(id: string): Promise<boolean> {
    return (await this.q("UPDATE cc_agenda SET status = 'calling', closed_at = ? WHERE tenant_id = ? AND id = ? AND status = 'pending'", Date.now(), this.tenantId, id).run()).meta.changes > 0
  }
  /** La llamada salió (con su id) o no se pudo hacer (null: vuelve a quedar pendiente) */
  async settle(id: string, callId: string | null) {
    await this.q("UPDATE cc_agenda SET status = ?, call_id = ?, closed_at = ? WHERE tenant_id = ? AND id = ? AND status = 'calling'", callId ? 'done' : 'pending', callId, callId ? Date.now() : null, this.tenantId, id).run()
  }
  async cancel(id: string) {
    await this.q("UPDATE cc_agenda SET status = 'canceled', closed_at = ? WHERE tenant_id = ? AND id = ? AND status = 'pending'", Date.now(), this.tenantId, id).run()
  }
  async markNotified(id: string): Promise<boolean> {
    return (await this.q("UPDATE cc_agenda SET notified_at = ? WHERE tenant_id = ? AND id = ? AND notified_at IS NULL", Date.now(), this.tenantId, id).run()).meta.changes > 0
  }
  /** Ya se le atendió por otro lado (llamó él, o le marcaron antes): las que ya tocaban se cierran */
  async closeDue(campaignId: string, personId: string) {
    await this.q("UPDATE cc_agenda SET status = 'done', closed_at = ? WHERE tenant_id = ? AND campaign_id = ? AND person_id = ? AND status = 'pending' AND due_at <= ?", Date.now(), this.tenantId, campaignId, personId, Date.now()).run()
  }
}
