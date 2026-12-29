/*
  TwiML (las instrucciones XML que Twilio pide por webhook en cada llamada). Sin dependencias.
  Voz por defecto: Polly en español de México; se cambia con TWILIO_VOICE.
*/

import type { VoiceStep } from './ivr'

export const esc = (s: string) => s.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!)

const DEFAULT_VOICE = 'Polly.Mia'
const LANG = 'es-MX'

const doc = (body: string) => `<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`
const say = (text: string, voice = DEFAULT_VOICE) => `<Say voice="${esc(voice)}" language="${LANG}">${esc(text)}</Say>`

/** Grabar la sala desde que entra el asesor (la espera no se graba). null = no grabar */
const recordAttrs = (callback: string | null | undefined) =>
  callback == null ? '' : ` record="record-from-start"${callback ? ` recordingStatusCallback="${esc(callback)}" recordingStatusCallbackEvent="completed"` : ''}`

/** Cliente contestó: entra a una conferencia propia y espera (en silencio) a que llegue el asesor */
export function waitInConference(o: { room: string; record: boolean; recordingCallback?: string; voice?: string }) {
  return doc(`<Dial><Conference beep="false" startConferenceOnEnter="false" endConferenceOnExit="true" waitUrl=""${recordAttrs(o.record ? o.recordingCallback ?? '' : null)}>${esc(o.room)}</Conference></Dial>`)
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

const play = (url: string) => `<Play>${esc(url)}</Play>`

/** Pasos del IVR → TwiML. key: a dónde manda la tecla · hold: qué se oye en la cola · conf: avisos de la sala · record: aviso de grabación lista (null = no grabar) · voicemail: aviso del mensaje de voz */
export function renderSteps(steps: VoiceStep[], o: { room: string; key: string; hold: string; conf: string; record?: string | null; voicemail?: string; voice?: string }) {
  const one = (s: VoiceStep): string => {
    switch (s.do) {
      case 'say':
        return say(s.text, o.voice)
      case 'play':
        return play(s.url)
      case 'gather':
        // actionOnEmptyResult: si no marca nada también avisa (Digits vacío). «#» termina la captura salvo que sea una opción
        return `<Gather input="dtmf" numDigits="${s.digits ?? 1}" timeout="${s.timeout_sec}"${s.hash ? ' finishOnKey=""' : ''} action="${esc(o.key)}" method="POST" actionOnEmptyResult="true">${s.prompt.map(one).join('')}</Gather>`
      case 'queue':
        return `<Dial><Conference beep="false" startConferenceOnEnter="false" endConferenceOnExit="true" waitUrl="${esc(o.hold)}" waitMethod="POST" statusCallback="${esc(o.conf)}" statusCallbackMethod="POST" statusCallbackEvent="end leave"${recordAttrs(o.record)}>${esc(o.room)}</Conference></Dial>`
      case 'next':
        return `<Redirect method="POST">${esc(o.key)}</Redirect>`
      case 'record':
        // Al terminar (o si cuelga) Twilio avisa a key con la duración; el audio llega aparte, a recording
        return `<Record maxLength="${s.max_sec}" timeout="5" finishOnKey="${s.back ? '1#' : '#'}" playBeep="true" trim="trim-silence" action="${esc(o.key)}" method="POST"${o.voicemail ? ` recordingStatusCallback="${esc(o.voicemail)}" recordingStatusCallbackMethod="POST"` : ''}/>`
      case 'hangup':
        return '<Hangup/>'
    }
  }
  return doc(steps.map(one).join(''))
}

/** Espera en la cola: mensaje y música, y al terminar vuelve a preguntar (waitUrl solo admite Say, Play, Pause y Redirect) */
export function holdLoop(steps: Array<{ do: 'say'; text: string } | { do: 'play'; url: string }>, again: string, voice?: string) {
  if (!steps.length) return doc('<Pause length="5"/>')
  return doc(`${steps.map((s) => (s.do === 'say' ? say(s.text, voice) : play(s.url))).join('')}<Redirect method="POST">${esc(again)}</Redirect>`)
}

export const emptyResponse = () => doc('')
