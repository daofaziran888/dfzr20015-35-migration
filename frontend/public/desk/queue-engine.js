/**
 * 田间巡检 · 移动入口离线队列引擎（IndexedDB v1 -> v2）
 *
 * 版本 2 的队列记录携带「草稿身份」(draftId) 与可选的「原草稿确认凭据」(credential)：
 *  - 迁移只做增量、非破坏性：v1 的 observations / 旧队列记录原样保留（legacy 字段），
 *    并在 v2 的 queue_v2 / draft_credentials_v2 / queue_meta_v2 存储中建立身份化记录。
 *  - 有可核实凭据的旧操作（如 D8）恢复时先向服务端核对是否真正落地：
 *      已落地 -> succeeded，绝不重办；未落地 -> 用迁移出的 draftId 与稳定幂等键续办。
 *  - 没有可确认草稿身份的旧操作（如同内容的无身份操作）一律 needs_verification（待核），
 *    绝不按内容相同自动标记已上传，也不会被提交。
 *  - 正在处理的记录先把 status=submitting 与原字段落盘再发请求；失败置 failed，
 *    draftId / idempotencyKey / payload / credential 原样保留，可随时继续。
 *  - 所有提交都带稳定 idempotencyKey（由 draftId 派生），服务端按身份幂等去重，
 *    新旧恢复操作并发/错位时也不会产生第二次落地。
 *
 * 该模块不依赖任何框架，浏览器直接 <script type="module"> 引用；
 * 测试中可经 vitest + fake-indexeddb 直接 import 并注入 transport。
 */

export const QUEUE_DB_NAME = 'field-notebook-v1'
export const QUEUE_DB_VERSION = 2

// v2  canonical 存储使用独立命名，绝不复用/改写 v1 遗留存储
// （observations 以及现场种子里可能存在的 queue/sync_queue/凭据存储都原样保留，仅作迁移来源）。
export const STORE_QUEUE = 'queue_v2'
export const STORE_CREDENTIALS = 'draft_credentials_v2'
export const STORE_META = 'queue_meta_v2'
export const STORE_OBSERVATIONS = 'observations'

export const MIGRATION_META_KEY = 'queue-v2-migration'
export const RECOVERY_LOCK_KEY = 'recovery-lock'
const LOCK_TTL_MS = 60_000
const REQUEST_TIMEOUT_MS = 15_000

/** 队列状态机。中文文案用于页面与测试断言。 */
export const QueueStatus = Object.freeze({
  PENDING: 'pending', // 身份明确、字段完整，等待提交/恢复
  VERIFYING: 'verifying', // 正用确认凭据核对服务端落地情况
  SUBMITTING: 'submitting', // 正在提交（处理中；身份与原字段已先落盘）
  SUCCEEDED: 'succeeded', // 已确认落地（终态，恢复时直接跳过）
  NEEDS_VERIFICATION: 'needs_verification', // 待核：没有可确认的草稿身份
  FAILED: 'failed', // 提交/核对失败，身份与字段保留，可继续办理
})

export const STATUS_LABELS = Object.freeze({
  [QueueStatus.PENDING]: '待提交',
  [QueueStatus.VERIFYING]: '凭据核对中',
  [QueueStatus.SUBMITTING]: '办理中',
  [QueueStatus.SUCCEEDED]: '已落地',
  [QueueStatus.NEEDS_VERIFICATION]: '待核',
  [QueueStatus.FAILED]: '失败·可续办',
})

const TERMINAL_STATUSES = new Set([QueueStatus.SUCCEEDED])
const ACTIVE_STATUSES = new Set([
  QueueStatus.PENDING,
  QueueStatus.VERIFYING,
  QueueStatus.SUBMITTING,
  QueueStatus.FAILED,
])

function nowIso() {
  return new Date().toISOString()
}

