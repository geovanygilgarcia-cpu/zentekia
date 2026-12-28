/*
  Envío masivo de plantillas de WhatsApp en segundo plano (v29). Las rutas están en routes/cc-wa-sends.ts.

  Un envío (cc_wa_sends) avanza por tandas. Cada tanda es un mensaje en Cloudflare Queues (binding WA_QUEUE): manda hasta
  TANDA contactos y deja en la cola la siguiente. Por eso sigue aunque nadie tenga la página abierta.
    - Programado: el mensaje se deja con retraso hasta la hora exacta; el cron cubre los que faltan más de 10 minutos.
    - El cron también revive un envío que se quedó sin tanda (p. ej. si la cola no aceptó el mensaje).
    - Sin la cola (WA_QUEUE no existe) avanza con el cron y con cada consulta de la pantalla: más lento, pero no se detiene.

  Nadie recibe la plantilla dos veces: el contacto se aparta ANTES de llamar al proveedor. Si no se sabe si salió (se cortó
  la conexión), queda «sin confirmar» y no se repite. Solo se reintenta lo que el proveedor rechazó por saturación o falla suya.
*/
import type { Env } from '../env'
import { WaError } from '../channels/whatsapp'
import { ChannelRepo, type Delivery } from '../db/channel-repo'
import { phoneKey, type CampaignRow, type ContactRow } from '../db/cc-ops-repo'
import { PlatformRepo } from '../db/platform-repo'
import { TenantRepo } from '../db/tenant-repo'
import { parseJson } from '../db/types'
import { sendCampaignTemplate } from './cc-missed'

/** Contactos por tanda: unas 20 consultas a D1 cada uno y el plan gratuito de Workers permite 1,000 por ejecución (y 50 llamadas externas) */
const TANDA = 40
/** Envíos al mismo tiempo dentro de la tanda (el Worker abre a lo más 6 conexiones) */
const PARALLEL = 5
const LEASE_MS = 5 * 60_000
/** Espera antes de cada reintento, en minutos */
export const RETRY_MIN = [1, 5, 15]
/** Si el proveedor pide bajar el ritmo, la siguiente tanda espera esto */
const COOLDOWN_MS = 60_000
/** Rechazos seguidos con los que el envío se pausa solo: casi siempre es la plantilla o el número, no los contactos */
const MAX_STREAK = 10
const CRON_MS = 10 * 60_000
/** La cola puede entregar un programado un instante antes de su hora */
const EARLY_MS = 5_000

export type WaSendStatus = 'scheduled' | 'running' | 'paused' | 'done' | 'canceled'
export type WaItemStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'unconfirmed' | 'excluded' | 'duplicate' | 'skipped' | 'canceled'

export interface WaSendTemplate {
  channel_id: string
  name: string
  language: string
  params: string[]
}
export interface WaSendRow {
  id: string
  tenant_id: string
  cc_id: string
  campaign_id: string
  list_id: string | null
  status: WaSendStatus
  template_json: string
  start_at: number
  tz: string
  total: number
  /** Por qué se pausó solo */
  reason: string | null
  lease: string | null
  lease_until: number
  /** Cuándo toca la siguiente tanda: si ya pasó y nadie la corrió, el cron la vuelve a pedir */
  next_at: number
  created_by: string | null
  created_at: number
  started_at: number | null
  finished_at: number | null
}
export interface WaQueueMessage {
  send_id: string
}

/* ---------- qué hacer con cada error ---------- */
/** Meta: saturación o falla temporal */
const RETRY_CODES = new Set([4, 80007, 130429, 131000, 131016, 131056, 131057, 133004])
/** Meta: sesión, permisos, pago, cuenta o calidad del número. No depende del contacto: seguir solo acumularía rechazos */
const PAUSE_CODES = new Set([0, 10, 190, 200, 368, 131005, 131031, 131042, 131048, 131064, 132015, 132016])

