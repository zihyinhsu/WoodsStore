import { sb } from './supabase.js';
import { showToast, openModal, closeModal, toErrorMessage, bindSubmitOnce, renderPagination, setupResponsiveTable, printSlips, setupPrintSelection, RETURN_TYPE_BADGES } from './ui.js';
import { requireAuth } from './auth.js';
import { canReturn, openReturnModal, setupOrderReturn } from './order-return.js';
import { resetReturnSource, setupReturnSource } from './return-source.js';
import { toOrderStatusFilter } from './order-status.ts';
import { PAGE_SIZE, formatCurrency, formatAmount, formatDate, toDateInputValue, dateRange, debounce, totalPages, escapeHtml, itemSummary, round2, sum, groupBy, negativeClass } from './utils.js';

let currentPage = 1;
let totalCount = 0;
let currentRows = [];          // 本頁的列：{ group, members }，逐張顯示時 group 為 null、members 只有一張
let ordersById = new Map();    // 本頁載入的所有單據（含收在組裡的接續單），編輯、列印、展開都從這裡取
let productsCache = [];
let partnersCache = [];
let editingOrderId = null;
let editingOrderStatus = null;
let editingParentId = null;
let parentOptionsRequest = 0;
let detailRequest = 0;
let pendingAutoExpand = false;
let printSelection = null;

// DOM Elements
const searchDateFrom = document.getElementById('search-date-from');
const searchDateTo = document.getElementById('search-date-to');
const searchType = document.getElementById('search-type');
const searchStatus = document.getElementById('search-status');
const searchPayment = document.getElementById('search-payment');
const searchKeyword = document.getElementById('search-keyword');
const searchView = document.getElementById('search-view');
const btnPrevPage = document.getElementById('btn-prev-page');
const btnNextPage = document.getElementById('btn-next-page');

async function init() {
  setupResponsiveTable('#orders-table');
  printSelection = setupPrintSelection({
    table: '#orders-table',
    printLabel: '列印出貨／退貨單',
    getItem: id => ordersById.get(id),
    onPrint: printOrderSlips
  });
  setupOrderReturn({
    // 退貨會動到庫存：商品快取要一起更新，否則新增單據的下拉選單還是退貨前的庫存。
    onCreated: () => {
      loadOrders();
      loadProductsCache();
    }
  });
  setupReturnSource({
    context: () => {
      const partner = document.getElementById('order-partner');
      return {
        type: document.getElementById('order-type').value,
        partnerId: partner.value,
        partnerName: partner.selectedOptions[0]?.textContent
      };
    },
    onOpened: () => closeModal('order-modal')
  });

  // Parse URL parameters
  const urlParams = new URLSearchParams(window.location.search);
  
  // Set default date range (last 30 days) if not in URL
  const defaultRange = dateRange('last30Days');
  const hashParams = new URLSearchParams(window.location.hash.slice(1));

  searchDateTo.value = urlParams.get('to') || defaultRange.to;
  searchDateFrom.value = urlParams.get('from') || defaultRange.from;
  searchType.value = urlParams.get('type') || 'all';
  searchStatus.value = urlParams.get('status') || hashParams.get('status') || 'active';
  searchPayment.value = urlParams.get('payment') || hashParams.get('payment') || 'all';
  searchKeyword.value = urlParams.get('q') || hashParams.get('q') || '';
  searchView.value = urlParams.get('view') === 'flat' ? 'flat' : 'group';
  currentPage = parseInt(urlParams.get('page')) || 1;
  pendingAutoExpand = urlParams.get('expand') === '1';

  document.getElementById('order-date').value = toDateInputValue(new Date());

  // Load initial data
  await Promise.all([
    loadProductsCache(),
    loadPartnersCache(),
    loadOrders()
  ]);

  setupEventListeners();
}

async function loadProductsCache() {
  const { data } = await sb.from('stock_view').select('*').eq('is_active', true);
  productsCache = data || [];
}

async function loadPartnersCache() {
  const { data } = await sb.from('partners').select('*');
  partnersCache = data || [];
}

function updateUrlParams() {
  const urlParams = new URLSearchParams();
  if (searchDateFrom.value) urlParams.set('from', searchDateFrom.value);
  if (searchDateTo.value) urlParams.set('to', searchDateTo.value);
  if (searchType.value !== 'all') urlParams.set('type', searchType.value);
  if (searchStatus.value !== 'active') urlParams.set('status', searchStatus.value);
  if (searchPayment.value !== 'all') urlParams.set('payment', searchPayment.value);
  if (searchKeyword.value) urlParams.set('q', searchKeyword.value);
  if (searchView.value === 'flat') urlParams.set('view', 'flat');
  if (currentPage > 1) urlParams.set('page', currentPage);
  
  const newUrl = window.location.pathname + (urlParams.toString() ? '?' + urlParams.toString() : '');
  window.history.replaceState({}, '', newUrl);
}

async function loadOrders() {
  updateUrlParams();
  try {
    const { rows, count } = searchView.value === 'flat' ? await fetchOrderRows() : await fetchGroupRows();

    currentRows = rows;
    ordersById = new Map(rows.flatMap(r => r.members).map(o => [o.id, o]));
    totalCount = count;

    renderOrdersTable();
    updatePagination();
    autoExpandSingleResult();
  } catch (error) {
    console.error('Error loading orders:', error);
    showToast('載入單據失敗: ' + error.message, 'error');
  }
}

// 逐張顯示：一張單一列。
async function fetchOrderRows() {
  let query = sb.from('order_search_view').select('*', { count: 'exact' });

  // Apply filters
  if (searchDateFrom.value) query = query.gte('order_date', searchDateFrom.value);
  if (searchDateTo.value) query = query.lte('order_date', searchDateTo.value);

  if (searchType.value !== 'all') {
    query = query.eq('type', searchType.value);
  }

  if (searchStatus.value === 'active') {
    query = query.in('status', ['draft', 'confirmed']);
  } else if (searchStatus.value !== 'all') {
    query = query.eq('status', searchStatus.value);
  }

  // 付款狀態是推導值（order_search_view 直接輸出 order_payment_summary_view 的結果），
  // 因此能下推成 SQL 條件，不必把資料撈回瀏覽器過濾，伺服器端分頁與 count 才會正確。
  // view 只對已確認的出貨單（應收）與進貨單（應付）、以及兩種退貨單（抵扣狀態）給值，其餘給 null，
  // 所以下了條件就自動排除調整／草稿／作廢單；要只看應收或應付，搭配類型條件即可。
  if (searchPayment.value === 'outstanding') {
    query = query.in('payment_status', ['unpaid', 'partial']);
  } else if (searchPayment.value !== 'all') {
    query = query.eq('payment_status', searchPayment.value);
  }

  if (searchKeyword.value) {
    query = query.ilike('search_text', `%${searchKeyword.value}%`);
  }

  // Pagination
  const from = (currentPage - 1) * PAGE_SIZE;
  const to = from + PAGE_SIZE - 1;
  query = query.order('order_date', { ascending: false }).order('created_at', { ascending: false }).range(from, to);

  const { data, count, error } = await query;
  if (error) throw error;

  return { rows: (data || []).map(order => ({ group: null, members: [order] })), count };
}