function randomId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID()
  }
  return `q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function hashString(value) {
  let h = 5381
  const s = String(value)
  for (let i = 0; i < s.length; i += 1) {
    h = ((h << 5) + h + s.charCodeAt(i)) >>> 0
  }
  return h.toString(36)
}

function clone(value) {
  if (value === undefined || value === null) return value
  return JSON.parse(JSON.stringify(value))
}

function errorMessage(error) {
  if (error instanceof Error) return error.message
  return typeof error === 'string' ? error : '处理失败'
}

function withTimeout(promiseFactory, ms) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`请求超时（${Math.round(ms / 1000)} 秒）`)), ms)
  })
  return Promise.race([Promise.resolve().then(promiseFactory), timeout]).finally(() => clearTimeout(timer))
}

/* ------------------------------------------------------------------ */
/* IndexedDB 基础封装                                                    */
/* ------------------------------------------------------------------ */

function openDatabase(dbName, dbVersion) {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('当前环境不支持 IndexedDB'))
      return
    }
    const request = indexedDB.open(dbName, dbVersion)
    request.onupgradeneeded = () => {
      const db = request.result
      // v1 既有存储：观察日志（keyPath 为草稿 id）。全新库时由 v2 打开器一并建立。
      if (!db.objectStoreNames.contains(STORE_OBSERVATIONS)) {
        db.createObjectStore(STORE_OBSERVATIONS, { keyPath: 'id' })
      }
      if (!db.objectStoreNames.contains(STORE_QUEUE)) {
        const store = db.createObjectStore(STORE_QUEUE, { keyPath: 'queueId' })
        store.createIndex('status', 'status', { unique: false })
        store.createIndex('draftId', 'draftId', { unique: false })
        store.createIndex('sourceRef', 'sourceRef', { unique: false })
      } else {
        const store = request.transaction.objectStore(STORE_QUEUE)
        if (!store.indexNames.contains('status')) store.createIndex('status', 'status', { unique: false })
        if (!store.indexNames.contains('draftId')) store.createIndex('draftId', 'draftId', { unique: false })
        if (!store.indexNames.contains('sourceRef')) store.createIndex('sourceRef', 'sourceRef', { unique: false })
      }
      if (!db.objectStoreNames.contains(STORE_CREDENTIALS)) {
        db.createObjectStore(STORE_CREDENTIALS, { keyPath: 'draftId' })
      }
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META, { keyPath: 'key' })
      }
      // v1 的 observations 存储保持原样，不做任何删除或改写。
    }
    request.onsuccess = () => {
      const db = request.result
      // 若将来有更高版本升级，主动让出连接，避免阻塞升级。
      db.onversionchange = () => {
        try {
          db.close()
        } catch {
          /* noop */
        }
      }
      resolve(db)
    }
    request.onerror = () => reject(request.error || new Error('IndexedDB 打开失败'))
    request.onblocked = () =>
      reject(new Error('数据库正被旧页面占用，请关闭旧页面后再打开新版'))
  })
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error || new Error('IndexedDB 事务失败'))
    tx.onabort = () => reject(tx.error || new Error('IndexedDB 事务被中止'))
  })
}

function storeGetAll(db, storeName) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly')
    const request = tx.objectStore(storeName).getAll()
    request.onsuccess = () => resolve(request.result || [])
    request.onerror = () => reject(request.error)
  })
}

function storeGet(db, storeName, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly')
    const request = tx.objectStore(storeName).get(key)
    request.onsuccess = () => resolve(request.result || undefined)
    request.onerror = () => reject(request.error)
  })
}

function storePut(db, storeName, value) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite')
    tx.objectStore(storeName).put(value)
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error || new Error('写入被中止'))
  })
}

function storeDelete(db, storeName, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite')
    tx.objectStore(storeName).delete(key)
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
}

/* ------------------------------------------------------------------ */
/* v1 遗留记录的宽容识别（身份 / 凭据 / 原字段）                          */
/* ------------------------------------------------------------------ */

const IDENTITY_KEYS = [
  'draftId',
  'draftIdentity',
  'draftKey',
  'clientDraftId',
  'draft_id',
  'refDraftId',
  'draftCode',
  'identity',
]

const CREDENTIAL_KEYS = [
  'credential',
  'draftCredential',
  'confirmationCredential',
  'confirmCredential',
  'confirmation',
  'confirm',
  'receiptCredential',
  'draftConfirm',
  'confirmReceipt',
]

const TOKEN_KEYS = [
  'token',
  'credentialToken',
  'confirmToken',
  'confirmationToken',
  'receiptToken',
  'confirm_code',
  'code',
  'value',
]

const PAYLOAD_KEYS = ['payload', 'data', 'values', 'fields', 'form']

const DESK_BUSINESS_KEYS = [
  'site',
  'note',
  'point',
  'location',
  'lat',
  'lon',
  'accuracy',
  'created',
  'createdAt',
  'type',
  'category',
  'content',
  'title',
  'description',
  'moduleKey',
  'recordType',
]

function pickIdentity(row) {
  if (!row || typeof row !== 'object') return null
  for (const key of IDENTITY_KEYS) {
    const value = row[key]
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      return String(value).trim()
    }
  }
  if (row.draft && typeof row.draft === 'object' && row.draft.id) {
    return String(row.draft.id).trim()
  }
  if (typeof row.draft === 'string' && row.draft.trim()) return row.draft.trim()
  // observations 存储以草稿 id 为 keyPath；字符串 id 即原草稿身份。
  // 数字 id 是自增队列主键，不能当作草稿身份（避免把无身份操作误配成 1/2/3）。
  if (typeof row.id === 'string' && row.id.trim()) return row.id.trim()
  return null
}

function normalizeCredential(raw, fallbackDraftId) {
  if (!raw || typeof raw !== 'object') return null
  const token = TOKEN_KEYS.map((k) => raw[k]).find((v) => v !== undefined && v !== null && String(v).trim() !== '')
  const draftId =
    raw.draftId ?? raw.draft_id ?? raw.identity ?? raw.draftCode ?? fallbackDraftId ?? ''
  if (token === undefined || !String(token).trim() || !String(draftId).trim()) return null
  return {
    kind: typeof raw.kind === 'string' ? raw.kind : 'draft-confirmation',
    draftId: String(draftId).trim(),
    token: String(token).trim(),
    confirmedAt: raw.confirmedAt ?? raw.confirmed_at ?? raw.startedAt ?? raw.createdAt ?? null,
    source: typeof raw.source === 'string' ? raw.source : 'legacy-entry',
    ...clone(raw),
  }
}

function pickCredential(row, draftId, credentialMap) {
  for (const key of CREDENTIAL_KEYS) {
    const found = row[key]
    if (found && typeof found === 'object') {
      const credential = normalizeCredential(found, draftId)
      if (credential) return credential
    }
    if (typeof found === 'string' && found.trim()) {
      return normalizeCredential({ token: found, draftId }, draftId)
    }
  }
  const embeddedToken = ['confirmToken', 'credentialToken', 'confirmationToken', 'receiptToken']
    .map((k) => row[k])
    .find((v) => v !== undefined && v !== null && String(v).trim() !== '')
  if (embeddedToken !== undefined) {
    return normalizeCredential(
      { token: embeddedToken, draftId, confirmedAt: row.confirmedAt ?? row.startedAt ?? row.createdAt, source: row.credentialSource },
      draftId,
    )
  }
  if (draftId && credentialMap && credentialMap.has(String(draftId))) {
    return credentialMap.get(String(draftId))
  }
  return null
}

function pickPayload(row) {
  for (const key of PAYLOAD_KEYS) {
    const value = row[key]
    if (value && typeof value === 'object' && !Array.isArray(value)) return clone(value)
  }
  const keep = {}
  for (const key of DESK_BUSINESS_KEYS) {
    if (row[key] !== undefined) keep[key] = clone(row[key])
  }
  return Object.keys(keep).length ? keep : null
}

function isLegacySucceeded(row) {
  if (row.synced === true || row.uploaded === true || row.confirmed === true) return true
  const status = String(row.status ?? '').toLowerCase()
  return ['succeeded', 'synced', 'done', 'uploaded', 'completed', 'confirmed'].includes(status)
}

/**
 * 把任意一种 v1 遗留行归一化为 v2 队列记录（纯函数，便于测试）。
 * 关键安全规则：身份只能来自显式身份字段 / 字符串草稿 id / 可核实凭据，
 * 绝不根据「内容相同」推断身份。
 */
export function normalizeLegacyRecord(row, sourceStore, credentialMap = new Map()) {
  if (!row || typeof row !== 'object') return null
  const draftId = pickIdentity(row)
  const credential = pickCredential(row, draftId, credentialMap)
  const payload = pickPayload(row) ?? {}
  const succeeded = isLegacySucceeded(row)

  let status
  if (succeeded) status = QueueStatus.SUCCEEDED
  else if (!draftId) status = QueueStatus.NEEDS_VERIFICATION
  else status = QueueStatus.PENDING

  const rawRef = row.sourceRef ?? `${sourceStore}:${row.id ?? row.queueId ?? row.qid ?? row.key ?? hashString(JSON.stringify(row))}`
  const sourceRef = String(rawRef)
  const queueId = draftId ? `q-${draftId}` : `q-anon-${hashString(sourceRef)}`

  return {
    queueId,
    draftId: draftId ? String(draftId) : null,
    idempotencyKey: draftId ? `dq:${draftId}` : null,
    moduleKey: typeof row.moduleKey === 'string' ? row.moduleKey : 'desk-observation',
    action: row.action === 'update' || row.action === 'delete' ? row.action : 'create',
    payload,
    credential,
    status,
    retries: Number.isFinite(Number(row.retries)) ? Number(row.retries) : 0,
    synced: status === QueueStatus.SUCCEEDED,
    receipt: row.receipt && typeof row.receipt === 'object' ? clone(row.receipt) : null,
    lastError: null,
    source: `v1:${sourceStore}`,
    sourceRef,
    createdAt: typeof row.createdAt === 'string' ? row.createdAt : row.created ?? row.time ?? nowIso(),
    updatedAt: nowIso(),
    schemaVersion: 2,
    legacy: clone(row),
  }
}

/** 从 localStorage 中发现旧入口留下的凭据（JSON map 或数组）。 */
function discoverLocalStorageCredentials() {
  const out = []
  try {
    if (typeof localStorage === 'undefined') return out
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i) || ''
      if (!/field-notebook|draft|queue/i.test(key) || !/cred|confirm|receipt|token/i.test(key)) continue
      const raw = localStorage.getItem(key)
      if (!raw) continue
      let parsed
      try {
        parsed = JSON.parse(raw)
      } catch {
        continue
      }
      const list = Array.isArray(parsed) ? parsed : Object.values(parsed || {})
      for (const item of list) {
        const credential = normalizeCredential(item)
        if (credential) out.push(credential)
      }
    }
  } catch {
    /* localStorage 不可用时忽略 */
  }
  return out
}

async function discoverStoreCredentials(db) {
  const map = new Map()
  const add = (credential) => {
    if (credential?.draftId && credential.token) map.set(String(credential.draftId), credential)
  }
  try {
    addAll(await storeGetAll(db, STORE_CREDENTIALS))
  } catch {
    /* 存储不存在时忽略 */
  }
  for (const name of Array.from(db.objectStoreNames)) {
    if (name === STORE_CREDENTIALS || !/cred|confirm|receipt|token/i.test(name)) continue
    let rows = []
    try {
      rows = await storeGetAll(db, name)
    } catch {
      continue
    }
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue
      add(normalizeCredential(row))
      for (const key of CREDENTIAL_KEYS) {
        if (row[key] && typeof row[key] === 'object') add(normalizeCredential(row[key], row.draftId ?? row.id))
      }
    }
  }
  for (const credential of discoverLocalStorageCredentials()) add(credential)
  return map
  function addAll(list) {
    for (const item of list) add(normalizeCredential(item))
  }
}

function isQueueLikeStoreName(name) {
  return /queue|sync|offline|pending|operation|task/i.test(name)
}

/**
 * 执行 v1 -> v2 迁移。幂等：以 queue_meta 标记 + sourceRef/draftId 去重，
 * 重复调用不会产生重复队列记录。
 */
export async function migrateQueueDatabase(db, options = {}) {
  const logger = options.logger || (() => {})
  const meta = await storeGet(db, STORE_META, MIGRATION_META_KEY).catch(() => undefined)
  if (meta && meta.done === true) {
    return { migrated: 0, skipped: true, needsVerification: 0, identified: 0 }
  }

  const credentialMap = await discoverStoreCredentials(db)
  const candidates = []

  if (db.objectStoreNames.contains(STORE_OBSERVATIONS)) {
    const rows = await storeGetAll(db, STORE_OBSERVATIONS)
    for (const row of rows) candidates.push({ sourceStore: STORE_OBSERVATIONS, row })
  }
  for (const name of Array.from(db.objectStoreNames)) {
    if ([STORE_QUEUE, STORE_CREDENTIALS, STORE_META, STORE_OBSERVATIONS].includes(name)) continue
    if (!isQueueLikeStoreName(name)) continue
    const rows = await storeGetAll(db, name)
    for (const row of rows) candidates.push({ sourceStore: name, row })
  }

  // 同一草稿可能在多个遗留位置出现（观察记录 + 旧队列行 + 凭据），按身份/来源去重合并。
  const merged = new Map()
  for (const { sourceStore, row } of candidates) {
    const normalized = normalizeLegacyRecord(row, sourceStore, credentialMap)
    if (!normalized) continue
    const mergeKey = normalized.draftId ? `draft:${normalized.draftId}` : `ref:${normalized.sourceRef}`
    const existing = merged.get(mergeKey)
    if (!existing) {
      merged.set(mergeKey, normalized)
      continue
    }
    // 合并：优先保留带凭据的一条；补齐缺失的原字段；已成功状态不被降级。
    if (!existing.credential && normalized.credential) existing.credential = normalized.credential
    if (existing.status !== QueueStatus.SUCCEEDED && normalized.status === QueueStatus.SUCCEEDED) {
      existing.status = QueueStatus.SUCCEEDED
      existing.synced = true
    }
    existing.payload = { ...normalized.payload, ...existing.payload }
    existing.legacy = { ...normalized.legacy, ...existing.legacy }
  }

  const records = Array.from(merged.values())
  const tx = db.transaction([STORE_QUEUE, STORE_CREDENTIALS, STORE_META], 'readwrite')
  const queueStore = tx.objectStore(STORE_QUEUE)
  const credentialStore = tx.objectStore(STORE_CREDENTIALS)
  const metaStore = tx.objectStore(STORE_META)
  for (const record of records) {
    queueStore.put(record)
    if (record.credential?.draftId) credentialStore.put(record.credential)
  }
  for (const credential of credentialMap.values()) credentialStore.put(credential)
  metaStore.put({
    key: MIGRATION_META_KEY,
    done: true,
    migratedAt: nowIso(),
    fromVersion: QUEUE_DB_VERSION - 1,
    toVersion: QUEUE_DB_VERSION,
    count: records.length,
  })
  await txDone(tx)

  const result = {
    migrated: records.length,
    skipped: false,
    identified: records.filter((r) => r.draftId).length,
    needsVerification: records.filter((r) => r.status === QueueStatus.NEEDS_VERIFICATION).length,
  }
  logger(`队列迁移完成：${result.migrated} 条（身份 ${result.identified}，待核 ${result.needsVerification}）`)
  return result
}

/* ------------------------------------------------------------------ */
/* HTTP 传输（页面默认）与可注入传输（测试 / 现场 mock）                  */
/* ------------------------------------------------------------------ */

export function createHttpTransport(config = {}) {
  const submitUrl = config.submitUrl || '/api/offline-queue/submit'
  const verifyUrl = config.verifyUrl || '/api/offline-queue/verify'
  const apiBase = config.apiBase || ''
  const fetchImpl = config.fetchImpl || (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null)
  const timeoutMs = config.timeoutMs || REQUEST_TIMEOUT_MS
  const extraHeaders = config.headers || {}

  async function post(url, body) {
    if (!fetchImpl) throw new Error('当前环境没有可用的 fetch 传输')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetchImpl(`${apiBase}${url}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...extraHeaders },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      if (!response.ok) {
        let detail = ''
        try {
          const data = await response.json()
          detail = data?.detail || data?.error || data?.message || ''
        } catch {
          /* 非 JSON 错误体 */
        }
        const error = new Error(detail || `服务端请求失败（${response.status}）`)
        error.status = response.status
        throw error
      }
      return response.json().catch(() => ({}))
    } catch (error) {
      if (error?.name === 'AbortError') throw new Error('服务端响应超时，可稍后继续办理')
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    kind: 'http',
    async submit(input) {
      const body = {
        draftId: input.draftId,
        idempotencyKey: input.idempotencyKey,
        credential: input.credential || null,
        payload: input.payload || {},
        submittedAt: nowIso(),
      }
      const data = await post(submitUrl, body)
      return {
        ok: data.ok !== false,
        receipt: data.receipt || null,
        duplicate: data.duplicate === true || data.alreadyLanded === true,
        error: typeof data.detail === 'string' ? data.detail : data.error,
        raw: data,
      }
    },
    async verify(input) {
      const data = await post(verifyUrl, {
        draftId: input.draftId,
        credential: input.credential || null,
      })
      const landed = data.landed === true || data.alreadyLanded === true || data.status === 'landed'
      return { landed, receipt: data.receipt || null, raw: data }
    },
  }
}

