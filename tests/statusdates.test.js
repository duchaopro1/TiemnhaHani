import test from 'node:test';
import assert from 'node:assert/strict';
import { stampStatusDates } from '../js/calc.js';

const T = '2026-11-22';
test('sang Đang giao: ghi ngày bắt đầu giao', () => {
  const r = stampStatusDates({ id: 1, status: 'packed' }, { id: 1, status: 'shipping' }, T);
  assert.equal(r.shippedAt, T); assert.equal(r.doneAt, '');
});
test('sang Hoàn thành: ghi ngày hoàn thành, giữ ngày giao', () => {
  const r = stampStatusDates({ id: 1, status: 'shipping', shippedAt: '2026-11-20' }, { id: 1, status: 'done', shippedAt: '2026-11-20' }, T);
  assert.equal(r.shippedAt, '2026-11-20'); assert.equal(r.doneAt, T);
});
test('rời Hoàn thành: xoá ngày hoàn thành; lùi trước Đang giao: xoá ngày giao', () => {
  assert.equal(stampStatusDates({ status: 'done', doneAt: T }, { status: 'shipping', doneAt: T }, '2026-12-01').doneAt, '');
  const b = stampStatusDates({ status: 'shipping', shippedAt: T }, { status: 'packed', shippedAt: T }, T);
  assert.equal(b.shippedAt, '');
});
test('không đổi trạng thái: không đụng tới ngày; đơn mới không bị ghi ngày', () => {
  const n = { status: 'done' };
  assert.equal(stampStatusDates({ status: 'done' }, n, T), n);
  assert.equal(stampStatusDates(undefined, n, T), n);
});
test('ngày gõ tay trong lần lưu đó được giữ', () => {
  const r = stampStatusDates({ status: 'shipping', shippedAt: '2026-11-01' }, { status: 'done', shippedAt: '2026-11-03', doneAt: '2026-11-09' }, T);
  assert.equal(r.shippedAt, '2026-11-03'); assert.equal(r.doneAt, '2026-11-09');
});
test('huỷ / trả hàng giữ ngày giao', () => {
  const r = stampStatusDates({ status: 'shipping', shippedAt: T }, { status: 'returned', shippedAt: T }, '2026-12-01');
  assert.equal(r.shippedAt, T);
});

import { doneDay, completedRevenue } from '../js/calc.js';
test('doanh thu theo ngày hoàn thành; đơn cũ rơi về ngày tạo', () => {
  assert.equal(doneDay({ date: '2026-10-30', doneAt: '2026-11-02' }), '2026-11-02');
  assert.equal(doneDay({ date: '2026-10-30' }), '2026-10-30');
  assert.equal(typeof completedRevenue, 'function');
});

import { alignOrderDate } from '../js/calc.js';
test('đơn lên tháng trước, hoàn thành tháng sau: ngày lên đơn chuyển sang mùng 1 tháng hoàn thành, nhớ ngày gốc', () => {
  const o = { id: 'a', status: 'done', date: '2026-11-29', doneAt: '2026-12-02' };
  const r = alignOrderDate(o);
  assert.equal(r.date, '2026-12-01'); assert.equal(r.origDate, '2026-11-29');
  assert.equal(alignOrderDate(r), r, 'đã chỉnh rồi thì không đổi nữa');
  assert.equal(alignOrderDate({ ...r, doneAt: '2027-01-03' }).date, '2027-01-01');
  assert.equal(alignOrderDate({ ...r, doneAt: '2027-01-03' }).origDate, '2026-11-29', 'giữ ngày gốc đầu tiên');
});
test('cùng tháng, chưa hoàn thành, chưa có ngày hoàn thành, huỷ / trả hàng: không đổi', () => {
  for (const o of [{ status: 'done', date: '2026-11-05', doneAt: '2026-11-30' }, { status: 'packed', date: '2026-11-29', doneAt: '2026-12-02' },
    { status: 'done', date: '2026-11-29' }, { status: 'returned', date: '2026-11-29', doneAt: '2026-12-02' }, { status: 'cancelled', date: '2026-11-29', doneAt: '2026-12-02' }]) {
    assert.equal(alignOrderDate(o), o);
  }
});
