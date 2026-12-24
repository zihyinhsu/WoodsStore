import { sb } from './supabase.js';

// 對帳單明細 view 同時含出貨與進貨（patch-034），查詢時必須依往來對象類型限定單據類型。
const LINE_TYPES = {
  customer: ['sale', 'sale_return'],
  supplier: ['purchase', 'purchase_return']
};

// 對帳單左欄彙總：期間內有單據或收付款的往來對象及其餘額。
// partnerType 為 'supplier' 時，currentSales／currentPaid 代表本期進貨與本期付款。
// 明細不在這裡撈——右欄改為切到該對象時才按需載入（見 fetchStatementLines），
// 避免區間拉大時把全部對象的明細一次灌進瀏覽器。
export async function fetchStatementSummary(partnerType, from, to) {
  const { data, error } = await sb.rpc('statement_summary', {
    p_from: from,
    p_to: to,
    p_partner_type: partnerType
  });
  if (error) throw error;

  return (data || []).map(row => ({
    partner: {
      id: row.id,
      partner_no: row.partner_no,
      name: row.name,
      tax_id: row.tax_id,
      phone: row.phone,
      address: row.address
    },
    // RPC 的 numeric 會以字串回傳，轉成數值供 round2／formatCurrency 與正負判斷使用。
    prevBalance: Number(row.prev_balance),
    prevPaid: Number(row.prev_paid),
    currentSales: Number(row.current_sales),
    currentPaid: Number(row.current_paid),
    totalBalance: Number(row.total_balance)
  }));
}

// 單一往來對象在期間內的單據明細。切到該對象的分頁時才載入。
// 直接查 view 即可：明細是一列一筆、不需聚合。排序與原本全撈時一致（日期、單號）。
// Supabase 單次回傳筆數有上限，超過會默默截斷、與彙總金額對不起來，所以用總筆數判斷並分批取完。
// 不用 range()：同一張單的多筆明細沒有唯一排序鍵，換頁時可能重複或遺漏。
// 改以單據為界，沒取完就捨棄最後一張（可能不完整），下一批從那張單重新取。
export async function fetchStatementLines(partnerType, partnerId, from, to) {
  const lines = [];
  let next = null;

  while (true) {
    let query = sb
      .from('statement_line_view')
      .select('*', { count: 'exact' })
      .eq('partner_id', partnerId)
      .in('type', LINE_TYPES[partnerType])
      .gte('order_date', from)
      .lte('order_date', to);
    if (next) {
      query = query.or(`order_date.gt.${next.order_date},`
        + `and(order_date.eq.${next.order_date},order_no.gte."${next.order_no}")`);
    }

    const { data, error, count } = await query
      .order('order_date', { ascending: true })
      .order('order_no', { ascending: true });
    if (error) throw error;
    if (data.length >= count) return lines.concat(data);

    next = data.at(-1);
    const complete = data.filter(line => line.order_no !== next?.order_no);
    // 一張單就超過上限時無法前進，寧可報錯也不要無限重查或漏列
    if (complete.length === 0) throw new Error('單據明細筆數超過查詢上限');
    lines.push(...complete);
  }
}
