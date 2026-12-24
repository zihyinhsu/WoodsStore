import { showToast, setActiveTab } from './ui.js';
import { requireAuth } from './auth.js';
import { fetchStatementSummary, fetchStatementLines } from './statement-data.js';
import { formatCurrency, formatDate, escapeHtml, dateRange, round2, toDeduction, debounce } from './utils.js';

// DOM Elements
const dateFrom = document.getElementById('statement-date-from');
const dateTo = document.getElementById('statement-date-to');
const keywordInput = document.getElementById('statement-keyword');
const keywordLabel = document.getElementById('statement-keyword-label');
const btnSearch = document.getElementById('btn-search');
const btnPrintSelected = document.getElementById('btn-print-selected');
const btnPrintAll = document.getElementById('btn-print-all');
const tabsEl = document.getElementById('statement-tabs');
const statementArea = document.getElementById('statement-area');
const hintEl = document.getElementById('statement-hint');
const toolbarEl = document.getElementById('statement-toolbar');
const selectAllEl = document.getElementById('select-all');
const selectCountEl = document.getElementById('select-count');
const partnerTypeTabs = document.querySelectorAll('.tab-btn[data-type]');

// 應收與應付各自一份對帳單、不混列：錢的方向相反，加在一起的合計沒有意義。
// 用語集中在這裡，版面與列印共用同一套。
const PARTNER_TYPES = {
  customer: {
    partner: '客戶',
    title: '應收帳款明細表',
    due: '應收',
    unsettled: '未收',
    settled: '已收',
    order: '出貨'
  },
  supplier: {
    partner: '供應商',
    title: '應付帳款明細表',
    due: '應付',
    unsettled: '未付',
    settled: '已付',
    order: '進貨'
  }
};

let partnerType = 'customer';
const terms = () => PARTNER_TYPES[partnerType];

let activePartnerId = null;
let selectedIds = new Set();
// 符合搜尋關鍵字的對象。全選、已選數量與列印都只作用在這些對象上，
// 否則搜到一家按列印，會把畫面上看不到的其他家也印出來。
let visibleIds = new Set();

// 明細改按需載入：彙總（含期間）先存起來，切到某客戶或要列印時才依這些查明細。
let currentCustomers = [];
let currentFrom = '';
let currentTo = '';
// 已載入明細的客戶，避免重複切換時重撈。每次查詢清空。
const loadedPartners = new Set();

// 查詢與準備列印互斥：任一進行中都會鎖住查詢、分頁與列印，
// 否則列印等明細時對帳單被換掉，會印出空白頁。
let isSearching = false;
let preparingButton = null;

const LINES_LOADING = '<tr><td colspan="8" class="text-center">載入中…</td></tr>';

function init() {
  const range = dateRange('currentMonth');
  dateFrom.value = range.from;
  dateTo.value = range.to;

  setupEventListeners();
}

async function searchStatements() {
  const from = dateFrom.value;
  const to = dateTo.value;

  if (!from || !to) {
    showToast('請選擇日期區間', 'error');
    return;
  }
  if (from > to) {
    showToast('開始日期不可晚於結束日期', 'error');
    return;
  }

  setSearching(true);
  try {
    // 彙總（期前餘額／本期應收／本期已收／合計）由後端一次算好，前端不再拉明細。
    // 明細改在切到該客戶時才載入（見 loadLines），避免區間拉大時全部客戶明細一次進瀏覽器。
    const customers = await fetchStatementSummary(partnerType, from, to);

    if (customers.length === 0) {
      renderEmpty(`${formatDate(from)} ~ ${formatDate(to)} 期間內沒有任何${terms().partner}的對帳單。`);
      return;
    }

    // 中文姓名排序交給前端 localeCompare：Postgres 預設 collation 未必是台灣慣用序。
    customers.sort((a, b) =>
      (a.partner.name || '').localeCompare(b.partner.name || '', 'zh-Hant'));

    currentCustomers = customers;
    currentFrom = from;
    currentTo = to;
    loadedPartners.clear();

    renderStatements(customers, from, to);
  } catch (error) {
    console.error('Error searching statements:', error);
    showToast('查詢對帳單失敗: ' + error.message, 'error');
  } finally {
    setSearching(false);
  }
}

// 查詢期間鎖住分頁鈕：查到一半換分頁，回來的結果會以另一種往來對象的用語呈現。
function setSearching(value) {
  isSearching = value;
  syncSelectionUI();
}

// 先清空再查：查詢失敗或日期不合法時，不能讓上一個分頁的對帳單留在新分頁底下。
function selectPartnerType(next) {
  if (next === partnerType) return;
  partnerType = next;

  setActiveTab('data-type', partnerType);
  // 日期保留、關鍵字清掉：客戶名稱拿來搜供應商只會查無結果
  keywordInput.value = '';
  keywordLabel.textContent = `搜尋${terms().partner}`;
  tabsEl.setAttribute('aria-label', `${terms().partner}對帳單`);
  renderEmpty(`請選擇日期區間後按「查詢」，系統會列出該期間有對帳單的${terms().partner}。`);
  searchStatements();
}

