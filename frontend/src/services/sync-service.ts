/**
 * 离线同步编排器
 *
 * v2 起：离线草稿与队列记录共享稳定的草稿身份（draftId）。
 * 打开新版时由 offlineQueue 执行 v1->v2 迁移与恢复：
 * 凭据项先核对落地、无身份项留待核、失败项保留身份字段可续办、
 * 所有重提都使用迁移出的 draftId 与稳定幂等键，杜绝同内容误标与重复提交。
 */
import {
  saveDraft,
  getDrafts,
  markDraftUploaded,
  getAllQueueRecords,
} from '@/data/idb-store'
import type { DraftEntry } from '@/data/idb-store'
import { createEntry as createLocalEntry } from '@/api/local-service'
import type { ActionResult } from '@/data/types'
import { offlineQueue } from './offline-queue'

export type SyncStatus = {
  pendingDrafts: number
  pendingSyncItems: number
  needsVerification: number
  lastSyncAt: string | null
  isOnline: boolean
}

let syncStore: SyncStatus = {
  pendingDrafts: 0,
  pendingSyncItems: 0,
  needsVerification: 0,
  lastSyncAt: null,
  isOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
}

export function getSyncStatus(): SyncStatus {
  return { ...syncStore }
}

export function setOnlineStatus(online: boolean): void {
  syncStore.isOnline = online
  if (online && (syncStore.pendingDrafts > 0 || syncStore.pendingSyncItems > 0)) {
    // 联网时自动触发身份化恢复（非阻塞）
    performSync().catch(() => {})
  }
}

function newDraftIdentity(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `draft-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * 将离线创建操作入队：草稿库与 v2 队列使用同一个 draftId，
 * 后续恢复/重提始终携带该身份与原始字段。
 */
export async function queueOfflineCreate(
  moduleKey: string,
  values: Record<string, string>,
): Promise<ActionResult> {
  try {
    const draftId = newDraftIdentity()
    const draftPk = await saveDraft(moduleKey, values, draftId)
    await offlineQueue.enqueue({
      draftId,
      moduleKey,
      payload: values,
      source: 'sync-service',
      draftPk,
    })
    await refreshStatus()
    return {
      ok: true,
      message: `已保存为离线草稿（#${draftPk}，身份 ${draftId}），联网后将按草稿身份自动提交`,
    }
  } catch (error) {
    return { ok: false, message: `离线保存失败：${error instanceof Error ? error.message : '未知错误'}` }
  }
}

/**
 * 获取所有离线草稿
 */
export async function fetchDrafts(moduleKey?: string): Promise<DraftEntry[]> {
  return getDrafts(moduleKey)
}

/**
 * 提交某个草稿到本地数据。
 * 新草稿携带 draftId 时走 v2 队列引擎（核对/幂等/续办）；
 * 没有身份的旧草稿保留原有直接登记路径。
 */
export async function submitDraft(draftIdPk: number): Promise<ActionResult> {
  const drafts = await getDrafts()
  const draft = drafts.find((d) => d.id === draftIdPk)
  if (!draft) {
    return { ok: false, message: '草稿不存在或已提交' }
  }

  if (draft.draftId) {
    const outcome = await offlineQueue.resumeByDraftId(draft.draftId)
    if (outcome.action === 'failed' || outcome.action === 'verify-failed') {
      return { ok: false, message: outcome.error || '提交失败，草稿身份与字段已保留，可继续办理' }
    }
    if (
      outcome.action === 'submitted' ||
      outcome.action === 'verified-landed' ||
      outcome.action === 'already-succeeded' ||
      outcome.action === 'skipped-succeeded'
    ) {
      await markDraftUploaded(draftIdPk)
      await refreshStatus()
      return { ok: true, message: `草稿 ${draft.draftId} 已按身份完成提交/核对` }
    }
    if (outcome.action === 'kept-needs-verification') {
      return { ok: false, message: '该旧操作缺少可确认的草稿身份，已留作待核，不能直接提交' }
    }
  }

  // 旧版草稿（无 draftId）：保持原本地登记行为。
  const result = createLocalEntry(draft.moduleKey, draft.values)
  if (result.ok) {
    await markDraftUploaded(draftIdPk)
    await refreshStatus()
  }
  return result
}

/**
 * 批量恢复所有待处理队列项（v2 身份化流程）。
 * 返回值保持 { synced, failed } 以兼容既有调用方。
 */
export async function performSync(): Promise<{ synced: number; failed: number }> {
  const report = await offlineQueue.recover()
  await reconcileDraftFlags()
  syncStore.lastSyncAt = new Date().toISOString()
  await refreshStatus()
  return { synced: report.synced, failed: report.failedCount }
}

/** 打开新版时的迁移 + 恢复入口（页面启动调用一次）。 */
export async function recoverOfflineQueue(): Promise<{
  synced: number
  failed: number
  needsVerification: number
  migrated: number
}> {
  const migration = await offlineQueue.migrate()
  const report = await offlineQueue.recover()
  await reconcileDraftFlags()
  syncStore.lastSyncAt = new Date().toISOString()
  await refreshStatus()
  return {
    synced: report.synced,
    failed: report.failedCount,
    needsVerification: report.summary.needsVerification,
    migrated: migration.migrated,
  }
}

/**
 * 仅依据显式 draftPk/draftId 关联回写草稿上传标记。
 * 不做任何「同内容匹配」——同内容的 D8/D9 各自独立，不会互相标记。
 */
async function reconcileDraftFlags(): Promise<void> {
  const [records, drafts] = await Promise.all([getAllQueueRecords(), getDrafts()])
  const succeededByIdentity = new Set(
    records.filter((r) => r.status === 'succeeded' && r.draftId).map((r) => String(r.draftId)),
  )
  for (const draft of drafts) {
    const linkedByPk = records.some(
      (r) => r.status === 'succeeded' && Number((r as Record<string, unknown>).draftPk) === draft.id,
    )
    const linkedByIdentity = draft.draftId ? succeededByIdentity.has(draft.draftId) : false
    if (linkedByPk || linkedByIdentity) {
      await markDraftUploaded(draft.id)
    }
  }
}

async function refreshStatus() {
  const [drafts, records] = await Promise.all([getDrafts(), getAllQueueRecords()])
  syncStore.pendingDrafts = drafts.length
  syncStore.pendingSyncItems = records.filter((r) => !r.synced).length
  syncStore.needsVerification = records.filter((r) => r.status === 'needs_verification').length
  syncStore.isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true
}

/** 初始化同步状态：注册联网事件，并在新版打开时执行一次迁移与恢复。 */
export async function initSync(): Promise<void> {
  if (typeof window !== 'undefined') {
    window.addEventListener('online', () => setOnlineStatus(true))
    window.addEventListener('offline', () => setOnlineStatus(false))
  }
  await refreshStatus()
  if (typeof indexedDB !== 'undefined') {
    recoverOfflineQueue().catch(() => {
      // 恢复失败不阻断工作台；用户可在队列入口手动重试，现场记录保持可续。
    })
  }
}

/** 语义化别名：打开新版时的队列恢复入口。 */
export const recoverQueue = recoverOfflineQueue
