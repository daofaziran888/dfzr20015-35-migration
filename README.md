# 田间巡检记录助手

农技员在田间进行作物长势巡检、病虫害调查和农事记录，支持离线拍摄、GPS定位标记和恢复草稿，返回工作站后同步上传巡检成果。

界面使用 Vue 3 + Vite + TypeScript。业务数据由
`frontend/src/data/` 下的本地数据层提供：首次打开用示例数据播种，之后的登记、筛选与状态流转
结果都持久化在浏览器 `localStorage` 里，刷新或重开浏览器都还在。dev server 已关掉自动打开页面，
启动后按终端打印的地址手工打开。

## 目录结构

```text
.
├── frontend/                 Vue 3 + Vite + TypeScript 前端（唯一运行单元）
│   ├── src/views/WorkbenchView.vue|tsx  全部模块共享工作台
│   ├── src/domain/           每个模块独立数据计算与状态逻辑
│   ├── src/api/local-service.ts   本地数据服务：列表、筛选、动作流转、导出
│   ├── src/data/             模块元数据 / 示例数据 / localStorage 持久化
│   └── vite.config.ts        dev server 配置（open: false，无 /api 代理）
├── .gitignore
└── docker-compose.yml
```

## 启动

```bash
cd frontend
npm ci
npm run dev
```

前端默认监听 `http://127.0.0.1:5173/`，dev server 不会自动打开浏览器，需要自己访问。

生产构建：

```bash
cd frontend
npm run build
```

## 业务模块

| 模块 | 目录 | 业务对象 | 主要字段 |
| --- | --- | --- | --- |
| 地块档案 | `plot` | 地块 | 地块编号、种植作物、播种日期 |
| 田间巡检 | `inspection` | 巡检记录 | 巡检日期、作物阶段、长势评分 |
| 病虫害记录 | `pest` | 虫害记录 | 发现日期、病虫种类、发生程度 |
| 植保措施 | `treatment` | 防治记录 | 药剂名称、施药用量、施用日期 |
| 施肥管理 | `fertilizer` | 施肥记录 | 肥料名称、施肥方式、用量公斤 |
| 灌溉记录 | `irrigation` | 浇灌记录 | 灌溉方式、水量立方、灌溉日期 |
| 生长监测 | `growth` | 监测数据 | 株高厘米、叶片数量、果穗状态 |
| 播种记录 | `sowing` | 播种档案 | 种子品种、播种方式、播种密度 |
| 土壤检测 | `soil` | 检测报告 | 取样地点、pH值、有机质 |
| 收割测产 | `harvest` | 测产记录 | 地块编号、理论亩产、实际亩产 |
| 离线草稿 | `draft` | 草稿箱 | 草稿类型、创建时间、最后编辑 |
| 同步队列 | `sync_queue` | 待同步 | 记录类型、数据大小、创建时间 |
| 设备管理 | `equipment` | 设备档案 | 设备名称、设备型号、购置日期 |
| 任务派发 | `task_assign` | 巡检任务 | 任务内容、执行人员、截止日期 |
| GPS标点 | `marker` | 坐标标记 | 经度坐标、纬度坐标、标记描述 |
| 影像相册 | `photo_album` | 照片记录 | 拍摄时间、拍摄地点、影像描述 |
| 总结报告 | `report` | 巡检报告 | 报告周期、覆盖地块、问题汇总 |
| 离线缓存 | `offline_cache` | 缓存数据 | 数据模块、缓存时间、数据大小 |

## 约定

- 所有模块共享 `frontend/src/views/WorkbenchView.vue|tsx`，读写统一走
  `frontend/src/api/local-service.ts`。
- 字段、状态、动作与流转目标集中在 `frontend/src/data/modules.ts`；示例数据在
  `frontend/src/data/seed.ts`。
- 状态流转由 `local-service.ts` 统一落盘，模块级字段校验和动作规则在
  `frontend/src/domain/<模块>.ts`，共享页面不写业务判断。
