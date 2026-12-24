/*
  Bitácora de llamadas y grabaciones (v20) · /v1/cc/...   (la llama routes/cc-ops.ts)

    GET  call-log?from=&to=&agent=&campaign=&phone=&dir=&rec=1&before=   llamadas, de la más reciente a la más vieja
    GET  call-log/contact/:id                llamadas con un contacto (y con su mismo teléfono en esa campaña)
    POST recordings/:id/link                 { download? }  liga firmada y temporal del audio; deja registro
    GET  recordings/audio?t=                 el audio (la liga de arriba; además pide la sesión de quien la sacó)
    GET  recordings/:id/access               quién la escuchó, descargó o borró   (administradores)
    DELETE recordings/:id                    borrar el audio                      (administradores)
    GET|PUT recordings/settings              días de conservación                 (administradores)

  Quién ve qué: cada asesor, sus propias llamadas. Con el permiso «Ver y escuchar llamadas de todos» (supervisor y
  administradores), las de todo el Contact Center. Descargar y borrar es solo de propietario y administradores.
*/
import { z } from 'zod'
import { signToken, verifyToken } from '../auth/crypto'
import { ContactCenterRepo } from '../db/cc-repo'
import { CcOpsRepo, phoneKey } from '../db/cc-ops-repo'
import { parseJson } from '../db/types'
import { campaignConfig } from '../lib/cc-campaign'
import { ccSettings, RECORDING_DAYS } from '../lib/cc-perms'
import { clientIp, fail, json, readJson, SECURITY_HEADERS } from '../lib/http'
import { match } from '../lib/router'
import type { CallRow } from '../telephony/dialer'
import { recordingAudio, removeRecording, type RecordingRow } from '../telephony/recordings'
import { publicCall, type TelCtx } from './cc-tel'

const PAGE = 50
const DAY = 86_400_000
/** La liga dura lo que la grabación y un margen para pausar y adelantar */
const LINK_MS = 30 * 60_000

interface AudioToken {
  r: string
  t: string
  u: string
  d: boolean
  exp: number
}

export interface RecCtx extends TelCtx {
  impersonating: boolean
  team: () => Promise<Array<{ id: string; name: string | null; email: string }>>
}

type LogRow = CallRow & { contact_name: string | null; campaign_name: string | null; agent_name: string | null; result: string | null }

/** Grabaciones de varias llamadas */
export async function recordingsOf(env: TelCtx['env'], tenantId: string, callIds: string[]): Promise<RecordingRow[]> {
  if (!callIds.length) return []
  return (await env.DB.prepare(`SELECT * FROM cc_recordings WHERE tenant_id = ? AND call_id IN (${callIds.map(() => '?').join(',')}) ORDER BY created_at`).bind(tenantId, ...callIds).all<RecordingRow>()).results
}
export const publicRecording = (y: RecordingRow, canListen: boolean) => ({ id: y.id, duration_sec: y.duration_sec, created_at: y.created_at, deleted: y.status === 'deleted' || y.status === 'deleting', expired: y.deleted_at != null && !y.deleted_by, can_listen: canListen })

