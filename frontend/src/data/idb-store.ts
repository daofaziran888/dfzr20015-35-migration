/**
 * IndexedDB 本地数据存储层
 * 支持离线读写、草稿队列、同步状态管理
 */
import type { EntryRow } from './types'

const DB_NAME = 'field-patrol-db'
const DB_VERSION = 1
const STORE_NAME = 'entries'

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' })
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export async function idbPutAll(records: Array<{ id: string; data: EntryRow[] }>): Promise<void> {
  const db = await openDB()
  const tx = db.transaction(STORE_NAME, 'readwrite')
  const store = tx.objectStore(STORE_NAME)
  for (const rec of records) {
    store.put(rec)
  }
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    db.close()
  })
}

export async function idbGetAll(): Promise<Record<string, EntryRow[]>> {
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly')
    const store = tx.objectStore(STORE_NAME)
    const request = store.getAll()
    request.onsuccess = () => {
      const result: Record<string, EntryRow[]> = {}
      for (const item of request.result) {
        result[item.id] = item.data
      }
      db.close()
      resolve(result)
    }
    request.onerror = () => {
      db.close()
      reject(request.error)
    }
  })
}

export async function idbGet(key: string): Promise<EntryRow[]> {
  const all = await idbGetAll()
  return all[key] ?? []
}

export async function idbPut(key: string, data: EntryRow[]): Promise<void> {
  return idbPutAll([{ id: key, data }])
}

export type SyncQueueEntry = {
  id: number
  moduleKey: string
  rowId: number
  action: 'create' | 'update' | 'delete'
  payload: Record<string, string>
  createdAt: string
  retries: number
  synced: boolean
  /** v2：迁移出的草稿身份（旧 v1 行可能直接携带） */
  draftId?: string | null
  /** v2：旧入口实际开始办理时留下的原草稿确认凭据 */
  credential?: DraftConfirmationCredential | null
}

const SYNC_STORE = 'sync_queue'
const SYNC_DB_SUFFIX = '-sync'

/** 同步队列数据库版本：1 = 旧格式（无草稿身份）；2 = 携带草稿身份/凭据/状态。 */
export const SYNC_DB_VERSION = 2
export const QUEUE_META_STORE = 'queue_meta'
export const DRAFT_CREDENTIAL_STORE = 'draft_credentials'
export const QUEUE_MIGRATION_KEY = 'sync_queue_v2_migration'

/**
 * 队列状态机（与 public/desk/queue-engine.js 保持同一套语义）：
 * pending 待提交 / verifying 凭据核对中 / submitting 办理中 /
 * succeeded 已落地（终态不重办）/ needs_verification 待核 / failed 失败可续。
 */
export type QueueStatusV2 =
  | 'pending'
  | 'verifying'
  | 'submitting'
  | 'succeeded'
  | 'needs_verification'
  | 'failed'

/** 原草稿确认凭据：旧入口实际开始办理时留下，可用于向服务端核对是否落地。 */
export interface DraftConfirmationCredential {
  draftId: string
  token: string
  confirmedAt?: string | null
  source?: string
  [key: string]: unknown
}

export interface QueueReceipt {
  receiptId?: string
  landedAt?: string
  submittedAt?: string
  verifiedAt?: string
  entryId?: number | string
  [key: string]: unknown
}

/** 版本 2 的离线队列记录：在 v1 行基础上增量携带草稿身份与恢复状态。 */
export interface OfflineQueueRecordV2 {
  /** sync_queue 主键：v1 数字自增，或旧入口直接使用的字符串草稿码（如 D8） */
  id?: number | string
  schemaVersion: 2
  /** 迁移出的草稿身份；null 表示没有可确认身份，必须留作待核 */
  draftId: string | null
  /** 由 draftId 稳定派生的幂等键，重提/续办不得更换 */
  idempotencyKey: string | null
  moduleKey: string
  action: 'create' | 'update' | 'delete'
  payload: Record<string, unknown>
  createdAt: string
  updatedAt?: string
  status: QueueStatusV2
  retries: number
  /** 兼容 v1 的布尔字段：status === 'succeeded' 时为 true */
  synced: boolean
  credential: DraftConfirmationCredential | null
  receipt: QueueReceipt | null
  lastError: string | null
  source?: string
  sourceRef?: string
  rowId?: number
  /** 保留的 v1 原始行，确保旧字段不丢失 */
  legacy?: Record<string, unknown>
  [key: string]: unknown
}

