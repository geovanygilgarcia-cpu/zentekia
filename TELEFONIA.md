# Telefonía, marcador predictivo e IVR (Contact Center)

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
| Pantallas | Mis campañas (asesor), Campañas → Marcador (configuración), Supervisión → «Marcador y llamadas» |

### Modos

- **Vista previa**: el asesor pide el contacto, lo revisa y llama con un clic desde el softphone.
- **Progresivo**: una llamada por asesor libre (automático) o el asesor pide el siguiente (manual). Nunca hay abandono.
- **Predictivo**: llamadas por asesor libre = 1 ÷ contestación de personas de la última hora, con tope (`max_ratio`). Si el abandono pasa la meta (3 % por defecto) baja la razón en proporción; si llega al doble, marca 1 a 1. Los primeros 20 intentos van 1 a 1 (calentamiento).
- **Automático**: sin asesores, N líneas simultáneas y quien contesta escucha un mensaje.

### Reglas de marcación

- Horario de la campaña **y** horario permitido para llamar (por defecto L-V 9:00 a 21:00 y fin de semana 9:00 a 18:00, en la zona de la campaña). Revisa que coincida con lo que exige tu regulación.
- Intentos en total, tiempo mínimo entre intentos y máximo por día por persona. Por resultado (no contesta, ocupado, buzón, fallida) se elige si se reintenta y a los cuántos minutos. Al acabarse los intentos, el contacto queda **Agotado**.
- Por código SIP (opcional): cada código de falla (4xx, 5xx, 6xx) puede tener su propia regla, que manda sobre la del resultado. El código llega en `SipResponseCode` cuando termina la llamada, se guarda en `cc_calls.sip_code` y se ve en el historial. Las campañas nuevas nacen con las recomendadas; las que ya existían no cambian. Q.850 y GSM son solo equivalencias: Twilio no los manda en ese aviso. Catálogo y fuentes en `worker/src/lib/sip-codes.ts`.
- Las llamadas a mano, el remarcado y las agendas respetan el horario permitido, la lista de exclusión y el máximo por día.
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
| `TWILIO_CALLER_ID` | variable (+52…) | Número de salida por defecto (cada campaña puede elegir los suyos) |
| `TELEPHONY_PUBLIC_URL` | variable | URL pública de los webhooks. En dev: `https://dev.zentekia.com`. En producción, si no se pone, se usa `https://chat.zentekia.com` |
| `TELEPHONY_COUNTRIES` | opcional | Países a los que se puede llamar: prefijos sin `+`, separados por coma (`52,1`). Si no se pone, solo México (`52`). Un contacto de otro país no se marca: queda como excluido |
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
5. **Entrantes** (opcional): ver «IVR de entrada».
6. Carga las variables y vuelve a publicar dev. En *Campañas → Marcador* debe decir «Telefonía conectada (Twilio)».

## Cómo fluye una llamada con Twilio

1. El marcador crea la llamada (`Calls.json`) con AMD asíncrono (`MachineDetection=DetectMessageEnd`).
2. Al contestar, Twilio pide `/voice/:id` y el cliente entra en silencio a la conferencia `cc-<id>`.
3. AMD avisa a `/amd/:id`: persona → se agrega al asesor como participante (`client:<asesor>`), su softphone contesta solo; máquina → mensaje de buzón o colgar.
4. Supervisión agrega al supervisor a la misma conferencia: escuchar (silenciado), susurrar (`Coaching` al asesor) o intervenir.
5. `/status/:id` cierra la llamada; si nadie la atendió se tipifica sola y el contacto se reprograma.

## Números, remarcado y agendas (v23)

- **Alta**: solo el Super Admin, en el panel de Zentekia (*cliente → Contact Centers → Números*). Con Twilio conectado se consulta (solo lectura) si el número está en la cuenta; para hacer llamadas debe estar ahí o verificado. No se compra ni se cambia nada en Twilio.
- **Entrada**: en *Contact Center → Números* cada número entra a **una** campaña o a **un** IVR. Para moverlo primero se libera; asignar uno ocupado se rechaza y dice quién lo tiene. Directo a una campaña no hay menú: entra a su cola.
- **Salida**: cada campaña elige los suyos en *Canales → Telefonía*, rotando o por prioridad; un número puede servir a varias campañas. Sin elegir, sale con `TWILIO_CALLER_ID`.
- **Remarcado**: se activa por campaña con un número obligatorio. Aparece «Llamar» en la ficha del contacto y «Llamar a un número» en la campaña (*Mis campañas*); el contacto se busca o se crea por teléfono.
- **Agendas**: al tipificar «volver a llamar» con fecha, o con «Agendar» en la ficha y en la bandeja. Son de un asesor o de la cola de la campaña. A la hora se avisa (por defecto) o se marca sola si el asesor está libre, según la campaña. A los 5 minutos sin atenderse salen en Supervisión como vencidas. No las detiene el máximo de intentos en total.
- Sin número de salida la llamada no sale: el asesor ve el motivo, la agenda sigue pendiente y el contacto no se le queda abierto. Igual en el remarcado.
- Las revisan las pantallas de los asesores cada 20 s; sin nadie conectado, el cron cada 10 minutos.