function renderEmpty(message) {
  currentCustomers = [];
  activePartnerId = null;
  selectedIds = new Set();
  visibleIds = new Set();
  tabsEl.innerHTML = '';
  statementArea.innerHTML = '';
  toolbarEl.hidden = true;
  hintEl.hidden = false;
  hintEl.textContent = message;
  syncSelectionUI();
}

function renderStatements(customers, from, to) {
  selectedIds = new Set(customers.map(c => c.partner.id));

  tabsEl.innerHTML = customers.map((customer, index) => {
    const id = escapeHtml(customer.partner.id);
    // 用 round2 收斂浮點尾數再判斷正負，避免 0.0000001 這種殘值被歸成「欠款」
    const bal = round2(customer.totalBalance);
    const balClass = bal > 0 ? 'tab-balance--due' : bal < 0 ? 'tab-balance--credit' : 'tab-balance--zero';
    return `
      <div class="statement-tab${index === 0 ? ' is-active' : ''}" data-partner-id="${id}">
        <label class="checkbox">
          <input type="checkbox"
                 class="tab-check"
                 data-partner-id="${id}"
                 checked
                 aria-label="選取 ${escapeHtml(customer.partner.name)} 以供列印">
          <span class="checkbox-box">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>
          </span>
        </label>
        <button type="button"
                class="tab-label"
                role="tab"
                id="tab-${id}"
                aria-selected="${index === 0}"
                aria-controls="panel-${id}"
                data-partner-id="${id}">
          <span title="${escapeHtml(customer.partner.name)}">${escapeHtml(customer.partner.name)}</span>
          <span class="tab-balance ${balClass}">${escapeHtml(formatCurrency(customer.totalBalance))}</span>
        </button>
      </div>
    `;
  }).join('');

  statementArea.innerHTML = customers.map((customer, index) =>
    renderStatementSection(customer, from, to, index === 0)
  ).join('');

  activePartnerId = customers[0].partner.id;
  // 顯示哪些對象、載入第一位的明細都交給篩選處理；其餘對象切到時才載入。
  applyKeyword();
}

// 只篩已查回的清單，不重打 RPC。勾選狀態保留，清掉關鍵字後原本取消勾選的仍是取消。
function applyKeyword() {
  if (currentCustomers.length === 0) return;

  const keyword = keywordInput.value.trim().toLowerCase();
  const matched = currentCustomers.filter(({ partner }) =>
    [partner.name, partner.partner_no, partner.tax_id]
      .some(field => (field || '').toLowerCase().includes(keyword)));
  visibleIds = new Set(matched.map(c => c.partner.id));

  tabsEl.querySelectorAll('.statement-tab').forEach(tab => {
    tab.hidden = !visibleIds.has(tab.dataset.partnerId);
  });

  const hasMatch = visibleIds.size > 0;
  toolbarEl.hidden = !hasMatch;
  hintEl.hidden = hasMatch;
  hintEl.textContent = hasMatch ? '' : `找不到符合「${keywordInput.value.trim()}」的${terms().partner}。`;
  syncSelectionUI();

  // 正在看的對象仍在結果內就不跳走，否則改看第一筆；沒有結果時不顯示任何對帳單。
  selectPartner(visibleIds.has(activePartnerId) ? activePartnerId : matched[0]?.partner.id ?? null);
}

const visibleSelectedIds = () => [...visibleIds].filter(id => selectedIds.has(id));

// 載入單一客戶的明細並填入其 section。已載入過的直接略過，避免重複切換時重撈。
// 回傳明細是否已就緒，列印前要靠它判斷能不能送印。
async function loadLines(partnerId) {
  if (loadedPartners.has(partnerId)) return true;

  const section = statementArea.querySelector(`.statement-section[data-partner-id="${partnerId}"]`);
  const tbody = section?.querySelector('.statement-table tbody');
  if (!tbody) return false;

  try {
    const lines = await fetchStatementLines(partnerType, partnerId, currentFrom, currentTo);
    // 等待期間重新查詢過，這個 tbody 已被換掉：不能標成已載入，否則新的對帳單會永遠停在「載入中」。
    if (!tbody.isConnected) return false;
    tbody.innerHTML = renderLineRows(lines);
    loadedPartners.add(partnerId);
    return true;
  } catch (error) {
    if (!tbody.isConnected) return false;
    console.error('Error loading statement lines:', error);
    // 不加進 loadedPartners：保留下次切換或列印時重試的機會。
    tbody.innerHTML = `<tr><td colspan="8" class="text-center">明細載入失敗，請重新切換此${terms().partner}</td></tr>`;
    showToast('載入明細失敗: ' + error.message, 'error');
    return false;
  }
}