export interface QueueMigrationResult {
  migrated: number
  total: number
  skipped: boolean
  identified: number
  needsVerification: number
}

function queueDbName(): string {
  return `${DB_NAME}${SYNC_DB_SUFFIX}`
}

function txComplete(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error || new Error('IndexedDB 事务被中止'))
  })
}

function txGetAll<T>(db: IDBDatabase, storeName: string): Promise<T[]> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly')
    const request = tx.objectStore(storeName).getAll()
    request.onsuccess = () => resolve((request.result || []) as T[])
    request.onerror = () => reject(request.error)
  })
}

function txGet<T>(db: IDBDatabase, storeName: string, key: IDBValidKey): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly')
    const request = tx.objectStore(storeName).get(key)
    request.onsuccess = () => resolve(request.result as T | undefined)
    request.onerror = () => reject(request.error)
  })
}

function txPut(db: IDBDatabase, storeName: string, value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite')
    tx.objectStore(storeName).put(value)
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error || new Error('IndexedDB 写入被中止'))
  })
}

async function openSyncDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(queueDbName(), SYNC_DB_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(SYNC_STORE)) {
        const store = db.createObjectStore(SYNC_STORE, { keyPath: 'id', autoIncrement: true })
        store.createIndex('synced', 'synced', { unique: false })
        store.createIndex('status', 'status', { unique: false })
        store.createIndex('draftId', 'draftId', { unique: false })
      } else {
        const store = request.transaction?.objectStore(SYNC_STORE)
        if (store) {
          if (!store.indexNames.contains('status')) {
            store.createIndex('status', 'status', { unique: false })
          }
          if (!store.indexNames.contains('draftId')) {
            store.createIndex('draftId', 'draftId', { unique: false })
          }
        }
      }
      if (!db.objectStoreNames.contains(DRAFT_CREDENTIAL_STORE)) {
        db.createObjectStore(DRAFT_CREDENTIAL_STORE, { keyPath: 'draftId' })
      }
      if (!db.objectStoreNames.contains(QUEUE_META_STORE)) {
        db.createObjectStore(QUEUE_META_STORE, { keyPath: 'key' })
      }
    }
    request.onsuccess = () => {
      const db = request.result
      // 后续若有更高版本升级，主动让出连接，避免阻塞现场旧页面之外的升级。
      db.onversionchange = () => {
        try {
          db.close()
        } catch {
          /* noop */
        }
      }
      resolve(db)
    }
    request.onerror = () => reject(request.error)
    request.onblocked = () => reject(new Error('同步队列数据库被旧页面占用，请关闭旧页面后重试'))
  })
}

/* ---- v1 遗留行的宽容识别（与 desk/queue-engine.js 同一套安全规则） ---- */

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

function pickLegacyIdentity(row: Record<string, unknown>): string | null {
  for (const key of IDENTITY_KEYS) {
    const value = row[key]
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      return String(value).trim()
    }
  }
  const draft = row.draft
  if (draft && typeof draft === 'object' && (draft as Record<string, unknown>).id) {
    return String((draft as Record<string, unknown>).id).trim()
  }
  if (typeof draft === 'string' && draft.trim()) return draft.trim()
  // 字符串 id（如 D8）可作为草稿身份；数字自增主键（v1 队列 id）不行。
  if (typeof row.id === 'string' && row.id.trim()) return row.id.trim()
  return null
}

