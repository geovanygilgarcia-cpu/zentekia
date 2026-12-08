/*
  TwiML (las instrucciones XML que Twilio pide por webhook en cada llamada). Sin dependencias.
  Voz por defecto: Polly en español de México; se cambia con TWILIO_VOICE.
*/

export const esc = (s: string) => s.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!)

const DEFAULT_VOICE = 'Polly.Mia'
const LANG = 'es-MX'

const doc = (body: string) => `<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`
const say = (text: string, voice = DEFAULT_VOICE) => `<Say voice="${esc(voice)}" language="${LANG}">${esc(text)}</Say>`

/** Cliente contestó: entra a una conferencia propia y espera (en silencio) a que llegue el asesor */
export function waitInConference(o: { room: string; record: boolean; recordingCallback?: string; voice?: string }) {
  const rec = o.record ? ` record="record-from-start"${o.recordingCallback ? ` recordingStatusCallback="${esc(o.recordingCallback)}" recordingStatusCallbackEvent="completed"` : ''}` : ''
  return doc(`<Dial><Conference beep="false" startConferenceOnEnter="false" endConferenceOnExit="true" waitUrl=""${rec}>${esc(o.room)}</Conference></Dial>`)
}

/** Mensaje y colgar (abandono, buzón de voz o campaña automática) */
export function messageAndHangup(text: string, voice?: string) {
  return doc(`${text.trim() ? say(text, voice) : ''}<Hangup/>`)
}

/** Esperar N segundos y volver a preguntar qué hacer (mientras se libera un asesor) */
export function pauseAndRedirect(sec: number, url: string) {
  return doc(`<Pause length="${Math.max(1, Math.min(10, Math.round(sec)))}"/><Redirect method="POST">${esc(url)}</Redirect>`)
}

/** Llamada entrante sin asesor libre / fuera de horario */
export const sayOnly = (text: string, voice?: string) => messageAndHangup(text, voice)

export const emptyResponse = () => doc('')
