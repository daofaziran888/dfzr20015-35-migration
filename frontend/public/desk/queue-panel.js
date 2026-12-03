/**
 * 移动入口「离线队列（草稿身份）」面板。
 * 纯 DOM 渲染，不依赖框架；所有状态文案与 data-testid 固定，便于现场与自动化核对。
 */
import { QueueStatus, STATUS_LABELS, queueEngine } from './queue-engine.js'

const STATUS_TESTID = {
  [QueueStatus.PENDING]: 'queue-status-pending',
  [QueueStatus.VERIFYING]: 'queue-status-verifying',
  [QueueStatus.SUBMITTING]: 'queue-status-submitting',
  [QueueStatus.SUCCEEDED]: 'queue-status-succeeded',
  [QueueStatus.NEEDS_VERIFICATION]: 'queue-status-needs-verification',
  [QueueStatus.FAILED]: 'queue-status-failed',
}

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function contentSummary(record) {
  const payload = record.payload || {}
  const parts = []
  if (payload.site) parts.push(String(payload.site))
  if (payload.note) parts.push(String(payload.note))
  if (!parts.length) {
    if (record.moduleKey && record.moduleKey !== 'desk-observation') parts.push(record.moduleKey)
    const entries = Object.entries(payload)
      .filter(([, value]) => value !== null && value !== undefined && String(value).trim() !== '')
      .slice(0, 3)
      .map(([key, value]) => `${key}:${typeof value === 'object' ? JSON.stringify(value) : value}`)
    parts.push(...entries)
  }
  return parts.join(' · ') || '（无字段内容）'
}

function timeText(value) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  return date.toLocaleString()
}