function normalizeCredentialValue(raw: unknown, fallbackDraftId?: string | null): DraftConfirmationCredential | null {
  if (!raw || typeof raw !== 'object') return null
  const c = raw as Record<string, unknown>
  const tokenKeys = ['token', 'credentialToken', 'confirmToken', 'confirmationToken', 'receiptToken', 'confirm_code', 'code', 'value']
  const token = tokenKeys.map((k) => c[k]).find((v) => v !== undefined && v !== null && String(v).trim() !== '')
  const draftId = c.draftId ?? c.draft_id ?? c.identity ?? c.draftCode ?? fallbackDraftId ?? ''
  if (token === undefined || !String(token).trim() || !String(draftId).trim()) return null
  return {
    ...(c as Record<string, unknown>),
    kind: typeof c.kind === 'string' ? (c.kind as string) : 'draft-confirmation',
    draftId: String(draftId).trim(),
    token: String(token).trim(),
    confirmedAt: (c.confirmedAt ?? c.confirmed_at ?? c.startedAt ?? c.createdAt ?? null) as string | null,
    source: typeof c.source === 'string' ? (c.source as string) : 'legacy-entry',
  }
}

function pickLegacyCredential(
  row: Record<string, unknown>,
  draftId: string | null,
  credentialMap: Map<string, DraftConfirmationCredential>,
): DraftConfirmationCredential | null {
  for (const key of CREDENTIAL_KEYS) {
    const found = row[key]
    if (found && typeof found === 'object') {
      const credential = normalizeCredentialValue(found, draftId)
      if (credential) return credential
    }
    if (typeof found === 'string' && found.trim()) {
      return normalizeCredentialValue({ token: found, draftId }, draftId)
    }
  }
  const embeddedTokenKeys = ['confirmToken', 'credentialToken', 'confirmationToken', 'receiptToken']
  const embedded = embeddedTokenKeys.map((k) => row[k]).find((v) => v !== undefined && v !== null && String(v).trim() !== '')
  if (embedded !== undefined) {
    return normalizeCredentialValue(
      {
        token: embedded,
        draftId,
        confirmedAt: row.confirmedAt ?? row.startedAt ?? row.createdAt,
        source: row.credentialSource,
      },
      draftId,
    )
  }
  if (draftId && credentialMap.has(draftId)) return credentialMap.get(draftId) ?? null
  return null
}

function legacyRowSucceeded(row: Record<string, unknown>): boolean {
  if (row.synced === true || row.uploaded === true || row.confirmed === true) return true
  const status = String(row.status ?? '').toLowerCase()
  return ['succeeded', 'synced', 'done', 'uploaded', 'completed', 'confirmed'].includes(status)
}

/** 把一条 v1 sync_queue 行归一化为 v2 记录（纯函数）。 */
export function normalizeSyncQueueRowV2(
  row: Record<string, unknown>,
  credentialMap: Map<string, DraftConfirmationCredential> = new Map(),
): OfflineQueueRecordV2 {
  const draftId = pickLegacyIdentity(row)
  const credential = pickLegacyCredential(row, draftId, credentialMap)
  const rawPayload = (row.payload ?? row.data ?? row.values ?? row.fields ?? {}) as Record<string, unknown>
  const payload = rawPayload && typeof rawPayload === 'object' ? JSON.parse(JSON.stringify(rawPayload)) : {}
  const succeeded = legacyRowSucceeded(row)

  let status: QueueStatusV2
  if (succeeded) status = 'succeeded'
  else if (!draftId) status = 'needs_verification'
  else status = 'pending'

  // 沿用 v1 主键原地升级文档：数字自增键或字符串草稿码（如 D8）都保持不变；
  // 完整原始行同时保存在 legacy，身份另存 draftId。
  const { id: rawId, ...rest } = row
  const record: OfflineQueueRecordV2 = {
    ...(rest as Record<string, unknown>),
    schemaVersion: 2,
    ...(rawId !== undefined ? { id: rawId as number | string } : {}),
    draftId,
    idempotencyKey: draftId ? `dq:${draftId}` : null,
    moduleKey: typeof row.moduleKey === 'string' ? row.moduleKey : 'unknown',
    action: row.action === 'update' || row.action === 'delete' ? row.action : 'create',
    payload,
    status,
    retries: Number.isFinite(Number(row.retries)) ? Number(row.retries) : 0,
    synced: status === 'succeeded',
    credential,
    receipt: (row.receipt && typeof row.receipt === 'object' ? JSON.parse(JSON.stringify(row.receipt)) : null) as QueueReceipt | null,
    lastError: null,
    source: typeof row.source === 'string' ? (row.source as string) : 'v1-sync-queue',
    sourceRef: `sync_queue:${String(rawId ?? JSON.stringify(row))}`,
    createdAt: typeof row.createdAt === 'string' ? (row.createdAt as string) : new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    rowId: typeof row.rowId === 'number' ? (row.rowId as number) : 0,
    legacy: JSON.parse(JSON.stringify(row)),
  }
  return record
}

