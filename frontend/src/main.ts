import { createApp } from 'vue'

import App from './App.vue'
import router from './router'
import './styles/global.css'
import { initSync } from './services/sync-service'

const app = createApp(App)
app.use(router)
app.mount('#app')

// 打开新版即执行 IndexedDB 队列 v1 -> v2 迁移与身份化恢复（失败不阻断界面）。
void initSync()
