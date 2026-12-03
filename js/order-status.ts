// 「全部」需傳 null，讓 SQL 略過狀態條件；它不是單據本身的狀態。
export const toOrderStatusFilter = (status: string): string[] | null => {
  if (status === 'all') return null;
  if (status === 'active') return ['draft', 'confirmed'];
  return [status];
};
