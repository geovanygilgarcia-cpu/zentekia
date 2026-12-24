/*
  API del IVR de entrada (v16) · /v1/cc/...   (la llama routes/cc-ops.ts; permiso «Editar flujos»)

    GET    ivrs                        lista, campañas para los destinos y URL de la troncal
    POST   ivrs                        { name, campaign_id? }  nace en pausa; sin campaña, con un menú de ejemplo
    POST   ivrs/:id/campaigns          { campaign_id }  la agrega al menú principal en la primera tecla libre
    GET    ivrs/:id · PUT · DELETE     { name, status, config }  activo = atiende llamadas en cuanto se guarda
    GET    ivr-calls                   bitácora de entrantes (menú elegido, espera, asesor)
  Prueba sin teléfono (mismo motor que las llamadas reales; ver telephony/ivr.ts)
    POST   ivrs/:id/test               { from?, did? }
    POST   ivr-test/:callId/key        { digit, recorded? }  null = no marcó nada · recorded = segundos de su mensaje de voz
    GET    ivr-test/:callId            en qué va; mientras espera, corre la cola
    POST   ivr-test/:callId/hangup
  Con la telefonía simulada la prueba entra a la cola y le llega a un asesor conectado. Con Twilio conectado llega
  hasta la campaña y ahí termina (no hay audio que conectar).
*/
import { z } from 'zod'
import { fail, json, readJson } from '../lib/http'
import { match } from '../lib/router'
import { campaignConfig } from '../lib/cc-campaign'
import { Dialer, type CallRow } from '../telephony/dialer'
import { NumbersRepo } from '../db/numbers-repo'
import { addCampaign, checkIvr, ivrCampaigns, IvrEngine, ivrConfig, ivrConfigSchema, nextKey, partyNumber, sampleIvr, type IvrConfig, type IvrResult, type IvrRow } from '../telephony/ivr'
import { publicCall, type TelCtx } from './cc-tel'

const MAX_IVRS = 20

