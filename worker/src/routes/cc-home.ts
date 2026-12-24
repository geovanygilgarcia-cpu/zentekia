/*
  Inicio y marca del Contact Center · /v1/cc/...   (la llama routes/cc-ops.ts)

    GET home    llamadas de hoy, asesores, campañas activas, alertas y guía de primeros pasos
                (quien ve supervisión o configura campañas)
    PUT home    { guide_hidden }  oculta o vuelve a mostrar la guía
    PUT brand   { name?, logo? }  nombre y logo que se ven en el menú (propietario y administradores)
                logo = data URL de PNG, JPG o WEBP; null lo quita
    GET logo    ?cc=&v=  la imagen; v cambia con cada logo nuevo, así que se guarda en caché
*/
import { z } from 'zod'
import type { CampaignRow } from '../db/cc-ops-repo'
import { ContactCenterRepo } from '../db/cc-repo'
import { InboxRepo } from '../db/inbox-repo'
import { NumbersRepo, type NumberRow } from '../db/numbers-repo'
import { AgendaRepo, OVERDUE_MS } from '../db/agenda-repo'
import { parseJson } from '../db/types'
import { campaignConfig, inSchedule } from '../lib/cc-campaign'
import { ccSettings } from '../lib/cc-perms'
import { buildLive } from '../lib/cc-reports'
import { fail, json, readJson } from '../lib/http'
import { AGENT_STALE_MS, dayStartIn, LIVE_STATUSES } from '../telephony/dialer'
import { ivrCampaigns, ivrConfig, type IvrRow } from '../telephony/ivr'
import type { TelCtx } from './cc-tel'

const HOME_TZ = 'America/Mexico_City'
const MAX_LOGO = 200_000
/** Una llamada recién formada no es alerta: se le da tiempo a que la tome alguien */
const WAIT_ALERT_MS = 20_000
/** Se formó para hablar con un asesor y terminó sin hacerlo */
const LOST = "(k.direction = 'in' AND k.queued_at IS NOT NULL AND k.bridged_at IS NULL AND k.ended_at IS NOT NULL)"

export interface CampaignToday {
  /** Números que entran directo a la campaña */
  numbers: string[]
  /** IVR que le mandan llamadas */
  ivrs: Array<{ id: string; name: string; status: string }>
  calls: number
  lost: number
  /** Asesores conectados al Marcador en esta campaña */
  connected: number
}

/** Por dónde entra cada campaña, sus llamadas de hoy y quién está conectado */
export async function campaignsToday(db: D1Database, tenantId: string, ccId: string) {
  const q = (sql: string, ...v: unknown[]) => db.prepare(sql).bind(...v)
  const now = Date.now()
  const [numbers, ivrs, calls, agents] = await Promise.all([
    new NumbersRepo(db, tenantId, ccId).list(),
    q('SELECT * FROM cc_ivrs WHERE tenant_id = ? AND cc_id = ? ORDER BY created_at', tenantId, ccId).all<IvrRow>().then((r) => r.results),
    q(`SELECT k.campaign_id AS id, COUNT(*) AS n, SUM(CASE WHEN ${LOST} THEN 1 ELSE 0 END) AS lost FROM cc_calls k WHERE k.tenant_id = ? AND k.cc_id = ? AND k.created_at >= ? AND k.campaign_id IS NOT NULL GROUP BY k.campaign_id`, tenantId, ccId, dayStartIn(HOME_TZ, now)).all<{ id: string; n: number; lost: number }>().then((r) => r.results),
    q('SELECT campaign_id AS id, COUNT(*) AS n FROM cc_dialer_agents WHERE tenant_id = ? AND seen_at > ? GROUP BY campaign_id', tenantId, now - AGENT_STALE_MS).all<{ id: string; n: number }>().then((r) => r.results),
  ])
  const routes = ivrs.map((r) => {
    const c = ivrConfig(r)
    return { row: r, to: new Set(c ? ivrCampaigns(c).map((k) => k.id) : []) }
  })
  const of = (id: string): CampaignToday => {
    const k = calls.find((x) => x.id === id)
    return {
      numbers: numbers.filter((n) => n.can_in && n.dest_type === 'campaign' && n.dest_id === id).map((n) => n.number),
      ivrs: routes.filter((r) => r.to.has(id)).map((r) => ({ id: r.row.id, name: r.row.name, status: r.row.status })),
      calls: k?.n ?? 0,
      lost: k?.lost ?? 0,
      connected: agents.find((x) => x.id === id)?.n ?? 0,
    }
  }
  return { numbers, ivrs, of }
}

