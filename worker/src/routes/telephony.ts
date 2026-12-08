/*
  Webhooks de Twilio (públicos, sin sesión; cada petición se valida con X-Twilio-Signature y TWILIO_AUTH_TOKEN).

    POST /v1/tel/twilio/voice/:callId           contestaron: TwiML (conferencia en silencio, o mensaje y colgar)
    POST /v1/tel/twilio/status/:callId          timbrando / terminó (busy, no-answer, failed, completed)
    POST /v1/tel/twilio/amd/:callId             veredicto asíncrono de buzón (AnsweredBy)
    POST /v1/tel/twilio/recording/:callId       grabación lista
    POST /v1/tel/twilio/client                  Voice URL de la TwiML App del softphone (no se usa para marcar)
    POST /v1/tel/twilio/inbound/:tenantId/:ccId llamada entrante al número del Contact Center

  Lo pesado (conectar al asesor, abandonar, siguiente ciclo) corre después de contestar (ctx.waitUntil) para que
  Twilio reciba su TwiML de inmediato.
*/
import type { Env } from '../env'
import { json } from '../lib/http'
import { campaignConfig } from '../lib/cc-campaign'
import { CcOpsRepo } from '../db/cc-ops-repo'
import { Dialer, publicBase, type CallRow } from '../telephony/dialer'
import { validTwilioSignature, roomOf } from '../telephony/twilio'
import { emptyResponse, messageAndHangup, sayOnly, waitInConference } from '../telephony/twiml'

const xml = (body: string, status = 200) => new Response(body, { status, headers: { 'Content-Type': 'text/xml; charset=utf-8', 'Cache-Control': 'no-store' } })

export async function telephonyWebhook(env: Env, request: Request, url: URL, ctx: ExecutionContext, path: string): Promise<Response> {
  if (request.method !== 'POST') return json({ error: { code: 'method', message: 'Solo POST.' } }, 405)
  if (!env.TWILIO_AUTH_TOKEN) return json({ error: { code: 'not_configured', message: 'La telefonía no está configurada.' } }, 503)
  const text = await request.text()
  if (text.length > 20_000) return json({ error: { code: 'too_large', message: 'Demasiado grande.' } }, 413)
  const params = Object.fromEntries(new URLSearchParams(text))
  // Twilio firma la URL exacta que llamó (la pública) + los parámetros
  const signedUrl = `${publicBase(env, url.origin)}${path}${url.search}`
  if (!(await validTwilioSignature(env.TWILIO_AUTH_TOKEN, signedUrl, params, request.headers.get('X-Twilio-Signature')))) {
    return json({ error: { code: 'signature', message: 'Firma inválida.' } }, 403)
  }
  const rest = path.slice('/v1/tel/twilio/'.length)
  if (rest === 'client') return xml(emptyResponse())

  const inbound = rest.match(/^inbound\/([0-9a-f-]{36})\/([0-9a-f-]{36})$/)
  if (inbound) return handleInbound(env, url, ctx, inbound[1]!, inbound[2]!, params)

  const mm = rest.match(/^(voice|status|amd|recording)\/([0-9a-f-]{36})$/)
  if (!mm) return json({ error: { code: 'not_found', message: 'No encontrado.' } }, 404)
  const call = await env.DB.prepare('SELECT * FROM cc_calls WHERE id = ?').bind(mm[2]!).first<CallRow>()
  if (!call) return mm[1] === 'voice' ? xml(messageAndHangup('')) : json({ ok: true })
  // El SID que manda Twilio debe ser el de esta llamada (o el del tramo del asesor)
  if (params.CallSid && call.provider_sid && params.CallSid !== call.provider_sid && params.CallSid !== call.agent_leg_sid && mm[1] !== 'recording') return json({ error: { code: 'sid', message: 'La llamada no coincide.' } }, 403)

  const d = new Dialer(env, call.tenant_id, url.origin)
  const campaign = call.campaign_id ? await new CcOpsRepo(env.DB, call.tenant_id).campaign(null, call.campaign_id) : null
  const cfg = campaign ? campaignConfig(campaign) : null
  const later = (fn: () => Promise<unknown>) => ctx.waitUntil(fn().catch((e) => console.error('tel_webhook', e)))
  const nextTick = () => campaign && later(() => d.tick(campaign))

  switch (mm[1]) {
    case 'voice': {
      if (call.ended_at) return xml(messageAndHangup(''))
      // Campaña automática sin detección de buzón: mensaje directo
      if (call.kind === 'auto' && !cfg?.dialer.amd) {
        later(() => d.finish(call, 'delivered', 'delivered'))
        return xml(messageAndHangup(cfg?.dialer.auto_message ?? '', env.TWILIO_VOICE))
      }
      later(() => d.onAnswered(call, params.AnsweredBy ?? null, cfg))
      return xml(waitInConference({ room: roomOf(call.id), record: false }))
    }
    case 'status': {
      const st = params.CallStatus ?? ''
      if (st === 'ringing' && call.status === 'queued') await env.DB.prepare("UPDATE cc_calls SET status = 'ringing' WHERE id = ? AND status = 'queued'").bind(call.id).run()
      if (['completed', 'busy', 'no-answer', 'failed', 'canceled'].includes(st)) {
        await d.onEnded(call, st, cfg)
        nextTick()
      }
      return json({ ok: true })
    }
    case 'amd': {
      if (params.AnsweredBy) later(async () => (await d.onAmd(call, params.AnsweredBy!, cfg), campaign && (await d.tick(campaign, { force: true }))))
      return json({ ok: true })
    }
    case 'recording': {
      if (params.RecordingUrl && (params.RecordingStatus ?? 'completed') === 'completed') await env.DB.prepare('UPDATE cc_calls SET recording_url = ? WHERE id = ?').bind(params.RecordingUrl.slice(0, 500), call.id).run()
      return json({ ok: true })
    }
  }
  return json({ ok: true })
}

