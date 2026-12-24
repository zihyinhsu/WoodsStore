-- patch-034-supplier-statement
-- 對帳單加入進貨單：客戶（應收）與供應商（應付）各自一份，不混在同一張對帳單。
--
-- 動 SQL 前必須知道的事：
--   - statement_line_view 納入 purchase／purchase_return，以 type 區分。讀這支 view 的地方
--     都必須自己限定 type（或以 order_id 指定單據），否則應收應付會加在一起。
--   - statement_summary 加 p_partner_type（同 get_partner_balances，patch-027），預設 'customer'。
--     加參數必須先 drop 舊簽名，否則兩個重載並存，PostgREST 會無法判斷要呼叫哪一支。
--   - 回傳欄位名稱沿用（current_sales 在供應商時代表本期進貨）。
--   - 口徑不變：明細小計、不含整單折讓與稅。
--   - create or replace view 會清掉原本的 reloptions，正式庫的 view 可能帶 security_invoker，
--     所以先存下來、改完再設回去（同 patch-032）。
--
-- 對舊前端相容：舊前端只傳 p_from、p_to，會走預設值；請先跑這份 patch、再部署前端。
-- 整份在一個交易內，可重複執行。

begin;

create temp table _slv_options on commit drop as
select c.reloptions
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relname = 'statement_line_view';

create or replace view statement_line_view as
select
  o.partner_id,
  o.order_date,
  o.order_no,
  o.id as order_id,
  pr.name as product_name,
  pr.spec,
  (abs(oi.qty) * order_amount_sign(o.type)) as qty,
  pr.unit,
  oi.unit_price,
  (order_amount_sign(o.type) * oi.subtotal)::numeric(12,2) as subtotal,
  o.type
from orders o
join order_items oi on oi.order_id = o.id
join products pr    on pr.id = oi.product_id
where o.type in ('sale', 'sale_return', 'purchase', 'purchase_return')
  and o.status = 'confirmed';

do $$
declare
  v_options text[];
begin
  select reloptions into v_options from _slv_options;
  if v_options is not null then
    execute format('alter view public.statement_line_view set (%s)',
      array_to_string(v_options, ', '));
  end if;
end $$;

drop function if exists statement_summary(date, date);
create or replace function statement_summary(
  p_from date,
  p_to date,
  p_partner_type text default 'customer'
) returns table (
  id uuid,
  partner_no text,
  name text,
  tax_id text,
  phone text,
  address text,
  prev_balance numeric,
  prev_paid numeric,
  current_sales numeric,
  current_paid numeric,
  total_balance numeric
)
language sql
stable
security invoker
as $$
  with lines as (
    select partner_id, order_date, subtotal
    from statement_line_view
    where type = any (case when p_partner_type = 'supplier'
                           then array['purchase', 'purchase_return']
                           else array['sale', 'sale_return'] end)
  ),
  cur_sales as (
    select partner_id, sum(subtotal)::numeric(12,2) as amount
    from lines
    where order_date between p_from and p_to
    group by partner_id
  ),
  cur_paid as (
    select partner_id, sum(amount)::numeric(12,2) as amount
    from payments
    where payment_date between p_from and p_to
    group by partner_id
  ),
  prev_sales as (
    select partner_id, sum(subtotal)::numeric(12,2) as amount
    from lines
    where order_date < p_from
    group by partner_id
  ),
  prev_paid as (
    select partner_id, sum(amount)::numeric(12,2) as amount
    from payments
    where payment_date < p_from
    group by partner_id
  ),
  -- 期間內有單據或有收付款者才算「有對帳單」；期前有往來但本期無異動的不列入。
  active as (
    select partner_id from cur_sales
    union
    select partner_id from cur_paid
  )
  select
    p.id,
    p.partner_no,
    p.name,
    p.tax_id,
    p.phone,
    p.address,
    (coalesce(ps.amount, 0) - coalesce(pp.amount, 0))::numeric(12,2),
    coalesce(pp.amount, 0)::numeric(12,2),
    coalesce(cs.amount, 0)::numeric(12,2),
    coalesce(cp.amount, 0)::numeric(12,2),
    (coalesce(ps.amount, 0) - coalesce(pp.amount, 0)
       + coalesce(cs.amount, 0) - coalesce(cp.amount, 0))::numeric(12,2)
  from active a
  join partners p on p.id = a.partner_id
  left join cur_sales  cs on cs.partner_id = p.id
  left join cur_paid   cp on cp.partner_id = p.id
  left join prev_sales ps on ps.partner_id = p.id
  left join prev_paid  pp on pp.partner_id = p.id
  -- payments 收付款同表（patch-027），必須以往來對象類型分開，否則收款與付款會混列。
  where p.type = p_partner_type;
$$;

revoke execute on function statement_summary(date, date, text) from public, anon;
grant  execute on function statement_summary(date, date, text) to authenticated;

-- 讓 PostgREST 立即重讀 schema，否則前端在快取過期前呼叫新簽章會拿到 404。
notify pgrst, 'reload schema';

commit;
