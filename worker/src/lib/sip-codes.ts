/*
  Códigos con los que la red telefónica dice por qué no entró una llamada. Lo usan el marcador (reintento por código),
  el historial y la pantalla de la campaña.

  Solo el código SIP llega con cada llamada: Twilio lo manda como SipResponseCode en el aviso de que terminó. Las causas
  Q.850 (red fija) y GSM/3GPP (red celular) no vienen en ese aviso, así que sirven de equivalencia y no de regla.

  Fuentes: SIP, registro de IANA (sip-parameters) · Q.850, UIT-T · GSM, 3GPP TS 24.008 anexo H · equivalencia causa → SIP,
  RFC 3398 §7.2.4.1. Grupos, explicaciones y valores recomendados son de Zentekia.
*/

export type SipGroup = 'no_answer' | 'busy' | 'network' | 'rejected' | 'number' | 'line' | 'protocol'

export const SIP_GROUPS: Array<{ key: SipGroup; title: string; hint: string }> = [
  { key: 'no_answer', title: 'No contesta o no está disponible', hint: 'El número existe. Vale la pena insistir.' },
  { key: 'busy', title: 'Ocupado', hint: 'Está en otra llamada.' },
  { key: 'network', title: 'Red saturada o falla temporal', hint: 'La llamada no llegó a la persona. Conviene insistir pronto.' },
  { key: 'rejected', title: 'Rechazada', hint: 'La persona o su operador no quiso la llamada. Insistir puede hacer que marquen tu número como spam.' },
  { key: 'number', title: 'Número inexistente o mal escrito', hint: 'Insistir no sirve: hay que corregir el número.' },
  { key: 'line', title: 'Permisos o configuración de tu línea', hint: 'El problema no es del contacto. Si se repite, revisa la cuenta, el país permitido y la troncal.' },
  { key: 'protocol', title: 'Errores técnicos poco comunes', hint: 'Fallas entre equipos. Casi nunca aparecen.' },
]

export interface SipCode {
  code: number
  /** Nombre oficial */
  name: string
  label: string
  group: SipGroup
  /** De los que se ven a diario; los demás salen con «Ver todos» */
  common?: boolean
}

const c = (group: SipGroup, code: number, name: string, label: string, common = false): SipCode => ({ code, name, label, group, common })

