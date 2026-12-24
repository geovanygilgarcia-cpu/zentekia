// Twilio Voice SDK para el softphone del Contact Center. Se compila aparte (assets/softphone.js) y solo se carga
// cuando la telefonía es Twilio, así el resto del Contact Center no carga el SDK.
import { Device } from '@twilio/voice-sdk'
window.ZkTwilio = { Device }
