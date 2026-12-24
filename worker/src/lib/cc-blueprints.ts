/*
  Plantillas por giro (v25): campañas con resultados, formulario, horario y buzón, y su IVR ya conectado. El IVR nace en
  pausa. Lo que depende de cada negocio (horario y dirección que se dicen por teléfono) se deja vacío a propósito: no se
  puede activar hasta escribirlo, para que nadie salga al aire con un texto de ejemplo.
*/
import { campaignConfigSchema, type CampaignConfig } from './cc-campaign'
import { ivrConfigSchema, type IvrConfig } from '../telephony/ivr'

interface Camp {
  key: string
  name: string
  config: () => CampaignConfig
}
export interface Blueprint {
  id: string
  name: string
  description: string
  /** Lo que incluye, para la tarjeta */
  includes: string[]
  /** Lo que falta por poner */
  todo: string[]
  campaigns: Camp[]
  ivr: (company: string, ids: Record<string, string>) => IvrConfig
}

const TZ = 'America/Mexico_City'
const days = (list: number[], from: string, to: string) => list.map((d) => ({ d, from, to }))
const WEEK = [1, 2, 3, 4, 5]
const field = (key: string, label: string, type: string, o: object = {}) => ({ key, label, type, ...o })
const res = (code: string, label: string, outcome: string, children: Array<[string, string]> = []) => ({ code, label, outcome, children: children.map(([c, l]) => ({ code: c, label: l })) })
const NAME = field('nombre', 'Nombre', 'text', { required: true, prop: 'name' })
const mailbox = { closed: true, busy: true, mode: 'both' }
const lost = [res('sin_contacto', 'No se logró hablar', 'no_contact', [['no_contesta', 'No contesta'], ['numero_equivocado', 'Número equivocado'], ['se_corto', 'Se cortó la llamada']]), res('volver_a_llamar', 'Volver a llamar', 'callback')]
const make = (c: object) => campaignConfigSchema.parse({ voice: true, mailbox, ...c })
const go = (id: string) => ({ type: 'campaign' as const, campaign_id: id })
const say = (text: string) => ({ text, audio_url: '' })