/** Todas las respuestas SIP con las que puede fallar una llamada (4xx, 5xx y 6xx) */
export const SIP_CODES: SipCode[] = [
  c('no_answer', 408, 'Request Timeout', 'Nadie respondió a tiempo', true),
  c('no_answer', 480, 'Temporarily Unavailable', 'No disponible: apagado, sin señal o no contesta', true),
  c('no_answer', 487, 'Request Terminated', 'Timbró y se acabó el tiempo sin contestar', true),
  c('busy', 486, 'Busy Here', 'Ocupado', true),
  c('busy', 600, 'Busy Everywhere', 'Ocupado en todas sus líneas', true),
  c('network', 500, 'Server Internal Error', 'Falla interna del operador', true),
  c('network', 502, 'Bad Gateway', 'Falla entre operadores', true),
  c('network', 503, 'Service Unavailable', 'Red congestionada o sin líneas libres', true),
  c('network', 504, 'Server Time-out', 'El operador de destino no respondió', true),
  c('network', 430, 'Flow Failed', 'Se cayó la conexión con el destino'),
  c('network', 580, 'Precondition Failure', 'No hubo recursos de red para la llamada'),
  c('rejected', 603, 'Decline', 'La persona rechazó la llamada', true),
  c('rejected', 607, 'Unwanted', 'La persona la marcó como no deseada', true),
  c('rejected', 608, 'Rejected', 'Un filtro del operador la bloqueó', true),
  c('rejected', 433, 'Anonymity Disallowed', 'No acepta llamadas con número oculto'),
  c('number', 404, 'Not Found', 'El número no existe', true),
  c('number', 410, 'Gone', 'El número cambió o se dio de baja', true),
  c('number', 484, 'Address Incomplete', 'Número incompleto', true),
  c('number', 604, 'Does Not Exist Anywhere', 'El número no existe en ninguna red', true),
  c('number', 416, 'Unsupported URI Scheme', 'Formato de número no reconocido'),
  c('number', 485, 'Ambiguous', 'El número coincide con varios destinos'),
  c('line', 401, 'Unauthorized', 'La línea no está autorizada', true),
  c('line', 402, 'Payment Required', 'Reservado para cobro o saldo'),
  c('line', 403, 'Forbidden', 'El operador no permite la llamada', true),
  c('line', 407, 'Proxy Authentication Required', 'Falta autenticar la troncal', true),
  c('line', 428, 'Use Identity Header', 'Falta la identidad de quien llama'),
  c('line', 429, 'Provide Referrer Identity', 'Falta la identidad de quien transfiere'),
  c('line', 436, 'Bad Identity Info', 'No se pudo comprobar la identidad de quien llama'),
  c('line', 437, 'Unsupported Credential', 'Certificado de identidad no aceptado'),
  c('line', 438, 'Invalid Identity Header', 'La identidad de quien llama no es válida'),
  c('line', 488, 'Not Acceptable Here', 'Audio (códec) no compatible', true),
  c('line', 606, 'Not Acceptable', 'El destino no acepta ese tipo de llamada'),
  c('protocol', 400, 'Bad Request', 'Solicitud mal formada'),
  c('protocol', 405, 'Method Not Allowed', 'Operación no permitida'),
  c('protocol', 406, 'Not Acceptable', 'Respuesta no aceptable'),
  c('protocol', 412, 'Conditional Request Failed', 'No se cumplió una condición'),
  c('protocol', 413, 'Request Entity Too Large', 'Solicitud demasiado grande'),
  c('protocol', 414, 'Request-URI Too Long', 'Dirección demasiado larga'),
  c('protocol', 415, 'Unsupported Media Type', 'Tipo de contenido no aceptado'),
  c('protocol', 417, 'Unknown Resource-Priority', 'Prioridad desconocida'),
  c('protocol', 420, 'Bad Extension', 'Extensión no aceptada'),
  c('protocol', 421, 'Extension Required', 'Falta una extensión'),
  c('protocol', 422, 'Session Interval Too Small', 'Intervalo de sesión muy corto'),
  c('protocol', 423, 'Interval Too Brief', 'Intervalo muy corto'),
  c('protocol', 424, 'Bad Location Information', 'Ubicación no válida'),
  c('protocol', 425, 'Bad Alert Message', 'Mensaje de alerta no válido'),
  c('protocol', 439, 'First Hop Lacks Outbound Support', 'El primer equipo no acepta conexiones salientes'),
  c('protocol', 440, 'Max-Breadth Exceeded', 'Demasiadas ramificaciones'),
  c('protocol', 469, 'Bad Info Package', 'Paquete de información no válido'),
  c('protocol', 470, 'Consent Needed', 'Falta el consentimiento del destino'),
  c('protocol', 481, 'Call/Transaction Does Not Exist', 'La llamada ya no existe'),
  c('protocol', 482, 'Loop Detected', 'La llamada dio vueltas entre equipos'),
  c('protocol', 483, 'Too Many Hops', 'Pasó por demasiados equipos'),
  c('protocol', 489, 'Bad Event', 'Evento no reconocido'),
  c('protocol', 491, 'Request Pending', 'Había otra solicitud en curso'),
  c('protocol', 493, 'Undecipherable', 'No se pudo descifrar'),
  c('protocol', 494, 'Security Agreement Required', 'Falta un acuerdo de seguridad'),
  c('protocol', 501, 'Not Implemented', 'Función no disponible en el operador'),
  c('protocol', 505, 'Version Not Supported', 'Versión de SIP no aceptada'),
  c('protocol', 513, 'Message Too Large', 'Mensaje demasiado grande'),
  c('protocol', 555, 'Push Notification Service Not Supported', 'Servicio de avisos no disponible'),
]

/** No son fallas: avisan cómo va la llamada o a dónde se desvía. Solo como referencia */
export const SIP_INFO: Array<[code: number, name: string, label: string]> = [
  [100, 'Trying', 'Intentando'],
  [180, 'Ringing', 'Timbrando'],
  [181, 'Call Is Being Forwarded', 'Desviando la llamada'],
  [182, 'Queued', 'En espera'],
  [183, 'Session Progress', 'En progreso'],
  [199, 'Early Dialog Terminated', 'Terminó un intento previo'],
  [200, 'OK', 'Contestada'],
  [202, 'Accepted', 'Aceptada (en desuso)'],
  [204, 'No Notification', 'Sin aviso'],
  [300, 'Multiple Choices', 'Varios destinos posibles'],
  [301, 'Moved Permanently', 'Cambió de dirección'],
  [302, 'Moved Temporarily', 'Desvío temporal'],
  [305, 'Use Proxy', 'Debe pasar por otro equipo'],
  [380, 'Alternative Service', 'Servicio alternativo'],
]

