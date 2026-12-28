/*
  Esquema de D1. Se crea solo la primera vez (no hay que correr SQL a mano).
  Regla: toda tabla con datos de un cliente lleva tenant_id NOT NULL e índice compuesto.
  Importes en micro-USD (1 USD = 1,000,000) como enteros.
*/
import { fillNames } from '../lib/contact-fields'
import { RETIRED_HOSTED, SEED_MODELS } from './seed'

const DDL = [
  `CREATE TABLE IF NOT EXISTS tenants (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    plan_id TEXT NOT NULL DEFAULT 'basico',
    monthly_limit_micro INTEGER NOT NULL DEFAULT 0,
    currency TEXT NOT NULL DEFAULT 'USD',
    limit_behavior TEXT NOT NULL DEFAULT 'block',
    enabled_models TEXT NOT NULL DEFAULT '[]',
    retention_days INTEGER NOT NULL DEFAULT 90,
    suspended_message TEXT,
    fallback_to_hosted INTEGER NOT NULL DEFAULT 0,
    turnstile INTEGER NOT NULL DEFAULT 0,
    data_key_enc TEXT,
    onboarded INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    tenant_id TEXT,
    email TEXT NOT NULL,
    name TEXT,
    role TEXT NOT NULL,
    password_hash TEXT,
    totp_secret_enc TEXT,
    totp_enabled INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'invited',
    created_at INTEGER NOT NULL,
    last_login_at INTEGER
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_users_tenant_email ON users(COALESCE(tenant_id, ''), email)`,
  `CREATE TABLE IF NOT EXISTS sessions (
    id_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    tenant_id TEXT,
    kind TEXT NOT NULL,
    csrf TEXT NOT NULL,
    mfa_ok INTEGER NOT NULL DEFAULT 0,
    impersonator_id TEXT,
    read_only INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    ip TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS ix_sessions_user ON sessions(user_id)`,
  `CREATE TABLE IF NOT EXISTS one_time_tokens (
    token_hash TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    user_id TEXT,
    tenant_id TEXT,
    data TEXT,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    name TEXT NOT NULL,
    system_prompt TEXT NOT NULL DEFAULT '',
    welcome_message TEXT NOT NULL DEFAULT '',
    language TEXT NOT NULL DEFAULT 'es',
    temperature REAL NOT NULL DEFAULT 0.4,
    model_id TEXT NOT NULL,
    provider_key_id TEXT,
    config_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS ix_agents_tenant ON agents(tenant_id, id)`,
  `CREATE TABLE IF NOT EXISTS widget_configs (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    widget_key TEXT NOT NULL UNIQUE,
    allowed_origins TEXT NOT NULL DEFAULT '[]',
    theme_json TEXT NOT NULL DEFAULT '{}',
    logo_data TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS ix_widget_tenant ON widget_configs(tenant_id, id)`,
  `CREATE TABLE IF NOT EXISTS provider_keys (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    secret_enc TEXT NOT NULL,
    last4 TEXT NOT NULL,
    base_url TEXT,
    model_name TEXT,
    status TEXT NOT NULL DEFAULT 'untested',
    tested_at INTEGER,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS ix_pkeys_tenant ON provider_keys(tenant_id, provider)`,
  `CREATE TABLE IF NOT EXISTS kb_sources (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    type TEXT NOT NULL,
    name TEXT NOT NULL,
    url TEXT,
    status TEXT NOT NULL DEFAULT 'queued',
    error TEXT,
    r2_key TEXT,
    raw_text TEXT,
    tokens_est INTEGER NOT NULL DEFAULT 0,
    chunk_count INTEGER NOT NULL DEFAULT 0,
    recrawl_count INTEGER NOT NULL DEFAULT 0,
    recrawl_period TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS ix_kbs_tenant ON kb_sources(tenant_id, agent_id)`,
  `CREATE INDEX IF NOT EXISTS ix_kbs_status ON kb_sources(status)`,
  `CREATE TABLE IF NOT EXISTS kb_chunks (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    title TEXT,
    text TEXT NOT NULL,
    vector_id TEXT,
    embedded INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS ix_kbc_tenant ON kb_chunks(tenant_id, agent_id)`,
  `CREATE INDEX IF NOT EXISTS ix_kbc_source ON kb_chunks(tenant_id, source_id, seq)`,
  `CREATE INDEX IF NOT EXISTS ix_kbc_pending ON kb_chunks(embedded, tenant_id)`,
  `CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    visitor_id TEXT NOT NULL,
    origin TEXT,
    country TEXT,
    title TEXT,
    started_at INTEGER NOT NULL,
    last_message_at INTEGER NOT NULL,
    message_count INTEGER NOT NULL DEFAULT 0,
    ended_at INTEGER,
    ended_by TEXT,
    rating INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS ix_conv_tenant ON conversations(tenant_id, last_message_at DESC)`,
  `CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    tokens_in INTEGER NOT NULL DEFAULT 0,
    tokens_out INTEGER NOT NULL DEFAULT 0,
    model_id TEXT,
    estimated INTEGER NOT NULL DEFAULT 0,
    feedback INTEGER,
    sources_json TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS ix_msg_tenant_conv ON messages(tenant_id, conversation_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS models (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    model_name TEXT NOT NULL,
    display_name TEXT NOT NULL,
    type TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    context_window INTEGER NOT NULL DEFAULT 32000,
    sort INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS price_list (
    id TEXT PRIMARY KEY,
    model_id TEXT NOT NULL,
    input_per_1m_micro INTEGER NOT NULL DEFAULT 0,
    output_per_1m_micro INTEGER NOT NULL DEFAULT 0,
    fee_input_per_1m_micro INTEGER NOT NULL DEFAULT 0,
    fee_output_per_1m_micro INTEGER NOT NULL DEFAULT 0,
    effective_from INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS ix_price_model ON price_list(model_id, effective_from DESC)`,
  `CREATE TABLE IF NOT EXISTS tenant_price_overrides (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    input_per_1m_micro INTEGER,
    output_per_1m_micro INTEGER,
    fee_input_per_1m_micro INTEGER,
    fee_output_per_1m_micro INTEGER,
    discount_pct INTEGER,
    effective_from INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS ix_override_tenant ON tenant_price_overrides(tenant_id, model_id, effective_from DESC)`,
  `CREATE TABLE IF NOT EXISTS usage_ledger (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    message_id TEXT,
    conversation_id TEXT,
    model_id TEXT NOT NULL,
    model_type TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'chat',
    tokens_in INTEGER NOT NULL,
    tokens_out INTEGER NOT NULL,
    cost_micro INTEGER NOT NULL,
    price_version TEXT NOT NULL,
    estimated INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS ix_ledger_tenant ON usage_ledger(tenant_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS statements (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    period TEXT NOT NULL,
    tokens_in INTEGER NOT NULL DEFAULT 0,
    tokens_out INTEGER NOT NULL DEFAULT 0,
    total_micro INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'draft',
    lines_json TEXT NOT NULL DEFAULT '[]',
    generated_at INTEGER NOT NULL,
    paid_at INTEGER
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_statements ON statements(tenant_id, period)`,
  `CREATE TABLE IF NOT EXISTS audit_log (
    id TEXT PRIMARY KEY,
    actor_id TEXT,
    actor_email TEXT,
    tenant_id TEXT,
    action TEXT NOT NULL,
    detail TEXT,
    ip TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS ix_audit_created ON audit_log(created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS ix_audit_tenant ON audit_log(tenant_id, created_at DESC)`,
  // Auditoría inmutable: la base rechaza cualquier cambio o borrado
  `CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log es inmutable'); END`,
  `CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log es inmutable'); END`,
  `CREATE TABLE IF NOT EXISTS alerts (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    period TEXT NOT NULL,
    message TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    read_at INTEGER
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_alerts ON alerts(tenant_id, kind, period)`,
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)`,
  `CREATE TABLE IF NOT EXISTS voice_calls (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    visitor_id TEXT NOT NULL,
    origin TEXT,
    conversation_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS ix_voice_pending ON voice_calls(status, created_at)`,
]

const SCHEMA_VERSION = '29'

let ready: Promise<void> | null = null

export function ensureSchema(db: D1Database): Promise<void> {
  if (!ready) {
    ready = (async () => {
      const v = await db
        .prepare("SELECT v FROM meta WHERE k = 'schema'")
        .first<{ v: string }>()
        .catch(() => null)
      if (v?.v === SCHEMA_VERSION) return
      await migrateLegacy(db)
      await db.batch(DDL.map((s) => db.prepare(s)))
      await migrateV2(db)
      await migrateV3(db)
      await migrateV4(db)
      await migrateV5(db)
      await migrateV6(db)
      await migrateV7(db)
      await migrateV8(db)
      await migrateV9(db)
      await migrateV10(db)
      // v11: productos por cliente (agentes virtuales y contact center con licencias)
      const tc = await db.prepare('PRAGMA table_info(tenants)').all<{ name: string }>()
      if (!tc.results.some((c) => c.name === 'products_json')) await db.prepare('ALTER TABLE tenants ADD COLUMN products_json TEXT').run()
      await migrateV12(db)
      await migrateV13(db)
      await migrateV14(db)
      await migrateV15(db)
      await migrateV16(db)
      await migrateV17(db)
      // v18: correo de recuperación de los administradores que entran con usuario (auth/recovery.ts)
      await addColumns(db, 'users', [['recovery_email', 'TEXT']])
      await migrateV19(db)
      await migrateV20(db)
      await migrateV21(db)
      await migrateV22(db)
      await migrateV23(db)
      await migrateV24(db)
      await migrateV25(db)
      await migrateV26(db)
      // v27: código SIP con el que terminó cada llamada saliente (lib/sip-codes.ts)
      await addColumns(db, 'cc_calls', [['sip_code', 'INTEGER']])
      // v28: a los contactos sin nombre, el que ya se había capturado en el formulario
      await fillNames(db, (await db.prepare("SELECT id, tenant_id, config_json FROM cc_campaigns WHERE json_array_length(config_json, '$.form') > 0 ORDER BY updated_at DESC").all<{ id: string; tenant_id: string; config_json: string }>()).results)
      await migrateV29(db)
      await seedModels(db)
      await db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('schema', ?)").bind(SCHEMA_VERSION).run()
    })().catch((e) => {
      ready = null
      throw e
    })
  }
  return ready
}

/** La versión anterior (un solo cliente) usaba conversations/messages/prompts sin tenant_id.
 *  Se renombran a legacy_* para no perder nada y no chocar con el esquema nuevo. */
async function migrateLegacy(db: D1Database) {
  for (const t of ['conversations', 'messages']) {
    const cols = await db.prepare(`PRAGMA table_info(${t})`).all<{ name: string }>()
    if (cols.results.length && !cols.results.some((c) => c.name === 'tenant_id')) {
      await db.prepare(`ALTER TABLE ${t} RENAME TO legacy_${t}`).run()
    }
  }
  const p = await db.prepare(`PRAGMA table_info(prompts)`).all<{ name: string }>()
  if (p.results.length) await db.prepare('ALTER TABLE prompts RENAME TO legacy_prompts').run()
}

/** v2: cierre de conversación por el visitante (ended_at, ended_by, rating) */
async function migrateV2(db: D1Database) {
  const cols = await db.prepare('PRAGMA table_info(conversations)').all<{ name: string }>()
  const have = new Set(cols.results.map((c) => c.name))
  for (const [name, type] of [['ended_at', 'INTEGER'], ['ended_by', 'TEXT'], ['rating', 'INTEGER']] as const) {
    if (!have.has(name)) await db.prepare(`ALTER TABLE conversations ADD COLUMN ${name} ${type}`).run()
  }
}

/** v3: canal de la conversación (null = chat, 'voice' = llamada) */
async function migrateV3(db: D1Database) {
  const cols = await db.prepare('PRAGMA table_info(conversations)').all<{ name: string }>()
  if (!cols.results.some((c) => c.name === 'channel')) await db.prepare('ALTER TABLE conversations ADD COLUMN channel TEXT').run()
}

/** v4: resumen y prospecto de cada conversación (lo llena el análisis con IA) */
async function migrateV4(db: D1Database) {
  const cols = await db.prepare('PRAGMA table_info(conversations)').all<{ name: string }>()
  const have = new Set(cols.results.map((c) => c.name))
  const add: Array<[string, string]> = [
    ['summary', 'TEXT'],
    ['lead_status', 'TEXT'], // hot · warm · cold · none
    ['lead_score', 'INTEGER'],
    ['lead_stage', "TEXT NOT NULL DEFAULT 'new'"], // new · contacted · won · lost (lo mueve el cliente)
    ['contact_name', 'TEXT'],
    ['contact_email', 'TEXT'],
    ['contact_phone', 'TEXT'],
    ['contact_company', 'TEXT'],
    ['interest', 'TEXT'],
    ['next_step', 'TEXT'],
    ['analyzed_at', 'INTEGER'],
    ['analysis_attempts', 'INTEGER NOT NULL DEFAULT 0'],
    ['lead_notified', 'INTEGER NOT NULL DEFAULT 0'],
  ]
  for (const [name, type] of add) {
    if (!have.has(name)) await db.prepare(`ALTER TABLE conversations ADD COLUMN ${name} ${type}`).run()
  }
  await db.prepare('CREATE INDEX IF NOT EXISTS ix_conv_lead ON conversations(tenant_id, lead_status, last_message_at DESC)').run()
  await db.prepare('CREATE INDEX IF NOT EXISTS ix_conv_pending ON conversations(analyzed_at, last_message_at)').run()
}

/** v5: cobro por mensaje (chat) y por minuto (voz).
 *  - tenants.price_*_micro: precio especial del cliente (null = usa el general, guardado en meta).
 *  - usage_ledger: qué se cobró (billing), cuántas unidades (1 mensaje o N segundos), a qué precio,
 *    y cuánto habría costado por tokens (para comparar en el admin). */
async function migrateV5(db: D1Database) {
  const tcols = await db.prepare('PRAGMA table_info(tenants)').all<{ name: string }>()
  const th = new Set(tcols.results.map((c) => c.name))
  for (const name of ['price_message_micro', 'price_minute_micro']) {
    if (!th.has(name)) await db.prepare(`ALTER TABLE tenants ADD COLUMN ${name} INTEGER`).run()
  }
  const lcols = await db.prepare('PRAGMA table_info(usage_ledger)').all<{ name: string }>()
  const lh = new Set(lcols.results.map((c) => c.name))
  const add: Array<[string, string]> = [
    ['billing', 'TEXT'], // message · minute · token · included
    ['units', 'INTEGER'], // mensajes: 1 · voz: segundos
    ['unit_price_micro', 'INTEGER'], // por mensaje o por minuto
    ['token_cost_micro', 'INTEGER'], // lo que habría costado por tokens
  ]
  for (const [name, type] of add) {
    if (!lh.has(name)) await db.prepare(`ALTER TABLE usage_ledger ADD COLUMN ${name} ${type}`).run()
  }
}

/** v6: tokens incluidos por mensaje (especial del cliente; null = el general) y excedente cobrado */
async function migrateV6(db: D1Database) {
  const tcols = await db.prepare('PRAGMA table_info(tenants)').all<{ name: string }>()
  const th = new Set(tcols.results.map((c) => c.name))
  for (const name of ['msg_included_in', 'msg_included_out']) {
    if (!th.has(name)) await db.prepare(`ALTER TABLE tenants ADD COLUMN ${name} INTEGER`).run()
  }
  const lcols = await db.prepare('PRAGMA table_info(usage_ledger)').all<{ name: string }>()
  if (!lcols.results.some((c) => c.name === 'overage_micro')) await db.prepare('ALTER TABLE usage_ledger ADD COLUMN overage_micro INTEGER').run()
}

/** v7: precios de reventa del cliente (lo que él cobra a sus clientes) */
async function migrateV7(db: D1Database) {
  const tcols = await db.prepare('PRAGMA table_info(tenants)').all<{ name: string }>()
  if (!tcols.results.some((c) => c.name === 'resale_json')) await db.prepare('ALTER TABLE tenants ADD COLUMN resale_json TEXT').run()
}

/**
 * v8: nuevos modelos hosted de Workers AI y retiro de Qwen3 30B (Cloudflare lo apaga el 20/11/2026).
 * Solo actúa en bases que ya tienen modelos; en una instalación nueva lo hace seedModels.
 */
async function migrateV8(db: D1Database) {
  const n = await db.prepare('SELECT COUNT(*) AS n FROM models').first<{ n: number }>()
  if (!n || n.n === 0) return
  const t = Date.now()
  const stmts: D1PreparedStatement[] = []
  for (const [i, m] of SEED_MODELS.entries()) {
    if (m.type !== 'hosted') continue
    const exists = await db.prepare('SELECT id FROM models WHERE id = ?').bind(m.id).first()
    if (exists) continue
    stmts.push(
      db
        .prepare('INSERT INTO models (id, provider, model_name, display_name, type, active, context_window, sort) VALUES (?, ?, ?, ?, ?, 1, ?, ?)')
        .bind(m.id, m.provider, m.model_name, m.display_name, m.type, m.context_window, i),
    )
    stmts.push(
      db
        .prepare(
          'INSERT INTO price_list (id, model_id, input_per_1m_micro, output_per_1m_micro, fee_input_per_1m_micro, fee_output_per_1m_micro, effective_from) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(crypto.randomUUID(), m.id, m.price[0], m.price[1], m.fee[0], m.fee[1], t),
    )
  }
  for (const [old, next] of Object.entries(RETIRED_HOSTED)) {
    stmts.push(db.prepare('UPDATE models SET active = 0 WHERE id = ?').bind(old))
    stmts.push(db.prepare('UPDATE agents SET model_id = ? WHERE model_id = ?').bind(next, old))
    // Clientes con lista de modelos permitidos: el reemplazo queda permitido en lugar del retirado
    stmts.push(
      db
        .prepare(`UPDATE tenants SET enabled_models = REPLACE(enabled_models, ?, ?) WHERE enabled_models LIKE ?`)
        .bind(JSON.stringify(old), JSON.stringify(next), `%${JSON.stringify(old)}%`),
    )
  }
  if (stmts.length) await db.batch(stmts)
}

/**
 * v9: bandeja omnicanal (fase 1).
 *  - conversations: estado (ai_active · waiting_human · human_active · closed), quién atiende, cola,
 *    motivo del escalamiento y tiempos precalculados para reportes.
 *  - messages: quién lo escribió (sender: null = visitante o IA según role · 'human' · 'system'),
 *    autor humano y tipo (text · note · event). Las notas internas nunca llegan al visitante.
 *  - queues, queue_members, quick_replies y agent_presence.
 */
async function migrateV9(db: D1Database) {
  const ccols = await db.prepare('PRAGMA table_info(conversations)').all<{ name: string }>()
  const ch = new Set(ccols.results.map((c) => c.name))
  const cadd: Array<[string, string]> = [
    ['status', "TEXT NOT NULL DEFAULT 'ai_active'"],
    ['assignee_user_id', 'TEXT'],
    ['queue_id', 'TEXT'],
    ['escalation_reason', 'TEXT'],
    ['escalation_note', 'TEXT'],
    ['escalated_at', 'INTEGER'],
    ['assigned_at', 'INTEGER'],
    ['first_human_response_at', 'INTEGER'],
    ['handled_by_human', 'INTEGER NOT NULL DEFAULT 0'],
  ]
  for (const [name, type] of cadd) {
    if (!ch.has(name)) await db.prepare(`ALTER TABLE conversations ADD COLUMN ${name} ${type}`).run()
  }
  const mcols = await db.prepare('PRAGMA table_info(messages)').all<{ name: string }>()
  const mh = new Set(mcols.results.map((c) => c.name))
  const madd: Array<[string, string]> = [
    ['sender', 'TEXT'],
    ['author_id', 'TEXT'],
    ['kind', "TEXT NOT NULL DEFAULT 'text'"],
  ]
  for (const [name, type] of madd) {
    if (!mh.has(name)) await db.prepare(`ALTER TABLE messages ADD COLUMN ${name} ${type}`).run()
  }
  await db.batch(
    [
      "UPDATE conversations SET status = 'closed' WHERE ended_at IS NOT NULL AND status = 'ai_active'",
      'CREATE INDEX IF NOT EXISTS ix_conv_status ON conversations(tenant_id, status, last_message_at DESC)',
      'CREATE INDEX IF NOT EXISTS ix_conv_assignee ON conversations(tenant_id, assignee_user_id, status)',
      `CREATE TABLE IF NOT EXISTS queues (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        name TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`,
      'CREATE INDEX IF NOT EXISTS ix_queues_tenant ON queues(tenant_id, name)',
      `CREATE TABLE IF NOT EXISTS queue_members (
        tenant_id TEXT NOT NULL,
        queue_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        PRIMARY KEY (tenant_id, queue_id, user_id)
      )`,
      'CREATE INDEX IF NOT EXISTS ix_qm_user ON queue_members(tenant_id, user_id)',
      `CREATE TABLE IF NOT EXISTS quick_replies (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        shortcut TEXT NOT NULL,
        text TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`,
      'CREATE INDEX IF NOT EXISTS ix_qr_tenant ON quick_replies(tenant_id, shortcut)',
      `CREATE TABLE IF NOT EXISTS agent_presence (
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'offline',
        max_chats INTEGER NOT NULL DEFAULT 4,
        last_assigned_at INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, user_id)
      )`,
    ].map((s) => db.prepare(s)),
  )
}

/**
 * v10: WhatsApp (fase 2 omnicanal).
 *  - channels: número de WhatsApp de un asistente vía BSP (360dialog o YCloud), con la API key y el secreto
 *    del webhook cifrados por cliente. Un número solo puede estar conectado una vez en toda la plataforma.
 *  - conversations: canal y vencimiento de la ventana de 24 h (wa_window_expires_at).
 *  - messages: id del mensaje en WhatsApp (deduplicación de reintentos), estado de entrega y adjunto.
 */
async function migrateV10(db: D1Database) {
  const ccols = await db.prepare('PRAGMA table_info(conversations)').all<{ name: string }>()
  const ch = new Set(ccols.results.map((c) => c.name))
  for (const [name, type] of [['channel_id', 'TEXT'], ['wa_window_expires_at', 'INTEGER']] as const) {
    if (!ch.has(name)) await db.prepare(`ALTER TABLE conversations ADD COLUMN ${name} ${type}`).run()
  }
  const mcols = await db.prepare('PRAGMA table_info(messages)').all<{ name: string }>()
  const mh = new Set(mcols.results.map((c) => c.name))
  for (const [name, type] of [['channel_message_id', 'TEXT'], ['delivery_status', 'TEXT'], ['media_json', 'TEXT']] as const) {
    if (!mh.has(name)) await db.prepare(`ALTER TABLE messages ADD COLUMN ${name} ${type}`).run()
  }
  await db.batch(
    [
      `CREATE TABLE IF NOT EXISTS channels (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        type TEXT NOT NULL,
        provider TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'connected',
        phone TEXT NOT NULL,
        display_phone TEXT,
        external_id TEXT,
        waba_id TEXT,
        verified_name TEXT,
        quality_rating TEXT,
        api_key_enc TEXT NOT NULL,
        last4 TEXT NOT NULL,
        webhook_secret_enc TEXT,
        webhook_id TEXT,
        last_error TEXT,
        last_inbound_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      'CREATE INDEX IF NOT EXISTS ix_channels_tenant ON channels(tenant_id, agent_id)',
      'CREATE UNIQUE INDEX IF NOT EXISTS ux_channels_phone ON channels(type, phone)',
      'CREATE INDEX IF NOT EXISTS ix_conv_contact ON conversations(tenant_id, channel_id, visitor_id, last_message_at DESC)',
      // Los reintentos del BSP no duplican mensajes
      'CREATE UNIQUE INDEX IF NOT EXISTS ux_msg_channel ON messages(tenant_id, channel_message_id) WHERE channel_message_id IS NOT NULL',
    ].map((s) => db.prepare(s)),
  )
}

