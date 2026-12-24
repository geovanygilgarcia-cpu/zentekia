/*
  API de operación del Contact Center (v13) · /v1/cc/...   (la llama routes/cc.ts)

  Agente
    GET  me                               permisos, estado, campañas, ajustes del Contact Center
    PUT  state                            { state }  disponible · postllamada · descanso · comida · capacitación · reunión · ausente · desconectado
    GET  conversations/:id/work           campaña (tipificaciones, formulario), tipificaciones previas, caso y copiloto
    POST conversations/:id/disposition    { code, form, note, close }  tipificar (y cerrar)
    POST conversations/:id/assist         copiloto: respuesta sugerida, resumen y tipificación
    POST conversations/:id/case           derivar a backoffice
    POST dialer/next                      { campaign_id }  siguiente contacto del marcador (vista previa / progresivo)
    POST dialer/contacts/:id/result       { code, form, note, callback_at }
    Telefonía (marcador automático, softphone, llamadas y monitoreo): ver routes/cc-tel.ts
  Supervisión
    GET  live?campaign=&project=          KPIs de hoy, agentes (con lo que atiende cada quien), colas y alertas
    GET|PUT supervision/settings          motivos de pausa propios, límite por estado y umbrales de alerta
    POST agents/:id/state                 { state }  forzar estado
    POST agents/:id/message               { text }   mensaje al agente (solo le llega a esa persona)
    POST conversations/:id/whisper        { text }   susurro: nota que ve quien atiende
  Configuración
    GET|PUT home · PUT brand · GET logo   inicio, guía de primeros pasos, nombre y logo: ver routes/cc-home.ts
    GET|POST projects · PUT projects/:id  proyectos: agrupan campañas (Contact Center → Proyectos → Campañas)
    GET|POST campaigns · GET|PUT campaigns/:id · POST campaigns/:id/status   (project_id y form_id en POST y PUT)
    Formularios que comparten las campañas: ver routes/cc-forms.ts
    PUT campaigns/:id/script              { script }  «Qué decir» del asesor (lib/script.ts)
    PUT campaigns/:id/logo · PUT projects/:id/logo   { logo }  data URL; null lo quita
    GET campaigns/:id/inbound-check       «¿Por qué no entra mi llamada?»: ver telephony/inbound-check.ts
    Contactos (directorio, ficha, historial, propiedades y carga de listas): ver routes/cc-people.ts
    GET campaigns/:id/lists · DELETE campaigns/:id/lists/:lid · GET campaigns/:id/contacts
    POST campaigns/:id/whatsapp-send      envío de plantilla a los contactos pendientes (por tandas)
    GET|POST exclusions · DELETE exclusions/:phone
    GET|POST flows · GET|PUT|DELETE flows/:id · POST flows/:id/publish · POST flows/:id/test · PUT channels/:id/flow
    GET|POST templates                    plantillas de WhatsApp (HSM) con su estado en Meta
    GET reports · GET reports/export · GET|POST reports/schedules · DELETE reports/schedules/:id   (?campaign= o ?project=)
    GET cases · GET|PUT cases/:id · POST cases/:id/comment · POST cases/:id/contact
    GET|POST qa/forms · PUT|DELETE qa/forms/:id · GET qa/sample · GET|POST qa/evals · GET qa/conversations/:id
    GET access · PUT access/settings · POST roles · PUT|DELETE roles/:id · PUT users/:id/role · POST users/bulk

  Siempre dentro de UN Contact Center: el del usuario o el que eligió el dueño del cliente (X-CC; si no eligió,
  el principal). Los permisos salen del rol base o del rol personalizado (lib/cc-perms.ts).
*/
import { z } from 'zod'
import type { Env } from '../env'
import type { AuthContext } from '../auth/session'
import { guard } from '../auth/session'
import { hashPassword, passwordPolicy } from '../auth/crypto'
import { PlatformRepo } from '../db/platform-repo'
import { TenantRepo } from '../db/tenant-repo'
import { InboxRepo, convCcSql, type InboxConversation } from '../db/inbox-repo'
import { ChannelRepo } from '../db/channel-repo'
import { ContactCenterRepo, publicCc } from '../db/cc-repo'
import { CcOpsRepo, phoneKey, type CampaignRow, type ContactRow } from '../db/cc-ops-repo'
import { NumbersRepo } from '../db/numbers-repo'
import { AgendaRepo, OVERDUE_MS } from '../db/agenda-repo'
import { ccNumberRoutes } from './cc-numbers'
import { ccFormRoutes } from './cc-forms'
import { agendaTime, agendaWhen, ccAgendaRoutes, publicAgenda } from './cc-agenda'
import { withinLegalHours } from '../telephony/pacing'
import { PeopleRepo } from '../db/people-repo'
import { parseJson, type AgentConfig, type ContactCenterRow, type TenantRow, type UserRow } from '../db/types'
import { clientIp, fail, json, randomToken, readJson } from '../lib/http'
import { match, toCsv } from '../lib/router'
import { toXlsx, XLSX_TYPE, type Cell } from '../lib/xlsx'
import { CC_USER_RE, ccLogin, isLicensedRole } from '../lib/products'
import { BASE_PERMS, CC_BASE_ROLES, MAX_PAUSES, PAUSE_ID_RE, PERMS, PERM_LABEL, ccSettings, loadPerms, type Perm } from '../lib/cc-perms'
import {
  AI_MODES,
  MODE_LABEL,
  agentConfigForCampaign,
  aiCapable,
  campaignConfig,
  campaignConfigSchema,
  channelRoute,
  cleanForm,
  defaultCampaignConfig,
  scheduleProblem,
  findDisposition,
  formFields,
  inSchedule,
  personPatch,
  prefillForm,
  validateCampaign,
  validateForm,
  type CampaignConfig,
} from '../lib/cc-campaign'
import { contactFields, fillNames } from '../lib/contact-fields'
import { scriptSchema } from '../lib/script'
import { buildLive, buildReport } from '../lib/cc-reports'
import { ccTelRoutes, dialerLive, publicContact } from './cc-tel'
import { ccIvrRoutes } from './cc-ivr'
import { ccApiRoutes } from './cc-api'
import { ccRecordingRoutes } from './cc-recordings'
import { ccPeopleRoutes } from './cc-people'
import { campaignsToday, ccHomeRoutes } from './cc-home'
import { campaignUses } from '../lib/cc-my-campaigns'
import { Dialer, dayStartIn, retryRuleOf } from '../telephony/dialer'
import { inboundCheck } from '../telephony/inbound-check'
import { AGENT_STATES, copilotSuggest, setAgentState, stateLabel, stateOf, statesFor, type AnyState } from '../inbox/cc-runtime'
import { aiAllowed, closeByUser, InboxError, addNote, inboxEvent, userEvent } from '../inbox/core'
import { checkFlow, flowSchema, sampleFlow, stepFlow, type FlowState } from '../inbox/flows'
import { channelCreds } from '../channels/outbound'
import { connectorFor, digits, WaError } from '../channels/whatsapp'
import { portalUrl } from '../lib/hosts'
import { sendCampaignTemplate } from '../lib/cc-missed'
import { LOGO_REQUEST, logoBody, logosOf, saveOwnerLogo } from '../lib/cc-logos'
import { ccAiPrompt } from '../lib/provision'

const DAY = 86_400_000

