// Monthly summary of what was bought: products (by category), packaging tools, shared supplies. No DOM, testable in Node.
import { isReceived, importDate } from './calc.js';

const num = (v) => (Number.isFinite(+v) ? +v : 0);
const NONE = 'Chưa có danh mục';

/**
 * Everything bought in one month.
 *   by: 'order' = by the day the slip was written (ngày đặt), 'received' = by the day the goods arrived (only received slips)
 * Returns { month, by, total: { qty, goods, fee, amount, slips }, sections: [{ key, label, total, share, groups: [{ label, total, rows }] }] }
 * where a row = { id, kind, name, qty, goods, fee, amount, unit, received, ordered, variants: [{ name, qty }] }.
 * `amount` = goods + shipping / other fee of the slips, so it is what was really paid.
 */
export function summarizeImports({ imports, products, packaging, month, by = 'order', categoryOrder = [] }) {
  const productOf = new Map((products || []).map((p) => [p.id, p]));
  const toolOf = new Map((packaging || []).map((k) => [k.id, k]));
  const rowsBy = { product: new Map(), tool: new Map(), shared: new Map() };

  for (const imp of imports || []) {
    const when = by === 'received' ? (isReceived(imp) ? importDate(imp) : '') : imp.date;
    if (!when || String(when).slice(0, 7) !== month) continue;
    const isTool = imp.kind === 'packaging';
    const item = isTool ? toolOf.get(imp.itemId) : productOf.get(imp.itemId);
    const bucket = isTool ? (item?.shared ? 'shared' : 'tool') : 'product';
    const map = rowsBy[bucket];
    const row = map.get(imp.itemId) || {
      id: imp.itemId, kind: imp.kind, name: item?.name || '(đã xoá)', group: bucket === 'product' ? (item?.group || '').trim() || NONE : '',
      qty: 0, goods: 0, fee: 0, amount: 0, unit: 0, received: 0, ordered: 0, variants: new Map(),
    };
    const q = num(imp.qty), goods = q * num(imp.unitCost), fee = num(imp.extraFee);
    row.qty += q; row.goods += goods; row.fee += fee; row.amount += goods + fee;
    if (isReceived(imp)) row.received += q; else row.ordered += q;
    if (!isTool && imp.variantId) {
      const v = item?.variants?.find((x) => x.id === imp.variantId);
      const name = v?.name || '?';
      row.variants.set(name, (row.variants.get(name) || 0) + q);
    }
    map.set(imp.itemId, row);
  }

  const finish = (row) => ({ ...row, unit: row.qty ? row.amount / row.qty : 0, variants: [...row.variants].map(([name, qty]) => ({ name, qty })) });
  const sum = (rows) => rows.reduce((t, r) => ({ qty: t.qty + r.qty, goods: t.goods + r.goods, fee: t.fee + r.fee, amount: t.amount + r.amount }), { qty: 0, goods: 0, fee: 0, amount: 0 });
  const byAmount = (a, b) => b.amount - a.amount || a.name.localeCompare(b.name, 'vi');

  const sections = [];
  const productRows = [...rowsBy.product.values()].map(finish);
  if (productRows.length) {
    const order = (g) => { const i = categoryOrder.indexOf(g); return g === NONE ? 1e6 : i < 0 ? 1e5 : i; };
    const groups = [...new Set(productRows.map((r) => r.group))].sort((a, b) => order(a) - order(b) || a.localeCompare(b, 'vi'))
      .map((label) => { const rows = productRows.filter((r) => r.group === label).sort(byAmount); return { label, total: sum(rows), rows }; });
    sections.push({ key: 'product', label: 'A. Sản phẩm', total: sum(productRows), groups });
  }
  for (const [key, label] of [['tool', 'B. Dụng cụ đóng gói'], ['shared', 'C. Vật tư dùng chung (chi phí vận hành)']]) {
    const rows = [...rowsBy[key].values()].map(finish).sort(byAmount);
    if (rows.length) sections.push({ key, label, total: sum(rows), groups: [{ label: '', total: sum(rows), rows }] });
  }
  const total = sections.reduce((t, s) => ({ qty: t.qty + s.total.qty, goods: t.goods + s.total.goods, fee: t.fee + s.total.fee, amount: t.amount + s.total.amount }), { qty: 0, goods: 0, fee: 0, amount: 0 });
  total.slips = (imports || []).filter((imp) => {
    const when = by === 'received' ? (isReceived(imp) ? importDate(imp) : '') : imp.date;
    return when && String(when).slice(0, 7) === month;
  }).length;
  for (const s of sections) s.share = total.amount ? s.total.amount / total.amount : 0;
  return { month, by, total, sections };
}

/** The summary as spreadsheet rows (CSV): one line per item with its section and category. */
export function summaryRows(summary) {
  const rows = [['Mục', 'Danh mục', 'Tên', 'Phân loại đã nhập', 'Số lượng', 'Tiền hàng', 'Phí ship / khác', 'Thành tiền', 'Vốn / đơn vị', 'Đã nhận', 'Đang về']];
  for (const s of summary.sections) {
    for (const g of s.groups) {
      for (const r of g.rows) {
        rows.push([s.label, g.label, r.name, r.variants.map((v) => `${v.name} ×${v.qty}`).join('; '), r.qty, Math.round(r.goods), Math.round(r.fee), Math.round(r.amount), Math.round(r.unit), r.received, r.ordered]);
      }
    }
    rows.push([`Tổng ${s.label}`, '', '', '', s.total.qty, Math.round(s.total.goods), Math.round(s.total.fee), Math.round(s.total.amount), '', '', '']);
  }
  rows.push(['TỔNG CỘNG', '', '', '', summary.total.qty, Math.round(summary.total.goods), Math.round(summary.total.fee), Math.round(summary.total.amount), '', '', '']);
  return rows;
}
