/*
  Adaptador de Twilio (REST 2010-04-01 + Access Token para el Voice SDK del navegador). Solo usa fetch y WebCrypto.

  Variables del Worker (ver TELEFONIA.md):
    TWILIO_ACCOUNT_SID      AC…  (variable)
    TWILIO_AUTH_TOKEN       secreto: firma los webhooks y autentica la REST
    TWILIO_API_KEY_SID      SK…  (variable) llave para los tokens del softphone
    TWILIO_API_KEY_SECRET   secreto de esa llave
    TWILIO_TWIML_APP_SID    AP…  TwiML App del softphone (su Voice URL = /v1/tel/twilio/client)
    TWILIO_CALLER_ID        número de salida por defecto (+52…), comprado o verificado en Twilio
    TWILIO_VOICE            voz de <Say> (por defecto Polly.Mia, español de México)

  Flujo de una llamada del marcador:
    1. placeCall → POST /Calls.json con AMD asíncrono (MachineDetection=DetectMessageEnd) y callbacks de estado.
    2. Al contestar, Twilio pide /voice/:id → el cliente entra a la conferencia «cc-<id>» (en silencio).
    3. AMD avisa a /amd/:id si es persona o máquina. Persona → connectAgent (participante client:<asesor>).
       Máquina → mensaje de buzón o colgar.
    4. Sin asesor en abandon_wait_sec → playAndHangup con el mensaje de abandono.
*/
import type { Env } from '../env'
import type { CallRef, MonitorMode, PlaceCallInput, TelephonyProvider } from './provider'
import { messageAndHangup } from './twiml'

export const twilioReady = (env: Env) => Boolean(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN)

export class TwilioError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message)
  }
}

/** Webhooks de voz de un número. Con trunk_sid o voice_application_sid, Twilio no usa voice_url */
export interface NumberWebhooks {
  voice_url?: string | null
  voice_method?: string | null
  status_callback?: string | null
  voice_application_sid?: string | null
  trunk_sid?: string | null
}

export const roomOf = (callId: string) => `cc-${callId}`

export class TwilioProvider implements TelephonyProvider {
  readonly name = 'twilio' as const
  readonly live = true
  private base: string
  constructor(private env: Env) {
    this.base = `${env.TWILIO_API_BASE || 'https://api.twilio.com'}/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}`
  }