/** Entrante: al asesor libre (conectado al marcador de cualquier campaña del Contact Center) o mensaje de ocupado */
async function handleInbound(env: Env, url: URL, ctx: ExecutionContext, tenantId: string, ccId: string, params: Record<string, string>) {
  const cc = await env.DB.prepare("SELECT id FROM contact_centers WHERE tenant_id = ? AND id = ? AND status = 'active'").bind(tenantId, ccId).first()
  if (!cc) return xml(sayOnly('Este número no está disponible.', env.TWILIO_VOICE))
  const d = new Dialer(env, tenantId, url.origin)
  const camps = await d.ops.campaigns(ccId)
  let agent: string | null = null
  for (const c of camps.filter((x) => x.status === 'active')) {
    agent = (await d.freeAgents(c.id))[0] ?? null
    if (agent) break
  }
  const id = crypto.randomUUID()
  const t = Date.now()
  await env.DB.prepare(
    `INSERT INTO cc_calls (id, tenant_id, cc_id, direction, kind, provider, provider_sid, from_num, to_num, status, answered_at, created_at) VALUES (?, ?, ?, 'in', 'inbound', 'twilio', ?, ?, ?, 'waiting', ?, ?)`,
  )
    .bind(id, tenantId, ccId, params.CallSid ?? null, params.To ?? null, params.From ?? 'desconocido', t, t)
    .run()
  const call = (await d.call(id))!
  if (!agent) {
    await d.finish({ ...call, abandoned: 1 }, 'abandoned', null)
    await env.DB.prepare('UPDATE cc_calls SET abandoned = 1 WHERE id = ?').bind(id).run()
    return xml(sayOnly('Gracias por llamar. En este momento todos nuestros asesores están ocupados. Por favor intente más tarde.', env.TWILIO_VOICE))
  }
  ctx.waitUntil(d.bridge(call, agent, null).catch((e) => console.error('inbound_bridge', e)))
  return xml(waitInConference({ room: roomOf(id), record: false }))
}