| Pieza | Dónde |
|---|---|
| Datos | `worker/src/db/numbers-repo.ts`, `agenda-repo.ts` |
| API | `worker/src/routes/cc-numbers.ts`, `cc-agenda.ts` y los números en `admin.ts` |
| Pantallas | `apps/cc/Numeros.jsx`, `apps/cc/Agenda.jsx` |

## «¿Por qué no entra mi llamada?»

Botón de la campaña cuando recibe llamadas. Revisa, con lo guardado y en ese momento: campaña activa, telefonía conectada, horario, asesores conectados a la campaña y, por cada camino (número directo o IVR), si está activo, su horario contra el de la campaña y la URL del número en Twilio. Solo consulta: no cambia nada, tampoco en Twilio.

- Lo que no se puede comprobar (Twilio no contesta, número de otro proveedor) sale como «por confirmar», nunca en verde.
- También dice cuándo llegó la última llamada real y en qué terminó.
- Código: `worker/src/telephony/inbound-check.ts` y `apps/cc/Revision.jsx`.

## IVR de entrada (v16)

Sin IA: menú por teclas y asesores humanos. Se configura en *Contact Center → IVR* (permiso «Editar flujos»).

```
Llamada → IVR del número → horario → menú / submenús → campaña → cola con música → asesor libre
```

- **Varios IVR** por Contact Center: cada uno con sus números (ver «Números»). El que no tiene números atiende todos los que no tengan otro destino.
- **Asociar campañas** sin abrir el editor: se elige al crear el IVR, y en la lista «Asociar campaña» la pone en la primera tecla libre del menú principal y agrega su frase.
- **Mapa** (*IVR → abrir uno → Mapa*): cada menú es una caja y cada tecla una línea a su destino; se arrastra el punto de la tecla para cambiarlo. En rojo, lo que falta. La prueba ilumina el recorrido. Mapa y lista editan la misma configuración.
- Cada tecla lleva a una **campaña**, a otro **menú** o a un **mensaje** y colgar. Se respeta el horario del IVR y el de la campaña (si la campaña dice «cola» fuera de horario, entra a la cola).
- **Cola**: mensaje, lugar en la fila, música (la incluida o una URL) y espera máxima. Se reparte en orden de llegada.
- El asesor abre su campaña en el menú (*Mis campañas*) y se conecta con estado «Disponible». Sigue conectado aunque cambie de sección (una barra le muestra la llamada, la espera o lo que falta tipificar) y sale con «Salir de la campaña», al cerrar sesión o la pestaña. Para campañas que no marcan está el modo **Solo entrantes** (*Campañas → Marcador*). Al colgar, tipifica: quien llamó queda como contacto en la lista «Llamadas entrantes».
- El formulario se abre con el número de quien llama en su campo de teléfono (el que se llame «Teléfono», «Celular»… o, si no hay, el primero de tipo Teléfono). Si ese número ya se atendió en la misma campaña, también trae lo último que se guardó; el asesor lo puede corregir.
- Si el softphone del asesor no entra en 20 s, el cliente regresa a la cola y ese asesor sale de la campaña.
- **Sin IVR activo**, la llamada va directo al primer asesor libre, como antes.
- **Probar sin teléfono**: en el editor del IVR. Corre el mismo motor que las llamadas reales.

| Pieza | Dónde |
|---|---|
| Motor (no depende del proveedor) | `worker/src/telephony/ivr.ts` |
| Traducción a TwiML | `worker/src/telephony/twiml.ts` → `renderSteps`, `holdLoop` |
| Webhooks | `worker/src/routes/telephony.ts` → `inbound`, `ivr`, `hold`, `conf`, `inbound-status` |
| API y prueba | `worker/src/routes/cc-ivr.ts` |
| Pantalla | `apps/cc/Ivr.jsx`; mapa: `IvrMapa.jsx` e `ivr-graph.js` |

### Conectar un número de Twilio

