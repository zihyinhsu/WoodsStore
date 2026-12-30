const { launch, goto, Results } = require('./helpers');

const fieldState = async page => ({
  title: (await page.textContent('#order-modal-title')).trim(),
  typeDisabled: await page.isDisabled('#order-type'),
  dateDisabled: await page.isDisabled('#order-date'),
  partnerDisabled: await page.isDisabled('#order-partner'),
  discountDisabled: await page.isDisabled('#order-discount'),
  taxDisabled: await page.isDisabled('#order-tax'),
  noteDisabled: await page.isDisabled('#order-note'),
  hintVisible: await page.locator('#confirmed-edit-hint').isVisible(),
  addLineVisible: await page.locator('#btn-add-line').isVisible()
});

(async () => {
  const r = new Results('單據編輯');
  const { browser, page, errors, blockedWrites } = await launch();

  await goto(page, 'orders.html');
  await page.selectOption('#search-status', 'all');
  await page.fill('#search-date-from', '2000-01-01');
  await page.fill('#search-date-to', '2035-12-31');
  await page.waitForTimeout(3500);

  // 連點列不應重複展開明細
  const cell = page.locator('tr.clickable-row').first().locator('td').nth(1);
  await cell.click();
  await cell.click();
  await page.waitForTimeout(2500);
  const afterDouble = await page.locator('.detail-row').count();
  r.truthy('連點兩次不重複展開', afterDouble <= 1);

  await cell.click(); await cell.click(); await cell.click();
  await page.waitForTimeout(2500);
  r.truthy('連點三次不重複展開', (await page.locator('.detail-row').count()) <= 1);

  await page.evaluate(() => {
    document.querySelectorAll('.detail-row').forEach(e => e.remove());
    document.querySelectorAll('.detail-open').forEach(e => e.classList.remove('detail-open'));
  });
  await cell.click();
  await page.waitForTimeout(2000);
  r.check('單擊展開一列明細', await page.locator('.detail-row').count(), 1);
  await cell.click();
  await page.waitForTimeout(600);
  r.check('再次點擊收合', await page.locator('.detail-row').count(), 0);

  // 按鈕依狀態顯示
  // 讀 badge 的 data-status 而非欄位索引：類型與狀態同格後，位置已不對應欄名
  const byStatus = await page.locator('tr.clickable-row:not(.group-row)').evaluateAll(trs => {
    const out = {};
    trs.forEach(tr => {
      const s = tr.querySelector('[data-status]')?.dataset.status;
      out[s] = out[s] || { total: 0, edit: 0 };
      out[s].total++;
      if (tr.querySelector('.btn-edit')) out[s].edit++;
    });
    return out;
  });
  r.info('各狀態單據數', JSON.stringify(byStatus));
  if (byStatus['void']) {
    r.check('作廢單無編輯按鈕', byStatus['void'].edit, 0);
  }
  if (byStatus['confirmed']) {
    r.check('已確認單有編輯按鈕', byStatus['confirmed'].edit, byStatus['confirmed'].total);
  }

  // 新增模式：所有欄位可編輯
  await page.click('#btn-add-order');
  await page.waitForTimeout(600);
  const create = await fieldState(page);
  r.check('新增模式標題', create.title, '新增單據');
  r.check('新增模式可選類型', create.typeDisabled, false);
  r.check('新增模式無唯讀提示', create.hintVisible, false);

  // 出貨單看得到單價但不能改，切到進貨單才可編輯
  const linePrice = page.locator('#order-lines .line-price').first();
  r.check('出貨單顯示單價', await linePrice.isVisible(), true);
  r.check('出貨單單價唯讀', await linePrice.isEditable(), false);
  r.check('出貨單仍隱藏折扣', await page.locator('#order-lines .line-discount').first().isVisible(), false);
  r.check('出貨單顯示小計', await page.locator('#order-lines .line-subtotal').first().isVisible(), true);
  r.check('出貨單顯示總計', await page.locator('#order-total-display').isVisible(), true);
  r.check('出貨單仍隱藏整單折讓', await page.locator('#order-discount').isVisible(), false);
  await page.selectOption('#order-type', 'purchase');
  r.check('進貨單顯示整單折讓', await page.locator('#order-discount').isVisible(), true);
  r.check('進貨單單價可編輯', await linePrice.isEditable(), true);
  const hiddenAmounts = ['#order-lines .line-discount', '#order-discount', '#order-tax'];
  for (const sel of hiddenAmounts) await page.locator(sel).first().fill('10');
  await page.selectOption('#order-type', 'sale');
  r.check('切回出貨單單價恢復唯讀', await linePrice.isEditable(), false);
  r.check('切回出貨單清除折扣、折讓與稅額',
    await Promise.all(hiddenAmounts.map(sel => page.locator(sel).first().inputValue())), ['0', '0', '0']);

  // 接續單據只適用進貨／出貨；調整單在新增時已藏起，改用 evaluate 直接切值觸發 change。
  const parentVisible = () => page.locator('#order-parent-group').isVisible();
  await page.selectOption('#order-type', 'purchase');
  await page.waitForTimeout(300);
  r.check('進貨單顯示接續單據', await parentVisible(), true);
  await page.selectOption('#order-type', 'sale');
  await page.waitForTimeout(300);
  r.check('出貨單顯示接續單據', await parentVisible(), true);
  await page.evaluate(() => {
    const el = document.getElementById('order-type');
    el.value = 'adjust';
    el.dispatchEvent(new Event('change'));
  });
  await page.waitForTimeout(300);
  r.check('調整單隱藏接續單據', await parentVisible(), false);
  r.check('未選對象時只有「新的一批」', await page.locator('#order-parent option').count(), 1);

  await page.locator('#order-modal .close-btn').first().click();
  await page.waitForTimeout(500);

  // 草稿：表頭與明細可編輯，僅類型鎖定
  const draftRow = page.locator('tr.clickable-row:not(.group-row)').filter({ hasText: '草稿' }).first();
  if (await draftRow.count() > 0) {
    await draftRow.locator('.btn-edit').click();
    await page.waitForTimeout(2000);
    const draft = await fieldState(page);
    r.check('草稿模式標題', draft.title, '編輯草稿');
    r.check('草稿鎖定單據類型', draft.typeDisabled, true);
    r.check('草稿可改日期', draft.dateDisabled, false);
    r.check('草稿可加明細', draft.addLineVisible, true);
    const disabledLines = await page.locator('#order-lines input, #order-lines select')
      .evaluateAll(els => els.filter(e => e.disabled).length);
    r.check('草稿明細可編輯', disabledLines, 0);
    await page.locator('#order-modal .close-btn').first().click();
    await page.waitForTimeout(500);
  } else {
    r.info('草稿測試', '無草稿單據，略過');
  }

  // 已確認：僅備註可編輯
  const confirmedRow = page.locator('tr.clickable-row:not(.group-row)').filter({ hasText: '已確認' }).first();
  if (await confirmedRow.count() > 0) {
    await confirmedRow.locator('.btn-edit').click();
    await page.waitForTimeout(2000);
    const c = await fieldState(page);
    r.check('已確認模式標題', c.title, '編輯單據');
    r.check('已確認鎖定日期', c.dateDisabled, true);
    r.check('已確認鎖定往來對象', c.partnerDisabled, true);
    r.check('已確認鎖定折讓', c.discountDisabled, true);
    r.check('已確認鎖定稅額', c.taxDisabled, true);
    r.check('已確認可改備註', c.noteDisabled, false);
    r.check('已確認顯示唯讀提示', c.hintVisible, true);
    r.check('已確認隱藏加入商品', c.addLineVisible, false);

    const total = await page.locator('#order-lines input, #order-lines select').count();
    const disabled = await page.locator('#order-lines input, #order-lines select')
      .evaluateAll(els => els.filter(e => e.disabled).length);
    r.check('已確認明細全部唯讀', disabled, total);
    r.check('已確認隱藏存為草稿', await page.locator('#btn-save-draft').isHidden(), true);

    // 接續單據屬於 metadata，與備註一樣在已確認後仍可補設；只有「已是原單」時鎖住。
    const isRoot = await confirmedRow.locator('.batch-link').filter({ hasText: '共' }).count() > 0;
    r.check('已確認接續單據可否修改', await page.isDisabled('#order-parent'), isRoot);
    await page.locator('#order-modal .close-btn').first().click();
    await page.waitForTimeout(500);
  }

  // 合併顯示（預設）：分批單據一組一列，組列本身不放操作鈕，展開後各批各有自己的操作。
  r.check('預設為合併分批顯示', await page.inputValue('#search-view'), 'group');
  const groupRow = page.locator('tr.group-row').first();
  if (await groupRow.count() > 0) {
    r.check('組列沒有編輯按鈕', await groupRow.locator('.btn-edit').count(), 0);
    r.truthy('組列顯示往來對象', (await groupRow.locator('td').nth(4).innerText()).trim() !== '-');
    await groupRow.locator('td').nth(1).click();
    await page.waitForTimeout(2500);
    const blocks = page.locator('.detail-row .batch-block');
    r.truthy('展開後逐批列出（至少兩批）', await blocks.count() >= 2);
    r.check('每批都有自己的明細表',
      await page.locator('.detail-row .batch-block .detail-table').count(), await blocks.count());
    await groupRow.locator('td').nth(1).click();
    await page.waitForTimeout(600);
  } else {
    r.info('略過組列驗證', '目前查詢範圍內沒有分批（接續原單）的單據');
  }

  // 逐張顯示：回到一張單一列，網址記住選擇。批次標示的驗證在這個模式下做，接續單才會單獨成列。
  await page.selectOption('#search-view', 'flat');
  await page.waitForTimeout(2500);
  r.check('逐張顯示寫入網址', new URL(page.url()).searchParams.get('view'), 'flat');
  r.check('逐張顯示沒有組列', await page.locator('tr.group-row').count(), 0);

  // 出貨單列印：明細要有單價、金額與合計。走列表勾選（單張列印鈕只在展開的明細裡）；
  // window.print 換成空函式，列印對話框才不會卡住測試，版面直接讀 #print-area。
  const pick = page.locator('#orders-table .print-pick').first();
  if (await pick.count() > 0) {
    await page.evaluate(() => { window.print = () => {}; });
    await pick.click();
    r.check('選取列提示中二刀用紙張數', await page.locator('.selection-bar-count').innerText(), '已選 1 張，需中二刀 1 張');
    await page.click('#btn-print-selected');
    await page.waitForTimeout(2500);
    const slip = page.locator('#print-area .print-slip').first();
    r.check('出貨單明細欄位', await slip.locator('thead th').allInnerTexts(),
      ['品名', '規格', '數量', '單位', '單價', '金額']);
    r.truthy('出貨單有明細合計', (await slip.innerText()).includes('明細合計'));
    r.truthy('出貨單明細合計帶貨幣符號', (await slip.locator('tbody tr').filter({ hasText: '明細合計' }).locator('td').last().innerText()).includes('$'));
    r.truthy('出貨單頁尾為客戶簽收', (await slip.locator('.print-footer').innerText()).includes('客戶簽收'));
  } else {
    r.info('略過出貨單列印驗證', '查詢區間內沒有可列印的出貨單');
  }

  // 批次標示：點「接續 X／共 N 批」以原單號篩出整組，且不展開明細。正式資料不保證有分批單。
  const batchLink = page.locator('.batch-link').first();
  if (await batchLink.count() > 0) {
    const rootNo = await batchLink.getAttribute('data-root-no');
    await batchLink.click();
    await page.waitForTimeout(2500);
    r.check('點批次標示帶入原單號', await page.inputValue('#search-keyword'), rootNo);
    r.check('點批次標示清空日期起', await page.inputValue('#search-date-from'), '');
    r.check('點批次標示不展開明細', await page.locator('.detail-row').count(), 0);
    const nos = await page.locator('tr.clickable-row').allInnerTexts();
    r.truthy('篩出的單都屬於同一組', nos.length > 0 && nos.every(t => t.includes(rootNo)));
  } else {
    r.info('略過批次標示驗證', '目前沒有分批（接續原單）的單據');
  }

  // 出貨單草稿：正式庫不保證有草稿，用假資料驗證，寫入由這裡接住、不會送到資料庫。
  // 草稿單價（88）刻意與商品現售價（100）不同：開啟與儲存都要保留草稿存的單價。
  const PRODUCT = { id: 'pr-1', name: '測試商品', spec: '白色', unit: '支', stock_qty: 10, cost: 50, price: 100, is_active: true };
  const DRAFT = {
    id: 'ord-d1', order_no: 'ORD-D1', type: 'sale', status: 'draft', order_date: '2026-11-01',
    partner_id: 'p-1', partner_name: '測試客戶', top_item_name: '測試商品', item_count: 1,
    total_amount: 176, discount: 0, tax: 0, payment_status: null, paid_amount: 0,
    parent_order_id: null, group_root_no: null, group_size: 1, note: '', return_count: 0
  };
  let productActive = true;
  const draftSaves = [];
  await page.route('**/rest/v1/**', route => {
    const req = route.request();
    const url = new URL(req.url());
    const name = url.pathname.split('/rest/v1/')[1];
    const json = body => route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'content-range', 'content-range': '0-0/1' },
      body: JSON.stringify(body)
    });
    if (req.method() === 'POST' && name === 'rpc/update_draft_order') {
      draftSaves.push(JSON.parse(req.postData()));
      return json(null);
    }
    if (req.method() === 'GET') {
      // 查可接續原單時會帶 partner_id，草稿本身不該出現在候選裡
      if (name === 'order_search_view') return json(url.searchParams.has('partner_id') ? [] : [DRAFT]);
      if (name === 'order_items') return json([{ id: 'i-1', order_id: 'ord-d1', product_id: 'pr-1', qty: -2, unit_price: 88, discount: 0, subtotal: 176 }]);
      if (name === 'stock_view') {
        const activeOnly = url.searchParams.has('is_active');
        return json(activeOnly && !productActive ? [] : [{ ...PRODUCT, is_active: productActive }]);
      }
      if (name === 'partners') return json([{ id: 'p-1', name: '測試客戶', type: 'customer' }]);
    }
    return route.fallback();
  });
  await goto(page, 'orders.html?view=flat');
  await page.locator('tr.clickable-row .btn-edit').first().click();
  await page.locator('#order-modal-title', { hasText: '編輯草稿' }).waitFor();
  const draftPrice = page.locator('#order-lines .line-price').first();
  const draftQty = page.locator('#order-lines .line-qty').first();
  r.check('出貨單草稿顯示單價', await draftPrice.isVisible(), true);
  r.check('出貨單草稿單價唯讀', await draftPrice.isEditable(), false);
  r.check('出貨單草稿帶入存檔單價', await draftPrice.inputValue(), '88');
  r.check('出貨單草稿數量可編輯', await draftQty.isEditable(), true);
  await page.click('#btn-add-line');
  r.check('草稿新加明細單價也唯讀', await page.locator('#order-lines .line-price').last().isEditable(), false);
  await page.locator('#order-lines .btn-remove-line').last().click();
  const amounts = async () => [
    await page.locator('#order-lines .line-subtotal').first().textContent(),
    await page.locator('#order-total-display').textContent()
  ].map(t => Number(t.replace(/[^\d.-]/g, '')));
  r.check('出貨單草稿帶出小計與總計', await amounts(), [176, 176]);
  await draftQty.fill('3');
  r.check('改數量後小計與總計同步', await amounts(), [264, 264]);
  await page.click('#btn-save-draft');
  await page.waitForTimeout(800);
  r.check('儲存草稿保留原單價並更新數量', draftSaves.map(b => b.p_items),
    [[{ product_id: 'pr-1', qty: 3, unit_price: 88, discount: 0 }]]);

  // 草稿商品已停用：仍要選得到，才能照原樣儲存
  productActive = false;
  await goto(page, 'orders.html?view=flat');
  await page.locator('tr.clickable-row .btn-edit').first().click();
  await page.locator('#order-modal-title', { hasText: '編輯草稿' }).waitFor();
  const productSelect = page.locator('#order-lines .line-product').first();
  r.check('停用商品仍為選取狀態', await productSelect.inputValue(), 'pr-1');
  r.truthy('停用商品有標示', (await productSelect.locator('option:checked').innerText()).includes('已停用'));
  await page.click('#btn-save-draft');
  await page.waitForTimeout(800);
  r.check('含停用商品的草稿可儲存', draftSaves.at(-1).p_items,
    [{ product_id: 'pr-1', qty: 2, unit_price: 88, discount: 0 }]);

  r.finish(errors, blockedWrites);
  await browser.close();
})().catch(e => { console.error('FATAL:', e.message); process.exit(1); });
