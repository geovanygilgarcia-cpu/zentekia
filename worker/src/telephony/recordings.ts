/*
  Grabaciones de llamadas (v20).

  Recorrido: Twilio avisa que terminó (webhook /recording/:callId) → se registra en cc_recordings → se copia a R2
  (binding RECORDINGS) → se borra de Twilio para no pagar almacenamiento. Si algo falla, el cron lo reintenta; el
  original nunca se borra antes de tener la copia registrada. Sin R2 el audio se queda en Twilio y se escucha desde ahí.

  Estados
    remote    el audio está en Twilio
    stored    el audio está en R2 (twilio_deleted_at vacío = falta borrar el original)
    deleting  se pidió borrar: ya no se puede escuchar; el cron termina si el proveedor no respondió
    deleted   sin audio; el renglón queda para que el historial diga qué pasó

  Conservación: ccSettings.recording_days de cada Contact Center (90 días por defecto), desde que se grabó.
*/
import type { Env } from '../env'
import { ccSettings } from '../lib/cc-perms'
import { twilioMedia } from './twilio'
import type { CallRow } from './dialer'

const DAY = 86_400_000
/** Después de esto ya no se intenta copiar (el audio ya no existe en el proveedor) */
const MAX_COPY_ATTEMPTS = 30

export interface RecordingRow {
  id: string
  tenant_id: string
  cc_id: string
  call_id: string
  provider_sid: string
  status: 'remote' | 'stored' | 'deleting' | 'deleted'
  r2_key: string | null
  bytes: number | null
  duration_sec: number | null
  attempts: number
  next_try_at: number
  twilio_deleted_at: number | null
  created_at: number
  deleted_at: number | null
  deleted_by: string | null
}

export const RECORDING_SID = /^RE[0-9a-f]{32}$/i

const get = (env: Env, id: string) => env.DB.prepare('SELECT * FROM cc_recordings WHERE id = ?').bind(id).first<RecordingRow>()

