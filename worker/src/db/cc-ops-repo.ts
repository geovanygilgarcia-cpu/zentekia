/*
  Operación del Contact Center (v13) de UN cliente: campañas, tipificaciones, estados del agente, roles,
  casos de backoffice, calidad, marcador (listas, contactos, exclusiones), flujos y envíos programados.
  Igual que TenantRepo: toda consulta lleva "tenant_id = ?" con el id fijado al construirlo (sale de la sesión).
  Las tablas que son de un Contact Center llevan además cc_id; las rutas siempre pasan el del usuario.
*/

export interface CampaignRow {
  id: string
  tenant_id: string
  cc_id: string
  name: string
  status: 'draft' | 'active' | 'paused' | 'archived'
  config_json: string
  project_id?: string | null
  /** v15: el marcador automático corre (1) o está en pausa (0); último ciclo */
  dialer_running?: number
  dialer_tick_at?: number
  /** v22: versión vigente del formulario (0 = nunca ha tenido) */
  form_version?: number
  /** v26: formulario compartido que usa (cc_forms) */
  form_id?: string | null
  created_at: number
  updated_at: number
}

/** v26: formulario que pueden usar varias campañas */
export interface FormRow {
  id: string
  tenant_id: string
  cc_id: string
  name: string
  form_json: string
  version: number
  created_at: number
  updated_at: number
}

export interface ProjectRow {
  id: string
  tenant_id: string
  cc_id: string
  name: string
  description: string | null
  status: 'active' | 'archived'
  created_at: number
  updated_at: number
}

export interface DispositionRow {
  id: string
  cc_id: string | null
  campaign_id: string | null
  conversation_id: string | null
  contact_id: string | null
  user_id: string
  code: string
  label: string
  outcome: string
  form_json: string | null
  note: string | null
  created_at: number
  /** v22: versión del formulario con la que se llenó y llamada que se tipificó */
  form_version?: number | null
  call_id?: string | null
}

export interface StateLogRow {
  id: string
  cc_id: string | null
  user_id: string
  state: string
  started_at: number
  ended_at: number | null
  by_user_id: string | null
}

export interface CcRoleRow {
  id: string
  cc_id: string
  name: string
  base_role: string
  perms_json: string
  created_at: number
}

export interface CaseRow {
  id: string
  cc_id: string
  number: number
  subject: string
  origin: string
  conversation_id: string | null
  campaign_id: string | null
  status: 'new' | 'in_progress' | 'pending_customer' | 'resolved'
  priority: 'low' | 'normal' | 'high'
  sla_hours: number
  due_at: number
  assignee_user_id: string | null
  created_by: string
  summary: string | null
  form_json: string | null
  created_at: number
  updated_at: number
  resolved_at: number | null
}

export interface CaseEventRow {
  id: string
  case_id: string
  user_id: string | null
  kind: 'comment' | 'status' | 'contact' | 'assign' | 'created'
  content: string
  created_at: number
}

export interface QaFormRow {
  id: string
  cc_id: string
  name: string
  criteria_json: string
  created_at: number
}

export interface QaEvalRow {
  id: string
  cc_id: string
  form_id: string
  conversation_id: string
  agent_user_id: string | null
  evaluator_id: string
  scores_json: string
  score: number
  comment: string | null
  created_at: number
}

export interface ListRow {
  id: string
  cc_id: string
  campaign_id: string
  name: string
  total: number
  created_at: number
}

export interface ContactRow {
  id: string
  list_id: string
  campaign_id: string
  name: string | null
  phone: string | null
  email: string | null
  data_json: string | null
  /** v23: scheduled = tiene una llamada agendada · exhausted = se acabaron sus intentos */
  status: 'pending' | 'in_progress' | 'done' | 'failed' | 'excluded' | 'scheduled' | 'exhausted'
  attempts: number
  next_at: number
  last_at: number | null
  last_code: string | null
  assigned_user_id: string | null
  conversation_id: string | null
  created_at: number
  /** v21: la persona (cc_people); null si no tiene un teléfono válido */
  person_id?: string | null
}

export interface FlowRow {
  id: string
  cc_id: string
  name: string
  draft_json: string
  published_json: string | null
  version: number
  published_at: number | null
  created_at: number
  updated_at: number
}

export interface ReportScheduleRow {
  id: string
  tenant_id: string
  cc_id: string
  campaign_id: string | null
  project_id?: string | null
  emails_json: string
  frequency: 'daily' | 'weekly' | 'monthly'
  last_sent_at: number | null
  created_by: string | null
  created_at: number
}

/** Llave de un teléfono para la lista de exclusión: los últimos 10 dígitos (+52 55 1234 5678 = 5512345678) */
export const phoneKey = (phone: string | null | undefined) => (phone || '').replace(/\D/g, '').slice(-10)

/** Llamadas de salida que ya se le hicieron hoy a la persona en la campaña (c = cc_contacts). Lleva un parámetro: el inicio del día */
export const CALLS_TODAY = `(SELECT COUNT(*) FROM cc_calls k WHERE k.tenant_id = c.tenant_id AND k.direction = 'out' AND k.created_at >= ?
  AND (k.contact_id = c.id OR (c.person_id IS NOT NULL AND k.contact_id IN (SELECT z.id FROM cc_contacts z WHERE z.tenant_id = c.tenant_id AND z.person_id = c.person_id AND z.campaign_id = c.campaign_id))))`

