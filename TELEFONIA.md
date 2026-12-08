# Telefonía y marcador predictivo (Contact Center v15)

Todo el marcador ya está construido. Sin credenciales corre en **modo simulado**: las llamadas «timbran» unos segundos y el resultado sale del último dígito del número. Para pasar a llamadas reales solo hay que cargar las variables de Twilio en el Worker; no se toca código.

## Qué hace

| Pieza | Dónde |
|---|---|
| Capa de proveedor (Twilio o simulado) | `worker/src/telephony/provider.ts`, `twilio.ts`, `simulated.ts` |
| Ritmo del marcador (predictivo con freno por abandono) | `worker/src/telephony/pacing.ts` |
| Motor: marcar, AMD, entrega al asesor libre, abandono, tipificación automática y reintentos | `worker/src/telephony/dialer.ts` |
| Webhooks TwiML con validación de firma | `worker/src/routes/telephony.ts` → `/v1/tel/twilio/...` |
| API del Contact Center (sesión del asesor, click-to-call, arrancar/pausar, escuchar/susurrar/intervenir) | `worker/src/routes/cc-tel.ts` |
| Softphone del navegador (Twilio Voice SDK, se carga solo con Twilio) | `apps/cc/Softphone.jsx`, `apps/softphone/softphone.js` |
| Pantallas | Marcador (asesor), Campañas → Marcador (configuración), Supervisión → «Marcador y llamadas» |

### Modos

- **Vista previa**: el asesor pide el contacto, lo revisa y llama con un clic desde el softphone.
- **Progresivo**: una llamada por asesor libre (automático) o el asesor pide el siguiente (manual). Nunca hay abandono.
- **Predictivo**: llamadas por asesor libre = 1 ÷ contestación de personas de la última hora, con tope (`max_ratio`). Si el abandono pasa la meta (3 % por defecto) baja la razón en proporción; si llega al doble, marca 1 a 1. Los primeros 20 intentos van 1 a 1 (calentamiento).
- **Automático**: sin asesores, N líneas simultáneas y quien contesta escucha un mensaje.

### Reglas de marcación

- Horario de la campaña **y** horario permitido para llamar (por defecto L-V 9:00 a 21:00 y fin de semana 9:00 a 18:00, en la zona de la campaña). Revisa que coincida con lo que exige tu regulación.
- Reintentos, tiempo mínimo entre intentos y máximo de intentos por día por contacto.
- Lista de exclusión (carga ahí los números del REPEP): se revisa al importar y otra vez justo antes de marcar.
- Detección de buzón (AMD): el buzón nunca llega al asesor; se cuelga o se deja un mensaje.
- Abandono: si contesta una persona y no hay asesor libre en `abandon_wait_sec` (2 s por defecto), escucha el mensaje de abandono, se cuelga y se le vuelve a llamar en máximo 15 minutos.
- Tipificación automática de lo que se resuelve sin asesor (no contesta, ocupado, buzón, inválido, abandonada, mensaje entregado). En la campaña se puede elegir una tipificación del árbol para cada caso.

### Modo simulado (sin Twilio)

El resultado depende del último dígito del teléfono:

| Dígito | Resultado |
|---|---|
| 0, 1 | No contesta |
| 2 | Ocupado |
| 3 | Buzón de voz |
| 4 | Número inválido |
| 5 a 8 | Contesta una persona |
| 9 | Se queda timbrando hasta que llegue un webhook (para probar a mano) |

## Variables del Worker

| Variable | Tipo | Para qué |
|---|---|---|
| `TWILIO_ACCOUNT_SID` | variable (AC…) | Activa Twilio (junto con el token) |
| `TWILIO_AUTH_TOKEN` | **secreto** | REST de Twilio y firma de los webhooks |
| `TWILIO_API_KEY_SID` | variable (SK…) | Tokens del softphone |
| `TWILIO_API_KEY_SECRET` | **secreto** | Tokens del softphone |
| `TWILIO_TWIML_APP_SID` | variable (AP…) | TwiML App del softphone |
| `TWILIO_CALLER_ID` | variable (+52…) | Número de salida por defecto (cada campaña puede poner otro) |
| `TELEPHONY_PUBLIC_URL` | variable | URL pública de los webhooks. En dev: `https://dev.zentekia.com`. En producción, si no se pone, se usa `https://chat.zentekia.com` |
| `TWILIO_VOICE` | opcional | Voz de los mensajes (por defecto `Polly.Mia`) |
| `TELEPHONY_SIMULATED` | opcional | `true` obliga al modo simulado aunque haya credenciales |