/**
 * v12: varios Contact Centers por cliente.
 *  - contact_centers: cada uno con nombre único en la plataforma (dominio de sus usuarios: asesor1@nieves),
 *    modo con o sin IA, licencias, precio por licencia y usuarios simultáneos. Se cobra por cada uno.
 *  - cc_id en users (null = dueño o administrador del cliente: ve todos), agents (canales), queues y quick_replies.
 *  - El Contact Center que vivía en tenants.products_json pasa a ser el primero de su cliente.
 */
async function migrateV12(db: D1Database) {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS contact_centers (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        name TEXT NOT NULL,
        label TEXT,
        ai INTEGER NOT NULL DEFAULT 0,
        seats INTEGER NOT NULL DEFAULT 0,
        seat_price_micro INTEGER,
        concurrent INTEGER,
        status TEXT NOT NULL DEFAULT 'active',
        created_at INTEGER NOT NULL
      )`,
    )
    .run()
  await db.prepare('CREATE UNIQUE INDEX IF NOT EXISTS ux_cc_name ON contact_centers(name)').run()
  await db.prepare('CREATE INDEX IF NOT EXISTS ix_cc_tenant ON contact_centers(tenant_id, created_at)').run()
  for (const t of ['users', 'agents', 'queues', 'quick_replies']) {
    const cols = await db.prepare(`PRAGMA table_info(${t})`).all<{ name: string }>()
    if (!cols.results.some((c) => c.name === 'cc_id')) await db.prepare(`ALTER TABLE ${t} ADD COLUMN cc_id TEXT`).run()
  }
  // Pasar el Contact Center de cada cliente (products_json) a la tabla nueva
  const tenants = await db.prepare("SELECT id, slug, products_json FROM tenants WHERE products_json LIKE '%\"cc\":true%'").all<{ id: string; slug: string; products_json: string }>()
  for (const t of tenants.results) {
    if (await db.prepare('SELECT 1 FROM contact_centers WHERE tenant_id = ?').bind(t.id).first()) continue
    let p: Record<string, unknown> = {}
    try {
      p = JSON.parse(t.products_json) as Record<string, unknown>
    } catch {}
    const wanted = typeof p.cc_name === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(p.cc_name) ? p.cc_name : t.slug
    let name = wanted
    for (let i = 2; await db.prepare('SELECT 1 FROM contact_centers WHERE name = ?').bind(name).first(); i++) name = `${wanted}-${i}`
    const id = crypto.randomUUID()
    const num = (v: unknown) => (v == null || v === '' ? null : Math.floor(Number(v)) || 0)
    await db.batch([
      db.prepare('INSERT INTO contact_centers (id, tenant_id, name, label, ai, seats, seat_price_micro, concurrent, status, created_at) VALUES (?, ?, ?, NULL, 0, ?, ?, ?, \'active\', ?)')
        .bind(id, t.id, name, num(p.cc_seats) ?? 0, num(p.cc_seat_price_micro), num(p.cc_concurrent), Date.now()),
      // canales «solo personas», asesores y supervisores, y quienes ya entraban como usuario@nombre
      db.prepare(`UPDATE agents SET cc_id = ? WHERE tenant_id = ? AND cc_id IS NULL AND config_json LIKE '%"mode":"human"%'`).bind(id, t.id),
      db.prepare(`UPDATE users SET cc_id = ? WHERE tenant_id = ? AND cc_id IS NULL AND (role IN ('agent', 'supervisor') OR email LIKE ?)`).bind(id, t.id, `%@${wanted}`),
      db.prepare('UPDATE queues SET cc_id = ? WHERE tenant_id = ? AND cc_id IS NULL').bind(id, t.id),
      db.prepare('UPDATE quick_replies SET cc_id = ? WHERE tenant_id = ? AND cc_id IS NULL').bind(id, t.id),
    ])
    if (name !== wanted) await db.prepare('UPDATE users SET email = substr(email, 1, length(email) - ?) || ? WHERE tenant_id = ? AND email LIKE ?').bind(wanted.length, name, t.id, `%@${wanted}`).run()
  }
}

/** Agrega columnas que falten a una tabla (las migraciones se pueden repetir sin romper nada) */
async function addColumns(db: D1Database, table: string, cols: Array<[string, string]>) {
  const have = new Set((await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>()).results.map((c) => c.name))
  for (const [name, type] of cols) if (!have.has(name)) await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`).run()
}

