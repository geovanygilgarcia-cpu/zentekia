/*
  Webhooks de Twilio (públicos, sin sesión; cada petición se valida con X-Twilio-Signature y TWILIO_AUTH_TOKEN).

    POST /v1/tel/twilio/voice/:callId           contestaron: TwiML (conferencia en silencio, o mensaje y colgar)
    POST /v1/tel/twilio/status/:callId          timbrando / terminó (busy, no-answer, failed, completed)
    POST /v1/tel/twilio/amd/:callId             veredicto asíncrono de buzón (AnsweredBy)
    POST /v1/tel/twilio/recording/:callId       grabación lista
    POST /v1/tel/twilio/client                  Voice URL de la TwiML App del softphone (no se usa para marcar)
    POST /v1/tel/twilio/inbound/:tenantId/:ccId llamada entrante al número (o dominio SIP) del Contact Center
    POST /v1/tel/twilio/inbound-status          terminó una entrante («Call status changes» del número)
    POST /v1/tel/twilio/ivr/:callId             lo que marcó (Digits; vacío = nada) o terminó de grabar su mensaje
    POST /v1/tel/twilio/mailbox/:callId         sale de la cola al buzón de voz: esperó de más
    POST /v1/tel/twilio/hold/:callId            qué se oye en la cola de espera
    POST /v1/tel/twilio/conf/:callId            alguien salió de la sala o se cerró

  Lo pesado (conectar al asesor, abandonar, siguiente ciclo) corre después de contestar (ctx.waitUntil) para que
  Twilio reciba su TwiML de inmediato.
*/
import type { Env } from '../env'
import { json } from '../lib/http'
import { campaignConfig, type CampaignConfig } from '../lib/cc-campaign'
import { CcOpsRepo } from '../db/cc-ops-repo'
import { NumbersRepo } from '../db/numbers-repo'
import { Dialer, hookUrls, publicBase, type CallRow } from '../telephony/dialer'
import { validTwilioSignature, roomOf } from '../telephony/twilio'
import { IvrEngine, partyNumber } from '../telephony/ivr'
import { registerRecording, storeRecording } from '../telephony/recordings'
import { emptyResponse, holdLoop, messageAndHangup, renderSteps, sayOnly, waitInConference } from '../telephony/twiml'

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

  if (rest === 'inbound-status') {
    const c = params.CallSid ? await env.DB.prepare("SELECT * FROM cc_calls WHERE provider_sid = ? AND direction = 'in'").bind(params.CallSid).first<CallRow>() : null
    if (c && ['completed', 'busy', 'no-answer', 'failed', 'canceled'].includes(params.CallStatus ?? '')) await new Dialer(env, c.tenant_id, url.origin).onEnded(c, 'completed', null)
    return json({ ok: true })
  }

  const mm = rest.match(/^(voice|status|amd|recording|ivr|hold|conf|mailbox)\/([0-9a-f-]{36})$/)
  if (!mm) return json({ error: { code: 'not_found', message: 'No encontrado.' } }, 404)
  const call = await env.DB.prepare('SELECT * FROM cc_calls WHERE id = ?').bind(mm[2]!).first<CallRow>()
  if (!call) return ['voice', 'ivr', 'hold', 'mailbox'].includes(mm[1]!) ? xml(messageAndHangup('')) : json({ ok: true })
  // El SID que manda Twilio debe ser el de esta llamada (o el del tramo del asesor)
  if (params.CallSid && call.provider_sid && params.CallSid !== call.provider_sid && params.CallSid !== call.agent_leg_sid && mm[1] !== 'recording' && mm[1] !== 'conf') return json({ error: { code: 'sid', message: 'La llamada no coincide.' } }, 403)

  const d = new Dialer(env, call.tenant_id, url.origin)
  d.defer = (p) => ctx.waitUntil(p)
  const campaign = call.campaign_id ? await new CcOpsRepo(env.DB, call.tenant_id).campaign(null, call.campaign_id) : null
  const cfg = campaign ? campaignConfig(campaign) : null
  const later = (fn: () => Promise<unknown>) => ctx.waitUntil(fn().catch((e) => console.error('tel_webhook', e)))
  const nextTick = () => campaign && later(() => d.tick(campaign))

  switch (mm[1]) {
    case 'ivr': {
      // <Record> avisa aquí al terminar, también si colgó (Digits = hangup)
      const rec = params.RecordingUrl || params.RecordingSid ? { duration_sec: params.RecordingDuration ? Number(params.RecordingDuration) : null } : null
      const r = await new IvrEngine(d).key(call, params.Digits === 'hangup' ? null : params.Digits || null, rec)
      if (r.queued) later(() => d.matchWaiting(r.queued!, campaignConfig(r.queued)))
      return xml(renderSteps(r.steps, await ivrTargets(d, call.id)))
    }
    case 'mailbox':
      return xml(renderSteps((await new IvrEngine(d).offer(call)).steps, await ivrTargets(d, call.id)))
    case 'hold': {
      const r = await new IvrEngine(d).hold(call)
      if (r.tick) later(() => d.matchWaiting(r.tick!, campaignConfig(r.tick)))
      return xml(holdLoop(r.steps, ivrUrls(env, url.origin, call.id).hold, env.TWILIO_VOICE))
    }
    case 'conf': {
      // Colgó el cliente, o se cerró la sala porque colgó el asesor
      const ev = params.StatusCallbackEvent ?? ''
      // Salió de la espera hacia el buzón: la llamada sigue
      if (call.status === 'mailbox') return json({ ok: true })
      if (ev === 'conference-end' || (ev === 'participant-leave' && params.CallSid === call.provider_sid)) {
        await d.onEnded(call, 'completed', cfg)
        nextTick()
      }
      return json({ ok: true })
    }
    case 'voice': {
      if (call.ended_at) return xml(messageAndHangup(''))
      // Campaña automática sin detección de buzón: mensaje directo
      if (call.kind === 'auto' && !cfg?.dialer.amd) {
        later(() => d.finish(call, 'delivered', 'delivered'))
        return xml(messageAndHangup(cfg?.dialer.auto_message ?? '', env.TWILIO_VOICE))
      }
      later(() => d.onAnswered(call, params.AnsweredBy ?? null, cfg))
      return xml(waitInConference({ room: roomOf(call.id), ...recordOpts(d, call.id, cfg) }))
    }
    case 'status': {
      const st = params.CallStatus ?? ''
      if (st === 'ringing' && call.status === 'queued') await env.DB.prepare("UPDATE cc_calls SET status = 'ringing' WHERE id = ? AND status = 'queued'").bind(call.id).run()
      if (['completed', 'busy', 'no-answer', 'failed', 'canceled'].includes(st)) {
        await d.onEnded(call, st, cfg, /^[1-6]\d\d$/.test(params.SipResponseCode ?? '') ? Number(params.SipResponseCode) : null)
        nextTick()
      }
      return json({ ok: true })
    }
    case 'amd': {
      if (params.AnsweredBy) later(async () => (await d.onAmd(call, params.AnsweredBy!, cfg), campaign && (await d.tick(campaign, { force: true }))))
      return json({ ok: true })
    }
    case 'recording': {
      const rec = await registerRecording(env, call, params)
      if (rec) later(() => storeRecording(env, rec))
      return json({ ok: true })
    }
  }
  return json({ ok: true })
}