- 想回到初始数据：清掉浏览器里 `field-patrol:entries` 这一项，或调用 `resetModule(模块)`。

## 工作台使用

移动入口 /desk/index.html。使用 HTTPS 或 localhost 首次在线打开。草稿存于 localStorage，确认的日志存于 IndexedDB。支持定位、离线重开及 JSON 导出，数据按设备及站点保留。

## 离线队列 v1 → v2（草稿身份迁移与恢复）

移动入口 `/desk/` 的 IndexedDB 库 `field-notebook-v1` 从版本 1 增量升级到版本 2，Vue 数据层的 `field-patrol-db-sync`（`sync_queue`）同样升级到版本 2。核心实现：

- 移动入口：`frontend/public/desk/queue-engine.js`（零依赖 ESM）+ `queue-panel.js`（队列面板），由 `main.js` 接线；Service Worker 缓存名随 `queue-v2-draft-identity-*` 切换并预缓存新模块。
- Vue 数据层：`frontend/src/data/idb-store.ts`（v2 迁移、`OfflineQueueRecordV2`、凭据/元数据存储）与 `frontend/src/services/offline-queue.ts`（状态机 + 恢复编排 + 本地数据传输适配器），`sync-service.ts` 改为经由引擎入队/恢复。

迁移与恢复规则（对应现场验收场景 D8 / D9 / 无身份旧操作）：

1. **身份迁移**：v1 记录的 `draftId`/`draftIdentity`/字符串草稿主键（如 `D8`）或配对的确认凭据（内嵌字段、`draft_confirmations` 等凭据存储、`field-notebook-*credentials*` localStorage）可确立草稿身份；迁移后队列记录携带稳定 `draftId` 与派生幂等键 `dq:<draftId>`，原字段完整保留在 `payload` 与 `legacy`。
2. **待核分流**：没有可确认草稿身份的旧操作一律置 `needs_verification`（页面显示「待核」），**不会**因与 D8/D9 内容相同而匹配身份、标记已上传或提交。
3. **凭据核对优先**：持有可核实凭据的 D8 在恢复时先调用 `verify` 核对服务端是否真正落地——已落地则置 `succeeded` 且绝不重办；未落地才用迁移出的 D8 身份与同一幂等键续办。D9 以自己的身份独立办理，同内容也互不影响。
4. **失败可续**：提交前先把 `submitting` 状态、身份与原字段落盘；请求失败置 `failed` 并记录 `lastError`，可通过面板「继续办理」或 `resumeByDraftId` 重试，身份/字段/幂等键不变。
5. **幂等与兼容**：所有提交带 `Idempotency-Key`/body `idempotencyKey`，服务端按身份去重；已 `synced`/`succeeded` 的旧操作恢复时直接跳过。迁移非破坏、幂等（元数据标记 + 来源去重），v1 存储与字段保留；数据库 `onversionchange` 主动让连接，旧页面占用时给出明确提示。
6. **传输可替换**：页面默认走 `POST /api/offline-queue/submit` 与 `/api/offline-queue/verify`（可用 `window.__FIELD_QUEUE_CONFIG__ = { apiBase, submitUrl, verifyUrl, fetch }` 改址，或注入 `window.__FIELD_QUEUE_TRANSPORT__`）；自动化/测试可直接向 `createQueueEngine({ transport })` 注入假传输。浏览器内可经 `window.fieldQueue.engine` 调用 `recover()`/`resumeByDraftId()`。

验收场景测试（fake-indexeddb + 假服务，覆盖 D8 已落地/未落地两分支、D9 独立身份、无身份项待核、已成功不重提、失败续办、重开无重复、main.js 端到端接线）：

```bash
cd frontend
npm test                 # vitest run，含 src/__tests__/offline-queue-scenario.test.ts
                         # 与 src/__tests__/desk-queue-engine.test.js、desk-main-integration.test.js
npm run build            # vue-tsc 类型检查 + vite 构建（public/desk 原样拷入 dist/desk）
```

