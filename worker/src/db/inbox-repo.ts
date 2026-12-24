/*
  Acceso a datos de la bandeja (fase 1 omnicanal) de UN cliente.
  Igual que TenantRepo: toda consulta lleva "tenant_id = ?" con el id fijado al construirlo,
  y ese id sale de la sesión o del token del widget, nunca del cliente.

  Las transiciones de estado son UPDATE condicionales (WHERE status = …): si dos agentes
  intentan tomar la misma conversación, solo a uno le cambia una fila.
*/
import type { ConversationRow, MessageRow } from './types'

export type ConvStatus = 'ai_active' | 'waiting_human' | 'human_active' | 'closed'
export type PresenceStatus = 'online' | 'away' | 'offline'
export type InboxView = 'mine' | 'unassigned' | 'waiting' | 'ai' | 'all' | 'closed'

export interface InboxConversation extends ConversationRow {
  status: ConvStatus
  assignee_user_id: string | null
  queue_id: string | null
  escalation_reason: string | null
  escalation_note: string | null
  escalated_at: number | null
  assigned_at: number | null
  first_human_response_at: number | null
  handled_by_human: number
}

export interface InboxMessage extends Omit<MessageRow, 'role' | 'sender' | 'author_id' | 'kind'> {
  role: 'user' | 'assistant' | 'system'
  sender: 'human' | 'system' | null
  author_id: string | null
  kind: 'text' | 'notice' | 'note' | 'event'
}

export interface QueueRow {
  id: string
  tenant_id: string
  name: string
  created_at: number
}

export interface PresenceRow {
  user_id: string
  status: PresenceStatus
  max_chats: number
  last_assigned_at: number | null
  updated_at: number
}

export interface QuickReplyRow {
  id: string
  shortcut: string
  text: string
  created_at: number
}

const OPEN = "status IN ('waiting_human','human_active')"

/**
 * Contact Center de una conversación (SQL): el de su canal (agents.cc_id) o, si el canal es un asistente de IA del
 * cliente (Agentes virtuales, sin Contact Center), el Contact Center principal del cliente (el primero dado de alta).
 */
export const convCcSql = (alias: string) =>
  `COALESCE((SELECT ag.cc_id FROM agents ag WHERE ag.tenant_id = ${alias}.tenant_id AND ag.id = ${alias}.agent_id), (SELECT x.id FROM contact_centers x WHERE x.tenant_id = ${alias}.tenant_id ORDER BY x.created_at LIMIT 1))`

/** Campaña para filtrar la bandeja: su id y sus canales */
export interface InboxCampaign {
  id: string
  channelIds: string[]
}

export class InboxRepo {
  /**
   * Contact Center que limita lo que se ve (v12). null = todo el cliente (dueño o administrador sin filtro).
   * Una conversación es del Contact Center de su canal (agents.cc_id).
   */
  cc: string | null = null

  constructor(
    private db: D1Database,
    readonly tenantId: string,
    cc: string | null = null,
  ) {
    if (!tenantId) throw new Error('InboxRepo requiere tenantId')
    this.cc = cc
  }

  /** Condición SQL «la conversación (alias) es del Contact Center del filtro», con sus valores */
  private ccConv(alias: string): [string, unknown[]] {
    if (!this.cc) return ['1', []]
    return [`${convCcSql(alias)} = ?`, [this.cc]]
  }
  /** ¿La conversación es del Contact Center del filtro? (para abrir una sola) */
  async inScope(conv: { id: string }): Promise<boolean> {
    if (!this.cc) return true
    const r = await this.q(`SELECT ${convCcSql('c')} AS cc FROM conversations c WHERE c.tenant_id = ? AND c.id = ?`, this.tenantId, conv.id).first<{ cc: string | null }>()
    return r?.cc === this.cc
  }
  /** Contact Center de una conversación (el de su canal o, si es un asistente de IA del cliente, el principal) */
  ccOfConversation(convId: string) {
    return this.q(`SELECT ${convCcSql('c')} AS cc FROM conversations c WHERE c.tenant_id = ? AND c.id = ?`, this.tenantId, convId).first<{ cc: string | null }>().then((r) => r?.cc ?? null)
  }

  private q(sql: string, ...params: unknown[]) {
    return this.db.prepare(sql).bind(...params)
  }

