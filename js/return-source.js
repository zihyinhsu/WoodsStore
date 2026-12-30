// 新增單據選「銷貨退回單／進貨退出單」時的原單選擇。
//
// 退貨單一定要對應一張原單（可退數量、單價上限與成本都取自原單那一列），所以這裡只負責
// 「依往來對象與商品找到原單」，選定後交給 order-return.js 的退貨視窗，檢查規則只留一份。
import { sb } from './supabase.js';
import { showToast, toErrorMessage } from './ui.js';
import { openReturnModal, sumReturnedQty } from './order-return.js';
import { formatCurrency, formatDate, escapeHtml, round2, debounce, toKeywordParam } from './utils.js';

const SOURCE_TYPES = { sale_return: 'sale', purchase_return: 'purchase' };
const MAX_ROWS = 50;

const el = (id) => document.getElementById(id);
const messageRow = (text) => `<tr><td colspan="6" class="empty-state">${escapeHtml(text)}</td></tr>`;

let getContext = () => ({});
let ordersById = new Map();
// 切換對象、打關鍵字會連續查詢，用流水號丟棄過期的回應，免得清單被舊條件的結果蓋掉。
let latestRequest = 0;

async function fetchSourceLines(sourceType, partnerId, keyword) {
  let query = sb.from('order_items')
    .select('id, qty, unit_price, discount, products!inner(name, sku, unit), '
      + 'orders!inner(id, order_no, order_date, type, status, discount, tax)')
    .eq('orders.type', sourceType)
    .eq('orders.status', 'confirmed')
    .eq('orders.partner_id', partnerId);

  if (keyword) {
    // 值要加引號：品名常含逗號、括號，不加會被 PostgREST 當成 or 條件的語法。
    const pattern = `"%${keyword.replace(/[\\"]/g, '\\$&')}%"`;
    query = query.or(`name.ilike.${pattern},sku.ilike.${pattern}`, { referencedTable: 'products' });
  }

  const { data: items, error } = await query
    .order('orders(order_date)', { ascending: false })
    .order('id')
    .limit(MAX_ROWS);
  if (error) throw error;
  if (items.length === 0) return [];

  const { data: returnedRows, error: returnedError } = await sb.from('order_items')
    .select('return_of_item_id, qty, orders!inner(status)')
    .in('return_of_item_id', items.map(i => i.id))
    .neq('orders.status', 'void');
  if (returnedError) throw returnedError;

  const returnedQty = sumReturnedQty(returnedRows);
  return items.map(item => ({
    item,
    returnable: Math.max(round2(Math.abs(item.qty) - (returnedQty.get(item.id) || 0)), 0)
  }));
}

function renderSourceRow({ item, returnable }) {
  const { orders: order, products: product } = item;
  const discountNote = Number(item.discount) > 0
    ? `<span class="text-muted" style="font-size: 0.8rem; display: block;">明細折扣 ${escapeHtml(item.discount)}%</span>`
    : '';
  // 已退完的仍列出來：直接消失的話，使用者會以為是系統找不到那張單。
  const action = returnable > 0
    ? `<button type="button" class="btn btn-outline btn-pick-source" data-order-id="${escapeHtml(order.id)}" style="padding: 0.25rem 0.5rem; font-size: 0.8rem;">選擇</button>`
    : '<span class="text-muted">已退完</span>';
  return `
    <tr>
      <td>${formatDate(order.order_date)}</td>
      <td>${escapeHtml(order.order_no)}</td>
      <td>${escapeHtml(product.name)} <span class="text-muted">(${escapeHtml(product.sku)})</span></td>
      <td>${formatCurrency(item.unit_price)}${discountNote}</td>
      <td>${returnable} ${escapeHtml(product.unit || '')}</td>
      <td>${action}</td>
    </tr>`;
}

async function loadSourceLines() {
  const request = ++latestRequest;
  const { type, partnerId } = getContext();
  const sourceType = SOURCE_TYPES[type];
  const tbody = el('return-source-lines').querySelector('tbody');

  ordersById = new Map();
  el('return-source-hint').textContent = '';
  if (!sourceType) return;
  if (!partnerId) {
    tbody.innerHTML = messageRow('請先選擇往來對象');
    return;
  }

  tbody.innerHTML = messageRow('載入中...');
  try {
    const lines = await fetchSourceLines(sourceType, partnerId, toKeywordParam(el('return-source-keyword').value));
    if (request !== latestRequest) return;

    ordersById = new Map(lines.map(({ item }) => [item.orders.id, item.orders]));
    tbody.innerHTML = lines.map(renderSourceRow).join('') || messageRow('找不到符合的單據明細');
    if (lines.length === MAX_ROWS) {
      el('return-source-hint').textContent = `只列出最近 ${MAX_ROWS} 筆，請輸入商品名稱或編號縮小範圍`;
    }
  } catch (error) {
    if (request !== latestRequest) return;
    console.error('Error loading return sources:', error);
    tbody.innerHTML = messageRow('載入失敗');
    showToast('載入可退單據失敗：' + toErrorMessage(error), 'error');
  }
}

// 類型或往來對象改變時呼叫；清掉關鍵字，免得沿用上一個對象的搜尋條件而誤以為沒有單據。
export function resetReturnSource() {
  el('return-source-keyword').value = '';
  return loadSourceLines();
}

// context 回傳目前表單的 { type, partnerId, partnerName }；onOpened 在退貨視窗成功開啟後呼叫。
export function setupReturnSource({ context, onOpened }) {
  getContext = context;
  el('return-source-keyword').addEventListener('input', debounce(loadSourceLines, 300));

  el('return-source-lines').addEventListener('click', async (e) => {
    const button = e.target.closest('.btn-pick-source');
    const order = button && ordersById.get(button.dataset.orderId);
    if (!order) return;

    button.disabled = true;
    const opened = await openReturnModal({ ...order, partner_name: getContext().partnerName });
    button.disabled = false;
    if (opened) onOpened();
  });
}