export const BLUEPRINTS: Blueprint[] = [
  {
    id: 'restaurante',
    name: 'Restaurante',
    description: 'Pedidos a domicilio y reservaciones por teléfono.',
    includes: ['Campañas «Pedidos» y «Reservaciones»', 'IVR con pedidos, reservaciones y horario', 'Buzón si nadie contesta'],
    todo: ['Escribe tu horario y dirección en la tecla 3 del IVR'],
    campaigns: [
      {
        key: 'pedidos', name: 'Pedidos',
        config: () => make({
          description: 'Pedidos a domicilio y para recoger.',
          schedule: { tz: TZ, days: days([0, 1, 2, 3, 4, 5, 6], '13:00', '22:00'), off_message: 'Nuestra cocina está cerrada en este momento.' },
          dialer: { mode: 'inbound' },
          dispositions: [res('pedido', 'Pedido tomado', 'effective', [['domicilio', 'A domicilio'], ['recoger', 'Para recoger']]), res('consulta', 'Consulta', 'other', [['menu_precios', 'Menú y precios'], ['estado_pedido', 'Estado de un pedido']]), res('queja', 'Queja o cambio', 'other'), ...lost],
          form: [NAME, field('entrega', 'Entrega', 'list', { options: ['A domicilio', 'Para recoger'], required: true }), field('direccion', 'Dirección y referencias', 'textarea', { show_if: { field: 'entrega', op: 'is', values: ['A domicilio'] } }), field('pedido', 'Pedido', 'textarea'), field('total', 'Total', 'number'), field('pago', 'Forma de pago', 'list', { options: ['Efectivo', 'Tarjeta', 'Transferencia'] })],
        }),
      },
      {
        key: 'reservaciones', name: 'Reservaciones',
        config: () => make({
          description: 'Reservar, cambiar o cancelar mesa.',
          schedule: { tz: TZ, days: days([0, 1, 2, 3, 4, 5, 6], '12:00', '22:00'), off_message: 'En este momento no tomamos reservaciones.' },
          dialer: { mode: 'inbound' },
          dispositions: [res('reservacion', 'Reservación', 'effective', [['nueva', 'Nueva'], ['cambio', 'Cambio de fecha u hora'], ['cancelada', 'Cancelada']]), res('sin_lugar', 'Sin lugar disponible', 'other'), ...lost],
          form: [NAME, field('fecha', 'Fecha', 'date', { required: true }), field('hora', 'Hora', 'text', { required: true }), field('personas', 'Personas', 'number', { required: true }), field('ocasion', 'Ocasión', 'list', { options: ['Ninguna', 'Cumpleaños', 'Aniversario', 'Negocios'] }), field('notas', 'Notas', 'textarea')],
        }),
      },
    ],
    ivr: (company, ids) =>
      ivrConfigSchema.parse({
        greeting: say(`Gracias por llamar a ${company}.`),
        menus: [{ id: 'principal', name: 'Menú principal', prompt: say('Para hacer un pedido, marque 1. Para reservar una mesa, marque 2. Para conocer nuestro horario y dirección, marque 3.'), options: [{ digit: '1', label: 'Pedidos', action: go(ids.pedidos!) }, { digit: '2', label: 'Reservaciones', action: go(ids.reservaciones!) }, { digit: '3', label: 'Horario y dirección', action: { type: 'message', text: '' } }] }],
        on_fail: go(ids.pedidos!),
      }),
  },
  {
    id: 'cobranza',
    name: 'Cobranza',
    description: 'Llamadas de salida para cobrar y entrada para pagos y aclaraciones.',
    includes: ['Campaña con promesa de pago y motivos', 'IVR que pide el número de cliente', 'Reintentos automáticos', 'Buzón si nadie contesta'],
    todo: ['Sube tu lista de contactos', 'Si tienes API, agrega «Consultar API» en el IVR para decir el saldo'],
    campaigns: [
      {
        key: 'cobranza', name: 'Cobranza',
        config: () => make({
          description: 'Recuperación de cartera, pagos y aclaraciones.',
          schedule: { tz: TZ, days: [...days(WEEK, '09:00', '19:00'), ...days([6], '09:00', '14:00')], off_message: 'En este momento nuestras oficinas están cerradas.' },
          dialer: { mode: 'progressive', retries: 4, retry_gap_min: 180, daily_max: 2, auto_codes: { no_answer: 'sin_contacto/no_contesta' } },
          dispositions: [res('promesa_pago', 'Promesa de pago', 'effective', [['total', 'Pago total'], ['parcial', 'Pago parcial'], ['convenio', 'Convenio']]), res('ya_pago', 'Dice que ya pagó', 'effective'), res('no_puede_pagar', 'No puede pagar', 'other', [['sin_empleo', 'Sin empleo'], ['enfermedad', 'Enfermedad'], ['otro', 'Otro motivo']]), res('aclaracion', 'No reconoce el adeudo', 'other'), res('tercero', 'Contestó otra persona', 'no_contact', [['recado', 'Se dejó recado'], ['no_lo_conoce', 'No lo conoce']]), ...lost],
          form: [NAME, field('numero_cliente', 'Número de cliente', 'text'), field('monto_prometido', 'Monto prometido', 'number'), field('fecha_promesa', 'Fecha de la promesa', 'date'), field('forma_pago', 'Forma de pago', 'list', { options: ['Transferencia', 'Depósito', 'Tarjeta', 'Efectivo en sucursal'] }), field('notas', 'Notas', 'textarea')],
        }),
      },
    ],
    ivr: (company, ids) =>
      ivrConfigSchema.parse({
        greeting: say(`Gracias por llamar a ${company}.`),
        menus: [{ id: 'principal', name: 'Menú principal', prompt: say('Para pagos o información de su cuenta, marque 1. Para una aclaración, marque 2. Para que le devolvamos la llamada, marque 3.'), options: [{ digit: '1', label: 'Pagos y cuenta', action: { type: 'step', step_id: 'pedir_cliente' } }, { digit: '2', label: 'Aclaraciones', action: go(ids.cobranza!) }, { digit: '3', label: 'Que me llamen', action: { type: 'mailbox', campaign_id: ids.cobranza! } }] }],
        steps: [{ id: 'pedir_cliente', name: 'Pedir número de cliente', kind: 'ask', var: 'cliente', label: 'Número de cliente', prompt: say('Marque su número de cliente y al terminar la tecla gato.'), min: 3, max: 12, next: go(ids.cobranza!), fail: go(ids.cobranza!) }],
        on_fail: go(ids.cobranza!),
      }),
  },
  {
    id: 'citas',
    name: 'Citas',
    description: 'Consultorios, clínicas, estéticas y talleres: agendar, confirmar y cancelar.',
    includes: ['Campaña con citas y motivos de cancelación', 'IVR para agendar, cambiar y ubicación', 'Buzón si nadie contesta'],
    todo: ['Escribe tu dirección en la tecla 3 del IVR', 'Cambia la lista de servicios en Formularios'],
    campaigns: [
      {
        key: 'citas', name: 'Citas',
        config: () => make({
          description: 'Agendar, confirmar, cambiar y cancelar citas.',
          schedule: { tz: TZ, days: [...days(WEEK, '09:00', '19:00'), ...days([6], '09:00', '14:00')], off_message: 'En este momento estamos cerrados.' },
          dialer: { mode: 'preview', redial: { enabled: false } },
          dispositions: [res('cita', 'Cita', 'effective', [['agendada', 'Agendada'], ['confirmada', 'Confirmada'], ['reprogramada', 'Reprogramada']]), res('cancelada', 'Cancelada', 'other', [['por_cliente', 'Por el cliente'], ['por_nosotros', 'Por nosotros']]), res('informes', 'Solo pidió informes', 'other', [['precio', 'Precio'], ['servicios', 'Servicios'], ['ubicacion', 'Ubicación']]), ...lost],
          form: [NAME, field('servicio', 'Servicio', 'list', { required: true, options: ['Primera vez', 'Seguimiento', 'Otro'] }), field('fecha_cita', 'Fecha de la cita', 'date'), field('hora_cita', 'Hora', 'text'), field('con_quien', 'Con quién', 'text'), field('notas', 'Notas', 'textarea')],
        }),
      },
    ],
    ivr: (company, ids) =>
      ivrConfigSchema.parse({
        greeting: say(`Gracias por llamar a ${company}.`),
        menus: [{ id: 'principal', name: 'Menú principal', prompt: say('Para agendar una cita, marque 1. Para confirmar, cambiar o cancelar, marque 2. Para conocer nuestra dirección, marque 3.'), options: [{ digit: '1', label: 'Agendar', action: go(ids.citas!) }, { digit: '2', label: 'Confirmar o cambiar', action: go(ids.citas!) }, { digit: '3', label: 'Dirección', action: { type: 'message', text: '' } }] }],
        on_fail: go(ids.citas!),
      }),
  },
]
