export interface Env {
  AI?: Ai
  DB: D1Database
  VECTORIZE?: VectorizeIndex
  FILES?: R2Bucket
  /** Grabaciones de llamadas. Sin él, el audio se queda en Twilio (telephony/recordings.ts) */
  RECORDINGS?: R2Bucket

  /** Tandas de los envíos masivos de WhatsApp. Sin ella avanzan con el cron (lib/cc-wa-sends.ts) */
  WA_QUEUE?: Queue<{ send_id: string }>

  BASE_DOMAIN?: string
  TOTP_OBLIGATORIO?: string
  ADMIN_EMAIL?: string
  ADMIN_USER?: string
  ADMIN_PASSWORD?: string
  MASTER_KEY?: string
  RESEND_API_KEY?: string
  /** Solo pruebas locales: URL base de Resend simulado */
  RESEND_BASE?: string
  /** Voz: llave de ElevenLabs (secreto) */
  ELEVENLABS_API_KEY?: string
  /** Voz: lo que se le cobra al cliente por minuto en USD (por defecto 0.15) */
  VOICE_PRICE_PER_MIN?: string
  EMAIL_FROM?: string
  ALERT_EMAIL?: string
  TURNSTILE_SITE_KEY?: string
  TURNSTILE_SECRET?: string
  /** Solo para pruebas locales: "true" reemplaza los modelos por respuestas simuladas */
  DEV_FAKE_AI?: string
  /** Bandeja omnicanal: un Durable Object por cliente (WebSockets de agentes, presencia y reparto) */
  INBOX_HUB?: DurableObjectNamespace
  /** Bandeja omnicanal: un Durable Object por conversación (WebSocket del visitante y alarma de espera) */
  CONVERSATION_DO?: DurableObjectNamespace
  /** WhatsApp · 360dialog: secreto de plataforma para validar x-360dialog-signature (opcional) */
  D360_PLATFORM_SECRET?: string
  /** WhatsApp · solo pruebas locales: URL base de los BSP simulados */
  WA_360_BASE?: string
  WA_YCLOUD_BASE?: string

  /* Telefonía (ver TELEFONIA.md). Sin TWILIO_ACCOUNT_SID + TWILIO_AUTH_TOKEN todo corre en modo simulado. */
  TWILIO_ACCOUNT_SID?: string
  /** Secreto: autentica la REST y valida la firma de los webhooks */
  TWILIO_AUTH_TOKEN?: string
  /** Llave de API (SK…) y su secreto: tokens del softphone del navegador */
  TWILIO_API_KEY_SID?: string
  TWILIO_API_KEY_SECRET?: string
  /** TwiML App del softphone (AP…) */
  TWILIO_TWIML_APP_SID?: string
  /** Número de salida por defecto en formato +52… (cada campaña puede poner el suyo) */
  TWILIO_CALLER_ID?: string
  /** Países a los que se puede llamar: prefijos sin + separados por coma (p. ej. "52,1"). Por defecto solo México (52) */
  TELEPHONY_COUNTRIES?: string
  /** Voz de los mensajes (<Say>); por defecto Polly.Mia */
  TWILIO_VOICE?: string
  /** Solo pruebas: base de la REST de Twilio */
  TWILIO_API_BASE?: string
  /** URL pública con la que Twilio llama los webhooks (por defecto, el origen de la petición) */
  TELEPHONY_PUBLIC_URL?: string
  /** "true" = telefonía simulada aunque haya credenciales */
  TELEPHONY_SIMULATED?: string
  /** Simulador: milisegundos que «timbra» una llamada (por defecto 4000) */
  TELEPHONY_SIM_RING_MS?: string
  /** Entrantes: milisegundos para que el asesor entre a la llamada antes de regresar al cliente a la cola (por defecto 20000) */
  TELEPHONY_JOIN_MS?: string
  /** Solo pruebas: único origen http que aceptan las conexiones a API del IVR */
  CC_API_TEST_ORIGIN?: string
}

/** owner y editor administran; supervisor y agent trabajan en la bandeja */
export type Role = 'superadmin' | 'owner' | 'editor' | 'supervisor' | 'agent' | 'backoffice'
export type TenantRole = Exclude<Role, 'superadmin'>