/** URLs de los webhooks del IVR para una llamada */
const ivrUrls = (env: Env, origin: string, id: string) => {
  const b = `${publicBase(env, origin)}/v1/tel/twilio`
  return { room: roomOf(id), key: `${b}/ivr/${id}`, hold: `${b}/hold/${id}`, conf: `${b}/conf/${id}`, voice: env.TWILIO_VOICE }
}

/** ¿Se graba? Va en la entrada del cliente y en la del asesor: la sala toma los ajustes de quien la abre */
const recordOpts = (d: Dialer, id: string, cfg: CampaignConfig | null) => ({ record: Boolean(cfg?.dialer.record), recordingCallback: hookUrls(d.env, d.origin, id).recording })

/** URLs del IVR + grabación, según la campaña que acaba de elegir quien llama */
async function ivrTargets(d: Dialer, id: string) {
  const c = await d.call(id)
  const camp = c?.campaign_id ? await d.ops.campaign(null, c.campaign_id) : null
  const r = recordOpts(d, id, camp ? campaignConfig(camp) : null)
  return { ...ivrUrls(d.env, d.origin, id), record: r.record ? r.recordingCallback : null, voicemail: r.recordingCallback }
}

/**
 * Entrante. Con un IVR activo para el número: saludo, menú y cola. Sin IVR: al asesor libre (conectado al marcador
 * de cualquier campaña del Contact Center) o mensaje de ocupado.
 */