// 合併顯示：接續同一張原單的分批單據合成一列（patch-029）。
// 篩選與分頁必須以組為單位在 SQL 做：前端藏掉接續單會讓每頁張數錯亂，
// 日期區間只命中 B 時 A 又被濾掉，整組就消失了。各條件套用的層級見 search_order_groups 的註解。
async function fetchGroupRows() {
  const statuses = toOrderStatusFilter(searchStatus.value);

  const { data: groups, error } = await sb.rpc('search_order_groups', {
    p_date_from: searchDateFrom.value || null,
    p_date_to: searchDateTo.value || null,
    p_type: searchType.value === 'all' ? null : searchType.value,
    p_statuses: statuses,
    p_payment: searchPayment.value === 'all' ? null : searchPayment.value,
    p_keyword: searchKeyword.value || null,
    p_limit: PAGE_SIZE,
    p_offset: (currentPage - 1) * PAGE_SIZE
  });
  if (error) throw error;

  // 從逐張模式或舊網址帶來的頁碼可能超過組數（組數必然較少），退回第一頁而不是顯示空白。
  if ((groups || []).length === 0 && currentPage > 1) {
    currentPage = 1;
    return fetchGroupRows();
  }

  const ids = (groups || []).flatMap(g => g.member_ids);
  let members = [];
  if (ids.length > 0) {
    const { data, error: membersError } = await sb.from('order_search_view').select('*').in('id', ids);
    if (membersError) throw membersError;
    members = data || [];
  }
  const byId = new Map(members.map(o => [o.id, o]));

  // 兩次查詢之間單據可能剛被作廢或刪除，查不到的成員直接略過，不讓整頁失敗。
  const rows = (groups || [])
    .map(group => ({ group, members: group.member_ids.map(id => byId.get(id)).filter(Boolean) }))
    .filter(row => row.members.length > 0);

  return { rows, count: Number(groups?.[0]?.total_count) || 0 };
}

// 只在命中單筆時展開：q 是對 search_text 模糊比對，也會命中備註等欄位，
// 多筆全開會把使用者真正要看的那張單淹沒。
// 旗標用後即清，否則之後每次改搜尋條件都會再自己彈開一次。
// 合併顯示時命中的是整組，展開後即可看到目標那批。
function autoExpandSingleResult() {
  if (!pendingAutoExpand) return;
  pendingAutoExpand = false;

  if (currentRows.length !== 1) return;

  const row = document.querySelector('#orders-table .clickable-row');
  if (row) toggleRowDetail(row);
}

const TYPE_BADGES = {
  'purchase': '<span class="badge badge-blue">進貨</span>',
  'sale': '<span class="badge badge-green">出貨</span>',
  'adjust': '<span class="badge badge-orange">調整</span>',
  ...RETURN_TYPE_BADGES
};

// data-status 讓樣式與測試不必靠欄位位置定位（類型與狀態同格，索引不再對得上欄名）。
const STATUS_BADGES = {
  'draft': '<span class="badge badge-gray" data-status="draft">草稿</span>',
  'confirmed': '<span class="badge badge-green" data-status="confirmed">已確認</span>',
  'void': '<span class="badge badge-red" data-status="void">已作廢</span>'
};

const PAYMENT_LABELS = {
  'unpaid': '<span class="text-danger">未付款</span>',
  'partial': '<span class="text-warning">部分付款</span>',
  'paid': '<span class="text-success">已付款</span>'
};

const ACTION_BTN_STYLE = 'padding: 0.25rem 0.5rem; font-size: 0.8rem;';

// 退貨單沒有「收到錢」的概念，是被收款／付款勾選抵掉，所以用抵扣的說法。
const RETURN_PAYMENT_LABELS = {
  'unpaid': '<span class="text-danger">未抵扣</span>',
  'partial': '<span class="text-warning">部分抵扣</span>',
  'paid': '<span class="text-success">已抵扣</span>'
};

const isReturnType = (type) => type === 'sale_return' || type === 'purchase_return';

const hasPaymentStatus = (order) =>
  (order.type === 'sale' || order.type === 'purchase' || isReturnType(order.type)) && order.status === 'confirmed';

function paymentLabel(type, status, paidAmount) {
  const isReturn = isReturnType(type);
  const action = isReturn ? '抵' : (type === 'purchase' ? '付' : '收');
  const labels = isReturn ? RETURN_PAYMENT_LABELS : PAYMENT_LABELS;
  const label = labels[status] || labels['unpaid'];
  // 退貨單的沖帳金額是負數（正負號跟著單據金額走），顯示「已抵 $50」不顯示成「已抵 -$50」。
  const detail = status === 'partial'
    ? `<span class="text-muted" style="font-size: 0.8rem; display: block;">已${action} ${formatCurrency(Math.abs(Number(paidAmount || 0)))}</span>`
    : '';
  return label + detail;
}

// 付款狀態由收付款紀錄推導（order_payment_summary_view），不可直接編輯。
// 點擊導向收付款管理並帶 order_id，讓使用者直接看到／建立對應的收款或付款；
// 方向由收付款頁依單據類型自行判斷，這裡不必帶 dir。
function paymentLink(order) {
  const action = (order.type === 'purchase' || order.type === 'purchase_return') ? '付' : '收';
  return `
    <a href="payments.html?order_id=${encodeURIComponent(order.id)}" class="payment-link"
       title="查看此單據的${action}款紀錄">${paymentLabel(order.type, order.payment_status, order.paid_amount)}</a>`;
}

// 分批進出貨（patch-028）：接續單標原單號、原單標張數，點了篩出整組。
// 合併顯示時多半已收成一列，只有成員被狀態條件濾到剩一張時才會看到。
function batchLink(order) {
  let label = '';
  if (order.parent_order_id) label = `接續 ${order.group_root_no}`;
  else if (Number(order.group_size) > 1) label = `共 ${Number(order.group_size)} 批`;
  if (!label) return '';
  return `
    <a href="#" class="payment-link batch-link" data-root-no="${escapeHtml(order.group_root_no)}"
       style="font-size: 0.8rem;" title="篩出同一批的單據">${escapeHtml(label)}</a>`;
}

