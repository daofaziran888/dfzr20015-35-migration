/**
 * 移动端 /desk 队列引擎（public/desk/queue-engine.js）验收测试。
 * 直接驱动真实静态入口使用的 ESM 模块 + fake-indexeddb，
 * 覆盖题目规定的 D8（凭据在独立旧凭据存储中）/ D9 / 无身份旧操作升级场景。
 */
import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createQueueEngine,
  createHttpTransport,
  normalizeLegacyRecord,
  QueueStatus,
} from '../../public/desk/queue-engine.js'
import { createQueuePanel } from '../../public/desk/queue-panel.js'

const DB_NAME = 'field-notebook-v1'
const SAME = { site: '南坡二号样点', note: '同内容观察笔记', point: { lat: 30.1, lon: 119.2, accuracy: 8 }, created: '2026-12-03T08:00:00.000Z' }

function fakeServer(initial = new Map()) {
  const landed = new Map(initial)
  const calls = { verify: [], submit: [] }
  const transport = {
    async verify(input) {
      calls.verify.push({ draftId: input.draftId, token: input.credential?.token })
      const hit = landed.get(input.draftId)
      return hit ? { landed: true, receipt: hit.receipt } : { landed: false }
    },
    async submit(input) {
      calls.submit.push({ draftId: input.draftId, idempotencyKey: input.idempotencyKey, payload: input.payload, token: input.credential?.token })
      if (landed.has(input.draftId)) return { ok: true, duplicate: true, receipt: landed.get(input.draftId).receipt }
      const receipt = { receiptId: `R-${input.draftId}` }
      landed.set(input.draftId, { receipt })
      return { ok: true, receipt }
    },
  }
  return { transport, calls, landed }
}

function seedV1() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => {
      const db = request.result
      // v1 观察日志：D8、D9 同内容，主键即草稿身份。
      const observations = db.createObjectStore('observations', { keyPath: 'id' })
      observations.add({ id: 'D8', ...SAME })
      observations.add({ id: 'D9', ...SAME })
      // 旧入口的凭据留存在独立的旧凭据存储中（D8 实际开始办理时留下）。
      const confirmations = db.createObjectStore('draft_confirmations', { keyPath: 'draftId' })
      confirmations.add({
        draftId: 'D8',
        token: 'desk-D8-confirmation-token',
        confirmedAt: '2026-12-03T08:01:00.000Z',
        source: 'legacy-desk-entry',
      })
      // 一笔同内容但无身份、无配对凭据的旧队列操作（数字自增主键）。
      const queue = db.createObjectStore('queue', { keyPath: 'id', autoIncrement: true })
      queue.add({ moduleKey: 'desk-observation', action: 'create', payload: { ...SAME }, createdAt: '2026-12-03T08:03:00.000Z', retries: 0, synced: false })
    }
    request.onsuccess = () => {
      const db = request.result
      db.close()
      resolve()
    }
    request.onerror = () => reject(request.error)
  })
}

function deleteDB() {
  return new Promise((resolve) => {
    const r = indexedDB.deleteDatabase(DB_NAME)
    r.onsuccess = r.onerror = r.onblocked = () => resolve()
  })
}

beforeEach(async () => {
  await deleteDB()
  localStorage.clear()
})