export function createQueuePanel(root, engine = queueEngine) {
  const summaryNode = el('div', 'queue-summary')
  summaryNode.dataset.testid = 'queue-summary'
  const messageNode = el('p', 'queue-message')
  messageNode.dataset.testid = 'queue-message'
  const listNode = el('div', 'queue-list')
  listNode.dataset.testid = 'queue-list'
  const recoverButton = el('button', 'secondary queue-recover-btn', '核对并恢复队列')
  recoverButton.type = 'button'
  recoverButton.dataset.testid = 'queue-recover'

  const headerControls = el('div', 'controls queue-header-controls')
  headerControls.append(recoverButton)

  root.replaceChildren(
    el('h2', null, '离线队列 · 草稿身份'),
    el(
      'p',
      'queue-hint',
      '每条待办都携带原草稿身份；有确认凭据的旧操作会先核对是否已落地，没有可确认身份的旧操作保留为「待核」，不会按相同内容自动标记上传。',
    ),
    headerControls,
    summaryNode,
    messageNode,
    listNode,
  )

  let busy = false
  function setMessage(text, isError = false) {
    messageNode.textContent = text || ''
    messageNode.classList.toggle('error', Boolean(isError))
  }

  function renderSummary(counts) {
    const items = [
      ['待提交', counts[QueueStatus.PENDING] || 0],
      ['核对中', counts[QueueStatus.VERIFYING] || 0],
      ['办理中', counts[QueueStatus.SUBMITTING] || 0],
      ['已落地', counts[QueueStatus.SUCCEEDED] || 0],
      ['待核', counts[QueueStatus.NEEDS_VERIFICATION] || 0],
      ['失败可续', counts[QueueStatus.FAILED] || 0],
    ]
    summaryNode.replaceChildren(
      ...items.map(([label, value]) => {
        const chip = el('span', `queue-chip queue-chip-${label}`)
        chip.dataset.queueLabel = label
        chip.append(el('strong', null, String(value)), document.createTextNode(` ${label}`))
        return chip
      }),
    )
  }

  function renderItem(record) {
    const article = el('article', 'queue-item')
    article.dataset.testid = `queue-item-${record.draftId || record.queueId}`
    article.dataset.queueId = record.queueId
    article.dataset.draftId = record.draftId || ''
    article.dataset.status = record.status
    article.dataset.testStatus = STATUS_TESTID[record.status] || 'queue-status-unknown'

    const title = el('strong', 'queue-item-title')
    title.textContent = record.draftId ? `草稿身份 ${record.draftId}` : '无身份旧操作（待核）'
    const status = el('span', `queue-status queue-status-${record.status}`)
    status.dataset.testid = STATUS_TESTID[record.status] || 'queue-status-unknown'
    status.textContent = STATUS_LABELS[record.status] || record.status
    title.append(' ', status)

    const content = el('p', 'queue-item-content', contentSummary(record))
    const meta = el('small', 'queue-item-meta')
    const metaParts = [`创建于 ${timeText(record.createdAt)}`]
    if (record.credential?.token) metaParts.push('含原草稿确认凭据')
    if (record.retries) metaParts.push(`重试 ${record.retries} 次`)
    if (record.receipt) metaParts.push(`回执 ${timeText(record.receipt.landedAt ?? record.receipt.submittedAt ?? record.receipt.verifiedAt)}`)
    meta.textContent = metaParts.join(' · ')

    article.append(title, content, meta)

    if (record.lastError) {
      const error = el('p', 'queue-item-error', record.lastError)
      error.dataset.testid = `queue-error-${record.queueId}`
      article.append(error)
    }

    const actions = el('div', 'controls queue-item-actions')

    const addButton = (label, testid, onClick, kind = 'secondary') => {
      const button = el('button', kind, label)
      button.type = 'button'
      button.dataset.testid = testid
      button.addEventListener('click', async () => {
        if (busy) return
        busy = true
        button.disabled = true
        setMessage(`正在处理 ${record.draftId || record.queueId}…`)
        try {
          await onClick()
          await render()
        } catch (error) {
          setMessage(error instanceof Error ? error.message : '操作失败', true)
        } finally {
          busy = false
          button.disabled = false
        }
      })
      actions.append(button)
      return button
    }

    if (record.status === QueueStatus.NEEDS_VERIFICATION) {
      const hint = el('small', 'queue-verify-hint', '缺少可核实的草稿身份或配对凭据，暂不提交；请在工作站核对原始草稿后再绑定身份。')
      actions.append(hint)
    } else if (record.status !== QueueStatus.SUCCEEDED) {
      if (record.credential?.token && (record.status === QueueStatus.PENDING || record.status === QueueStatus.FAILED || record.status === QueueStatus.VERIFYING)) {
        addButton(
          '核对是否落地',
          `queue-verify-${record.draftId || record.queueId}`,
          async () => {
            const result = await engine.verifyRecord(record.queueId)
            if (result.landed) setMessage(`${record.draftId} 已确认落地，不会重复办理。`)
            else if (result.error) setMessage(`核对未完成：${result.error}`, true)
            else setMessage(`${record.draftId} 未查到落地回执，可继续办理。`)
          },
        )
      }
      addButton(
        record.status === QueueStatus.FAILED ? '继续办理' : '按原身份提交',
        `queue-resume-${record.draftId || record.queueId}`,
        async () => {
          const result = await engine.resume(record.queueId)
          if (result.action === 'verified-landed') {
            setMessage(`${record.draftId} 核对确认已落地，未重复提交。`)
          } else if (result.action === 'submitted' || result.action === 'already-succeeded') {
            setMessage(`${record.draftId} 已按草稿身份提交并拿到回执。`)
          } else if (result.action === 'failed') {
            setMessage(`${record.draftId} 提交失败，原身份与字段已保留，可再次继续。`, true)
          } else {
            setMessage(`${record.draftId} 当前处置：${result.action}`)
          }
        },
        'primary',
      )
    } else {
      const done = el('small', 'queue-done-hint', '已落地，恢复时跳过，不会再次提交。')
      actions.append(done)
    }

    article.append(actions)
    return article
  }

  async function render() {
    const [records, counts] = await Promise.all([engine.list(), engine.counts()])
    renderSummary(counts)
    if (!records.length) {
      listNode.replaceChildren(el('p', 'queue-empty', '队列中暂无离线待办；保存的观察草稿会携带身份进入队列。'))
      return
    }
    listNode.replaceChildren(...records.map(renderItem))
  }

  recoverButton.addEventListener('click', async () => {
    if (busy) return
    busy = true
    recoverButton.disabled = true
    setMessage('正在迁移 v1 队列并核对恢复…')
    try {
      const report = await engine.recover()
      const s = report.summary || {}
      setMessage(
        `恢复完成：核对确认落地 ${s.verifiedLanded || 0} 条，新提交 ${s.submitted || 0} 条，` +
          `待核 ${s.needsVerification || 0} 条，失败 ${s.failed || 0} 条${report.lockHeld ? '（另一恢复流程进行中）' : ''}。`,
      )
      await render()
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '队列恢复失败', true)
    } finally {
      busy = false
      recoverButton.disabled = false
    }
  })

  return {
    render,
    async bootstrap() {
      await render()
      try {
        const report = await engine.recover()
        const s = report.summary || {}
        if (report.lockHeld) {
          setMessage('另一恢复流程正在处理，本次不重复执行。')
        } else if ((s.failed || 0) > 0) {
          setMessage(`自动恢复完成：${s.submitted || 0} 条已提交、${s.verifiedLanded || 0} 条核对落地、${s.needsVerification || 0} 条待核、${s.failed} 条失败可续。`, (s.failed || 0) > 0)
        } else {
          setMessage(`打开新版已完成核对恢复：${s.submitted || 0} 条按身份提交，${s.verifiedLanded || 0} 条确认已落地，${s.needsVerification || 0} 条保留待核。`)
        }
        await render()
      } catch (error) {
        setMessage(`队列恢复未能完成：${error instanceof Error ? error.message : '未知错误'}（可点「核对并恢复队列」重试）`, true)
        await render().catch(() => {})
      }
      window.addEventListener('online', () => {
        engine
          .recover()
          .then(() => render())
          .catch(() => {})
      })
    },
  }
}

export async function bootstrapQueuePanel(engine = queueEngine) {
  const root = document.getElementById('queue-panel')
  if (!root) return null
  const panel = createQueuePanel(root, engine)
  await panel.bootstrap()
  if (typeof window !== 'undefined') {
    window.fieldQueue = { engine, panel }
  }
  return panel
}