  /* ---------- conversaciones ---------- */
  conversation(convId: string) {
    return this.q('SELECT * FROM conversations WHERE tenant_id = ? AND id = ?', this.tenantId, convId).first<InboxConversation>()
  }

  /**
   * Lista de la bandeja. `queues` limita a las colas del agente (null = sin cola, visible para todos).
   * Un agente ve: las suyas + las sin asignar de sus colas. Supervisores y admins ven todo.
   */
  async list(o: { view: InboxView; userId: string; queues: string[] | null; queueId?: string; agentId?: string; campaign?: InboxCampaign | null; limit: number }) {
    const where = ['c.tenant_id = ?', "(c.channel IS NULL OR c.channel <> 'voice')"]
    const vals: unknown[] = [this.tenantId]
    switch (o.view) {
      case 'mine':
        where.push("c.status = 'human_active' AND c.assignee_user_id = ?")
        vals.push(o.userId)
        break
      case 'unassigned':
        where.push("c.status = 'waiting_human' AND c.assignee_user_id IS NULL")
        break
      case 'waiting':
        where.push("c.status = 'waiting_human'")
        break
      case 'ai':
        where.push("c.status = 'ai_active' AND c.ended_at IS NULL")
        break
      case 'closed':
        where.push("c.status = 'closed' AND c.handled_by_human = 1")
        break
      case 'all':
        where.push(`c.${OPEN}`)
        break
    }
    if (o.queues) {
      // Agente: solo sus conversaciones o las de sus colas (o sin cola)
      const qs = o.queues.length ? `c.queue_id IN (${o.queues.map(() => '?').join(',')})` : '0'
      where.push(`(c.assignee_user_id = ? OR c.queue_id IS NULL OR ${qs})`)
      vals.push(o.userId, ...o.queues)
    }
    if (o.queueId) {
      where.push('c.queue_id = ?')
      vals.push(o.queueId)
    }
    if (o.agentId) {
      where.push('c.agent_id = ?')
      vals.push(o.agentId)
    }
    if (o.campaign) this.ofCampaign(o.campaign, where, vals)
    const [ccw, ccv] = this.ccConv('c')
    where.push(ccw)
    vals.push(...ccv)
    const order = o.view === 'waiting' || o.view === 'unassigned' ? 'COALESCE(c.escalated_at, c.last_message_at) ASC' : 'c.last_message_at DESC'
    const r = await this.q(
      `SELECT c.*, a.name AS agent_name, u.name AS assignee_name, u.email AS assignee_email, qq.name AS queue_name,
         (SELECT m.content FROM messages m WHERE m.tenant_id = c.tenant_id AND m.conversation_id = c.id AND m.kind = 'text' ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS last_text
       FROM conversations c
       LEFT JOIN agents a ON a.id = c.agent_id AND a.tenant_id = c.tenant_id
       LEFT JOIN users u ON u.id = c.assignee_user_id AND u.tenant_id = c.tenant_id
       LEFT JOIN queues qq ON qq.id = c.queue_id AND qq.tenant_id = c.tenant_id
       WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ?`,
      ...vals,
      o.limit,
    ).all<InboxConversation & { agent_name: string | null; assignee_name: string | null; assignee_email: string | null; queue_name: string | null; last_text: string | null }>()
    return r.results
  }

  /** Contadores para las pestañas */
  /** Conversaciones en espera o con una persona, de cualquier cola */
  async openCount(): Promise<number> {
    const [ccw, ccv] = this.ccConv('c')
    const r = await this.q(`SELECT COUNT(*) AS n FROM conversations c WHERE c.tenant_id = ? AND c.${OPEN} AND ${ccw}`, this.tenantId, ...ccv).first<{ n: number }>()
    return r?.n ?? 0
  }
  /** ¿Alguna vez hubo un chat (web o WhatsApp)? */
  async hasConversations(): Promise<boolean> {
    const [ccw, ccv] = this.ccConv('c')
    return Boolean(await this.q(`SELECT 1 AS x FROM conversations c WHERE c.tenant_id = ? AND (c.channel IS NULL OR c.channel <> 'voice') AND ${ccw} LIMIT 1`, this.tenantId, ...ccv).first())
  }

