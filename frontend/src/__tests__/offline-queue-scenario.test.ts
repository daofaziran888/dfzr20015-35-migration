/**
 * 离线队列 v1 -> v2 迁移与身份化恢复的验收场景测试。
 *
 * 完整复刻题目场景：同内容的 D8（带旧入口留下的原草稿确认凭据）、
 * D9（自有身份、无凭据）、一笔无配对凭据的同内容旧操作，
 * 以及一笔早已成功的旧操作。分别验证：
 *  - D8 服务端已落地但回执丢失 -> 核对确认后不重办；
 *  - D8 未落地 -> 用迁移出的 D8 身份与稳定幂等键续办；
 *  - D9 始终按自己的身份办理，不被 D8 的同内容结果误标；
 *  - 无身份项永远留作待核，不提交、不按内容匹配；
 *  - 已成功旧操作恢复时跳过；失败后身份与原字段保留并可继续；
 *  - 重开（新引擎实例 + 同一 IndexedDB）不产生重复提交。
 */
import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  createOfflineQueueEngine,
  createLocalQueueTransport,
} from '@/services/offline-queue'
import type { QueueTransport, QueueReceipt } from '@/services/offline-queue'
import { migrateSyncQueueToV2, getAllQueueRecords } from '@/data/idb-store'

const DB_NAME = 'field-patrol-db-sync'

const SAME_CONTENT = {
  巡检日期: '2026-12-03',
  作物阶段: '拔节期',
  长势评分: '82',
  点位名称: '南坡二号样点',
}

type ServerState = Map<string, { payload: unknown; receipt: QueueReceipt }>

function createFakeServer(initial: ServerState = new Map()) {
  const landed: ServerState = new Map(initial)
  const calls = {
    verify: [] as Array<{ draftId: string; token?: string }>,
    submit: [] as Array<{ draftId: string; idempotencyKey: string; payload: unknown; token?: string }>,
  }
  const transport: QueueTransport = {
    async verify(input) {
      calls.verify.push({ draftId: input.draftId, token: input.credential?.token })
      const hit = landed.get(input.draftId)
      return hit ? { landed: true, receipt: hit.receipt } : { landed: false }
    },
    async submit(input) {
      calls.submit.push({
        draftId: input.draftId,
        idempotencyKey: input.idempotencyKey,
        payload: input.payload,
        token: input.credential?.token,
      })
      if (landed.has(input.draftId)) {
        return { ok: true, duplicate: true, receipt: landed.get(input.draftId)?.receipt ?? null }
      }
      const receipt: QueueReceipt = { receiptId: `R-${input.draftId}`, landedAt: '2026-12-03T09:00:00.000Z' }
      landed.set(input.draftId, { payload: input.payload, receipt })
      return { ok: true, receipt }
    },
  }
  return { transport, calls, landed }
}

function seedV1Queue(rows: Array<Record<string, unknown>>): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains('sync_queue')) {
        const store = db.createObjectStore('sync_queue', { keyPath: 'id', autoIncrement: true })
        store.createIndex('synced', 'synced', { unique: false })
      }
    }
    request.onsuccess = () => {
      const db = request.result
      const tx = db.transaction('sync_queue', 'readwrite')
      const store = tx.objectStore('sync_queue')
      for (const row of rows) store.add(row)
      tx.oncomplete = () => {
        db.close()
        resolve()
      }
      tx.onerror = () => {
        db.close()
        reject(tx.error)
      }
      tx.onabort = () => {
        db.close()
        reject(tx.error)
      }
    }
    request.onerror = () => reject(request.error)
  })
}

function deleteDatabase(name: string): Promise<void> {
  return new Promise((resolve) => {
    const request = indexedDB.deleteDatabase(name)
    request.onsuccess = () => resolve()
    request.onerror = () => resolve()
    request.onblocked = () => resolve()
  })
}