// 退貨單與原單互相連結：原單標「已退 N 張」、退貨單標「退自 ORD-xxx」，
// 點了以原單號篩出原單與它的所有退貨單（order_search_view 的 search_text 併入了原單號）。
function returnLink(order) {
  let label = '';
  let keyword = '';
  if (order.return_of_order_no) {
    label = `退自 ${order.return_of_order_no}`;
    keyword = order.return_of_order_no;
  } else if (Number(order.return_count) > 0) {
    label = `已退 ${Number(order.return_count)} 張`;
    keyword = order.order_no;
  }
  if (!label) return '';
  return `
    <a href="#" class="payment-link return-link" data-keyword="${escapeHtml(keyword)}"
       title="篩出原單與它的退貨單">${escapeHtml(label)}</a>`;
}

function orderActionButtons(order) {
  const id = escapeHtml(order.id);
  const buttons = [];
  if (order.status === 'draft' || order.status === 'confirmed') {
    buttons.push(`<button class="btn btn-outline btn-edit" data-id="${id}" style="${ACTION_BTN_STYLE}">編輯</button>`);
  }
  if (order.status === 'draft') {
    buttons.push(`<button class="btn btn-primary btn-confirm" data-id="${id}" style="${ACTION_BTN_STYLE}">確認</button>`);
  }
  if (canReturn(order)) {
    buttons.push(`<button class="btn btn-outline btn-return" data-id="${id}" style="${ACTION_BTN_STYLE}">退貨</button>`);
  }
  if (order.status !== 'void') {
    buttons.push(`<button class="btn btn-outline btn-void" data-id="${id}" style="${ACTION_BTN_STYLE}">作廢</button>`);
  }
  return buttons.join(' ');
}

function renderOrderRow(order) {
  return `
    <tr class="clickable-row" data-id="${escapeHtml(order.id)}">
      ${printSelection.checkboxCell(order.id, isPrintable(order))}
      <td class="nowrap-cell">${formatDate(order.order_date)}</td>
      <td>
        ${itemSummary(order.top_item_name, order.item_count)}
        <span class="text-muted" style="font-size: 0.8rem; display: block;">${escapeHtml(order.order_no)}</span>
        ${batchLink(order)}
        ${returnLink(order)}
      </td>
      <td><div class="cell-flex">${TYPE_BADGES[order.type]} ${STATUS_BADGES[order.status]}</div></td>
      <td>${escapeHtml(order.partner_name || '-')}</td>
      <td class="${negativeClass(order.total_amount)}" style="font-family: 'Roboto', sans-serif;">${formatCurrency(order.total_amount)}</td>
      <td>${hasPaymentStatus(order) ? paymentLink(order) : '-'}</td>
      <td><div class="cell-flex cell-actions">${orderActionButtons(order)}</div></td>
    </tr>
  `;
}

// 一組一列：同組必同往來對象（guard_order_parent），對象欄直接顯示供應商／客戶。
// 組列不放操作鈕：作廢、編輯、列印都是對單張單據，展開後在各批上操作。
// 付款狀態只顯示不連結：收付款頁的 order_id 只對應單張。
function renderGroupRow({ group, members }) {
  const root = members.find(o => o.id === group.group_root_id) || members[0];
  return `
    <tr class="clickable-row group-row" data-group-id="${escapeHtml(group.group_root_id)}">
      ${printSelection.checkboxCell(group.group_root_id, false)}
      <td class="nowrap-cell">${formatDate(group.order_date)}</td>
      <td>
        ${itemSummary(root.top_item_name, root.item_count)}
        <span class="text-muted" style="font-size: 0.8rem; display: block;">
          ${escapeHtml(group.group_root_no)} 等 ${members.length} 批
        </span>
      </td>
      <td><div class="cell-flex">${TYPE_BADGES[group.type]} <span class="badge badge-gray">${members.length} 批</span></div></td>
      <td>${escapeHtml(group.partner_name || '-')}</td>
      <td style="font-family: 'Roboto', sans-serif;">${formatCurrency(group.total_amount)}</td>
      <td>${group.payment_status ? paymentLabel(group.type, group.payment_status, group.paid_amount) : '-'}</td>
      <td><span class="text-muted" style="font-size: 0.8rem;">展開後操作各批</span></td>
    </tr>
  `;
}

function renderOrdersTable() {
  const tbody = document.querySelector('#orders-table tbody');
  if (currentRows.length === 0) {
    // 從收款頁的沖帳明細跳來卻撲空，多半是單號被改過或該單已不存在，
    // 只寫「找不到單據」會讓人以為連結壞了。
    const hint = pendingAutoExpand
      ? `<div class="text-muted" style="font-size: 0.85rem; margin-top: 0.5rem;">
           找不到單號 ${escapeHtml(searchKeyword.value)}，該單據可能已被刪除或單號已變更。
         </div>`
      : '';
    tbody.innerHTML = `<tr><td colspan="8" class="empty-state">找不到單據${hint}</td></tr>`;
    return;
  }

  tbody.innerHTML = currentRows
    .map(row => (row.members.length > 1 ? renderGroupRow(row) : renderOrderRow(row.members[0])))
    .join('');

  document.querySelectorAll('.clickable-row').forEach(row => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      if (e.target.closest('.col-pick')) return;
      if (e.target.closest('.payment-link')) return;
      toggleRowDetail(row);
    });
  });

  // 篩整組靠 search_text 併入的原單號（order_search_view），不另開查詢條件。
  document.querySelectorAll('.batch-link').forEach(link => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      filterByKeyword(link.getAttribute('data-root-no'));
    });
  });

  bindOrderActions(tbody);
}

// 列表與展開區塊共用：組展開後各批也有自己的編輯／確認／作廢／列印。
function bindOrderActions(container) {
  container.querySelectorAll('.btn-edit').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openEditOrder(btn.getAttribute('data-id'));
    });
  });

  container.querySelectorAll('.btn-confirm').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (confirm('確定要讓此草稿生效嗎？生效後將計入庫存。')) {
        await confirmOrder(btn.getAttribute('data-id'));
      }
    });
  });

  container.querySelectorAll('.btn-void').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (confirm('確定要作廢此單據嗎？庫存將會自動回沖。')) {
        await voidOrder(btn.getAttribute('data-id'));
      }
    });
  });

  container.querySelectorAll('.btn-print-shipping').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const order = ordersById.get(btn.getAttribute('data-id'));
      if (order) printOrderSlips([order]);
    });
  });

  container.querySelectorAll('.btn-return').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const order = ordersById.get(btn.getAttribute('data-id'));
      if (order) openReturnModal(order);
    });
  });

  container.querySelectorAll('.return-link').forEach(link => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      // 類型也要放開：原本篩「出貨」時，退貨單（另一種類型）會被濾掉，點了只看到原單。
      searchType.value = 'all';
      filterByKeyword(link.getAttribute('data-keyword'));
    });
  });
}

