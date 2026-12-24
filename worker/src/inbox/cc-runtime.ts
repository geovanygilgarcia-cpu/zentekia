/*
  Contact Center en tiempo de ejecución (v13): lo que pasa mientras se atiende.
    - Estados del agente (disponible, postllamada, descanso, comida, capacitación, reunión, ausente, desconectado):
      se guardan en agent_presence (status para el reparto + aux con el motivo) y en la bitácora cc_state_log.
      «Disponible» = en línea y recibe conversaciones; los demás (salvo desconectado) son «ausente» con su motivo.
    - Postllamada automática: al cerrar con tipificación, la persona queda en postllamada los segundos de la
      campaña y vuelve sola a disponible (lo aplica el reparto, así no depende de que el navegador siga abierto).
    - Flujos: corre el flujo publicado del canal y guarda su estado en la conversación.
    - Copiloto: sugerencia de respuesta, resumen y tipificación (solo con el módulo de IA).
*/
import type { Env } from '../env'
import { InboxRepo } from '../db/inbox-repo'
import { CcOpsRepo } from '../db/cc-ops-repo'
import { TenantRepo } from '../db/tenant-repo'
import { parseJson, type AgentConfig, type AgentRow, type TenantRow } from '../db/types'
import { inboxEvent, requestDispatch, InboxError } from './core'
import { flowSchema, stepFlow, type FlowOutcome, type FlowState } from './flows'
import { campaignConfig, inSchedule, type ChannelRoute, type CampaignConfig } from '../lib/cc-campaign'
import { resolveModel } from '../models/router'
import { recordUsage, budgetAllows } from '../billing/meter'

export const AGENT_STATES = ['available', 'wrap', 'break', 'lunch', 'training', 'meeting', 'away', 'offline'] as const
export type AgentState = (typeof AGENT_STATES)[number]
export const STATE_LABEL: Record<AgentState, string> = {
  available: 'Disponible',
  wrap: 'Postllamada',
  break: 'Descanso',
  lunch: 'Comida',
  training: 'Capacitación',
  meeting: 'Reunión',
  away: 'Ausente',
  offline: 'Desconectado',
}

/** Estado de siempre o motivo de pausa propio del Contact Center (p_…, ver lib/cc-perms.ts) */
export type AnyState = AgentState | `p_${string}`
const PAUSE_RE = /^p_[a-z0-9_]{1,30}$/
export const isPause = (s: string): s is `p_${string}` => PAUSE_RE.test(s)

/** Estado del agente a partir de su presencia */
export function stateOf(p: { status: string; aux?: string | null } | null | undefined): AnyState {
  if (!p || p.status === 'offline') return 'offline'
  if (p.status === 'online') return 'available'
  const aux = p.aux ?? ''
  if ((AGENT_STATES as readonly string[]).includes(aux)) return aux as AgentState
  return isPause(aux) ? aux : 'away'
}

/** Estados que puede elegir la gente de un Contact Center: los de siempre + sus motivos de pausa (antes de «Ausente») */
export function statesFor(pauses: Array<{ id: string; label: string }>): Array<{ id: AnyState; label: string; custom?: true }> {
  const base = AGENT_STATES.map((id) => ({ id: id as AnyState, label: STATE_LABEL[id] }))
  const i = base.findIndex((x) => x.id === 'away')
  return [...base.slice(0, i), ...pauses.map((p) => ({ id: p.id as AnyState, label: p.label, custom: true as const })), ...base.slice(i)]
}

/** Nombre de un estado (los motivos propios salen de la configuración del Contact Center) */
export function stateLabel(state: string, pauses: Array<{ id: string; label: string }> = []): string {
  if (state in STATE_LABEL) return STATE_LABEL[state as AgentState]
  return pauses.find((p) => p.id === state)?.label ?? 'Pausa'
}

/**
 * Cambia el estado de una persona. limit = usuarios simultáneos de su Contact Center (solo cuenta «Disponible»).
 * by = quien lo cambió (supervisor que fuerza el estado) o null si fue la propia persona.
 */