function syncSelectionUI() {
  const count = visibleSelectedIds().length;
  const partnerCount = visibleIds.size;

  const isBusy = isSearching || preparingButton !== null;

  btnSearch.disabled = isBusy;
  partnerTypeTabs.forEach(btn => { btn.disabled = isBusy; });

  btnPrintSelected.disabled = isBusy || count === 0;
  btnPrintAll.disabled = isBusy || partnerCount === 0;
  btnPrintSelected.textContent = count > 0 ? `列印選取（${count}）` : '列印選取';
  btnPrintAll.textContent = '列印全部';
  if (preparingButton) preparingButton.textContent = '準備中...';

  selectCountEl.textContent = partnerCount > 0 ? `已選 ${count} / ${partnerCount} 家` : '';

  selectAllEl.checked = partnerCount > 0 && count === partnerCount;
  selectAllEl.indeterminate = count > 0 && count < partnerCount;
}

function toggleSelection(partnerId, isSelected) {
  if (isSelected) selectedIds.add(partnerId);
  else selectedIds.delete(partnerId);
  syncSelectionUI();
}

function toggleSelectAll(isSelected) {
  tabsEl.querySelectorAll('.statement-tab:not([hidden]) .tab-check').forEach(cb => {
    cb.checked = isSelected;
    if (isSelected) selectedIds.add(cb.dataset.partnerId);
    else selectedIds.delete(cb.dataset.partnerId);
  });
  syncSelectionUI();
}

function renderStatementSection(customer, from, to, isActive) {
  const { partner, prevBalance, prevPaid, currentSales, currentPaid, totalBalance } = customer;
  const { partner: partnerLabel, title, due, unsettled, settled } = terms();

  return `
    <section class="statement-section${isActive ? ' is-active' : ''}"
             id="panel-${escapeHtml(partner.id)}"
             role="tabpanel"
             aria-labelledby="tab-${escapeHtml(partner.id)}"
             data-partner-id="${escapeHtml(partner.id)}"
             ${isActive ? '' : 'hidden'}>
      <div class="statement-preview">
        <div class="statement-header">
          <h1>藝境裝璜材料行</h1>
          <h2>${title}</h2>
        </div>

        <div class="customer-info">
          <div>
            <p><strong>${partnerLabel}編號：</strong>${escapeHtml(partner.partner_no || '')}</p>
            <p><strong>公司名稱：</strong>${escapeHtml(partner.name || '')}</p>
            <p><strong>統一編號：</strong>${escapeHtml(partner.tax_id || '')}</p>
          </div>
          <div>
            <p><strong>聯絡電話：</strong>${escapeHtml(partner.phone || '')}</p>
            <p><strong>聯絡地址：</strong>${escapeHtml(partner.address || '')}</p>
            <p><strong>對帳期間：</strong>${escapeHtml(formatDate(from))} ~ ${escapeHtml(formatDate(to))}</p>
          </div>
        </div>

        <div class="statement-table-scroll">
          <table class="statement-table">
            <thead>
              <tr>
                <th>日期</th>
                <th>單號</th>
                <th>品名</th>
                <th>規格</th>
                <th>數量</th>
                <th>單位</th>
                <th>單價</th>
                <th>金額</th>
              </tr>
            </thead>
            <tbody>${LINES_LOADING}</tbody>
          </table>
        </div>

        <div class="statement-footer">
          <table class="totals-table">
            <tbody>
              <tr><th>前期累計${due}${unsettled}</th><td>${escapeHtml(formatCurrency(prevBalance))}</td></tr>
              <tr class="ref-row">
                <th>前期累計${settled}<small>（已含於上列計算）</small></th>
                <td>${escapeHtml(formatCurrency(prevPaid))}</td>
              </tr>
              <tr><th>本期${due}</th><td>${escapeHtml(formatCurrency(currentSales))}</td></tr>
              <tr><th>本期${settled}</th><td>${escapeHtml(formatCurrency(currentPaid))}</td></tr>
              <tr>
                <th class="grand-total">合計${due}</th>
                <td class="grand-total">${escapeHtml(formatCurrency(totalBalance))}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>
  `;
}