/** Aviso de Twilio. Repetido (reintento del webhook) devuelve el mismo renglón. */
export async function registerRecording(env: Env, call: CallRow, params: Record<string, string>): Promise<RecordingRow | null> {
  const sid = params.RecordingSid || params.RecordingUrl?.split('/').pop() || ''
  if (!RECORDING_SID.test(sid) || (params.RecordingStatus ?? 'completed') !== 'completed') return null
  const sec = Number(params.RecordingDuration)
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO cc_recordings (id, tenant_id, cc_id, call_id, provider_sid, status, duration_sec, created_at) VALUES (?, ?, ?, ?, ?, 'remote', ?, ?)
       ON CONFLICT(provider_sid) DO NOTHING`,
    ).bind(crypto.randomUUID(), call.tenant_id, call.cc_id, call.id, sid, Number.isFinite(sec) && sec >= 0 ? Math.round(sec) : null, Date.now()),
    env.DB.prepare('UPDATE cc_calls SET recording_url = ? WHERE id = ?').bind((params.RecordingUrl || sid).slice(0, 500), call.id),
  ])
  return env.DB.prepare('SELECT * FROM cc_recordings WHERE provider_sid = ?').bind(sid).first<RecordingRow>()
}

/** Copia a R2 y borra el original. Repetirlo no hace daño. */
export async function storeRecording(env: Env, r: RecordingRow): Promise<void> {
  if (!env.RECORDINGS) return
  if (r.status === 'remote') {
    try {
      const res = await twilioMedia(env, r.provider_sid)
      if (!res.ok) throw new Error(`Twilio ${res.status}`)
      const body = await res.arrayBuffer()
      if (!body.byteLength) throw new Error('audio vacío')
      const key = `grabaciones/${r.tenant_id}/${r.cc_id}/${new Date(r.created_at).toISOString().slice(0, 7)}/${r.id}.mp3`
      await env.RECORDINGS.put(key, body, { httpMetadata: { contentType: 'audio/mpeg' } })
      const u = await env.DB.prepare("UPDATE cc_recordings SET status = 'stored', r2_key = ?, bytes = ? WHERE id = ? AND status = 'remote'").bind(key, body.byteLength, r.id).run()
      if (!u.meta.changes) {
        // Otra copia ganó (misma clave: no pasa nada) o la borraron mientras se copiaba
        const now = await get(env, r.id)
        if (now?.status !== 'stored') return void (await env.RECORDINGS.delete(key))
      }
    } catch (e) {
      console.error(JSON.stringify({ level: 'error', msg: 'recording_copy', id: r.id, error: e instanceof Error ? e.message : String(e) }))
      const wait = Math.min(6 * 3600_000, 60_000 * 2 ** Math.min(r.attempts, 10))
      await env.DB.prepare("UPDATE cc_recordings SET attempts = attempts + 1, next_try_at = ? WHERE id = ? AND status = 'remote'").bind(Date.now() + wait, r.id).run()
      return
    }
  }
  if (await deleteAtTwilio(env, r)) await env.DB.prepare('UPDATE cc_recordings SET twilio_deleted_at = ? WHERE id = ?').bind(Date.now(), r.id).run()
}

/** true = en Twilio ya no está */
async function deleteAtTwilio(env: Env, r: RecordingRow): Promise<boolean> {
  if (r.twilio_deleted_at) return true
  try {
    const res = await twilioMedia(env, r.provider_sid, { method: 'DELETE' })
    if (res.ok || res.status === 404) return true
    throw new Error(`Twilio ${res.status}`)
  } catch (e) {
    console.error(JSON.stringify({ level: 'error', msg: 'recording_delete', id: r.id, error: e instanceof Error ? e.message : String(e) }))
    return false
  }
}

/** Borra el audio (de R2 y de Twilio). by = quién lo pidió; null = venció su plazo. */
export async function removeRecording(env: Env, r: RecordingRow, by: string | null): Promise<void> {
  if (r.status === 'deleted') return
  // Primero se cierra el acceso; si el proveedor falla, el cron termina después
  await env.DB.batch([
    env.DB.prepare("UPDATE cc_recordings SET status = 'deleting', deleted_at = COALESCE(deleted_at, ?), deleted_by = COALESCE(deleted_by, ?) WHERE id = ? AND status <> 'deleted'").bind(Date.now(), by, r.id),
    env.DB.prepare("UPDATE cc_calls SET recording_url = NULL WHERE id = ? AND NOT EXISTS (SELECT 1 FROM cc_recordings x WHERE x.call_id = cc_calls.id AND x.status IN ('remote','stored'))").bind(r.call_id),
  ])
  const now = await get(env, r.id)
  if (!now) return
  if (now.r2_key) {
    if (!env.RECORDINGS) return
    await env.RECORDINGS.delete(now.r2_key)
  }
  if (await deleteAtTwilio(env, now)) await env.DB.prepare("UPDATE cc_recordings SET status = 'deleted', r2_key = NULL, twilio_deleted_at = COALESCE(twilio_deleted_at, ?) WHERE id = ?").bind(Date.now(), r.id).run()
}

/** Cron: vence las que pasaron su plazo, termina borrados a medias y reintenta copias */
export async function sweepRecordings(env: Env, budgetMs = 20_000): Promise<void> {
  const start = Date.now()
  const late = () => Date.now() - start > budgetMs
  const rows = async (sql: string, ...v: unknown[]) => (await env.DB.prepare(sql).bind(...v).all<RecordingRow>()).results
  const safe = async (list: RecordingRow[], fn: (r: RecordingRow) => Promise<void>) => {
    for (const r of list) {
      if (late()) return
      await fn(r).catch((e) => console.error('recording_sweep', r.id, e))
    }
  }
  const ccs = await env.DB.prepare("SELECT r.cc_id, c.settings_json FROM (SELECT DISTINCT cc_id FROM cc_recordings WHERE status IN ('remote','stored')) r LEFT JOIN contact_centers c ON c.id = r.cc_id").all<{ cc_id: string; settings_json: string | null }>()
  for (const c of ccs.results) {
    const cutoff = Date.now() - ccSettings(c).recording_days * DAY
    await safe(await rows("SELECT * FROM cc_recordings WHERE cc_id = ? AND status IN ('remote','stored') AND created_at < ? ORDER BY created_at LIMIT 100", c.cc_id, cutoff), (r) => removeRecording(env, r, null))
  }
  await safe(await rows("SELECT * FROM cc_recordings WHERE status = 'deleting' ORDER BY deleted_at LIMIT 50"), (r) => removeRecording(env, r, r.deleted_by))
  if (!env.RECORDINGS) return
  // Los 2 min de gracia evitan pisar la copia que ya lanzó el webhook
  await safe(await rows("SELECT * FROM cc_recordings WHERE status = 'remote' AND created_at < ? AND next_try_at <= ? AND attempts < ? ORDER BY next_try_at, created_at LIMIT 25", Date.now() - 120_000, Date.now(), MAX_COPY_ATTEMPTS), (r) => storeRecording(env, r))
  await safe(await rows("SELECT * FROM cc_recordings WHERE status = 'stored' AND twilio_deleted_at IS NULL ORDER BY created_at LIMIT 25"), (r) => storeRecording(env, r))
}

/** Encabezado Range de un solo tramo (lo que piden los reproductores para adelantar); null = archivo completo */
export function parseRange(h: string | null, size: number): { offset: number; length: number } | 'bad' | null {
  const m = h?.trim().match(/^bytes=(\d*)-(\d*)$/)
  if (!m || (!m[1] && !m[2])) return null
  const offset = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]))
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1
  return offset >= size || end < offset ? 'bad' : { offset, length: end - offset + 1 }
}

/** Respuesta con el audio, desde R2 o desde Twilio si todavía no se copia. null = no disponible */
export async function recordingAudio(env: Env, r: RecordingRow, range: string | null): Promise<Response | null> {
  const base = { 'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store' }
  if (r.status === 'stored') {
    if (!env.RECORDINGS || !r.r2_key) return null
    const size = r.bytes ?? (await env.RECORDINGS.head(r.r2_key))?.size
    if (!size) return null
    const rg = parseRange(range, size)
    if (rg === 'bad') return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } })
    const o = await env.RECORDINGS.get(r.r2_key, rg ? { range: rg } : undefined)
    if (!o) return null
    return new Response(o.body, {
      status: rg ? 206 : 200,
      headers: { ...base, 'Content-Length': String(rg ? rg.length : size), ...(rg ? { 'Content-Range': `bytes ${rg.offset}-${rg.offset + rg.length - 1}/${size}` } : {}) },
    })
  }
  if (r.status !== 'remote') return null
  const res = await twilioMedia(env, r.provider_sid).catch(() => null)
  if (!res?.ok) return null
  // Twilio no documenta tramos: se lee completo (32 kbps, unos 14 MB por hora) y se corta aquí
  const buf = await res.arrayBuffer()
  const rg = parseRange(range, buf.byteLength)
  if (rg === 'bad') return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${buf.byteLength}` } })
  return new Response(rg ? buf.slice(rg.offset, rg.offset + rg.length) : buf, { status: rg ? 206 : 200, headers: { ...base, ...(rg ? { 'Content-Range': `bytes ${rg.offset}-${rg.offset + rg.length - 1}/${buf.byteLength}` } : {}) } })
}