export class CcOpsRepo {
  constructor(
    private db: D1Database,
    readonly tenantId: string,
  ) {
    if (!tenantId) throw new Error('CcOpsRepo requiere tenantId')
  }

  private q(sql: string, ...params: unknown[]) {
    return this.db.prepare(sql).bind(...params)
  }
  private async all<T>(sql: string, ...params: unknown[]): Promise<T[]> {
    return (await this.q(sql, ...params).all<T>()).results
  }

  /** Consecutivo por cliente (número de caso) en una sola sentencia */
  async next(k: string): Promise<number> {
    const r = await this.q(
      'INSERT INTO cc_counters (tenant_id, k, n) VALUES (?, ?, 1) ON CONFLICT(tenant_id, k) DO UPDATE SET n = n + 1 RETURNING n',
      this.tenantId, k,
    ).first<{ n: number }>()
    return r?.n ?? 1
  }

  /* ---------- campañas ---------- */
  campaigns(ccId: string) {
    return this.all<CampaignRow>("SELECT * FROM cc_campaigns WHERE tenant_id = ? AND cc_id = ? AND status <> 'archived' ORDER BY created_at", this.tenantId, ccId)
  }
  campaign(ccId: string | null, id: string) {
    if (!ccId) return this.q('SELECT * FROM cc_campaigns WHERE tenant_id = ? AND id = ?', this.tenantId, id).first<CampaignRow>()
    return this.q('SELECT * FROM cc_campaigns WHERE tenant_id = ? AND cc_id = ? AND id = ?', this.tenantId, ccId, id).first<CampaignRow>()
  }
  /** Campañas activas de todo el cliente (para saber a qué campaña pertenece un canal) */
  activeCampaigns() {
    return this.all<CampaignRow>("SELECT * FROM cc_campaigns WHERE tenant_id = ? AND status = 'active' ORDER BY created_at", this.tenantId)
  }
  async createCampaign(ccId: string, name: string, configJson: string, projectId: string | null = null): Promise<string> {
    const id = crypto.randomUUID()
    const t = Date.now()
    await this.q("INSERT INTO cc_campaigns (id, tenant_id, cc_id, name, status, config_json, project_id, created_at, updated_at) VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?)", id, this.tenantId, ccId, name, configJson, projectId, t, t).run()
    return id
  }
  /** Ids de las campañas de un proyecto (incluye archivadas: los reportes históricos las cuentan) */
  async campaignIdsOfProject(ccId: string, projectId: string): Promise<string[]> {
    return (await this.all<{ id: string }>('SELECT id FROM cc_campaigns WHERE tenant_id = ? AND cc_id = ? AND project_id = ?', this.tenantId, ccId, projectId)).map((r) => r.id)
  }
  /** Todas las campañas del Contact Center con su proyecto (para los reportes por campaña y proyecto) */
  allCampaigns(ccId: string) {
    return this.all<CampaignRow>('SELECT * FROM cc_campaigns WHERE tenant_id = ? AND cc_id = ? ORDER BY created_at', this.tenantId, ccId)
  }

  /* ---------- proyectos ---------- */
  projects(ccId: string, withArchived = false) {
    return this.all<ProjectRow>(`SELECT * FROM cc_projects WHERE tenant_id = ? AND cc_id = ?${withArchived ? '' : " AND status = 'active'"} ORDER BY name COLLATE NOCASE`, this.tenantId, ccId)
  }
  project(ccId: string, id: string) {
    return this.q('SELECT * FROM cc_projects WHERE tenant_id = ? AND cc_id = ? AND id = ?', this.tenantId, ccId, id).first<ProjectRow>()
  }
  async createProject(ccId: string, name: string, description: string | null): Promise<string> {
    const id = crypto.randomUUID()
    const t = Date.now()
    await this.q("INSERT INTO cc_projects (id, tenant_id, cc_id, name, description, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'active', ?, ?)", id, this.tenantId, ccId, name, description, t, t).run()
    return id
  }
  async updateProject(ccId: string, id: string, f: { name?: string; description?: string | null; status?: ProjectRow['status'] }) {
    const sets: string[] = ['updated_at = ?']
    const vals: unknown[] = [Date.now()]
    for (const [k, v] of Object.entries(f)) {
      if (v === undefined) continue
      sets.push(`${k} = ?`)
      vals.push(v)
    }
    await this.q(`UPDATE cc_projects SET ${sets.join(', ')} WHERE tenant_id = ? AND cc_id = ? AND id = ?`, ...vals, this.tenantId, ccId, id).run()
  }
  /** Campañas que no están archivadas, por proyecto (para no archivar un proyecto con campañas vivas) */
  async liveCampaignsOfProject(ccId: string, projectId: string): Promise<number> {
    const r = await this.q("SELECT COUNT(*) AS n FROM cc_campaigns WHERE tenant_id = ? AND cc_id = ? AND project_id = ? AND status IN ('active', 'paused')", this.tenantId, ccId, projectId).first<{ n: number }>()
    return r?.n ?? 0
  }

  async updateCampaign(ccId: string, id: string, f: { name?: string; config_json?: string; status?: CampaignRow['status']; project_id?: string | null; form_id?: string | null }) {
    const sets: string[] = ['updated_at = ?']
    const vals: unknown[] = [Date.now()]
    for (const [k, v] of Object.entries(f)) {
      if (v === undefined) continue
      sets.push(`${k} = ?`)
      vals.push(v)
    }
    await this.q(`UPDATE cc_campaigns SET ${sets.join(', ')} WHERE tenant_id = ? AND cc_id = ? AND id = ?`, ...vals, this.tenantId, ccId, id).run()
  }

