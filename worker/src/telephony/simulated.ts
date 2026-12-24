/*
  Telefonía simulada: el Contact Center funciona completo sin Twilio (dev, demos y pruebas).

  No hace ninguna llamada. La llamada «timbra» TELEPHONY_SIM_RING_MS (4 s por defecto) y el resultado sale del
  último dígito del número, para poder probar cada caso con una lista de ejemplo:
    0, 1  no contesta          2  ocupado            3  buzón de voz (máquina)
    4     número inválido      5–8  contesta una persona
    9     se queda timbrando hasta que llegue un webhook (para probar /v1/tel/twilio/* a mano)
  Quien avanza las llamadas simuladas es el ciclo del marcador (dialer.ts → advanceSimulated).
*/
import type { CallRef, PlaceCallInput, TelephonyProvider } from './provider'

export type SimOutcome = 'no_answer' | 'busy' | 'machine' | 'failed' | 'human' | 'hold'

/** Código SIP que daría la red en cada caso */
export const SIM_SIP = { no_answer: 487, busy: 486, failed: 404 }

export function simOutcome(phone: string): SimOutcome {
  const d = Number(phone.replace(/\D/g, '').slice(-1) || '5')
  if (d <= 1) return 'no_answer'
  if (d === 2) return 'busy'
  if (d === 3) return 'machine'
  if (d === 4) return 'failed'
  if (d === 9) return 'hold'
  return 'human'
}

export class SimulatedProvider implements TelephonyProvider {
  readonly name = 'simulated' as const
  readonly live = false
  async placeCall(i: PlaceCallInput) {
    return { sid: `SIM${i.callId.replace(/-/g, '').slice(0, 31)}` }
  }
  async connectAgent(call: CallRef) {
    return { legSid: `SIMA${call.id.replace(/-/g, '').slice(0, 30)}` }
  }
  async monitor() {
    return { legSid: null }
  }
  async playAndHangup() {}
  async redirect() {}
  async hangup() {}
  async agentToken() {
    return null
  }
}