interface HomeAlert {
  level: 'danger' | 'warn'
  text: string
  fix?: { label: string; href: string }
}

export async function ccHomeRoutes(x: TelCtx & { team: () => Promise<Array<{ id: string; name: string | null; email: string; role: string }>> }, sub: string): Promise<Response | null> {
  if (sub !== 'home' && sub !== 'brand' && sub !== 'logo') return null
  const { env, request, tenant, cc } = x
  const m = request.method
  const q = (sql: string, ...v: unknown[]) => env.DB.prepare(sql).bind(...v)
  /** Se mezcla con los demás ajustes del Contact Center */
  const saveSettings = (patch: Record<string, unknown>) => new ContactCenterRepo(env.DB).update(tenant.id, cc.id, { settings_json: JSON.stringify({ ...parseJson<Record<string, unknown>>(cc.settings_json, {}), ...patch }) })

  if (sub === 'logo' && m === 'GET') {
    x.check()
    const r = await q('SELECT data_url FROM cc_logos WHERE tenant_id = ? AND cc_id = ?', tenant.id, cc.id).first<{ data_url: string }>()
    const img = decodeLogo(r?.data_url ?? '')
    if (!img) return fail(404, 'not_found', 'Este Contact Center no tiene logo.')
    return new Response(img.bytes, { headers: { 'Content-Type': img.type, 'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'" } })
  }

  if (sub === 'brand' && m === 'PUT') {
    x.check()
    if (!x.isAdmin) fail(403, 'forbidden', 'Solo un administrador puede cambiar el nombre y el logo.')
    const b = await readJson(request, z.object({ name: z.string().trim().min(1).max(60).optional(), logo: z.string().max(Math.ceil(MAX_LOGO * 1.4)).nullable().optional() }), 300_000)
    if (b.logo) {
      const img = decodeLogo(b.logo)
      if (!img) return fail(400, 'logo_type', 'El logo debe ser una imagen PNG, JPG o WEBP.')
      if (img.bytes.length > MAX_LOGO) fail(400, 'logo_size', 'El logo pesa demasiado. Usa una imagen más chica.')
      const t = Date.now()
      await q('INSERT OR REPLACE INTO cc_logos (cc_id, tenant_id, data_url, updated_at) VALUES (?, ?, ?, ?)', cc.id, tenant.id, b.logo, t).run()
      await saveSettings({ logo_v: t })
    } else if (b.logo === null) {
      await q('DELETE FROM cc_logos WHERE tenant_id = ? AND cc_id = ?', tenant.id, cc.id).run()
      await saveSettings({ logo_v: null })
    }
    if (b.name) await new ContactCenterRepo(env.DB).update(tenant.id, cc.id, { label: b.name })
    await x.audit('cc.brand_updated', { name: b.name, logo: b.logo === undefined ? undefined : Boolean(b.logo) })
    return json({ ok: true })
  }

  if (sub === 'home' && m === 'PUT') {
    x.need('campaigns.manage')
    const b = await readJson(request, z.object({ guide_hidden: z.boolean() }))
    await saveSettings({ guide_hidden: b.guide_hidden })
    return json({ ok: true })
  }

  if (sub === 'home' && m === 'GET') {
    x.check()
    if (!x.perms.has('supervision.view') && !x.perms.has('campaigns.manage')) fail(403, 'forbidden', 'Tu rol no tiene permiso para ver el inicio.')
    const now = Date.now()
    const from = dayStartIn(HOME_TZ, now)
    const inbox = new InboxRepo(env.DB, tenant.id, cc.id)
    const live = LIVE_STATUSES.map(() => '?').join(',')
    const [team, queues, all, day, k, everBridged, overdue] = await Promise.all([
      x.team(),
      inbox.queues(),
      q("SELECT * FROM cc_campaigns WHERE tenant_id = ? AND cc_id = ? AND status <> 'archived' ORDER BY updated_at DESC", tenant.id, cc.id).all<CampaignRow>().then((r) => r.results),
      campaignsToday(env.DB, tenant.id, cc.id),
      q(
        `SELECT SUM(CASE WHEN k.direction = 'in' THEN 1 ELSE 0 END) AS incoming,
           SUM(CASE WHEN k.direction <> 'in' THEN 1 ELSE 0 END) AS outgoing,
           SUM(CASE WHEN k.direction = 'in' AND k.bridged_at IS NOT NULL THEN 1 ELSE 0 END) AS answered,
           SUM(CASE WHEN ${LOST} THEN 1 ELSE 0 END) AS lost,
           SUM(CASE WHEN k.direction = 'in' AND k.queued_at IS NULL AND k.bridged_at IS NULL AND k.ended_at IS NOT NULL THEN 1 ELSE 0 END) AS menu_only,
           SUM(CASE WHEN k.status IN (${live}) THEN 1 ELSE 0 END) AS live
         FROM cc_calls k WHERE k.tenant_id = ? AND k.cc_id = ? AND k.created_at >= ?`,
        ...LIVE_STATUSES, tenant.id, cc.id, from,
      ).first<Record<string, number | null>>(),
      q('SELECT 1 AS n FROM cc_calls WHERE tenant_id = ? AND cc_id = ? AND bridged_at IS NOT NULL LIMIT 1', tenant.id, cc.id).first(),
      new AgendaRepo(env.DB, tenant.id, cc.id).pending({ before: now - OVERDUE_MS, limit: 100 }),
    ])
    const chat = await buildLive(env.DB, tenant.id, { ccId: cc.id, campaignId: null, settings: ccSettings(cc), team, queues })
    const waiting = await q("SELECT COUNT(*) AS n FROM cc_calls WHERE tenant_id = ? AND cc_id = ? AND status = 'waiting' AND queued_at < ?", tenant.id, cc.id, now - WAIT_ALERT_MS).first<{ n: number }>()
    const active = all.filter((c) => c.status === 'active')
    const today = new Map(all.map((c) => [c.id, day.of(c.id)]))
    const staff = team.filter((u) => u.role === 'agent' || u.role === 'supervisor')
    const n = (key: string) => Number(k?.[key] ?? 0)

    return json({
      at: now,
      calls: { incoming: n('incoming'), outgoing: n('outgoing'), answered: n('answered'), lost: n('lost'), menu_only: n('menu_only'), live: n('live') },
      chats: { offered: chat.kpis.offered, answered: chat.kpis.answered, waiting: chat.kpis.waiting },
      agents: { online: chat.kpis.online, total: chat.agents.length },
      campaigns: { active: active.length, total: all.length, items: active.slice(0, 6).map((c) => ({ id: c.id, name: c.name, ...brief(c), ...today.get(c.id)! })) },
      alerts: [...phoneAlerts(), ...chat.alerts.map((a): HomeAlert => ({ ...a, fix: { label: 'Ver Supervisión', href: '#/supervision' } }))],
      guide: { hidden: parseJson<{ guide_hidden?: boolean }>(cc.settings_json, {}).guide_hidden === true, steps: steps() },
    })

    function brief(c: CampaignRow) {
      const cfg = campaignConfig(c)
      return { open: inSchedule(cfg), voice: cfg.voice, dialer: cfg.dialer.mode, channels: cfg.channel_ids.length }
    }

    function phoneAlerts(): HomeAlert[] {
      const out: HomeAlert[] = []
      const waits = waiting?.n ?? 0
      if (waits) out.push({ level: 'danger', text: waits === 1 ? 'Hay 1 llamada esperando a un asesor.' : `Hay ${waits} llamadas esperando a un asesor.`, fix: { label: 'Ver Supervisión', href: '#/supervision' } })
      const ins = day.numbers.filter((x) => x.can_in)
      const to = (type: NumberRow['dest_type'], id: string) => ins.filter((x) => x.dest_type === type && x.dest_id === id)
      const free = ins.filter((x) => !x.dest_type)
      // Un IVR sin números propios contesta los que no van a otro lado
      const catchAll = day.ivrs.filter((r) => ivrConfig(r)?.numbers.length === 0)
      const paused = (r: IvrRow, nums: NumberRow[]) => out.push({ level: 'danger', text: `Tu IVR «${r.name}» está en pausa: quien llama ${nums.length === 1 ? `al ${nums[0]!.number}` : `a sus ${nums.length} números`} no oye el menú.`, fix: { label: 'Activar IVR', href: `#/ivr/${r.id}` } })
      for (const r of day.ivrs) if (r.status !== 'active' && to('ivr', r.id).length) paused(r, to('ivr', r.id))
      if (free.length && !catchAll.some((r) => r.status === 'active')) {
        if (catchAll[0]) paused(catchAll[0], free)
        else out.push({ level: 'warn', text: free.length === 1 ? `El número ${free[0]!.number} no tiene destino: nadie contesta ahí.` : `${free.length} números no tienen destino: nadie contesta ahí.`, fix: { label: 'Elegir destino', href: '#/numeros' } })
      }
      for (const c of all) {
        const t = today.get(c.id)!
        const page = { label: 'Abrir campaña', href: `#/campanas/${c.id}` }
        const viaIvr = t.ivrs.some((i) => i.status === 'active')
        if (c.status !== 'active') {
          if (t.numbers.length || viaIvr) out.push({ level: 'danger', text: `Entran llamadas a «${c.name}», pero la campaña no está activa.`, fix: page })
        } else if ((t.numbers.length || viaIvr) && !t.connected && inSchedule(campaignConfig(c))) out.push({ level: 'warn', text: `Nadie está conectado al Marcador en «${c.name}»: sus llamadas se quedan esperando.`, fix: page })
      }
      if (overdue.length) out.push({ level: 'warn', text: overdue.length === 1 ? 'Hay 1 llamada agendada vencida.' : `Hay ${overdue.length} llamadas agendadas vencidas.`, fix: { label: 'Ver Agenda', href: '#/agenda' } })
      return out
    }

    /** Primeros pasos, en el orden en que se necesitan: el menú del IVR manda a campañas, así que la campaña va antes */
    function steps() {
      const ins = day.numbers.filter((x) => x.can_in)
      const draft = all.find((c) => c.status !== 'active')
      const ivr = day.ivrs.find((r) => r.status === 'active')
      const direct = active.some((c) => today.get(c.id)!.numbers.length)
      return [
        { key: 'number', done: ins.length > 0, title: 'Tu número', text: ins.length ? ins.map((x) => x.number).slice(0, 3).join(', ') : 'Zentekia te da de alta un número para recibir llamadas. Escríbenos y aparecerá aquí.', action: 'Ver números', href: '#/numeros' },
        { key: 'campaign', done: active.length > 0, title: 'Tu campaña', text: active.length ? `Activa: ${active.map((c) => c.name).slice(0, 3).join(', ')}` : draft ? `«${draft.name}» todavía no está activa. Ábrela y pulsa «Activar campaña».` : 'Es donde se define qué se atiende, quién y en qué horario.', action: active.length || !draft ? 'Ir a campañas' : 'Abrir campaña', href: !active.length && draft ? `#/campanas/${draft.id}` : '#/campanas' },
        { key: 'ivr', done: Boolean(ivr) || direct, title: 'Tu menú de voz (IVR)', text: ivr ? `«${ivr.name}» está activo.` : direct ? 'Tu número entra directo a la campaña, sin menú.' : day.ivrs[0] ? `«${day.ivrs[0].name}» está en pausa. Ábrelo, actívalo y guarda.` : 'El saludo y las opciones que oye quien llama. Si no quieres menú, manda el número directo a la campaña.', action: ivr || direct || !day.ivrs[0] ? 'Ir al IVR' : 'Abrir IVR', href: !ivr && !direct && day.ivrs[0] ? `#/ivr/${day.ivrs[0].id}` : '#/ivr' },
        { key: 'agents', done: staff.length > 0, title: 'Tus asesores', text: staff.length ? (staff.length === 1 ? '1 persona puede contestar.' : `${staff.length} personas pueden contestar.`) : 'Crea sus usuarios para que entren a contestar.', action: 'Agregar asesores', href: '#/acceso' },
        { key: 'test', done: Boolean(everBridged), title: 'Llamada de prueba', text: everBridged ? 'Ya hubo una llamada contestada por un asesor.' : 'Un asesor abre el Marcador, se conecta y se pone «Disponible». Luego llama a tu número.', action: 'Ir al Marcador', href: '#/marcador' },
      ]
    }
  }
  return null
}

/** Data URL → bytes. Solo imágenes de mapa de bits, y que de verdad lo sean */
function decodeLogo(dataUrl: string): { type: string; bytes: Uint8Array } | null {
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