  /** De la campaña; las que todavía no la tienen anotada (las atiende la IA) cuentan por su canal */
  private ofCampaign(c: InboxCampaign, where: string[], vals: unknown[]) {
    const own = c.channelIds.length ? ` OR (c.campaign_id IS NULL AND c.agent_id IN (${c.channelIds.map(() => '?').join(',')}))` : ''
    where.push(`(c.campaign_id = ?${own})`)
    vals.push(c.id, ...c.channelIds)
  }

  async counts(userId: string, queues: string[] | null, campaign: InboxCampaign | null = null) {
    const where = ['c.tenant_id = ?']
    const vals: unknown[] = [this.tenantId]
    if (queues) {
      const qs = queues.length ? `c.queue_id IN (${queues.map(() => '?').join(',')})` : '0'
      where.push(`(c.assignee_user_id = ? OR c.queue_id IS NULL OR ${qs})`)
      vals.push(userId, ...queues)
    }
    if (campaign) this.ofCampaign(campaign, where, vals)
    const [ccw, ccv] = this.ccConv('c')
    where.push(ccw)
    vals.push(...ccv)
    const r = await this.q(
      `SELECT
         SUM(CASE WHEN status = 'human_active' AND assignee_user_id = ? THEN 1 ELSE 0 END) AS mine,
         SUM(CASE WHEN status = 'waiting_human' AND assignee_user_id IS NULL THEN 1 ELSE 0 END) AS unassigned,
         SUM(CASE WHEN status = 'waiting_human' THEN 1 ELSE 0 END) AS waiting,
         SUM(CASE WHEN status = 'ai_active' AND ended_at IS NULL AND last_message_at > ? THEN 1 ELSE 0 END) AS ai,
         SUM(CASE WHEN ${OPEN} THEN 1 ELSE 0 END) AS all_open
       FROM conversations c WHERE ${where.join(' AND ')}`,
      userId,
      Date.now() - 86_400_000,
      ...vals,
    ).first<Record<string, number | null>>()
    const n = (k: string) => Number(r?.[k] ?? 0)
    return { mine: n('mine'), unassigned: n('unassigned'), waiting: n('waiting'), ai: n('ai'), all: n('all_open') }
  }

  /** IA → espera de humano (solo si la atendía la IA y no está cerrada) */
  async escalate(convId: string, f: { reason: string; note: string | null; queueId: string | null }): Promise<boolean> {
    const r = await this.q(
      `UPDATE conversations SET status = 'waiting_human', escalation_reason = ?, escalation_note = ?, queue_id = COALESCE(?, queue_id),
         escalated_at = ?, assignee_user_id = NULL
       WHERE tenant_id = ? AND id = ? AND status = 'ai_active' AND ended_at IS NULL`,
      f.reason, f.note, f.queueId, Date.now(), this.tenantId, convId,
    ).run()
    return r.meta.changes > 0
  }

  /**
   * Asigna a un agente. `from` son los estados desde los que se permite:
   *  - tomar o autoasignar: solo desde waiting_human sin asignar (dos agentes nunca ganan los dos)
   *  - reasignar (supervisor): también desde human_active
   */
  async assign(convId: string, userId: string, from: 'waiting' | 'any'): Promise<boolean> {
    const cond = from === 'waiting' ? "status = 'waiting_human' AND assignee_user_id IS NULL" : OPEN
    const t = Date.now()
    const r = await this.q(
      `UPDATE conversations SET status = 'human_active', assignee_user_id = ?, assigned_at = COALESCE(assigned_at, ?), handled_by_human = 1
       WHERE tenant_id = ? AND id = ? AND ${cond} AND ended_at IS NULL`,
      userId, t, this.tenantId, convId,
    ).run()
    if (r.meta.changes > 0) {
      await this.q(
        `INSERT INTO agent_presence (tenant_id, user_id, status, last_assigned_at, updated_at) VALUES (?, ?, 'offline', ?, ?)
         ON CONFLICT(tenant_id, user_id) DO UPDATE SET last_assigned_at = excluded.last_assigned_at`,
        this.tenantId, userId, t, t,
      ).run()
    }
    return r.meta.changes > 0
  }

