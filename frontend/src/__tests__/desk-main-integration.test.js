/**
 * /desk/main.js 接线集成测试：在 happy-dom 中载入真实 index.html 结构与 main.js，
 * 用注入的假传输走「填写表单 -> 保存到本机 -> 以同一草稿身份入队 -> 自动恢复 -> 面板渲染」。
 */
import 'fake-indexeddb/auto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

const indexHtml = readFileSync(join(process.cwd(), 'public/desk/index.html'), 'utf8')

function waitFor(fn, timeoutMs = 4000, intervalMs = 25) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        const result = await fn()
        if (result) return resolve(result)
      } catch (error) {
        return reject(error)
      }
      if (Date.now() - started > timeoutMs) return reject(new Error('等待条件超时'))
      setTimeout(tick, intervalMs)
    }
    void tick()
  })
}

describe('desk main.js 端到端接线', () => {
  it('表单保存的观察以同一草稿身份进入 v2 队列并恢复成功、面板可见', async () => {
    // 假传输必须在 queue-engine 单例构造前挂到全局钩子上。
    const submitCalls = []
    globalThis.__FIELD_QUEUE_TRANSPORT__ = () => ({
      async submit(input) {
        submitCalls.push(input)
        return { ok: true, receipt: { receiptId: 'IT-RECEIPT-1', landedAt: new Date().toISOString() } }
      },
    })

    // 注入真实页面 DOM（只取 body 内部标记，并移除 script 标签：
    // main.js 由本测试显式 import，避免 happy-dom 自行加载脚本）。
    const bodyInner = indexHtml
      .replace(/^[\s\S]*<body[^>]*>/, '')
      .replace(/<\/body>[\s\S]*$/, '')
      .replace(/<script[\s\S]*?<\/script>/g, '')
    document.body.innerHTML = bodyInner

    // happy-dom 可能没有可用的 ServiceWorker 注册实现，桩掉，避免模块顶层报错。
    try {
      Object.defineProperty(navigator, 'serviceWorker', {
        value: { register: vi.fn(async () => ({})), addEventListener: vi.fn() },
        configurable: true,
      })
    } catch {
      /* 环境已提供时忽略 */
    }

    await import('../../public/desk/main.js')
    const qe = await import('../../public/desk/queue-engine.js')

    // 等面板完成首次启动恢复并挂到 window.fieldQueue。
    await waitFor(() => Boolean(globalThis.window?.fieldQueue))

    const site = document.getElementById('site')
    const note = document.getElementById('note')
    site.value = '集成测试南坡样点'
    note.value = '集成测试观察笔记，与 D8/D9 同内容场景无关'
    site.dispatchEvent(new Event('input', { bubbles: true }))
    note.dispatchEvent(new Event('input', { bubbles: true }))

    const savedDraft = JSON.parse(localStorage.getItem('field-notebook-draft') || '{}')
    expect(savedDraft.id).toBeTruthy()
    const draftId = String(savedDraft.id)

    document.getElementById('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))

    // 队列记录以原草稿身份创建并恢复到 succeeded。
    const record = await waitFor(async () => {
      const rec = await qe.queueEngine.findByDraftId(draftId)
      return rec && rec.status === 'succeeded' ? rec : null
    })
    expect(record.draftId).toBe(draftId)
    expect(record.idempotencyKey).toBe(`dq:${draftId}`)
    expect(record.payload.site).toBe('集成测试南坡样点')
    expect(record.payload.note).toContain('集成测试观察笔记')

    // 提交传输收到的身份与原字段一致。
    await waitFor(() => submitCalls.length > 0)
    expect(submitCalls[0].draftId).toBe(draftId)
    expect(submitCalls[0].idempotencyKey).toBe(`dq:${draftId}`)
    expect(submitCalls[0].payload.site).toBe('集成测试南坡样点')

    // 本机 observations 日志沿用同一草稿 id 作为主键（经引擎同一模块的打开器读取，
    // 避免 happy-dom 测试环境里测试侧与动态导入侧的 IndexedDB 全局差异）。
    const notebookDb = await qe.openNotebookDatabase()
    const observation = await new Promise((resolve, reject) => {
      const tx = notebookDb.transaction('observations', 'readonly')
      const get = tx.objectStore('observations').get(draftId)
      get.onsuccess = () => resolve(get.result)
      get.onerror = () => reject(get.error)
    })
    notebookDb.close()
    expect(observation?.site).toBe('集成测试南坡样点')
    expect(observation?.id).toBe(draftId)

    // 面板在恢复后重渲染出该草稿条目与「已落地」状态。
    const item = await waitFor(() => document.querySelector(`[data-testid="queue-item-${draftId}"]`))
    expect(item?.getAttribute('data-status')).toBe('succeeded')
    expect(item?.textContent).toContain('已落地')

    delete globalThis.__FIELD_QUEUE_TRANSPORT__
  })
})