En dev, el workflow `deploy-dev.yml` ya las carga si existen estos secretos del repositorio (GitHub → Settings → Secrets and variables → Actions): `DEV_TWILIO_ACCOUNT_SID`, `DEV_TWILIO_AUTH_TOKEN`, `DEV_TWILIO_API_KEY_SID`, `DEV_TWILIO_API_KEY_SECRET`, `DEV_TWILIO_TWIML_APP_SID`, `DEV_TWILIO_CALLER_ID` (o los mismos sin `DEV_`). También pone `TELEPHONY_PUBLIC_URL=https://dev.zentekia.com`.

A mano (PowerShell, desde la carpeta del proyecto):

```powershell
npx wrangler secret put TWILIO_ACCOUNT_SID --config worker/wrangler.toml --env dev
npx wrangler secret put TWILIO_AUTH_TOKEN --config worker/wrangler.toml --env dev
npx wrangler secret put TWILIO_API_KEY_SID --config worker/wrangler.toml --env dev
npx wrangler secret put TWILIO_API_KEY_SECRET --config worker/wrangler.toml --env dev
npx wrangler secret put TWILIO_TWIML_APP_SID --config worker/wrangler.toml --env dev
npx wrangler secret put TWILIO_CALLER_ID --config worker/wrangler.toml --env dev
npx wrangler secret put TELEPHONY_PUBLIC_URL --config worker/wrangler.toml --env dev
```

## Pasos en Twilio

1. **Cuenta y número**: compra un número con voz (para México, Twilio pide el paquete regulatorio antes de asignarlo) o verifica el tuyo como Caller ID.
2. **Permisos geográficos**: Voice → Settings → Geo permissions → habilita México (y los países a los que vayas a llamar).
3. **Llave de API**: Account → API keys & tokens → Create API key (Standard). Guarda el SID (`SK…`) y el secreto.
4. **TwiML App** (softphone): Voice → TwiML Apps → Create. Voice Request URL: `https://dev.zentekia.com/v1/tel/twilio/client` (POST). Guarda el SID (`AP…`).
5. **Entrantes** (opcional): en el número, «A call comes in» → Webhook POST a la URL que muestra la campaña en *Campañas → Marcador* (`…/v1/tel/twilio/inbound/<cliente>/<contact center>`). La llamada entra al asesor libre conectado al marcador.
6. Carga las variables y vuelve a publicar dev. En *Campañas → Marcador* debe decir «Telefonía conectada (Twilio)».

## Cómo fluye una llamada con Twilio

1. El marcador crea la llamada (`Calls.json`) con AMD asíncrono (`MachineDetection=DetectMessageEnd`).
2. Al contestar, Twilio pide `/voice/:id` y el cliente entra en silencio a la conferencia `cc-<id>`.
3. AMD avisa a `/amd/:id`: persona → se agrega al asesor como participante (`client:<asesor>`), su softphone contesta solo; máquina → mensaje de buzón o colgar.
4. Supervisión agrega al supervisor a la misma conferencia: escuchar (silenciado), susurrar (`Coaching` al asesor) o intervenir.
5. `/status/:id` cierra la llamada; si nadie la atendió se tipifica sola y el contacto se reprograma.

## Pendiente (siguiente fase)

- Un Durable Object con alarma por campaña para el ritmo cuando no hay asesores conectados (hoy el ciclo lo dan las pantallas de los asesores cada 2 s, los webhooks y el cron cada 10 min).
- IVR de entrada con los flujos del Contact Center y agente de voz con IA en el modo automático.
- Reproducir grabaciones desde el Contact Center (la URL ya se guarda en `cc_calls.recording_url`).