/**
 * v13: operación del Contact Center (mockup de módulos).
 *  - cc_campaigns: campaña con canales, equipo, horario, metas, tipificaciones, formulario, marcador y modo de atención
 *    por canal (sin IA · IA primero · copiloto · solo IA). Toda la configuración en config_json (validada con zod).
 *  - cc_dispositions: tipificación + formulario de cada interacción (conversación o contacto del marcador).
 *  - cc_state_log: bitácora de estados del agente (disponible, postllamada, descanso…) para reportes de tiempos.
 *  - cc_roles: roles personalizados (rol base + permisos); users.cc_role_id.
 *  - cc_cases / cc_case_events: backoffice de casos derivados, con SLA.
 *  - cc_qa_forms / cc_qa_evals: formularios de calidad y evaluaciones de conversaciones.
 *  - cc_lists / cc_contacts / cc_exclusions: listas del marcador, reintentos y lista de exclusión.
 *  - cc_flows: flujos (menús, preguntas, condiciones…) con borrador y versión publicada.
 *  - cc_report_schedules: envío programado de reportes por correo.
 *  - contact_centers.settings_json: MFA obligatorio, sesión única, alertas.
 */
async function migrateV13(db: D1Database) {
  await addColumns(db, 'conversations', [
    ['campaign_id', 'TEXT'],
    ['disposition_code', 'TEXT'],
    ['disposition_label', 'TEXT'],
    ['disposed_at', 'INTEGER'],
    ['flow_json', 'TEXT'],
  ])
  await addColumns(db, 'agent_presence', [['aux', 'TEXT'], ['aux_since', 'INTEGER'], ['aux_until', 'INTEGER']])
  await addColumns(db, 'users', [['cc_role_id', 'TEXT']])
  await addColumns(db, 'contact_centers', [['settings_json', 'TEXT']])
  await db.batch(
    [
      `CREATE TABLE IF NOT EXISTS cc_campaigns (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        cc_id TEXT NOT NULL,
        name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'draft',
        config_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      'CREATE INDEX IF NOT EXISTS ix_camp_cc ON cc_campaigns(tenant_id, cc_id, status)',
      'CREATE INDEX IF NOT EXISTS ix_conv_campaign ON conversations(tenant_id, campaign_id, escalated_at)',
      `CREATE TABLE IF NOT EXISTS cc_dispositions (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        cc_id TEXT,
        campaign_id TEXT,
        conversation_id TEXT,
        contact_id TEXT,
        user_id TEXT NOT NULL,
        code TEXT NOT NULL,
        label TEXT NOT NULL,
        outcome TEXT NOT NULL DEFAULT 'other',
        form_json TEXT,
        note TEXT,
        created_at INTEGER NOT NULL
      )`,
      'CREATE INDEX IF NOT EXISTS ix_disp_campaign ON cc_dispositions(tenant_id, campaign_id, created_at)',
      'CREATE INDEX IF NOT EXISTS ix_disp_conv ON cc_dispositions(tenant_id, conversation_id)',
      `CREATE TABLE IF NOT EXISTS cc_state_log (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        cc_id TEXT,
        user_id TEXT NOT NULL,
        state TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        by_user_id TEXT
      )`,
      'CREATE INDEX IF NOT EXISTS ix_state_user ON cc_state_log(tenant_id, user_id, started_at)',
      'CREATE INDEX IF NOT EXISTS ix_state_cc ON cc_state_log(tenant_id, cc_id, started_at)',
      `CREATE TABLE IF NOT EXISTS cc_roles (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        cc_id TEXT NOT NULL,
        name TEXT NOT NULL,
        base_role TEXT NOT NULL,
        perms_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL
      )`,
      'CREATE INDEX IF NOT EXISTS ix_roles_cc ON cc_roles(tenant_id, cc_id)',
      `CREATE TABLE IF NOT EXISTS cc_cases (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        cc_id TEXT NOT NULL,
        number INTEGER NOT NULL,
        subject TEXT NOT NULL,
        origin TEXT NOT NULL DEFAULT 'web',
        conversation_id TEXT,
        campaign_id TEXT,
        status TEXT NOT NULL DEFAULT 'new',
        priority TEXT NOT NULL DEFAULT 'normal',
        sla_hours INTEGER NOT NULL DEFAULT 24,
        due_at INTEGER NOT NULL,
        assignee_user_id TEXT,
        created_by TEXT NOT NULL,
        summary TEXT,
        form_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        resolved_at INTEGER
      )`,
      'CREATE UNIQUE INDEX IF NOT EXISTS ux_case_number ON cc_cases(tenant_id, number)',
      'CREATE INDEX IF NOT EXISTS ix_case_cc ON cc_cases(tenant_id, cc_id, status, due_at)',
      `CREATE TABLE IF NOT EXISTS cc_case_events (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        case_id TEXT NOT NULL,
        user_id TEXT,
        kind TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`,
      'CREATE INDEX IF NOT EXISTS ix_case_ev ON cc_case_events(tenant_id, case_id, created_at)',
      `CREATE TABLE IF NOT EXISTS cc_qa_forms (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        cc_id TEXT NOT NULL,
        name TEXT NOT NULL,
        criteria_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS cc_qa_evals (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        cc_id TEXT NOT NULL,
        form_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        agent_user_id TEXT,
        evaluator_id TEXT NOT NULL,
        scores_json TEXT NOT NULL,
        score INTEGER NOT NULL,
        comment TEXT,
        created_at INTEGER NOT NULL
      )`,
      'CREATE INDEX IF NOT EXISTS ix_qa_cc ON cc_qa_evals(tenant_id, cc_id, created_at)',
      'CREATE INDEX IF NOT EXISTS ix_qa_conv ON cc_qa_evals(tenant_id, conversation_id)',
      `CREATE TABLE IF NOT EXISTS cc_lists (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        cc_id TEXT NOT NULL,
        campaign_id TEXT NOT NULL,
        name TEXT NOT NULL,
        total INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      )`,
      'CREATE INDEX IF NOT EXISTS ix_lists_campaign ON cc_lists(tenant_id, campaign_id)',
      `CREATE TABLE IF NOT EXISTS cc_contacts (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        list_id TEXT NOT NULL,
        campaign_id TEXT NOT NULL,
        name TEXT,
        phone TEXT,
        email TEXT,
        data_json TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL DEFAULT 0,
        last_at INTEGER,
        last_code TEXT,
        assigned_user_id TEXT,
        conversation_id TEXT,
        created_at INTEGER NOT NULL
      )`,
      'CREATE INDEX IF NOT EXISTS ix_contacts_next ON cc_contacts(tenant_id, campaign_id, status, next_at)',
      'CREATE INDEX IF NOT EXISTS ix_contacts_list ON cc_contacts(tenant_id, list_id)',
      `CREATE TABLE IF NOT EXISTS cc_exclusions (
        tenant_id TEXT NOT NULL,
        cc_id TEXT NOT NULL,
        phone TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, cc_id, phone)
      )`,
      `CREATE TABLE IF NOT EXISTS cc_flows (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        cc_id TEXT NOT NULL,
        name TEXT NOT NULL,
        draft_json TEXT NOT NULL,
        published_json TEXT,
        version INTEGER NOT NULL DEFAULT 0,
        published_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      'CREATE INDEX IF NOT EXISTS ix_flows_cc ON cc_flows(tenant_id, cc_id)',
      `CREATE TABLE IF NOT EXISTS cc_report_schedules (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        cc_id TEXT NOT NULL,
        campaign_id TEXT,
        emails_json TEXT NOT NULL,
        frequency TEXT NOT NULL DEFAULT 'daily',
        last_sent_at INTEGER,
        created_by TEXT,
        created_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS cc_counters (
        tenant_id TEXT NOT NULL,
        k TEXT NOT NULL,
        n INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (tenant_id, k)
      )`,
    ].map((s) => db.prepare(s)),
  )
}

/**
 * v14: proyectos del Contact Center (Cliente → Contact Center → Proyectos → Campañas).
 *  - cc_projects: agrupan campañas (p. ej. un proyecto por cliente final o por línea de negocio).
 *  - cc_campaigns.project_id: proyecto de la campaña (null = sin proyecto; las de antes quedan así).
 *  - cc_report_schedules.project_id: envío programado de un proyecto completo.
 */
async function migrateV14(db: D1Database) {
  await addColumns(db, 'cc_campaigns', [['project_id', 'TEXT']])
  await addColumns(db, 'cc_report_schedules', [['project_id', 'TEXT']])
  await db.batch(
    [
      `CREATE TABLE IF NOT EXISTS cc_projects (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        cc_id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      'CREATE INDEX IF NOT EXISTS ix_projects_cc ON cc_projects(tenant_id, cc_id, status)',
      'CREATE INDEX IF NOT EXISTS ix_camp_project ON cc_campaigns(tenant_id, project_id)',
    ].map((s) => db.prepare(s)),
  )
}

/**
 * v15: telefonía y marcador predictivo (proveedor intercambiable: Twilio o simulado, ver worker/src/telephony/).
 *  - cc_calls: cada llamada (saliente del marcador, manual o entrante) con su estado, AMD, asesor, tiempos,
 *    abandono, grabación y la tipificación automática que le puso el sistema.
 *  - cc_dialer_agents: asesores conectados al marcador de una campaña (y la llamada que atienden).
 *  - cc_campaigns.dialer_running / dialer_tick_at: el marcador automático corre o está en pausa; último ciclo.
 */
async function migrateV15(db: D1Database) {
  await addColumns(db, 'cc_campaigns', [['dialer_running', 'INTEGER NOT NULL DEFAULT 0'], ['dialer_tick_at', 'INTEGER NOT NULL DEFAULT 0']])
  await db.batch(
    [
      `CREATE TABLE IF NOT EXISTS cc_calls (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        cc_id TEXT NOT NULL,
        campaign_id TEXT,
        contact_id TEXT,
        direction TEXT NOT NULL DEFAULT 'out',
        kind TEXT NOT NULL DEFAULT 'predictive',
        provider TEXT NOT NULL,
        provider_sid TEXT,
        agent_leg_sid TEXT,
        from_num TEXT,
        to_num TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        amd TEXT,
        agent_user_id TEXT,
        reserved_user_id TEXT,
        abandoned INTEGER NOT NULL DEFAULT 0,
        auto_code TEXT,
        recording_url TEXT,
        sim_outcome TEXT,
        sim_at INTEGER,
        wait_until INTEGER,
        created_at INTEGER NOT NULL,
        answered_at INTEGER,
        bridged_at INTEGER,
        ended_at INTEGER
      )`,
      'CREATE INDEX IF NOT EXISTS ix_calls_campaign ON cc_calls(tenant_id, campaign_id, created_at)',
      'CREATE INDEX IF NOT EXISTS ix_calls_cc_status ON cc_calls(tenant_id, cc_id, status)',
      'CREATE INDEX IF NOT EXISTS ix_calls_sid ON cc_calls(provider_sid)',
      `CREATE TABLE IF NOT EXISTS cc_dialer_agents (
        tenant_id TEXT NOT NULL,
        campaign_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        joined_at INTEGER NOT NULL,
        seen_at INTEGER NOT NULL,
        call_id TEXT,
        idle_since INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, campaign_id, user_id)
      )`,
      'CREATE INDEX IF NOT EXISTS ix_dialer_agents_user ON cc_dialer_agents(tenant_id, user_id)',
    ].map((s) => db.prepare(s)),
  )
}

/**
 * v16: IVR de entrada (menú por teclas, horario y cola de espera; ver worker/src/telephony/ivr.ts).
 *  - cc_ivrs: los IVR de cada Contact Center (config_json: números, saludo, menús, horario y cola).
 *  - cc_calls: número marcado (did), IVR y menú donde va, intentos, recorrido legible y cuándo entró a la cola.
 */
async function migrateV16(db: D1Database) {
  await addColumns(db, 'cc_calls', [
    ['did', 'TEXT'],
    ['ivr_id', 'TEXT'],
    ['ivr_menu', 'TEXT'],
    ['ivr_tries', 'INTEGER NOT NULL DEFAULT 0'],
    ['ivr_path', 'TEXT'],
    ['queued_at', 'INTEGER'],
  ])
  await db.batch(
    [
      `CREATE TABLE IF NOT EXISTS cc_ivrs (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        cc_id TEXT NOT NULL,
        name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'paused',
        config_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      'CREATE INDEX IF NOT EXISTS ix_ivrs_cc ON cc_ivrs(tenant_id, cc_id, status)',
      'CREATE INDEX IF NOT EXISTS ix_calls_inbound ON cc_calls(tenant_id, cc_id, direction, created_at)',
    ].map((s) => db.prepare(s)),
  )
}

/** v17: límite de intentos de acceso, compartido por todas las copias del Worker (auth/attempts.ts) */
async function migrateV17(db: D1Database) {
  await db.batch(
    [
      'CREATE TABLE IF NOT EXISTS auth_attempts (k TEXT PRIMARY KEY, n INTEGER NOT NULL, reset_at INTEGER NOT NULL)',
      'CREATE INDEX IF NOT EXISTS ix_attempts_reset ON auth_attempts(reset_at)',
      // «¿esta persona ya entró desde esta IP?»
      "CREATE INDEX IF NOT EXISTS ix_audit_login ON audit_log(actor_id, ip, created_at) WHERE action = 'auth.login'",
    ].map((s) => db.prepare(s)),
  )
}

/** v19: buscar por teléfono lo último que se guardó de quien llama */
async function migrateV19(db: D1Database) {
  await db.batch(
    [
      'CREATE INDEX IF NOT EXISTS ix_contacts_phone ON cc_contacts(tenant_id, campaign_id, substr(phone, -10))',
      'CREATE INDEX IF NOT EXISTS ix_disp_contact ON cc_dispositions(tenant_id, contact_id, created_at)',
    ].map((s) => db.prepare(s)),
  )
}

/**
 * v20: grabaciones de llamadas (telephony/recordings.ts) y bitácora de llamadas.
 *  - cc_recordings: un renglón por audio, ligado a su llamada (y por ella al contacto y la campaña).
 *  - cc_recording_access: quién escuchó, descargó o borró cada una.
 *  Las que ya se habían grabado (cc_calls.recording_url) se registran para que el cron las copie.
 */
async function migrateV20(db: D1Database) {
  await db.batch(
    [
      `CREATE TABLE IF NOT EXISTS cc_recordings (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        cc_id TEXT NOT NULL,
        call_id TEXT NOT NULL,
        provider_sid TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'remote',
        r2_key TEXT,
        bytes INTEGER,
        duration_sec INTEGER,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_try_at INTEGER NOT NULL DEFAULT 0,
        twilio_deleted_at INTEGER,
        created_at INTEGER NOT NULL,
        deleted_at INTEGER,
        deleted_by TEXT
      )`,
      'CREATE INDEX IF NOT EXISTS ix_rec_call ON cc_recordings(tenant_id, call_id)',
      'CREATE INDEX IF NOT EXISTS ix_rec_status ON cc_recordings(status, cc_id, created_at)',
      `CREATE TABLE IF NOT EXISTS cc_recording_access (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        recording_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        user_label TEXT NOT NULL,
        action TEXT NOT NULL,
        ip TEXT,
        created_at INTEGER NOT NULL
      )`,
      'CREATE INDEX IF NOT EXISTS ix_recacc_rec ON cc_recording_access(tenant_id, recording_id, created_at)',
      'CREATE INDEX IF NOT EXISTS ix_calls_agent ON cc_calls(tenant_id, agent_user_id, created_at)',
      'CREATE INDEX IF NOT EXISTS ix_calls_contact ON cc_calls(tenant_id, contact_id, created_at)',
      'CREATE INDEX IF NOT EXISTS ix_calls_cc_date ON cc_calls(tenant_id, cc_id, created_at)',
      `INSERT OR IGNORE INTO cc_recordings (id, tenant_id, cc_id, call_id, provider_sid, status, created_at)
       SELECT lower(hex(randomblob(16))), tenant_id, cc_id, id, substr(recording_url, instr(recording_url, '/Recordings/RE') + 12, 34), 'remote', COALESCE(ended_at, created_at)
       FROM cc_calls WHERE instr(recording_url, '/Recordings/RE') > 0`,
    ].map((s) => db.prepare(s)),
  )
}

/** Teléfono guardado (cualquier formato) → E.164 en SQL; NULL si no se entiende. Misma regla que lib/phone.ts */
function sqlE164(col: string) {
  const d = ['+', ' ', '-', '(', ')', '.'].reduce((x, c) => `replace(${x}, '${c}', '')`, col)
  return `CASE WHEN ${d} = '' OR ${d} GLOB '*[^0-9]*' THEN NULL
    WHEN length(${d}) = 10 THEN '+52' || ${d}
    WHEN length(${d}) = 13 AND substr(${d}, 1, 3) IN ('521', '044', '045') THEN '+52' || substr(${d}, 4)
    WHEN length(${d}) = 12 AND substr(${d}, 1, 2) = '01' THEN '+52' || substr(${d}, 3)
    WHEN substr(${d}, 1, 1) = '0' THEN NULL
    WHEN substr(${d}, 1, 2) = '52' THEN CASE WHEN length(${d}) = 12 THEN '+' || ${d} END
    WHEN length(${d}) BETWEEN 11 AND 15 THEN '+' || ${d} END`
}

/**
 * v21: contactos por teléfono (people-repo.ts), propiedades personalizadas, notas y llaves de la API de contactos.
 * (La v20 es de las grabaciones.) Lo que ya existía se liga a su persona por teléfono.
 */
async function migrateV21(db: D1Database) {
  await addColumns(db, 'cc_contacts', [['person_id', 'TEXT']])
  await addColumns(db, 'conversations', [['person_id', 'TEXT']])
  await addColumns(db, 'cc_dispositions', [['person_id', 'TEXT']])
  await db.batch(
    [
      `CREATE TABLE IF NOT EXISTS cc_people (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        cc_id TEXT NOT NULL,
        phone TEXT NOT NULL,
        name TEXT,
        email TEXT,
        props_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      'CREATE UNIQUE INDEX IF NOT EXISTS ux_people_phone ON cc_people(tenant_id, cc_id, phone)',
      'CREATE INDEX IF NOT EXISTS ix_people_recent ON cc_people(tenant_id, cc_id, updated_at DESC)',
      `CREATE TABLE IF NOT EXISTS cc_props (
        tenant_id TEXT NOT NULL,
        cc_id TEXT NOT NULL,
        key TEXT NOT NULL,
        label TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'text',
        options_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, cc_id, key)
      )`,
      `CREATE TABLE IF NOT EXISTS cc_person_notes (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        person_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`,
      'CREATE INDEX IF NOT EXISTS ix_pnotes ON cc_person_notes(tenant_id, person_id, created_at)',
      `CREATE TABLE IF NOT EXISTS cc_api_keys (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        cc_id TEXT NOT NULL,
        name TEXT NOT NULL,
        hash TEXT NOT NULL UNIQUE,
        last4 TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER
      )`,
      'CREATE INDEX IF NOT EXISTS ix_contacts_person ON cc_contacts(tenant_id, person_id, campaign_id, created_at)',
      'CREATE INDEX IF NOT EXISTS ix_conv_person ON conversations(tenant_id, person_id, started_at)',
      'CREATE INDEX IF NOT EXISTS ix_disp_person ON cc_dispositions(tenant_id, person_id, created_at)',
      'CREATE INDEX IF NOT EXISTS ix_calls_phone ON cc_calls(tenant_id, cc_id, to_num, created_at)',
    ].map((s) => db.prepare(s)),
  )
  const t = Date.now()
  const people = (from: string) => `INSERT INTO cc_people (id, tenant_id, cc_id, phone, name, email, props_json, created_at, updated_at)
    SELECT lower(hex(randomblob(16))), x.tenant_id, x.cc_id, x.e164, MAX(x.name), MAX(x.email), '{}', MIN(x.at), ${t} FROM (${from}) x
    WHERE x.e164 IS NOT NULL AND x.cc_id IS NOT NULL GROUP BY x.tenant_id, x.cc_id, x.e164
    ON CONFLICT(tenant_id, cc_id, phone) DO UPDATE SET name = COALESCE(name, excluded.name), email = COALESCE(email, excluded.email)`
  await db.batch(
    [
      people(`SELECT k.tenant_id, c.cc_id, ${sqlE164('k.phone')} AS e164, NULLIF(k.name, '') AS name, NULLIF(k.email, '') AS email, k.created_at AS at
        FROM cc_contacts k JOIN cc_campaigns c ON c.tenant_id = k.tenant_id AND c.id = k.campaign_id WHERE k.person_id IS NULL AND k.phone IS NOT NULL`),
      people(`SELECT v.tenant_id, a.cc_id, ${sqlE164('v.contact_phone')} AS e164, NULLIF(v.contact_name, '') AS name, NULLIF(v.contact_email, '') AS email, v.started_at AS at
        FROM conversations v JOIN agents a ON a.tenant_id = v.tenant_id AND a.id = v.agent_id WHERE v.person_id IS NULL AND v.contact_phone IS NOT NULL`),
      `UPDATE cc_contacts SET person_id = p.id, phone = CASE WHEN length(p.phone) > 11 THEN substr(p.phone, 2) ELSE p.phone END FROM cc_people p, cc_campaigns c
        WHERE cc_contacts.person_id IS NULL AND c.tenant_id = cc_contacts.tenant_id AND c.id = cc_contacts.campaign_id
          AND p.tenant_id = cc_contacts.tenant_id AND p.cc_id = c.cc_id AND p.phone = ${sqlE164('cc_contacts.phone')}`,
      `UPDATE conversations SET person_id = p.id FROM cc_people p, agents a
        WHERE conversations.person_id IS NULL AND a.tenant_id = conversations.tenant_id AND a.id = conversations.agent_id
          AND p.tenant_id = conversations.tenant_id AND p.cc_id = a.cc_id AND p.phone = ${sqlE164('conversations.contact_phone')}`,
      'UPDATE cc_dispositions SET person_id = (SELECT k.person_id FROM cc_contacts k WHERE k.tenant_id = cc_dispositions.tenant_id AND k.id = cc_dispositions.contact_id) WHERE person_id IS NULL AND contact_id IS NOT NULL',
      'UPDATE cc_dispositions SET person_id = (SELECT v.person_id FROM conversations v WHERE v.tenant_id = cc_dispositions.tenant_id AND v.id = cc_dispositions.conversation_id) WHERE person_id IS NULL AND conversation_id IS NOT NULL',
      "UPDATE cc_calls SET to_num = '+52' || substr(to_num, 5) WHERE to_num LIKE '+521%' AND length(to_num) = 14",
    ].map((s) => db.prepare(s)),
  )
}

/**
 * v22: formularios con versión y borradores.
 *  - cc_form_versions: cómo era el formulario en cada versión; una tipificación guarda con cuál se llenó.
 *  - cc_form_drafts: lo que el asesor lleva escrito y no ha guardado (ref = contact:<id> o conv:<id>).
 */
async function migrateV22(db: D1Database) {
  await addColumns(db, 'cc_campaigns', [['form_version', 'INTEGER NOT NULL DEFAULT 0']])
  await addColumns(db, 'cc_dispositions', [['form_version', 'INTEGER'], ['call_id', 'TEXT']])
  await db.batch(
    [
      `CREATE TABLE IF NOT EXISTS cc_form_versions (
        tenant_id TEXT NOT NULL,
        campaign_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        form_json TEXT NOT NULL,
        created_by TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, campaign_id, version)
      )`,
      `CREATE TABLE IF NOT EXISTS cc_form_drafts (
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        ref TEXT NOT NULL,
        data_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, user_id, ref)
      )`,
      'CREATE INDEX IF NOT EXISTS ix_drafts_age ON cc_form_drafts(updated_at)',
      // Los formularios que ya existen son la versión 1
      `INSERT OR IGNORE INTO cc_form_versions (tenant_id, campaign_id, version, form_json, created_by, created_at)
       SELECT tenant_id, id, 1, json_extract(config_json, '$.form'), NULL, updated_at FROM cc_campaigns WHERE form_version = 0 AND json_array_length(config_json, '$.form') > 0`,
      "UPDATE cc_campaigns SET form_version = 1 WHERE form_version = 0 AND json_array_length(config_json, '$.form') > 0",
    ].map((s) => db.prepare(s)),
  )
}

/**
 * v23: números del Contact Center (numbers-repo.ts) y agendas (agenda-repo.ts).
 * Los números que ya usaban los IVR y las campañas entran al inventario tal como estaban repartidos.
 */
async function migrateV23(db: D1Database) {
  await db.batch(
    [
      `CREATE TABLE IF NOT EXISTS cc_numbers (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        cc_id TEXT NOT NULL,
        number TEXT NOT NULL,
        label TEXT,
        can_in INTEGER NOT NULL DEFAULT 0,
        can_out INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT 'unchecked',
        dest_type TEXT,
        dest_id TEXT,
        created_at INTEGER NOT NULL
      )`,
      'CREATE UNIQUE INDEX IF NOT EXISTS ux_numbers ON cc_numbers(tenant_id, cc_id, number)',
      'CREATE INDEX IF NOT EXISTS ix_numbers_number ON cc_numbers(number)',
      `CREATE TABLE IF NOT EXISTS cc_agenda (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        cc_id TEXT NOT NULL,
        campaign_id TEXT NOT NULL,
        person_id TEXT NOT NULL,
        user_id TEXT,
        due_at INTEGER NOT NULL,
        tz TEXT NOT NULL,
        note TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        call_id TEXT,
        notified_at INTEGER,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        closed_at INTEGER
      )`,
      'CREATE INDEX IF NOT EXISTS ix_agenda_due ON cc_agenda(tenant_id, cc_id, status, due_at)',
      'CREATE INDEX IF NOT EXISTS ix_agenda_person ON cc_agenda(tenant_id, person_id, created_at)',
      // Si dos IVR tenían el mismo número, se queda con el que está activo
      `INSERT OR IGNORE INTO cc_numbers (id, tenant_id, cc_id, number, can_in, dest_type, dest_id, created_at)
       SELECT lower(hex(randomblob(16))), i.tenant_id, i.cc_id, j.value, 1, 'ivr', i.id, i.created_at FROM cc_ivrs i, json_each(i.config_json, '$.numbers') j ORDER BY i.status, i.created_at`,
      `INSERT INTO cc_numbers (id, tenant_id, cc_id, number, can_out, created_at)
       SELECT lower(hex(randomblob(16))), tenant_id, cc_id, json_extract(config_json, '$.dialer.caller_id'), 1, created_at FROM cc_campaigns WHERE COALESCE(json_extract(config_json, '$.dialer.caller_id'), '') <> ''
       ON CONFLICT(tenant_id, cc_id, number) DO UPDATE SET can_out = 1`,
      `UPDATE cc_campaigns SET config_json = json_set(config_json, '$.dialer.out_numbers', json_array(json_extract(config_json, '$.dialer.caller_id')), '$.dialer.caller_id', '')
       WHERE COALESCE(json_extract(config_json, '$.dialer.caller_id'), '') <> ''`,
    ].map((s) => db.prepare(s)),
  )
}

/**
 * v24: logo de cada Contact Center (aparte, para no cargarlo cada vez que se lee contact_centers) y llamadas del día
 * de todo el Contact Center (routes/cc-home.ts).
 */
async function migrateV24(db: D1Database) {
  await db.batch(
    [
      'CREATE TABLE IF NOT EXISTS cc_logos (cc_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, data_url TEXT NOT NULL, updated_at INTEGER NOT NULL)',
      'CREATE INDEX IF NOT EXISTS ix_calls_cc_day ON cc_calls(tenant_id, cc_id, created_at)',
    ].map((s) => db.prepare(s)),
  )
}

/**
 * v25: API del cliente en el IVR (cc_api_conns y los datos de cada llamada), buzón de voz y «te devolvemos la llamada»
 * (quedan como agenda, con su llamada) y WhatsApp por llamada perdida (uno por número al día).
 */
async function migrateV25(db: D1Database) {
  await db.batch(
    [
      `CREATE TABLE IF NOT EXISTS cc_api_conns (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, cc_id TEXT NOT NULL, name TEXT NOT NULL, base_url TEXT NOT NULL,
        auth_type TEXT NOT NULL DEFAULT 'none', auth_name TEXT, secret_enc TEXT, config_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
      'CREATE INDEX IF NOT EXISTS ix_api_conns_cc ON cc_api_conns(tenant_id, cc_id)',
      'CREATE TABLE IF NOT EXISTS cc_missed_wa (tenant_id TEXT NOT NULL, cc_id TEXT NOT NULL, phone TEXT NOT NULL, call_id TEXT NOT NULL, sent_at INTEGER NOT NULL, PRIMARY KEY (tenant_id, cc_id, phone))',
    ].map((s) => db.prepare(s)),
  )
  await addColumns(db, 'cc_calls', [['ivr_data', 'TEXT'], ['ivr_secret', 'TEXT'], ['voicemail', 'TEXT'], ['missed_wa', 'TEXT']])
  await addColumns(db, 'cc_agenda', [['source', 'TEXT'], ['voice_call_id', 'TEXT']])
}

/**
 * v26: formularios compartidos (routes/cc-forms.ts). La campaña apunta a uno con form_id; config_json.form es la copia
 * con la que trabaja, y se actualiza sola al guardar el formulario (CcOpsRepo.applyForm).
 * cc_owner_logos: logo de una campaña o de un proyecto (lib/cc-logos.ts).
 * Los que vivían dentro de cada campaña pasan a ser formularios con el nombre de su campaña.
 */
async function migrateV26(db: D1Database) {
  await addColumns(db, 'cc_campaigns', [['form_id', 'TEXT']])
  await db.batch(
    [
      `CREATE TABLE IF NOT EXISTS cc_forms (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, cc_id TEXT NOT NULL, name TEXT NOT NULL, form_json TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS cc_owner_logos (
        tenant_id TEXT NOT NULL, cc_id TEXT NOT NULL, owner_id TEXT NOT NULL, data_url TEXT NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, cc_id, owner_id))`,
      'CREATE INDEX IF NOT EXISTS ix_forms_cc ON cc_forms(tenant_id, cc_id)',
      'CREATE INDEX IF NOT EXISTS ix_campaigns_form ON cc_campaigns(tenant_id, form_id)',
      `INSERT OR IGNORE INTO cc_forms (id, tenant_id, cc_id, name, form_json, created_at, updated_at)
       SELECT 'f-' || id, tenant_id, cc_id, name, json_extract(config_json, '$.form'), created_at, updated_at FROM cc_campaigns
        WHERE form_id IS NULL AND status <> 'archived' AND json_array_length(config_json, '$.form') > 0`,
      "UPDATE cc_campaigns SET form_id = 'f-' || id WHERE form_id IS NULL AND status <> 'archived' AND json_array_length(config_json, '$.form') > 0",
    ].map((s) => db.prepare(s)),
  )
}

/**
 * v29: envíos masivos de WhatsApp en segundo plano (lib/cc-wa-sends.ts).
 * cc_wa_sends: cada envío (plantilla copiada, hora, estado y turno de la tanda en curso).
 * cc_wa_send_items: a quién le toca, qué pasó con su mensaje y si se entregó.
 */
async function migrateV29(db: D1Database) {
  await db.batch(
    [
      `CREATE TABLE IF NOT EXISTS cc_wa_sends (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, cc_id TEXT NOT NULL, campaign_id TEXT NOT NULL, list_id TEXT,
        status TEXT NOT NULL, template_json TEXT NOT NULL, start_at INTEGER NOT NULL, tz TEXT NOT NULL, total INTEGER NOT NULL DEFAULT 0, reason TEXT,
        lease TEXT, lease_until INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0,
        created_by TEXT, created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER)`,
      'CREATE INDEX IF NOT EXISTS ix_wa_sends_campaign ON cc_wa_sends(tenant_id, campaign_id, created_at)',
      'CREATE INDEX IF NOT EXISTS ix_wa_sends_status ON cc_wa_sends(status, start_at)',
      `CREATE TABLE IF NOT EXISTS cc_wa_send_items (
        send_id TEXT NOT NULL, contact_id TEXT NOT NULL, tenant_id TEXT NOT NULL, status TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL DEFAULT 0, message_id TEXT, delivery TEXT, error TEXT, updated_at INTEGER,
        PRIMARY KEY (send_id, contact_id))`,
      'CREATE INDEX IF NOT EXISTS ix_wa_items_next ON cc_wa_send_items(send_id, status, next_at)',
      'CREATE INDEX IF NOT EXISTS ix_wa_items_message ON cc_wa_send_items(message_id)',
    ].map((s) => db.prepare(s)),
  )
}

async function seedModels(db: D1Database) {
  const n = await db.prepare('SELECT COUNT(*) AS n FROM models').first<{ n: number }>()
  if (n && n.n > 0) return
  const t = Date.now()
  const stmts: D1PreparedStatement[] = []
  SEED_MODELS.forEach((m, i) => {
    stmts.push(
      db
        .prepare('INSERT INTO models (id, provider, model_name, display_name, type, active, context_window, sort) VALUES (?, ?, ?, ?, ?, 1, ?, ?)')
        .bind(m.id, m.provider, m.model_name, m.display_name, m.type, m.context_window, i),
    )
    stmts.push(
      db
        .prepare(
          'INSERT INTO price_list (id, model_id, input_per_1m_micro, output_per_1m_micro, fee_input_per_1m_micro, fee_output_per_1m_micro, effective_from) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(crypto.randomUUID(), m.id, m.price[0], m.price[1], m.fee[0], m.fee[1], t),
    )
  })
  await db.batch(stmts)
}
