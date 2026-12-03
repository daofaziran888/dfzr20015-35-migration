/**
 * 离线队列 v2 恢复引擎（Vue 工作台数据层使用）。
 *
 * 与 public/desk/queue-engine.js 实现同一套契约：
 *  - IndexedDB `field-patrol-db-sync` 从版本 1 迁移到 2，队列记录携带 draftId 与凭据；
 *  - 有凭据的旧操作先核对落地（verify），已落地不重办，未落地用迁移身份 + 稳定幂等键续办；
 *  - 无可确认身份的旧操作保持 needs_verification（待核），绝不按同内容自动标记/提交；
 *  - 处理中的记录先落盘 submitting 与原字段，失败置 failed 且身份字段保留、可继续；
 *  - 重复恢复 / 新旧恢复并发由「状态机 + 幂等键 + 传输层去重」兜底。
 *
 * 传输层可注入：测试用假服务器；真实 Vue 接线使用 createLocalQueueTransport()，
 * 把提交/核对落到本地数据服务（localStorage 业务表），并按 draftId 幂等。
 */
import {
  addQueueRecord,
  getAllQueueRecords,
  getQueueRecordById,
  migrateSyncQueueToV2,
  updateQueueRecordById,
} from '@/data/idb-store'
import type {
  DraftConfirmationCredential,
  OfflineQueueRecordV2,
  QueueReceipt,
  QueueStatusV2,
} from '@/data/idb-store'
import { listRows } from '@/data/local-store'
import { createEntry } from '@/api/local-service'

export type { OfflineQueueRecordV2, QueueStatusV2, DraftConfirmationCredential, QueueReceipt }

export interface QueueSubmitInput {
  draftId: string
  idempotencyKey: string
  credential?: DraftConfirmationCredential | null
  payload: Record<string, unknown>
  record?: OfflineQueueRecordV2
}

export interface QueueSubmitResult {
  ok: boolean
  receipt?: QueueReceipt | null
  duplicate?: boolean
  error?: string
}

export interface QueueVerifyInput {
  draftId: string
  credential: DraftConfirmationCredential
  record?: OfflineQueueRecordV2
}

export interface QueueVerifyResult {
  landed: boolean
  receipt?: QueueReceipt | null
  error?: string
}

export interface QueueTransport {
  submit(input: QueueSubmitInput): Promise<QueueSubmitResult>
  verify?(input: QueueVerifyInput): Promise<QueueVerifyResult>
}

export interface QueueActionOutcome {
  id: IDBValidKey
  queueId?: string
  draftId: string | null
  action:
    | 'skipped-succeeded'
    | 'kept-needs-verification'
    | 'verified-landed'
    | 'verify-failed'
    | 'submitted'
    | 'already-succeeded'
    | 'failed'
    | 'missing'
  error?: string
  receipt?: QueueReceipt | null
}

export interface RecoveryReport {
  at: string
  migrated: number
  migrationSkipped: boolean
  total: number
  actions: QueueActionOutcome[]
  counts: Record<QueueStatusV2 | 'total', number>
  summary: {
    total: number
    verifiedLanded: number
    submitted: number
    alreadySubscribed: number
    alreadySucceeded: number
    needsVerification: number
    failed: number
    skipped: number
  }
  /** 本次恢复新到达终态成功的条数（供 performSync 返回 synced） */
  synced: number
  failedCount: number
}

function nowIso(): string {
  return new Date().toISOString()
}

function uuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `draft-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : '处理失败'
}

/**
 * 本地数据服务传输：把队列提交落到各模块的 localStorage 业务表，
 * 并以 draftId / idempotencyKey / credentialToken 作为落地核对与幂等依据。
 */
export function createLocalQueueTransport(): QueueTransport {
  function moduleOf(record?: OfflineQueueRecordV2): string {
    return record?.moduleKey && record.moduleKey !== 'unknown' ? record.moduleKey : 'sync_queue'
  }

  return {
    async submit(input: QueueSubmitInput): Promise<QueueSubmitResult> {
      const moduleKey = moduleOf(input.record)
      const existing = listRows(moduleKey).find(
        (row) =>
          String(row.draftId ?? '') === input.draftId ||
          String(row.idempotencyKey ?? '') === input.idempotencyKey,
      )
      if (existing) {
        return {
          ok: true,
          duplicate: true,
          receipt: { entryId: existing.id, landedAt: nowIso() },
        }
      }
      const values: Record<string, string> = {}
      for (const [key, value] of Object.entries(input.payload || {})) {
        values[key] = value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value)
      }
      const result = createEntry(moduleKey, values, {
        draftId: input.draftId,
        idempotencyKey: input.idempotencyKey,
        credentialToken: input.credential?.token ?? '',
      })
      if (!result.ok) {
        return { ok: false, error: result.message }
      }
      const rows = listRows(moduleKey)
      const created = rows[rows.length - 1]
      return {
        ok: true,
        receipt: { entryId: created?.id ?? null, landedAt: nowIso() },
      }
    },

    async verify(input: QueueVerifyInput): Promise<QueueVerifyResult> {
      const moduleKey = moduleOf(input.record)
      const rows = listRows(moduleKey)
      const hit = rows.find(
        (row) =>
          String(row.draftId ?? '') === input.draftId ||
          (!!input.credential?.token && String(row.credentialToken ?? '') === input.credential.token),
      )
      if (!hit) return { landed: false }
      return {
        landed: true,
        receipt: { entryId: hit.id, landedAt: String(hit.status ?? nowIso()) },
      }
    },
  }
}

export interface OfflineQueueEngineOptions {
  transport?: QueueTransport
  now?: () => string
  uuid?: () => string
}

export function createOfflineQueueEngine(options: OfflineQueueEngineOptions = {}) {
  let transport: QueueTransport = options.transport ?? createLocalQueueTransport()
  const now = options.now ?? nowIso
  const makeUuid = options.uuid ?? uuid
  let activeRecovery: Promise<RecoveryReport> | null = null

  /** 运行时替换传输（测试注入假服务 / 现场切换 HTTP 端点）。 */
  function setTransport(next: QueueTransport): void {
    transport = next
  }

  async function list(): Promise<OfflineQueueRecordV2[]> {
    return getAllQueueRecords()
  }

  async function counts(): Promise<Record<QueueStatusV2 | 'total', number>> {
    const records = await list()
    const result = {
      total: records.length,
      pending: 0,
      verifying: 0,
      submitting: 0,
      succeeded: 0,
      needs_verification: 0,
      failed: 0,
    } as Record<QueueStatusV2 | 'total', number>
    for (const record of records) {
      result[record.status] = (result[record.status] ?? 0) + 1
    }
    return result
  }

  async function migrate(): Promise<{ migrated: number; total: number; skipped: boolean; identified: number; needsVerification: number }> {
    return migrateSyncQueueToV2()
  }

  async function enqueue(input: {
    draftId?: string
    idempotencyKey?: string
    moduleKey: string
    action?: OfflineQueueRecordV2['action']
    payload: Record<string, unknown>
    credential?: DraftConfirmationCredential | null
    source?: string
    draftPk?: number
  }): Promise<OfflineQueueRecordV2> {
    const draftId = input.draftId ? String(input.draftId) : makeUuid()
    const records = await list()
    const existing = records.find((record) => String(record.draftId ?? '') === draftId)
    if (existing) return existing
    const record: OfflineQueueRecordV2 = {
      schemaVersion: 2,
      draftId,
      idempotencyKey: input.idempotencyKey || `dq:${draftId}`,
      moduleKey: input.moduleKey,
      action: input.action || 'create',
      payload: JSON.parse(JSON.stringify(input.payload || {})),
      createdAt: now(),
      updatedAt: now(),
      status: 'pending',
      retries: 0,
      synced: false,
      credential: input.credential ?? null,
      receipt: null,
      lastError: null,
      source: input.source || 'new-draft',
      sourceRef: `new:${draftId}`,
      ...(input.draftPk !== undefined ? { draftPk: input.draftPk } : {}),
    }
    const id = await addQueueRecord(record)
    return { ...record, id }
  }

  async function findByDraftId(draftId: string): Promise<OfflineQueueRecordV2 | undefined> {
    const records = await list()
    return records.find((record) => String(record.draftId ?? '') === String(draftId))
  }

  async function verifyById(key: IDBValidKey): Promise<{ landed: boolean; receipt?: QueueReceipt | null; error?: string }> {
    const record = await getQueueRecordById(key)
    if (!record) throw new Error(`队列记录不存在：${String(key)}`)
    if (record.status === 'succeeded') return { landed: true, receipt: record.receipt || null }
    if (!record.draftId || !record.credential?.token || typeof transport.verify !== 'function') {
      return { landed: false }
    }
    await updateQueueRecordById(key, (r) => ({ ...r, status: 'verifying', updatedAt: now() }))
    try {
      const result = await transport.verify({
        draftId: record.draftId,
        credential: record.credential,
        record,
      })
      if (result.landed) {
        await updateQueueRecordById(key, (r) => ({
          ...r,
          status: 'succeeded',
          synced: true,
          receipt: result.receipt || r.receipt || { verifiedAt: now() },
          lastError: null,
          updatedAt: now(),
        }))
        return { landed: true, receipt: result.receipt || null }
      }
      await updateQueueRecordById(key, (r) => ({ ...r, status: 'pending', updatedAt: now() }))
      return { landed: false, receipt: result.receipt || null }
    } catch (error) {
      const message = messageOf(error)
      await updateQueueRecordById(key, (r) => ({
        ...r,
        status: 'failed',
        retries: r.retries + 1,
        lastError: `核对失败：${message}`,
        updatedAt: now(),
      }))
      return { landed: false, error: message }
    }
  }

  async function submitById(key: IDBValidKey): Promise<QueueActionOutcome> {
    const before = await getQueueRecordById(key)
    if (!before) throw new Error(`队列记录不存在：${String(key)}`)
    if (before.status === 'succeeded') {
      return { id: key, draftId: before.draftId, action: 'skipped-succeeded' }
    }
    if (!before.draftId) {
      await updateQueueRecordById(key, (r) => ({ ...r, status: 'needs_verification', updatedAt: now() }))
      return { id: key, draftId: null, action: 'kept-needs-verification' }
    }

    const idempotencyKey = before.idempotencyKey || `dq:${before.draftId}`
    // 先把「办理中 + 旧身份 + 原字段」持久化，再发起请求；失败也能从该现场继续。
    await updateQueueRecordById(key, (r) => ({
      ...r,
      idempotencyKey,
      status: 'submitting',
      lastError: null,
      updatedAt: now(),
    }))
    const current = await getQueueRecordById(key)
    if (!current) throw new Error(`队列记录不存在：${String(key)}`)

    let outcome: QueueSubmitResult
    try {
      outcome = await transport.submit({
        draftId: current.draftId as string,
        idempotencyKey,
        credential: current.credential,
        payload: current.payload || {},
        record: current,
      })
    } catch (error) {
      const message = messageOf(error)
      await updateQueueRecordById(key, (r) => ({
        ...r,
        status: 'failed',
        retries: r.retries + 1,
        lastError: `提交失败：${message}`,
        updatedAt: now(),
      }))
      return { id: key, draftId: current.draftId, action: 'failed', error: message }
    }

    if (!outcome.ok) {
      await updateQueueRecordById(key, (r) => ({
        ...r,
        status: 'failed',
        retries: r.retries + 1,
        lastError: `提交失败：${outcome.error || '服务端拒绝'}`,
        updatedAt: now(),
      }))
      return { id: key, draftId: current.draftId, action: 'failed', error: outcome.error }
    }

    if (outcome.duplicate) {
      await updateQueueRecordById(key, (r) => ({
        ...r,
        status: 'succeeded',
        synced: true,
        receipt: outcome.receipt || r.receipt || { duplicatedAt: now() },
        lastError: null,
        updatedAt: now(),
      }))
      return { id: key, draftId: current.draftId, action: 'already-succeeded', receipt: outcome.receipt }
    }

    await updateQueueRecordById(key, (r) => ({
      ...r,
      status: 'succeeded',
      synced: true,
      receipt: outcome.receipt || { submittedAt: now() },
      lastError: null,
      updatedAt: now(),
    }))
    return { id: key, draftId: current.draftId, action: 'submitted', receipt: outcome.receipt }
  }

  /** 单条恢复决策：凭据项先核对；无身份项保持待核；其余按原身份提交/续办。 */
  async function processRecord(record: OfflineQueueRecordV2): Promise<QueueActionOutcome> {
    if (record.id === undefined) throw new Error('队列记录缺少主键')
    const key: IDBValidKey = record.id
    if (record.status === 'succeeded') {
      return { id: key, draftId: record.draftId, action: 'skipped-succeeded' }
    }
    if (!record.draftId || record.status === 'needs_verification') {
      if (record.status !== 'needs_verification') {
        await updateQueueRecordById(key, (r) => ({ ...r, status: 'needs_verification', updatedAt: now() }))
      }
      return { id: key, draftId: record.draftId, action: 'kept-needs-verification' }
    }

    const hasCredential = !!(record.credential?.token && record.credential.draftId)
    if (hasCredential && typeof transport.verify === 'function') {
      const verification = await verifyById(key)
      if (verification.landed) {
        return { id: key, draftId: record.draftId, action: 'verified-landed', receipt: verification.receipt }
      }
      if (verification.error) {
        return { id: key, draftId: record.draftId, action: 'verify-failed', error: verification.error }
      }
      // 核对明确未落地 -> 继续用迁移出的身份与原字段提交。
    }
    return submitById(key)
  }

  async function runRecovery(options: { onlyDraftId?: string } = {}): Promise<RecoveryReport> {
    const migration = await migrate()
    const records = await list()
    const actions: QueueActionOutcome[] = []
    for (const record of records) {
      if (options.onlyDraftId && String(record.draftId ?? '') !== options.onlyDraftId) continue
      actions.push(await processRecord(record))
    }
    const countsResult = await counts()
    const summary = {
      total: actions.length,
      verifiedLanded: actions.filter((a) => a.action === 'verified-landed').length,
      submitted: actions.filter((a) => a.action === 'submitted').length,
      alreadySubscribed: actions.filter((a) => a.action === 'already-succeeded').length,
      alreadySucceeded: actions.filter((a) => a.action === 'skipped-succeeded').length,
      needsVerification: actions.filter((a) => a.action === 'kept-needs-verification').length,
      failed: actions.filter((a) => a.action === 'failed' || a.action === 'verify-failed').length,
      skipped: actions.filter((a) => a.action === 'missing').length,
    }
    return {
      at: now(),
      migrated: migration.migrated,
      migrationSkipped: migration.skipped,
      total: records.length,
      actions,
      counts: countsResult,
      summary,
      synced: summary.verifiedLanded + summary.submitted + summary.alreadySubscribed,
      failedCount: summary.failed,
    }
  }

  function recover(options: { onlyDraftId?: string } = {}): Promise<RecoveryReport> {
    // 同引擎并发恢复复用同一次执行，避免新旧恢复操作在本端重叠。
    if (activeRecovery && !options.onlyDraftId) return activeRecovery
    const run = runRecovery(options).finally(() => {
      if (activeRecovery === run) activeRecovery = null
    })
    if (!options.onlyDraftId) activeRecovery = run
    return run
  }

  async function resumeByDraftId(draftId: string): Promise<QueueActionOutcome> {
    const record = await findByDraftId(draftId)
    if (!record || record.id === undefined) throw new Error(`没有身份为 ${draftId} 的队列记录`)
    return processRecord(record)
  }

  async function verifyByDraftId(draftId: string) {
    const record = await findByDraftId(draftId)
    if (!record || record.id === undefined) throw new Error(`没有身份为 ${draftId} 的队列记录`)
    return verifyById(record.id)
  }

  async function resolveNeedsVerification(
    key: IDBValidKey,
    identity: { draftId: string; credential?: DraftConfirmationCredential | null },
  ): Promise<OfflineQueueRecordV2> {
    return updateQueueRecordById(key, (record) => ({
      ...record,
      draftId: identity.draftId,
      idempotencyKey: record.idempotencyKey || `dq:${identity.draftId}`,
      credential: identity.credential ?? record.credential,
      status: 'pending',
      lastError: null,
      resolvedAt: now(),
      updatedAt: now(),
    }))
  }

  return {
    migrate,
    list,
    counts,
    enqueue,
    findByDraftId,
    recover,
    processRecord,
    verifyById,
    submitById,
    resumeByDraftId,
    verifyByDraftId,
    resolveNeedsVerification,
    setTransport,
    transport,
  }
}

/** 默认单例：接线到本地数据服务（与 Vue 工作台 localStorage 数据层一致）。 */
export const offlineQueue = createOfflineQueueEngine({ transport: createLocalQueueTransport() })

/* ---- 面向任务叙述的语义化别名，方便不同调用方/测试引用 ---- */

export const migrateOfflineQueueV2 = () => migrateSyncQueueToV2()
export const recoverOfflineQueue = (options?: { onlyDraftId?: string }) => offlineQueue.recover(options)
export const verifyDraftLanding = (draftId: string) => offlineQueue.verifyByDraftId(draftId)
export const resumeDraftByIdentity = (draftId: string) => offlineQueue.resumeByDraftId(draftId)