// 以單號關鍵字篩出相關單據。日期與付款狀態一併清掉：
// 分批到貨、退貨常跨月，原單又可能已付清，留著會把同一組的單濾掉。
function filterByKeyword(keyword) {
  searchKeyword.value = keyword;
  searchDateFrom.value = '';
  searchDateTo.value = '';
  searchPayment.value = 'all';
  currentPage = 1;
  loadOrders();
}

function toggleRowDetail(row) {
  if (row.classList.contains('group-row')) {
    const entry = currentRows.find(r => r.group?.group_root_id === row.getAttribute('data-group-id'));
    if (entry) toggleDetail(row, () => buildGroupDetail(entry.members));
  } else {
    const order = ordersById.get(row.getAttribute('data-id'));
    if (order) toggleDetail(row, () => buildOrderDetail(order));
  }
}

async function toggleDetail(rowElement, buildDetail) {
  const nextRow = rowElement.nextElementSibling;
  if (nextRow && nextRow.classList.contains('detail-row')) {
    nextRow.remove();
    rowElement.classList.remove('detail-open');
    return;
  }

  // 明細是非同步載入，連點時第二次會在插入前就進來，
  // 因此用同步標記判定展開狀態，避免重複插入 detail-row。
  if (rowElement.classList.contains('detail-open')) {
    rowElement.classList.remove('detail-open');
    return;
  }

  document.querySelectorAll('.detail-row').forEach(el => el.remove());
  document.querySelectorAll('.detail-open').forEach(el => el.classList.remove('detail-open'));
  rowElement.classList.add('detail-open');

  // 連點三下時，第一次與第三次的載入會同時在跑，兩者回來時列都是展開狀態，
  // 只看 detail-open 會插入兩列明細。以序號只讓最後一次請求插入。
  const request = ++detailRequest;

  try {
    const html = await buildDetail();
    if (request !== detailRequest || !rowElement.classList.contains('detail-open')) return;

    rowElement.insertAdjacentHTML('afterend', `
      <tr class="detail-row">
        <td colspan="8" style="padding: 1rem 2rem;">${html}</td>
      </tr>
    `);
    bindOrderActions(rowElement.nextElementSibling);
  } catch (error) {
    if (request !== detailRequest) return;
    rowElement.classList.remove('detail-open');
    showToast('載入明細失敗：' + toErrorMessage(error), 'error');
  }
}

async function loadItemsByOrder(orderIds) {
  const { data, error } = await sb
    .from('order_items')
    .select('*, products(name, sku, spec, unit)')
    .in('order_id', orderIds);
  if (error) throw error;
  return groupBy(data || [], 'order_id');
}

// 只印出貨單與銷貨退回單（給客戶簽收）；進貨單與進貨退出是供應商那邊的單據，不印。
const isPrintable = (order) =>
  (order.type === 'sale' || order.type === 'sale_return') && order.status !== 'void';

function printButton(order) {
  if (!isPrintable(order)) return '';
  const label = order.type === 'sale_return' ? '列印退貨單' : '列印出貨單';
  return `<button class="btn btn-outline btn-print-shipping" data-id="${escapeHtml(order.id)}" style="${ACTION_BTN_STYLE}">${label}</button>`;
}

function renderItemsTable(items) {
  return `
    <table class="detail-table">
      <thead>
        <tr>
          <th>商品</th>
          <th>數量</th>
          <th>單價</th>
          <th>折扣(%)</th>
          <th>小計</th>
        </tr>
      </thead>
      <tbody>
        ${items.map(item => `
          <tr>
            <td>${escapeHtml(item.products.name)} <span class="text-muted">(${escapeHtml(item.products.sku)})</span></td>
            <td>${Math.abs(item.qty)} ${escapeHtml(item.products.unit)}</td>
            <td>${formatCurrency(item.unit_price)}</td>
            <td>${item.discount}</td>
            <td>${formatCurrency(item.subtotal)}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;
}

async function buildOrderDetail(order) {
  const itemsByOrder = await loadItemsByOrder([order.id]);
  return `
    <div class="d-flex justify-between align-center mb-2">
      <h4 style="margin: 0;">單據明細</h4>
      ${printButton(order)}
    </div>
    ${renderItemsTable(itemsByOrder.get(order.id) || [])}
  `;
}

// 組展開：逐批列出，每批是獨立單據（各自的狀態、付款、操作與明細），
// 因為庫存與沖帳都以單張為單位，作廢 B 不能連帶作廢 A。
async function buildGroupDetail(members) {
  const itemsByOrder = await loadItemsByOrder(members.map(o => o.id));
  return members.map(order => `
    <div class="batch-block" data-id="${escapeHtml(order.id)}" style="margin-bottom: 1.25rem;">
      <div class="d-flex justify-between align-center mb-2" style="gap: 0.75rem; flex-wrap: wrap;">
        <div>
          <strong>${formatDate(order.order_date)}</strong>
          <span class="text-muted" style="margin: 0 0.5rem;">${escapeHtml(order.order_no)}</span>
          ${STATUS_BADGES[order.status]}
          ${order.parent_order_id ? '' : '<span class="badge badge-gray">原單</span>'}
          ${returnLink(order)}
        </div>
        <div class="d-flex align-center" style="gap: 0.75rem; flex-wrap: wrap;">
          <span style="font-family: 'Roboto', sans-serif;">${formatCurrency(order.total_amount)}</span>
          ${hasPaymentStatus(order) ? paymentLink(order) : ''}
          ${orderActionButtons(order)}
          ${printButton(order)}
        </div>
      </div>
      ${renderItemsTable(itemsByOrder.get(order.id) || [])}
    </div>
  `).join('');
}