export function classifyWaError(e: unknown): 'retry' | 'pause' | 'fail' | 'unknown' {
  if (!(e instanceof WaError)) return 'unknown'
  // El canal ya no existe o no hay con qué descifrar la llave: ni siquiera se llamó al proveedor
  if (e.upstream == null) return e.status === 409 || e.status === 500 ? 'pause' : 'unknown'
  if (e.upstream === 401 || e.upstream === 403) return 'pause'
  if (e.code != null && PAUSE_CODES.has(e.code)) return 'pause'
  // El proveedor (o su red) agotó el tiempo: pudo haber salido
  if (e.upstream === 504 || e.upstream === 524) return 'unknown'
  if (e.upstream === 429 || e.upstream >= 500 || (e.code != null && RETRY_CODES.has(e.code))) return 'retry'
  return 'fail'
}

/** Variables de la plantilla con los datos del contacto. Meta rechaza una variable vacía */
export function waParams(ct: Pick<ContactRow, 'name' | 'phone' | 'email' | 'data_json'>, keys: string[]): string[] {
  const vars: Record<string, string> = { nombre: ct.name ?? '', telefono: ct.phone ?? '', correo: ct.email ?? '', ...parseJson<Record<string, string>>(ct.data_json, {}) }
  return keys.map((k) => String(vars[k] ?? '').trim() || (k === 'nombre' ? 'cliente' : '-'))
}

/* ---------- cola ---------- */
/** Pide la siguiente tanda. Si la cola falla, `next_at` ya quedó guardado y el cron la recupera */
export async function enqueueWaSend(env: Env, sendId: string, at = Date.now()) {
  await env.DB.prepare('UPDATE cc_wa_sends SET next_at = ? WHERE id = ?').bind(at, sendId).run()
  if (!env.WA_QUEUE) return
  const delaySeconds = Math.min(43_200, Math.max(0, Math.ceil((at - Date.now()) / 1000)))
  await env.WA_QUEUE.send({ send_id: sendId }, { delaySeconds }).catch((e) => console.error('wa_queue', e))
}

/** Cron: arranca los programados y revive los que se quedaron sin tanda */
export async function sweepWaSends(env: Env) {
  const now = Date.now()
  const rows = await env.DB.prepare(
    `SELECT id, status, start_at FROM cc_wa_sends
      WHERE (status = 'scheduled' AND start_at <= ?1) OR (status = 'running' AND next_at < ?2 AND lease_until < ?3) ORDER BY next_at LIMIT 100`,
  )
    .bind(env.WA_QUEUE ? now + CRON_MS : now, env.WA_QUEUE ? now - 2 * 60_000 : now, now)
    .all<Pick<WaSendRow, 'id' | 'status' | 'start_at'>>()
  if (env.WA_QUEUE) for (const s of rows.results) await enqueueWaSend(env, s.id, s.status === 'scheduled' ? Math.max(now, s.start_at) : now)
  // Sin cola: una tanda por ciclo, para no pasar los límites de una ejecución
  else if (rows.results[0]) await tickWaSend(env, rows.results[0].id)
}

/** Sin cola: la pantalla que muestra el avance empuja una tanda del envío que ya toque */
export async function nudgeWaSends(env: Env, tenantId: string, campaignId: string) {
  if (env.WA_QUEUE) return
  const now = Date.now()
  const s = await env.DB.prepare("SELECT id FROM cc_wa_sends WHERE tenant_id = ? AND campaign_id = ? AND lease_until < ? AND ((status = 'scheduled' AND start_at <= ?) OR (status = 'running' AND next_at <= ?)) LIMIT 1").bind(tenantId, campaignId, now, now, now).first<{ id: string }>()
  if (s) await tickWaSend(env, s.id)
}

/* ---------- una tanda ---------- */
interface Item extends ContactRow {
  tries: number
}

/** Corre una tanda. Dos mensajes del mismo envío no se enciman: solo uno consigue el turno (lease) */
export async function tickWaSend(env: Env, sendId: string): Promise<void> {
  const db = env.DB
  const lease = crypto.randomUUID()
  const now = Date.now()
  const s = await db
    .prepare("UPDATE cc_wa_sends SET lease = ?1, lease_until = ?2 WHERE id = ?3 AND lease_until < ?4 AND (status = 'running' OR (status = 'scheduled' AND start_at <= ?5)) RETURNING *")
    .bind(lease, now + LEASE_MS, sendId, now, now + EARLY_MS)
    .first<WaSendRow>()
  if (!s) return
  let next = now
  try {
    next = await runBatch(env, s)
  } finally {
    // Soltar el turno y leer el estado en el mismo paso: si alguien pausó o reanudó a media tanda, aquí se ve
    const after = await db.prepare('UPDATE cc_wa_sends SET lease = NULL, lease_until = 0 WHERE id = ? AND lease = ? RETURNING status').bind(s.id, lease).first<{ status: WaSendStatus }>()
    if (after?.status === 'running') await enqueueWaSend(env, s.id, next)
  }
}