export async function ccIvrRoutes(x: TelCtx, sub: string): Promise<Response | null> {
  if (!/^(ivrs|ivr-calls|ivr-test)(\/|$)/.test(sub)) return null
  const { env, request, url, tenant, cc } = x
  const m = request.method
  const d = new Dialer(env, tenant.id, url.origin)
  const q = (sql: string, ...v: unknown[]) => env.DB.prepare(sql).bind(...v)
  const list = () => q('SELECT * FROM cc_ivrs WHERE tenant_id = ? AND cc_id = ? ORDER BY created_at', tenant.id, cc.id).all<IvrRow>().then((r) => r.results)
  const ivrOr404 = async (id: string) => (await q('SELECT * FROM cc_ivrs WHERE tenant_id = ? AND cc_id = ? AND id = ?', tenant.id, cc.id, id).first<IvrRow>()) ?? fail(404, 'not_found', 'IVR no encontrado.')
  const campaigns = async () => (await d.ops.campaigns(cc.id)).filter((c) => c.status !== 'archived')
  let p: Record<string, string> | null

  const conns = async () => (await q('SELECT id, name FROM cc_api_conns WHERE tenant_id = ? AND cc_id = ? ORDER BY name', tenant.id, cc.id).all<{ id: string; name: string }>()).results
  const check = async (c: IvrConfig) => {
    const [camps, cs] = await Promise.all([campaigns(), conns()])
    return checkIvr(c, new Set(camps.map((k) => k.id)), new Set(cs.map((k) => k.id)))
  }

  if (sub === 'ivrs' && m === 'GET') {
    x.need('flows.manage')
    const [rows, camps] = await Promise.all([list(), campaigns()])
    const names = new Map(camps.map((c) => [c.id, c]))
    return json({
      items: rows.map((r) => {
        const c = ivrConfig(r)
        const to = (c ? ivrCampaigns(c) : []).map((k) => ({ ...k, name: names.get(k.id)?.name ?? null, status: names.get(k.id)?.status ?? null }))
        return { id: r.id, name: r.name, status: r.status, numbers: c?.numbers ?? [], menus: c?.menus.length ?? 0, campaigns: to, next_key: c && nextKey(c), audio: Boolean(c?.menus[0]!.prompt.audio_url), updated_at: r.updated_at }
      }),
      campaigns: camps.map((c) => ({ id: c.id, name: c.name, status: c.status })),
    })
  }
  if (sub === 'ivrs' && m === 'POST') {
    x.need('flows.manage')
    const b = await readJson(request, z.object({ name: z.string().trim().min(1).max(80), campaign_id: z.string().max(64).nullish() }))
    const camps = await campaigns()
    const pick = b.campaign_id ? (camps.find((c) => c.id === b.campaign_id) ?? fail(404, 'not_found', 'Campaña no encontrada.')) : null
    if ((await list()).length >= MAX_IVRS) fail(400, 'limit', `Máximo ${MAX_IVRS} IVR por Contact Center.`)
    const id = crypto.randomUUID()
    const t = Date.now()
    const cfg = sampleIvr(tenant.name, pick ? [pick] : camps.filter((c) => c.status === 'active'))
    await q("INSERT INTO cc_ivrs (id, tenant_id, cc_id, name, status, config_json, created_at, updated_at) VALUES (?, ?, ?, ?, 'paused', ?, ?, ?)", id, tenant.id, cc.id, b.name, JSON.stringify(cfg), t, t).run()
    await x.audit('cc.ivr_created', { ivr_id: id })
    return json({ id })
  }
  if ((p = match('ivrs/:id/campaigns', sub)) && m === 'POST') {
    x.need('flows.manage')
    const r = await ivrOr404(p.id!)
    const b = await readJson(request, z.object({ campaign_id: z.string().max(64) }))
    const camp = (await campaigns()).find((c) => c.id === b.campaign_id) ?? fail(404, 'not_found', 'Campaña no encontrada.')
    const cfg = ivrConfig(r) ?? fail(400, 'config', 'La configuración de este IVR no es válida. Ábrelo y guárdalo de nuevo.')
    if (cfg.menus[0]!.options.some((o) => o.action.type === 'campaign' && o.action.campaign_id === camp.id)) fail(409, 'exists', `«${camp.name}» ya está en el menú principal de este IVR.`)
    const n = addCampaign(cfg, camp) ?? fail(400, 'full', 'El menú principal ya no tiene teclas libres. Abre el IVR y agrega un submenú.')
    const ok = ivrConfigSchema.safeParse(n.config)
    if (!ok.success) fail(400, 'config', 'El texto del menú principal quedaría demasiado largo. Abre el IVR y acórtalo.')
    // Solo si nadie lo guardó mientras tanto: si no, se perderían sus cambios
    const u = await q('UPDATE cc_ivrs SET config_json = ?, updated_at = ? WHERE tenant_id = ? AND id = ? AND config_json = ?', JSON.stringify(n.config), Date.now(), tenant.id, r.id, r.config_json).run()
    if (!u.meta.changes) fail(409, 'changed', 'Alguien acaba de cambiar este IVR. Inténtalo de nuevo.')
    await x.audit('cc.ivr_campaign_added', { ivr_id: r.id, campaign_id: camp.id, digit: n.digit })
    return json({ digit: n.digit })
  }
  if ((p = match('ivrs/:id', sub))) {
    x.need('flows.manage')
    const r = await ivrOr404(p.id!)
    if (m === 'GET') return json({ id: r.id, name: r.name, status: r.status, config: ivrConfig(r) ?? sampleIvr(tenant.name, []), campaigns: (await campaigns()).map((c) => ({ id: c.id, name: c.name, status: c.status })), connections: await conns(), can_manage_api: x.isAdmin })
    if (m === 'PUT') {
      const b = await readJson(request, z.object({ name: z.string().trim().min(1).max(80), status: z.enum(['active', 'paused']), config: ivrConfigSchema }))
      const problem = await check(b.config)
      // En pausa se puede guardar a medias; activo contesta llamadas reales, así que debe estar completo
      if (b.status === 'active') {
        if (problem) fail(400, 'config', problem)
        for (const o of (await list()).filter((i) => i.id !== r.id && i.status === 'active')) {
          const c = ivrConfig(o)
          if (!c) continue
          if (!c.numbers.length && !b.config.numbers.length) fail(400, 'default', `«${o.name}» ya atiende todos los números. Ponle números a uno de los dos.`)
        }
      }
      // Cada número del inventario entra a un solo lugar: se revisan todos antes de mover alguno
      const nums = new NumbersRepo(env.DB, tenant.id, cc.id)
      const inv = await nums.list()
      const want = b.config.numbers.map((n) => inv.find((i) => i.number === n && i.can_in) ?? fail(400, 'number', `El número ${n} no está dado de alta para recibir llamadas en este Contact Center. Pide a Zentekia que lo agregue.`))
      for (const n of want) if (n.dest_id && n.dest_id !== r.id) fail(409, 'number', `El número ${n.number} ya entra a ${(await nums.destName(n)) ?? 'otro destino'}. Libéralo ahí antes de asignarlo.`)
      for (const n of want) if (!(await nums.assign(n.id, 'ivr', r.id))) fail(409, 'number', `El número ${n.number} se acaba de asignar a otro destino. Recarga la página.`)
      for (const n of inv) if (n.dest_type === 'ivr' && n.dest_id === r.id && !want.includes(n)) await nums.release(n.id)
      await q('UPDATE cc_ivrs SET name = ?, status = ?, config_json = ?, updated_at = ? WHERE tenant_id = ? AND id = ?', b.name, b.status, JSON.stringify(b.config), Date.now(), tenant.id, r.id).run()
      await x.audit('cc.ivr_saved', { ivr_id: r.id, status: b.status })
      return json({ ok: true, problem })
    }
    if (m === 'DELETE') {
      if (r.status === 'active') fail(400, 'active', 'Pausa el IVR antes de borrarlo.')
      await q('DELETE FROM cc_ivrs WHERE tenant_id = ? AND id = ?', tenant.id, r.id).run()
      await new NumbersRepo(env.DB, tenant.id, cc.id).releaseOf('ivr', r.id)
      await x.audit('cc.ivr_deleted', { ivr_id: r.id })
      return json({ ok: true })
    }
    return null
  }

  if (sub === 'ivr-calls' && m === 'GET') {
    x.need('flows.manage')
    const rows = await q(
      `SELECT k.*, c.name AS campaign, COALESCE(u.name, u.email) AS agent, i.name AS ivr FROM cc_calls k
         LEFT JOIN cc_campaigns c ON c.tenant_id = k.tenant_id AND c.id = k.campaign_id
         LEFT JOIN users u ON u.tenant_id = k.tenant_id AND u.id = k.agent_user_id
         LEFT JOIN cc_ivrs i ON i.tenant_id = k.tenant_id AND i.id = k.ivr_id
       WHERE k.tenant_id = ? AND k.cc_id = ? AND k.direction = 'in' ORDER BY k.created_at DESC LIMIT 50`,
      tenant.id, cc.id,
    ).all<CallRow & { campaign: string | null; agent: string | null; ivr: string | null }>()
    return json({ items: rows.results.map((r) => ({ ...publicCall(r), campaign: r.campaign, agent: r.agent, ivr: r.ivr, test: r.provider === 'simulated' })) })
  }

  /* ---------- prueba sin teléfono ---------- */
  const engine = new IvrEngine(d, { dry: d.tel.live })
  const testCall = async (id: string) => {
    const c = await d.call(id)
    if (!c || c.cc_id !== cc.id || c.direction !== 'in' || c.provider !== 'simulated') fail(404, 'not_found', 'Prueba no encontrada.')
    return c!
  }
  const state = async (id: string, r: Pick<IvrResult, 'steps'>) => {
    const c = (await d.call(id))!
    const [camp, agent] = await Promise.all([
      c.campaign_id ? d.ops.campaign(cc.id, c.campaign_id) : null,
      c.agent_user_id ? q('SELECT COALESCE(name, email) AS n FROM users WHERE tenant_id = ? AND id = ?', tenant.id, c.agent_user_id).first<{ n: string }>() : null,
    ])
    return json({ call: publicCall(c), steps: r.steps, trace: engine.trace, menu: c.ivr_menu, campaign: camp?.name ?? null, agent: agent?.n ?? null, position: c.status === 'waiting' ? await engine.position(c) : null, dry: d.tel.live })
  }
  if ((p = match('ivrs/:id/test', sub)) && m === 'POST') {
    x.need('flows.manage')
    const r = await ivrOr404(p.id!)
    const cfg = ivrConfig(r)
    const problem = cfg ? await check(cfg) : 'La configuración no es válida.'
    if (problem) fail(400, 'config', problem)
    const b = await readJson(request, z.object({ from: z.string().trim().max(40).default('') }))
    const o = await engine.start({ ivr: r, provider: 'simulated', sid: null, from: partyNumber(b.from), did: cfg!.numbers[0] ?? null, callerId: null })
    return state(o.call.id, o)
  }
  if ((p = match('ivr-test/:id/key', sub)) && m === 'POST') {
    x.need('flows.manage')
    const c = await testCall(p.id!)
    const b = await readJson(request, z.object({ digit: z.string().regex(/^([*#]|\d{1,20})$/).nullable(), recorded: z.number().min(0).max(600).optional() }))
    if (c.status !== 'ivr' && c.status !== 'mailbox') fail(400, 'not_menu', 'La llamada ya no está en el menú.')
    const r = await engine.key(c, b.digit, b.recorded == null ? null : { duration_sec: b.recorded })
    if (r.queued) await d.matchWaiting(r.queued, campaignConfig(r.queued))
    return state(c.id, r)
  }
  if ((p = match('ivr-test/:id/hangup', sub)) && m === 'POST') {
    x.need('flows.manage')
    const c = await testCall(p.id!)
    if (!c.ended_at) await d.onEnded(c, 'completed', null)
    return state(c.id, { steps: [] })
  }
  if ((p = match('ivr-test/:id', sub)) && m === 'GET') {
    x.need('flows.manage')
    const c = await testCall(p.id!)
    const camp = c.status === 'waiting' && c.campaign_id ? await d.ops.campaign(cc.id, c.campaign_id) : null
    if (camp) await d.matchWaiting(camp, campaignConfig(camp))
    // Se cumplió la espera: sigue en el buzón
    const now = (await d.call(c.id))!
    return state(c.id, now.status === 'mailbox' && now.ivr_menu === 'mb:busy' ? await engine.offer(now) : { steps: [] })
  }
  return null
}
