# 藝境裝璜材料行 - 進銷存系統

HTML + Vanilla JS + Supabase 的輕量進銷存管理系統，以 Vite 建置，淡色工業風後台介面。

## 功能

- **總覽**：本月出貨收益／進貨成本／出貨成本／毛利（皆未稅、已扣整單折讓），下方以指定期間分兩個分頁：
  「客戶毛利」（左為毛利排行圖、右為逐客戶清單，可搜尋、分頁，點列或點長條開該客戶的商品組成明細）、
  「商品明細」（逐商品進出貨成本分析）。客戶毛利不含未指定客戶的出貨單，故其合計會小於商品明細的期間毛利
- **商品管理**：所有商品／庫存不足分頁檢視、商品 CRUD、即時庫存（流水帳計算）、搜尋、分頁
- **進出貨管理**：進貨／銷貨／調整單、草稿流程（存草稿 → 確認生效）、作廢回沖、付款狀態、分批到貨接續原單、出貨單列印（含單價、金額、明細合計與客戶應收餘額，可勾選多張一起印）、銷貨退回／進貨退出（可從列表的原單或「新增單據」選原單建立，限制可退數量與單價，銷貨退回單可列印）、時間區間＋關鍵字搜尋
- **收付款管理**：分「收款（客戶）／付款（供應商）」兩個分頁；客戶應收／供應商應付餘額、勾選出貨單開立收款或勾選進貨單開立付款（金額為所選單據加總）；退貨單可一併勾選當期抵扣，退貨超過出貨時自動部分抵扣，剛好抵銷則存成 0 元沖帳單、時間區間＋關鍵字搜尋
- **對帳單**：分「客戶（應收）／供應商（應付）」兩個分頁，可搜尋名稱／編號／統編，依期間產生各客戶出貨明細或各供應商進貨明細（含退貨與收付款）、多選批次列印
- **往來對象**：供應商／客戶管理；點客戶列可直接看該客戶的毛利分析（與總覽同一個 modal）

## 技術架構

```
前端（Vite 建置的多頁式靜態站）
HTML + CSS + Vanilla JS（ES Modules）
        │ supabase-js v2（npm 套件，版本鎖在 package-lock.json）
        ▼
Supabase
├── Postgres（4 表 + 2 View）
├── RPC（create_order / create_return_order / confirm_order / void_order，原子性 + 防超賣）
├── RLS（限 authenticated，未登入無法讀寫）
└── Auth（Email 密碼登入，帳號在 Dashboard 建立、關閉自助註冊）
```

## 快速開始