  /** Vuelve a la cola (transferencia a cola o agente desconectado) */
  async requeue(convId: string, queueId: string | null | undefined, expectAssignee?: string): Promise<boolean> {
    const extra = expectAssignee ? ' AND assignee_user_id = ?' : ''
    const params: unknown[] = [this.tenantId, convId]
    if (expectAssignee) params.push(expectAssignee)
    const setQueue = queueId === undefined ? '' : ', queue_id = ?'
    const r = await this.q(
      `UPDATE conversations SET status = 'waiting_human', assignee_user_id = NULL${setQueue}
       WHERE tenant_id = ? AND id = ? AND ${OPEN} AND ended_at IS NULL${extra}`,
      ...(queueId === undefined ? [] : [queueId]),
      ...params,
    ).run()
    return r.meta.changes > 0
  }

  /** Humano o cola → IA */
  async handback(convId: string): Promise<boolean> {
    const r = await this.q(
      `UPDATE conversations SET status = 'ai_active', assignee_user_id = NULL
       WHERE tenant_id = ? AND id = ? AND ${OPEN} AND ended_at IS NULL`,
      this.tenantId, convId,
    ).run()
    return r.meta.changes > 0
  }

  /** Cierre desde la bandeja (cualquier estado abierto) */
  async close(convId: string, by: 'human' | 'visitor' | 'agent'): Promise<boolean> {
    const r = await this.q(
      `UPDATE conversations SET status = 'closed', ended_at = ?, ended_by = ? WHERE tenant_id = ? AND id = ? AND ended_at IS NULL`,
      Date.now(), by, this.tenantId, convId,
    ).run()
    return r.meta.changes > 0
  }

  /** Sincroniza el estado cuando la conversación se cerró por la ruta vieja (visitante o herramienta finalizar) */
  async markClosed(convId: string) {
    await this.q("UPDATE conversations SET status = 'closed' WHERE tenant_id = ? AND id = ? AND ended_at IS NOT NULL", this.tenantId, convId).run()
  }

  async markFirstHumanResponse(convId: string) {
    await this.q('UPDATE conversations SET first_human_response_at = COALESCE(first_human_response_at, ?) WHERE tenant_id = ? AND id = ?', Date.now(), this.tenantId, convId).run()
  }

  /** Conversaciones activas de un agente (capacidad y reencolar al desconectarse) */
  activeOf(userId: string) {
    return this.q("SELECT id FROM conversations WHERE tenant_id = ? AND assignee_user_id = ? AND status = 'human_active'", this.tenantId, userId)
      .all<{ id: string }>()
      .then((r) => r.results.map((x) => x.id))
  }

  /** Carga de cada agente (conversaciones human_active asignadas) */
  loads() {
    return this.q("SELECT assignee_user_id AS user_id, COUNT(*) AS n FROM conversations WHERE tenant_id = ? AND status = 'human_active' AND assignee_user_id IS NOT NULL GROUP BY assignee_user_id", this.tenantId)
      .all<{ user_id: string; n: number }>()
      .then((r) => r.results)
  }

  /** En espera y sin asignar, la más antigua primero (para repartir cuando alguien se conecta) */
  waiting(limit: number) {
    return this.q(
      `SELECT c.id, c.queue_id, c.campaign_id, ${convCcSql('c')} AS cc_id
       FROM conversations c WHERE c.tenant_id = ? AND c.status = 'waiting_human' AND c.assignee_user_id IS NULL AND c.ended_at IS NULL
       ORDER BY COALESCE(c.escalated_at, c.last_message_at) LIMIT ?`,
      this.tenantId, limit,
    )
      .all<{ id: string; queue_id: string | null; cc_id: string | null; campaign_id: string | null }>()
      .then((r) => r.results)
  }

  /** Otras conversaciones del mismo visitante (historial en el panel del contacto) */
  visitorHistory(visitorId: string, exceptId: string) {
    return this.q(
      'SELECT id, agent_id, status, started_at, last_message_at, summary, title FROM conversations WHERE tenant_id = ? AND visitor_id = ? AND id <> ? ORDER BY last_message_at DESC LIMIT 10',
      this.tenantId, visitorId, exceptId,
    )
      .all<Pick<InboxConversation, 'id' | 'agent_id' | 'status' | 'started_at' | 'last_message_at' | 'summary' | 'title'>>()
      .then((r) => r.results)
  }