export async function ccRecordingRoutes(x: RecCtx, sub: string): Promise<Response | null> {
  if (!/^(call-log|recordings)(\/|$)/.test(sub)) return null
  const { env, request, url, tenant, me, cc } = x
  const m = request.method
  const db = env.DB
  const all = x.perms.has('recordings.listen')
  /** Sesión válida y que atienda llamadas o pueda ver las de todos */
  const enter = () => {
    x.check()
    if (!all && !x.perms.has('workspace')) fail(403, 'forbidden', 'Tu rol no tiene permiso para ver llamadas.')
  }
  const admin = () => {
    x.check()
    if (!x.isAdmin) fail(403, 'forbidden', 'Solo un administrador puede hacer esto.')
  }
  const mine = (c: Pick<CallRow, 'agent_user_id'>) => c.agent_user_id === me.id
  /** Un mensaje de voz lo oye el equipo de la campaña: es quien tiene que devolver la llamada */
  const teamMessage = async (c: Pick<CallRow, 'voicemail' | 'campaign_id'>) => {
    if (c.voicemail !== 'message' || !c.campaign_id || !x.perms.has('workspace')) return false
    const camp = await new CcOpsRepo(db, tenant.id).campaign(cc.id, c.campaign_id)
    const ids = camp ? campaignConfig(camp).user_ids : null
    return Boolean(ids && (!ids.length || ids.includes(me.id)))
  }
  const recOr404 = async (id: string) => {
    const r = await db.prepare('SELECT * FROM cc_recordings WHERE tenant_id = ? AND cc_id = ? AND id = ?').bind(tenant.id, cc.id, id).first<RecordingRow>()
    if (!r) fail(404, 'not_found', 'Grabación no encontrada.')
    return r!
  }
  const logAccess = (r: RecordingRow, action: 'listen' | 'download' | 'delete') =>
    db
      .prepare('INSERT INTO cc_recording_access (id, tenant_id, recording_id, user_id, user_label, action, ip, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(crypto.randomUUID(), tenant.id, r.id, me.id, me.name || me.email, action, clientIp(request), Date.now())
      .run()

  const SELECT = `SELECT k.*, ct.name AS contact_name, cp.name AS campaign_name, COALESCE(u.name, u.email) AS agent_name,
      (SELECT d.label FROM cc_dispositions d WHERE d.tenant_id = k.tenant_id AND d.contact_id = k.contact_id AND d.created_at >= k.created_at
         AND d.created_at < COALESCE((SELECT MIN(n.created_at) FROM cc_calls n WHERE n.tenant_id = k.tenant_id AND n.contact_id = k.contact_id AND n.created_at > k.created_at), 9e15)
       ORDER BY d.created_at DESC LIMIT 1) AS result
    FROM cc_calls k
    LEFT JOIN cc_contacts ct ON ct.tenant_id = k.tenant_id AND ct.id = k.contact_id
    LEFT JOIN cc_campaigns cp ON cp.tenant_id = k.tenant_id AND cp.id = k.campaign_id
    LEFT JOIN users u ON u.tenant_id = k.tenant_id AND u.id = COALESCE(k.agent_user_id, k.reserved_user_id)`
  const present = async (rows: LogRow[]) => {
    const recs = await recordingsOf(env, tenant.id, rows.map((r) => r.id))
    return rows.map((r) => ({
      ...publicCall(r),
      /** Número de la campaña: con el que se marcó, o al que llamó el cliente */
      line: r.direction === 'out' ? r.from_num : (r.did ?? null),
      contact_name: r.contact_name,
      campaign: r.campaign_name,
      agent: r.agent_name,
      result: r.result,
      talk_ms: r.bridged_at ? (r.ended_at ?? Date.now()) - r.bridged_at : null,
      recordings: recs
        .filter((y) => y.call_id === r.id)
        .map((y) => publicRecording(y, all || mine(r))),
    }))
  }
  let p: Record<string, string> | null

  if (sub === 'call-log' && m === 'GET') {
    enter()
    const g = (k: string) => url.searchParams.get(k)?.trim() || null
    const where = ['k.tenant_id = ?', 'k.cc_id = ?']
    const vals: unknown[] = [tenant.id, cc.id]
    const add = (sql: string, ...v: unknown[]) => (where.push(sql), vals.push(...v))
    // Lo suyo: las que atendió y las que marcó con un clic aunque no contestaran
    const own = (id: string) => add('(k.agent_user_id = ? OR (k.agent_user_id IS NULL AND k.reserved_user_id = ?))', id, id)
    if (!all) own(me.id)
    else if (g('agent')) own(g('agent')!)
    if (Number(g('from'))) add('k.created_at >= ?', Number(g('from')))
    if (Number(g('to'))) add('k.created_at < ?', Number(g('to')))
    if (g('campaign')) add('k.campaign_id = ?', g('campaign'))
    if (g('dir') === 'in' || g('dir') === 'out') add('k.direction = ?', g('dir'))
    const phone = (g('phone') ?? '').replace(/\D/g, '').slice(-15)
    // Con lada o sin ella: se buscan los últimos 10 dígitos
    if (phone) add("instr(replace(k.to_num, '+', ''), ?) > 0", phone.slice(-10))
    if (g('rec') === '1') add("EXISTS (SELECT 1 FROM cc_recordings r WHERE r.tenant_id = k.tenant_id AND r.call_id = k.id AND r.status IN ('remote','stored'))")
    const cur = g('before')?.match(/^(\d+)_([0-9a-f-]{36})$/)
    if (cur) add('(k.created_at < ? OR (k.created_at = ? AND k.id < ?))', Number(cur[1]), Number(cur[1]), cur[2])
    const rows = (await db.prepare(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY k.created_at DESC, k.id DESC LIMIT ?`).bind(...vals, PAGE + 1).all<LogRow>()).results
    const page = rows.slice(0, PAGE)
    const last = page[page.length - 1]
    return json({
      items: await present(page),
      next: rows.length > PAGE && last ? `${last.created_at}_${last.id}` : null,
      all,
      can_manage: x.isAdmin && !x.impersonating,
      agents: all ? (await x.team()).map((u) => ({ id: u.id, name: u.name || u.email })) : [],
    })
  }

  if ((p = match('call-log/contact/:id', sub)) && m === 'GET') {
    enter()
    const ct = await db
      .prepare('SELECT c.id, c.phone, c.campaign_id, c.assigned_user_id FROM cc_contacts c JOIN cc_campaigns k ON k.tenant_id = c.tenant_id AND k.id = c.campaign_id WHERE c.tenant_id = ? AND c.id = ? AND k.cc_id = ?')
      .bind(tenant.id, p.id!, cc.id)
      .first<{ id: string; phone: string | null; campaign_id: string; assigned_user_id: string | null }>()
    // Un asesor solo abre el contacto que tiene en curso
    if (!ct || (!all && ct.assigned_user_id !== me.id)) fail(404, 'not_found', 'Contacto no encontrado.')
    const key = phoneKey(ct!.phone)
    const rows = (
      await db
        .prepare(`${SELECT} WHERE k.tenant_id = ? AND k.cc_id = ? AND (k.contact_id = ?${key.length >= 8 ? ' OR (k.campaign_id = ? AND substr(k.to_num, -10) = ?)' : ''}) AND k.ended_at IS NOT NULL ORDER BY k.created_at DESC LIMIT 20`)
        .bind(tenant.id, cc.id, ct!.id, ...(key.length >= 8 ? [ct!.campaign_id, key] : []))
        .all<LogRow>()
    ).results
    return json({ items: await present(rows), can_manage: x.isAdmin && !x.impersonating })
  }

  if (sub === 'recordings/settings') {
    admin()
    if (m === 'GET') return json({ days: ccSettings(cc).recording_days, stored: Boolean(env.RECORDINGS) })
    if (m === 'PUT') {
      const b = await readJson(request, z.object({ days: z.number().int().min(RECORDING_DAYS.min).max(RECORDING_DAYS.max), confirm: z.boolean().default(false) }))
      if (!b.confirm) {
        const n = (await db.prepare("SELECT COUNT(*) AS n FROM cc_recordings WHERE tenant_id = ? AND cc_id = ? AND status IN ('remote','stored') AND created_at < ?").bind(tenant.id, cc.id, Date.now() - b.days * DAY).first<{ n: number }>())?.n ?? 0
        if (n) fail(409, 'confirm', `Con ${b.days} días se ${n === 1 ? 'borrará 1 grabación' : `borrarán ${n} grabaciones`} que ya pasaron ese plazo. No se pueden recuperar.`)
      }
      await new ContactCenterRepo(db).update(tenant.id, cc.id, { settings_json: JSON.stringify({ ...parseJson<Record<string, unknown>>(cc.settings_json, {}), recording_days: b.days }) })
      await x.audit('cc.recording_retention', { days: b.days, before: ccSettings(cc).recording_days })
      return json({ ok: true, days: b.days })
    }
  }

  if (sub === 'recordings/audio' && m === 'GET') {
    x.check()
    const t = await verifyToken<AudioToken>(env, 'cc-recording', url.searchParams.get('t') || '')
    if (!t || t.t !== tenant.id || t.u !== me.id) fail(403, 'link', 'La liga venció. Vuelve a abrir la grabación.')
    const r = await recOr404(t!.r)
    const res = await recordingAudio(env, r, request.headers.get('Range'))
    if (!res) fail(404, 'not_available', 'El audio no está disponible.')
    const h = new Headers(res!.headers)
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) h.set(k, v)
    if (t!.d) h.set('Content-Disposition', `attachment; filename="llamada-${new Date(r.created_at).toISOString().slice(0, 16).replace(/[T:]/g, '-')}-${r.id.slice(0, 8)}.mp3"`)
    return new Response(res!.body, { status: res!.status, headers: h })
  }

  if ((p = match('recordings/:id/link', sub)) && m === 'POST') {
    // POST para no dejar la liga en caché ni en el historial; soporte (solo lectura) no pasa de aquí
    enter()
    const b = await readJson(request, z.object({ download: z.boolean().default(false) }))
    const r = await recOr404(p.id!)
    const call = await db.prepare('SELECT agent_user_id, voicemail, campaign_id FROM cc_calls WHERE tenant_id = ? AND id = ?').bind(tenant.id, r.call_id).first<Pick<CallRow, 'agent_user_id' | 'voicemail' | 'campaign_id'>>()
    // Misma respuesta que si no existiera
    if (!all && !(call && (mine(call) || (await teamMessage(call))))) fail(404, 'not_found', 'Grabación no encontrada.')
    if (b.download && !x.isAdmin) fail(403, 'forbidden', 'Solo un administrador puede descargar grabaciones.')
    if (r.status !== 'remote' && r.status !== 'stored') fail(410, 'deleted', 'Esta grabación ya se borró.')
    await logAccess(r, b.download ? 'download' : 'listen')
    if (b.download) await x.audit('cc.recording_downloaded', { recording_id: r.id, call_id: r.call_id })
    const token = await signToken(env, 'cc-recording', { r: r.id, t: tenant.id, u: me.id, d: b.download, exp: Date.now() + LINK_MS + (r.duration_sec ?? 0) * 1000 } satisfies AudioToken)
    return json({ path: `cc/recordings/audio?cc=${cc.id}&t=${token}` })
  }

  if ((p = match('recordings/:id/access', sub)) && m === 'GET') {
    admin()
    const r = await recOr404(p.id!)
    const rows = await db.prepare('SELECT user_label, action, created_at FROM cc_recording_access WHERE tenant_id = ? AND recording_id = ? ORDER BY created_at DESC LIMIT 200').bind(tenant.id, r.id).all<{ user_label: string; action: string; created_at: number }>()
    return json({ items: rows.results.map((a) => ({ user: a.user_label, action: a.action, created_at: a.created_at })) })
  }

  if ((p = match('recordings/:id', sub)) && m === 'DELETE') {
    admin()
    const r = await recOr404(p.id!)
    if (r.status !== 'deleted') {
      await logAccess(r, 'delete')
      await removeRecording(env, r, me.id)
      await x.audit('cc.recording_deleted', { recording_id: r.id, call_id: r.call_id })
    }
    return json({ ok: true })
  }
  return null
}