async function readCredentialMap(db: IDBDatabase): Promise<Map<string, DraftConfirmationCredential>> {
  const map = new Map<string, DraftConfirmationCredential>()
  const add = (credential: DraftConfirmationCredential | null) => {
    if (credential?.draftId && credential.token) map.set(credential.draftId, credential)
  }
  try {
    const rows = await txGetAll<Record<string, unknown>>(db, DRAFT_CREDENTIAL_STORE)
    for (const row of rows) add(normalizeCredentialValue(row))
  } catch {
    /* 存储可能尚未建立 */
  }
  for (const name of Array.from(db.objectStoreNames)) {
    if (name === DRAFT_CREDENTIAL_STORE || !/cred|confirm|receipt|token/i.test(name)) continue
    let rows: Record<string, unknown>[] = []
    try {
      rows = await txGetAll<Record<string, unknown>>(db, name)
    } catch {
      continue
    }
    for (const row of rows) {
      add(normalizeCredentialValue(row))
      for (const key of CREDENTIAL_KEYS) {
        if (row[key] && typeof row[key] === 'object') {
          add(normalizeCredentialValue(row[key], String((row as Record<string, unknown>).draftId ?? '')))
        }
      }
    }
  }
  return map
}

/**
 * v1 -> v2 迁移（幂等）：原地为 sync_queue 行补身份/状态字段，
 * 建立凭据与元数据存储；不删除任何 v1 数据。
 */
export async function migrateSyncQueueToV2(): Promise<QueueMigrationResult> {
  const db = await openSyncDB()
  try {
    const marker = await txGet<{ done?: boolean }>(db, QUEUE_META_STORE, QUEUE_MIGRATION_KEY).catch(
      () => undefined,
    )
    const allRows = await txGetAll<Record<string, unknown>>(db, SYNC_STORE)
    if (marker?.done && allRows.every((row) => row.schemaVersion === 2)) {
      return { migrated: 0, total: allRows.length, skipped: true, identified: 0, needsVerification: 0 }
    }
    const credentialMap = await readCredentialMap(db)
    const tx = db.transaction([SYNC_STORE, DRAFT_CREDENTIAL_STORE, QUEUE_META_STORE], 'readwrite')
    const queueStore = tx.objectStore(SYNC_STORE)
    const credentialStore = tx.objectStore(DRAFT_CREDENTIAL_STORE)
    const metaStore = tx.objectStore(QUEUE_META_STORE)

    let migrated = 0
    let identified = 0
    let needsVerification = 0
    for (const row of allRows) {
      if (row.schemaVersion === 2) continue
      const record = normalizeSyncQueueRowV2(row, credentialMap)
      queueStore.put(record)
      migrated += 1
      if (record.draftId) identified += 1
      else needsVerification += 1
      if (record.credential?.draftId) credentialStore.put(record.credential)
    }
    for (const credential of credentialMap.values()) credentialStore.put(credential)
    metaStore.put({
      key: QUEUE_MIGRATION_KEY,
      done: true,
      migratedAt: new Date().toISOString(),
      fromVersion: 1,
      toVersion: SYNC_DB_VERSION,
      count: allRows.length,
    })
    await txComplete(tx)
    return { migrated, total: allRows.length, skipped: false, identified, needsVerification }
  } finally {
    db.close()
  }
}

export async function getAllQueueRecords(): Promise<OfflineQueueRecordV2[]> {
  const db = await openSyncDB()
  try {
    const rows = await txGetAll<OfflineQueueRecordV2>(db, SYNC_STORE)
    return rows.sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')))
  } finally {
    db.close()
  }
}