1. 到 [Supabase](https://supabase.com) 建立專案
2. 將 `sql/schema.sql` 整份貼到 SQL Editor 執行——已依相依關係排序，一次跑完即為最終狀態
   （內含身分驗證設定，會關閉匿名存取：套用前務必先在 Authentication
   建立員工帳號並關閉「Allow new users to sign up」，否則連自己也會被鎖在外面）
3. 複製 `.env.example` 為 `.env`，填入 Project URL 與 Publishable (anon) key
4. `npm install` — 安裝相依套件
5. `npm run dev` 啟動開發伺服器（http://localhost:5173），支援 HMR，存檔即更新

建置與預覽產物：

```bash
npm run build     # 輸出到 dist/
npm run preview   # 以 http://localhost:4173 預覽 dist/
```

## 部署（Vercel）

推上 git 後在 Vercel 匯入專案即可，建置指令與輸出目錄寫在 `vercel.json`。

**環境變數需在 Vercel 另外設定**：Project Settings → Environment Variables
新增 `VITE_SUPABASE_URL` 與 `VITE_SUPABASE_ANON_KEY`。這兩個值在 build 時內嵌進
產物，因此改動後必須重新部署才會生效。

## 測試

```bash
npm install       # 安裝 Playwright 並自動下載 chromium
npm run build     # 測試跑的是建置產物
npm run preview   # 另開終端機，伺服器需在 4173
npm test          # 執行全部 E2E 測試
```

詳見 `tests/README.md`。測試預設連 `http://localhost:4173`，要換連接埠請設 `BASE_URL`。

## 專案結構

```
├── index.html          # 總覽
├── products.html       # 商品管理
├── orders.html         # 進出貨管理
├── partners.html       # 往來對象
├── payments.html       # 收付款管理
├── statement.html      # 對帳單
├── DESIGN.md           # 設計系統（色彩／字級／間距／元件規範）
├── css/style.css       # 淡色工業風設計系統
├── vite.config.mjs     # MPA 進入點設定（新增頁面要補進 pages 陣列）
├── js/
│   ├── config.js       # Supabase 連線設定
│   ├── supabase.js     # client 單例
│   ├── ui.js           # 共用元件（toast/modal/sidebar）
│   └── *.js            # 各頁邏輯
└── sql/
    └── schema.sql      # 完整 schema（單一檔，新環境一次跑完即最終狀態）
```

## 注意事項

- 需登入：RLS 限 `authenticated`，所有頁面須先透過 Supabase Auth 登入（`login.html`）；帳號在 Supabase Dashboard 手動建立，並關閉自助註冊
- 庫存採流水帳設計：單據明細即異動紀錄，不可直接改庫存數字
- 單據不可編輯：開錯請作廢重開，保留完整追溯紀錄
- 分批到貨不追加到原單：每批另開一張單，在「接續單據」選擇原單（`orders.parent_order_id`，見 `sql/patch-028-order-parent.sql`）。
  列表會標示「接續 X／共 N 批」，點了即篩出整組；收付款時同一批的單會分成一組，可整組勾選。
  不讓已確認單追加明細，是因為庫存、出貨成本快照與月報都以單據日期為時間軸，後到的貨記在原單日期會讓已寫定的數字對不起來。
  只允許兩層（原單 ← 接續單），原單須同類型、同往來對象且已確認
- 進出貨管理預設「合併分批」：同一組只顯示一列（最新一批的日期、整組合計、組付款狀態、往來對象），展開後逐批列出並各自操作；
  可切換「逐張顯示」（網址 `view=flat`）。篩選以組為單位（`search_order_groups`，見 `sql/patch-029-order-groups.sql`）：
  日期與關鍵字任一批命中即列出整組，付款狀態比對整組推導後的狀態，單據狀態則決定組內有哪些單
- 報表聚合一律寫在 SQL function（見 `sql/schema.sql` 的「5.5 報表 RPC」段），前端只取彙總結果並分頁，不把明細搬到瀏覽器計算
- supabase-js 走 npm 套件而非 CDN：版本鎖在 `package-lock.json`，離線可用，也不必信任第三方 CDN。升級時改 `package.json` 後重跑 `npm install`
- 這是多頁式應用：新增 HTML 頁面時要一併補進 `vite.config.mjs` 的 `pages` 陣列，否則建置後該頁直接 404
- 部署時上傳 `npm run build` 產出的 `dist/`
- `VITE_` 開頭的環境變數會在 build 時內嵌進產物、瀏覽器可見，只放 publishable (anon) key，存取控制靠 RLS；`service_role` key 絕不可放
- `.env` 不進版控，新環境請從 `.env.example` 複製；Vercel 上改完環境變數要重新部署才生效
- 出貨成本用「確認當下寫定的成本快照」：`order_items.unit_cost` 存出貨那刻截至該日的累計進貨均價（無進貨則退回當時的 `products.cost`），見 `sql/schema.sql` 的 `purchase_avg_cost_asof` 與 `snapshot_order_item_costs`。成本綁在該筆出貨上，不隨查詢區間漂移、也不受事後改進價影響；仍屬估算值（純累計均價、非移動平均），無進貨基礎的早期出貨會落在 fallback