// 明細與客戶資料一次撈齊再組版：多張一起印時逐張查詢會慢到列印對話框遲遲不出來。
// 回傳是否有開出列印，供勾選列印判斷要不要清除選取（見 ui.js 的 setupPrintSelection）。
async function printOrderSlips(orders) {
  const orderIds = orders.map(o => o.id);
  const partnerIds = [...new Set(orders.map(o => o.partner_id).filter(Boolean))];

  try {
    const noPartners = Promise.resolve({ data: [], error: null });
    const [itemsRes, partnersRes, balancesRes] = await Promise.all([
      sb.from('order_items').select('*, products(name, spec, unit)').in('order_id', orderIds),
      partnerIds.length > 0 ? sb.from('partners').select('*').in('id', partnerIds) : noPartners,
      partnerIds.length > 0 ? sb.from('partner_balance_view').select('id, balance').in('id', partnerIds) : noPartners
    ]);
    if (itemsRes.error) throw itemsRes.error;
    if (partnersRes.error) throw partnersRes.error;
    if (balancesRes.error) throw balancesRes.error;

    const itemsByOrder = groupBy(itemsRes.data || [], 'order_id');
    const partnersById = new Map((partnersRes.data || []).map(p => [p.id, p]));
    const balancesById = new Map((balancesRes.data || []).map(b => [b.id, b.balance]));

    // 出貨單與退貨單可以混選一起印，每張各用自己的格式。
    printSlips(orders.map(order =>
      slipHtml(order, itemsByOrder.get(order.id) || [], partnersById.get(order.partner_id), balancesById.get(order.partner_id),
        order.type === 'sale_return' ? 'return' : 'shipping')));
    return true;
  } catch (error) {
    console.error('Error loading data for print:', error);
    showToast('載入列印資料失敗：' + toErrorMessage(error), 'error');
    return false;
  }
}

// 出貨單與銷貨退回單共用同一份版面，只有下表的文字不同（SLIP_KINDS）。
// 出貨單輸出必須與拆出共用函式之前逐位元組相同（tests/orders-return.test.cjs 用黃金檔比對），
// 所以模板的空白與換行不可隨手整理；選用的區塊用「整段字串或空字串」插入，不留多餘的換行。
const SLIP_KINDS = {
  shipping: {
    title: '出貨單',
    dateLabel: '出貨日期',
    totalLabel: '明細合計',
    signLabel: '客戶簽收：'
  },
  return: {
    title: '銷貨退回單',
    dateLabel: '退貨日期',
    // 印正數：這張單是給客戶簽收的，印成負數客戶會誤會成要付錢
    totalLabel: '退貨合計',
    signLabel: '客戶簽收（確認退回品項）：'
  }
};

// 金額與明細合計取明細小計（含明細折扣、不含整單折讓與稅），與對帳單同口徑。
// 應收餘額則是列印當下的客戶累計餘額（partner_balance_view，含折讓與稅），不是開單當時的，
// 所以兩者本來就對不上，不要拿合計去推餘額。退貨單同理：餘額已扣掉這張退貨，補印舊單時是當下餘額。
function slipHtml(order, items, partner, balance, kind = 'shipping') {
  const k = SLIP_KINDS[kind];
  // order_items.subtotal 恆為正（生成欄位 abs(qty)），abs 只是防萬一，不要因此以為退貨明細會是負的
  const itemsTotal = round2(Math.abs(sum(items, 'subtotal')));
  const originalNo = kind === 'return' && order.return_of_order_no
    ? `
        <p><strong>原出貨單號：</strong>${escapeHtml(order.return_of_order_no)}</p>`
    : '';
  return `
    <div class="print-doc-header">
      <h1>藝境裝璜材料行</h1>
      <h2>${k.title}</h2>
    </div>
    <div class="print-info-box">
      <div>
        <p><strong>客戶編號：</strong>${escapeHtml(partner?.partner_no || '')}</p>
        <p><strong>客戶名稱：</strong>${escapeHtml(order.partner_name || '')}</p>
        <p><strong>統一編號：</strong>${escapeHtml(partner?.tax_id || '')}</p>
      </div>
      <div>
        <p><strong>單號：</strong>${escapeHtml(order.order_no)}</p>${originalNo}
        <p><strong>${k.dateLabel}：</strong>${formatDate(order.order_date)}</p>
        <p><strong>聯絡電話：</strong>${escapeHtml(partner?.phone || '')}</p>
      </div>
    </div>
    <table>
      <thead>
        <tr>
          <th>品名</th>
          <th>規格</th>
          <th>數量</th>
          <th>單位</th>
          <th>單價</th>
          <th>金額</th>
        </tr>
      </thead>
      <tbody>
        ${items.map(item => `
          <tr>
            <td>${escapeHtml(item.products.name)}</td>
            <td>${escapeHtml(item.products.spec || '')}</td>
            <td>${Math.abs(item.qty)}</td>
            <td>${escapeHtml(item.products.unit || '')}</td>
            <td>${formatAmount(item.unit_price)}</td>
            <td>${formatAmount(item.subtotal)}</td>
          </tr>
        `).join('')}
        <tr>
          <td colspan="5" style="text-align: right; font-weight: bold;">${k.totalLabel}</td>
          <td style="font-weight: bold;">${formatCurrency(itemsTotal)}</td>
        </tr>
        ${balance !== null && balance !== undefined ? `
        <tr>
          <td colspan="5" style="text-align: right; font-weight: bold;">應收餘額</td>
          <td style="font-weight: bold;">${formatCurrency(balance)}</td>
        </tr>` : ''}
      </tbody>
    </table>
    <div class="print-footer">
      <div>
        ${k.signLabel}<span class="signature-line"></span>
      </div>
    </div>
  `;
}

async function confirmOrder(orderId) {
  try {
    const { error } = await sb.rpc('confirm_order', { p_order_id: orderId });
    if (error) throw error;

    showToast('單據已確認生效', 'success');
    loadOrders();
  } catch (error) {
    showToast('確認失敗: ' + error.message, 'error');
  }
}

async function voidOrder(orderId) {
  try {
    const { error } = await sb.rpc('void_order', { p_order_id: orderId });
    if (error) throw error;
    
    showToast('單據已作廢', 'success');
    loadOrders();
  } catch (error) {
    showToast('作廢失敗: ' + error.message, 'error');
  }
}

function updatePagination() {
  renderPagination({ page: currentPage, total: totalCount, pageSize: PAGE_SIZE });
}

// --- Order Creation Modal Logic ---

