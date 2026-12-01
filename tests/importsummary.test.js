import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeImports, summaryRows } from '../js/importsummary.js';

const products = [
  { id: 'cup', name: 'Cúp', group: 'Kỉ niệm', variants: [{ id: 'v', name: 'Vàng' }, { id: 'h', name: 'Hồng' }] },
  { id: 'khung', name: 'Khung ảnh', group: 'Kỉ niệm', variants: [] },
  { id: 'moc', name: 'Móc khoá', group: 'Móc khoá', variants: [] },
  { id: 'khac', name: 'Hàng lạ', variants: [] },
];
const packaging = [{ id: 'hop', name: 'Hộp' }, { id: 'bang', name: 'Băng keo', shared: true }];
const imp = (o) => ({ kind: 'product', variantId: '', extraFee: 0, status: 'received', ...o });
const imports = [
  imp({ itemId: 'cup', variantId: 'v', qty: 10, unitCost: 50000, extraFee: 20000, date: '2026-11-03', receivedDate: '2026-11-10' }),
  imp({ itemId: 'cup', variantId: 'h', qty: 5, unitCost: 50000, extraFee: 10000, date: '2026-11-03', receivedDate: '2026-11-10' }),
  imp({ itemId: 'khung', qty: 20, unitCost: 10000, date: '2026-11-20', status: 'ordered' }),
  imp({ itemId: 'moc', qty: 100, unitCost: 3000, date: '2026-10-28', receivedDate: '2026-11-02' }),
  imp({ itemId: 'khac', qty: 1, unitCost: 5000, date: '2026-11-04', receivedDate: '2026-11-04' }),
  imp({ kind: 'packaging', itemId: 'hop', qty: 50, unitCost: 2000, date: '2026-11-05', receivedDate: '2026-11-06' }),
  imp({ kind: 'packaging', itemId: 'bang', qty: 2, unitCost: 15000, extraFee: 5000, date: '2026-11-06', receivedDate: '2026-11-06' }),
  imp({ itemId: 'cup', variantId: 'v', qty: 99, unitCost: 1, date: '2026-12-01', receivedDate: '2026-12-01' }),
];

test('tháng 11 theo ngày đặt: chia sản phẩm theo danh mục, dụng cụ, vật tư dùng chung', () => {
  const s = summarizeImports({ imports, products, packaging, month: '2026-11', categoryOrder: ['Móc khoá', 'Kỉ niệm'] });
  assert.deepEqual(s.sections.map((x) => x.key), ['product', 'tool', 'shared']);
  const prod = s.sections[0];
  assert.deepEqual(prod.groups.map((g) => g.label), ['Kỉ niệm', 'Chưa có danh mục'], 'móc khoá đặt tháng 10 nên chưa vào');
  const cup = prod.groups[0].rows.find((r) => r.name === 'Cúp');
  assert.equal(cup.qty, 15); assert.equal(cup.goods, 750000); assert.equal(cup.fee, 30000); assert.equal(cup.amount, 780000);
  assert.equal(cup.unit, 52000);
  assert.deepEqual(cup.variants, [{ name: 'Vàng', qty: 10 }, { name: 'Hồng', qty: 5 }]);
  assert.equal(cup.received, 15); assert.equal(cup.ordered, 0);
  const khung = prod.groups[0].rows.find((r) => r.name === 'Khung ảnh');
  assert.equal(khung.ordered, 20); assert.equal(khung.received, 0);
  assert.equal(s.sections[1].total.amount, 100000);
  assert.equal(s.sections[2].total.amount, 35000);
  assert.equal(s.total.amount, 780000 + 200000 + 5000 + 100000 + 35000);
  assert.ok(Math.abs(s.sections.reduce((n, x) => n + x.share, 0) - 1) < 1e-9);
});
test('theo ngày nhận: chỉ phiếu đã nhận, tính vào tháng hàng về', () => {
  const s = summarizeImports({ imports, products, packaging, month: '2026-11', by: 'received', categoryOrder: ['Móc khoá', 'Kỉ niệm'] });
  const names = s.sections[0].groups.flatMap((g) => g.rows.map((r) => r.name));
  assert.ok(names.includes('Móc khoá'), 'đặt 28/10, nhận 2/11 → tháng 11');
  assert.ok(!names.includes('Khung ảnh'), 'chưa nhận nên chưa tính');
  assert.equal(s.sections[0].groups[0].label, 'Móc khoá', 'theo thứ tự danh mục của shop');
});
test('tháng không có phiếu: không có mục nào; xuất dòng cho bảng tính', () => {
  assert.deepEqual(summarizeImports({ imports, products, packaging, month: '2026-01' }).sections, []);
  const rows = summaryRows(summarizeImports({ imports, products, packaging, month: '2026-11' }));
  assert.equal(rows[0][0], 'Mục');
  assert.equal(rows.at(-1)[0], 'TỔNG CỘNG');
  assert.ok(rows.some((r) => r[2] === 'Cúp' && r[3] === 'Vàng ×10; Hồng ×5'));
});
