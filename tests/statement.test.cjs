const { launch, goto, Results } = require('./helpers');

// 看 getClientRects 而非元素自身的 display：父層 .container 若在列印時被隱藏，
// section 自己仍是 block，只比對自身 display 會放過「整份對帳單印成白紙」這種狀況。
const visibleSections = page => page.locator('.statement-section')
  .evaluateAll(els => els.filter(e => e.getClientRects().length > 0).length);

(async () => {
  const r = new Results('對帳單');
  const { browser, page, errors, blockedWrites } = await launch();

  await goto(page, 'statement.html');

  // 查詢前：全選列與列印按鈕都不該可用
  r.truthy('查詢前隱藏全選列', await page.locator('#statement-toolbar').isHidden());
  r.truthy('查詢前停用列印選取', await page.isDisabled('#btn-print-selected'));
  r.truthy('查詢前停用列印全部', await page.isDisabled('#btn-print-all'));

  // 查詢有資料的區間
  await page.fill('#statement-date-from', '2000-01-01');
  await page.fill('#statement-date-to', '2035-12-31');
  await page.click('#btn-search');
  await page.waitForTimeout(4000);

  const tabs = await page.locator('.statement-tab').count();
  const sections = await page.locator('.statement-section').count();
  r.info('客戶數', tabs);
  r.truthy('查到至少一位客戶', tabs > 0);
  r.check('tab 數與對帳單區塊數一致', sections, tabs);
  r.truthy('查詢後顯示全選列', await page.locator('#statement-toolbar').isVisible());
  r.check('預設全部勾選', await page.locator('.tab-check:checked').count(), tabs);
  r.check('預設只顯示一位客戶', await visibleSections(page), 1);

  // 取消勾選不應影響預覽
  // 勾選一律點 label：這些 checkbox 外觀改用全站共用的 .checkbox 後，原生 input 被
  // 設成 opacity:0/寬高 0（css/style.css 的 .checkbox input），Playwright 視為不可見，
  // 直接對 input 下 uncheck()/click() 會等到逾時。點 label 也更接近真人操作。
  const activeBefore = await page.locator('.statement-section.is-active').getAttribute('data-partner-id');
  await page.locator('.statement-tab .checkbox').first().click();
  await page.waitForTimeout(300);
  const activeAfter = await page.locator('.statement-section.is-active').getAttribute('data-partner-id');
  r.check('取消勾選不改變預覽', activeAfter, activeBefore);
  r.truthy('全選框呈半選', await page.locator('#select-all').evaluate(e => e.indeterminate));

  // 切換 tab 不應影響勾選
  if (tabs > 1) {
    const checkedBefore = await page.locator('.tab-check:checked').count();
    await page.locator('.tab-label').nth(1).click();
    await page.waitForTimeout(400);
    r.check('切換預覽不改變勾選', await page.locator('.tab-check:checked').count(), checkedBefore);
    r.check('切換後仍只顯示一位', await visibleSections(page), 1);
  }

  // 列印模式：只印勾選 / 印全部
  const selected = await page.locator('.tab-check:checked').count();
  await page.emulateMedia({ media: 'print' });

  await page.evaluate(() => {
    document.querySelectorAll('.statement-section').forEach(s => {
      const id = s.dataset.partnerId;
      const cb = document.querySelector(`.tab-check[data-partner-id="${id}"]`);
      s.classList.toggle('is-selected', Boolean(cb && cb.checked));
    });
    document.body.classList.add('print-selected');
  });
  r.check('列印選取只輸出勾選者', await visibleSections(page), selected);
  await page.evaluate(() => document.body.classList.remove('print-selected'));

  await page.evaluate(() => {
    document.querySelectorAll('.statement-section').forEach(s => s.classList.add('is-selected'));
    document.body.classList.add('print-selected');
  });
  r.check('列印全部輸出所有客戶', await visibleSections(page), sections);
  r.check('列印時隱藏 tabs', await page.locator('#statement-tabs').evaluate(e => getComputedStyle(e).display), 'none');

  // 列印的 layout viewport 就是紙張可列印寬（直向 A4 約 700px），落在手機斷點以內。
  // 手機樣式若沒限定 screen，合計表會在列印時被撐成滿版，與畫面上的預覽對不起來。
  await page.setViewportSize({ width: 720, height: 900 });
  await page.waitForTimeout(300);
  r.check('列印時合計表維持 380px',
    await page.locator('.statement-section.is-active .totals-table')
      .evaluate(e => Math.round(e.getBoundingClientRect().width)), 380);
  await page.setViewportSize({ width: 1280, height: 720 });

  await page.evaluate(() => document.body.classList.remove('print-selected'));
  await page.emulateMedia({ media: 'screen' });

  // 全選框：半選 -> 全選 -> 全不選 -> 全選
  await page.locator('.select-all-label').click();
  await page.waitForTimeout(300);
  r.check('半選點擊後全選', await page.locator('.tab-check:checked').count(), tabs);
  await page.locator('.select-all-label').click();
  await page.waitForTimeout(300);
  r.check('再點取消全選', await page.locator('.tab-check:checked').count(), 0);
  r.truthy('無勾選時停用列印', await page.isDisabled('#btn-print-selected'));

  // 查無資料：全選列應重新隱藏
  await page.fill('#statement-date-from', '1990-01-01');
  await page.fill('#statement-date-to', '1990-01-31');
  await page.click('#btn-search');
  await page.waitForTimeout(3000);
  r.truthy('查無資料時隱藏全選列', await page.locator('#statement-toolbar').isHidden());
  r.check('查無資料時無 tab', await page.locator('.statement-tab').count(), 0);

  // 供應商分頁：用假資料，不依賴資料庫裡有沒有進貨單
  const summaryTypes = [];
  const lineQueries = [];
  await page.route('**/rest/v1/rpc/statement_summary', route => {
    const type = JSON.parse(route.request().postData()).p_partner_type;
    summaryTypes.push(type);
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(type !== 'supplier' ? [] : Array.from({ length: 20 }, (_, i) => ({
        id: `s-${i + 1}`, partner_no: `S${i + 1}`, name: '測試名稱很長很長的供應商股份有限公司', tax_id: '', phone: '', address: '',
        prev_balance: 200, prev_paid: 50, current_sales: 700, current_paid: 300, total_balance: 1260984.25
      })))
    });
  });
  await page.route('**/rest/v1/statement_line_view**', route => {
    lineQueries.push(new URL(route.request().url()).searchParams.get('type'));
    const line = { partner_id: 's-1', product_name: '矽利康', spec: '', unit: '支', unit_price: 100 };
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([
        { ...line, order_date: '2026-11-01', order_no: 'PO-1', type: 'purchase', qty: 10, subtotal: 1000 },
        { ...line, order_date: '2026-11-05', order_no: 'PR-1', type: 'purchase_return', qty: -3, subtotal: -300 }
      ])
    });
  });

  await page.click('.tab-btn[data-type="supplier"]');
  await page.waitForTimeout(1000);
  r.check('供應商分頁為選取狀態',
    await page.getAttribute('.tab-btn[data-type="supplier"]', 'aria-selected'), 'true');
  r.check('切換後以供應商查詢', summaryTypes, ['supplier']);
  r.check('明細只查進貨與進貨退出', lineQueries, ['in.(purchase,purchase_return)']);
  r.truthy('長名稱不會把金額擠出框外', await page.locator('.statement-tab').first().evaluate(tab =>
    tab.querySelector('.tab-balance').getBoundingClientRect().right <= tab.getBoundingClientRect().right));
  // 左欄與右側對帳單等高，超出的在清單內捲動
  const bottomDiff = () => page.evaluate(() => {
    const bottom = sel => document.querySelector(sel).getBoundingClientRect().bottom;
    return Math.abs(Math.round(bottom('#statement-tabs') - bottom('.statement-section.is-active .statement-preview')));
  });
  r.truthy('對象多時清單自身可捲動',
    await page.locator('#statement-tabs').evaluate(el => el.scrollHeight > el.clientHeight));
  r.check('清單與對帳單底部對齊', await bottomDiff(), 0);
  await page.evaluate(() => {
    const spacer = document.createElement('div');
    spacer.id = 'spacer';
    spacer.style.height = '150px';
    document.querySelector('.statement-section.is-active .statement-preview').append(spacer);
  });
  r.check('對帳單變長時清單跟著變長', await bottomDiff(), 0);
  await page.evaluate(() => document.getElementById('spacer').remove());
  await page.setViewportSize({ width: 390, height: 800 });
  r.truthy('手機版清單仍有高度',
    await page.locator('#statement-tabs').evaluate(el => el.clientHeight > 100 && el.clientHeight <= 320));
  r.truthy('手機版清單不蓋到對帳單', await page.evaluate(() =>
    document.querySelector('#statement-tabs').getBoundingClientRect().bottom
      <= document.querySelector('#statement-area').getBoundingClientRect().top));
  await page.setViewportSize({ width: 1280, height: 720 });
  const slip = page.locator('.statement-section.is-active');
  r.check('標題為應付帳款', await slip.locator('.statement-header h2').innerText(), '應付帳款明細表');
  r.check('合計區用應付用語', (await slip.locator('.totals-table th').allInnerTexts()).map(t => t.trim()),
    ['前期累計應付未付', '前期累計已付（已含於上列計算）', '本期應付', '本期已付', '合計應付']);
  const lineRows = slip.locator('.statement-table tbody tr');
  r.check('進貨與退出各一列', await lineRows.count(), 2);
  r.check('只有退出列標退貨', await lineRows.locator('.return-tag').count(), 1);
  r.check('退出列數量為負', (await lineRows.nth(1).locator('td').nth(4).innerText()).trim(), '-3');

  await page.emulateMedia({ media: 'print' });
  r.truthy('列印時隱藏對象分頁', await page.locator('.tabs').isHidden());
  await page.emulateMedia({ media: 'screen' });

  // 搜尋：篩選後的全選、數量與列印都只算看得到的對象
  await page.evaluate(() => {
    window.print = () => {
      window.printed = [...document.querySelectorAll('.statement-section.is-selected')].map(s => s.dataset.partnerId);
    };
  });
  const visibleTabs = page.locator('.statement-tab:not([hidden])');
  await visibleTabs.first().locator('.checkbox').click();
  await page.fill('#statement-keyword', 's20');
  await page.waitForTimeout(500);
  r.check('依編號搜尋（不分大小寫）', await visibleTabs.count(), 1);
  r.check('搜尋後預覽切到符合的對象',
    await page.locator('.statement-section.is-active').getAttribute('data-partner-id'), 's-20');
  r.check('已選數量只算搜尋結果', await page.innerText('#select-count'), '已選 1 / 1 家');
  await page.click('#btn-print-all');
  await page.waitForTimeout(500);
  r.check('列印全部只印搜尋結果', await page.evaluate(() => window.printed), ['s-20']);
  await page.click('#btn-print-selected');
  await page.waitForTimeout(500);
  r.check('列印選取只印搜尋結果', await page.evaluate(() => window.printed), ['s-20']);

  await page.fill('#statement-keyword', '不存在的名稱');
  await page.waitForTimeout(500);
  r.truthy('搜尋不到時顯示提示', (await page.innerText('#statement-hint')).includes('找不到符合'));
  r.check('搜尋不到時不顯示對帳單', await visibleSections(page), 0);
  r.truthy('搜尋不到時停用列印', await page.isDisabled('#btn-print-all') && await page.isDisabled('#btn-print-selected'));

  await page.fill('#statement-keyword', '');
  await page.waitForTimeout(500);
  r.check('清除搜尋後保留原本的勾選', await page.innerText('#select-count'), '已選 19 / 20 家');

  // 以下用可控制回應的明細 API 驗證載入與列印的競態
  const jsonRoute = (route, body, headers = {}) => route.fulfill({
    status: 200, contentType: 'application/json',
    headers: { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'content-range', ...headers },
    body: JSON.stringify(body)
  });
  const makeLine = (order_no, product_name) => ({
    partner_id: 's-1', product_name, spec: '', unit: '支', unit_price: 100,
    order_date: '2026-11-01', order_no, type: 'purchase', qty: 1, subtotal: 100
  });
  let lineHandler;
  await page.route('**/rest/v1/statement_line_view**', route => lineHandler(route));
  const research = async () => {
    await page.click('#btn-search');
    await page.waitForFunction(() => !document.querySelector('#btn-search').disabled);
  };
  const activeRows = page.locator('.statement-section.is-active .statement-table tbody tr');

  // 準備列印期間鎖住會換掉對帳單的操作，勾選與搜尋也不能提早解鎖
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  lineHandler = async route => { await gate; await jsonRoute(route, [makeLine('PO-1', '甲')]); };
  await research();
  await page.evaluate(() => { window.printed = null; });
  await page.click('#btn-print-all');
  r.truthy('準備列印時鎖住查詢與分頁', await page.isDisabled('#btn-search')
    && await page.isDisabled('.tab-btn[data-type="customer"]'));
  await page.fill('#statement-keyword', 's20');
  await page.waitForTimeout(400);
  r.truthy('準備期間搜尋不會解鎖列印', await page.isDisabled('#btn-print-all') && await page.isDisabled('#btn-print-selected'));
  r.check('準備期間按鈕文字', await page.innerText('#btn-print-all'), '準備中...');
  release();
  await page.waitForFunction(() => window.printed);
  r.check('印出按下當時的全部對象', await page.evaluate(() => window.printed.length), 20);
  r.check('列印後數量依目前搜尋結果', await page.innerText('#btn-print-selected'), '列印選取（1）');
  await page.fill('#statement-keyword', '');
  await page.waitForTimeout(400);

  // 舊查詢的明細較晚回來，不可讓新對帳單停在載入中
  let releaseOld;
  const oldGate = new Promise(resolve => { releaseOld = resolve; });
  let calls = 0;
  lineHandler = async route => {
    calls++;
    if (calls === 1) { await oldGate; return jsonRoute(route, [makeLine('OLD', '舊')]); }
    if (calls === 2) { await new Promise(resolve => setTimeout(resolve, 1000)); return jsonRoute(route, [], { 'content-range': '*/0' }); }
    return jsonRoute(route, [makeLine('NEW', '新')]);
  };
  await research();
  await page.locator('.tab-label').nth(1).click();
  await research();
  releaseOld();
  await page.waitForTimeout(1500);
  await page.locator('.tab-label').nth(1).click();
  await page.waitForTimeout(500);
  r.truthy('過期回應不影響新對帳單', (await activeRows.first().innerText()).includes('NEW'));

  // 單次回傳被截斷時，以單據為界續查，不重複也不遺漏
  const cursors = [];
  lineHandler = route => {
    const cursor = new URL(route.request().url()).searchParams.get('or');
    cursors.push(cursor);
    return cursor
      ? jsonRoute(route, [makeLine('PO-2', '乙'), makeLine('PO-2', '丙')], { 'content-range': '0-1/2' })
      : jsonRoute(route, [makeLine('PO-1', '甲'), makeLine('PO-2', '乙')], { 'content-range': '0-1/3' });
  };
  await research();
  await page.waitForTimeout(500);
  r.check('截斷時補齊明細', await activeRows.locator('td:nth-child(3)').allInnerTexts(), ['甲', '乙', '丙']);
  r.check('從不完整的單據續查', cursors,
    [null, '(order_date.gt.2026-11-01,and(order_date.eq.2026-11-01,order_no.gte."PO-2"))']);

  // 明細載入失敗就不送印；這段的 console error 是預期內的
  const errorsBefore = errors.length;
  lineHandler = route => route.fulfill({
    status: 400, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' },
    body: JSON.stringify({ message: '測試失敗' })
  });
  await page.fill('#statement-keyword', 's20');
  await research();
  await page.waitForTimeout(500);
  await page.evaluate(() => { window.printed = null; });
  await page.click('#btn-print-all');
  await page.waitForFunction(() => !document.querySelector('#btn-print-all').disabled);
  r.check('明細載入失敗時不列印', await page.evaluate(() => window.printed), null);
  // 清除搜尋會重試載入目前對象，等它也失敗完再清掉預期內的錯誤
  await page.fill('#statement-keyword', '');
  await page.waitForTimeout(800);
  errors.splice(errorsBefore);

  // 切回客戶：查無資料時不可殘留供應商的對帳單
  await page.click('.tab-btn[data-type="customer"]');
  await page.waitForTimeout(1000);
  r.check('切回客戶以客戶查詢', summaryTypes.at(-1), 'customer');
  r.check('切回客戶不殘留供應商對帳單', await page.locator('.statement-section').count(), 0);

  r.finish(errors, blockedWrites);
  await browser.close();
})().catch(e => { console.error('FATAL:', e.message); process.exit(1); });