/** 传输解析顺序：显式注入 > 页面钩子 window.__FIELD_QUEUE_TRANSPORT__ > 配置钩子 > 默认 HTTP。 */
export function resolveTransport(options = {}) {
  if (options.transport) return options.transport
  const hook = globalThis.__FIELD_QUEUE_TRANSPORT__
  if (hook) return typeof hook === 'function' ? hook() : hook
  const config = globalThis.__FIELD_QUEUE_CONFIG__
  if (config && typeof config === 'object') return createHttpTransport(config)
  return createHttpTransport({})
}

/* ------------------------------------------------------------------ */
/* 队列引擎                                                              */
/* ------------------------------------------------------------------ */

export function createQueueEngine(options = {}) {
  const dbName = options.dbName || QUEUE_DB_NAME
  const dbVersion = options.dbVersion || QUEUE_DB_VERSION
  let transport = options.transport || resolveTransport(options)
  const now = options.now || nowIso
  const uuid = options.uuid || randomId
  const lockTtlMs = options.lockTtlMs || LOCK_TTL_MS
  const requestTimeoutMs = options.requestTimeoutMs || REQUEST_TIMEOUT_MS
  const logger = options.logger || (() => {})

  /** 运行时替换传输（测试注入假服务 / 现场切换 HTTP 实现）。 */
  function setTransport(next) {
    if (!next || typeof next.submit !== 'function') {
      throw new Error('transport 必须实现 submit')
    }
    transport = next
  }

  let dbPromise = null
  const getDb = () => {
    if (!dbPromise) dbPromise = openDatabase(dbName, dbVersion)
    return dbPromise
  }
  const owner = uuid()

  async function withRecord(queueId, mutator) {
    const db = await getDb()
    const tx = db.transaction(STORE_QUEUE, 'readwrite')
    const store = tx.objectStore(STORE_QUEUE)
    const current = await new Promise((resolve, reject) => {
      const req = store.get(queueId)
      req.onsuccess = () => resolve(req.result || null)
      req.onerror = () => reject(req.error)
    })
    if (!current) throw new Error(`队列记录不存在：${queueId}`)
    const next = await mutator(clone(current))
    store.put(next)
    await txDone(tx)
    return next
  }

  async function getRecord(queueId) {
    const db = await getDb()
    return storeGet(db, STORE_QUEUE, queueId)
  }

  async function listRecords() {
    const db = await getDb()
    const records = await storeGetAll(db, STORE_QUEUE)
    return records.sort((a, b) =>
      String(a.createdAt || '').localeCompare(String(b.createdAt || '')) ||
      String(a.queueId).localeCompare(String(b.queueId)),
    )
  }

  async function statusCounts() {
    const records = await listRecords()
    const counts = { total: records.length }
    for (const status of Object.values(QueueStatus)) counts[status] = 0
    for (const record of records) {
      counts[record.status] = (counts[record.status] || 0) + 1
    }
    return counts
  }

  // 同一引擎内的恢复去重：按钮连点 / 表单触发与面板启动重叠时复用同一次恢复。
  let activeRecovery = null

  /**
   * 跨标签页互斥：优先用 Web Locks（页面关闭/崩溃时浏览器自动释放）；
   * 不支持时退化为直接执行——跨页面/新旧端的重复提交最终由
   * 「凭据核对 + 稳定幂等键 + 服务端去重」兜底，而不是靠持久锁阻塞重开。
   */
  function withCrossTabLock(task) {
    const locks = globalThis.navigator && globalThis.navigator.locks
    if (locks && typeof locks.request === 'function') {
      return new Promise((resolve, reject) => {
        let settled = false
        locks
          .request('field-notebook-queue-recovery', async () => {
            try {
              const result = await task()
              if (!settled) {
                settled = true
                resolve(result)
              }
            } catch (error) {
              if (!settled) {
                settled = true
                reject(error)
              }
            }
          })
          .catch((error) => {
            if (!settled) {
              settled = true
              reject(error)
            }
          })
      })
    }
    return task()
  }

  /** 新建一条携带草稿身份的队列记录（新版产生的待办）。 */
  async function enqueueDraft(input = {}) {
    const draftId = input.draftId ? String(input.draftId) : uuid()
    const sourceRef = input.sourceRef || `form:${draftId}`
    const existing = await findByDraftId(draftId)
    if (existing) return existing
    const record = {
      queueId: `q-${draftId}`,
      draftId,
      idempotencyKey: input.idempotencyKey || `dq:${draftId}`,
      moduleKey: input.moduleKey || 'desk-observation',
      action: input.action || 'create',
      payload: clone(input.payload || {}),
      credential: input.credential ? normalizeCredential(input.credential, draftId) : null,
      status: QueueStatus.PENDING,
      retries: 0,
      synced: false,
      receipt: null,
      lastError: null,
      source: input.source || 'new-draft',
      sourceRef,
      createdAt: now(),
      updatedAt: now(),
      schemaVersion: 2,
    }
    const db = await getDb()
    await storePut(db, STORE_QUEUE, record)
    if (record.credential) await storePut(db, STORE_CREDENTIALS, record.credential)
    logger(`入队草稿 ${draftId}`)
    return record
  }

  async function findByDraftId(draftId) {
    const records = await listRecords()
    return records.find((r) => String(r.draftId) === String(draftId)) || null
  }

  async function setStatus(queueId, status, extra = {}) {
    return withRecord(queueId, (record) => ({
      ...record,
      ...extra,
      status,
      updatedAt: now(),
    }))
  }

  /** 仅做凭据核对，不提交。返回 { landed, receipt }。 */
  async function verifyRecord(queueId) {
    const record = await getRecord(queueId)
    if (!record) throw new Error(`队列记录不存在：${queueId}`)
    if (record.status === QueueStatus.SUCCEEDED) {
      return { landed: true, receipt: record.receipt || null, skipped: true }
    }
    if (!record.draftId || !record.credential?.token || typeof transport.verify !== 'function') {
      return { landed: false, verified: false }
    }
    await setStatus(queueId, QueueStatus.VERIFYING)
    try {
      const result = await withTimeout(
        () =>
          transport.verify({
            draftId: record.draftId,
            credential: record.credential,
            record,
          }),
        requestTimeoutMs,
      )
      if (result?.landed) {
        await withRecord(queueId, (r) => ({
          ...r,
          status: QueueStatus.SUCCEEDED,
          synced: true,
          receipt: result.receipt || r.receipt || { verifiedAt: now() },
          lastError: null,
        }))
        return { landed: true, receipt: result.receipt || null }
      }
      await setStatus(queueId, QueueStatus.PENDING)
      return { landed: false, receipt: result?.receipt || null }
    } catch (error) {
      await withRecord(queueId, (r) => ({
        ...r,
        status: QueueStatus.FAILED,
        retries: r.retries + 1,
        lastError: `核对失败：${errorMessage(error)}`,
      }))
      return { landed: false, error: errorMessage(error) }
    }
  }

  /**
   * 提交（或续办）一条记录。关键顺序：
   * 先把 submitting + 原身份/原字段落盘，再发请求；任何失败都保留现场。
   */
  async function submitRecord(queueId) {
    const before = await getRecord(queueId)
    if (!before) throw new Error(`队列记录不存在：${queueId}`)
    if (before.status === QueueStatus.SUCCEEDED) {
      return { action: 'skipped-succeeded', record: before }
    }
    if (!before.draftId) {
      await setStatus(queueId, QueueStatus.NEEDS_VERIFICATION)
      return { action: 'kept-needs-verification', record: await getRecord(queueId) }
    }

    const idempotencyKey = before.idempotencyKey || `dq:${before.draftId}`
    await withRecord(queueId, (r) => ({
      ...r,
      idempotencyKey,
      status: QueueStatus.SUBMITTING,
      lastError: null,
    }))
    const current = await getRecord(queueId)

    let outcome
    try {
      outcome = await withTimeout(
        () =>
          transport.submit({
            draftId: current.draftId,
            idempotencyKey,
            credential: current.credential || null,
            payload: current.payload || {},
            record: current,
          }),
        requestTimeoutMs,
      )
    } catch (error) {
      const message = errorMessage(error)
      await withRecord(queueId, (r) => ({
        ...r,
        status: QueueStatus.FAILED,
        retries: r.retries + 1,
        lastError: `提交失败：${message}`,
      }))
      return { action: 'failed', error: message, record: await getRecord(queueId) }
    }

    if (!outcome || outcome.ok === false) {
      const message = outcome?.error || '服务端拒绝了本次提交'
      await withRecord(queueId, (r) => ({
        ...r,
        status: QueueStatus.FAILED,
        retries: r.retries + 1,
        lastError: `提交失败：${message}`,
      }))
      return { action: 'failed', error: message, record: await getRecord(queueId) }
    }

    if (outcome.duplicate || outcome.alreadyLanded) {
      await withRecord(queueId, (r) => ({
        ...r,
        status: QueueStatus.SUCCEEDED,
        synced: true,
        receipt: outcome.receipt || r.receipt || { duplicatedAt: now() },
        lastError: null,
      }))
      return { action: 'already-succeeded', receipt: outcome.receipt || null, record: await getRecord(queueId) }
    }

    await withRecord(queueId, (r) => ({
      ...r,
      status: QueueStatus.SUCCEEDED,
      synced: true,
      receipt: outcome.receipt || { submittedAt: now() },
      lastError: null,
    }))
    return { action: 'submitted', receipt: outcome.receipt || null, record: await getRecord(queueId) }
  }

  /** 单条记录的恢复决策：有凭据先核对落地，未落地/无凭据再按原身份续办。 */
  async function processRecord(queueId) {
    const record = await getRecord(queueId)
    if (!record) return { queueId, action: 'missing' }
    if (record.status === QueueStatus.SUCCEEDED) {
      return { queueId, draftId: record.draftId, action: 'skipped-succeeded' }
    }
    if (!record.draftId || record.status === QueueStatus.NEEDS_VERIFICATION) {
      if (record.status !== QueueStatus.NEEDS_VERIFICATION) {
        await setStatus(queueId, QueueStatus.NEEDS_VERIFICATION)
      }
      return { queueId, draftId: record.draftId, action: 'kept-needs-verification' }
    }

    const hasVerifiableCredential = !!(record.credential?.token && record.credential.draftId)
    if (hasVerifiableCredential && typeof transport.verify === 'function') {
      const verification = await verifyRecord(queueId)
      if (verification.landed) {
        return { queueId, draftId: record.draftId, action: 'verified-landed', receipt: verification.receipt }
      }
      if (verification.error) {
        return { queueId, draftId: record.draftId, action: 'verify-failed', error: verification.error }
      }
      // 核对明确未落地 -> 用迁移出的身份与原字段续办。
    }
    const result = await submitRecord(queueId)
    return { queueId, draftId: record.draftId, action: result.action, error: result.error }
  }

  /**
   * 打开新版时的完整恢复流程（也供「核对并恢复」按钮调用）。
   * 返回每条记录的处置动作与计数，便于页面/测试断言。
   * 重开页面会立即执行：崩溃前停在 submitting/verifying 的记录会先走凭据核对，
   * 已落地的跳过、未落地的用原身份续办，无身份项保持待核。
   */
  function recover(options = {}) {
    if (activeRecovery) return activeRecovery
    activeRecovery = withCrossTabLock(() => runRecovery(options)).finally(() => {
      activeRecovery = null
    })
    return activeRecovery
  }

  async function runRecovery(options = {}) {
    const report = {
      at: now(),
      migrated: 0,
      migrationSkipped: false,
      lockHeld: false,
      actions: [],
      counts: {},
    }
    const db = await getDb()
    const migration = await migrateQueueDatabase(db, { logger })
    report.migrated = migration.migrated
    report.migrationSkipped = migration.skipped

    const records = await listRecords()
    for (const record of records) {
      if (options.onlyDraftId && String(record.draftId) !== String(options.onlyDraftId)) continue
      const outcome = await processRecord(record.queueId)
      report.actions.push(outcome)
    }
    report.counts = await statusCounts()
    report.summary = summarizeActions(report.actions)
    await storePut(db, STORE_META, { key: 'last-recovery', at: report.at, summary: report.summary }).catch(
      () => {},
    )
    return report
  }

  /** 人工/外部核对后，为待核项绑定可确认的草稿身份（之后即可按该身份办理）。 */
  async function resolveNeedsVerification(queueId, identity) {
    const draftId = identity?.draftId ? String(identity.draftId) : String(identity ?? '')
    if (!draftId) throw new Error('需要提供可确认的草稿身份')
    const credential = identity?.credential
      ? normalizeCredential(identity.credential, draftId)
      : null
    return withRecord(queueId, (record) => ({
      ...record,
      draftId,
      idempotencyKey: record.idempotencyKey || `dq:${draftId}`,
      credential: credential || record.credential,
      status: QueueStatus.PENDING,
      lastError: null,
      resolvedAt: now(),
    }))
  }

  async function close() {
    if (dbPromise) {
      const db = await dbPromise.catch(() => null)
      db?.close()
      dbPromise = null
    }
  }

  return {
    dbName,
    dbVersion,
    owner,
    // 迁移 / 查询
    migrate: () => getDb().then((db) => migrateQueueDatabase(db, { logger })),
    list: listRecords,
    get: getRecord,
    counts: statusCounts,
    findByDraftId,
    // 写入 / 流程
    enqueueDraft,
    recover,
    processRecord,
    verifyRecord,
    submitRecord,
    resume: (queueId) => processRecord(queueId),
    resumeByDraftId: async (draftId) => {
      const record = await findByDraftId(draftId)
      if (!record) throw new Error(`没有身份为 ${draftId} 的队列记录`)
      return processRecord(record.queueId)
    },
    resolveNeedsVerification,
    setTransport,
    close,
    // 暴露常量便于外部复用
    statuses: QueueStatus,
    labels: STATUS_LABELS,
  }
}

export function summarizeActions(actions) {
  const summary = {
    total: actions.length,
    verifiedLanded: 0,
    submitted: 0,
    alreadySucceeded: 0,
    alreadySubscribed: 0,
    needsVerification: 0,
    failed: 0,
    skipped: 0,
  }
  for (const action of actions) {
    switch (action.action) {
      case 'verified-landed':
        summary.verifiedLanded += 1
        break
      case 'submitted':
        summary.submitted += 1
        break
      case 'already-succeeded':
        summary.alreadySubscribed += 1
        break
      case 'skipped-succeeded':
        summary.alreadySucceeded += 1
        break
      case 'kept-needs-verification':
        summary.needsVerification += 1
        break
      case 'failed':
      case 'verify-failed':
        summary.failed += 1
        break
      default:
        summary.skipped += 1
    }
  }
  return summary
}

/** 页面默认单例：传输在首次恢复时按页面钩子/配置/默认 HTTP 解析。 */
export const queueEngine = createQueueEngine()

/** 供 main.js 的观察日志读写复用同一个 v2 连接与升级逻辑。 */
export { openDatabase as openNotebookDatabase }

export default queueEngine