function legacyScenarioRows() {
  return [
    {
      id: 1,
      moduleKey: 'inspection',
      rowId: 0,
      action: 'create',
      payload: { ...SAME_CONTENT },
      createdAt: '2026-12-03T08:00:00.000Z',
      retries: 0,
      synced: false,
      draftId: 'D8',
      credential: {
        draftId: 'D8',
        token: 'cred-D8--legacy-confirm',
        confirmedAt: '2026-12-03T08:01:00.000Z',
        source: 'legacy-entry',
      },
    },
    {
      id: 2,
      moduleKey: 'inspection',
      rowId: 0,
      action: 'create',
      payload: { ...SAME_CONTENT },
      createdAt: '2026-12-03T08:02:00.000Z',
      retries: 0,
      synced: false,
      draftId: 'D9',
    },
    {
      // 同内容但没有任何可确认草稿身份/配对凭据的旧操作
      id: 3,
      moduleKey: 'inspection',
      rowId: 0,
      action: 'create',
      payload: { ...SAME_CONTENT },
      createdAt: '2026-12-03T08:03:00.000Z',
      retries: 0,
      synced: false,
    },
    {
      // 旧端早已成功落地的操作（回滚/重开都不得再提交）
      id: 4,
      moduleKey: 'inspection',
      rowId: 0,
      action: 'create',
      payload: { ...SAME_CONTENT },
      createdAt: '2026-12-03T07:00:00.000Z',
      retries: 0,
      synced: true,
      draftId: 'D7',
      receipt: { receiptId: 'R-D7-old' },
    },
  ]
}

beforeEach(async () => {
  await deleteDatabase(DB_NAME)
})

describe('v1 -> v2 迁移', () => {
  it('把 v1 队列行迁移为携带草稿身份的 v2 记录，无身份行落为待核', async () => {
    await seedV1Queue(legacyScenarioRows())
    const result = await migrateSyncQueueToV2()
    expect(result.migrated).toBe(4)
    expect(result.identified).toBe(3) // D8 / D9 / D7
    expect(result.needsVerification).toBe(1)

    const records = await getAllQueueRecords()
    const byDraft = new Map(records.map((r) => [r.draftId ?? `#${r.id}`, r]))
    expect(byDraft.get('D8')?.status).toBe('pending')
    expect(byDraft.get('D8')?.credential?.token).toBe('cred-D8--legacy-confirm')
    expect(byDraft.get('D8')?.idempotencyKey).toBe('dq:D8')
    expect(byDraft.get('D9')?.idempotencyKey).toBe('dq:D9')
    expect(byDraft.get('D7')?.status).toBe('succeeded')

    const anonymous = records.find((r) => r.id === 3)
    expect(anonymous?.draftId).toBeNull()
    expect(anonymous?.status).toBe('needs_verification')
    // 原字段完整保留
    expect(anonymous?.payload).toEqual(SAME_CONTENT)

    // 迁移幂等：再次执行不产生重复、不改变状态
    const second = await migrateSyncQueueToV2()
    expect(second.skipped).toBe(true)
    expect((await getAllQueueRecords()).length).toBe(4)
  })

  it('兼容字符串主键（D8 直接作为 v1 行 id）的旧队列记录', async () => {
    await seedV1Queue([
      {
        id: 'D8',
        moduleKey: 'inspection',
        action: 'create',
        payload: { ...SAME_CONTENT },
        createdAt: '2026-12-03T08:00:00.000Z',
        retries: 0,
        synced: false,
        credential: { draftId: 'D8', token: 't-D8' },
      },
    ])
    const result = await migrateSyncQueueToV2()
    expect(result.migrated).toBe(1)
    const records = await getAllQueueRecords()
    expect(records).toHaveLength(1)
    expect(records[0].draftId).toBe('D8')
    expect(records[0].id).toBe('D8') // 字符串草稿码作为主键原地升级保留
    expect(records[0].legacy?.id).toBe('D8') // 完整旧行保留
    expect(records[0].status).toBe('pending')

    const server = createFakeServer()
    const engine = createOfflineQueueEngine({ transport: server.transport })
    const report = await engine.recover()
    expect(report.actions[0].action).toBe('submitted')
    expect(server.calls.submit[0].draftId).toBe('D8')
    const after = (await getAllQueueRecords())[0]
    expect(after.status).toBe('succeeded')
    expect(after.id).toBe('D8')
  })

  it('绝不因内容相同把无身份操作配到 D8/D9 上', async () => {    await seedV1Queue([
      {
        id: 1,
        moduleKey: 'inspection',
        action: 'create',
        payload: { ...SAME_CONTENT },
        createdAt: '2026-12-03T08:00:00.000Z',
        retries: 0,
        synced: false,
        draftId: 'D8',
        credential: { draftId: 'D8', token: 't-D8' },
      },
      {
        id: 2,
        moduleKey: 'inspection',
        action: 'create',
        payload: { ...SAME_CONTENT },
        createdAt: '2026-12-03T08:01:00.000Z',
        retries: 0,
        synced: false,
      },
    ])
    await migrateSyncQueueToV2()
    const records = await getAllQueueRecords()
    const anonymous = records.find((r) => r.id === 2)
    expect(anonymous?.draftId).toBeNull()
    expect(anonymous?.status).toBe('needs_verification')
  })
})

