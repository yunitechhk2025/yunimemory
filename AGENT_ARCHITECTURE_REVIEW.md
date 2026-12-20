# Yuni Memory 程式碼結構審查

這份審查的目標是讓開發代理接到任務後，能快速找到入口、判斷哪些檔案應一起改，以及選擇正確的驗證方式。建議按業務模組整理現有的 TypeScript 專案，先拆責任最混雜的部分。以下重構以維持現有行為為前提。

這是重構前的審查紀錄。後續實作見 [重構 PR](https://github.com/yunitechhk2025/yunimemory/pull/1)，現行入口與測試見 [LLM Wiki](llm-wiki.md)。

審查同時參照桌面工作區及已部署的 `e186294`。桌面工作區的 Git 基底是 `da20ab7`，另有未提交的 Demo Cases 和模型路由草稿。兩個版本的檔案數、入口和執行路徑有所不同。[正式部署紀錄](https://github.com/yunitechhk2025/yunimemory/actions/runs/50331263523)

## 最影響開發代理的地方

| 現況 | 對修改程式碼的影響 | 建議 |
| --- | --- | --- |
| **啟動與組裝耦合。** `server.ts` 在載入時建立 HTTP 路由、套用資料庫結構、監聽埠並啟動背景工作。現有案例整合測試要另外啟動伺服器程序。 | 代理想測一個路由時，容易被帶進整個應用程式的啟動流程。 | 保留 `server.ts` 作為正式入口，讓 `createApp()` 只組裝路由。由正式入口負責初始化資料庫、監聽埠和啟動工作。HTTP 整合測試可自行啟動組裝好的應用程式。 |
| **案例模組有清楚的業務名稱，但 `demo-cases.ts` 承擔過多責任。** 桌面版本約 690 行，同時處理案例查詢、版本交易、來源匯入、報價及文件編排、模型草稿與 WhatsApp 指令。 | 修改某個案例欄位時，要先讀大量無關流程。後台與 WhatsApp 共用的入口也不容易一眼看出。 | 先抽出 WhatsApp 指令解析及轉接，保留案例服務的公開方法。再按來源、案例操作、匯出與草稿拆分，讓交易責任跟隨業務操作。保留現有的 `demo-workflows.ts`、`demo-formats.ts` 等可獨立測試模組。 |
| **後台 UI 與後台路由各集中在一個大檔。** 桌面的 `admin.html` 約 1,620 行，涵蓋標記、樣式、請求、畫面狀態及事件處理。`admin.ts` 亦集中多種後台路由。案例後台測試透過函式名稱從 HTML 切出原始碼。 | 即使只改案例頁面，代理也要理解同頁其他功能的全域狀態。重新命名或搬動函式也可能破壞測試。 | 保留單頁後台。先把案例區塊的瀏覽器邏輯抽成獨立模組，由同一後台路由提供，測試改用該模組的實際介面。伺服器端延續現有 `demo-admin.ts` 子路由做法，把對話和設定等路由逐步各自集中。 |
| **核心編排與外部整合混在一起。** `agent.ts` 包含回合挑選、輸入準備、輸入中提示、模型呼叫、發送和記錄。`google.ts` 約 1,200 行，包含帳號授權、共用 HTTP、Drive、Calendar、Gmail 及工具分派。 | 有時在模型或 Google 檔案裡，也會找到本應屬於業務流程的決定。同一類修改沒有穩定的起點。 | 讓 `agent.ts` 專注回合編排，先抽出有明確邊界的輸入中狀態管理。等下一次改 Google 功能時，再按 OAuth 與 HTTP、Drive、Calendar、Gmail 拆分。搬移期間保留現有匯入介面，減少一次要改的呼叫端。 |
| **程式碼地圖與部署紀錄混在同一份長文件。** 現有 `agent.md` 已有索引，但本機的部署段仍以舊版本描述連線手機，現行正式版已停用該路徑。桌面 `server.ts` 仍有舊啟動呼叫。 | 代理只看本機搜尋結果或文件，就可能把舊路徑當成上線功能，甚至在結構整理時把它一起帶回正式版本。 | 讓 `AGENTS.md` 放固定工作規則，`agent.md` 前段放工作索引，發布紀錄保留對應提交及日期。結構調整應以含正式版變更的分支為基礎，並把桌面草稿與已部署行為分開辨識。 |

正式版本的原始入口可查看 [舊 server.ts](https://github.com/yunitechhk2025/yunimemory/blob/e186294/src/server.ts)、[舊 demo-cases.ts](https://github.com/yunitechhk2025/yunimemory/blob/e186294/src/demo-cases.ts)、[舊 agent.ts](https://github.com/yunitechhk2025/yunimemory/blob/e186294/src/agent.ts) 及 [目前程式碼地圖](llm-wiki.md#code-map)。

## 建議的目錄形狀

以下是逐步整理後的方向。第一批只需建立案例模組的邊界，其他路徑可在後續相關改動時才搬。

```text
src/
  server.ts               正式啟動，組裝依賴、初始化及背景工作
  app.ts                  組裝 HTTP 應用程式，供正式入口及整合測試使用
  cases/
    admin-routes.ts       HTTP 轉接，沿用現有後台授權與端點
    whatsapp-command.ts   WhatsApp 指令轉接
    service.ts            共用案例操作及交易
    workflows.ts          可獨立測試的業務規則與運算
    sources.ts            案例來源與檔案處理
  conversation/
    agent.ts              回合編排
    history.ts            查詢及準備歷史內容
    typing.ts             輸入中提示及計時
  integrations/
    whatsapp.ts           Meta 請求
    google/               Google 共用連線與各產品介面
db/
  schema.sql              維持目前啟動與更新資料庫的入口
scripts/
  simulate.ts             雙商業號碼整合模擬
  demo-cases-smoke.ts     案例端到端檢查
```

案例的 HTTP 和 WhatsApp 入口應指向同一個案例服務。服務負責案例範圍內的資料讀寫，外部服務請求由其介面提供。如此一來，修改案例規則時有單一入口，修改後台畫面時也能清楚看到要配對檢查的 API。現有 `demo-admin.ts`、`demo-workflows.ts` 和 `demo-formats.ts` 已有這種分工，值得保留。

## 建議的第一批修改

1. **先加一張可操作的工作索引。** 每一列列出任務、入口、實作、資料表和驗證。第一批可涵蓋案例修改、後台畫面、WhatsApp 入站、助理回覆及部署。把既有檢查收成明確的套件指令，例如 `npm run test:unit` 和 `npm run test:integration`，沿用現有測試。
2. **做一個窄範圍的結構重構。** 把 `isDemoCommand` 和 `demoCommand` 從案例資料服務移到獨立的 WhatsApp 入口，保留原有指令、回覆和服務簽名。案例後台路由繼續呼叫相同服務。這是一個能用既有測試驗證的切入點。
3. **再拆組裝與啟動。** 將 HTTP 組裝抽出，保留 `src/server.ts` 的既有啟動路徑。拆前後檢查後台、Webhook 和健康檢查路徑。後續再把案例 UI 腳本及相應測試移到自己的模組。

第一批驗收可用一個具體任務衡量：「修改案例來源驗證」。開發代理應能從索引直接找到兩個入口、共用驗證與測試，並用明確指令確認後台上傳與 WhatsApp 引用仍走各自原有的流程。案例擁有者與其他身分的測試也應繼續通過。這次只更新審查文件，未移動程式碼或重新執行應用程式測試。