En el número (Phone Numbers → Active numbers → Voice), las dos con **POST**. Las URL completas están en *IVR → Troncal → Ver datos de conexión* (solo las ve un administrador):

- «A call comes in» → Webhook: `https://dev.zentekia.com/v1/tel/twilio/inbound/<cliente>/<contact center>`
- «Call status changes»: `https://dev.zentekia.com/v1/tel/twilio/inbound-status` (avisa cuando cuelgan en el menú)

### Otra troncal

**Opción 1. Otro proveedor SIP o tu servidor Linux, entrando por Twilio.** No necesita código:

1. Twilio → Voice → SIP Domains → crea un dominio (`tu-empresa.sip.twilio.com`).
2. En el dominio, pon las mismas dos URL de arriba (llamada entrante y Status Callback).
3. Autoriza la IP de tu proveedor o servidor (IP Access Control List) o un usuario y contraseña (Credential List).
4. Manda las llamadas a `sip:<número marcado>@tu-empresa.sip.twilio.com`. En Asterisk es un endpoint PJSIP hacia ese dominio.

El IVR toma el número marcado y el de quien llama de las direcciones SIP. Twilio cobra los minutos SIP y los del softphone. Esta opción cubre las entrantes; las salientes del marcador siguen saliendo por Twilio.

**Opción 2. Sin Twilio (Asterisk o FreeSWITCH propio).** El motor ya está separado del proveedor; falta el adaptador:

- Implementar `TelephonyProvider` (`provider.ts`): marcar, unir al asesor, monitorear, colgar.
- Webhooks propios que llamen a `IvrEngine.start`, `key` y `hold` y traduzcan sus pasos (`say`, `play`, `gather`, `queue`, `hangup`), por ejemplo con ARI en Asterisk.
- Un softphone WebRTC/SIP en lugar del SDK de Twilio, texto a voz y un servidor con TURN y TLS.

## Grabaciones e historial de llamadas (v20)

Pantalla *Contact Center → Llamadas* («Mis llamadas» para el asesor) y «Llamadas con este contacto» en *Mis campañas*.

```
Termina la llamada → Twilio avisa a /recording/:id → copia a R2 → se borra de Twilio → a los 90 días se borra de R2
```

- **Qué se graba**: las campañas con «Grabar llamadas» (*Campañas → Marcador*), desde que se unen cliente y asesor; la espera no se graba. Sin IVR, una entrante se graba según la campaña donde está conectado el asesor.
- **Quién escucha**: cada asesor, solo sus llamadas. Con el permiso «Ver y escuchar llamadas de todos» (`recordings.listen`; supervisor lo trae, a los roles propios hay que marcárselo), todas. Descargar, borrar y ver quién escuchó: solo propietario y administradores.
- **Ligas**: firmadas, temporales y atadas a la sesión de quien las pidió. Cada escucha, descarga o borrado queda en `cc_recording_access`.
- **Conservación**: 90 días por defecto; cada Contact Center la cambia en *Llamadas → Conservación*. El cron (cada 10 min) borra lo vencido y reintenta copias y borrados que fallaron. La llamada sigue en el historial.
- **Avisa que se graba**: pon el aviso en el saludo del IVR o en el guion del asesor.

| Pieza | Dónde |
|---|---|
| Copia, borrado y conservación | `worker/src/telephony/recordings.ts` |
| API (`call-log`, `recordings/...`) | `worker/src/routes/cc-recordings.ts` |
| Pantalla y reproductor | `apps/cc/Llamadas.jsx` |

### Activar R2

1. Cloudflare → R2 → activar el servicio en la cuenta (pide una forma de pago; tiene capa gratuita).
2. Al token de GitHub (`CLOUDFLARE_API_TOKEN`), agregar el permiso **Workers R2 Storage: Edit**.
3. Volver a publicar. El workflow crea `zentekia-grabaciones-dev` (dev) o `zentekia-grabaciones` (producción).

Mientras falte, se publica igual con un aviso en el workflow y los audios se quedan en Twilio: se escuchan desde ahí y también se borran a los 90 días. Al activarlo, el cron copia los que haya. Una vez activo no le quites el permiso al token: el siguiente despliegue saldría sin R2 y los audios ya copiados no se podrían escuchar hasta regresarlo.

## IVR con datos y API del cliente (v25)

El dueño o administrador del Contact Center lo arma solo, sin que Zentekia programe nada:

1. *IVR → Conexiones a tu API*: nombre, dirección y llave (sin llave, Bearer, encabezado, usuario y contraseña, parámetro u OAuth2). **Probar** hace la llamada real y muestra la respuesta sin la llave.
2. En el IVR, *Agregar paso*:

| Paso | Qué hace |
|---|---|
| **Pedir dato** | Espera dígitos (número de cliente, pedido, NIP) con mínimo, máximo e intentos. |
| **Consultar API** | Llama a la conexión con los datos entre llaves (`/clientes/{cliente}`), dice algo mientras y guarda campos de la respuesta. Tres salidas: encontró, no encontró, no responde. «Probar» deja elegir los campos de la respuesta. |
| **Comparar** | Dos salidas según un dato (saldo mayor que 0, NIP igual al de la API…). |
| **Decir** | Lee un texto con los datos: «Tu saldo es de {saldo}». |

Siempre existen `{telefono}` (10 dígitos), `{telefono_internacional}` y `{numero_marcado}`: sirven para reconocer a quien llama sin pedirle nada.

- **El asesor ve los datos** (número de cliente, nombre, saldo) en su campaña y en Llamadas, salvo los marcados como ocultos.
- **Datos privados (NIP)**: van aparte (`cc_calls.ivr_secret`), se borran cuando la llamada sale del menú y no se muestran ni se registran en Zentekia. Las teclas pasan por Twilio, que puede conservarlas en su propio registro: usa un NIP solo para el teléfono, no la contraseña del cliente.
- **Seguridad**: solo `https` y dominios públicos (nada de localhost, IP ni redes internas), sin seguir redirecciones, con tope de tiempo y de tamaño. La llave se guarda cifrada y no se vuelve a mostrar. Pide al cliente una llave que solo consulte lo necesario.
- **Límites**: la API debe responder JSON. Si tarda más de 7 segundos, la llamada sigue por «no responde». Ese camino debe terminar en un asesor o en el buzón.
- `CC_API_TEST_ORIGIN` existe solo para las pruebas automáticas (permite una API local). No se define en dev ni en producción.

| Pieza | Dónde |
|---|---|
| Datos de la llamada | `worker/src/telephony/ivr-vars.ts` |
| Llamada a la API y sus reglas | `worker/src/lib/cc-api.ts`; rutas: `worker/src/routes/cc-api.ts` |
| Pantallas | `apps/cc/Conexiones.jsx`, `apps/cc/IvrPasos.jsx` |

## Llamadas que nadie contesta (v25)

*Campaña → Canales → Si nadie contesta*:

- **Buzón de voz**: desde una tecla del IVR, al agotarse la espera o fuera de horario. Un asesor con estado «Desconectado» no cuenta como conectado. El mensaje se escucha en Llamadas y deja un pendiente en la Agenda de la campaña.
- **Te devolvemos la llamada**: marcando 1, durante el aviso o después del tono, crea el pendiente con el número de quien llamó.
- **Llamada perdida**: con el buzón encendido, quien cuelga sin dejar nada también queda en la Agenda. Un pendiente por número; nunca se marca solo y no aplica a la lista de exclusión.
- **WhatsApp automático**: manda una plantilla a quien colgó sin ser atendido, como máximo una vez al día por número. Necesita WhatsApp conectado y una plantilla **aprobada por Meta**. La respuesta llega a la Bandeja.

Un número privado puede dejar mensaje, pero no crea pendiente ni recibe WhatsApp: no hay a dónde regresarle la llamada.

Piezas: `worker/src/lib/cc-missed.ts` y `POST /v1/tel/twilio/mailbox/:callId`.

## Plantillas por giro, Modo TV y números en el admin (v25)

- **Plantillas** (*Proyectos y campañas → Usar plantilla*): Restaurante, Cobranza y Citas. Crean campañas e IVR conectados; el IVR nace en pausa hasta escribir los textos propios del negocio (`worker/src/lib/cc-blueprints.ts`).
- **Modo TV** (*Supervisión → Modo TV*): tablero para pantalla grande, de una campaña o de todas. Solo muestra los últimos 4 dígitos de cada número.
- **Números** (panel admin): todos los números, con su cliente y a dónde entran; con Twilio conectado, también los comprados que ningún cliente usa.

## Pendiente (siguiente fase)

- Un Durable Object con alarma por campaña para el ritmo cuando no hay asesores conectados (hoy el ciclo lo dan las pantallas de los asesores cada 2 s, los webhooks y el cron cada 10 min).
- Agente de voz con IA en el IVR y en el modo automático.
- Entrantes en los reportes históricos (hoy están en Supervisión y en la bitácora de la pantalla «IVR»).
- Adaptador para operar sin Twilio (ver «Otra troncal», opción 2).