export async function setAgentState(env: Env, tenantId: string, user: { id: string; cc_id?: string | null }, state: AnyState, o: { by?: string | null; limit?: number | null; until?: number | null } = {}) {
  const inbox = new InboxRepo(env.DB, tenantId)
  const t = Date.now()
  if (state === 'available') {
    if (o.limit != null) {
      if (!(await inbox.goOnlineIfRoom(user.id, o.limit)))
        throw new InboxError(409, 'concurrent_limit', `Ya hay ${o.limit} de ${o.limit} personas en línea, el máximo de usuarios simultáneos. Espera a que alguien se desconecte o pide a tu administrador que amplíe el límite.`)
    } else await inbox.setPresence(user.id, { status: 'online' })
    await env.DB.prepare('UPDATE agent_presence SET aux = NULL, aux_since = ?, aux_until = NULL WHERE tenant_id = ? AND user_id = ?').bind(t, tenantId, user.id).run()
  } else {
    await inbox.setPresence(user.id, { status: state === 'offline' ? 'offline' : 'away' })
    await env.DB.prepare('UPDATE agent_presence SET aux = ?, aux_since = ?, aux_until = ? WHERE tenant_id = ? AND user_id = ?')
      .bind(state === 'offline' || state === 'away' ? null : state, t, o.until ?? null, tenantId, user.id)
      .run()
  }
  await new CcOpsRepo(env.DB, tenantId).logState(user.cc_id ?? null, user.id, state, o.by ?? null)
  await inboxEvent(env, tenantId, 'presence.changed', { user_id: user.id, status: state === 'available' ? 'online' : state === 'offline' ? 'offline' : 'away', state })
  if (state === 'available') await requestDispatch(env, tenantId).catch(() => null)
}

/** Registra en la bitácora un cambio de presencia que llegó por la ruta vieja (inbox/presence) */
export async function logPresence(env: Env, tenantId: string, user: { id: string; cc_id?: string | null }, status: string) {
  const st: AgentState = status === 'online' ? 'available' : status === 'offline' ? 'offline' : 'away'
  await env.DB.prepare('UPDATE agent_presence SET aux = NULL, aux_since = ?, aux_until = NULL WHERE tenant_id = ? AND user_id = ?').bind(Date.now(), tenantId, user.id).run()
  await new CcOpsRepo(env.DB, tenantId).logState(user.cc_id ?? null, user.id, st)
}

/** Quien terminó su postllamada vuelve a «Disponible» (lo llama el reparto antes de buscar a quién asignar) */
export async function endExpiredWrap(env: Env, tenantId: string) {
  const r = await env.DB.prepare("SELECT p.user_id, u.cc_id FROM agent_presence p JOIN users u ON u.tenant_id = p.tenant_id AND u.id = p.user_id WHERE p.tenant_id = ? AND p.status = 'away' AND p.aux = 'wrap' AND p.aux_until IS NOT NULL AND p.aux_until <= ?")
    .bind(tenantId, Date.now())
    .all<{ user_id: string; cc_id: string | null }>()
  for (const x of r.results) {
    const t = Date.now()
    await env.DB.prepare("UPDATE agent_presence SET status = 'online', aux = NULL, aux_since = ?, aux_until = NULL, updated_at = ? WHERE tenant_id = ? AND user_id = ? AND aux = 'wrap'").bind(t, t, tenantId, x.user_id).run()
    await new CcOpsRepo(env.DB, tenantId).logState(x.cc_id, x.user_id, 'available')
    await inboxEvent(env, tenantId, 'presence.changed', { user_id: x.user_id, status: 'online', state: 'available' })
  }
}

/* ---------- flujos ---------- */

export interface FlowRunResult extends FlowOutcome {
  /** ids de los mensajes guardados (en el orden de messages) */
  messageIds: string[]
}

/**
 * Corre el flujo publicado del canal (si tiene) para este mensaje del cliente.
 * null = el canal no tiene flujo o el flujo ya terminó (sigue la IA o la cola, como siempre).
 */
export async function runChannelFlow(env: Env, tenantId: string, agent: AgentRow, conv: { id: string; flow_json?: string | null } | null, convId: string, text: string, isNew: boolean, route: ChannelRoute, whatsapp: boolean): Promise<FlowRunResult | null> {
  const flowId = parseJson<AgentConfig>(agent.config_json, {}).flow_id
  if (!flowId) return null
  const state = parseJson<FlowState | null>(conv?.flow_json, null)
  if (state?.done) return null
  // Un flujo solo arranca con una conversación nueva (no interrumpe una que ya atendía la IA)
  if (!state && !isNew) return null
  const row = await new CcOpsRepo(env.DB, tenantId).flow(null, state?.fid ?? flowId)
  if (!row?.published_json) return null
  const parsed = flowSchema.safeParse(parseJson(row.published_json, null))
  if (!parsed.success) return null
  const open = route.cfg ? inSchedule(route.cfg) : true
  const out = stepFlow(row.id, row.version, parsed.data, state, state ? text : null, { aiMode: route.ai, open, whatsapp })
  await env.DB.prepare('UPDATE conversations SET flow_json = ? WHERE tenant_id = ? AND id = ?').bind(JSON.stringify(out.state), tenantId, convId).run()
  const inbox = new InboxRepo(env.DB, tenantId)
  const messageIds: string[] = []
  for (const m of out.messages) messageIds.push((await inbox.insert({ conversation_id: convId, role: 'assistant', sender: 'system', author_id: null, kind: 'text', content: m })).id)
  return { ...out, messageIds }
}