export interface Cause {
  code: number
  /** Nombre en Q.850; null = esa causa solo existe en GSM */
  q850: string | null
  /** Nombre en GSM; true = el mismo significado que en Q.850; null = no existe en GSM */
  gsm: string | true | null
  label: string
  /** Código SIP al que se traduce; vacío = la norma no le asigna uno propio */
  sip: number[]
}
const q = (code: number, q850: string | null, gsm: string | true | null, label: string, ...sip: number[]): Cause => ({ code, q850, gsm, label, sip })

export const CAUSES: Cause[] = [
  q(1, 'Unallocated (unassigned) number', true, 'Número no asignado', 404),
  q(2, 'No route to specified transit network', null, 'Sin ruta a la red de tránsito', 404),
  q(3, 'No route to destination', true, 'Sin ruta al destino', 404),
  q(4, 'Send special information tone', null, 'Tono de información especial'),
  q(5, 'Misdialled trunk prefix', null, 'Prefijo mal marcado'),
  q(6, 'Channel unacceptable', true, 'Canal no aceptable'),
  q(7, 'Call awarded, delivered in an established channel', null, 'Entregada en un canal ya abierto'),
  q(8, 'Preemption', 'Operator determined barring', 'Q.850: canal retirado por prioridad. GSM: línea bloqueada por su operador'),
  q(9, 'Preemption, circuit reserved for reuse', null, 'Canal reservado por prioridad'),
  q(13, null, 'Call completed elsewhere', 'Contestada en otro equipo'),
  q(16, 'Normal call clearing', true, 'Colgaron normalmente'),
  q(17, 'User busy', true, 'Ocupado', 486),
  q(18, 'No user responding', true, 'El equipo no responde', 408),
  q(19, 'No answer from user (user alerted)', true, 'Timbró y no contestó', 480),
  q(20, 'Subscriber absent', null, 'Apagado o sin señal', 480),
  q(21, 'Call rejected', true, 'Llamada rechazada', 403, 603),
  q(22, 'Number changed', true, 'El número cambió', 410),
  q(23, 'Redirection to new destination', null, 'Desviada a otro destino', 410),
  q(24, null, 'Call rejected due to feature at the destination', 'Rechazada por una función del destino'),
  q(25, 'Exchange routing error', 'Pre-emption', 'Q.850: error de ruta en la central. GSM: retirada por prioridad'),
  q(26, 'Non-selected user clearing', true, 'La tomó otro equipo', 404),
  q(27, 'Destination out of order', true, 'Destino fuera de servicio', 502),
  q(28, 'Invalid number format (address incomplete)', true, 'Número incompleto o mal escrito', 484),
  q(29, 'Facility rejected', true, 'Función rechazada', 501),
  q(30, 'Response to STATUS ENQUIRY', true, 'Respuesta a consulta de estado'),
  q(31, 'Normal, unspecified', true, 'Terminó sin más detalle', 480),
  q(34, 'No circuit/channel available', true, 'Congestión: sin líneas libres', 503),
  q(38, 'Network out of order', true, 'Red fuera de servicio', 503),
  q(39, 'Permanent frame mode connection out of service', null, 'Conexión permanente fuera de servicio'),
  q(40, 'Permanent frame mode connection operational', null, 'Conexión permanente en servicio'),
  q(41, 'Temporary failure', true, 'Falla temporal', 503),
  q(42, 'Switching equipment congestion', true, 'Congestión en la central', 503),
  q(43, 'Access information discarded', true, 'Se descartó información de acceso'),
  q(44, 'Requested circuit/channel not available', true, 'El canal pedido no está libre'),
  q(46, 'Precedence call blocked', null, 'Bloqueada por prioridad'),
  q(47, 'Resource unavailable, unspecified', true, 'Sin recursos en la red', 503),
  q(49, 'Quality of service unavailable', true, 'Calidad de servicio no disponible'),
  q(50, 'Requested facility not subscribed', true, 'Servicio no contratado'),
  q(53, 'Outgoing calls barred within CUG', null, 'Salientes bloqueadas en su grupo cerrado'),
  q(55, 'Incoming calls barred within CUG', true, 'Entrantes bloqueadas en su grupo cerrado', 403),
  q(57, 'Bearer capability not authorized', true, 'Tipo de llamada no autorizado', 403),
  q(58, 'Bearer capability not presently available', true, 'Tipo de llamada no disponible ahora', 503),
  q(62, 'Inconsistency in outgoing access information', null, 'Datos de acceso inconsistentes'),
  q(63, 'Service or option not available, unspecified', true, 'Servicio no disponible'),
  q(65, 'Bearer capability not implemented', true, 'Tipo de llamada no soportado', 488),
  q(66, 'Channel type not implemented', null, 'Tipo de canal no soportado'),
  q(68, null, 'ACM equal to or greater than ACMmax', 'Se acabó el saldo o el límite de consumo'),
  q(69, 'Requested facility not implemented', true, 'Función no soportada'),
  q(70, 'Only restricted digital information available', true, 'Solo datos restringidos', 488),
  q(79, 'Service or option not implemented, unspecified', true, 'Servicio no soportado', 501),
  q(81, 'Invalid call reference value', true, 'Referencia de llamada no válida'),
  q(82, 'Identified channel does not exist', null, 'El canal no existe'),
  q(83, 'A suspended call exists, but this identity does not', null, 'Llamada suspendida con otra identidad'),
  q(84, 'Call identity in use', null, 'Identidad de llamada en uso'),
  q(85, 'No call suspended', null, 'No hay llamada suspendida'),
  q(86, 'Call having the requested identity has been cleared', null, 'Esa llamada ya terminó'),
  q(87, 'User not member of CUG', true, 'No pertenece al grupo cerrado', 403),
  q(88, 'Incompatible destination', true, 'Destino incompatible', 503),
  q(90, 'Non-existent CUG', null, 'El grupo cerrado no existe'),
  q(91, 'Invalid transit network selection', true, 'Red de tránsito no válida'),
  q(95, 'Invalid message, unspecified', true, 'Mensaje no válido'),
  q(96, 'Mandatory information element is missing', true, 'Falta un dato obligatorio'),
  q(97, 'Message type non-existent or not implemented', true, 'Tipo de mensaje no soportado'),
  q(98, 'Message type not compatible with call state or non-existent', true, 'Mensaje fuera de lugar'),
  q(99, 'Information element non-existent or not implemented', true, 'Dato no soportado'),
  q(100, 'Invalid information element contents', true, 'Contenido de un dato no válido'),
  q(101, 'Message not compatible with call state', true, 'Mensaje no compatible con el estado de la llamada'),
  q(102, 'Recovery on timer expiry', true, 'Se agotó el tiempo de espera de la red', 504),
  q(103, 'Parameter non-existent, passed on', null, 'Parámetro desconocido, se dejó pasar'),
  q(110, 'Message with unrecognized parameter, discarded', null, 'Mensaje descartado por parámetro desconocido'),
  q(111, 'Protocol error, unspecified', true, 'Error de protocolo', 500),
  q(127, 'Interworking, unspecified', true, 'Falla entre redes, sin detalle', 500),
]

const BY_CODE = new Map(SIP_CODES.map((x) => [x.code, x]))
export const sipCode = (code: number | null | undefined): SipCode | null => (code == null ? null : (BY_CODE.get(code) ?? null))
/** Causas Q.850/GSM que se traducen a ese código SIP */
export const causesOf = (code: number) => CAUSES.filter((x) => x.sip.includes(code)).map((x) => x.code)

export interface RetryCode {
  retry: boolean
  /** Minutos; null = la espera general de la campaña */
  gap_min: number | null
}
const no: RetryCode = { retry: false, gap_min: null }
const soon: RetryCode = { retry: true, gap_min: 15 }
/** Con lo que nace una campaña nueva; en las que ya existen se aplica solo si alguien lo pide */
export const RECOMMENDED_CODES: Record<string, RetryCode> = { 500: soon, 502: soon, 503: soon, 504: soon, 403: no, 404: no, 410: no, 484: no, 603: no, 604: no, 607: no, 608: no }