async function handleInbound(env: Env, url: URL, ctx: ExecutionContext, tenantId: string, ccId: string, params: Record<string, string>) {
  const cc = await env.DB.prepare("SELECT id FROM contact_centers WHERE tenant_id = ? AND id = ? AND status = 'active'").bind(tenantId, ccId).first()
  if (!cc) return xml(sayOnly('Este número no está disponible.', env.TWILIO_VOICE))
  const d = new Dialer(env, tenantId, url.origin)
  d.defer = (p) => ctx.waitUntil(p)
  const did = partyNumber(params.To)
  const from = partyNumber(params.From)
  // Por troncal SIP el número marcado no es de Twilio y no sirve como identificador de salida: se usa el de la cuenta
  const callerId = /^sips?:/i.test(params.To ?? '') ? null : (params.To ?? null)

  const engine = new IvrEngine(d)
  // El número tiene un solo destino: una campaña o un IVR. Sin destino, el IVR que atiende «todos los demás»
  const num = await new NumbersRepo(env.DB, tenantId, ccId).byDid(did)
  const direct = num?.dest_type === 'campaign' ? await d.ops.campaign(ccId, num.dest_id!) : null
  if (direct && direct.status !== 'active') return xml(sayOnly('Este número no está disponible por el momento.', env.TWILIO_VOICE))
  const ivr = direct ? null : await engine.forNumber(ccId, did)
  if (ivr || direct) {
    // Reintento de Twilio con la misma llamada: sigue donde iba, sin duplicarla
    const dup = params.CallSid ? await env.DB.prepare("SELECT * FROM cc_calls WHERE tenant_id = ? AND provider_sid = ? AND direction = 'in'").bind(tenantId, params.CallSid).first<CallRow>() : null
    if (dup) return xml(renderSteps((await engine.key(dup, null)).steps, await ivrTargets(d, dup.id)))
    const base = { provider: 'twilio', sid: params.CallSid ?? null, from, did, callerId }
    const r = direct ? await engine.direct({ campaign: direct, ...base }) : await engine.start({ ivr: ivr!, ...base })
    if (r.queued) ctx.waitUntil(d.matchWaiting(r.queued, campaignConfig(r.queued)).catch((e) => console.error('inbound_direct', e)))
    return xml(renderSteps(r.steps, await ivrTargets(d, r.call.id)))
  }

  const camps = await d.ops.campaigns(ccId)
  let agent: string | null = null
  let cfg: CampaignConfig | null = null
  for (const c of camps.filter((x) => x.status === 'active')) {
    agent = (await d.freeAgents(c.id))[0] ?? null
    if (agent) {
      // Sin IVR la llamada no es de una campaña: se graba según la campaña donde está conectado el asesor
      cfg = campaignConfig(c)
      break
    }
  }
  const id = crypto.randomUUID()
  const t = Date.now()
  await env.DB.prepare(
    `INSERT INTO cc_calls (id, tenant_id, cc_id, direction, kind, provider, provider_sid, from_num, to_num, did, status, answered_at, created_at) VALUES (?, ?, ?, 'in', 'inbound', 'twilio', ?, ?, ?, ?, 'waiting', ?, ?)`,
  )
    .bind(id, tenantId, ccId, params.CallSid ?? null, callerId, from ?? 'privado', did, t, t)
    .run()
  const call = (await d.call(id))!
  if (!agent) {
    await d.finish({ ...call, abandoned: 1 }, 'abandoned', null)
    await env.DB.prepare('UPDATE cc_calls SET abandoned = 1 WHERE id = ?').bind(id).run()
    return xml(sayOnly('Gracias por llamar. En este momento todos nuestros asesores están ocupados. Por favor intente más tarde.', env.TWILIO_VOICE))
  }
  ctx.waitUntil(d.bridge(call, agent, cfg).catch((e) => console.error('inbound_bridge', e)))
  return xml(waitInConference({ room: roomOf(id), ...recordOpts(d, id, cfg) }))
}