export async function getQueueRecordById(key: IDBValidKey): Promise<OfflineQueueRecordV2 | undefined> {
  const db = await openSyncDB()
  try {
    return await txGet<OfflineQueueRecordV2>(db, SYNC_STORE, key)
  } finally {
    db.close()
  }
}

export async function putQueueRecord(record: OfflineQueueRecordV2): Promise<void> {
  const db = await openSyncDB()
  try {
    await txPut(db, SYNC_STORE, record)
  } finally {
    db.close()
  }
}

/** 新增一条 v2 记录（id 自增），返回生成的主键。 */
export async function addQueueRecord(record: OfflineQueueRecordV2): Promise<number> {
  const db = await openSyncDB()
  return new Promise<number>((resolve, reject) => {
    const tx = db.transaction(SYNC_STORE, 'readwrite')
    const request = tx.objectStore(SYNC_STORE).add(record)
    request.onsuccess = () => {
      db.close()
      resolve(request.result as number)
    }
    request.onerror = () => {
      db.close()
      reject(request.error)
    }
  })
}

/** 在单个读写事务内读取并更新一条 v2 队列记录（状态机 CAS 式落盘）。 */
export async function updateQueueRecordById(
  key: IDBValidKey,
  mutate: (record: OfflineQueueRecordV2) => OfflineQueueRecordV2,
): Promise<OfflineQueueRecordV2> {
  const db = await openSyncDB()
  try {
    const tx = db.transaction(SYNC_STORE, 'readwrite')
    const store = tx.objectStore(SYNC_STORE)
    const current = await new Promise<OfflineQueueRecordV2 | undefined>((resolve, reject) => {
      const request = store.get(key)
      request.onsuccess = () => resolve(request.result as OfflineQueueRecordV2 | undefined)
      request.onerror = () => reject(request.error)
    })
    if (!current) throw new Error(`队列记录不存在：${String(key)}`)
    const next = mutate(JSON.parse(JSON.stringify(current)) as OfflineQueueRecordV2)
    store.put(next)
    await txComplete(tx)
    return next
  } finally {
    db.close()
  }
}

export async function getQueueMeta<T = unknown>(key: string): Promise<T | undefined> {
  const db = await openSyncDB()
  try {
    return await txGet<T>(db, QUEUE_META_STORE, key)
  } finally {
    db.close()
  }
}

export async function setQueueMeta(key: string, value: unknown): Promise<void> {
  const db = await openSyncDB()
  try {
    await txPut(db, QUEUE_META_STORE, { key, ...(typeof value === 'object' && value !== null ? value : { value }) })
  } finally {
    db.close()
  }
}

export async function putDraftCredential(credential: DraftConfirmationCredential): Promise<void> {
  const db = await openSyncDB()
  try {
    await txPut(db, DRAFT_CREDENTIAL_STORE, credential)
  } finally {
    db.close()
  }
}

/** 语义化别名：把版本 1 的离线队列迁移到版本 2 的草稿身份格式。 */
export const migrateQueueToV2 = migrateSyncQueueToV2
export const upgradeSyncQueueToV2 = migrateSyncQueueToV2

export async function enqueueSync(item: Omit<SyncQueueEntry, 'id' | 'retries' | 'synced'>): Promise<number> {
  const db = await openSyncDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(SYNC_STORE, 'readwrite')
    const store = tx.objectStore(SYNC_STORE)
    const draftId = item.draftId ? String(item.draftId) : null
    const record: OfflineQueueRecordV2 = {
      schemaVersion: 2,
      draftId,
      idempotencyKey: draftId ? `dq:${draftId}` : null,
      moduleKey: item.moduleKey,
      rowId: item.rowId,
      action: item.action,
      payload: { ...item.payload },
      createdAt: item.createdAt,
      updatedAt: new Date().toISOString(),
      status: draftId ? 'pending' : 'needs_verification',
      retries: 0,
      synced: false,
      credential: item.credential ?? null,
      receipt: null,
      lastError: null,
      source: 'enqueueSync',
      sourceRef: `enqueue:${item.createdAt}:${item.moduleKey}`,
    }
    const request = store.add(record)
    request.onsuccess = () => {
      db.close()
      resolve(request.result as number)
    }
    request.onerror = () => {
      db.close()
      reject(request.error)
    }
  })
}