/** Manda lo que toque y devuelve cuándo va la siguiente tanda */
async function runBatch(env: Env, s: WaSendRow): Promise<number> {
  const db = env.DB
  const pause = (reason: string) => db.prepare("UPDATE cc_wa_sends SET status = 'paused', reason = ? WHERE id = ? AND status IN ('scheduled','running')").bind(reason.slice(0, 300), s.id).run()

  // Se revisa en cada tanda: entre una y otra pudieron pausar la campaña o desconectar el número
  const tpl = parseJson<WaSendTemplate>(s.template_json, { channel_id: '', name: '', language: '', params: [] })
  const [tenant, campaign, ch] = await Promise.all([
    new PlatformRepo(db).tenantById(s.tenant_id),
    db.prepare('SELECT * FROM cc_campaigns WHERE tenant_id = ? AND cc_id = ? AND id = ?').bind(s.tenant_id, s.cc_id, s.campaign_id).first<CampaignRow>(),
    new ChannelRepo(db, s.tenant_id).get(tpl.channel_id),
  ])
  const agent = ch ? await new TenantRepo(db, s.tenant_id).agent(ch.agent_id) : null
  if (!tenant || tenant.status === 'suspended') return await pause('La cuenta está suspendida.'), 0
  if (campaign?.status !== 'active') return await pause('La campaña no está activa. Actívala y reanuda el envío.'), 0
  if (!ch || agent?.cc_id !== s.cc_id) return await pause('El número de WhatsApp del envío ya no está conectado a este Contact Center.'), 0

  if (s.status === 'scheduled') await start(db, s)
  // Lo que quedó a medias en una tanda que se cortó: no se sabe si salió, así que no se repite
  await db.batch([
    db.prepare("UPDATE cc_contacts SET last_code = 'envio_sin_confirmar' WHERE id IN (SELECT contact_id FROM cc_wa_send_items WHERE send_id = ? AND status = 'sending')").bind(s.id),
    db.prepare("UPDATE cc_wa_send_items SET status = 'unconfirmed', error = 'El envío se interrumpió antes de confirmar.' WHERE send_id = ? AND status = 'sending'").bind(s.id),
  ])

  const due = (
    await db
      .prepare(
        `SELECT c.*, i.tries FROM cc_wa_send_items i JOIN cc_contacts c ON c.id = i.contact_id AND c.tenant_id = i.tenant_id
          WHERE i.send_id = ? AND i.status = 'pending' AND i.next_at <= ? ORDER BY i.next_at LIMIT ?`,
      )
      .bind(s.id, Date.now(), TANDA)
      .all<Item>()
  ).results
  const excluded = await excludedKeys(db, s, due)

  let streak = 0
  let cooldown = false
  for (let i = 0; i < due.length; i += PARALLEL) {
    if (i && (await db.prepare('SELECT status FROM cc_wa_sends WHERE id = ?').bind(s.id).first<{ status: WaSendStatus }>())?.status !== 'running') return 0
    const results = await Promise.all(due.slice(i, i + PARALLEL).map((ct) => sendOne(env, s, tpl, ch, agent!.id, ct, excluded.has(phoneKey(ct.phone)))))
    for (const r of results) {
      if (r.kind === 'sent') streak = 0
      else if (r.kind === 'fail') streak++
      else if (r.kind === 'retry' && r.slow) cooldown = true
    }
    const stop = results.find((r) => r.kind === 'pause')
    if (stop) return await pause(stop.error!), 0
    if (streak >= MAX_STREAK) return await pause(`Se pausó solo: los últimos ${streak} mensajes fueron rechazados. ${results.filter((r) => r.kind === 'fail').pop()?.error ?? ''}`.trim()), 0
    if (cooldown) break
  }

  // Los contactos que borraron de la lista a medio envío ya no se pueden mandar
  await db.prepare("UPDATE cc_wa_send_items SET status = 'skipped' WHERE send_id = ? AND status = 'pending' AND NOT EXISTS (SELECT 1 FROM cc_contacts c WHERE c.id = contact_id)").bind(s.id).run()
  const left = await db.prepare("SELECT COUNT(*) AS n, MIN(next_at) AS at FROM cc_wa_send_items WHERE send_id = ? AND status = 'pending'").bind(s.id).first<{ n: number; at: number | null }>()
  if (!left?.n) {
    await db.prepare("UPDATE cc_wa_sends SET status = 'done', finished_at = ? WHERE id = ? AND status = 'running'").bind(Date.now(), s.id).run()
    return 0
  }
  return Math.max(Date.now() + (cooldown ? COOLDOWN_MS : 0), left.at ?? 0)
}