function updatePartnerDropdown() {
  const type = document.getElementById('order-type').value;
  const select = document.getElementById('order-partner');
  
  let filtered = partnersCache;
  if (type === 'purchase' || type === 'purchase_return') filtered = partnersCache.filter(p => p.type === 'supplier');
  if (type === 'sale' || type === 'sale_return') filtered = partnersCache.filter(p => p.type === 'customer');
  
  select.innerHTML = '<option value="">請選擇...</option>' + 
    filtered.map(p => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`).join('');
}

const PARENT_HINT = '分批到貨時選擇原單，列表與付款時會歸為同一組';

// 回傳已跳脫的 HTML：itemSummary 本身就會跳脫品名。
function parentOptionHtml(o) {
  const voided = o.status === 'void' ? '（已作廢）' : '';
  return `${formatDate(o.order_date)} ${escapeHtml(o.order_no)}${voided}｜`
    + `${itemSummary(o.top_item_name, o.item_count)}｜${formatCurrency(o.total_amount)}`;
}

// 候選只列同類型、同對象、已確認的原單：接續單不能再被接續（兩層限制，見 guard_order_parent）。
// 規則以 DB trigger 為準，這裡只是不讓使用者選到注定會被擋的單。
// 切換往來對象時會連續觸發，用流水號丟棄過期的回應，免得選單被舊對象的結果蓋掉。
async function loadParentOptions(selectedId = '') {
  const group = document.getElementById('order-parent-group');
  const select = document.getElementById('order-parent');
  const type = document.getElementById('order-type').value;
  const partnerId = document.getElementById('order-partner').value;
  const request = ++parentOptionsRequest;

  group.hidden = type !== 'purchase' && type !== 'sale';
  select.innerHTML = '<option value="">（新的一批）</option>';
  select.value = '';
  if (group.hidden || !partnerId) return;

  try {
    const columns = 'id, order_no, order_date, status, top_item_name, item_count, total_amount';
    let query = sb.from('order_search_view')
      .select(columns)
      .eq('type', type)
      .eq('partner_id', partnerId)
      .eq('status', 'confirmed')
      .is('parent_order_id', null)
      .order('order_date', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(50);
    if (editingOrderId) query = query.neq('id', editingOrderId);

    const { data, error } = await query;
    if (error) throw error;
    if (request !== parentOptionsRequest) return;

    const options = data || [];
    // 編輯既有接續單時，原單可能已作廢或早於近 50 筆，仍要顯示出來，否則一存檔就被解除接續。
    if (selectedId && !options.some(o => o.id === selectedId)) {
      const { data: current, error: currentError } = await sb.from('order_search_view')
        .select(columns).eq('id', selectedId).maybeSingle();
      if (currentError) throw currentError;
      if (request !== parentOptionsRequest) return;
      if (current) options.unshift(current);
    }

    select.innerHTML += options
      .map(o => `<option value="${escapeHtml(o.id)}">${parentOptionHtml(o)}</option>`)
      .join('');
    select.value = selectedId || '';
  } catch (error) {
    console.error('Error loading parent orders:', error);
    showToast('載入可接續的單據失敗：' + toErrorMessage(error), 'error');
  }
}

// 已有接續單的原單不能再去接續別人（ORDER_HAS_CHILDREN），直接鎖住並說明原因。
function setParentLocked(order) {
  const locked = Boolean(order && !order.parent_order_id && Number(order.group_size) > 1);
  document.getElementById('order-parent').disabled = locked;
  document.getElementById('order-parent-hint').textContent = locked
    ? '此單已有接續單，是這組的原單，不能再接續其他單'
    : PARENT_HINT;
}

// 出貨單的單價一律帶商品售價，只供核對、不開放修改；小計與總計照常顯示，折扣、整單折讓與稅額維持隱藏。
function applyPriceMode() {
  const isSale = document.getElementById('order-type').value === 'sale';
  document.getElementById('order-modal').classList.toggle('hide-discounts', isSale);
  document.querySelectorAll('#order-lines .line-price').forEach(input => { input.readOnly = isSale; });
}

// 新增退貨單時不在這裡填明細，改成先選原單（見 return-source.js），選定後由退貨視窗接手。
// 編輯既有退貨單的備註仍走一般畫面，所以要排除編輯模式。
function applyReturnMode() {
  const picking = !editingOrderId && isReturnType(document.getElementById('order-type').value);
  document.getElementById('order-modal').classList.toggle('picking-return', picking);
  if (picking) resetReturnSource();
}

// extraProduct：編輯既有單據時，明細商品可能已停用而不在 productsCache，要補進選項才選得到。
function addLineItem(extraProduct = null) {
  const products = extraProduct ? [extraProduct, ...productsCache] : productsCache;
  const container = document.getElementById('order-lines');
  const rowId = Date.now().toString();
  
  const row = document.createElement('div');
  row.className = 'line-item-row';
  row.id = `line-${rowId}`;
  
  row.innerHTML = `
    <select class="form-control line-product" required>
      <option value="">選擇商品...</option>
      ${products.map(p => `<option value="${escapeHtml(p.id)}" data-cost="${escapeHtml(p.cost)}" data-price="${escapeHtml(p.price)}" data-stock="${escapeHtml(p.stock_qty)}" data-spec="${escapeHtml(p.spec || '')}" data-unit="${escapeHtml(p.unit || '')}">${escapeHtml(p.name)}${p.is_active ? '' : '（已停用）'} (庫存: ${escapeHtml(p.stock_qty)})</option>`).join('')}
    </select>
    <div class="line-spec-unit text-muted" style="font-size: 0.9rem; padding: 0.5rem;">-</div>
    <input type="number" class="form-control line-qty" min="0.01" step="0.01" value="1" required>
    <input type="number" class="form-control line-price" min="0" step="any" value="0" required>
    <input type="number" class="form-control line-discount discount-col" min="0" max="100" value="0">
    <div class="line-subtotal" style="padding: 0.5rem; font-weight: 500;">NT$ 0</div>
    <button type="button" class="btn btn-outline text-danger btn-remove-line" style="padding: 0.5rem;">✕</button>
  `;
  
  container.appendChild(row);
  
  // Attach events
  const productSelect = row.querySelector('.line-product');
  const qtyInput = row.querySelector('.line-qty');
  const priceInput = row.querySelector('.line-price');
  priceInput.readOnly = document.getElementById('order-type').value === 'sale';
  const discountInput = row.querySelector('.line-discount');
  
  productSelect.addEventListener('change', (e) => {
    const option = e.target.selectedOptions[0];
    if (!option?.value) {
      row.querySelector('.line-spec-unit').textContent = '-';
      return;
    }
    
    const spec = option.dataset.spec;
    const unit = option.dataset.unit;
    row.querySelector('.line-spec-unit').textContent = [spec, unit].filter(Boolean).join(' / ') || '-';
    
    const type = document.getElementById('order-type').value;
    priceInput.value = type === 'purchase' ? option.dataset.cost : option.dataset.price;
    calculateTotal();
  });
  
  [qtyInput, priceInput, discountInput].forEach(input => {
    input.addEventListener('input', calculateTotal);
  });
  
  row.querySelector('.btn-remove-line').addEventListener('click', () => {
    row.remove();
    calculateTotal();
  });
}

function calculateTotal() {
  let total = 0;
  document.querySelectorAll('.line-item-row:not(.line-item-header)').forEach(row => {
    const qty = parseFloat(row.querySelector('.line-qty').value) || 0;
    const price = parseFloat(row.querySelector('.line-price').value) || 0;
    const discount = parseFloat(row.querySelector('.line-discount').value) || 0;
    
    const subtotal = round2(qty * price * (1 - discount / 100));
    row.querySelector('.line-subtotal').textContent = formatCurrency(subtotal);
    total = round2(total + subtotal);
  });
  
  const orderDiscount = parseFloat(document.getElementById('order-discount').value) || 0;
  const orderTax = parseFloat(document.getElementById('order-tax').value) || 0;
  
  const finalTotal = round2(total - orderDiscount + orderTax);
  document.getElementById('order-total-display').textContent = formatCurrency(finalTotal);
}

function setOrderModalMode(mode) {
  const isCreate = mode === 'create';
  const isDraft = mode === 'draft';
  const isConfirmed = mode === 'confirmed';

  const titles = { create: '新增單據', draft: '編輯草稿', confirmed: '編輯單據' };
  document.getElementById('order-modal-title').textContent = titles[mode];

  // 類型鎖定：切換 purchase/sale 會翻轉既有明細的正負號語意，
  // 要改型別應作廢重開，而非就地修改。
  document.getElementById('order-type').disabled = !isCreate;

  // 調整單改由商品頁「快速庫存調整」建立（語意用「目標庫存」比「差額」更直覺、不易填錯）。
  // option 仍保留在 DOM：既有調整單編輯時要靠它正確顯示型別，saveOrder 的 adjust
  // 豁免（type !== 'adjust'）也依賴這個值。這裡只在「新增單據」時把它藏起來，不讓再開新調整單。
  const adjustOption = document.querySelector('#order-type option[value="adjust"]');
  if (adjustOption) adjustOption.hidden = isCreate;

  // 已確認單據只開放備註；改動明細或金額等同改寫已生效的庫存與帳務。
  const headerLocked = isConfirmed;
  ['order-date', 'order-partner', 'order-discount', 'order-tax'].forEach(id => {
    document.getElementById(id).disabled = headerLocked;
  });

  document.getElementById('btn-add-line').style.display = headerLocked ? 'none' : '';
  document.getElementById('order-lines').classList.toggle('lines-readonly', headerLocked);
  document.getElementById('confirmed-edit-hint').hidden = !isConfirmed;

  const btnSaveOrder = document.getElementById('btn-save-order');
  const btnSaveDraft = document.getElementById('btn-save-draft');

  // 用 display 而非 hidden 屬性：.btn 的 display 宣告會蓋過 [hidden]。
  btnSaveDraft.style.display = isConfirmed ? 'none' : '';
  btnSaveOrder.textContent = isCreate ? '建立單據' : (isDraft ? '儲存並確認' : '儲存');
  if (isDraft) btnSaveDraft.textContent = '儲存草稿';
  if (isCreate) btnSaveDraft.textContent = '存為草稿';
}

function setLineItemsReadonly(readonly) {
  document.querySelectorAll('#order-lines .line-item-row').forEach(row => {
    row.querySelectorAll('select, input').forEach(el => { el.disabled = readonly; });
    const removeBtn = row.querySelector('.btn-remove-line');
    if (removeBtn) removeBtn.style.display = readonly ? 'none' : '';
  });
}

async function openEditOrder(orderId) {
  const order = ordersById.get(orderId);
  if (!order) return;

  if (order.status === 'void') {
    showToast('已作廢的單據無法編輯', 'error');
    return;
  }

  try {
    const { data: items, error } = await sb
      .from('order_items')
      .select('*')
      .eq('order_id', orderId);
    if (error) throw error;

    const activeIds = new Set(productsCache.map(p => p.id));
    const missingIds = [...new Set(items.map(i => i.product_id))].filter(id => !activeIds.has(id));
    const missingProducts = new Map();
    if (missingIds.length > 0) {
      const { data: products, error: productsError } = await sb
        .from('stock_view').select('*').in('id', missingIds);
      if (productsError) throw productsError;
      products.forEach(p => missingProducts.set(p.id, p));
    }

    editingOrderId = orderId;
    editingOrderStatus = order.status;

    const form = document.getElementById('order-form');
    form.reset();
    document.getElementById('order-lines').innerHTML = '';

    document.getElementById('order-type').value = order.type;
    document.getElementById('order-date').value = order.order_date;
    document.getElementById('order-note').value = order.note || '';
    document.getElementById('order-discount').value = order.discount || 0;
    document.getElementById('order-tax').value = order.tax || 0;

    applyPriceMode();
    applyReturnMode();

    updatePartnerDropdown();
    document.getElementById('order-partner').value = order.partner_id || '';

    editingParentId = order.parent_order_id || null;
    await loadParentOptions(editingParentId || '');
    setParentLocked(order);

    items.forEach(item => {
      addLineItem(missingProducts.get(item.product_id));
      const row = document.getElementById('order-lines').lastElementChild;
      row.querySelector('.line-product').value = item.product_id;
      row.querySelector('.line-product').dispatchEvent(new Event('change'));
      row.querySelector('.line-qty').value = order.type === 'adjust' ? item.qty : Math.abs(item.qty);
      row.querySelector('.line-price').value = item.unit_price;
      row.querySelector('.line-discount').value = item.discount || 0;
    });

    if (items.length === 0) addLineItem();

    calculateTotal();
    setOrderModalMode(order.status === 'draft' ? 'draft' : 'confirmed');
    setLineItemsReadonly(order.status === 'confirmed');
    openModal('order-modal');
  } catch (error) {
    console.error('Error loading order for edit:', error);
    showToast('載入單據失敗：' + toErrorMessage(error), 'error');
  }
}

async function saveConfirmedOrderMeta() {
  const parentId = document.getElementById('order-parent').value || null;

  try {
    const { error } = await sb.rpc('update_order_meta', {
      p_order_id: editingOrderId,
      p_note: document.getElementById('order-note').value || ''
    });
    if (error) throw error;
  } catch (error) {
    console.error('Error updating note:', error);
    showToast('更新失敗：' + toErrorMessage(error), 'error');
    return;
  }

  // 接續另走 set_order_parent（update_order_meta 的 null 代表不改，表達不了解除）。
  // 兩支不在同一個交易，備註已存成功時要講清楚是哪一項沒存到，並留在視窗讓使用者改。
  if (parentId !== editingParentId) {
    const { error } = await sb.rpc('set_order_parent', {
      p_order_id: editingOrderId,
      p_parent_order_id: parentId
    });
    if (error) {
      console.error('Error updating parent order:', error);
      showToast('備註已更新，但接續單據未更新：' + toErrorMessage(error), 'error');
      loadOrders();
      return;
    }
  }

  showToast('單據已更新', 'success');
  closeModal('order-modal');
  editingOrderId = null;
  editingOrderStatus = null;
  editingParentId = null;
  loadOrders();
}

async function saveOrder(status = 'confirmed') {
  // 退貨單只能經 create_return_order 建立；按鈕已隱藏，這裡是防呆。
  if (!editingOrderId && isReturnType(document.getElementById('order-type').value)) return;

  // 已確認單據的表頭與明細欄位皆為 disabled，僅備註與接續單據可改，
  // 直接走 meta 更新以免誤用整張替換的 RPC。
  if (editingOrderId && editingOrderStatus === 'confirmed') {
    await saveConfirmedOrderMeta();
    return;
  }

  const form = document.getElementById('order-form');
  if (!form.checkValidity()) {
    form.reportValidity();
    return;
  }

  const type = document.getElementById('order-type').value;
  const partnerId = document.getElementById('order-partner').value;
  
  if (type !== 'adjust' && !partnerId) {
    showToast('請選擇往來對象', 'error');
    return;
  }

  const items = [];
  document.querySelectorAll('.line-item-row:not(.line-item-header)').forEach(row => {
    const productId = row.querySelector('.line-product').value;
    if (productId) {
      items.push({
        product_id: productId,
        // 不能用 parseInt：坪數 5.04 會被截成 5，畫面小計卻是照 5.04 算的。
        qty: round2(row.querySelector('.line-qty').value),
        unit_price: round2(row.querySelector('.line-price').value),
        discount: parseFloat(row.querySelector('.line-discount').value) || 0
      });
    }
  });

  if (items.length === 0) {
    showToast('請至少加入一項商品', 'error');
    return;
  }

  const common = {
    p_partner: partnerId || null,
    p_note: document.getElementById('order-note').value || null,
    p_items: items,
    p_order_date: document.getElementById('order-date').value,
    p_discount: parseFloat(document.getElementById('order-discount').value) || 0,
    p_tax: parseFloat(document.getElementById('order-tax').value) || 0,
    p_parent_order_id: document.getElementById('order-parent').value || null
  };

  try {
    if (editingOrderId) {
      const { error } = await sb.rpc('update_draft_order', {
        p_order_id: editingOrderId,
        ...common
      });
      if (error) throw error;

      if (status === 'confirmed') {
        const { error: confirmError } = await sb.rpc('confirm_order', { p_order_id: editingOrderId });
        if (confirmError) throw confirmError;
      }
      showToast(status === 'draft' ? '草稿已更新' : '單據已確認', 'success');
    } else {
      const { error } = await sb.rpc('create_order', {
        p_type: type,
        ...common,
        p_status: status
      });
      if (error) throw error;

      showToast(status === 'draft' ? '草稿已儲存' : '單據建立成功', 'success');
    }

    closeModal('order-modal');
    editingOrderId = null;
    editingOrderStatus = null;
    editingParentId = null;
    loadOrders();
    // Refresh products cache for updated stock
    loadProductsCache();
  } catch (error) {
    console.error('Error saving order:', error);
    showToast('儲存失敗：' + toErrorMessage(error), 'error');
  }
}

function setupEventListeners() {
  // Search filters
  const reloadDebounced = debounce(() => {
    currentPage = 1;
    loadOrders();
  }, 300);

  [searchDateFrom, searchDateTo, searchType, searchStatus, searchPayment, searchView].forEach(el => {
    el.addEventListener('change', () => { currentPage = 1; loadOrders(); });
  });
  
  searchKeyword.addEventListener('input', reloadDebounced);

  // Quick ranges
  document.querySelectorAll('.quick-ranges button').forEach(btn => {
    btn.addEventListener('click', (e) => {
      const { from, to } = dateRange(e.target.dataset.range);
      searchDateFrom.value = from;
      searchDateTo.value = to;
      currentPage = 1;
      loadOrders();
    });
  });

  // Pagination
  btnPrevPage.addEventListener('click', () => {
    if (currentPage > 1) {
      currentPage--;
      loadOrders();
    }
  });

  btnNextPage.addEventListener('click', () => {
    if (currentPage < totalPages(totalCount)) {
      currentPage++;
      loadOrders();
    }
  });

  // Modal
  document.getElementById('btn-add-order').addEventListener('click', () => {
    editingOrderId = null;
    editingOrderStatus = null;
    editingParentId = null;
    setOrderModalMode('create');
    document.getElementById('order-form').reset();
    document.getElementById('order-date').value = toDateInputValue(new Date());
    document.getElementById('order-lines').innerHTML = '';
    document.getElementById('order-total-display').textContent = 'NT$ 0';
    
    applyPriceMode();
    
    updatePartnerDropdown();
    applyReturnMode();
    loadParentOptions();
    setParentLocked(null);
    addLineItem();
    openModal('order-modal');
  });

  document.getElementById('order-type').addEventListener('change', (e) => {
    applyPriceMode();
    // 出貨單看不到折扣、整單折讓與稅額，先前填的值若留著，會默默算進總計並存檔。
    // 只在使用者切換類型時清除；放進 applyPriceMode 會連既有草稿存的值也清掉。
    if (e.target.value === 'sale') {
      document.querySelectorAll('#order-lines .line-discount, #order-discount, #order-tax')
        .forEach(input => { input.value = 0; });
      calculateTotal();
    }
    
    updatePartnerDropdown();
    applyReturnMode();
    loadParentOptions();
    // Update prices for existing lines
    document.querySelectorAll('.line-product').forEach(select => {
      select.dispatchEvent(new Event('change'));
    });
  });

  // 原單必須同對象（guard_order_parent），換對象後原本選的原單已不成立。
  document.getElementById('order-partner').addEventListener('change', () => {
    applyReturnMode();
    loadParentOptions();
  });

  document.getElementById('btn-add-line').addEventListener('click', () => addLineItem());
  
  ['order-discount', 'order-tax'].forEach(id => {
    document.getElementById(id).addEventListener('input', calculateTotal);
  });

  bindSubmitOnce('btn-save-order', () => saveOrder('confirmed'));
  bindSubmitOnce('btn-save-draft', () => saveOrder('draft'));
}

requireAuth(init);