/** 兼容旧调用：返回尚未 synced 的队列行（v2 记录映射回 SyncQueueEntry 形状）。 */
export async function getPendingSyncs(): Promise<SyncQueueEntry[]> {
  const records = await getAllQueueRecords()
  return records
    .filter((record) => !record.synced)
    .map((record) => ({
      id: Number(record.id),
      moduleKey: record.moduleKey,
      rowId: typeof record.rowId === 'number' ? record.rowId : 0,
      action: record.action,
      payload: Object.fromEntries(
        Object.entries(record.payload || {}).map(([key, value]) => [key, String(value ?? '')]),
      ),
      createdAt: record.createdAt,
      retries: record.retries,
      synced: record.synced,
      draftId: record.draftId,
      credential: record.credential,
    }))
}

export async function markSynced(id: number): Promise<void> {
  await updateQueueRecordById(id, (record) => ({
    ...record,
    synced: true,
    status: 'succeeded',
    updatedAt: new Date().toISOString(),
    receipt: record.receipt ?? { submittedAt: new Date().toISOString() },
    lastError: null,
  }))
}

export async function incrementRetry(id: number): Promise<void> {
  await updateQueueRecordById(id, (record) => ({
    ...record,
    retries: record.retries + 1,
    status: record.status === 'succeeded' ? record.status : 'failed',
    updatedAt: new Date().toISOString(),
    lastError: record.lastError || '提交失败，可继续办理',
  }))
}

/** 离线草稿管理 */
export type DraftEntry = {
  id: number
  moduleKey: string
  values: Record<string, string>
  createdAt: string
  lastEdited: string
  uploaded: boolean
  /** v2：草稿的稳定身份，队列重提时必须沿用 */
  draftId?: string
}

const DRAFT_STORE = 'drafts'

async function openDraftDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(`${DB_NAME}-drafts`, 1)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(DRAFT_STORE)) {
        db.createObjectStore(DRAFT_STORE, { keyPath: 'id', autoIncrement: true })
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export async function saveDraft(
  moduleKey: string,
  values: Record<string, string>,
  draftId?: string,
): Promise<number> {
  const db = await openDraftDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DRAFT_STORE, 'readwrite')
    const store = tx.objectStore(DRAFT_STORE)
    const entry: Omit<DraftEntry, 'id'> = {
      moduleKey,
      values,
      createdAt: new Date().toISOString(),
      lastEdited: new Date().toISOString(),
      uploaded: false,
      ...(draftId ? { draftId } : {}),
    }
    const request = store.add(entry)
    request.onsuccess = () => {
      db.close()
      resolve(request.result as number)
    }
    request.onerror = () => {
      db.close()
      reject(request.error)
    }
  })
}

export async function getDrafts(moduleKey?: string): Promise<DraftEntry[]> {
  const db = await openDraftDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DRAFT_STORE, 'readonly')
    const store = tx.objectStore(DRAFT_STORE)
    const request = store.getAll()
    request.onsuccess = () => {
      db.close()
      let entries = request.result as DraftEntry[]
      if (moduleKey) {
        entries = entries.filter((e) => e.moduleKey === moduleKey)
      }
      resolve(entries.filter((e) => !e.uploaded))
    }
    request.onerror = () => {
      db.close()
      reject(request.error)
    }
  })
}

export async function markDraftUploaded(id: number): Promise<void> {
  const db = await openDraftDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DRAFT_STORE, 'readwrite')
    const store = tx.objectStore(DRAFT_STORE)
    const getReq = store.get(id)
    getReq.onsuccess = () => {
      const entry = getReq.result as DraftEntry
      if (entry) {
        entry.uploaded = true
        store.put(entry)
      }
    }
    tx.oncomplete = () => {
      db.close()
      resolve()
    }
    tx.onerror = () => {
      db.close()
      reject(tx.error)
    }
  })
}