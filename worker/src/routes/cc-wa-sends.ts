/*
  Envíos masivos de plantilla de WhatsApp (v29) · /v1/cc/...   (la llama routes/cc-ops.ts; el motor está en lib/cc-wa-sends.ts)

    GET  campaigns/:id/wa-sends      últimos envíos de la campaña con su avance
    POST campaigns/:id/wa-sends      { list_id, start: { at: 'AAAA-MM-DDTHH:MM', tz } | null }  enviar ahora o programar
    POST wa-sends/:id/action         { action: pause | resume | cancel | now | retry }

  La plantilla es la que tiene guardada la campaña; se copia al crear el envío, así que cambiarla después no lo afecta.
*/
import { z } from 'zod'
import { ChannelRepo } from '../db/channel-repo'
import { TenantRepo } from '../db/tenant-repo'
import { parseJson } from '../db/types'
import { campaignConfig } from '../lib/cc-campaign'
import { enqueueWaSend, nudgeWaSends, type WaItemStatus, type WaSendRow, type WaSendTemplate } from '../lib/cc-wa-sends'
import { fail, json, readJson } from '../lib/http'
import { match } from '../lib/router'
import { agendaTime } from './cc-agenda'
import type { TelCtx } from './cc-tel'

const MAX_SCHEDULED = 20