describe('desk 引擎 v1 -> v2 迁移', () => {
  it('从 observations / 旧 queue / 旧凭据存储迁移身份与凭据，无身份行落待核', async () => {
    await seedV1()
    const engine = createQueueEngine({ transport: fakeServer().transport })
    const result = await engine.migrate()
    expect(result.migrated).toBe(3) // D8、D9、匿名旧操作
    expect(result.identified).toBe(2)
    expect(result.needsVerification).toBe(1)

    const records = await engine.list()
    const d8 = records.find((r) => r.draftId === 'D8')
    const d9 = records.find((r) => r.draftId === 'D9')
    const anon = records.find((r) => r.status === QueueStatus.NEEDS_VERIFICATION)
    expect(d8.credential.token).toBe('desk-D8-confirmation-token')
    expect(d8.idempotencyKey).toBe('dq:D8')
    expect(d8.payload.site).toBe(SAME.site) // 原字段保留
    expect(d9.idempotencyKey).toBe('dq:D9')
    expect(anon.draftId).toBeNull()
    expect(anon.payload.note).toBe(SAME.note) // 同内容也不分配身份
    await engine.close()
  })

  it('normalizeLegacyRecord 不把数字自增主键误判为草稿身份', () => {
    const anon = normalizeLegacyRecord({ id: 12, payload: { site: 'x' } }, 'queue')
    expect(anon.draftId).toBeNull()
    expect(anon.status).toBe(QueueStatus.NEEDS_VERIFICATION)
    const d8 = normalizeLegacyRecord({ id: 'D8', site: 'x' }, 'observations')
    expect(d8.draftId).toBe('D8')
    expect(d8.status).toBe(QueueStatus.PENDING)
  })

  it('可从 localStorage 的凭据映射中发现旧凭据', async () => {
    localStorage.setItem(
      'field-notebook-draft-credentials',
      JSON.stringify({ D8: { draftId: 'D8', token: 'ls-token-D8', confirmedAt: '2026-12-03' } }),
    )
    const credentialMap = new Map()
    // 经由迁移路径间接验证：只播种一条 observations D8（无内嵌凭据）
    await new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1)
      req.onupgradeneeded = () => req.result.createObjectStore('observations', { keyPath: 'id' })
      req.onsuccess = () => {
        const db = req.result
        const tx = db.transaction('observations', 'readwrite')
        tx.objectStore('observations').put({ id: 'D8', ...SAME })
        tx.oncomplete = () => {
          db.close()
          resolve()
        }
        tx.onerror = () => reject(tx.error)
      }
      req.onerror = () => reject(req.error)
    })
    const engine = createQueueEngine({ transport: fakeServer().transport })
    await engine.migrate()
    const d8 = (await engine.list()).find((r) => r.draftId === 'D8')
    expect(d8.credential?.token).toBe('ls-token-D8')
    expect(credentialMap.size).toBe(0)
    await engine.close()
  })
})

describe('desk 升级重开恢复场景', () => {
  it('D8 已落地（回执丢失）-> 凭据核对成功不重办；D9 按 D9 身份提交；匿名项待核；重开无重复', async () => {
    await seedV1()
    const server = fakeServer(
      new Map([['D8', { receipt: { receiptId: 'R-D8-lost-receipt' } }]]),
    )
    const engine = createQueueEngine({ transport: server.transport })

    const report = await engine.recover()
    const byDraft = new Map(report.actions.map((a) => [a.draftId ?? a.queueId, a.action]))
    expect(byDraft.get('D8')).toBe('verified-landed')
    expect(byDraft.get('D9')).toBe('submitted')
    expect([...byDraft.values()].filter((a) => a === 'kept-needs-verification')).toHaveLength(1)
    expect(report.summary.failed).toBe(0)

    expect(server.calls.verify).toContainEqual(expect.objectContaining({ draftId: 'D8', token: 'desk-D8-confirmation-token' }))
    expect(server.calls.submit.some((c) => c.draftId === 'D8')).toBe(false)
    const d9 = server.calls.submit.find((c) => c.draftId === 'D9')
    expect(d9.idempotencyKey).toBe('dq:D9')
    expect(d9.payload.site).toBe(SAME.site)
    expect([...server.landed.keys()].sort()).toEqual(['D8', 'D9'])

    // 模拟关闭页面后重开新版：新引擎实例复用同一 IndexedDB
    const server2 = fakeServer(server.landed)
    const reopened = createQueueEngine({ transport: server2.transport })
    const report2 = await reopened.recover()
    expect(report2.summary.submitted).toBe(0)
    expect(report2.summary.verifiedLanded).toBe(0)
    expect(report2.summary.alreadySucceeded).toBe(2) // D8、D9 终态跳过
    expect(report2.summary.needsVerification).toBe(1)
    expect(server2.calls.submit).toHaveLength(0)
    expect(server2.calls.verify).toHaveLength(0)
    await engine.close()
    await reopened.close()
  })

  it('D8 未落地 -> 凭迁移身份续办；失败可继续且身份字段不变', async () => {
    await seedV1()
    const server = fakeServer()
    const engine = createQueueEngine({ transport: server.transport })
    const report = await engine.recover()
    const byDraft = new Map(report.actions.map((a) => [a.draftId, a.action]))
    expect(byDraft.get('D8')).toBe('submitted')
    expect(byDraft.get('D9')).toBe('submitted')
    const d8 = server.calls.submit.find((c) => c.draftId === 'D8')
    expect(d8.idempotencyKey).toBe('dq:D8')
    expect(d8.token).toBe('desk-D8-confirmation-token')
    expect(d8.payload.note).toBe(SAME.note)
    expect([...server.landed.keys()].sort()).toEqual(['D8', 'D9'])
    await engine.close()
  })

  it('传输失败后记录保持 submitting->failed 现场，resume 沿用原身份', async () => {
    await seedV1()
    const failing = createQueueEngine({
      transport: { async submit() { throw new Error('offline') } },
    })
    await failing.recover() // D8 会先 verify？失败传输没有 verify 方法 -> 直接 submit -> 失败
    let d8 = (await failing.list()).find((r) => r.draftId === 'D8')
    expect(['failed', 'submitting']).toContain(d8.status)
    expect(d8.draftId).toBe('D8')
    expect(d8.payload.site).toBe(SAME.site)
    await failing.close()

    const server = fakeServer()
    const ok = createQueueEngine({ transport: server.transport })
    const outcome = await ok.resumeByDraftId('D8')
    expect(outcome.action).toBe('submitted')
    expect(server.calls.submit.find((c) => c.draftId === 'D8')?.idempotencyKey).toBe('dq:D8')
    d8 = (await ok.list()).find((r) => r.draftId === 'D8')
    expect(d8.status).toBe(QueueStatus.SUCCEEDED)
    await ok.close()
  })
})