  private async req(path: string, form: Record<string, string | string[] | undefined>): Promise<Record<string, unknown>> {
    const body = new URLSearchParams()
    for (const [k, v] of Object.entries(form)) {
      if (v == null) continue
      for (const x of Array.isArray(v) ? v : [v]) body.append(k, x)
    }
    const r = await fetch(`${this.base}${path}`, {
      method: 'POST',
      headers: { Authorization: `Basic ${btoa(`${this.env.TWILIO_ACCOUNT_SID}:${this.env.TWILIO_AUTH_TOKEN}`)}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    })
    const data = (await r.json().catch(() => ({}))) as Record<string, unknown>
    if (!r.ok) throw new TwilioError(r.status, `Twilio ${r.status}: ${String(data.message ?? 'error')}`)
    return data
  }

  /** ¿Qué es ese número en la cuenta? Solo consulta: aquí nunca se compra ni se cambia nada */
  async lookupNumber(number: string): Promise<'twilio' | 'verified' | null> {
    const has = async (list: 'IncomingPhoneNumbers' | 'OutgoingCallerIds') => {
      const r = await fetch(`${this.base}/${list}.json?PhoneNumber=${encodeURIComponent(number)}`, { headers: { Authorization: `Basic ${btoa(`${this.env.TWILIO_ACCOUNT_SID}:${this.env.TWILIO_AUTH_TOKEN}`)}` } })
      const d = (await r.json().catch(() => ({}))) as Record<string, unknown>
      if (!r.ok) throw new TwilioError(r.status, `Twilio ${r.status}: ${String(d.message ?? 'error')}`)
      const rows = (d.incoming_phone_numbers ?? d.outgoing_caller_ids) as Array<{ phone_number?: string }> | undefined
      return (rows ?? []).some((x) => x.phone_number === number)
    }
    return (await has('IncomingPhoneNumbers')) ? 'twilio' : (await has('OutgoingCallerIds')) ? 'verified' : null
  }

  /** A dónde manda Twilio las llamadas de ese número (solo consulta). null = no está en la cuenta */
  async inboundConfig(number: string): Promise<NumberWebhooks | null> {
    const r = await fetch(`${this.base}/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(number)}`, {
      headers: { Authorization: `Basic ${btoa(`${this.env.TWILIO_ACCOUNT_SID}:${this.env.TWILIO_AUTH_TOKEN}`)}` },
      signal: AbortSignal.timeout(6000),
    })
    const d = (await r.json().catch(() => ({}))) as { message?: string; incoming_phone_numbers?: Array<NumberWebhooks & { phone_number?: string }> }
    if (!r.ok) throw new TwilioError(r.status, `Twilio ${r.status}: ${d.message ?? 'error'}`)
    return d.incoming_phone_numbers?.find((x) => x.phone_number === number) ?? null
  }

  async placeCall(i: PlaceCallInput) {
    const d = await this.req('/Calls.json', {
      To: i.to,
      From: i.from,
      Url: i.urls.answer,
      Method: 'POST',
      StatusCallback: i.urls.status,
      StatusCallbackMethod: 'POST',
      StatusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed'],
      Timeout: String(Math.max(5, Math.min(120, i.ringSec))),
      ...(i.amd ? { MachineDetection: 'DetectMessageEnd', AsyncAmd: 'true', AsyncAmdStatusCallback: i.urls.amd, AsyncAmdStatusCallbackMethod: 'POST', MachineDetectionTimeout: '30' } : {}),
    })
    return { sid: String(d.sid) }
  }

  async connectAgent(call: CallRef, agentIdentity: string, o: { record: boolean; recordingCallback?: string }) {
    const d = await this.req(`/Conferences/${encodeURIComponent(roomOf(call.id))}/Participants.json`, {
      From: call.from_num ?? this.env.TWILIO_CALLER_ID ?? 'client:zentekia',
      To: `client:${agentIdentity}`,
      Label: 'agent',
      StartConferenceOnEnter: 'true',
      EndConferenceOnExit: 'true',
      Beep: 'false',
      Timeout: '15',
      ...(o.record ? { ConferenceRecord: 'record-from-start', ConferenceRecordingStatusCallback: o.recordingCallback } : {}),
    })
    return { legSid: d.call_sid ? String(d.call_sid) : null }
  }

  async monitor(call: CallRef, supervisorIdentity: string, mode: MonitorMode) {
    const coach = mode === 'whisper' && call.agent_leg_sid
    const d = await this.req(`/Conferences/${encodeURIComponent(roomOf(call.id))}/Participants.json`, {
      From: call.from_num ?? this.env.TWILIO_CALLER_ID ?? 'client:zentekia',
      To: `client:${supervisorIdentity}`,
      Label: `supervisor-${mode}`,
      Muted: mode === 'listen' ? 'true' : 'false',
      ...(coach ? { Coaching: 'true', CallSidToCoach: call.agent_leg_sid! } : {}),
      StartConferenceOnEnter: 'false',
      EndConferenceOnExit: 'false',
      Beep: 'false',
    })
    return { legSid: d.call_sid ? String(d.call_sid) : null }
  }

  async playAndHangup(sid: string, message: string) {
    await this.req(`/Calls/${sid}.json`, { Twiml: messageAndHangup(message, this.env.TWILIO_VOICE) })
  }

  async redirect(sid: string, url: string) {
    await this.req(`/Calls/${sid}.json`, { Url: url, Method: 'POST' })
  }

  /** Números comprados en la cuenta (solo consulta). Hasta 1000 */
  async ownedNumbers(): Promise<Array<{ number: string; name: string | null }>> {
    const r = await fetch(`${this.base}/IncomingPhoneNumbers.json?PageSize=1000`, { headers: { Authorization: `Basic ${btoa(`${this.env.TWILIO_ACCOUNT_SID}:${this.env.TWILIO_AUTH_TOKEN}`)}` }, signal: AbortSignal.timeout(8000) })
    const d = (await r.json().catch(() => ({}))) as { message?: string; incoming_phone_numbers?: Array<{ phone_number: string; friendly_name?: string }> }
    if (!r.ok) throw new TwilioError(r.status, `Twilio ${r.status}: ${d.message ?? 'error'}`)
    return (d.incoming_phone_numbers ?? []).map((n) => ({ number: n.phone_number, name: n.friendly_name || null }))
  }

  async hangup(sid: string) {
    await this.req(`/Calls/${sid}.json`, { Status: 'completed' })
  }

  async agentToken(identity: string) {
    const e = this.env
    if (!e.TWILIO_API_KEY_SID || !e.TWILIO_API_KEY_SECRET || !e.TWILIO_TWIML_APP_SID) return null
    return accessToken({ accountSid: e.TWILIO_ACCOUNT_SID!, keySid: e.TWILIO_API_KEY_SID, keySecret: e.TWILIO_API_KEY_SECRET, appSid: e.TWILIO_TWIML_APP_SID, identity, ttlSec: 3600 })
  }
}

/**
 * Audio de una grabación (mp3) o su borrado. La dirección se arma con el SID, nunca con la URL que llega en el aviso.
 * Si Twilio redirige al archivo, se sigue sin mandar las credenciales a otro servidor.
 */
export async function twilioMedia(env: Env, recordingSid: string, o: { method?: 'GET' | 'DELETE' } = {}): Promise<Response> {
  if (!twilioReady(env)) throw new TwilioError(503, 'Twilio no está configurado.')
  const del = o.method === 'DELETE'
  const r = await fetch(`${env.TWILIO_API_BASE || 'https://api.twilio.com'}/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Recordings/${recordingSid}.${del ? 'json' : 'mp3'}`, {
    method: del ? 'DELETE' : 'GET',
    headers: { Authorization: `Basic ${btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`)}` },
    redirect: 'manual',
  })
  const to = r.status >= 300 && r.status < 400 ? r.headers.get('Location') : null
  return to && !del ? fetch(new URL(to, r.url || undefined).toString()) : r
}

/* ---------- firma de los webhooks (X-Twilio-Signature) ---------- */

const enc = new TextEncoder()
const b64 = (buf: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buf)))
const b64url = (s: string | ArrayBuffer) => (typeof s === 'string' ? btoa(unescape(encodeURIComponent(s))) : b64(s)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

/** Firma de Twilio: HMAC-SHA1(token, URL completa + parámetros POST ordenados como clave+valor), en base64 */
export async function twilioSignature(authToken: string, url: string, params: Record<string, string>): Promise<string> {
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join('')
  const key = await crypto.subtle.importKey('raw', enc.encode(authToken), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign'])
  return b64(await crypto.subtle.sign('HMAC', key, enc.encode(data)))
}

/** Compara en tiempo constante */
export async function validTwilioSignature(authToken: string, url: string, params: Record<string, string>, header: string | null): Promise<boolean> {
  if (!header) return false
  const want = await twilioSignature(authToken, url, params)
  if (want.length !== header.length) return false
  let diff = 0
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ header.charCodeAt(i)
  return diff === 0
}

/* ---------- Access Token del Voice SDK (JWT HS256) ---------- */

export async function accessToken(o: { accountSid: string; keySid: string; keySecret: string; appSid: string; identity: string; ttlSec: number }): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  const header = { typ: 'JWT', alg: 'HS256', cty: 'twilio-fpa;v=1' }
  const payload = {
    jti: `${o.keySid}-${now}`,
    iss: o.keySid,
    sub: o.accountSid,
    iat: now,
    nbf: now,
    exp: now + o.ttlSec,
    grants: { identity: o.identity, voice: { incoming: { allow: true }, outgoing: { application_sid: o.appSid } } },
  }
  const unsigned = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`
  const key = await crypto.subtle.importKey('raw', enc.encode(o.keySecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return `${unsigned}.${b64url(await crypto.subtle.sign('HMAC', key, enc.encode(unsigned)))}`
}