  /* ---------- tipificaciones ---------- */
  async addDisposition(d: Omit<DispositionRow, 'id' | 'created_at'>): Promise<string> {
    const id = crypto.randomUUID()
    const t = Date.now()
    const stmts = [
      this.db
        .prepare(`INSERT INTO cc_dispositions (id, tenant_id, cc_id, campaign_id, conversation_id, contact_id, user_id, code, label, outcome, form_json, note, created_at, form_version, call_id, person_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          COALESCE((SELECT person_id FROM cc_contacts WHERE tenant_id = ? AND id = ?), (SELECT person_id FROM conversations WHERE tenant_id = ? AND id = ?)))`)
        .bind(id, this.tenantId, d.cc_id, d.campaign_id, d.conversation_id, d.contact_id, d.user_id, d.code, d.label, d.outcome, d.form_json, d.note, t, d.form_version || null, d.call_id ?? null, this.tenantId, d.contact_id, this.tenantId, d.conversation_id),
    ]
    if (d.conversation_id)
      stmts.push(
        this.db
          .prepare('UPDATE conversations SET disposition_code = ?, disposition_label = ?, disposed_at = ?, campaign_id = COALESCE(campaign_id, ?) WHERE tenant_id = ? AND id = ?')
          .bind(d.code, d.label, t, d.campaign_id, this.tenantId, d.conversation_id),
      )
    await this.db.batch(stmts)
    return id
  }
  dispositionsOf(conversationId: string) {
    return this.all<DispositionRow & { user_name: string | null; user_email: string | null }>(
      `SELECT d.*, u.name AS user_name, u.email AS user_email FROM cc_dispositions d LEFT JOIN users u ON u.tenant_id = d.tenant_id AND u.id = d.user_id
       WHERE d.tenant_id = ? AND d.conversation_id = ? ORDER BY d.created_at`,
      this.tenantId, conversationId,
    )
  }
  /** campaignId = una campaña · campaignIds = varias (las de un proyecto; lista vacía = ninguna) */
  dispositionsBetween(ccId: string, from: number, to: number, campaignId?: string | null, campaignIds?: string[] | null) {
    if (campaignIds && !campaignId) {
      if (!campaignIds.length) return Promise.resolve([] as DispositionRow[])
      return this.all<DispositionRow>(`SELECT * FROM cc_dispositions WHERE tenant_id = ? AND cc_id = ? AND created_at >= ? AND created_at < ? AND campaign_id IN (${campaignIds.map(() => '?').join(',')}) ORDER BY created_at`, this.tenantId, ccId, from, to, ...campaignIds)
    }
    const extra = campaignId ? ' AND campaign_id = ?' : ''
    return this.all<DispositionRow>(`SELECT * FROM cc_dispositions WHERE tenant_id = ? AND cc_id = ? AND created_at >= ? AND created_at < ?${extra} ORDER BY created_at`, this.tenantId, ccId, from, to, ...(campaignId ? [campaignId] : []))
  }

  /* ---------- bitácora de estados del agente ---------- */
  /** Cierra el estado abierto y abre el nuevo (si cambió). Devuelve false si ya estaba en ese estado. */
  async logState(ccId: string | null, userId: string, state: string, byUserId: string | null = null): Promise<boolean> {
    const open = await this.q('SELECT * FROM cc_state_log WHERE tenant_id = ? AND user_id = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1', this.tenantId, userId).first<StateLogRow>()
    if (open && open.state === state) return false
    const t = Date.now()
    const stmts: D1PreparedStatement[] = [this.db.prepare('UPDATE cc_state_log SET ended_at = ? WHERE tenant_id = ? AND user_id = ? AND ended_at IS NULL').bind(t, this.tenantId, userId)]
    if (state !== 'offline') stmts.push(this.db.prepare('INSERT INTO cc_state_log (id, tenant_id, cc_id, user_id, state, started_at, ended_at, by_user_id) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)').bind(crypto.randomUUID(), this.tenantId, ccId, userId, state, t, byUserId))
    await this.db.batch(stmts)
    return true
  }
  openStates(ccId: string | null) {
    if (!ccId) return this.all<StateLogRow>('SELECT * FROM cc_state_log WHERE tenant_id = ? AND ended_at IS NULL', this.tenantId)
    return this.all<StateLogRow>('SELECT * FROM cc_state_log WHERE tenant_id = ? AND cc_id = ? AND ended_at IS NULL', this.tenantId, ccId)
  }
  /** Tramos de estado que se cruzan con [from, to) */
  statesBetween(ccId: string, from: number, to: number) {
    return this.all<StateLogRow>('SELECT * FROM cc_state_log WHERE tenant_id = ? AND cc_id = ? AND started_at < ? AND (ended_at IS NULL OR ended_at > ?) ORDER BY started_at LIMIT 20000', this.tenantId, ccId, to, from)
  }