describe('desk HTTP 传输', () => {
  it('按配置端点发送身份/幂等键并解析核对结果', async () => {
    const calls = []
    vi.stubGlobal('fetch', async (url, options) => {
      calls.push({ url, options })
      return new Response(JSON.stringify({ landed: true, receipt: { receiptId: 'X1' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })
    try {
      const transport = createHttpTransport({ submitUrl: '/api/q/submit', verifyUrl: '/api/q/verify' })
      const verify = await transport.verify({ draftId: 'D8', credential: { draftId: 'D8', token: 't' } })
      expect(verify.landed).toBe(true)
      const submit = await transport.submit({ draftId: 'D9', idempotencyKey: 'dq:D9', payload: { a: 1 } })
      expect(submit.ok).toBe(true)
      expect(calls[0].url).toBe('/api/q/verify')
      expect(JSON.parse(calls[1].options.body)).toMatchObject({ draftId: 'D9', idempotencyKey: 'dq:D9' })
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('queue-panel 渲染', () => {
  it('渲染草稿身份、待核状态与恢复按钮', async () => {
    const root = document.createElement('div')
    document.body.appendChild(root)
    const fakeEngine = {
      list: vi.fn(async () => [
        { queueId: 'q-D8', draftId: 'D8', status: QueueStatus.SUCCEEDED, payload: { site: '南坡', note: '笔记' }, createdAt: new Date().toISOString(), credential: { token: 't' }, retries: 0, receipt: {} },
        { queueId: 'q-anon-x', draftId: null, status: QueueStatus.NEEDS_VERIFICATION, payload: { site: '同内容' }, createdAt: new Date().toISOString(), credential: null, retries: 0, receipt: null },
      ]),
      counts: vi.fn(async () => ({ total: 2, pending: 0, verifying: 0, submitting: 0, succeeded: 1, needs_verification: 1, failed: 0 })),
      recover: vi.fn(async () => ({ summary: { needsVerification: 1 } })),
      verifyRecord: vi.fn(async () => ({ landed: true })),
      resume: vi.fn(async () => ({ action: 'submitted' })),
    }
    const panel = createQueuePanel(root, fakeEngine)
    await panel.render()
    expect(root.querySelector('[data-testid="queue-recover"]')).toBeTruthy()
    expect(root.querySelector('[data-testid="queue-item-D8"]')).toBeTruthy()
    const anon = root.querySelector('[data-testid="queue-item-q-anon-x"]')
    expect(anon?.getAttribute('data-status')).toBe('needs_verification')
    expect(anon?.textContent).toContain('待核')
    expect(anon?.textContent).toContain('无身份旧操作')
    root.remove()
  })
})