describe('升级后重开新版的恢复场景', () => {
  it('分支 A：D8 在旧端已写入成功但回执丢失 -> 凭据核对确认落地，不重办；D9 按自己身份办理；无身份项待核', async () => {
    await seedV1Queue(legacyScenarioRows())
    // 模拟旧办理在服务端实际落地（手机未拿到回执）
    const server = createFakeServer(
      new Map([['D8', { payload: SAME_CONTENT, receipt: { receiptId: 'R-D8-old-write', landedAt: '2026-12-03T08:01:05Z' } }]]),
    )
    const engine = createOfflineQueueEngine({ transport: server.transport })

    const report = await engine.recover()

    // 处置动作
    const actionByDraft = new Map(report.actions.map((a) => [a.draftId ?? `#${a.id}`, a.action]))
    expect(actionByDraft.get('D8')).toBe('verified-landed')
    expect(actionByDraft.get('D9')).toBe('submitted')
    expect(actionByDraft.get('D7')).toBe('skipped-succeeded')
    expect(actionByDraft.get('#3')).toBe('kept-needs-verification')
    expect(report.summary.needsVerification).toBe(1)
    expect(report.failedCount).toBe(0)

    // D8 只做了凭据核对，绝没有重新提交
    expect(server.calls.verify.some((c) => c.draftId === 'D8' && c.token === 'cred-D8--legacy-confirm')).toBe(true)
    expect(server.calls.submit.some((c) => c.draftId === 'D8')).toBe(false)
    // D9 用自己的身份与稳定幂等键提交，原字段一致
    const d9Submit = server.calls.submit.find((c) => c.draftId === 'D9')
    expect(d9Submit).toBeTruthy()
    expect(d9Submit?.idempotencyKey).toBe('dq:D9')
    expect(d9Submit?.payload).toEqual(SAME_CONTENT)
    // 无身份项没有任何网络动作；D7 已成功也没有任何动作
    expect(server.calls.submit.every((c) => c.draftId !== null)).toBe(true)
    expect(server.calls.submit.filter((c) => c.draftId === 'D7')).toHaveLength(0)
    expect(server.calls.verify.filter((c) => c.draftId === 'D7')).toHaveLength(0)

    // 落库状态
    const records = await getAllQueueRecords()
    const byDraft = new Map(records.map((r) => [r.draftId ?? `#${r.id}`, r]))
    expect(byDraft.get('D8')?.status).toBe('succeeded')
    expect(byDraft.get('D8')?.receipt?.receiptId).toBe('R-D8-old-write')
    expect(byDraft.get('D9')?.status).toBe('succeeded')
    expect(byDraft.get('D9')?.receipt?.receiptId).toBe('R-D9')
    expect(byDraft.get('#3')?.status).toBe('needs_verification')
    expect(byDraft.get('D7')?.status).toBe('succeeded')

    // 服务端最终只有预落地的 D8 与新办理的 D9，没有匿名项、没有重复 D8
    expect([...server.landed.keys()].sort()).toEqual(['D8', 'D9'])

    // —— 模拟关闭页面后再次重开新版（新引擎实例，同一 IndexedDB 与服务端）——
    const reopenServer = createFakeServer(server.landed)
    const reopened = createOfflineQueueEngine({ transport: reopenServer.transport })
    const second = await reopened.recover()
    expect(second.summary.submitted).toBe(0)
    expect(second.summary.verifiedLanded).toBe(0) // D8/D9/D7 均为终态直接跳过
    expect(second.summary.alreadySucceeded).toBe(3) // D8、D9、D7
    expect(second.summary.needsVerification).toBe(1)
    expect(reopenServer.calls.submit).toHaveLength(0)
    expect(reopenServer.calls.verify).toHaveLength(0)
    expect((await getAllQueueRecords()).filter((r) => r.status === 'needs_verification')).toHaveLength(1)
  })

  it('分支 B：D8 核对未落地 -> 用迁移出的 D8 身份与原字段续办；D9 同样各自办理；无身份项仍待核', async () => {
    await seedV1Queue(legacyScenarioRows())
    const server = createFakeServer() // 服务端为空：旧写入实际未成立
    const engine = createOfflineQueueEngine({ transport: server.transport })

    const report = await engine.recover()
    const actionByDraft = new Map(report.actions.map((a) => [a.draftId ?? `#${a.id}`, a.action]))
    expect(actionByDraft.get('D8')).toBe('submitted') // 核对未落地后续办
    expect(actionByDraft.get('D9')).toBe('submitted')
    expect(actionByDraft.get('#3')).toBe('kept-needs-verification')

    const d8Submit = server.calls.submit.find((c) => c.draftId === 'D8')
    expect(d8Submit).toBeTruthy()
    // 关键：续办使用迁移出的草稿身份，而不是新生成的身份
    expect(d8Submit?.draftId).toBe('D8')
    expect(d8Submit?.idempotencyKey).toBe('dq:D8')
    expect(d8Submit?.token).toBe('cred-D8--legacy-confirm')
    expect(d8Submit?.payload).toEqual(SAME_CONTENT)

    const d9Submit = server.calls.submit.find((c) => c.draftId === 'D9')
    expect(d9Submit?.idempotencyKey).toBe('dq:D9')
    expect(d9Submit?.payload).toEqual(SAME_CONTENT)

    // D8、D9 是两条独立落地（同内容也不合并），匿名项从未提交
    expect([...server.landed.keys()].sort()).toEqual(['D8', 'D9'])
    const records = await getAllQueueRecords()
    expect(records.find((r) => r.draftId === 'D8')?.status).toBe('succeeded')
    expect(records.find((r) => r.draftId === 'D9')?.status).toBe('succeeded')
    expect(records.find((r) => r.id === 3)?.status).toBe('needs_verification')
  })

  it('处理失败后保留旧身份与原字段，续办沿用同一幂等键且只落地一次', async () => {
    await seedV1Queue([
      {
        id: 1,
        moduleKey: 'inspection',
        action: 'create',
        payload: { ...SAME_CONTENT },
        createdAt: '2026-12-03T08:00:00.000Z',
        retries: 0,
        synced: false,
        draftId: 'D10',
      },
    ])

    const failing = createOfflineQueueEngine({
      transport: {
        async submit() {
          throw new Error('network unreachable')
        },
      },
    })
    const first = await failing.recover()
    expect(first.actions[0].action).toBe('failed')

    let persisted = (await getAllQueueRecords()).find((r) => r.draftId === 'D10')
    expect(persisted?.status).toBe('failed')
    expect(persisted?.retries).toBe(1)
    expect(persisted?.lastError).toContain('network unreachable')
    expect(persisted?.draftId).toBe('D10')
    expect(persisted?.idempotencyKey).toBe('dq:D10')
    expect(persisted?.payload).toEqual(SAME_CONTENT)

    // 网络恢复后继续办理：新引擎实例 + 成功传输
    const server = createFakeServer()
    const resumed = createOfflineQueueEngine({ transport: server.transport })
    const outcome = await resumed.resumeByDraftId('D10')
    expect(outcome.action).toBe('submitted')
    const d10 = server.calls.submit.find((c) => c.draftId === 'D10')
    expect(d10?.idempotencyKey).toBe('dq:D10')
    expect(d10?.payload).toEqual(SAME_CONTENT)
    persisted = (await getAllQueueRecords()).find((r) => r.draftId === 'D10')
    expect(persisted?.status).toBe('succeeded')
  })

  it('待核项可在绑定可确认身份后继续办理', async () => {
    await seedV1Queue([
      {
        id: 1,
        moduleKey: 'inspection',
        action: 'create',
        payload: { ...SAME_CONTENT },
        createdAt: '2026-12-03T08:00:00.000Z',
        retries: 0,
        synced: false,
      },
    ])
    const server = createFakeServer()
    const engine = createOfflineQueueEngine({ transport: server.transport })
    await engine.recover()
    const anonymous = (await getAllQueueRecords()).find((r) => r.id === 1)
    expect(anonymous?.status).toBe('needs_verification')

    await engine.resolveNeedsVerification(1, { draftId: 'D11' })
    const outcome = await engine.resumeByDraftId('D11')
    expect(outcome.action).toBe('submitted')
    expect(server.calls.submit.find((c) => c.draftId === 'D11')?.idempotencyKey).toBe('dq:D11')
  })
})