  /* ---------- mensajes ---------- */
  /** Timeline completo (incluye notas internas y eventos): solo para la bandeja */
  timeline(convId: string, limit = 500) {
    return this.q(
      `SELECT m.*, u.name AS author_name, u.email AS author_email FROM messages m LEFT JOIN users u ON u.id = m.author_id AND u.tenant_id = m.tenant_id
       WHERE m.tenant_id = ? AND m.conversation_id = ? ORDER BY m.created_at, m.rowid LIMIT ?`,
      this.tenantId, convId, limit,
    )
      .all<InboxMessage & { author_name: string | null; author_email: string | null }>()
      .then((r) => r.results)
  }

  /**
   * Inserta un mensaje de humano, nota o evento del sistema.
   * Notas y eventos no cuentan para el límite de mensajes ni cambian el título.
   */
  async insert(m: { id?: string; conversation_id: string; role: InboxMessage['role']; sender: InboxMessage['sender']; author_id: string | null; kind: InboxMessage['kind']; content: string }) {
    const id = m.id ?? crypto.randomUUID()
    const t = Date.now()
    const counts = m.kind === 'text' ? 1 : 0
    await this.db.batch([
      this.db
        .prepare(
          "INSERT INTO messages (id, tenant_id, conversation_id, role, content, tokens_in, tokens_out, model_id, estimated, sources_json, created_at, sender, author_id, kind) VALUES (?, ?, ?, ?, ?, 0, 0, NULL, 0, NULL, ?, ?, ?, ?)",
        )
        .bind(id, this.tenantId, m.conversation_id, m.role, m.content, t, m.sender, m.author_id, m.kind),
      this.db
        .prepare(`UPDATE conversations SET last_message_at = CASE WHEN ? = 1 THEN ? ELSE last_message_at END, message_count = message_count + ? WHERE tenant_id = ? AND id = ?`)
        .bind(counts, t, counts, this.tenantId, m.conversation_id),
    ])
    return { id, created_at: t }
  }

  /* ---------- colas ---------- */
  // Colas y respuestas rápidas: las del Contact Center del filtro y las compartidas (cc_id NULL)
  private get ccOwn() {
    return this.cc ? ' AND (cc_id = ? OR cc_id IS NULL)' : ''
  }
  private get ccOwnVals() {
    return this.cc ? [this.cc] : []
  }
  queues() {
    return this.q(`SELECT * FROM queues WHERE tenant_id = ?${this.ccOwn} ORDER BY name`, this.tenantId, ...this.ccOwnVals).all<QueueRow>().then((r) => r.results)
  }
  queue(queueId: string) {
    return this.q(`SELECT * FROM queues WHERE tenant_id = ? AND id = ?${this.ccOwn}`, this.tenantId, queueId, ...this.ccOwnVals).first<QueueRow>()
  }
  async createQueue(name: string): Promise<string> {
    const id = crypto.randomUUID()
    await this.q('INSERT INTO queues (id, tenant_id, name, created_at, cc_id) VALUES (?, ?, ?, ?, ?)', id, this.tenantId, name, Date.now(), this.cc).run()
    return id
  }
  async renameQueue(queueId: string, name: string) {
    await this.q('UPDATE queues SET name = ? WHERE tenant_id = ? AND id = ?', name, this.tenantId, queueId).run()
  }
  async deleteQueue(queueId: string) {
    await this.db.batch([
      this.db.prepare('DELETE FROM queue_members WHERE tenant_id = ? AND queue_id = ?').bind(this.tenantId, queueId),
      this.db.prepare('UPDATE conversations SET queue_id = NULL WHERE tenant_id = ? AND queue_id = ?').bind(this.tenantId, queueId),
      this.db.prepare('DELETE FROM queues WHERE tenant_id = ? AND id = ?').bind(this.tenantId, queueId),
    ])
  }
  /** Reemplaza los integrantes de una cola (solo usuarios de este cliente) */
  async setMembers(queueId: string, userIds: string[]) {
    const stmts = [this.db.prepare('DELETE FROM queue_members WHERE tenant_id = ? AND queue_id = ?').bind(this.tenantId, queueId)]
    for (const u of userIds) {
      stmts.push(
        this.db
          .prepare('INSERT OR IGNORE INTO queue_members (tenant_id, queue_id, user_id) SELECT ?, ?, id FROM users WHERE tenant_id = ? AND id = ?')
          .bind(this.tenantId, queueId, this.tenantId, u),
      )
    }
    await this.db.batch(stmts)
  }
  members() {
    return this.q('SELECT queue_id, user_id FROM queue_members WHERE tenant_id = ?', this.tenantId)
      .all<{ queue_id: string; user_id: string }>()
      .then((r) => r.results)
  }
  queuesOf(userId: string) {
    return this.q('SELECT queue_id FROM queue_members WHERE tenant_id = ? AND user_id = ?', this.tenantId, userId)
      .all<{ queue_id: string }>()
      .then((r) => r.results.map((x) => x.queue_id))
  }
  async removeUser(userId: string) {
    await this.db.batch([
      this.db.prepare('DELETE FROM queue_members WHERE tenant_id = ? AND user_id = ?').bind(this.tenantId, userId),
      this.db.prepare('DELETE FROM agent_presence WHERE tenant_id = ? AND user_id = ?').bind(this.tenantId, userId),
    ])
  }