  /* ---------- roles personalizados ---------- */
  roles(ccId: string) {
    return this.all<CcRoleRow>('SELECT * FROM cc_roles WHERE tenant_id = ? AND cc_id = ? ORDER BY name', this.tenantId, ccId)
  }
  role(id: string) {
    return this.q('SELECT * FROM cc_roles WHERE tenant_id = ? AND id = ?', this.tenantId, id).first<CcRoleRow>()
  }
  async saveRole(ccId: string, r: { id?: string; name: string; base_role: string; perms: string[] }): Promise<string> {
    const id = r.id ?? crypto.randomUUID()
    if (r.id) await this.q('UPDATE cc_roles SET name = ?, base_role = ?, perms_json = ? WHERE tenant_id = ? AND cc_id = ? AND id = ?', r.name, r.base_role, JSON.stringify(r.perms), this.tenantId, ccId, id).run()
    else await this.q('INSERT INTO cc_roles (id, tenant_id, cc_id, name, base_role, perms_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', id, this.tenantId, ccId, r.name, r.base_role, JSON.stringify(r.perms), Date.now()).run()
    return id
  }
  async deleteRole(ccId: string, id: string) {
    await this.db.batch([
      this.db.prepare('UPDATE users SET cc_role_id = NULL WHERE tenant_id = ? AND cc_role_id = ?').bind(this.tenantId, id),
      this.db.prepare('DELETE FROM cc_roles WHERE tenant_id = ? AND cc_id = ? AND id = ?').bind(this.tenantId, ccId, id),
    ])
  }
  async setUserRole(userId: string, role: string, ccRoleId: string | null) {
    await this.q('UPDATE users SET role = ?, cc_role_id = ? WHERE tenant_id = ? AND id = ?', role, ccRoleId, this.tenantId, userId).run()
  }