export async function ccWaSendRoutes(x: TelCtx, sub: string, ctx?: ExecutionContext): Promise<Response | null> {
  const { env, request, tenant, me, cc } = x
  const db = env.DB
  let p = match('campaigns/:id/wa-sends', sub)
  if (p) {
    x.need('dialer.manage')
    const c = await x.campaignOr404(p.id!)
    if (request.method === 'GET') {
      const nudge = nudgeWaSends(env, tenant.id, c.id).catch((e) => console.error('wa_nudge', e))
      if (ctx) ctx.waitUntil(nudge)
      return json({ items: await list(c.id), background: Boolean(env.WA_QUEUE), tz: campaignConfig(c).schedule.tz })
    }
    if (request.method !== 'POST') return null
    const b = await readJson(request, z.object({ list_id: z.string().max(64).nullable().default(null), start: z.object({ at: z.string().max(20), tz: z.string().max(60).optional() }).nullable().default(null) }))
    const cfg = campaignConfig(c)
    if (c.status !== 'active') fail(400, 'inactive', 'Activa la campaña antes de enviar.')
    const tpl = cfg.dialer.template
    if (!tpl?.name || !tpl.channel_id) fail(400, 'template', 'Elige en la campaña el número de WhatsApp y la plantilla del envío.')
    const ch = await new ChannelRepo(db, tenant.id).get(tpl!.channel_id)
    const agent = ch ? await new TenantRepo(db, tenant.id).agent(ch.agent_id) : null
    if (agent?.cc_id !== cc.id) fail(400, 'template', 'El número de WhatsApp del envío ya no está conectado a este Contact Center.')
    if (b.list_id && !(await db.prepare('SELECT 1 FROM cc_lists WHERE tenant_id = ? AND campaign_id = ? AND id = ?').bind(tenant.id, c.id, b.list_id).first())) fail(404, 'not_found', 'Esa lista ya no existe.')
    const when = b.start ? agendaTime(b.start, cfg.schedule.tz) : null
    const now = Date.now()
    if (!when && !(await db.prepare("SELECT 1 FROM cc_contacts WHERE tenant_id = ?1 AND campaign_id = ?2 AND status = 'pending' AND attempts = 0 AND phone IS NOT NULL AND (?3 IS NULL OR list_id = ?3) LIMIT 1").bind(tenant.id, c.id, b.list_id).first())) fail(400, 'empty', 'No hay contactos pendientes para enviar.')
    // Una sola consulta: dos clics seguidos no crean dos envíos
    const id = crypto.randomUUID()
    const r = await db
      .prepare(
        `INSERT INTO cc_wa_sends (id, tenant_id, cc_id, campaign_id, list_id, status, template_json, start_at, tz, next_at, created_by, created_at)
         SELECT ?1, ?2, ?3, ?4, ?5, 'scheduled', ?6, ?7, ?8, ?7, ?9, ?10
          WHERE (SELECT COUNT(*) FROM cc_wa_sends WHERE tenant_id = ?2 AND campaign_id = ?4 AND ${when ? "status = 'scheduled'" : "(status IN ('running','paused') OR (status = 'scheduled' AND start_at <= ?10))"}) < ${when ? MAX_SCHEDULED : 1}`,
      )
      .bind(id, tenant.id, cc.id, c.id, b.list_id, JSON.stringify(tpl), when?.due_at ?? now, when?.tz ?? cfg.schedule.tz, me.id, now)
      .run()
    if (!r.meta.changes) fail(409, 'busy', when ? `Esta campaña ya tiene ${MAX_SCHEDULED} envíos programados.` : 'Esta campaña ya tiene un envío en curso o en pausa. Termínalo o cancélalo antes de empezar otro.')
    await x.audit('cc.wa_send_created', { campaign_id: c.id, send_id: id, start_at: when?.due_at ?? null })
    // Lo que falte más de 10 minutos lo toma el cron
    if (!when || when.due_at < now + 10 * 60_000) await enqueueWaSend(env, id, when ? Math.max(now, when.due_at) : now)
    return json({ id })
  }

  p = match('wa-sends/:id/action', sub)
  if (p && request.method === 'POST') {
    x.need('dialer.manage')
    const b = await readJson(request, z.object({ action: z.enum(['pause', 'resume', 'cancel', 'now', 'retry']) }))
    const s = await db.prepare('SELECT * FROM cc_wa_sends WHERE tenant_id = ? AND cc_id = ? AND id = ?').bind(tenant.id, cc.id, p.id!).first<WaSendRow>()
    if (!s) fail(404, 'not_found', 'Envío no encontrado.')
    const now = Date.now()
    /** Cambia el estado solo si sigue en uno de `from`: quien llega tarde recibe un aviso */
    const move = async (from: string[], sets: string, ...vals: unknown[]) => {
      const r = await db.prepare(`UPDATE cc_wa_sends SET ${sets} WHERE id = ? AND status IN (${from.map(() => '?').join(',')})`).bind(...vals, s!.id, ...from).run()
      if (!r.meta.changes) fail(409, 'state', 'El envío ya cambió de estado. Vuelve a revisarlo.')
    }
    if (b.action !== 'pause' && b.action !== 'cancel' && (await x.campaignOr404(s!.campaign_id)).status !== 'active') fail(400, 'inactive', 'Activa la campaña antes de enviar.')
    if (b.action === 'pause') await move(['scheduled', 'running'], "status = 'paused', reason = NULL")
    if (b.action === 'cancel') {
      await move(['scheduled', 'running', 'paused'], "status = 'canceled', reason = NULL, finished_at = ?", now)
      await db.prepare("UPDATE cc_wa_send_items SET status = 'canceled' WHERE send_id = ? AND status = 'pending'").bind(s!.id).run()
    }
    if (b.action === 'now') await move(['scheduled'], 'start_at = ?', now)
    // Un programado que se pausó antes de empezar vuelve a su hora (o sale ya, si se le pasó)
    if (b.action === 'resume') await move(['paused'], "status = CASE WHEN started_at IS NULL THEN 'scheduled' ELSE 'running' END, reason = NULL")
    if (b.action === 'retry') {
      if (!s!.started_at) fail(409, 'state', 'El envío todavía no empieza.')
      await move(['done', 'paused'], "status = 'running', reason = NULL, finished_at = NULL")
      await db.batch([
        db.prepare("UPDATE cc_contacts SET status = 'pending', attempts = 0, last_code = NULL WHERE tenant_id = ? AND status = 'failed' AND last_code = 'envio_fallido' AND id IN (SELECT contact_id FROM cc_wa_send_items WHERE send_id = ? AND status = 'failed')").bind(tenant.id, s!.id),
        db.prepare("UPDATE cc_wa_send_items SET status = 'pending', tries = 0, next_at = ?, error = NULL WHERE send_id = ? AND status = 'failed'").bind(now, s!.id),
      ])
    }
    await x.audit(`cc.wa_send_${b.action}`, { campaign_id: s!.campaign_id, send_id: s!.id })
    if (b.action === 'now' || b.action === 'resume' || b.action === 'retry') {
      const at = b.action === 'resume' && !s!.started_at ? Math.max(now, s!.start_at) : now
      if (at < now + 10 * 60_000) await enqueueWaSend(env, s!.id, at)
    }
    return json({ ok: true })
  }
  return null

  async function list(campaignId: string) {
    const rows = (
      await db
        .prepare(
          `SELECT s.*, l.name AS list_name, u.name AS user_name FROM cc_wa_sends s LEFT JOIN cc_lists l ON l.tenant_id = s.tenant_id AND l.id = s.list_id LEFT JOIN users u ON u.id = s.created_by
            WHERE s.tenant_id = ? AND s.campaign_id = ? ORDER BY s.status IN ('scheduled','running','paused') DESC, s.created_at DESC LIMIT 10`,
        )
        .bind(tenant.id, campaignId)
        .all<WaSendRow & { list_name: string | null; user_name: string | null }>()
    ).results
    if (!rows.length) return []
    const marks = rows.map(() => '?').join(',')
    const ids = rows.map((r) => r.id)
    const [counts, errors] = await Promise.all([
      db.prepare(`SELECT send_id, status, delivery, COUNT(*) AS n FROM cc_wa_send_items WHERE send_id IN (${marks}) GROUP BY send_id, status, delivery`).bind(...ids).all<{ send_id: string; status: WaItemStatus; delivery: string | null; n: number }>(),
      db.prepare(`SELECT send_id, error, COUNT(*) AS n FROM cc_wa_send_items WHERE send_id IN (${marks}) AND error IS NOT NULL AND (status IN ('failed','unconfirmed') OR delivery = 'failed') GROUP BY send_id, error ORDER BY n DESC LIMIT 50`).bind(...ids).all<{ send_id: string; error: string; n: number }>(),
    ])
    return rows.map((s) => {
      const of = (f: (k: { status: WaItemStatus; delivery: string | null }) => boolean) => counts.results.filter((k) => k.send_id === s.id && f(k)).reduce((a, k) => a + k.n, 0)
      const tpl = parseJson<WaSendTemplate>(s.template_json, { channel_id: '', name: '', language: '', params: [] })
      return {
        id: s.id, status: s.status, reason: s.reason, template: tpl.name, language: tpl.language, list: s.list_id ? s.list_name ?? 'Lista borrada' : null, by: s.user_name,
        start_at: s.start_at, tz: s.tz, created_at: s.created_at, started_at: s.started_at, finished_at: s.finished_at, total: s.total,
        pending: of((k) => k.status === 'pending' || k.status === 'sending'),
        sent: of((k) => k.status === 'sent'),
        failed: of((k) => k.status === 'failed'),
        unconfirmed: of((k) => k.status === 'unconfirmed'),
        skipped: of((k) => k.status === 'excluded' || k.status === 'duplicate' || k.status === 'skipped'),
        delivered: of((k) => k.delivery === 'delivered' || k.delivery === 'read'),
        read: of((k) => k.delivery === 'read'),
        undelivered: of((k) => k.delivery === 'failed'),
        errors: errors.results.filter((e) => e.send_id === s.id).slice(0, 3).map((e) => ({ error: e.error, n: e.n })),
      }
    })
  }
}