export async function ccOpsRoutes(env: Env, request: Request, url: URL, ctx: ExecutionContext, tenant: TenantRow, auth: AuthContext, cc: ContactCenterRow, sub: string): Promise<Response | null> {
  const m = request.method
  const impersonating = Boolean(auth.session.impersonator_id)
  const me = auth.user
  const perms = await loadPerms(env.DB, me, impersonating)
  const repo = new TenantRepo(env.DB, tenant.id)
  const ops = new CcOpsRepo(env.DB, tenant.id)
  const inbox = new InboxRepo(env.DB, tenant.id, cc.id)
  const platform = new PlatformRepo(env.DB)
  const settings = ccSettings(cc)
  /** Exige el permiso (y CSRF / solo lectura en cambios) */
  const need = (p: Perm) => {
    guard(request, env, auth)
    if (!perms.has(p)) fail(403, 'forbidden', `Tu rol no tiene permiso para esto (${PERM_LABEL[p]}).`)
  }
  const audit = (action: string, detail?: unknown) =>
    platform.audit({ actor_id: me.id, actor_email: impersonating ? `soporte:${me.email}` : me.email, tenant_id: tenant.id, action, detail: { cc: cc.name, ...(detail as object) }, ip: clientIp(request) })
  const team = () => inbox.team()
  const wrap = async <T,>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn()
    } catch (e) {
      if (e instanceof InboxError) fail(e.status, e.code, e.message)
      if (e instanceof WaError) fail(e.status >= 500 ? 502 : e.status, 'whatsapp', e.message)
      throw e
    }
  }
  const campaignOr404 = async (id: string) => {
    const c = await ops.campaign(cc.id, id)
    if (!c) fail(404, 'not_found', 'Campaña no encontrada.')
    return c!
  }
  const projectOr404 = async (id: string) => {
    const pr = await ops.project(cc.id, id)
    if (!pr) fail(404, 'not_found', 'Proyecto no encontrado.')
    return pr!
  }
  const formOr404 = async (id: string) => (await ops.form(cc.id, id)) ?? fail(404, 'not_found', 'Ese formulario ya no existe.')
  /** Estado válido para este Contact Center: uno de siempre o uno de sus motivos de pausa */
  const stateBody = z.object({ state: z.string().max(40) })
  const draftBody = z.object({
    ref: z.string().max(80).regex(/^(contact|conv):[\w-]+$/),
    data: z.object({ form: z.record(z.string().max(40), z.string().max(2000)).default({}), code: z.string().max(130).default(''), note: z.string().max(2000).default(''), cb: z.string().max(40).default(''), when: z.object({ tz: z.string().max(60), user_id: z.string().max(64).nullable() }).optional() }),
  })
  const validState = (st: string): AnyState => {
    if ((AGENT_STATES as readonly string[]).includes(st) || settings.pauses.some((x) => x.id === st)) return st as AnyState
    fail(400, 'state', 'Ese estado no existe en este Contact Center.')
    return 'away'
  }
  /** Filtro por campaña o por proyecto (?campaign= · ?project=): el proyecto se vuelve la lista de sus campañas */
  const scopeFilter = async () => {
    const campaignId = url.searchParams.get('campaign') || null
    const projectId = url.searchParams.get('project') || null
    if (campaignId) return { campaignId, campaignIds: null, project: null }
    if (!projectId) return { campaignId: null, campaignIds: null, project: null }
    const pr = await projectOr404(projectId)
    return { campaignId: null, campaignIds: await ops.campaignIdsOfProject(cc.id, pr.id), project: pr }
  }
  /**
    Conversación del Contact Center que puede ver quien pregunta. Misma regla que la bandeja (routes/inbox.ts): supervisión
    ve todo; los demás, lo suyo, lo que no tiene cola y lo de sus colas. Quien trabaja casos ve también las derivadas.
    `all`: para acciones cuyo permiso ya cubre todo el Contact Center (calidad, supervisión).
  */
  const convOr404 = async (id: string, all = false) => {
    const c = await inbox.conversation(id)
    if (!c || !(await inbox.inScope(c))) fail(404, 'not_found', 'Conversación no encontrada.')
    const visible =
      all ||
      isLead ||
      impersonating ||
      ['owner', 'editor', 'supervisor'].includes(me.role) ||
      c!.assignee_user_id === me.id ||
      !c!.queue_id ||
      (await inbox.queuesOf(me.id)).includes(c!.queue_id) ||
      (perms.has('backoffice.cases') && Boolean(await ops.caseOfConversation(c!.id)))
    if (!visible) fail(404, 'not_found', 'Conversación no encontrada.')
    return c! as InboxConversation & { campaign_id?: string | null; disposition_code?: string | null; channel_id?: string | null }
  }
  const isLead = perms.has('supervision.view')
  /** Solo el dueño o un administrador real del cliente/Contact Center reparte poderes de administración */
  const isAdmin = impersonating || me.role === 'owner' || me.role === 'editor'
  const noEscalation = (role: string, permsList: string[]) => {
    if (!isAdmin && (role === 'editor' || permsList.includes('access.manage'))) fail(403, 'forbidden', 'Solo un administrador puede dar permisos de administración o de roles y acceso.')
  }
  /** Un rol personalizado con poderes de administración solo lo toca un administrador */
  const adminRoleGuard = (r: { base_role: string; perms_json: string }) => {
    if (!isAdmin && (r.base_role === 'editor' || parseJson<string[]>(r.perms_json, []).includes('access.manage'))) fail(403, 'forbidden', 'Solo un administrador puede cambiar un rol con permisos de administración o de roles y acceso.')
  }
  let p: Record<string, string> | null

  /* ======================= agente ======================= */
  if (sub === 'me' && m === 'GET') {
    guard(request, env, auth)
    const pres = await env.DB.prepare('SELECT status, aux, aux_until FROM agent_presence WHERE tenant_id = ? AND user_id = ?').bind(tenant.id, me.id).first<{ status: string; aux: string | null; aux_until: number | null }>()
    const [camps, projects] = await Promise.all([ops.campaigns(cc.id), ops.projects(cc.id)])
    const uses = perms.has('workspace') ? await campaignUses(env.DB, tenant.id, cc.id, camps.filter((c) => c.status === 'active')) : null
    return json({
      perms: [...perms],
      perm_labels: PERM_LABEL,
      states: statesFor(settings.pauses),
      state: stateOf(pres),
      wrap_until: pres?.aux === 'wrap' ? pres.aux_until ?? null : null,
      cc: { ...publicCc(cc), settings, ai_capable: aiCapable(tenant, cc) },
      campaigns: camps.map((c) => {
        const cfg = campaignConfig(c)
        // access: puede atenderla (es de su equipo, no tiene equipo o supervisa); use: sus canales, si está activa
        return { id: c.id, name: c.name, description: cfg.description, status: c.status, project_id: c.project_id ?? null, dialer: cfg.dialer.mode, access: !cfg.user_ids.length || cfg.user_ids.includes(me.id) || perms.has('supervision.view'), use: uses?.get(c.id) ?? null }
      }),
      projects: projects.map((x) => ({ id: x.id, name: x.name })),
      modes: MODE_LABEL,
    })
  }

  if (sub === 'state' && m === 'PUT') {
    guard(request, env, auth)
    const b = await readJson(request, stateBody)
    const state = validState(b.state)
    if (me.role === 'backoffice' && state === 'available') fail(400, 'backoffice', 'Backoffice no recibe conversaciones de la bandeja.')
    const own = me.cc_id ? await new ContactCenterRepo(env.DB).byId(tenant.id, me.cc_id) : null
    await wrap(() => setAgentState(env, tenant.id, me, state, { limit: own?.concurrent ?? null }))
    return json({ ok: true, state })
  }

  /** Lo que la configuración de una campaña puede nombrar: canales, propiedades y números de este Contact Center */
  const ownConfig = async () => {
    const [agents, props, numbers] = await Promise.all([repo.listAgents(), new PeopleRepo(env.DB, tenant.id, cc.id).props(), new NumbersRepo(env.DB, tenant.id, cc.id).list()])
    return { agents, props, numbers }
  }
  /** Con qué se abre el formulario de una persona en una campaña, y lo que el asesor dejó escrito sin guardar */
  // since = desde cuándo lo tiene en curso: un borrador anterior es de una llamada que ya se cerró
  const openForm = async (cfg: CampaignConfig, campaignId: string, personId: string | null, base: { phone: string | null; name: string | null; email: string | null }, ref: string, since = 0) => {
    const [last, person, draft] = await Promise.all([ops.lastForm(campaignId, personId), personId ? new PeopleRepo(env.DB, tenant.id, cc.id).person(personId) : null, ops.draft(me.id, ref)])
    const who = { phone: person?.phone ?? base.phone, name: person?.name ?? base.name, email: person?.email ?? base.email, props: parseJson<Record<string, string>>(person?.props_json, {}) }
    return { form: prefillForm(cfg, who, parseJson<Record<string, unknown>>(last?.form_json, {})), saved_at: last?.created_at ?? null, name: who.name, draft: draft && draft.updated_at >= since ? { ...draft.data, at: draft.updated_at } : null }
  }
  /** Campos ligados con «actualizar»: lo que se guardó pasa a la ficha del contacto */
  const syncPerson = async (cfg: CampaignConfig, form: Record<string, string>, personId: string | null | undefined) => {
    if (!personId || !cfg.form.some((f) => f.prop && f.sync && f.prop !== 'phone')) return
    const people = new PeopleRepo(env.DB, tenant.id, cc.id)
    const [person, defs] = await Promise.all([people.person(personId), people.props()])
    const patch = person && personPatch(cfg, form, defs, person)
    if (patch) await people.update(personId, patch)
  }
  /** Formularios sin vínculo: el nombre y el correo se reconocen por su etiqueta */
  const guessed = (cfg: CampaignConfig, form: Record<string, string>) => {
    const keys = contactFields(cfg)
    const get = (prop: 'name' | 'email', max: number) => (keys[prop] && !cfg.form.some((f) => f.prop === prop) && form[keys[prop]]?.trim().slice(0, max)) || null
    return { name: get('name', 120), email: get('email', 200) }
  }

  if ((p = match('conversations/:id/work', sub)) && m === 'GET') {
    guard(request, env, auth)
    if (!perms.has('workspace') && !perms.has('supervision.view') && !perms.has('backoffice.cases')) fail(403, 'forbidden', 'Tu rol no tiene permiso para esto.')
    const conv = await convOr404(p.id!)
    const agent = await repo.agent(conv.agent_id)
    const route = agent ? await channelRoute(env, tenant, agent, conv.channel === 'whatsapp' ? 'whatsapp' : 'web', aiAllowed(tenant, agent)) : null
    const campRow = conv.campaign_id ? await ops.campaign(cc.id, conv.campaign_id) : route?.campaign ?? null
    const cfg = campRow ? campaignConfig(campRow) : null
    const [disps, kase] = await Promise.all([ops.dispositionsOf(conv.id), ops.caseOfConversation(conv.id)])
    const personId = (conv as { person_id?: string | null }).person_id ?? null
    return json({
      campaign: campRow && cfg ? { id: campRow.id, name: campRow.name, logo: (await logosOf(env.DB, cc)).campaign(campRow), dispositions: cfg.dispositions, form: cfg.form, script: cfg.script, require_disposition: cfg.require_disposition && cfg.dispositions.length > 0, wrap_sec: cfg.wrap_sec, mode: route?.mode ?? null } : null,
      dispositions: disps.map((d) => ({ id: d.id, code: d.code, label: d.label, outcome: d.outcome, form: parseJson(d.form_json, {}), note: d.note, user: d.user_name || d.user_email, created_at: d.created_at })),
      case: kase ? { id: kase.id, number: kase.number, status: kase.status, due_at: kase.due_at } : null,
      // Copiloto: modo copiloto de la campaña, o cualquier Contact Center con IA si lo pide la persona
      copilot: Boolean(agent && aiCapable(tenant, cc) && (route?.mode === 'copilot' || route?.mode === 'ai_first' || cc.ai)),
      copilot_default: route?.mode === 'copilot',
      ai_mode: route?.mode ? MODE_LABEL[route.mode] : null,
      ai_available: Boolean(route?.ai),
      person_id: personId,
      ...(cfg && campRow ? await openForm(cfg, campRow.id, personId, { phone: conv.contact_phone ?? null, name: conv.contact_name ?? null, email: conv.contact_email ?? null }, `conv:${conv.id}`) : {}),
    })
  }

  if ((p = match('conversations/:id/disposition', sub)) && m === 'POST') {
    need('workspace')
    const conv = await convOr404(p.id!)
    if (!isLead && conv.assignee_user_id !== me.id) fail(403, 'forbidden', 'Solo puedes ponerle resultado a las conversaciones que atiendes.')
    const b = await readJson(request, z.object({ code: z.string().max(130), form: z.record(z.string(), z.unknown()).default({}), note: z.string().trim().max(2000).optional(), close: z.boolean().default(false) }))
    const agent = await repo.agent(conv.agent_id)
    const campRow = conv.campaign_id ? await ops.campaign(cc.id, conv.campaign_id) : agent ? (await channelRoute(env, tenant, agent, conv.channel === 'whatsapp' ? 'whatsapp' : 'web', false)).campaign : null
    if (!campRow) fail(400, 'no_campaign', 'Esta conversación no pertenece a ninguna campaña: no hay resultados que aplicar.')
    const cfg = campaignConfig(campRow)
    const d = findDisposition(cfg, b.code)
    if (!d) fail(400, 'disposition', 'Elige un resultado de la lista (con su detalle, si tiene).')
    const err = validateForm(cfg, b.form)
    if (err) fail(400, 'form', err)
    const form = cleanForm(cfg, b.form)
    await ops.addDisposition({ cc_id: cc.id, campaign_id: campRow!.id, conversation_id: conv.id, contact_id: null, user_id: me.id, code: d!.code, label: d!.label, outcome: d!.outcome, form_json: JSON.stringify(form), form_version: campRow!.form_version, note: b.note || null })
    const personId = (conv as { person_id?: string | null }).person_id
    await syncPerson(cfg, form, personId)
    // El nombre que se capturó, si la persona todavía no tiene
    const said = guessed(cfg, form).name
    if (said) {
      const people = new PeopleRepo(env.DB, tenant.id, cc.id)
      if (personId && !(await people.person(personId))?.name) await people.update(personId, { name: said })
      await env.DB.prepare("UPDATE conversations SET contact_name = ? WHERE tenant_id = ? AND id = ? AND COALESCE(contact_name, '') = ''").bind(said, tenant.id, conv.id).run()
    }
    await ops.dropDraft(me.id, `conv:${conv.id}`)
    await new InboxRepo(env.DB, tenant.id).insert({ conversation_id: conv.id, role: 'system', sender: 'system', author_id: me.id, kind: 'event', content: `Resultado: ${d!.label}.` })
    await inboxEvent(env, tenant.id, 'conversation.updated', { conversation_id: conv.id })
    if (b.close && !conv.ended_at) await wrap(() => closeByUser(env, ctx, tenant, conv.id, me.id, portalUrl(env, url, tenant.slug)))
    await audit('cc.disposition', { conversation_id: conv.id, code: d!.code })
    return json({ ok: true, wrap_sec: b.close && conv.assignee_user_id === me.id ? cfg.wrap_sec : 0 })
  }

  if ((p = match('conversations/:id/assist', sub)) && m === 'POST') {
    need('workspace')
    const conv = await convOr404(p.id!)
    if (!aiCapable(tenant, cc)) fail(400, 'no_ai', 'El copiloto necesita el módulo de IA. Pide a Zentekia que lo active en tu Contact Center.')
    const agent = await repo.agent(conv.agent_id)
    if (!agent) fail(404, 'not_found', 'Canal no encontrado.')
    const campRow = conv.campaign_id ? await ops.campaign(cc.id, conv.campaign_id) : null
    const s = await wrap(() => copilotSuggest(env, tenant, agent!, conv.id, campRow ? campaignConfig(campRow) : null))
    return json(s)
  }

  if ((p = match('conversations/:id/case', sub)) && m === 'POST') {
    need('workspace')
    const conv = await convOr404(p.id!)
    const b = await readJson(request, z.object({ subject: z.string().trim().min(3).max(140), sla_hours: z.number().int().min(1).max(720).default(24), priority: z.enum(['low', 'normal', 'high']).default('normal'), summary: z.string().trim().max(4000).optional(), assignee_user_id: z.string().max(64).nullable().optional() }))
    if (b.assignee_user_id && !(await team()).some((u) => u.id === b.assignee_user_id)) fail(400, 'user', 'Esa persona no es de este Contact Center.')
    const lastDisp = (await ops.dispositionsOf(conv.id)).pop()
    const r = await ops.createCase({
      cc_id: cc.id,
      subject: b.subject,
      origin: conv.channel === 'whatsapp' ? 'whatsapp' : 'web',
      conversation_id: conv.id,
      campaign_id: conv.campaign_id ?? null,
      priority: b.priority,
      sla_hours: b.sla_hours,
      assignee_user_id: b.assignee_user_id ?? null,
      created_by: me.id,
      summary: b.summary || conv.summary || null,
      form_json: lastDisp?.form_json ?? null,
    })
    await new InboxRepo(env.DB, tenant.id).insert({ conversation_id: conv.id, role: 'system', sender: 'system', author_id: me.id, kind: 'event', content: `Derivada a backoffice: caso #${r.number} «${b.subject}».` })
    await inboxEvent(env, tenant.id, 'conversation.updated', { conversation_id: conv.id })
    await audit('cc.case_created', { case: r.number, conversation_id: conv.id })
    return json(r)
  }

  /* ======================= supervisión ======================= */
  if (sub === 'live' && m === 'GET') {
    need('supervision.view')
    const [t, queues, sc, camps] = await Promise.all([team(), inbox.queues(), scopeFilter(), ops.allCampaigns(cc.id)])
    if (sc.campaignId) await campaignOr404(sc.campaignId)
    const live = await buildLive(env.DB, tenant.id, { ccId: cc.id, campaignId: sc.campaignId, campaignIds: sc.campaignIds, settings, team: t, queues, campaigns: camps.map((c) => ({ id: c.id, name: c.name })) })
    // Marcador y telefonía: campañas del filtro que no estén archivadas
    const scoped = camps.filter((c) => c.status !== 'archived' && (sc.campaignId ? c.id === sc.campaignId : sc.campaignIds ? sc.campaignIds.includes(c.id) : true))
    const dialer = await dialerLive(env, tenant.id, cc.id, url.origin, scoped, t, dayStartIn('America/Mexico_City'))
    const overdue = (await new AgendaRepo(env.DB, tenant.id, cc.id).pending({ before: Date.now() - OVERDUE_MS, limit: 100 })).filter((a) => scoped.some((c) => c.id === a.campaign_id))
    return json({ ...live, dialer, agenda_overdue: overdue.map(publicAgenda), project: sc.project ? { id: sc.project.id, name: sc.project.name } : null })
  }

  if (sub === 'supervision/settings') {
    if (m === 'GET') {
      need('supervision.view')
      return json({ pauses: settings.pauses, limits: settings.limits, alerts: settings.alerts, break_alert_min: settings.break_alert_min, states: statesFor(settings.pauses).filter((x) => x.id !== 'available' && x.id !== 'offline') })
    }
    if (m === 'PUT') {
      need('supervision.act')
      const n = (min: number, max: number) => z.number().int().min(min).max(max).nullable()
      const b = await readJson(
        request,
        z.object({
          pauses: z.array(z.object({ id: z.string().regex(PAUSE_ID_RE).optional(), label: z.string().trim().min(1).max(40) })).max(MAX_PAUSES),
          limits: z.record(z.string().regex(/^[a-z0-9_]{1,32}$/), z.number().int().min(0).max(480)),
          alerts: z.object({ queue_wait_sec: n(5, 3600), wrap_max_min: n(1, 120), handle_max_min: n(1, 480), occupancy_max: n(10, 100) }),
        }),
      )
      // Ids estables: los que ya existían se conservan (la bitácora de estados los usa); los nuevos salen del nombre
      const used = new Set<string>()
      const pauses = b.pauses.map((x) => {
        const builtIn = Object.values(statesFor([])).some((y) => y.label.toLowerCase() === x.label.toLowerCase())
        if (builtIn) fail(400, 'pauses', `«${x.label}» ya es un estado de siempre.`)
        let id = x.id && settings.pauses.some((y) => y.id === x.id) ? x.id : 'p_' + (x.label.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 24) || 'pausa')
        const base = id
        for (let i = 2; used.has(id); i++) id = `${base}_${i}`
        used.add(id)
        return { id, label: x.label }
      })
      const known = new Set<string>([...AGENT_STATES, ...pauses.map((x) => x.id)])
      const limits = Object.fromEntries(Object.entries(b.limits).filter(([k2]) => known.has(k2)))
      const raw = parseJson<Record<string, unknown>>(cc.settings_json, {})
      await new ContactCenterRepo(env.DB).update(tenant.id, cc.id, { settings_json: JSON.stringify({ ...raw, pauses, limits, alerts: b.alerts }) })
      await audit('cc.supervision_settings', { pauses: pauses.length })
      return json({ ok: true, pauses })
    }
  }

  if ((p = match('agents/:id/state', sub)) && m === 'POST') {
    need('supervision.act')
    const u = (await team()).find((x) => x.id === p!.id)
    if (!u) fail(404, 'not_found', 'Esa persona no es de este Contact Center.')
    const state = validState((await readJson(request, stateBody)).state)
    // Forzar «Disponible» no salta el límite de usuarios simultáneos
    await wrap(() => setAgentState(env, tenant.id, u!, state, { by: me.id, limit: u!.cc_id ? cc.concurrent : null }))
    await userEvent(env, tenant.id, u!.id, { type: 'supervisor.state', state, label: stateLabel(state, settings.pauses), by: me.name || me.email })
    await audit('cc.state_forced', { user_id: u!.id, state })
    return json({ ok: true })
  }

  if ((p = match('agents/:id/message', sub)) && m === 'POST') {
    need('supervision.act')
    const u = (await team()).find((x) => x.id === p!.id)
    if (!u) fail(404, 'not_found', 'Esa persona no es de este Contact Center.')
    const b = await readJson(request, z.object({ text: z.string().trim().min(1).max(500) }))
    const delivered = await userEvent(env, tenant.id, u!.id, { type: 'supervisor.message', text: b.text, from: me.name || me.email })
    await audit('cc.agent_message', { user_id: u!.id })
    return json({ ok: true, delivered })
  }

  if ((p = match('conversations/:id/whisper', sub)) && m === 'POST') {
    need('supervision.act')
    const conv = await convOr404(p.id!, true)
    const b = await readJson(request, z.object({ text: z.string().trim().min(1).max(1000) }))
    await addNote(env, tenant.id, conv.id, me.id, `🔈 Susurro de supervisión: ${b.text}`)
    if (conv.assignee_user_id) await userEvent(env, tenant.id, conv.assignee_user_id, { type: 'supervisor.whisper', conversation_id: conv.id, text: b.text, from: me.name || me.email })
    await audit('cc.whisper', { conversation_id: conv.id })
    return json({ ok: true })
  }

  /* ======================= proyectos ======================= */
  const projectBody = z.object({ name: z.string().trim().min(1).max(80), description: z.string().trim().max(300).nullable().optional() })
  if (sub === 'projects' && m === 'GET') {
    guard(request, env, auth)
    const [list, camps, logos] = await Promise.all([ops.projects(cc.id, url.searchParams.get('archived') === '1'), ops.campaigns(cc.id), logosOf(env.DB, cc)])
    return json({
      items: list.map((x) => {
        const mine = camps.filter((c) => c.project_id === x.id)
        return { id: x.id, name: x.name, description: x.description, status: x.status, logo: logos.own(x.id), campaigns: mine.length, active: mine.filter((c) => c.status === 'active').length, updated_at: x.updated_at }
      }),
      unassigned: camps.filter((c) => !c.project_id || !list.some((x) => x.id === c.project_id)).length,
    })
  }
  if (sub === 'projects' && m === 'POST') {
    need('campaigns.manage')
    const b = await readJson(request, projectBody)
    const list = await ops.projects(cc.id, true)
    if (list.length >= 50) fail(400, 'limit', 'Máximo 50 proyectos por Contact Center.')
    if (list.some((x) => x.status === 'active' && x.name.toLowerCase() === b.name.toLowerCase())) fail(409, 'duplicate', 'Ya hay un proyecto con ese nombre.')
    const id = await ops.createProject(cc.id, b.name, b.description || null)
    await audit('cc.project_created', { project_id: id, name: b.name })
    return json({ id })
  }
  if ((p = match('projects/:id', sub)) && m === 'PUT') {
    need('campaigns.manage')
    const pr = await projectOr404(p.id!)
    const b = await readJson(request, projectBody.partial().extend({ status: z.enum(['active', 'archived']).optional() }))
    if (b.name && b.name.toLowerCase() !== pr.name.toLowerCase() && (await ops.projects(cc.id)).some((x) => x.id !== pr.id && x.name.toLowerCase() === b.name!.toLowerCase())) fail(409, 'duplicate', 'Ya hay un proyecto con ese nombre.')
    if (b.status === 'archived' && (await ops.liveCampaignsOfProject(cc.id, pr.id)) > 0) fail(400, 'live_campaigns', 'El proyecto tiene campañas activas o pausadas. Archívalas o muévelas a otro proyecto primero.')
    await ops.updateProject(cc.id, pr.id, { name: b.name, description: b.description === undefined ? undefined : b.description || null, status: b.status })
    await audit('cc.project_updated', { project_id: pr.id, status: b.status })
    return json({ ok: true })
  }

  if ((p = match('campaigns/:id/script', sub)) && m === 'PUT') {
    need('campaigns.manage')
    const c = await campaignOr404(p.id!)
    const b = await readJson(request, z.object({ script: scriptSchema }), 200_000)
    await env.DB.prepare("UPDATE cc_campaigns SET config_json = json_set(config_json, '$.script', json(?)), updated_at = ? WHERE tenant_id = ? AND id = ?").bind(JSON.stringify(b.script), Date.now(), tenant.id, c.id).run()
    await audit('cc.script_updated', { campaign_id: c.id, items: b.script.length })
    return json({ ok: true })
  }

  if ((p = match('projects/:id/logo', sub) ?? match('campaigns/:id/logo', sub)) && m === 'PUT') {
    need('campaigns.manage')
    const owner = sub.startsWith('projects/') ? await projectOr404(p.id!) : await campaignOr404(p.id!)
    const b = await readJson(request, z.object({ logo: logoBody.nullable() }), LOGO_REQUEST)
    await saveOwnerLogo(env.DB, cc, owner.id, b.logo)
    await audit('cc.logo_updated', { of: owner.name, logo: Boolean(b.logo) })
    return json({ ok: true })
  }

  /* ======================= campañas ======================= */
  if (sub === 'campaigns' && m === 'GET') {
    guard(request, env, auth)
    const [list, agents, queues, projects, today, forms] = await Promise.all([ops.campaigns(cc.id), repo.listAgents(), inbox.queues(), ops.projects(cc.id), campaignsToday(env.DB, tenant.id, cc.id), ops.formNames(cc.id)])
    const t = await team()
    const wa = await new ChannelRepo(env.DB, tenant.id).list()
    return json({
      items: list.map((c) => {
        const cfg = campaignConfig(c)
        return { id: c.id, name: c.name, description: cfg.description, status: c.status, project_id: c.project_id && projects.some((x) => x.id === c.project_id) ? c.project_id : null, updated_at: c.updated_at, channels: cfg.channel_ids.length, modes: cfg.modes, open: inSchedule(cfg), dialer: cfg.dialer.mode, users: cfg.user_ids.length, voice: cfg.voice, ...today.of(c.id) }
      }),
      projects: projects.map((x) => ({ id: x.id, name: x.name })),
      forms: forms.map((x) => ({ id: x.id, name: x.name })),
      channels: agents.filter((a) => a.cc_id === cc.id).map((a) => ({ id: a.id, name: a.name, whatsapp: wa.some((w) => w.agent_id === a.id), ai_ready: Boolean(a.system_prompt?.trim()) })),
      queues: queues.map((q) => ({ id: q.id, name: q.name })),
      team: t.filter((u) => u.role !== 'owner').map((u) => ({ id: u.id, name: u.name || u.email, role: u.role })),
      ai_capable: aiCapable(tenant, cc),
      modes: MODE_LABEL,
    })
  }
  if (sub === 'campaigns' && m === 'POST') {
    need('campaigns.manage')
    const b = await readJson(request, z.object({ name: z.string().trim().min(1).max(80), project_id: z.string().max(64).nullable().optional(), form_id: z.string().max(64).nullable().optional(), description: campaignConfigSchema.shape.description, schedule: campaignConfigSchema.shape.schedule.optional() }))
    const cfg = defaultCampaignConfig()
    cfg.description = b.description
    if (b.schedule) cfg.schedule = b.schedule
    const problem = scheduleProblem(cfg.schedule)
    if (problem) fail(400, 'config', problem)
    if ((await ops.campaigns(cc.id)).length >= 50) fail(400, 'limit', 'Máximo 50 campañas por Contact Center.')
    if (b.project_id) await projectOr404(b.project_id)
    if (b.form_id) await formOr404(b.form_id)
    const id = await ops.createCampaign(cc.id, b.name, JSON.stringify(cfg), b.project_id || null)
    if (b.form_id) {
      await ops.updateCampaign(cc.id, id, { form_id: b.form_id })
      await ops.applyForm(id, me.id)
    }
    await audit('cc.campaign_created', { campaign_id: id, name: b.name, project_id: b.project_id || null })
    return json({ id })
  }
  if ((p = match('campaigns/:id', sub)) && m === 'GET') {
    guard(request, env, auth)
    const c = await campaignOr404(p.id!)
    const logos = await logosOf(env.DB, cc)
    return json({ id: c.id, name: c.name, status: c.status, project_id: c.project_id ?? null, form_id: c.form_id ?? null, own_logo: logos.own(c.id), logo: logos.campaign(c), config: campaignConfig(c), stats: await ops.contactStats(c.id), updated_at: c.updated_at })
  }
  if ((p = match('campaigns/:id', sub)) && m === 'PUT') {
    need('campaigns.manage')
    const c = await campaignOr404(p.id!)
    const b = await readJson(request, z.object({ name: z.string().trim().min(1).max(80).optional(), config: campaignConfigSchema.optional(), project_id: z.string().max(64).nullable().optional(), form_id: z.string().max(64).nullable().optional(), in_numbers: z.array(z.string().max(64)).max(100).optional() }))
    if (b.project_id) await projectOr404(b.project_id)
    const newForm = b.form_id ? formFields(await formOr404(b.form_id)) : b.form_id === null ? [] : undefined
    if (b.config) {
      // Una pestaña abierta desde antes todavía manda los campos dentro de la campaña: que no se pierdan en silencio
      if (!newForm && JSON.stringify(b.config.form) !== JSON.stringify(campaignConfig(c).form)) fail(409, 'form_moved', 'Los formularios ahora se editan en la sección «Formularios». Recarga la página con Ctrl+F5.')
      b.config.form = newForm ?? b.config.form
      const err = await validateCampaign(env, tenant, cc, b.config, c.id, await ownConfig())
      // En borrador se guarda aunque un canal esté en otra campaña activa: se valida al activar
      if (err && (c.status === 'active' || !err.includes('ya está en la campaña activa'))) fail(400, 'config', err)
      if (b.config.queue_id && !(await inbox.queue(b.config.queue_id))) fail(400, 'config', 'La cola no existe.')
      const t = await team()
      if (b.config.user_ids.some((id) => !t.some((u) => u.id === id))) fail(400, 'config', 'Una de las personas no es de este Contact Center.')
    }
    // Números de entrada (ids del inventario): viven en cc_numbers, no en la configuración
    if (b.in_numbers) {
      if (c.status === 'archived') fail(400, 'archived', 'La campaña está archivada.')
      const problem = await new NumbersRepo(env.DB, tenant.id, cc.id).setCampaignInbound(c.id, b.in_numbers)
      if (problem) fail(409, 'number', problem)
    }
    // «Qué decir» se guarda aparte. La copia del formulario se queda como estaba: applyForm la pone al día y guarda la versión si cambió
    const kept = parseJson<{ form?: unknown[]; script?: unknown[] }>(c.config_json, {})
    const config_json = b.config && JSON.stringify({ ...b.config, form: kept.form ?? [], script: kept.script ?? [] })
    await ops.updateCampaign(cc.id, c.id, { name: b.name, config_json, project_id: b.project_id === undefined ? undefined : b.project_id || null, form_id: b.form_id === undefined ? undefined : b.form_id || null })
    if (newForm || c.form_id) await ops.applyForm(c.id, me.id)
    if (newForm?.length) await fillNames(env.DB, [await campaignOr404(c.id)])
    if (b.config && c.status === 'active') await applyCampaign(env, tenant, repo, b.config)
    await audit('cc.campaign_updated', { campaign_id: c.id, in_numbers: b.in_numbers, form_id: b.form_id })
    return json({ ok: true })
  }
  if ((p = match('campaigns/:id/inbound-check', sub)) && m === 'GET') {
    guard(request, env, auth)
    if (!perms.has('campaigns.manage') && !perms.has('flows.manage')) fail(403, 'forbidden', 'Tu rol no tiene permiso para revisar la telefonía de la campaña.')
    const c = await campaignOr404(p.id!)
    return json(await inboundCheck(new Dialer(env, tenant.id, url.origin), c, { pauses: ccSettings(cc).pauses, showUrls: isAdmin }))
  }
  if ((p = match('campaigns/:id/status', sub)) && m === 'POST') {
    need('campaigns.manage')
    const c = await campaignOr404(p.id!)
    const b = await readJson(request, z.object({ status: z.enum(['draft', 'active', 'paused', 'archived']) }))
    const cfg = campaignConfig(c)
    if (b.status === 'active') {
      const err = await validateCampaign(env, tenant, cc, cfg, c.id, await ownConfig())
      if (err) fail(400, 'config', err)
      if (!cfg.channel_ids.length && !cfg.voice) fail(400, 'config', 'Agrega al menos un canal antes de activar la campaña.')
      await applyCampaign(env, tenant, repo, cfg)
    }
    await ops.updateCampaign(cc.id, c.id, { status: b.status })
    if (b.status === 'archived') await new NumbersRepo(env.DB, tenant.id, cc.id).releaseOf('campaign', c.id)
    await audit('cc.campaign_status', { campaign_id: c.id, status: b.status })
    return json({ ok: true })
  }

  /* ---------- telefonía: marcador, softphone y monitoreo (cc-tel.ts) · IVR de entrada (cc-ivr.ts) · llamadas y grabaciones (cc-recordings.ts) · contactos (cc-people.ts) ---------- */
  const telCtx = { env, request, url, tenant, me, cc, perms, need, isAdmin, check: () => void guard(request, env, auth), campaignOr404, audit }
  const tel = (await ccTelRoutes(telCtx, sub)) ?? (await ccIvrRoutes(telCtx, sub)) ?? (await ccApiRoutes(telCtx, sub)) ?? (await ccRecordingRoutes({ ...telCtx, impersonating, team }, sub)) ?? (await ccPeopleRoutes({ ...telCtx, impersonating }, sub)) ?? (await ccNumberRoutes(telCtx, sub)) ?? (await ccFormRoutes(telCtx, sub)) ?? (await ccAgendaRoutes({ ...telCtx, team }, sub)) ?? (await ccHomeRoutes({ ...telCtx, team }, sub))
  if (tel) return tel

  /* ---------- marcador: listas, contactos, exclusiones ---------- */
  if ((p = match('campaigns/:id/lists', sub))) {
    if (m === 'GET') {
      guard(request, env, auth)
      const c = await campaignOr404(p.id!)
      return json({ items: await ops.lists(c.id), stats: await ops.contactStats(c.id) })
    }
  }
  if ((p = match('campaigns/:id/lists/:lid', sub)) && m === 'DELETE') {
    need('dialer.manage')
    const c = await campaignOr404(p.id!)
    await ops.deleteList(c.id, p.lid!)
    await audit('cc.list_deleted', { campaign_id: c.id, list_id: p.lid })
    return json({ ok: true })
  }
  if ((p = match('campaigns/:id/contacts', sub)) && m === 'GET') {
    need('dialer.manage')
    const c = await campaignOr404(p.id!)
    return json({ items: await ops.contacts(c.id, { status: url.searchParams.get('status') || undefined, list: url.searchParams.get('list') || undefined, limit: 300 }) })
  }
  if (sub === 'exclusions') {
    if (m === 'GET') {
      need('dialer.manage')
      return json({ items: await ops.exclusions(cc.id) })
    }
    if (m === 'POST') {
      need('dialer.manage')
      const b = await readJson(request, z.object({ phones: z.array(z.string().max(40)).min(1).max(5000) }))
      const phones = [...new Set(b.phones.map(digits).filter((x) => x.length >= 8))]
      if (!phones.length) fail(400, 'phones', 'Ningún número válido.')
      await ops.addExclusions(cc.id, phones)
      await audit('cc.exclusions_added', { n: phones.length })
      return json({ ok: true, added: phones.length })
    }
  }
  if ((p = match('exclusions/:phone', sub)) && m === 'DELETE') {
    need('dialer.manage')
    await ops.removeExclusion(cc.id, digits(p.phone!))
    return json({ ok: true })
  }

  if (sub === 'dialer/next' && m === 'POST') {
    need('workspace')
    const b = await readJson(request, z.object({ campaign_id: z.string().max(64) }))
    const c = await campaignOr404(b.campaign_id)
    if (c.status !== 'active') fail(400, 'inactive', 'La campaña no está activa.')
    const cfg = campaignConfig(c)
    if (cfg.user_ids.length && !cfg.user_ids.includes(me.id) && !isLead) fail(403, 'forbidden', 'No estás en el equipo de esta campaña.')
    if (!withinLegalHours(cfg.dialer.legal_hours, cfg.schedule.tz)) fail(400, 'hours', 'Está fuera del horario permitido para llamar de esta campaña.')
    const contact = await ops.claimNext(c.id, me.id, { attempts: cfg.dialer.retries, daily: cfg.dialer.daily_max, dayStart: dayStartIn(cfg.schedule.tz) })
    return json({ contact: contact ? publicContact(contact) : null, campaign: { id: c.id, name: c.name, dispositions: cfg.dispositions, form: cfg.form, dialer: cfg.dialer, wrap_sec: cfg.wrap_sec }, stats: await ops.contactStats(c.id) })
  }
  if ((p = match('dialer/contacts/:id/form', sub)) && m === 'GET') {
    need('workspace')
    const contact = await ops.contact(p.id!)
    if (!contact || contact.assigned_user_id !== me.id || contact.status !== 'in_progress') fail(404, 'not_found', 'Ese contacto no lo tienes en curso.')
    const c = await campaignOr404(contact!.campaign_id)
    const cfg = campaignConfig(c)
    const r = await openForm(cfg, contact!.campaign_id, contact!.person_id ?? null, contact!, `contact:${contact!.id}`, contact!.last_at ?? 0)
    const key = contactFields(cfg).name
    return json({ ...r, fields: cfg.form, logo: (await logosOf(env.DB, cc)).campaign(c), name: r.name || contact!.name || (key && r.form[key]) || null, name_key: key, script: cfg.script })
  }
  // Borrador del formulario: se guarda solo mientras el asesor escribe (también por POST, al cerrar la pestaña)
  if (sub === 'form-draft' && (m === 'PUT' || m === 'POST')) {
    need('workspace')
    const b = await readJson(request, draftBody)
    const [kind, id] = b.ref.split(':') as [string, string]
    if (kind === 'conv') await convOr404(id)
    else {
      const k = await ops.contact(id)
      if (!k || k.assigned_user_id !== me.id || k.status !== 'in_progress') fail(404, 'not_found', 'Ese contacto no lo tienes en curso.')
    }
    await ops.saveDraft(me.id, b.ref, b.data)
    return json({ ok: true })
  }
  if ((p = match('dialer/contacts/:id/result', sub)) && m === 'POST') {
    need('workspace')
    const contact = await ops.contact(p.id!)
    if (!contact || contact.assigned_user_id !== me.id || contact.status !== 'in_progress') fail(404, 'not_found', 'Ese contacto no lo tienes en curso.')
    const c = await campaignOr404(contact!.campaign_id)
    const cfg = campaignConfig(c)
    const b = await readJson(request, z.object({ code: z.string().max(130), form: z.record(z.string(), z.unknown()).default({}), note: z.string().trim().max(2000).optional(), callback_at: z.number().int().optional(), agenda: z.object(agendaWhen).optional(), rename: z.boolean().optional() }))
    const d = findDisposition(cfg, b.code)
    if (!d) fail(400, 'disposition', 'Elige un resultado de la lista.')
    if (d!.outcome === 'effective') {
      const err = validateForm(cfg, b.form)
      if (err) fail(400, 'form', err)
    }
    // Volver a llamar con fecha: se agenda (para quien se indique o para la cola). Se valida antes de guardar nada
    const when = d!.outcome === 'callback' && contact!.person_id ? (b.agenda ? { ...agendaTime(b.agenda, cfg.schedule.tz), user_id: b.agenda.user_id } : b.callback_at && b.callback_at > Date.now() ? { due_at: b.callback_at, tz: cfg.schedule.tz, user_id: me.id } : null) : null
    if (when?.user_id && when.user_id !== me.id && (!isLead || !(await team()).some((u) => u.id === when.user_id))) fail(403, 'forbidden', 'Solo supervisión puede agendarle a otra persona.')
    const form = cleanForm(cfg, b.form)
    await ops.addDisposition({ cc_id: cc.id, campaign_id: c.id, conversation_id: null, contact_id: contact!.id, user_id: me.id, code: d!.code, label: d!.label, outcome: d!.outcome, form_json: JSON.stringify(form), form_version: c.form_version, call_id: await ops.callToDispose(contact!.id, me.id), note: b.note || null })
    await ops.dropDraft(me.id, `contact:${contact!.id}`)
    await syncPerson(cfg, form, contact!.person_id)
    await new PeopleRepo(env.DB, tenant.id, cc.id).identify(contact!, guessed(cfg, form), b.rename)
    // Reintentos: no contacto vuelve a la lista después del tiempo mínimo; volver a llamar, a la hora acordada
    const agenda = new AgendaRepo(env.DB, tenant.id, cc.id)
    const attemptsLeft = contact!.attempts < cfg.dialer.retries
    const now = Date.now()
    let status: ContactRow['status'] = 'done'
    let next = 0
    // Si el asesor eligió la tipificación que la campaña usa para «ocupado», «buzón»…, valen las reglas de ese resultado
    const rule = retryRuleOf(cfg, Object.entries(cfg.dialer.auto_codes).find(([, v]) => v === d!.code)?.[0] ?? '')
    if (contact!.person_id) await agenda.closeDue(c.id, contact!.person_id)
    if (when) {
      await agenda.create({ campaign_id: c.id, person_id: contact!.person_id!, ...when, note: b.note?.slice(0, 500) || null, created_by: me.id })
      status = 'scheduled'
      next = when.due_at
    } else if (d!.outcome === 'no_contact') {
      status = !rule.retry || /invalid/.test(d!.code) ? 'failed' : attemptsLeft ? 'pending' : 'exhausted'
      next = now + rule.gap * 60_000
    } else if (d!.outcome === 'callback') {
      status = attemptsLeft ? 'pending' : 'exhausted'
      next = now + cfg.dialer.retry_gap_min * 60_000
    }
    await ops.contactResult(contact!.id, { status, next_at: next, code: d!.code })
    // Marcador automático: la postllamada de la campaña antes de la siguiente llamada
    await new Dialer(env, tenant.id, url.origin).afterResult(c.id, me.id, cfg.wrap_sec)
    return json({ ok: true, status, next_at: next || null, wrap_sec: cfg.wrap_sec })
  }

  if ((p = match('campaigns/:id/whatsapp-send', sub)) && m === 'POST') {
    need('dialer.manage')
    const c = await campaignOr404(p.id!)
    const cfg = campaignConfig(c)
    if (c.status !== 'active') fail(400, 'inactive', 'Activa la campaña antes de enviar.')
    const tpl = cfg.dialer.template
    if (!tpl?.name || !tpl.channel_id) fail(400, 'template', 'Elige en la campaña el número de WhatsApp y la plantilla del envío.')
    const b = await readJson(request, z.object({ list_id: z.string().max(64).nullable().optional(), limit: z.number().int().min(1).max(50).default(25) }))
    const chRepo = new ChannelRepo(env.DB, tenant.id)
    const ch = await chRepo.get(tpl!.channel_id)
    const agent = ch ? await repo.agent(ch.agent_id) : null
    if (!ch || !agent || agent.cc_id !== cc.id) fail(400, 'template', 'El número de WhatsApp del envío ya no está conectado a este Contact Center.')
    const list = await ops.pendingForBlast(c.id, b.list_id ?? null, b.limit)
    const excluded = await ops.exclusionSet(cc.id)
    let sent = 0
    let failed = 0
    for (const ct of list) {
      if (excluded.has(phoneKey(ct.phone))) {
        await ops.contactResult(ct.id, { status: 'excluded', next_at: 0, code: 'excluido' })
        continue
      }
      const vars: Record<string, string> = { nombre: ct.name ?? '', telefono: ct.phone ?? '', correo: ct.email ?? '', ...parseJson<Record<string, string>>(ct.data_json, {}) }
      const params = tpl!.params.map((k) => vars[k] ?? '')
      // Conversación nueva del contacto: su respuesta llega a la bandeja (o a la IA) con la campaña de este canal
      try {
        const convId = await sendCampaignTemplate(env, tenant.id, { campaignId: c.id, channel: ch!, agentId: agent!.id, phone: ct.phone!, name: ct.name, template: { name: tpl!.name, language: tpl!.language }, params, authorId: me.id })
        if (!convId) continue
        await env.DB.prepare("UPDATE cc_contacts SET attempts = attempts + 1, last_at = ?, status = 'done', last_code = 'plantilla_enviada', conversation_id = ? WHERE tenant_id = ? AND id = ?").bind(Date.now(), convId, tenant.id, ct.id).run()
        sent++
      } catch (e) {
        await env.DB.prepare("UPDATE cc_contacts SET attempts = attempts + 1, last_at = ?, status = 'failed', last_code = 'envio_fallido' WHERE tenant_id = ? AND id = ?").bind(Date.now(), tenant.id, ct.id).run()
        failed++
        if (e instanceof WaError && e.status === 400) break
      }
    }
    await audit('cc.whatsapp_blast', { campaign_id: c.id, sent, failed })
    return json({ ok: true, sent, failed, remaining: (await ops.pendingForBlast(c.id, b.list_id ?? null, 1)).length > 0 })
  }

  /* ---------- flujos ---------- */
  if (sub === 'flows' && m === 'GET') {
    need('flows.manage')
    const [list, agents] = await Promise.all([ops.flows(cc.id), repo.listAgents()])
    const mine = agents.filter((a) => a.cc_id === cc.id)
    return json({
      items: list.map((f) => ({ id: f.id, name: f.name, version: f.version, published_at: f.published_at, updated_at: f.updated_at, dirty: f.published_json !== f.draft_json, channels: mine.filter((a) => parseJson<AgentConfig>(a.config_json, {}).flow_id === f.id).map((a) => ({ id: a.id, name: a.name })) })),
      channels: mine.map((a) => ({ id: a.id, name: a.name, flow_id: parseJson<AgentConfig>(a.config_json, {}).flow_id ?? null })),
      queues: (await inbox.queues()).map((q) => ({ id: q.id, name: q.name })),
    })
  }
  if (sub === 'flows' && m === 'POST') {
    need('flows.manage')
    const b = await readJson(request, z.object({ name: z.string().trim().min(1).max(80), sample: z.boolean().default(true) }))
    if ((await ops.flows(cc.id)).length >= 50) fail(400, 'limit', 'Máximo 50 flujos por Contact Center.')
    const draft = b.sample ? sampleFlow() : { start: 'inicio', nodes: [{ id: 'inicio', type: 'message' as const, title: 'Bienvenida', text: '¡Hola! ¿En qué te ayudamos?', next: null }] }
    const id = await ops.createFlow(cc.id, b.name, JSON.stringify(draft))
    await audit('cc.flow_created', { flow_id: id })
    return json({ id })
  }
  if ((p = match('flows/:id', sub))) {
    need('flows.manage')
    const f = await ops.flow(cc.id, p.id!)
    if (!f) fail(404, 'not_found', 'Flujo no encontrado.')
    if (m === 'GET') return json({ id: f!.id, name: f!.name, draft: parseJson(f!.draft_json, null), published: parseJson(f!.published_json, null), version: f!.version, published_at: f!.published_at })
    if (m === 'PUT') {
      const b = await readJson(request, z.object({ name: z.string().trim().min(1).max(80), draft: flowSchema }))
      await ops.saveFlowDraft(cc.id, f!.id, b.name, JSON.stringify(b.draft))
      return json({ ok: true, problem: checkFlow(b.draft) })
    }
    if (m === 'DELETE') {
      const used = (await repo.listAgents()).filter((a) => parseJson<AgentConfig>(a.config_json, {}).flow_id === f!.id)
      if (used.length) fail(400, 'in_use', `El flujo está asignado a ${used.map((a) => a.name).join(', ')}. Quítalo de esos canales primero.`)
      await ops.deleteFlow(cc.id, f!.id)
      await audit('cc.flow_deleted', { flow_id: f!.id })
      return json({ ok: true })
    }
  }
  if ((p = match('flows/:id/publish', sub)) && m === 'POST') {
    need('flows.manage')
    const f = await ops.flow(cc.id, p.id!)
    if (!f) fail(404, 'not_found', 'Flujo no encontrado.')
    const parsed = flowSchema.safeParse(parseJson(f!.draft_json, null))
    if (!parsed.success) fail(400, 'flow', 'El borrador no es válido.')
    const err = checkFlow(parsed.data!)
    if (err) fail(400, 'flow', err)
    await ops.publishFlow(cc.id, f!.id)
    await audit('cc.flow_published', { flow_id: f!.id, version: f!.version + 1 })
    return json({ ok: true, version: f!.version + 1 })
  }
  if ((p = match('flows/:id/test', sub)) && m === 'POST') {
    need('flows.manage')
    const f = await ops.flow(cc.id, p.id!)
    if (!f) fail(404, 'not_found', 'Flujo no encontrado.')
    const b = await readJson(request, z.object({ draft: flowSchema.optional(), inputs: z.array(z.string().max(500)).max(30), ai_mode: z.boolean().default(false), open: z.boolean().default(true), whatsapp: z.boolean().default(false) }))
    const def = b.draft ?? flowSchema.parse(parseJson(f!.draft_json, null))
    const err = checkFlow(def)
    if (err) fail(400, 'flow', err)
    // Simulación: el primer mensaje arranca el flujo; los siguientes contestan
    const steps: Array<{ input: string | null; bot: string[]; action: string; queue_id: string | null; vars: Record<string, string> }> = []
    let st: FlowState | null = null
    const inputs = b.inputs.length ? b.inputs : ['Hola']
    for (const [i, input] of inputs.entries()) {
      const o = stepFlow(f!.id, f!.version, def, st, i === 0 ? null : input, { aiMode: b.ai_mode, open: b.open, whatsapp: b.whatsapp })
      steps.push({ input, bot: [...o.messages, ...o.templates.map((t) => `📋 ${t.preview}`)], action: o.action, queue_id: o.queue_id, vars: o.state.vars })
      st = o.state
      if (o.action !== 'wait') break
    }
    return json({ steps })
  }
  if ((p = match('channels/:id/flow', sub)) && m === 'PUT') {
    need('flows.manage')
    const a = await repo.agent(p.id!)
    if (!a || a.cc_id !== cc.id) fail(404, 'not_found', 'Canal no encontrado.')
    const b = await readJson(request, z.object({ flow_id: z.string().max(64).nullable() }))
    if (b.flow_id) {
      const f = await ops.flow(cc.id, b.flow_id)
      if (!f) fail(404, 'not_found', 'Flujo no encontrado.')
      if (!f!.published_json) fail(400, 'unpublished', 'Publica el flujo antes de asignarlo a un canal.')
    }
    const cfg = parseJson<AgentConfig>(a!.config_json, {})
    await repo.updateAgent(a!.id, { config_json: JSON.stringify({ ...cfg, flow_id: b.flow_id }) })
    await audit('cc.flow_assigned', { agent_id: a!.id, flow_id: b.flow_id })
    return json({ ok: true })
  }

  /* ---------- plantillas de WhatsApp (HSM) ---------- */
  if (sub === 'templates' && m === 'GET') {
    need('templates.manage')
    const agents = (await repo.listAgents()).filter((a) => a.cc_id === cc.id)
    const chs = (await new ChannelRepo(env.DB, tenant.id).list()).filter((c) => agents.some((a) => a.id === c.agent_id))
    const out = []
    for (const ch of chs) {
      try {
        const list = await connectorFor(ch.provider)!.allTemplates(env, await channelCreds(env, ch))
        out.push({ channel_id: ch.id, phone: ch.display_phone || `+${ch.phone}`, provider: ch.provider, agent: agents.find((a) => a.id === ch.agent_id)?.name ?? null, items: list, error: null })
      } catch (e) {
        out.push({ channel_id: ch.id, phone: ch.display_phone || `+${ch.phone}`, provider: ch.provider, agent: agents.find((a) => a.id === ch.agent_id)?.name ?? null, items: [], error: e instanceof WaError ? e.message : 'No se pudieron leer las plantillas.' })
      }
    }
    return json({ channels: out })
  }
  if (sub === 'templates' && m === 'POST') {
    need('templates.manage')
    const b = await readJson(
      request,
      z.object({
        channel_id: z.string().max(64),
        name: z.string().trim().min(1).max(512).regex(/^[a-z0-9_]+$/, 'el nombre lleva solo minúsculas, números y guion bajo'),
        language: z.string().trim().min(2).max(15),
        category: z.enum(['UTILITY', 'MARKETING', 'AUTHENTICATION']),
        header: z.string().trim().max(60).optional(),
        body: z.string().trim().min(1).max(1024),
        footer: z.string().trim().max(60).optional(),
        examples: z.array(z.string().trim().min(1).max(200)).max(20).default([]),
        buttons: z.array(z.string().trim().min(1).max(25)).max(3).default([]),
      }),
    )
    const vars = new Set([...b.body.matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((x) => x[1])).size
    if (vars !== b.examples.length) fail(400, 'examples', `El cuerpo usa ${vars} variable(s): escribe un ejemplo para cada una (Meta los pide para revisar).`)
    const agents = (await repo.listAgents()).filter((a) => a.cc_id === cc.id)
    const ch = await new ChannelRepo(env.DB, tenant.id).get(b.channel_id)
    if (!ch || !agents.some((a) => a.id === ch.agent_id)) fail(404, 'not_found', 'Ese número no es de este Contact Center.')
    await wrap(async () => connectorFor(ch!.provider)!.createTemplate(env, await channelCreds(env, ch!), { ...b, header: b.header || undefined, footer: b.footer || undefined }))
    await audit('cc.template_created', { channel_id: ch!.id, name: b.name })
    return json({ ok: true })
  }

  /* ---------- reportería ---------- */
  const reportFilter = () => {
    const now = Date.now()
    const from = Number(url.searchParams.get('from')) || now - DAY
    const to = Math.min(Number(url.searchParams.get('to')) || now, from + 93 * DAY)
    const ch = url.searchParams.get('channel')
    return { ccId: cc.id, from, to, channel: ch === 'web' || ch === 'whatsapp' ? ch : null } as const
  }
  const reportFor = async () => {
    const sc = await scopeFilter()
    const f = { ...reportFilter(), campaignId: sc.campaignId, campaignIds: sc.campaignIds }
    const camp = f.campaignId ? await campaignOr404(f.campaignId) : null
    const interval = [15, 30, 60, 1440].includes(Number(url.searchParams.get('interval'))) ? Number(url.searchParams.get('interval')) : 30
    const [camps, projects] = await Promise.all([ops.allCampaigns(cc.id), ops.projects(cc.id, true)])
    const r = await buildReport(env.DB, tenant.id, f, {
      intervalMin: Math.min(interval, 60),
      cfg: camp ? campaignConfig(camp) : null,
      team: await team(),
      pauses: settings.pauses,
      campaigns: camps.map((c) => ({ id: c.id, name: c.name, project_id: c.project_id ?? null })),
      projects: projects.map((x) => ({ id: x.id, name: x.name })),
      compare: true,
    })
    return { ...r, scope: { campaign: camp ? { id: camp.id, name: camp.name } : null, project: sc.project ? { id: sc.project.id, name: sc.project.name } : null } }
  }
  if (sub === 'reports' && m === 'GET') {
    need('reports.view')
    return json(await reportFor())
  }
  if (sub === 'reports/export' && m === 'GET') {
    need('reports.view')
    const r = await reportFor()
    const rows = reportRows(r)
    const scopeName = r.scope.campaign?.name || r.scope.project?.name
    const name = `reporte-${cc.name}${scopeName ? '-' + scopeName.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').slice(0, 30) : ''}-${new Date(r.from).toISOString().slice(0, 10)}`
    if (url.searchParams.get('format') === 'csv') return new Response(toCsv(rows), { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}.csv"` } })
    return new Response(await toXlsx(rows, 'Reporte'), { headers: { 'Content-Type': XLSX_TYPE, 'Content-Disposition': `attachment; filename="${name}.xlsx"` } })
  }
  if (sub === 'reports/schedules') {
    need('reports.view')
    if (m === 'GET') return json({ items: (await ops.schedules(cc.id)).map((s) => ({ ...s, emails: parseJson<string[]>(s.emails_json, []) })) })
    if (m === 'POST') {
      const b = await readJson(request, z.object({ campaign_id: z.string().max(64).nullable().default(null), project_id: z.string().max(64).nullable().default(null), emails: z.array(z.string().trim().toLowerCase().email()).min(1).max(10), frequency: z.enum(['daily', 'weekly', 'monthly']) }))
      if (b.campaign_id) await campaignOr404(b.campaign_id)
      if (b.project_id && !b.campaign_id) await projectOr404(b.project_id)
      if ((await ops.schedules(cc.id)).length >= 20) fail(400, 'limit', 'Máximo 20 envíos programados.')
      const id = await ops.addSchedule(cc.id, { campaign_id: b.campaign_id, project_id: b.campaign_id ? null : b.project_id, emails: b.emails, frequency: b.frequency, created_by: me.id })
      await audit('cc.report_scheduled', { id, frequency: b.frequency })
      return json({ id })
    }
  }
  if ((p = match('reports/schedules/:id', sub)) && m === 'DELETE') {
    need('reports.view')
    await ops.deleteSchedule(cc.id, p.id!)
    return json({ ok: true })
  }

  /* ---------- backoffice ---------- */
  if (sub === 'cases' && m === 'GET') {
    need('backoffice.cases')
    const items = await ops.cases(cc.id, { status: url.searchParams.get('status') || undefined, mine: url.searchParams.get('mine') === '1' ? me.id : undefined, q: url.searchParams.get('q') || undefined })
    const t = await team()
    return json({ items: items.map((c) => ({ ...c, overdue: c.status !== 'resolved' && c.due_at < Date.now() })), team: t.map((u) => ({ id: u.id, name: u.name || u.email, role: u.role })) })
  }
  if ((p = match('cases/:id', sub))) {
    need('backoffice.cases')
    const k = await ops.caseById(cc.id, p.id!)
    if (!k) fail(404, 'not_found', 'Caso no encontrado.')
    if (m === 'GET') {
      const [events, conv] = await Promise.all([ops.caseEvents(k!.id), k!.conversation_id ? inbox.conversation(k!.conversation_id) : null])
      const timeline = conv ? (await inbox.timeline(conv.id, 300)).filter((x) => x.kind === 'text' || x.kind === 'note') : []
      return json({
        case: { ...k!, form: parseJson(k!.form_json, {}), overdue: k!.status !== 'resolved' && k!.due_at < Date.now() },
        events: events.map((e) => ({ ...e, user: e.user_name || e.user_email })),
        conversation: conv ? { id: conv.id, channel: conv.channel === 'whatsapp' ? 'whatsapp' : 'web', contact_name: conv.contact_name, contact_phone: conv.contact_phone, contact_email: conv.contact_email, started_at: conv.started_at, summary: conv.summary, disposition: (conv as { disposition_label?: string | null }).disposition_label ?? null } : null,
        messages: timeline.map((x) => ({ id: x.id, role: x.role, sender: x.sender, kind: x.kind, content: x.content, created_at: x.created_at, author: x.author_name || x.author_email })),
      })
    }
    if (m === 'PUT') {
      const b = await readJson(request, z.object({ status: z.enum(['new', 'in_progress', 'pending_customer', 'resolved']).optional(), assignee_user_id: z.string().max(64).nullable().optional(), priority: z.enum(['low', 'normal', 'high']).optional() }))
      if (b.assignee_user_id && !(await team()).some((u) => u.id === b.assignee_user_id)) fail(400, 'user', 'Esa persona no es de este Contact Center.')
      await ops.updateCase(cc.id, k!.id, b)
      const LBL: Record<string, string> = { new: 'Nuevo', in_progress: 'En proceso', pending_customer: 'Pendiente de cliente', resolved: 'Resuelto' }
      if (b.status && b.status !== k!.status) await ops.caseEvent(k!.id, me.id, 'status', `Estado: ${LBL[b.status]}`)
      if (b.assignee_user_id !== undefined && b.assignee_user_id !== k!.assignee_user_id) {
        const u = (await team()).find((x) => x.id === b.assignee_user_id)
        await ops.caseEvent(k!.id, me.id, 'assign', u ? `Asignado a ${u.name || u.email}` : 'Sin asignar')
      }
      await audit('cc.case_updated', { case: k!.number, ...b })
      return json({ ok: true })
    }
  }
  if ((p = match('cases/:id/comment', sub)) && m === 'POST') {
    need('backoffice.cases')
    const k = await ops.caseById(cc.id, p.id!)
    if (!k) fail(404, 'not_found', 'Caso no encontrado.')
    const b = await readJson(request, z.object({ text: z.string().trim().min(1).max(4000) }))
    await ops.caseEvent(k!.id, me.id, 'comment', b.text)
    await ops.updateCase(cc.id, k!.id, k!.status === 'new' ? { status: 'in_progress' } : {})
    return json({ ok: true })
  }
  if ((p = match('cases/:id/contact', sub)) && m === 'POST') {
    need('backoffice.cases')
    const k = await ops.caseById(cc.id, p.id!)
    if (!k) fail(404, 'not_found', 'Caso no encontrado.')
    const b = await readJson(request, z.object({ via: z.enum(['phone', 'whatsapp', 'email', 'other']), result: z.string().trim().min(1).max(200), note: z.string().trim().max(2000).optional() }))
    const VIA: Record<string, string> = { phone: 'teléfono', whatsapp: 'WhatsApp', email: 'correo', other: 'otro medio' }
    await ops.caseEvent(k!.id, me.id, 'contact', `Contacto por ${VIA[b.via]}: ${b.result}${b.note ? ` — ${b.note}` : ''}`)
    await ops.updateCase(cc.id, k!.id, k!.status === 'new' ? { status: 'in_progress' } : {})
    return json({ ok: true })
  }

  /* ---------- calidad ---------- */
  const criteria = z.array(z.object({ key: z.string().trim().min(1).max(40).regex(/^[a-z0-9_]+$/), label: z.string().trim().min(1).max(120), weight: z.number().int().min(1).max(100), critical: z.boolean().default(false) })).min(1).max(30)
  if (sub === 'qa/forms') {
    need('quality.evaluate')
    if (m === 'GET') return json({ items: (await ops.qaForms(cc.id)).map((f) => ({ id: f.id, name: f.name, criteria: parseJson(f.criteria_json, []) })) })
    if (m === 'POST') {
      const b = await readJson(request, z.object({ name: z.string().trim().min(1).max(80), criteria }))
      const id = await ops.saveQaForm(cc.id, { name: b.name, criteria: b.criteria })
      await audit('cc.qa_form_created', { id })
      return json({ id })
    }
  }
  if ((p = match('qa/forms/:id', sub))) {
    need('quality.evaluate')
    if (!(await ops.qaForm(cc.id, p.id!))) fail(404, 'not_found', 'Formulario no encontrado.')
    if (m === 'PUT') {
      const b = await readJson(request, z.object({ name: z.string().trim().min(1).max(80), criteria }))
      await ops.saveQaForm(cc.id, { id: p.id!, name: b.name, criteria: b.criteria })
      return json({ ok: true })
    }
    if (m === 'DELETE') {
      await ops.deleteQaForm(cc.id, p.id!)
      return json({ ok: true })
    }
  }
  if (sub === 'qa/sample' && m === 'GET') {
    need('quality.evaluate')
    const days = Math.min(90, Math.max(1, Number(url.searchParams.get('days') || 7)))
    const n = Math.min(50, Math.max(1, Number(url.searchParams.get('n') || 5)))
    const camp = url.searchParams.get('campaign')
    const agentF = url.searchParams.get('agent')
    const where = ["c.tenant_id = ?", "c.status = 'closed'", 'c.handled_by_human = 1', 'c.ended_at >= ?', `${convCcSql('c')} = ?`, 'NOT EXISTS (SELECT 1 FROM cc_qa_evals e WHERE e.tenant_id = c.tenant_id AND e.conversation_id = c.id)']
    const vals: unknown[] = [tenant.id, Date.now() - days * DAY, cc.id]
    if (camp) where.push('c.campaign_id = ?'), vals.push(camp)
    if (agentF) where.push('c.assignee_user_id = ?'), vals.push(agentF)
    // Muestreo aleatorio entre las cerradas por personas que aún no se evalúan
    const r = await env.DB.prepare(
      `SELECT c.id, c.contact_name, c.contact_phone, c.channel, c.ended_at, c.assignee_user_id, c.disposition_label, c.summary, u.name AS agent_name, u.email AS agent_email
       FROM conversations c LEFT JOIN users u ON u.tenant_id = c.tenant_id AND u.id = c.assignee_user_id
       WHERE ${where.join(' AND ')} ORDER BY RANDOM() LIMIT ?`,
    )
      .bind(...vals, n)
      .all<Record<string, unknown>>()
    return json({ items: r.results })
  }
  if (sub === 'qa/evals' && m === 'GET') {
    need('quality.evaluate')
    const items = await ops.qaEvals(cc.id, { agent: url.searchParams.get('agent') || undefined, from: Date.now() - 90 * DAY })
    return json({ items: items.map((e) => ({ ...e, scores: parseJson(e.scores_json, {}) })) })
  }
  if (sub === 'qa/evals' && m === 'POST') {
    need('quality.evaluate')
    const b = await readJson(request, z.object({ form_id: z.string().max(64), conversation_id: z.string().max(64), scores: z.record(z.string(), z.number().min(0).max(1)), comment: z.string().trim().max(4000).optional() }))
    const f = await ops.qaForm(cc.id, b.form_id)
    if (!f) fail(404, 'not_found', 'Formulario no encontrado.')
    const conv = await convOr404(b.conversation_id, true)
    const crit = parseJson<Array<{ key: string; weight: number; critical?: boolean }>>(f!.criteria_json, [])
    const total = crit.reduce((a, c) => a + c.weight, 0) || 1
    // Puntaje 0-100 ponderado; un criterio crítico en 0 deja la evaluación en 0
    const failedCritical = crit.some((c) => c.critical && (b.scores[c.key] ?? 0) === 0)
    const score = failedCritical ? 0 : Math.round((crit.reduce((a, c) => a + c.weight * (b.scores[c.key] ?? 0), 0) / total) * 100)
    const id = await ops.addQaEval({ cc_id: cc.id, form_id: f!.id, conversation_id: conv.id, agent_user_id: conv.assignee_user_id, evaluator_id: me.id, scores_json: JSON.stringify(b.scores), score, comment: b.comment || null })
    await audit('cc.qa_eval', { id, conversation_id: conv.id, score })
    return json({ id, score })
  }
  if ((p = match('qa/conversations/:id', sub)) && m === 'GET') {
    need('quality.evaluate')
    const conv = await convOr404(p.id!, true)
    const msgs = (await inbox.timeline(conv.id, 400)).filter((x) => x.kind === 'text' || x.kind === 'note' || x.kind === 'event')
    return json({ conversation: { id: conv.id, contact_name: conv.contact_name, channel: conv.channel === 'whatsapp' ? 'whatsapp' : 'web', assignee_user_id: conv.assignee_user_id, disposition: (conv as { disposition_label?: string | null }).disposition_label ?? null, summary: conv.summary }, messages: msgs.map((x) => ({ id: x.id, role: x.role, sender: x.sender, kind: x.kind, content: x.content, created_at: x.created_at, author: x.author_name || x.author_email })) })
  }

  /* ---------- roles y acceso ---------- */
  if (sub === 'access' && m === 'GET') {
    need('access.manage')
    const [roles, users] = await Promise.all([ops.roles(cc.id), repo.users()])
    const full = await Promise.all(users.filter((u) => u.cc_id === cc.id).map((u) => repo.user(u.id)))
    return json({
      settings,
      perms: PERMS.map((id) => ({ id, label: PERM_LABEL[id] })),
      base_perms: BASE_PERMS,
      base_roles: CC_BASE_ROLES,
      roles: roles.map((r) => ({ id: r.id, name: r.name, base_role: r.base_role, perms: parseJson<string[]>(r.perms_json, []) })),
      users: full.filter(Boolean).map((u) => ({ id: u!.id, email: u!.email, name: u!.name, role: u!.role, cc_role_id: u!.cc_role_id ?? null, status: u!.status, totp_enabled: Boolean(u!.totp_enabled), last_login_at: u!.last_login_at })),
      domain: cc.name,
      seats: { total: cc.seats, used: await new ContactCenterRepo(env.DB).seatsUsed(tenant.id, cc.id) },
    })
  }
  if (sub === 'access/settings' && m === 'PUT') {
    need('access.manage')
    const b = await readJson(request, z.object({ mfa_required: z.boolean(), single_session: z.boolean(), break_alert_min: z.number().int().min(1).max(240) }))
    // Se mezcla con lo que ya había (motivos de pausa y alertas se guardan desde Supervisión)
    await new ContactCenterRepo(env.DB).update(tenant.id, cc.id, { settings_json: JSON.stringify({ ...parseJson<Record<string, unknown>>(cc.settings_json, {}), ...b }) })
    // Con sesión única recién activada se cierran las sesiones abiertas de más de su gente
    if (b.single_session && !settings.single_session) await env.DB.prepare('DELETE FROM sessions WHERE tenant_id = ? AND user_id IN (SELECT id FROM users WHERE tenant_id = ? AND cc_id = ?) AND user_id <> ?').bind(tenant.id, tenant.id, cc.id, me.id).run()
    await audit('cc.access_settings', b)
    return json({ ok: true })
  }
  const roleBody = z.object({ name: z.string().trim().min(1).max(60), base_role: z.enum(CC_BASE_ROLES), perms: z.array(z.enum(PERMS)).max(PERMS.length) })
  if (sub === 'roles' && m === 'POST') {
    need('access.manage')
    const b = await readJson(request, roleBody)
    noEscalation(b.base_role, b.perms)
    if ((await ops.roles(cc.id)).length >= 30) fail(400, 'limit', 'Máximo 30 roles por Contact Center.')
    const id = await ops.saveRole(cc.id, b)
    await audit('cc.role_created', { id, name: b.name })
    return json({ id })
  }
  if ((p = match('roles/:id', sub))) {
    need('access.manage')
    const r = await ops.role(p.id!)
    if (!r || r.cc_id !== cc.id) fail(404, 'not_found', 'Rol no encontrado.')
    if (m !== 'GET') adminRoleGuard(r!)
    if (m === 'PUT') {
      const b = await readJson(request, roleBody)
      noEscalation(b.base_role, b.perms)
      await ops.saveRole(cc.id, { id: r!.id, ...b })
      // Quien tiene ese rol hereda el nuevo rol base
      await env.DB.prepare('UPDATE users SET role = ? WHERE tenant_id = ? AND cc_role_id = ?').bind(b.base_role, tenant.id, r!.id).run()
      await audit('cc.role_updated', { id: r!.id })
      return json({ ok: true })
    }
    if (m === 'DELETE') {
      await ops.deleteRole(cc.id, r!.id)
      await audit('cc.role_deleted', { id: r!.id })
      return json({ ok: true })
    }
  }
  if ((p = match('users/:id/role', sub)) && m === 'PUT') {
    need('access.manage')
    const u = await repo.user(p.id!)
    if (!u || u.cc_id !== cc.id) fail(404, 'not_found', 'Esa persona no es de este Contact Center.')
    if (u!.id === me.id) fail(400, 'self', 'No puedes cambiar tu propio rol.')
    const b = await readJson(request, z.object({ role: z.enum(CC_BASE_ROLES).optional(), cc_role_id: z.string().max(64).nullable() }))
    let role: string = b.role ?? u!.role
    let granted: string[] = []
    if (b.cc_role_id) {
      const r = await ops.role(b.cc_role_id)
      if (!r || r.cc_id !== cc.id) fail(404, 'not_found', 'Rol no encontrado.')
      role = r!.base_role
      granted = parseJson<string[]>(r!.perms_json, [])
    }
    noEscalation(role, granted)
    // Tampoco se le quita el rol a un administrador si quien lo cambia no lo es
    if (!isAdmin && (u!.role === 'editor' || u!.role === 'owner')) fail(403, 'forbidden', 'Solo un administrador puede cambiar el rol de otro administrador.')
    // El dueño del Contact Center solo lo cambia otro dueño (igual que en Equipo)
    if (u!.role === 'owner' && !impersonating && me.role !== 'owner') fail(403, 'forbidden', 'Solo un dueño puede cambiar el rol de otro dueño.')
    if (!(CC_BASE_ROLES as readonly string[]).includes(role) && u!.role !== role) fail(400, 'role', 'Rol no válido.')
    if (isLicensedRole(role) && !isLicensedRole(u!.role) && (await new ContactCenterRepo(env.DB).seatsUsed(tenant.id, cc.id)) >= cc.seats) fail(400, 'no_seats', `Ya usas las ${cc.seats} licencias de ${cc.name}.`)
    await ops.setUserRole(u!.id, role, b.cc_role_id)
    await audit('cc.user_role', { user_id: u!.id, role, cc_role_id: b.cc_role_id })
    return json({ ok: true })
  }
  if (sub === 'users/bulk' && m === 'POST') {
    need('access.manage')
    const b = await readJson(
      request,
      z.object({
        rows: z
          .array(z.object({ username: z.string().trim().toLowerCase(), name: z.string().trim().max(120).optional(), role: z.enum(['agent', 'supervisor', 'backoffice']).default('agent'), password: z.string().max(200).optional() }))
          .min(1)
          .max(200),
      }),
    )
    const ccRepo = new ContactCenterRepo(env.DB)
    let used = await ccRepo.seatsUsed(tenant.id, cc.id)
    const created: Array<{ login: string; password: string; role: string }> = []
    const errors: Array<{ row: number; username: string; error: string }> = []
    for (const [i, r] of b.rows.entries()) {
      if (!CC_USER_RE.test(r.username)) {
        errors.push({ row: i + 1, username: r.username, error: 'Usuario no válido (minúsculas, números, punto, guion o guion bajo).' })
        continue
      }
      const login = ccLogin(r.username, cc.name)
      if (await repo.userByEmail(login)) {
        errors.push({ row: i + 1, username: r.username, error: 'Ya existe.' })
        continue
      }
      if (used >= cc.seats) {
        errors.push({ row: i + 1, username: r.username, error: `Sin licencias (tienes ${cc.seats}).` })
        continue
      }
      const password = r.password || `Zk-${randomToken(6)}9`
      const pol = passwordPolicy(password)
      if (pol) {
        errors.push({ row: i + 1, username: r.username, error: pol })
        continue
      }
      const id = crypto.randomUUID()
      await repo.createUser({ id, email: login, name: r.name || null, role: r.role, cc_id: cc.id })
      await platform.setPassword(id, await hashPassword(password))
      used++
      created.push({ login, password, role: r.role })
    }
    await audit('cc.users_bulk', { created: created.length, errors: errors.length })
    return json({ created, errors })
  }

  return null
}

/** Al activar o cambiar una campaña activa: prepara los canales con IA para pasar a la bandeja */
async function applyCampaign(env: Env, tenant: TenantRow, repo: TenantRepo, cfg: CampaignConfig) {
  if (!(['web', 'whatsapp'] as const).some((k) => AI_MODES.includes(cfg.modes[k]))) return
  for (const id of cfg.channel_ids) {
    const a = await repo.agent(id)
    if (!a) continue
    const next = agentConfigForCampaign(a, cfg)
    // Un canal creado «sin IA» no tiene instrucciones: se le ponen unas básicas que el cliente puede editar
    if (next) await repo.updateAgent(a.id, { config_json: next, system_prompt: a.system_prompt?.trim() ? undefined : ccAiPrompt(tenant.name) })
  }
  void env
}


const hms = (ms: number | null | undefined) => {
  if (ms == null) return ''
  const s = Math.round(ms / 1000)
  return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

/** Renglones del reporte para Excel/CSV/correo */
export function reportRows(r: Awaited<ReturnType<typeof buildReport>> & { scope?: { campaign: { name: string } | null; project: { name: string } | null } }): Cell[][] {
  const rows: Cell[][] = []
  const prev = r.prev
  rows.push(['Indicador', 'Valor', ...(prev ? ['Periodo anterior'] : [])])
  if (r.scope?.project) rows.push(['Proyecto', r.scope.project.name])
  if (r.scope?.campaign) rows.push(['Campaña', r.scope.campaign.name])
  rows.push(['Desde', new Date(r.from)], ['Hasta', new Date(r.to)])
  const kv = (label: string, v: Cell, pv?: Cell) => rows.push(prev ? [label, v, pv ?? ''] : [label, v])
  kv('Ofrecidas', r.kpis.offered, prev?.offered)
  kv('Atendidas', r.kpis.answered, prev?.answered)
  kv('Abandonadas', r.kpis.abandoned, prev?.abandoned)
  kv(`Nivel de servicio (% en ${r.goals.sl_sec} s)`, r.kpis.service_level ?? '', prev?.service_level)
  kv('Abandono %', r.kpis.abandon_rate ?? '', prev?.abandon_rate)
  kv('ASA', hms(r.kpis.asa_ms), prev ? hms(prev.asa_ms) : '')
  kv('TMO', hms(r.kpis.aht_ms), prev ? hms(prev.aht_ms) : '')
  kv('Ocupación %', r.kpis.occupancy ?? '')
  kv('Contactabilidad %', r.kpis.contact_rate ?? '', prev?.contact_rate)
  kv('Resultados', r.kpis.dispositions, prev?.dispositions)
  kv('Efectividad %', r.kpis.effectiveness ?? '', prev?.effectiveness)
  rows.push([], ['Embudo', 'Cantidad'])
  rows.push(['Interacciones ofrecidas', r.funnel.interactions.offered], ['Interacciones atendidas', r.funnel.interactions.answered], ['Interacciones con resultado', r.funnel.interactions.disposed], ['Interacciones efectivas', r.funnel.interactions.effective])
  rows.push(['Contactos intentados (marcador)', r.funnel.dialer.attempted], ['Contactos contactados', r.funnel.dialer.contacted], ['Contactos efectivos', r.funnel.dialer.effective])
  const cmpHead = ['Ofrecidas', 'Atendidas', 'Abandono %', 'Nivel de servicio %', 'TMO', 'Resultados', 'Efectividad %', 'Contactabilidad %']
  const cmpRow = (x: Record<string, unknown>): Cell[] => [x.offered as number, x.answered as number, (x.abandon_rate as number) ?? '', (x.service_level as number) ?? '', hms(x.aht_ms as number | null), x.dispositions as number, (x.effectiveness as number) ?? '', (x.contact_rate as number) ?? '']
  if (r.by_project.length) {
    rows.push([], ['Proyecto', 'Campañas', ...cmpHead])
    for (const x of r.by_project) rows.push([x.name as string, x.campaigns as number, ...cmpRow(x)])
  }
  if (r.by_campaign.length) {
    rows.push([], ['Campaña', ...cmpHead])
    for (const x of r.by_campaign) rows.push([x.name as string, ...cmpRow(x)])
  }
  rows.push([], [r.by_day ? 'Día' : 'Intervalo', 'Ofrecidas', 'Atendidas', 'Abandonadas'])
  for (const s of r.series) rows.push([s.t, s.offered, s.answered, s.abandoned])
  rows.push([], ['Agente', ...r.states.map((s) => s.label), 'En atención', 'Interacciones', 'TMO', 'Ocupación %', 'Resultados', 'Efectivas', 'Efectividad %'])
  for (const a of r.agents) rows.push([a.name, ...r.states.map((s) => hms(a.states[s.id] ?? 0)), hms(a.handle_ms), a.interactions, hms(a.aht_ms), a.occupancy ?? '', a.dispositions, a.effective, a.effectiveness ?? ''])
  rows.push([], ['Resultado', 'Tipo', 'Cantidad'])
  for (const d of r.dispositions) rows.push([d.label, d.outcome, d.n])
  return rows
}

/** Envíos programados de reportes (los llama el cron) */
export async function sendScheduledReports(env: Env) {
  const { dueSchedules } = await import('../db/cc-ops-repo')
  const { sendEmail } = await import('../lib/email')
  for (const s of await dueSchedules(env.DB)) {
    try {
      const cc = await new ContactCenterRepo(env.DB).byId(s.tenant_id, s.cc_id)
      if (!cc || cc.status !== 'active') continue
      const ops = new CcOpsRepo(env.DB, s.tenant_id)
      const camp: CampaignRow | null = s.campaign_id ? await ops.campaign(cc.id, s.campaign_id) : null
      const proj = !camp && s.project_id ? await ops.project(cc.id, s.project_id) : null
      const to = Date.now()
      const from = to - (s.frequency === 'monthly' ? 30 : s.frequency === 'weekly' ? 7 : 1) * DAY
      const team = await new InboxRepo(env.DB, s.tenant_id, cc.id).team()
      const campaignIds = proj ? await ops.campaignIdsOfProject(cc.id, proj.id) : null
      const r = await buildReport(env.DB, s.tenant_id, { ccId: cc.id, from, to, campaignId: camp?.id ?? null, campaignIds }, { intervalMin: 60, cfg: camp ? campaignConfig(camp) : null, team, pauses: ccSettings(cc).pauses, compare: true })
      const freq = s.frequency === 'monthly' ? 'mensual' : s.frequency === 'weekly' ? 'semanal' : 'diario'
      const vs = (cur: number | null, old: number | null | undefined, unit = '') => (cur == null || old == null ? '' : ` (antes ${old}${unit})`)
      const text = [
        `Reporte ${freq} · ${cc.label || cc.name}${camp ? ` · ${camp.name}` : proj ? ` · Proyecto ${proj.name}` : ''}`,
        '',
        `Ofrecidas: ${r.kpis.offered}${vs(r.kpis.offered, r.prev?.offered)} · Atendidas: ${r.kpis.answered} · Abandonadas: ${r.kpis.abandoned}`,
        `Nivel de servicio: ${r.kpis.service_level ?? '—'} %${vs(r.kpis.service_level, r.prev?.service_level, ' %')} (meta ${r.goals.sl_pct} % en ${r.goals.sl_sec} s)`,
        `ASA: ${hms(r.kpis.asa_ms) || '—'} · TMO: ${hms(r.kpis.aht_ms) || '—'} · Ocupación: ${r.kpis.occupancy ?? '—'} %`,
        `Resultados: ${r.kpis.dispositions} · Efectividad: ${r.kpis.effectiveness ?? '—'} %${vs(r.kpis.effectiveness, r.prev?.effectiveness, ' %')}`,
        '',
        'Por agente:',
        ...r.agents.map((a) => `  ${a.name}: ${a.interactions} interacciones, ${hms(a.handle_ms)} en atención, efectividad ${a.effectiveness ?? '—'} %`),
        '',
        'Resultados:',
        ...r.dispositions.map((d) => `  ${d.label}: ${d.n}`),
      ].join('\n')
      await sendEmail(env, parseJson<string[]>(s.emails_json, []), `Reporte del Contact Center · ${cc.label || cc.name}`, text)
      await ops.markScheduleSent(s.id)
    } catch (e) {
      console.error(JSON.stringify({ level: 'warn', msg: 'cc_report_schedule', id: s.id, error: e instanceof Error ? e.message : String(e) }))
    }
  }
}

export type { UserRow }