  /* ---------- casos (backoffice) ---------- */
  cases(ccId: string, f: { status?: string; mine?: string; q?: string; limit?: number }) {
    const where = ['c.tenant_id = ?', 'c.cc_id = ?']
    const vals: unknown[] = [this.tenantId, ccId]
    if (f.status === 'open') where.push("c.status <> 'resolved'")
    else if (f.status === 'overdue') where.push("c.status <> 'resolved' AND c.due_at < ?"), vals.push(Date.now())
    else if (f.status) where.push('c.status = ?'), vals.push(f.status)
    if (f.mine) where.push('c.assignee_user_id = ?'), vals.push(f.mine)
    if (f.q) {
      const n = Number(f.q)
      if (Number.isInteger(n) && n > 0) where.push('c.number = ?'), vals.push(n)
      else where.push('c.subject LIKE ?'), vals.push(`%${f.q.replace(/[%_]/g, '')}%`)
    }
    return this.all<CaseRow & { assignee_name: string | null; creator_name: string | null }>(
      `SELECT c.*, a.name AS assignee_name, b.name AS creator_name FROM cc_cases c
       LEFT JOIN users a ON a.tenant_id = c.tenant_id AND a.id = c.assignee_user_id
       LEFT JOIN users b ON b.tenant_id = c.tenant_id AND b.id = c.created_by
       WHERE ${where.join(' AND ')} ORDER BY CASE WHEN c.status = 'resolved' THEN 1 ELSE 0 END, c.due_at LIMIT ?`,
      ...vals, f.limit ?? 200,
    )
  }
  caseById(ccId: string, id: string) {
    return this.q('SELECT * FROM cc_cases WHERE tenant_id = ? AND cc_id = ? AND id = ?', this.tenantId, ccId, id).first<CaseRow>()
  }
  caseOfConversation(conversationId: string) {
    return this.q("SELECT * FROM cc_cases WHERE tenant_id = ? AND conversation_id = ? ORDER BY created_at DESC LIMIT 1", this.tenantId, conversationId).first<CaseRow>()
  }
  async createCase(c: Omit<CaseRow, 'id' | 'number' | 'created_at' | 'updated_at' | 'resolved_at' | 'due_at' | 'status'>): Promise<{ id: string; number: number }> {
    const id = crypto.randomUUID()
    const number = await this.next('case')
    const t = Date.now()
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO cc_cases (id, tenant_id, cc_id, number, subject, origin, conversation_id, campaign_id, status, priority, sla_hours, due_at, assignee_user_id, created_by, summary, form_json, created_at, updated_at, resolved_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .bind(id, this.tenantId, c.cc_id, number, c.subject, c.origin, c.conversation_id, c.campaign_id, c.priority, c.sla_hours, t + c.sla_hours * 3_600_000, c.assignee_user_id, c.created_by, c.summary, c.form_json, t, t),
      this.db.prepare("INSERT INTO cc_case_events (id, tenant_id, case_id, user_id, kind, content, created_at) VALUES (?, ?, ?, ?, 'created', ?, ?)").bind(crypto.randomUUID(), this.tenantId, id, c.created_by, 'Caso creado', t),
    ])
    return { id, number }
  }
  async updateCase(ccId: string, id: string, f: Partial<Pick<CaseRow, 'status' | 'assignee_user_id' | 'priority' | 'subject' | 'summary'>>) {
    const sets: string[] = ['updated_at = ?']
    const vals: unknown[] = [Date.now()]
    for (const [k, v] of Object.entries(f)) {
      if (v === undefined) continue
      sets.push(`${k} = ?`)
      vals.push(v)
    }
    if (f.status === 'resolved') sets.push('resolved_at = ?'), vals.push(Date.now())
    else if (f.status) sets.push('resolved_at = NULL')
    await this.q(`UPDATE cc_cases SET ${sets.join(', ')} WHERE tenant_id = ? AND cc_id = ? AND id = ?`, ...vals, this.tenantId, ccId, id).run()
  }
  async caseEvent(caseId: string, userId: string | null, kind: CaseEventRow['kind'], content: string) {
    await this.q('INSERT INTO cc_case_events (id, tenant_id, case_id, user_id, kind, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', crypto.randomUUID(), this.tenantId, caseId, userId, kind, content, Date.now()).run()
  }
  caseEvents(caseId: string) {
    return this.all<CaseEventRow & { user_name: string | null; user_email: string | null }>(
      'SELECT e.*, u.name AS user_name, u.email AS user_email FROM cc_case_events e LEFT JOIN users u ON u.tenant_id = e.tenant_id AND u.id = e.user_id WHERE e.tenant_id = ? AND e.case_id = ? ORDER BY e.created_at',
      this.tenantId, caseId,
    )
  }

  /* ---------- calidad ---------- */
  qaForms(ccId: string) {
    return this.all<QaFormRow>('SELECT * FROM cc_qa_forms WHERE tenant_id = ? AND cc_id = ? ORDER BY created_at', this.tenantId, ccId)
  }
  qaForm(ccId: string, id: string) {
    return this.q('SELECT * FROM cc_qa_forms WHERE tenant_id = ? AND cc_id = ? AND id = ?', this.tenantId, ccId, id).first<QaFormRow>()
  }
  async saveQaForm(ccId: string, f: { id?: string; name: string; criteria: unknown }): Promise<string> {
    const id = f.id ?? crypto.randomUUID()
    if (f.id) await this.q('UPDATE cc_qa_forms SET name = ?, criteria_json = ? WHERE tenant_id = ? AND cc_id = ? AND id = ?', f.name, JSON.stringify(f.criteria), this.tenantId, ccId, id).run()
    else await this.q('INSERT INTO cc_qa_forms (id, tenant_id, cc_id, name, criteria_json, created_at) VALUES (?, ?, ?, ?, ?, ?)', id, this.tenantId, ccId, f.name, JSON.stringify(f.criteria), Date.now()).run()
    return id
  }
  async deleteQaForm(ccId: string, id: string) {
    await this.q('DELETE FROM cc_qa_forms WHERE tenant_id = ? AND cc_id = ? AND id = ?', this.tenantId, ccId, id).run()
  }
  async addQaEval(e: Omit<QaEvalRow, 'id' | 'created_at'>): Promise<string> {
    const id = crypto.randomUUID()
    await this.q(
      'INSERT INTO cc_qa_evals (id, tenant_id, cc_id, form_id, conversation_id, agent_user_id, evaluator_id, scores_json, score, comment, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, this.tenantId, e.cc_id, e.form_id, e.conversation_id, e.agent_user_id, e.evaluator_id, e.scores_json, e.score, e.comment, Date.now(),
    ).run()
    return id
  }
  qaEvals(ccId: string, f: { agent?: string; from?: number; limit?: number }) {
    const where = ['e.tenant_id = ?', 'e.cc_id = ?']
    const vals: unknown[] = [this.tenantId, ccId]
    if (f.agent) where.push('e.agent_user_id = ?'), vals.push(f.agent)
    if (f.from) where.push('e.created_at >= ?'), vals.push(f.from)
    return this.all<QaEvalRow & { agent_name: string | null; evaluator_name: string | null; form_name: string | null }>(
      `SELECT e.*, a.name AS agent_name, b.name AS evaluator_name, f.name AS form_name FROM cc_qa_evals e
       LEFT JOIN users a ON a.tenant_id = e.tenant_id AND a.id = e.agent_user_id
       LEFT JOIN users b ON b.tenant_id = e.tenant_id AND b.id = e.evaluator_id
       LEFT JOIN cc_qa_forms f ON f.tenant_id = e.tenant_id AND f.id = e.form_id
       WHERE ${where.join(' AND ')} ORDER BY e.created_at DESC LIMIT ?`,
      ...vals, f.limit ?? 200,
    )
  }

  /* ---------- marcador: listas, contactos y exclusiones ---------- */
  lists(campaignId: string) {
    return this.all<ListRow & { pending: number; done: number; failed: number; excluded: number }>(
      `SELECT l.*,
         (SELECT COUNT(*) FROM cc_contacts c WHERE c.tenant_id = l.tenant_id AND c.list_id = l.id AND c.status IN ('pending','in_progress','scheduled')) AS pending,
         (SELECT COUNT(*) FROM cc_contacts c WHERE c.tenant_id = l.tenant_id AND c.list_id = l.id AND c.status = 'done') AS done,
         (SELECT COUNT(*) FROM cc_contacts c WHERE c.tenant_id = l.tenant_id AND c.list_id = l.id AND c.status IN ('failed','exhausted')) AS failed,
         (SELECT COUNT(*) FROM cc_contacts c WHERE c.tenant_id = l.tenant_id AND c.list_id = l.id AND c.status = 'excluded') AS excluded
       FROM cc_lists l WHERE l.tenant_id = ? AND l.campaign_id = ? ORDER BY l.created_at`,
      this.tenantId, campaignId,
    )
  }
  async deleteList(campaignId: string, listId: string) {
    await this.db.batch([
      this.db.prepare('DELETE FROM cc_contacts WHERE tenant_id = ? AND campaign_id = ? AND list_id = ?').bind(this.tenantId, campaignId, listId),
      this.db.prepare('DELETE FROM cc_lists WHERE tenant_id = ? AND campaign_id = ? AND id = ?').bind(this.tenantId, campaignId, listId),
    ])
  }
  contact(id: string) {
    return this.q('SELECT * FROM cc_contacts WHERE tenant_id = ? AND id = ?', this.tenantId, id).first<ContactRow>()
  }
  contacts(campaignId: string, f: { status?: string; list?: string; limit?: number }) {
    const where = ['tenant_id = ?', 'campaign_id = ?']
    const vals: unknown[] = [this.tenantId, campaignId]
    if (f.status) where.push('status = ?'), vals.push(f.status)
    if (f.list) where.push('list_id = ?'), vals.push(f.list)
    return this.all<ContactRow>(`SELECT * FROM cc_contacts WHERE ${where.join(' AND ')} ORDER BY created_at LIMIT ?`, ...vals, f.limit ?? 200)
  }
  /**
   * Toma el siguiente contacto para un agente (marcador progresivo / vista previa):
   * pendiente, ya le toca (next_at), con intentos disponibles y fuera de la lista de exclusión.
   * Es un UPDATE condicional: dos agentes nunca reciben el mismo contacto.
   */
  async claimNext(campaignId: string, userId: string, f: { attempts: number; daily: number; dayStart: number }): Promise<ContactRow | null> {
    // Si la persona ya tenía uno en curso, se le devuelve el mismo
    const cur = await this.q("SELECT * FROM cc_contacts WHERE tenant_id = ? AND campaign_id = ? AND status = 'in_progress' AND assigned_user_id = ? LIMIT 1", this.tenantId, campaignId, userId).first<ContactRow>()
    if (cur) return cur
    for (let i = 0; i < 5; i++) {
      const cand = await this.q(
        `SELECT id FROM cc_contacts c WHERE tenant_id = ? AND campaign_id = ? AND status = 'pending' AND next_at <= ? AND attempts < ? AND ${CALLS_TODAY} < ? ORDER BY next_at, created_at LIMIT 1`,
        this.tenantId, campaignId, Date.now(), f.attempts, f.dayStart, f.daily,
      ).first<{ id: string }>()
      if (!cand) return null
      const r = await this.q(
        "UPDATE cc_contacts SET status = 'in_progress', assigned_user_id = ?, attempts = attempts + 1, last_at = ? WHERE tenant_id = ? AND id = ? AND status = 'pending'",
        userId, Date.now(), this.tenantId, cand.id,
      ).run()
      if (r.meta.changes > 0) return this.contact(cand.id)
    }
    return null
  }
  async contactResult(id: string, f: { status: ContactRow['status']; next_at: number; code: string; conversation_id?: string | null }) {
    await this.q(
      'UPDATE cc_contacts SET status = ?, next_at = ?, last_code = ?, assigned_user_id = NULL, conversation_id = COALESCE(?, conversation_id) WHERE tenant_id = ? AND id = ?',
      f.status, f.next_at, f.code, f.conversation_id ?? null, this.tenantId, id,
    ).run()
  }
  /** Último formulario que un asesor guardó de esta persona en la campaña (por llamada o por chat) */
  lastForm(campaignId: string, personId: string | null | undefined) {
    if (!personId) return Promise.resolve(null)
    return this.q(
      `SELECT form_json, created_at FROM cc_dispositions WHERE tenant_id = ? AND person_id = ? AND campaign_id = ? AND form_json IS NOT NULL AND form_json <> '{}'
       ORDER BY created_at DESC LIMIT 1`,
      this.tenantId, personId, campaignId,
    ).first<{ form_json: string; created_at: number }>()
  }
  /** Llamada del asesor con este contacto que todavía no se tipifica */
  async callToDispose(contactId: string, userId: string): Promise<string | null> {
    const r = await this.q(
      `SELECT k.id FROM cc_calls k WHERE k.tenant_id = ? AND k.contact_id = ? AND k.agent_user_id = ?
         AND NOT EXISTS (SELECT 1 FROM cc_dispositions d WHERE d.tenant_id = k.tenant_id AND d.contact_id = k.contact_id AND d.call_id = k.id) ORDER BY k.created_at DESC LIMIT 1`,
      this.tenantId, contactId, userId,
    ).first<{ id: string }>()
    return r?.id ?? null
  }

  /* ---------- formularios compartidos, sus versiones y borradores ---------- */
  forms(ccId: string) {
    return this.all<FormRow>('SELECT * FROM cc_forms WHERE tenant_id = ? AND cc_id = ? ORDER BY name COLLATE NOCASE, created_at', this.tenantId, ccId)
  }
  /** Sin sus campos: pueden traer catálogos largos */
  formNames(ccId: string) {
    return this.all<Pick<FormRow, 'id' | 'name'>>('SELECT id, name FROM cc_forms WHERE tenant_id = ? AND cc_id = ? ORDER BY name COLLATE NOCASE, created_at', this.tenantId, ccId)
  }
  form(ccId: string, id: string) {
    return this.q('SELECT * FROM cc_forms WHERE tenant_id = ? AND cc_id = ? AND id = ?', this.tenantId, ccId, id).first<FormRow>()
  }
  async createForm(ccId: string, name: string, form: unknown[]): Promise<string> {
    const id = crypto.randomUUID()
    const t = Date.now()
    await this.q('INSERT INTO cc_forms (id, tenant_id, cc_id, name, form_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', id, this.tenantId, ccId, name, JSON.stringify(form), t, t).run()
    return id
  }
  /** Guarda el formulario y lo pasa a sus campañas. false = alguien más lo cambió desde `version` */
  async updateForm(f: FormRow, version: number, name: string, form: unknown[], userId: string): Promise<boolean> {
    const [r] = await this.db.batch([
      this.q('UPDATE cc_forms SET name = ?, form_json = ?, version = version + 1, updated_at = ? WHERE tenant_id = ? AND id = ? AND version = ?', name, JSON.stringify(form), Date.now(), this.tenantId, f.id, version),
      ...this.syncForm('form_id', f.id, userId),
    ])
    return r!.meta.changes > 0
  }
  /** Lo borra si ninguna campaña viva lo usa. Las archivadas conservan su copia para leer su historial */
  async deleteForm(id: string): Promise<boolean> {
    const r = await this.q("DELETE FROM cc_forms WHERE tenant_id = ?1 AND id = ?2 AND NOT EXISTS (SELECT 1 FROM cc_campaigns WHERE tenant_id = ?1 AND form_id = ?2 AND status <> 'archived')", this.tenantId, id).run()
    if (!r.meta.changes) return false
    await this.q('UPDATE cc_campaigns SET form_id = NULL WHERE tenant_id = ? AND form_id = ?', this.tenantId, id).run()
    return true
  }
  /** Copia a la campaña el formulario que tiene elegido (vacío si no tiene) */
  async applyForm(campaignId: string, userId: string) {
    await this.db.batch(this.syncForm('id', campaignId, userId))
  }
  /** Si la copia de la campaña cambia, queda como una versión nueva: lo ya guardado se lee con la suya */
  private syncForm(by: 'id' | 'form_id', id: string, userId: string) {
    const current = "json(COALESCE((SELECT f.form_json FROM cc_forms f WHERE f.tenant_id = cc_campaigns.tenant_id AND f.id = cc_campaigns.form_id), '[]'))"
    return [
      this.q(
        `UPDATE cc_campaigns SET config_json = json_set(config_json, '$.form', ${current}), form_version = form_version + 1
          WHERE tenant_id = ? AND ${by} = ? AND COALESCE(json_extract(config_json, '$.form'), '[]') <> ${current}`,
        this.tenantId, id,
      ),
      this.q(
        `INSERT OR IGNORE INTO cc_form_versions (tenant_id, campaign_id, version, form_json, created_by, created_at)
         SELECT tenant_id, id, form_version, json_extract(config_json, '$.form'), ?, ? FROM cc_campaigns WHERE tenant_id = ? AND ${by} = ? AND form_version > 0`,
        userId, Date.now(), this.tenantId, id,
      ),
    ]
  }
  async draft(userId: string, ref: string): Promise<{ data: Record<string, unknown>; updated_at: number } | null> {
    const r = await this.q('SELECT data_json, updated_at FROM cc_form_drafts WHERE tenant_id = ? AND user_id = ? AND ref = ?', this.tenantId, userId, ref).first<{ data_json: string; updated_at: number }>()
    return r ? { data: JSON.parse(r.data_json) as Record<string, unknown>, updated_at: r.updated_at } : null
  }
  async saveDraft(userId: string, ref: string, data: unknown) {
    await this.q(
      'INSERT INTO cc_form_drafts (tenant_id, user_id, ref, data_json, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(tenant_id, user_id, ref) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at',
      this.tenantId, userId, ref, JSON.stringify(data), Date.now(),
    ).run()
  }
  async dropDraft(userId: string, ref: string) {
    await this.q('DELETE FROM cc_form_drafts WHERE tenant_id = ? AND user_id = ? AND ref = ?', this.tenantId, userId, ref).run()
  }
  /** Contactos de WhatsApp pendientes para un envío masivo de plantilla */
  pendingForBlast(campaignId: string, listId: string | null, limit: number) {
    const extra = listId ? ' AND list_id = ?' : ''
    return this.all<ContactRow>(
      `SELECT * FROM cc_contacts WHERE tenant_id = ? AND campaign_id = ? AND status = 'pending' AND attempts = 0 AND phone IS NOT NULL${extra} ORDER BY created_at LIMIT ?`,
      this.tenantId, campaignId, ...(listId ? [listId] : []), limit,
    )
  }
  async contactStats(campaignId: string) {
    const r = await this.q(
      `SELECT COUNT(*) AS total,
         SUM(CASE WHEN status IN ('pending','in_progress') THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done,
         SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
         SUM(CASE WHEN status = 'exhausted' THEN 1 ELSE 0 END) AS exhausted,
         SUM(CASE WHEN status = 'scheduled' THEN 1 ELSE 0 END) AS scheduled,
         SUM(CASE WHEN status = 'excluded' THEN 1 ELSE 0 END) AS excluded,
         SUM(CASE WHEN attempts > 0 THEN 1 ELSE 0 END) AS attempted
       FROM cc_contacts WHERE tenant_id = ? AND campaign_id = ?`,
      this.tenantId, campaignId,
    ).first<Record<string, number | null>>()
    const n = (k: string) => Number(r?.[k] ?? 0)
    return { total: n('total'), pending: n('pending'), done: n('done'), failed: n('failed'), exhausted: n('exhausted'), scheduled: n('scheduled'), excluded: n('excluded'), attempted: n('attempted') }
  }
  exclusions(ccId: string) {
    return this.all<{ phone: string; created_at: number }>('SELECT phone, created_at FROM cc_exclusions WHERE tenant_id = ? AND cc_id = ? ORDER BY created_at DESC LIMIT 5000', this.tenantId, ccId)
  }
  /** Llaves (últimos 10 dígitos) de los números excluidos */
  async exclusionSet(ccId: string): Promise<Set<string>> {
    return new Set((await this.exclusions(ccId)).map((x) => phoneKey(x.phone)))
  }
  async addExclusions(ccId: string, phones: string[]) {
    const t = Date.now()
    for (let i = 0; i < phones.length; i += 100) {
      await this.db.batch(phones.slice(i, i + 100).map((p) => this.db.prepare('INSERT OR IGNORE INTO cc_exclusions (tenant_id, cc_id, phone, created_at) VALUES (?, ?, ?, ?)').bind(this.tenantId, ccId, p, t)))
    }
    // Los contactos pendientes con esos números ya no se marcan
    for (let i = 0; i < phones.length; i += 50) {
      const chunk = phones.slice(i, i + 50)
      await this.q(
        `UPDATE cc_contacts SET status = 'excluded' WHERE tenant_id = ? AND status = 'pending' AND substr(phone, -10) IN (${chunk.map(() => '?').join(',')})
           AND campaign_id IN (SELECT id FROM cc_campaigns WHERE tenant_id = ? AND cc_id = ?)`,
        this.tenantId, ...chunk.map(phoneKey), this.tenantId, ccId,
      ).run()
    }
  }
  async removeExclusion(ccId: string, phone: string) {
    await this.q('DELETE FROM cc_exclusions WHERE tenant_id = ? AND cc_id = ? AND phone = ?', this.tenantId, ccId, phone).run()
  }

  /* ---------- flujos ---------- */
  flows(ccId: string) {
    return this.all<FlowRow>('SELECT * FROM cc_flows WHERE tenant_id = ? AND cc_id = ? ORDER BY name', this.tenantId, ccId)
  }
  flow(ccId: string | null, id: string) {
    if (!ccId) return this.q('SELECT * FROM cc_flows WHERE tenant_id = ? AND id = ?', this.tenantId, id).first<FlowRow>()
    return this.q('SELECT * FROM cc_flows WHERE tenant_id = ? AND cc_id = ? AND id = ?', this.tenantId, ccId, id).first<FlowRow>()
  }
  async createFlow(ccId: string, name: string, draft: string): Promise<string> {
    const id = crypto.randomUUID()
    const t = Date.now()
    await this.q('INSERT INTO cc_flows (id, tenant_id, cc_id, name, draft_json, published_json, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, 0, ?, ?)', id, this.tenantId, ccId, name, draft, t, t).run()
    return id
  }
  async saveFlowDraft(ccId: string, id: string, name: string, draft: string) {
    await this.q('UPDATE cc_flows SET name = ?, draft_json = ?, updated_at = ? WHERE tenant_id = ? AND cc_id = ? AND id = ?', name, draft, Date.now(), this.tenantId, ccId, id).run()
  }
  async publishFlow(ccId: string, id: string) {
    const t = Date.now()
    await this.q('UPDATE cc_flows SET published_json = draft_json, version = version + 1, published_at = ?, updated_at = ? WHERE tenant_id = ? AND cc_id = ? AND id = ?', t, t, this.tenantId, ccId, id).run()
  }
  async deleteFlow(ccId: string, id: string) {
    await this.q('DELETE FROM cc_flows WHERE tenant_id = ? AND cc_id = ? AND id = ?', this.tenantId, ccId, id).run()
  }

  /* ---------- envíos programados ---------- */
  schedules(ccId: string) {
    return this.all<ReportScheduleRow>('SELECT * FROM cc_report_schedules WHERE tenant_id = ? AND cc_id = ? ORDER BY created_at', this.tenantId, ccId)
  }
  async addSchedule(ccId: string, s: { campaign_id: string | null; project_id?: string | null; emails: string[]; frequency: 'daily' | 'weekly' | 'monthly'; created_by: string }): Promise<string> {
    const id = crypto.randomUUID()
    await this.q('INSERT INTO cc_report_schedules (id, tenant_id, cc_id, campaign_id, project_id, emails_json, frequency, last_sent_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)', id, this.tenantId, ccId, s.campaign_id, s.project_id ?? null, JSON.stringify(s.emails), s.frequency, s.created_by, Date.now()).run()
    return id
  }
  async deleteSchedule(ccId: string, id: string) {
    await this.q('DELETE FROM cc_report_schedules WHERE tenant_id = ? AND cc_id = ? AND id = ?', this.tenantId, ccId, id).run()
  }
  async markScheduleSent(id: string) {
    await this.q('UPDATE cc_report_schedules SET last_sent_at = ? WHERE tenant_id = ? AND id = ?', Date.now(), this.tenantId, id).run()
  }
}

/** Envíos programados que ya toca mandar (de todos los clientes; los lee el cron) */
export function dueSchedules(db: D1Database) {
  const now = Date.now()
  return db
    .prepare("SELECT * FROM cc_report_schedules WHERE last_sent_at IS NULL OR (frequency = 'daily' AND last_sent_at < ?) OR (frequency = 'weekly' AND last_sent_at < ?) OR (frequency = 'monthly' AND last_sent_at < ?) LIMIT 50")
    .bind(now - 23.5 * 3_600_000, now - 6.9 * 86_400_000, now - 29.9 * 86_400_000)
    .all<ReportScheduleRow>()
    .then((r) => r.results)
}