describe('本地数据传输适配器（Vue 接线）', () => {
  it('按 draftId 幂等落地并可凭身份核对，同内容不同身份各自登记', async () => {
    const transport = createLocalQueueTransport()
    const payload = { 记录类型: '巡检', 数据大小: '1KB', 创建时间: '2026-12-03' }
    const d8 = await transport.submit({
      draftId: 'D8',
      idempotencyKey: 'dq:D8',
      credential: { draftId: 'D8', token: 'tok-D8' },
      payload,
      record: { id: 1, schemaVersion: 2, draftId: 'D8', idempotencyKey: 'dq:D8', moduleKey: 'sync_queue', action: 'create', payload, createdAt: '', status: 'pending', retries: 0, synced: false, credential: null, receipt: null, lastError: null } as never,
    })
    expect(d8.ok).toBe(true)
    const d8Again = await transport.submit({
      draftId: 'D8',
      idempotencyKey: 'dq:D8',
      payload,
      record: { moduleKey: 'sync_queue' } as never,
    })
    expect(d8Again.duplicate).toBe(true)

    const verifyD8 = await transport.verify!({
      draftId: 'D8',
      credential: { draftId: 'D8', token: 'tok-D8' },
      record: { moduleKey: 'sync_queue' } as never,
    })
    expect(verifyD8.landed).toBe(true)

    const d9 = await transport.submit({
      draftId: 'D9',
      idempotencyKey: 'dq:D9',
      payload,
      record: { moduleKey: 'sync_queue' } as never,
    })
    expect(d9.ok).toBe(true)
    const verifyD9 = await transport.verify!({
      draftId: 'D9',
      credential: { draftId: 'D9', token: 'other' },
      record: { moduleKey: 'sync_queue' } as never,
    })
    expect(verifyD9.landed).toBe(true)
  })
})
