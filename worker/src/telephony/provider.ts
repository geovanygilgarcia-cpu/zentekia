/*
  Telefonía con proveedor intercambiable.

  El marcador, el softphone y la supervisión hablan con esta interfaz, nunca con Twilio directo. Hoy hay dos:
    twilio     llamadas reales (REST de Twilio + webhooks TwiML). Se activa solo con TWILIO_ACCOUNT_SID y
               TWILIO_AUTH_TOKEN en el Worker (ver TELEFONIA.md).
    simulated  sin credenciales: las llamadas «timbran» unos segundos y el resultado sale del último dígito del
               número (ver simulated.ts). Sirve para probar todo el Contact Center en dev sin gastar minutos.

  TELEPHONY_SIMULATED = "true" obliga al simulado aunque haya credenciales (pruebas).

  El IVR de entrada tampoco depende de Twilio: ivr.ts devuelve pasos neutros y cada proveedor los traduce (en Twilio,
  twiml.ts). Un proveedor nuevo implementa TelephonyProvider + sus webhooks; ver TELEFONIA.md, «Otra troncal».
*/
import type { Env } from '../env'
import { TwilioProvider, twilioReady } from './twilio'
import { SimulatedProvider } from './simulated'

export type MonitorMode = 'listen' | 'whisper' | 'barge'

export interface PlaceCallInput {
  callId: string
  to: string
  from: string
  amd: boolean
  ringSec: number
  urls: { answer: string; status: string; amd: string }
}

export interface CallRef {
  id: string
  provider_sid: string | null
  agent_leg_sid: string | null
  from_num: string | null
}

export interface TelephonyProvider {
  readonly name: 'twilio' | 'simulated'
  /** ¿Hace llamadas reales? */
  readonly live: boolean
  /** Lanza la llamada al cliente. El resultado llega después por webhook (Twilio) o por el simulador. */
  placeCall(i: PlaceCallInput): Promise<{ sid: string }>
  /** Une al asesor (su softphone) a la conferencia donde espera el cliente */
  connectAgent(call: CallRef, agentIdentity: string, o: { record: boolean; recordingCallback?: string }): Promise<{ legSid: string | null }>
  /** Supervisor escucha, susurra al asesor o interviene */
  monitor(call: CallRef, supervisorIdentity: string, mode: MonitorMode): Promise<{ legSid: string | null }>
  /** Cambia lo que escucha el cliente por un mensaje y cuelga (abandono) */
  playAndHangup(sid: string, message: string): Promise<void>
  /** Saca al cliente de la espera y le da las instrucciones de esa URL (buzón de voz) */
  redirect(sid: string, url: string): Promise<void>
  hangup(sid: string): Promise<void>
  /** Token para el softphone del navegador (null = no hay SDK: softphone simulado) */
  agentToken(identity: string): Promise<string | null>
}

/** Proveedor de este Worker */
export function telephonyFor(env: Env): TelephonyProvider {
  if (env.TELEPHONY_SIMULATED !== 'true' && twilioReady(env)) return new TwilioProvider(env)
  return new SimulatedProvider()
}

/** Estado de la conexión (para la pantalla de configuración; nunca devuelve secretos) */
export function telephonyStatus(env: Env) {
  const p = telephonyFor(env)
  return {
    provider: p.name,
    live: p.live,
    softphone: p.name === 'twilio' ? Boolean(env.TWILIO_API_KEY_SID && env.TWILIO_API_KEY_SECRET && env.TWILIO_TWIML_APP_SID) : false,
    caller_id: env.TWILIO_CALLER_ID ?? null,
    missing: p.name === 'twilio' ? [] : ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_API_KEY_SID', 'TWILIO_API_KEY_SECRET', 'TWILIO_TWIML_APP_SID', 'TWILIO_CALLER_ID'].filter((k) => !env[k as keyof Env]),
  }
}

/** Identidad del softphone de una persona (Twilio Client): una por cliente y usuario */
export const identityOf = (tenantId: string, userId: string) => `zk_${tenantId.slice(0, 8)}_${userId}`.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 120)