  /* ---------- presencia (instantánea; el estado en vivo está en el InboxHub) ---------- */
  presence() {
    if (this.cc)
      return this.q('SELECT p.user_id, p.status, p.max_chats, p.last_assigned_at, p.updated_at FROM agent_presence p JOIN users u ON u.tenant_id = p.tenant_id AND u.id = p.user_id WHERE p.tenant_id = ? AND u.cc_id = ?', this.tenantId, this.cc)
        .all<PresenceRow>()
        .then((r) => r.results)
    return this.q('SELECT user_id, status, max_chats, last_assigned_at, updated_at FROM agent_presence WHERE tenant_id = ?', this.tenantId)
      .all<PresenceRow>()
      .then((r) => r.results)
  }
  presenceOf(userId: string) {
    return this.q('SELECT user_id, status, max_chats, last_assigned_at, updated_at FROM agent_presence WHERE tenant_id = ? AND user_id = ?', this.tenantId, userId).first<PresenceRow>()
  }
  async setPresence(userId: string, f: { status?: PresenceStatus; max_chats?: number }) {
    const t = Date.now()
    await this.q(
      `INSERT INTO agent_presence (tenant_id, user_id, status, max_chats, updated_at)
       SELECT ?, id, COALESCE(?, 'offline'), COALESCE(?, 4), ? FROM users WHERE tenant_id = ? AND id = ?
       ON CONFLICT(tenant_id, user_id) DO UPDATE SET status = COALESCE(?, status), max_chats = COALESCE(?, max_chats), updated_at = ?`,
      this.tenantId, f.status ?? null, f.max_chats ?? null, t, this.tenantId, userId, f.status ?? null, f.max_chats ?? null, t,
    ).run()
  }

  /** Personas activas del cliente que están «En línea» (sin contar a exceptUserId) */
  async onlineCount(exceptUserId = ''): Promise<number> {
    const r = await this.q(
      `SELECT COUNT(*) AS n FROM agent_presence p JOIN users u ON u.tenant_id = p.tenant_id AND u.id = p.user_id AND u.status = 'active'
       WHERE p.tenant_id = ? AND p.status = 'online' AND p.user_id != ?`,
      this.tenantId, exceptUserId,
    ).first<{ n: number }>()
    return r?.n ?? 0
  }

  /**
   * Pone a la persona «En línea» solo si hay lugar (límite de usuarios simultáneos de SU Contact Center).
   * Cuenta solo a las personas del mismo Contact Center (u.cc_id IS el de la persona).
   * Es una sola sentencia: D1 la ejecuta completa, así que dos personas que se conectan al mismo tiempo
   * no pueden pasar el límite. Devuelve false si no había lugar.
   */
  async goOnlineIfRoom(userId: string, limit: number): Promise<boolean> {
    const t = Date.now()
    const r = await this.q(
      `INSERT INTO agent_presence (tenant_id, user_id, status, max_chats, updated_at)
       SELECT ?, id, 'online', 4, ? FROM users
       WHERE tenant_id = ? AND id = ?
         AND (SELECT COUNT(*) FROM agent_presence p JOIN users u ON u.tenant_id = p.tenant_id AND u.id = p.user_id AND u.status = 'active'
              WHERE p.tenant_id = ? AND p.status = 'online' AND p.user_id != ?
                AND u.cc_id IS (SELECT me.cc_id FROM users me WHERE me.tenant_id = ? AND me.id = ?)) < ?
       ON CONFLICT(tenant_id, user_id) DO UPDATE SET status = 'online', updated_at = excluded.updated_at`,
      this.tenantId, t, this.tenantId, userId, this.tenantId, userId, this.tenantId, userId, limit,
    ).run()
    return (r.meta?.changes ?? 0) > 0
  }