/** Aparta a quién le toca: los pendientes en este momento, uno por teléfono y sin los excluidos */
async function start(db: D1Database, s: WaSendRow) {
  const now = Date.now()
  await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO cc_wa_send_items (send_id, contact_id, tenant_id, status, next_at)
         SELECT ?1, id, tenant_id, CASE WHEN phone_key IN (SELECT substr(phone, -10) FROM cc_exclusions WHERE tenant_id = ?2 AND cc_id = ?3) THEN 'excluded' WHEN rn > 1 THEN 'duplicate' ELSE 'pending' END, ?4
           FROM (SELECT id, tenant_id, created_at, substr(phone, -10) AS phone_key, ROW_NUMBER() OVER (PARTITION BY substr(phone, -10) ORDER BY created_at, id) AS rn
                   FROM cc_contacts WHERE tenant_id = ?2 AND campaign_id = ?5 AND status = 'pending' AND attempts = 0 AND phone IS NOT NULL AND (?6 IS NULL OR list_id = ?6))
          WHERE EXISTS (SELECT 1 FROM cc_wa_sends WHERE id = ?1 AND status = 'scheduled') ORDER BY created_at, id`,
      )
      .bind(s.id, s.tenant_id, s.cc_id, now, s.campaign_id, s.list_id),
    db.prepare("UPDATE cc_contacts SET status = 'excluded', last_code = 'excluido' WHERE tenant_id = ? AND id IN (SELECT contact_id FROM cc_wa_send_items WHERE send_id = ? AND status = 'excluded')").bind(s.tenant_id, s.id),
    db.prepare("UPDATE cc_contacts SET status = 'excluded', last_code = 'duplicado' WHERE tenant_id = ? AND id IN (SELECT contact_id FROM cc_wa_send_items WHERE send_id = ? AND status = 'duplicate')").bind(s.tenant_id, s.id),
    db.prepare("UPDATE cc_wa_sends SET status = 'running', started_at = ?1, total = (SELECT COUNT(*) FROM cc_wa_send_items WHERE send_id = ?2) WHERE id = ?2 AND status = 'scheduled'").bind(now, s.id),
  ])
}

/** De esta tanda, los que se agregaron a la lista de exclusión después de empezar */
async function excludedKeys(db: D1Database, s: WaSendRow, due: Item[]): Promise<Set<string>> {
  const keys = [...new Set(due.map((c) => phoneKey(c.phone)))]
  if (!keys.length) return new Set()
  const r = await db.prepare(`SELECT substr(phone, -10) AS k FROM cc_exclusions WHERE tenant_id = ? AND cc_id = ? AND substr(phone, -10) IN (${keys.map(() => '?').join(',')})`).bind(s.tenant_id, s.cc_id, ...keys).all<{ k: string }>()
  return new Set(r.results.map((x) => x.k))
}

type Result = { kind: 'sent' | 'retry' | 'pause' | 'fail' | 'unknown' | 'skipped'; error?: string; slow?: boolean }

async function sendOne(env: Env, s: WaSendRow, tpl: WaSendTemplate, channel: NonNullable<Awaited<ReturnType<ChannelRepo['get']>>>, agentId: string, ct: Item, excluded: boolean): Promise<Result> {
  const db = env.DB
  const now = Date.now()
  const item = (sets: string, ...vals: unknown[]) => db.prepare(`UPDATE cc_wa_send_items SET ${sets}, updated_at = ? WHERE send_id = ? AND contact_id = ?`).bind(...vals, Date.now(), s.id, ct.id)
  const contact = (sets: string, ...vals: unknown[]) => db.prepare(`UPDATE cc_contacts SET ${sets} WHERE tenant_id = ? AND id = ?`).bind(...vals, s.tenant_id, ct.id)
  if (excluded) {
    await db.batch([item("status = 'excluded'"), contact("status = 'excluded', last_code = 'excluido'")])
    return { kind: 'skipped' }
  }
  // Se aparta antes de enviar. Si ya no está pendiente (lo tomó el marcador u otro envío), no se le manda
  const [, took] = await db.batch([
    item("status = 'sending', tries = tries + 1"),
    db.prepare("UPDATE cc_contacts SET status = 'done', attempts = attempts + 1, last_at = ?, last_code = 'plantilla_enviada' WHERE tenant_id = ? AND id = ? AND status = 'pending' AND attempts = 0").bind(now, s.tenant_id, ct.id),
  ])
  if (!took!.meta.changes) {
    await item("status = 'skipped'").run()
    return { kind: 'skipped' }
  }
  try {
    const convId = await sendCampaignTemplate(env, s.tenant_id, {
      campaignId: s.campaign_id, channel, agentId, phone: ct.phone!, name: ct.name, template: { name: tpl.name, language: tpl.language }, params: waParams(ct, tpl.params), authorId: s.created_by,
      // Antes de enviar: el aviso de «entregado» puede llegar antes de que terminemos aquí
      onMessage: async (id) => void (await item('message_id = ?', id).run()),
    })
    if (!convId) throw new Error('No se pudo abrir la conversación.')
    await db.batch([item("status = 'sent', error = NULL"), contact('conversation_id = ?', convId)])
    return { kind: 'sent' }
  } catch (e) {
    const error = (e instanceof WaError ? e.message : 'Falló el envío a este contacto.').slice(0, 300)
    let kind = classifyWaError(e)
    if (kind === 'retry' && ct.tries >= RETRY_MIN.length) kind = 'fail'
    if (kind === 'unknown') {
      if (!(e instanceof WaError)) console.error('wa_send', e)
      await db.batch([item("status = 'unconfirmed', error = ?", error), contact("last_code = 'envio_sin_confirmar'")])
    } else if (kind === 'fail') {
      await db.batch([item("status = 'failed', error = ?", error), contact("status = 'failed', last_code = 'envio_fallido'")])
    } else {
      // Regresa a la fila; una pausa no gasta intento
      const wait = kind === 'retry' ? RETRY_MIN[ct.tries]! * 60_000 : 0
      await db.batch([item("status = 'pending', error = ?, tries = ?, next_at = ?", error, kind === 'retry' ? ct.tries + 1 : ct.tries, Date.now() + wait), contact("status = 'pending', attempts = 0, last_code = NULL")])
    }
    return { kind, error, slow: e instanceof WaError && (e.upstream === 429 || (e.code != null && RETRY_CODES.has(e.code))) }
  }
}

/** Aviso del proveedor sobre un mensaje: entregado, leído o rechazado por Meta después de aceptarlo */
export async function waSendDelivery(db: D1Database, tenantId: string, messageId: string, status: Delivery, error?: string | null) {
  // Los avisos llegan desordenados: «leído» no regresa a «entregado»
  const from = { sent: "delivery IS NULL", delivered: "COALESCE(delivery, 'sent') IN ('sent','failed')", read: "COALESCE(delivery, 'sent') <> 'read'", failed: "COALESCE(delivery, 'sent') = 'sent'" }[status]
  await db.prepare(`UPDATE cc_wa_send_items SET delivery = ?, error = ? WHERE tenant_id = ? AND message_id = ? AND ${from}`).bind(status, status === 'failed' ? `Meta no lo entregó${error ? `: ${error}` : ''}`.slice(0, 300) : null, tenantId, messageId).run()
}