// 明細列渲染。抽成獨立函式，讓「初次建骨架」與「按需載入後填入」共用同一段。
function renderLineRows(lines) {
  if (lines.length === 0) {
    return `<tr><td colspan="8" class="text-center">此期間無${terms().order}紀錄</td></tr>`;
  }

  let lastOrderNo = null;
  return lines.map(line => {
    const showOrderInfo = line.order_no !== lastOrderNo;
    lastOrderNo = line.order_no;
    // 退貨列的數量與金額是扣項，單價維持正數（那是退回的商品單價，不是負的價格）。
    const isReturn = line.type === 'sale_return' || line.type === 'purchase_return';
    const qty = isReturn ? toDeduction(line.qty) : line.qty;
    const subtotal = isReturn ? toDeduction(line.subtotal) : line.subtotal;
    const orderNo = showOrderInfo
      ? escapeHtml(line.order_no) + (isReturn ? '<span class="return-tag">退貨</span>' : '')
      : '';
    return `
      <tr>
        <td>${showOrderInfo ? escapeHtml(formatDate(line.order_date)) : ''}</td>
        <td>${orderNo}</td>
        <td>${escapeHtml(line.product_name)}</td>
        <td>${escapeHtml(line.spec || '')}</td>
        <td>${escapeHtml(qty)}</td>
        <td>${escapeHtml(line.unit || '')}</td>
        <td>${escapeHtml(formatCurrency(line.unit_price))}</td>
        <td>${escapeHtml(formatCurrency(subtotal))}</td>
      </tr>
    `;
  }).join('');
}

function selectPartner(partnerId) {
  activePartnerId = partnerId;

  tabsEl.querySelectorAll('.statement-tab').forEach(tab => {
    tab.classList.toggle('is-active', tab.dataset.partnerId === partnerId);
  });
  tabsEl.querySelectorAll('.tab-label').forEach(label => {
    label.setAttribute('aria-selected', String(label.dataset.partnerId === partnerId));
  });

  statementArea.querySelectorAll('.statement-section').forEach(section => {
    const isActive = section.dataset.partnerId === partnerId;
    section.classList.toggle('is-active', isActive);
    section.hidden = !isActive;
  });

  // 不 await：切換要即時，明細載入完成後會自行填入該 section。
  if (partnerId) loadLines(partnerId);
}

function markSectionsToPrint(partnerIds) {
  const ids = new Set(partnerIds);
  statementArea.querySelectorAll('.statement-section').forEach(section => {
    section.classList.toggle('is-selected', ids.has(section.dataset.partnerId));
  });
}

function printMarkedSections() {
  document.body.classList.add('print-selected');

  // 不依賴 afterprint：部分瀏覽器在取消列印時不會觸發，
  // class 殘留會讓畫面卡在列印模式。
  let done = false;
  const cleanup = () => {
    if (done) return;
    done = true;
    document.body.classList.remove('print-selected');
    window.removeEventListener('afterprint', cleanup);
  };
  window.addEventListener('afterprint', cleanup);

  try {
    window.print();
  } finally {
    setTimeout(cleanup, 0);
  }
}

// 列印要輸出完整明細，但明細是按需載入的——先把目標客戶中「從沒點開過」的補撈進 DOM 再送印。
async function preparePrintAndPrint(partnerIds, button) {
  preparingButton = button;
  syncSelectionUI();
  try {
    const ready = await Promise.all(partnerIds.map(id => loadLines(id)));
    // 缺明細但有總額的對帳單不能交給客戶，任一家失敗就整批不印。
    const failedCount = ready.filter(ok => !ok).length;
    if (failedCount > 0) throw new Error(`${failedCount} 家明細載入失敗，已取消列印`);
    markSectionsToPrint(partnerIds);
    printMarkedSections();
  } catch (error) {
    console.error('Error preparing print:', error);
    showToast('準備列印失敗: ' + error.message, 'error');
  } finally {
    preparingButton = null;
    syncSelectionUI();
  }
}

function setupEventListeners() {
  btnSearch.addEventListener('click', searchStatements);
  keywordInput.addEventListener('input', debounce(applyKeyword, 200));

  partnerTypeTabs.forEach(btn => {
    btn.addEventListener('click', () => selectPartnerType(btn.getAttribute('data-type')));
  });

  tabsEl.addEventListener('click', event => {
    const label = event.target.closest('.tab-label');
    if (label) selectPartner(label.dataset.partnerId);
  });

  tabsEl.addEventListener('change', event => {
    const check = event.target.closest('.tab-check');
    if (check) toggleSelection(check.dataset.partnerId, check.checked);
  });

  // 用 click 而非 change：半選（indeterminate）狀態下要能一次全選，
  // 只讀 checked 會讓「半選時點一下」的結果不符直覺。
  selectAllEl.addEventListener('click', () => toggleSelectAll(visibleSelectedIds().length < visibleIds.size));

  btnPrintSelected.addEventListener('click', () => {
    const ids = visibleSelectedIds();
    if (ids.length === 0) return;
    preparePrintAndPrint(ids, btnPrintSelected);
  });

  btnPrintAll.addEventListener('click', () =>
    preparePrintAndPrint([...visibleIds], btnPrintAll));
}

requireAuth(init);