  /** Personas que pueden atender la bandeja (todos los roles del cliente) */
  team() {
    const cc = this.cc ? ' AND cc_id = ?' : ''
    return this.q(`SELECT id, email, name, role, cc_id FROM users WHERE tenant_id = ? AND status = 'active'${cc} ORDER BY COALESCE(name, email)`, this.tenantId, ...(this.cc ? [this.cc] : []))
      .all<{ id: string; email: string; name: string | null; role: string; cc_id: string | null }>()
      .then((r) => r.results)
  }

  /* ---------- respuestas rápidas ---------- */
  quickReplies() {
    return this.q(`SELECT id, shortcut, text, created_at FROM quick_replies WHERE tenant_id = ?${this.ccOwn} ORDER BY shortcut`, this.tenantId, ...this.ccOwnVals).all<QuickReplyRow>().then((r) => r.results)
  }
  async createQuickReply(shortcut: string, text: string): Promise<string> {
    const id = crypto.randomUUID()
    await this.q('INSERT INTO quick_replies (id, tenant_id, shortcut, text, created_at, cc_id) VALUES (?, ?, ?, ?, ?, ?)', id, this.tenantId, shortcut, text, Date.now(), this.cc).run()
    return id
  }
  async updateQuickReply(qrId: string, shortcut: string, text: string): Promise<boolean> {
    const r = await this.q(`UPDATE quick_replies SET shortcut = ?, text = ? WHERE tenant_id = ? AND id = ?${this.ccOwn}`, shortcut, text, this.tenantId, qrId, ...this.ccOwnVals).run()
    return r.meta.changes > 0
  }
  async deleteQuickReply(qrId: string): Promise<boolean> {
    const r = await this.q(`DELETE FROM quick_replies WHERE tenant_id = ? AND id = ?${this.ccOwn}`, this.tenantId, qrId, ...this.ccOwnVals).run()
    return r.meta.changes > 0
  }

  /* ---------- métricas (de los tiempos precalculados en conversations) ---------- */
  async metrics(from: number) {
    const [ccw, ccv] = this.ccConv('conversations')
    const r = await this.q(
      `SELECT
         COUNT(*) AS escalated,
         SUM(CASE WHEN assigned_at IS NOT NULL THEN 1 ELSE 0 END) AS assigned,
         AVG(CASE WHEN assigned_at IS NOT NULL THEN assigned_at - escalated_at END) AS avg_assign_ms,
         AVG(CASE WHEN first_human_response_at IS NOT NULL THEN first_human_response_at - escalated_at END) AS avg_first_response_ms,
         SUM(CASE WHEN status = 'closed' AND assigned_at IS NULL THEN 1 ELSE 0 END) AS abandoned
       FROM conversations WHERE tenant_id = ? AND escalated_at >= ? AND ${ccw}`,
      this.tenantId, from, ...ccv,
    ).first<Record<string, number | null>>()
    const total = await this.q(`SELECT COUNT(*) AS n, SUM(CASE WHEN escalated_at IS NULL THEN 1 ELSE 0 END) AS ai_only FROM conversations WHERE tenant_id = ? AND started_at >= ? AND (channel IS NULL OR channel <> 'voice') AND ${ccw}`, this.tenantId, from, ...ccv).first<{ n: number; ai_only: number | null }>()
    return {
      conversations: total?.n ?? 0,
      ai_only: Number(total?.ai_only ?? 0),
      escalated: Number(r?.escalated ?? 0),
      assigned: Number(r?.assigned ?? 0),
      abandoned: Number(r?.abandoned ?? 0),
      avg_assign_ms: r?.avg_assign_ms == null ? null : Math.round(r.avg_assign_ms),
      avg_first_response_ms: r?.avg_first_response_ms == null ? null : Math.round(r.avg_first_response_ms),
    }
  }
}