/* ---------- copiloto ---------- */

export interface Suggestion {
  reply: string
  summary: string
  disposition: string | null
}

/** Sugerencia del copiloto para la persona que atiende. Nunca se manda sola: el agente decide. */
export async function copilotSuggest(env: Env, tenant: TenantRow, agent: AgentRow, convId: string, cfg: CampaignConfig | null): Promise<Suggestion> {
  const repo = new TenantRepo(env.DB, tenant.id)
  if (!(await budgetAllows(repo, tenant))) throw new InboxError(402, 'budget', 'Se alcanzó el límite de consumo del mes: el copiloto no está disponible.')
  const msgs = (await repo.messages(convId, 60)).filter((m) => (m.kind ?? 'text') === 'text' && m.role !== 'system' && m.content)
  const transcript = msgs
    .slice(-30)
    .map((m) => `${m.role === 'user' ? 'CLIENTE' : 'AGENTE'}: ${m.content.replace(/\s+/g, ' ').trim().slice(0, 600)}`)
    .join('\n')
  const codes = (cfg?.dispositions ?? []).flatMap((d) => (d.children.length ? d.children.map((c) => `${d.code}/${c.code} (${d.label} · ${c.label})`) : [`${d.code} (${d.label})`]))
  const system = [
    'Eres el copiloto de una persona que atiende clientes en un contact center. Ella decide qué enviar.',
    agent.system_prompt?.trim() ? `<negocio>\n${agent.system_prompt.trim().slice(0, 4000)}\n</negocio>` : '',
    'Devuelve SOLO un JSON con: {"reply": respuesta sugerida para el cliente (breve, amable, en español), "summary": resumen de 1 o 2 frases, "disposition": código de tipificación o null}.',
    codes.length ? `Tipificaciones posibles: ${codes.join('; ')}` : 'No hay tipificaciones: usa null.',
  ]
    .filter(Boolean)
    .join('\n\n')
  const r = await resolveModel(env, repo, tenant, agent, true)
  let raw = ''
  let usage: { in: number; out: number } | null = null
  for await (const ch of r.provider.stream({ model: r.modelName, system, messages: [{ role: 'user', content: `<conversacion>\n${transcript}\n</conversacion>` }], temperature: 0.3, maxTokens: 500 }, r.creds, AbortSignal.timeout(30_000))) {
    if (ch.type === 'delta') raw += ch.text
    else usage = { in: ch.input_tokens, out: ch.output_tokens }
  }
  await recordUsage(env, repo, tenant, { model: r.model, tokensIn: usage?.in ?? Math.ceil((system.length + transcript.length) / 4), tokensOut: usage?.out ?? Math.ceil(raw.length / 4), estimated: !usage, messageId: null, conversationId: convId, kind: 'copilot' }).catch(() => 0)
  let j: Partial<Suggestion> | null = null
  const m = raw.match(/\{[\s\S]*\}/)
  if (m) {
    try {
      j = JSON.parse(m[0]) as Partial<Suggestion>
    } catch {
      j = null
    }
  }
  const valid = new Set((cfg?.dispositions ?? []).flatMap((d) => (d.children.length ? d.children.map((c) => `${d.code}/${c.code}`) : [d.code])))
  const disp = typeof j?.disposition === 'string' && valid.has(j.disposition) ? j.disposition : null
  const conv = await repo.conversation(convId)
  return {
    reply: (typeof j?.reply === 'string' && j.reply.trim() ? j.reply : raw.replace(/\{[\s\S]*\}/, '')).trim().slice(0, 2000),
    summary: (typeof j?.summary === 'string' && j.summary.trim() ? j.summary : conv?.summary || '').trim().slice(0, 600),
    disposition: disp,
  }
}

/** Configuración de la campaña de una conversación (o null) */
export async function campaignOfConversation(env: Env, tenantId: string, conv: { campaign_id?: string | null } | null) {
  if (!conv?.campaign_id) return null
  const row = await new CcOpsRepo(env.DB, tenantId).campaign(null, conv.campaign_id)
  return row ? { row, cfg: campaignConfig(row) } : null
}
