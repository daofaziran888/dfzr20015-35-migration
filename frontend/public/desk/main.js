import { $, list, action, notify } from "./client.js";
import { openNotebookDatabase, queueEngine } from "./queue-engine.js";
import { bootstrapQueuePanel } from "./queue-panel.js";

// 与队列引擎共用 v2 数据库连接：v2 升级会增量建立 queue 等存储，
// observations（v1 观察日志）保持原结构与数据不变。
const database = openNotebookDatabase();
let queuePanel = null;
bootstrapQueuePanel()
  .then((panel) => {
    queuePanel = panel;
  })
  .catch((e) =>
    notify(`队列面板初始化失败：${e instanceof Error ? e.message : "未知错误"}`, true),
  );
async function records() {
  const db = await database;
  return new Promise((resolve, reject) => {
    const request = db
      .transaction("observations")
      .objectStore("observations")
      .getAll();
    request.onsuccess = () =>
      resolve(
        request.result.sort((a, b) => b.created.localeCompare(a.created)),
      );
    request.onerror = () => reject(request.error);
  });
}
async function store(row) {
  const db = await database;
  await new Promise((resolve, reject) => {
    const tx = db.transaction("observations", "readwrite");
    tx.objectStore("observations").put(row);
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error || new Error("本机存储不可用"));
  });
}
const draftKey = "field-notebook-draft";
let draft = { id: crypto.randomUUID(), point: null };
try {
  Object.assign(draft, JSON.parse(localStorage.getItem(draftKey) || "{}"));
} catch {
  notify("未能恢复上次草稿", true);
}
$("site").value = draft.site || "";
$("note").value = draft.note || "";
function coordinates(point) {
  return point
    ? `${point.lat.toFixed(5)}, ${point.lon.toFixed(5)}（±${Math.round(point.accuracy)} 米）`
    : "尚未定位";
}
$("location").textContent = coordinates(draft.point);
function saveDraft() {
  draft.site = $("site").value;
  draft.note = $("note").value;
  try {
    localStorage.setItem(draftKey, JSON.stringify(draft));
  } catch {
    notify("草稿写入失败，请检查本机可用空间", true);
  }
}
$("form").addEventListener("input", saveDraft);
window.addEventListener("pagehide", saveDraft);
action($("locate"), "click", async () => {
  if (!navigator.geolocation)
    throw new Error("此设备无法定位，可以手工填写点位");
  const activeDraft = draft;
  const pos = await new Promise((resolve, reject) =>
    navigator.geolocation.getCurrentPosition(resolve, reject, {
      timeout: 10000,
      enableHighAccuracy: true,
    }),
  );
  if (activeDraft !== draft) return;
  draft.point = {
    lat: pos.coords.latitude,
    lon: pos.coords.longitude,
    accuracy: pos.coords.accuracy,
  };
  $("location").textContent = coordinates(draft.point);
  saveDraft();
  notify("定位已加入草稿");
});
async function refresh() {
  list(
    await records(),
    (el, row) => {
      const title = document.createElement("strong"),
        text = document.createElement("p"),
        meta = document.createElement("small");
      title.textContent = row.site;
      text.textContent = row.note;
      meta.textContent = `${new Date(row.created).toLocaleString()} · ${coordinates(row.point)}`;
      el.append(title, text, meta);
    },
    "本机尚无观察记录。",
  );
}
action($("form"), "submit", async () => {
  saveDraft();
  if (!draft.site.trim() || !draft.note.trim())
    throw new Error("请填写点位和笔记");
  // 先固化本次草稿的旧身份与原字段：观察日志沿用 draft.id 作为主键，
  // 队列记录必须使用同一个 draftId，恢复/重提时不得换新身份。
  const submittedDraft = draft;
  const created = new Date().toISOString();
  await store({ ...submittedDraft, created });
  try {
    await queueEngine.enqueueDraft({
      draftId: submittedDraft.id,
      moduleKey: "desk-observation",
      payload: {
        site: submittedDraft.site,
        note: submittedDraft.note,
        point: submittedDraft.point ?? null,
        created,
      },
      source: "desk-form",
      sourceRef: `observations:${submittedDraft.id}`,
    });
    // 立即按身份走一次核对/提交；失败只影响队列状态，不影响本机已保存的日志。
    queueEngine
      .recover({ onlyDraftId: submittedDraft.id })
      .then(() => queuePanel?.render().catch(() => {}))
      .catch((error) =>
        notify(
          `队列稍后可继续：${error instanceof Error ? error.message : "恢复未完成"}`,
          true,
        ),
      );
  } catch (error) {
    console.warn("离线队列入队失败", error);
  }
  draft = { id: crypto.randomUUID(), point: null };
  $("form").reset();
  $("location").textContent = coordinates(null);
  saveDraft();
  await refresh();
  notify("已保存在这台设备，并进入携带草稿身份的离线队列");
});
action($("export"), "click", async () => {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(await records(), null, 2)], {
      type: "application/json",
    }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = "field-notebook.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
});
refresh().catch((e) => notify(e.message, true));
if ("serviceWorker" in navigator)
  navigator.serviceWorker
    .register("./sw.js")
    .catch(() => notify("离线启动未就绪，请联网重开一次", true));
