import { store, initStore, firebaseEnabled, restoreBackup, uid } from './store.js';
import {
  PLATFORMS, STATUSES, INACTIVE_STATUSES, PACK_SLOTS, WRAP_SLOTS,
  costTable, lineCost, orderSummary, stockLevels, aggregate, variantKey, splitFee, countByStatus, OPEN_STATUSES, operatingCosts, adjustForCount, completedRevenue, doneDay, staleDoneOrders, resnapshotDone, isFifoProduct, stageQuantities, STAGE_KEYS, orderShortages, TRANSIT_STAGES, TRANSIT_BY_ORIGIN, originOf, withTransit, transitHistory, isCombo, comboParts, isPoolPart, poolKey, parsePick, tierPrice, DEFAULT_LABOR, SHIP_FLAT, shipModeOf, stockState, orderPayment, toCollect, isReceived, allocateShipping, findDuplicateOrders, codeFitsPlatform, nextOrderCode, fixedOrderCode, packLinks, alignOrderDate,
} from './calc.js';
import { rowsToOrders, listingKey, normalize, mergeShopeeStatus, parseCodes, reviewDelivery } from './shopee.js';
import { stable, normalizeOrder, getDraft, putDraft, deleteDraft, markDraftClosed, openDraftKeys } from './drafts.js';
import { describeError } from './errors.js';
import { buildCatalog, onShop, COMBO_LABEL, diffCatalog } from './catalog.js';
import { parseOrderMessage } from './shoporder.js';
import { parseChatOrder, safeLink, applyExtras, ORDER_TEMPLATE } from './chatorder.js';
import { summarizeImports, summaryRows } from './importsummary.js';
import { exportRange, quickRanges, ordersInRange, buildSheets, toCsv, isoLocal } from './export.js';

/* ================= helpers ================= */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => `${Math.round(+n || 0).toLocaleString('vi-VN')}đ`;
const num = (v) => (Number.isFinite(+v) ? +v : 0);
const today = () => isoLocal(new Date());
const fmtDate = (d) => (d ? d.split('-').reverse().join('/') : '');
const signCls = (n) => (n > 0 ? 'pos' : n < 0 ? 'neg' : '');
const byName = (a, b) => (a.name || '').localeCompare(b.name || '', 'vi');


function toast(msg, ms = 2600) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  document.body.append(el);
  setTimeout(() => el.remove(), ms);
}
const notify = (msg) => toast(msg, 5000);

/** Copy text to the clipboard; falls back to a hidden textarea where the clipboard API is blocked. */
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const t = document.createElement('textarea');
    t.value = text;
    t.style.cssText = 'position:fixed;opacity:0';
    document.body.append(t);
    t.select();
    try { document.execCommand('copy'); } catch { /* nothing else to try */ }
    t.remove();
  }
  toast(`Đã sao chép ${text}`);
}

/** In-page yes/no dialog (browser confirm() is blocked inside Claude artifacts). */
function ask(message, okLabel = 'Xoá') {
  return new Promise((resolve) => {
    const d = document.createElement('dialog');
    d.className = 'confirm';
    d.innerHTML = `<div class="modal-body"><p></p></div>
      <div class="modal-foot"><button class="btn ghost" value="no">Huỷ</button><button class="btn danger" value="yes"></button></div>`;
    $('p', d).textContent = message;
    $('[value=yes]', d).textContent = okLabel;
    d.addEventListener('click', (e) => { if (e.target.value) d.close(e.target.value); });
    d.addEventListener('close', () => { resolve(d.returnValue === 'yes'); d.remove(); });
    document.body.append(d);
    d.showModal();
  });
}

/** In-page dialog with several buttons; resolves to the chosen value, or null when dismissed (Esc). */
function choose(message, choices) {
  return new Promise((resolve) => {
    const d = document.createElement('dialog');
    d.className = 'confirm';
    d.innerHTML = '<div class="modal-body"><p></p></div><div class="modal-foot" style="flex-wrap:wrap"></div>';
    $('p', d).textContent = message;
    for (const c of choices) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = c.cls || 'btn ghost';
      b.value = c.value;
      b.textContent = c.label;
      $('.modal-foot', d).append(b);
    }
    d.addEventListener('click', (e) => { if (e.target.value) d.close(e.target.value); });
    d.addEventListener('close', () => { resolve(d.returnValue || null); d.remove(); });
    document.body.append(d);
    d.showModal();
  });
}

const MODES = {
  firebase: { dot: '', label: () => store.user?.email || 'Online', title: 'Dữ liệu đồng bộ qua Firebase' },
  artifact: { dot: '', label: () => 'Dùng chung', title: 'Dữ liệu lưu online, dùng chung với những người được chia sẻ trang' },
  local: { dot: 'local', label: () => 'Chỉ máy này', title: 'Dữ liệu chỉ lưu trong trình duyệt này' },
};

/* ================= derived state ================= */
let S, costs, stock, settings, shortages = { short: [], ready: [] };
function derive() {
  S = store.state;
  S.products.sort(byName);
  S.packaging.sort(byName);
  S.presets.sort(byName);
  costs = costTable(S);
  stock = stockLevels(S);
  shortages = orderShortages(S);
  settings = { id: 'settings', shopeeMap: {}, lowStock: 5, laborPerOrder: DEFAULT_LABOR, categories: [], ...(store.get('meta', 'settings') || {}) };
}
const product = (id) => store.get('products', id);
const pack = (id) => store.get('packaging', id);
const variantOf = (pid, vid) => (vid ? product(pid)?.variants?.find((v) => v.id === vid) : undefined);
const hasVariants = (p) => Boolean(p?.variants?.length);
/** "Cúp · Đỏ", or just the product name when there is no variant. */
const itemLabel = (pid, vid, fallback = '') => {
  const p = product(pid);
  if (!p) return fallback;
  const v = variantOf(pid, vid);
  return v ? `${p.name} · ${v.name}` : p.name;
};
const vStock = (pid, vid) => num(stock.variants[variantKey(pid, vid)]);
/** Save some settings on top of the newest saved copy (not the copy drawn on screen), so two quick changes never overwrite each other. */
const patchSettings = (patch) => store.upsert('meta', { ...(store.get('meta', 'settings') || settings), ...patch });
/** The flat shipping fee set in the settings (a missing or invalid figure falls back to the default). */
/** Tax Shopee withholds, as a fraction of the price (default 1,5%: 1% VAT + 0,5% personal income tax). */
/** PiShip service fee: 2.700đ on Shopee orders made from 1/11 to 24/11/2026; orders made after 24/11 get none (PiShip was cancelled). The dates can be changed or emptied in Cài đặt. */
const pishipFee = () => (Number.isFinite(settings.pishipFee) && settings.pishipFee >= 0 ? settings.pishipFee : 2700);
const pishipFrom = () => (settings.pishipFrom === undefined ? '2026-11-01' : settings.pishipFrom);
const pishipTo = () => (settings.pishipTo === undefined ? '2026-11-24' : settings.pishipTo);
const taxRate = () => (Number.isFinite(settings.taxRatePct) && settings.taxRatePct >= 0 ? settings.taxRatePct : 1.5) / 100;
const shipFlat = () => (Number.isFinite(settings.shipFlat) && settings.shipFlat >= 0 ? settings.shipFlat : SHIP_FLAT);
const lowOf = (item) => num(item?.lowStock ?? settings.lowStock);
/** "Đã hết" when there is none left, "Sắp hết" while at or under the warning level, nothing otherwise. */
const stockBadge = (n, low) => {
  const st = stockState(n, low);
  return st === 'out' ? '<span class="chip out">Đã hết</span>' : st === 'low' ? '<span class="chip warn">Sắp hết</span>' : '';
};
/** Images are stored as "asset:<id>" (artifact asset store) or as a data: URL. */
const imgSrc = (ref) => (!ref ? '' : ref.startsWith('asset:') ? '/_blob/' + ref.slice(6) : ref);
const thumb = (ref, name, cls = '') =>
  ref
    ? `<img class="thumb ${cls}" src="${esc(imgSrc(ref))}" alt="" loading="lazy">`
    : `<span class="thumb ph ${cls}" aria-hidden="true">${esc((name || '?').trim().charAt(0).toUpperCase() || '?')}</span>`;
const presetCost = (preset) => PACK_SLOTS.reduce((s, k) => s + (preset?.[k] && !costs.shared[preset[k]] ? num(costs.packaging[preset[k]]) : 0), 0);
/** Packaging that can go into an order: everything except shared supplies (tape, staples…). */
const orderPackaging = () => S.packaging.filter((k) => !k.shared);

/* ---- product categories (danh mục): a product has one `group`; combos form their own category ---- */
const CAT_COMBO = '__combo', CAT_NONE = '__none';
/** The category key of a product: its group name, "__combo" for a combo, "__none" when it has none. */
const catKey = (p) => (isCombo(p) ? CAT_COMBO : (p?.group || '').trim() || CAT_NONE);
/** The shop's categories in its own order, then any group name found on products but not listed yet. */
const categoryList = () => {
  const out = [...(settings.categories || [])];
  for (const p of S.products) {
    const g = isCombo(p) ? '' : (p.group || '').trim();
    if (g && !out.includes(g)) out.push(g);
  }
  return out;
};
/**
 * A category can be marked "hết bán" (no longer sold): its products stay on the products page but are left out
 * when an order is made. Until the shop picks which categories those are, one named "Hết bán" counts as such.
 */
const isEndedCat = (name) => (settings.endedCategories ? settings.endedCategories.includes(name) : normalize(name) === 'het ban');
const isEndedProduct = (p) => !isCombo(p) && !!(p?.group || '').trim() && isEndedCat(p.group.trim());
const catLabel = (k) => (k === CAT_COMBO ? 'Combo' : k === CAT_NONE ? 'Chưa phân danh mục' : k);
/** Every category key in use, in display order: named ones, then products with none, then combos. */
const categoryKeys = () => [...categoryList(), ...(S.products.some((p) => catKey(p) === CAT_NONE) ? [CAT_NONE] : []), ...(S.products.some(isCombo) ? [CAT_COMBO] : [])];
/**
 * <option>s of products. With categories the products are grouped under them (optgroup), so a long list reads
 * as "móc khóa → in ảnh, chữ cái, ngôi sao". Without any category it stays a flat list.
 */
function productOptionsHtml(list, selected, empty) {
  const opt = (arr) => arr.map((q) => `<option value="${esc(q.id)}" ${q.id === selected ? 'selected' : ''}>${esc(q.name)}</option>`).join('');
  const head = empty === undefined ? '' : `<option value="">${empty}</option>`;
  if (!categoryList().length) return head + opt(list);
  const groups = categoryKeys().map((k) => [k, list.filter((q) => catKey(q) === k)]).filter(([, arr]) => arr.length);
  return head + groups.map(([k, arr]) => `<optgroup label="${esc(catLabel(k))}">${opt(arr)}</optgroup>`).join('');
}
/**
 * Every packaging tool belongs to the shop's own lists: tools for packing a product (one line of an order) and
 * tools for packing the whole order (outer box or bag). A tool without a choice is in both. A list always
 * keeps the tool an order already uses, so an old order never shows an empty choice.
 */
const USES = { product: 'forProduct', order: 'forOrder' };
const inUse = (k, use) => k[USES[use]] !== false;
const toolsFor = (use, current = '') => orderPackaging().filter((k) => inUse(k, use) || k.id === current);

/* ================= routing ================= */
const TABS = {
  dashboard: 'Tổng quan',
  orders: 'Đơn hàng',
  revenue: 'Doanh thu',
  imports: 'Nhập hàng',
  products: 'Sản phẩm',
  packaging: 'Đóng gói',
  webshop: 'Cửa hàng web',
  settings: 'Cài đặt',
};
const ui = {
  period: 'month', // 'month' (the month in dashMonth) or 'all'
  dashMonth: isoLocal(new Date()).slice(0, 7),
  orders: { q: '', platform: '', status: '', month: '', from: '', to: '', sel: new Set() }, // sel: ticked order ids (bulk status change)
  imports: { q: '', kind: '', status: '', open: {} },
  products: { q: '' },
  stages: {}, // product id -> its variants are shown
  stagesAll: false, // also list products with nothing left to do
  export: null, // last choices in the export dialog, kept for the visit
};
const currentTab = () => (TABS[location.hash.slice(1)] ? location.hash.slice(1) : 'dashboard');

function render() {
  derive();
  const tab = currentTab();
  const pages = { dashboard: pageDashboard, orders: pageOrders, revenue: pageRevenue, imports: pageImports, products: pageProducts, packaging: pagePackaging, webshop: pageWebshop, settings: pageSettings };
  const focused = document.activeElement?.id;
  $('#app').innerHTML = `
    <header class="topbar">
      <span class="logo">hani</span>
      <span class="tag">món quà nho nhỏ, kỉ niệm "to đùng"</span>
      <nav class="tabs">
        ${Object.entries(TABS).map(([k, v]) => `<button class="tab ${k === tab ? 'active' : ''}" data-tab="${k}">${v}${k === 'orders' && webInbox().length ? ` <span class="tab-n" title="Đơn mới từ cửa hàng web">${webInbox().length}</span>` : ''}</button>`).join('')}
      </nav>
      <span class="sync" title="${MODES[store.mode].title}">
        <i class="dot ${MODES[store.mode].dot}"></i>${esc(MODES[store.mode].label())}
      </span>
      <button type="button" class="sync-state" id="sync-state" data-action="sync-info" hidden></button>
      <button type="button" class="live-btn" id="live-btn" data-action="refresh-now" hidden></button>
      ${shortages.short.length ? `<button type="button" class="short-btn" data-action="show-short" title="Xem các đơn đang thiếu hàng">⚠ ${shortages.short.length} đơn thiếu hàng</button>` : ''}
    </header>
    <main class="${tab === 'orders' ? 'wide' : ''}">${pages[tab]()}</main>`;
  updateSyncBadge({ pending: store.pending, error: store.lastError });
  updateLiveBadge(store.liveInfo());
  fitRevenueTable();
  checkShortages();
  if (focused && $('#' + focused)) {
    const el = $('#' + focused);
    el.focus();
    if (el.setSelectionRange && ['search', 'text', 'tel', 'url', 'password', 'textarea'].includes(el.type)) { try { el.setSelectionRange(el.value.length, el.value.length); } catch { /* not a text box */ } }
  }
}

/** The revenue table gets exactly the screen height left below it, so it scrolls inside its own box. */
function fitRevenueTable() {
  const box = $('.rev-wrap');
  if (box) {
    const top = box.getBoundingClientRect().top + window.scrollY;
    box.style.maxHeight = `${Math.max(240, window.innerHeight - top - 84)}px`;
  }
  // The orders table: only when it is wider than the window does it get its own box, as tall as the screen
  // leaves, so the sideways scroll bar is in view. Wide enough: no box, the page scrolls as before.
  const ord = $('.ord-wrap');
  if (ord) {
    ord.style.maxHeight = '';
    if (ord.scrollWidth > ord.clientWidth + 6) { // a couple of pixels of rounding are not an overflow
      const top = ord.getBoundingClientRect().top + window.scrollY;
      ord.style.maxHeight = `${Math.max(320, window.innerHeight - top - 24)}px`;
    }
  }
}
window.addEventListener('resize', fitRevenueTable);

/**
 * Quick entry of an order: choose a product that has variants and type a quantity next to each variant.
 * `onAdd({ product, rows: [{ variantId, qty }] })` gets the variants with a quantity.
 */
function openQuickAdd(onAdd) {
  const prods = S.products.filter((p) => !isCombo(p) && hasVariants(p) && !isEndedProduct(p));
  if (!prods.length) return notify('Chưa có sản phẩm nào có nhiều loại (màu, chữ…).');
  let pid = ui.quickProduct && prods.some((p) => p.id === ui.quickProduct) ? ui.quickProduct : prods[0].id;
  const qty = {}; // variantId -> quantity typed
  const d = document.createElement('dialog');
  d.className = 'confirm quick-dialog';
  const draw = () => {
    const p = product(pid);
    d.innerHTML = `<div class="modal-body">
      <h3 style="margin:0 0 8px">⚡ Nhập nhanh nhiều loại</h3>
      <label class="field">Sản phẩm<select id="qk-product">${productOptionsHtml(prods, pid)}</select></label>
      <div class="quick-grid" role="group" aria-label="Số lượng từng loại">${p.variants.map((v) => {
        const have = vStock(p.id, v.id);
        return `<label class="quick-row ${num(qty[v.id]) > 0 ? 'on' : ''}" data-v="${esc(v.id)}">
          ${thumb(v.image || p.image, v.name, 'sm')}
          <span class="quick-name"><b>${esc(v.name)}</b><span class="small ${have <= 0 ? 'neg' : 'muted'}">${have <= 0 ? 'hết hàng' : `còn ${have}`}</span></span>
          <input type="number" min="0" step="1" inputmode="numeric" data-q="${esc(v.id)}" value="${num(qty[v.id]) || ''}" placeholder="0" aria-label="Số lượng ${esc(v.name)}">
        </label>`;
      }).join('')}</div>
      <div class="quick-sum small" id="qk-sum"></div>
      <p class="small muted" style="margin:6px 0 0">Mỗi loại thành một dòng và tự lấy bộ đóng gói mặc định của sản phẩm (sửa từng dòng được). Hộp hoặc túi chung cả đơn thì dùng "Đóng gói cả đơn".</p>
    </div>
    <div class="modal-foot"><button class="btn ghost" value="close">Huỷ</button><button class="btn ghost" value="clear" id="qk-clear">Xoá hết số</button><button class="btn" value="add" id="qk-add">Thêm vào đơn</button></div>`;
    sum();
  };
  const sum = () => {
    const p = product(pid);
    const rows = p.variants.filter((v) => num(qty[v.id]) > 0);
    const total = rows.reduce((n, v) => n + num(qty[v.id]), 0);
    const over = rows.filter((v) => num(qty[v.id]) > vStock(p.id, v.id));
    $('#qk-sum', d).innerHTML = rows.length
      ? `<b>${total}</b> cái · <b>${rows.length}</b> loại${(p.tiers || []).length ? ` · giá ${money(tierPrice(p, total, num(p.salePrice)))}/cái (giá theo số lượng)` : ''}${over.length ? ` · <span class="neg">vượt tồn: ${over.map((v) => esc(v.name)).join(', ')}</span>` : ''}`
      : '<span class="muted">Nhập số lượng ở các loại cần.</span>';
    $('#qk-add', d).disabled = !rows.length;
  };
  d.addEventListener('input', (e) => {
    if (e.target.dataset.q === undefined) return;
    qty[e.target.dataset.q] = e.target.value === '' ? 0 : Math.max(0, Math.round(num(e.target.value)));
    e.target.closest('.quick-row').classList.toggle('on', qty[e.target.dataset.q] > 0);
    sum();
  });
  d.addEventListener('change', (e) => {
    if (e.target.id !== 'qk-product') return;
    pid = e.target.value;
    ui.quickProduct = pid;
    for (const k of Object.keys(qty)) delete qty[k];
    draw();
    $('.quick-row input', d)?.focus();
  });
  d.addEventListener('keydown', (e) => {
    // Enter moves down the list, like filling a table
    if (e.key !== 'Enter' || e.target.dataset?.q === undefined) return;
    e.preventDefault();
    const inputs = $$('.quick-row input', d);
    const next = inputs[inputs.indexOf(e.target) + 1];
    if (next) next.focus(); else $('#qk-add', d).focus();
  });
  d.addEventListener('click', (e) => {
    const v = e.target.closest('button')?.value;
    if (v === 'clear') { for (const k of Object.keys(qty)) delete qty[k]; draw(); return; }
    if (v) d.close(v);
  });
  d.addEventListener('close', () => {
    if (d.returnValue === 'add') {
      const p = product(pid);
      const rows = p.variants.filter((x) => num(qty[x.id]) > 0).map((x) => ({ variantId: x.id, qty: num(qty[x.id]) }));
      if (rows.length) onAdd({ product: p, rows });
    }
    d.remove();
  });
  document.body.append(d);
  draw();
  d.showModal();
  $('.quick-row input', d)?.focus();
}

/* ================= missing goods alert ================= */
/** What a shortage line is short of: a product (variant), or one of a pool of products. */
const shortLabel = (l) => (l.pool ? `Một trong: ${l.pool.map((id) => product(id)?.name || '?').join(' / ')}` : itemLabel(l.productId, l.variantId));

let shortReady = false; // only after the data has arrived, or every order would look short
let shownShort = new Set(); // shortages already announced; a new or returning one is announced again

function showShortDialog() {
  const { short, ready } = shortages;
  if (!short.length) return;
  const d = document.createElement('dialog');
  d.className = 'confirm short-dialog';
  d.innerHTML = `<div class="modal-body">
    <h3 style="margin:0 0 6px">⚠ ${short.length} đơn đang thiếu sản phẩm</h3>
    <p class="small muted" style="margin:0 0 10px">Đơn tạo trước được ưu tiên hàng trước. Đơn thiếu vẫn được giữ, hàng còn lại dùng cho các đơn đủ.</p>
    <div class="short-list">${short.map((x) => `<div class="short-order">
      <div><b>${esc(x.order.code || 'Đơn')}</b> · ${esc(x.order.customer || '')} <span class="muted small">· ${fmtDate(x.order.date)} · ${esc(STATUSES[x.order.status])}</span></div>
      <ul>${x.lines.map((l) => `<li><b>${esc(shortLabel(l))}</b>: cần ${l.need}, kho có ${l.have}, <span class="neg">thiếu ${l.short}</span>${l.incoming ? ` <span class="muted small">(đang về +${l.incoming})</span>` : ''}</li>`).join('')}</ul>
    </div>`).join('')}</div>
    ${ready.length ? `<p class="small" style="margin:10px 0 0">✅ <b>${ready.length}</b> đơn đang chờ đã đủ hàng, có thể làm trước.</p>` : ''}
  </div>
  <div class="modal-foot"><button class="btn ghost" value="close">Đóng</button><button class="btn" value="orders">Xem đơn hàng</button></div>`;
  d.addEventListener('click', (e) => { if (e.target.value) d.close(e.target.value); });
  d.addEventListener('close', () => { if (d.returnValue === 'orders') location.hash = 'orders'; d.remove(); });
  document.body.append(d);
  d.showModal();
}

/** Announce shortages that are new since the last time; waits while another dialog is open. */
function checkShortages() {
  if (!shortReady) return;
  const now = new Set(shortages.short.flatMap((x) => x.lines.map((l) => `${x.order.id}|${l.productId}|${l.variantId}|${(l.pool || []).join(',')}|${l.short}`)));
  shownShort = new Set([...shownShort].filter((k) => now.has(k))); // one that cleared and comes back is news again
  const fresh = [...now].filter((k) => !shownShort.has(k));
  if (!fresh.length || document.querySelector('dialog[open]')) return;
  fresh.forEach((k) => shownShort.add(k));
  showShortDialog();
}

/* ================= save status ================= */
let syncTimer = null;
let wasPending = false;
let doneUntil = 0; // "Đã lưu ✓" stays for a moment, even though the header is redrawn right after a save
function updateSyncBadge({ pending, error }) {
  const el = $('#sync-state');
  clearTimeout(syncTimer);
  let state = 'idle';
  if (pending > 0) {
    wasPending = true;
    state = 'saving';
  } else if (error) {
    wasPending = false;
    state = 'error';
  } else {
    if (wasPending) { wasPending = false; doneUntil = Date.now() + 2500; }
    if (Date.now() < doneUntil) state = 'done';
  }
  if (state === 'done') syncTimer = setTimeout(() => updateSyncBadge({ pending: store.pending, error: store.lastError }), doneUntil - Date.now() + 30);
  if (!el) return;
  if (state === 'idle') { el.hidden = true; return; }
  const text = { saving: 'Đang lưu…', error: 'Chưa lưu được', done: 'Đã lưu ✓' }[state];
  Object.assign(el, { hidden: false, className: `sync-state ${state}`, textContent: text });
  el.title = state === 'error' ? describeError(error).text : '';
}
/** "⟳ 14:05" = data last arrived at 14:05; click to refresh now. Only for the shared (online) version. */
function updateLiveBadge({ lastSync, connected, refreshing }) {
  const el = $('#live-btn');
  if (!el) return;
  if (store.mode !== 'artifact' || !lastSync) { el.hidden = true; return; }
  const at = new Date(lastSync).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
  const [text, cls, title] = refreshing
    ? ['Đang làm mới…', 'live-btn busy', 'Đang lấy dữ liệu mới nhất']
    : !connected
      ? ['Đang kết nối lại…', 'live-btn warn', 'Kết nối bị gián đoạn, app đang nối lại. Bấm để làm mới ngay.']
      : [`⟳ ${at}`, 'live-btn', `Dữ liệu cập nhật lần cuối lúc ${at}. Trang tự cập nhật khi có thay đổi. Bấm để làm mới ngay.`];
  Object.assign(el, { hidden: false, className: cls, textContent: text, title });
}
// Leaving while a save is still on its way would lose it: ask the browser to confirm.
window.addEventListener('beforeunload', (e) => {
  if (store?.pending > 0) { e.preventDefault(); e.returnValue = ''; }
});

/* ================= modal ================= */
const modal = $('#modal');
modal.addEventListener('close', () => setTimeout(checkShortages, 50)); // a new order saved in a form may have made another one short
let modalListeners = null;
function openModal({ title, body, foot = '', onMount, wide = true, beforeClose }) {
  // The dialog element is reused: listeners a form added to it must not outlive that form.
  modalListeners?.abort();
  modalListeners = new AbortController();
  modal.addEventListener = (type, fn, opts) => EventTarget.prototype.addEventListener.call(modal, type, fn, { ...(typeof opts === 'object' ? opts : { capture: !!opts }), signal: modalListeners.signal });
  modal.style.width = wide ? '' : 'min(560px, calc(100vw - 32px))';
  modal.innerHTML = `
    <div class="modal-head"><h2>${title}</h2><button class="icon-btn" data-close>✕</button></div>
    <div class="modal-body">${body}</div>
    ${foot ? `<div class="modal-foot">${foot}</div>` : ''}`;
  modal.showModal();
  modal.requestClose = async () => { if (!beforeClose || await beforeClose()) modal.close(); };
  modal.oncancel = (e) => { e.preventDefault(); modal.requestClose(); }; // Esc
  $('[data-close]', modal).onclick = () => modal.requestClose();
  onMount?.(modal);
}
const options = (list, selected, empty) =>
  (empty !== undefined ? `<option value="">${empty}</option>` : '') +
  list.map((x) => `<option value="${esc(x.id)}" ${x.id === selected ? 'selected' : ''}>${esc(x.name)}</option>`).join('');
const formData = (form) => Object.fromEntries(new FormData(form).entries());

/* ================= images ================= */
async function resizeImage(file, max) {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(bmp.width * scale));
  c.height = Math.max(1, Math.round(bmp.height * scale));
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#ffffff'; // JPEG has no transparency
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(bmp, 0, 0, c.width, c.height);
  return new Promise((resolve) => c.toBlob(resolve, 'image/jpeg', 0.82));
}

/** Shrink a picked photo and store it; returns the reference to keep on the product. */
async function saveImage(file) {
  if (!file.type.startsWith('image/')) throw new Error('File không phải hình ảnh');
  if (store.mode === 'artifact') {
    const assets = await window.claude.use('assets');
    if (assets) {
      const res = await assets.upload(await resizeImage(file, 640), { type: 'image/jpeg' });
      return 'asset:' + res.id;
    }
  }
  // Local / Firebase: keep a small copy inside the product document.
  const blob = await resizeImage(file, 320);
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = () => reject(fr.error);
    fr.readAsDataURL(blob);
  });
}

/* ================= DASHBOARD ================= */
const thisMonth = () => isoLocal(new Date()).slice(0, 7);
/** 'YYYY-MM' moved by n months. */
const shiftMonth = (ym, n) => {
  const [y, m] = ym.split('-').map(Number);
  return isoLocal(new Date(y, m - 1 + n, 1)).slice(0, 7);
};
/** Show a month on the dashboard, never one in the future. */
const viewMonth = (ym) => Object.assign(ui, { period: 'month', dashMonth: ym > thisMonth() ? thisMonth() : ym });

/** [from, to, label] of the dashboard's selected period. */
/** The buttons above Tổng quan and Doanh thu: this month, a month, a range of days, everything. */
function periodBar() {
  const cur = thisMonth();
  const isMonth = (ym) => ui.period === 'month' && ui.dashMonth === ym;
  const pickedOther = ui.period === 'month' && !isMonth(cur);
  return `<div class="actions period-bar">
        <button class="period-btn ${isMonth(cur) ? 'on' : ''}" data-period="this">Tháng này</button>
        <div class="month-nav ${pickedOther ? 'on' : ''}" title="Chọn các tháng trước">
          <button class="icon-btn" data-month-step="-1" title="Tháng trước đó" aria-label="Tháng trước đó">‹</button>
          <input type="month" id="dash-month" value="${esc(ui.period === 'month' ? ui.dashMonth : '')}" max="${cur}" aria-label="Chọn tháng">
          <button class="icon-btn" data-month-step="1" title="Tháng sau" aria-label="Tháng sau" ${ui.period === 'month' && ui.dashMonth >= cur ? 'disabled' : ''}>›</button>
        </div>
        <button class="period-btn ${ui.period === 'range' ? 'on' : ''}" data-period="range" title="Chọn từ ngày nào đến ngày nào">Khoảng ngày</button>
        <button class="period-btn ${ui.period === 'all' ? 'on' : ''}" data-period="all">Tất cả</button>
        ${ui.period === 'range' ? `<div class="range-inputs"><label>Từ <input type="date" id="range-from" value="${esc(ui.rangeFrom || '')}" aria-label="Từ ngày"></label><label>đến <input type="date" id="range-to" value="${esc(ui.rangeTo || '')}" aria-label="Đến ngày"></label></div>` : ''}
      </div>`;
}

function periodRange() {
  if (ui.period === 'all') return ['0000', '9999', 'Toàn bộ thời gian'];
  if (ui.period === 'range') {
    let from = ui.rangeFrom || '', to = ui.rangeTo || '';
    if (from && to && from > to) [from, to] = [to, from];
    const label = from && to ? `Từ ${fmtDate(from)} đến ${fmtDate(to)}` : from ? `Từ ${fmtDate(from)} trở đi` : to ? `Đến hết ${fmtDate(to)}` : 'Chọn khoảng ngày';
    return [from || '0000', to || '9999', label];
  }
  const r = exportRange({ mode: 'month', month: ui.dashMonth });
  return [r.from, r.to, r.label];
}

/** Finished orders one by one: what the customer paid, every cost taken out, and what is left. */
function pageRevenue() {
  const [from, to, periodLabel] = periodRange();
  // pay per product; the figure the shop set before it was per order is kept as the starting rate
  const labor = num(settings.laborPerItem ?? settings.laborPerOrder);
  const { rows, total } = completedRevenue(costs, S.orders.filter((o) => doneDay(o) >= from && doneDay(o) <= to), labor);
  const cur = thisMonth();
  const isMonth = (ym) => ui.period === 'month' && ui.dashMonth === ym;
  const pickedOther = ui.period === 'month' && !isMonth(cur);
  const cell = (v, cls = '') => `<td class="num ${cls}">${money(v)}</td>`;
  const profitCls = (v) => (v < 0 ? 'neg' : '');
  // Shipping with a sign: + the customer pays it (adds to Tổng đơn), − the shop pays it (a cost).
  const shipCell = (v, shop, net = false) => {
    const signed = net ? v : shop ? -v : v;
    if (!signed && !v) return '<td class="num">0đ</td>';
    return `<td class="num ${signed < 0 ? 'neg' : 'pos'}">${signed < 0 ? '−' : '+'}${money(Math.abs(signed))}${net ? '' : `<br><span class="muted small">${shop ? 'Shop chịu' : 'Khách trả'}</span>`}</td>`;
  };
  const margin = total.revenue ? Math.round((total.profit / total.revenue) * 1000) / 10 : 0;

  return `
    <div class="page-head">
      <div><h1>Doanh thu</h1><p>Đang xem: <b>${esc(periodLabel)}</b> · chỉ tính đơn <b>Hoàn thành</b> (đơn Shopee <b>Trả hàng</b> chỉ ghi khoản lỗ phí PiShip), theo <b>ngày hoàn thành</b> (đơn cũ chưa có ngày hoàn thành thì tính theo ngày tạo). Mỗi đơn cho thấy khách trả bao nhiêu, mất những khoản phí nào và lời bao nhiêu.</p></div>
      ${periodBar()}
    </div>
    <div class="grid kpi">
      <div class="card kpi-card"><div class="label">Đơn hoàn thành</div><div class="value">${total.orders}</div></div>
      <div class="card kpi-card"><div class="label">Tổng khách trả</div><div class="value">${money(total.total)}</div></div>
      <div class="card kpi-card him"><div class="label">Doanh thu (hàng − giảm giá)</div><div class="value">${money(total.revenue)}</div></div>
      <div class="card kpi-card her"><div class="label">Chi phí (gồm tiền công)</div><div class="value">${money(total.cost + total.labor)}</div></div>
      <div class="card kpi-card"><div class="label">Lợi nhuận sau công${total.revenue ? ` · ${margin}%` : ''}</div><div class="value ${profitCls(total.profit)}">${money(total.profit)}</div></div>
    </div>
    <div class="toolbar">
      <button class="btn ghost sm" data-action="resnap-costs" title="Tính lại giá vốn của mọi đơn đã hoàn thành theo giá nhập hiện tại (dùng khi bạn vừa sửa một đợt nhập sai)">↻ Tính lại giá vốn theo giá hiện tại</button>
      <label class="field inline">Tiền công mỗi sản phẩm <input type="number" min="0" step="any" id="set-labor" value="${labor}" style="width:110px"> đ</label>
      <span class="muted small">Lợi nhuận = doanh thu − (giá vốn SP + đóng gói + ship shop chịu + phí sàn). Tiền công = tiền công mỗi sản phẩm × số sản phẩm trong đơn. Lợi nhuận sau công = lợi nhuận − tiền công. <b>Giá vốn của mỗi đơn được chốt lúc đơn hoàn thành</b> (sản phẩm có nhiều loại: giá trung bình các đợt nhập; sản phẩm chỉ một loại: nhập trước bán trước, đợt cũ bán hết rồi mới tới đợt mới), nhập hàng giá khác sau này không làm đổi đơn cũ. Chưa gồm chi phí vận hành (vật tư dùng chung), xem ở Tổng quan.</span>
    </div>
    <div class="card table-wrap rev-wrap">
      ${rows.length ? `<table class="rev-table">
        <thead><tr>
          <th title="Ngày tạo đơn">Ngày tạo</th><th title="Ngày đơn chuyển sang Đang giao">Bắt đầu giao</th><th title="Ngày đơn chuyển sang Hoàn thành">Hoàn thành</th><th>Đơn</th><th class="num" title="Tiền hàng + ship khách trả − giảm giá">Tổng đơn</th><th class="num">Tiền hàng</th><th class="num">Giảm giá</th>
          <th class="num" title="Tiền hàng − giảm giá">Doanh thu</th><th class="num">Giá vốn SP</th><th class="num">Đóng gói</th><th class="num" title="+ khách trả (cộng vào Tổng đơn) · − shop chịu (tính vào Chi phí)">Phí ship</th><th class="num">Phí sàn</th>
          <th class="num" title="Giá vốn + đóng gói + ship shop chịu + phí sàn">Chi phí</th><th class="num" title="Doanh thu − chi phí">Lợi nhuận</th>
          <th class="num">Tiền công</th><th class="num" title="Lợi nhuận − tiền công">Lợi nhuận sau công</th>
        </tr></thead>
        <tbody>${rows.map((r) => `<tr>
          <td>${fmtDate(r.order.date)}</td>
          <td class="${r.order.shippedAt ? '' : 'muted'}">${r.order.shippedAt ? fmtDate(r.order.shippedAt) : '—'}</td>
          <td class="${r.order.doneAt ? '' : 'muted'}">${r.order.doneAt ? fmtDate(r.order.doneAt) : '—'}</td>
          <td><a href="javascript:void 0" data-action="edit-order" data-id="${r.order.id}"><b>${esc(r.order.code || '—')}</b></a>${msgLinkHtml(r.order)}${r.returned ? ' <span class="chip warn" title="Đơn trả hàng: không có doanh thu, chỉ còn phí dịch vụ PiShip Shopee giữ lại">Trả hàng</span>' : ''} <span class="plat-tag ${esc(r.order.platform)}">${esc(PLATFORMS[r.order.platform]?.label || r.order.platform)}</span><br><span class="muted small">${esc(r.order.customer || '')}</span></td>
          ${cell(r.total, 'strong')}${cell(r.gross)}${cell(r.discount)}${cell(r.revenue)}${cell(r.product)}${cell(r.packaging)}${shipCell(r.shipFee, r.order.shipPayer === 'shop')}${cell(r.fee)}${cell(r.cost, 'strong')}${cell(r.before, `strong ${profitCls(r.before)}`)}<td class="num" title="${r.pieces} sản phẩm × ${money(labor)}">${money(r.labor)}<br><span class="small muted">${r.pieces} sp</span></td>${cell(r.profit, `strong ${profitCls(r.profit)}`)}
        </tr>`).join('')}</tbody>
        <tfoot><tr>
          <td colspan="4"><b>Tổng ${total.orders} đơn</b></td>
          ${cell(total.total, 'strong')}${cell(total.gross)}${cell(total.discount)}${cell(total.revenue)}${cell(total.product)}${cell(total.packaging)}${shipCell(total.shipFee - 2 * total.ship, false, true)}${cell(total.fee)}${cell(total.cost, 'strong')}${cell(total.before, `strong ${profitCls(total.before)}`)}${cell(total.labor)}${cell(total.profit, `strong ${profitCls(total.profit)}`)}
        </tr></tfoot>
      </table>` : '<div class="empty">Chưa có đơn hoàn thành trong thời gian này.</div>'}
    </div>`;
}

/**
 * Pieces of each product by stage as a table: one row per product, one column per stage.
 * Zeros are a faint dot so the eye only stops on real numbers. Rows with nothing left to do are
 * hidden unless asked for; each product with variants opens into one row per variant.
 */
const STAGE_COLS = () => [
  { k: 'pending', label: 'Đang chờ', from: ['pending', 'designed'], title: 'Chờ xử lý + Đã thiết kế' },
  { k: 'packed', label: STATUSES.packed, from: ['packed'] },
  { k: 'shipping', label: STATUSES.shipping, from: ['shipping'] },
  { k: 'done', label: STATUSES.done, from: ['done'] },
];
function stagesChart(orders) {
  const q = stageQuantities(orders);
  const todo = (c) => c.pending + c.designed + c.packed + c.shipping; // everything not finished yet
  const all = Object.keys(q);
  const ids = all
    .filter((id) => ui.stagesAll || todo(q[id].total) > 0)
    .sort((a, b) => todo(q[b].total) - todo(q[a].total) || q[b].sum - q[a].sum);
  const hidden = all.length - ids.length;
  // "Chờ xử lý" and "Đã thiết kế" are one column: both mean the order is waiting to be packed.
  const COLS = STAGE_COLS();
  const colOf = (c, col) => col.from.reduce((n, k) => n + c[k], 0);
  const colSum = Object.fromEntries(COLS.map((col) => [col.k, ids.reduce((n, id) => n + colOf(q[id].total, col), 0)]));
  // "Còn lại": what is left on the shelf now, the same figure as "Tồn" on the products page (not tied to the period)
  const remain = (id, vk) => (vk === undefined ? num(stock.products[id]) : vk ? vStock(id, vk) : null);
  const remainCell = (id, vk) => {
    const n = remain(id, vk);
    if (n === null) return '<td class="num stg-c stg-left zero">·</td>';
    return `<td class="num stg-c stg-left ${n <= lowOf(product(id)) ? 'neg' : ''}" title="${n <= 0 ? 'Đã hết hàng' : `Còn ${n} trong kho`}"><b>${n}</b></td>`;
  };
  // a number opens the list of orders behind it (vk = a variant row; absent = the whole product)
  const cells = (c, id, vk) => COLS.map((col) => { const n = colOf(c, col); return `<td class="num stg-c ${n ? `has st-${col.k}` : 'zero'} ${col.k === 'done' ? 'fin' : ''}">${n ? `<button type="button" class="stg-num" data-action="stage-orders" data-id="${esc(id)}" data-col="${col.k}"${vk === undefined ? '' : ` data-vk="${esc(vk)}"`} title="Xem các đơn có sản phẩm này">${n}</button>` : '·'}</td>`; }).join('');

  return `<section class="card" style="margin-top:16px" aria-labelledby="stg-title">
    <div class="stboard-head">
      <h3 id="stg-title">Sản phẩm theo giai đoạn</h3>
      <span class="muted small">Số lượng từng sản phẩm ở mỗi giai đoạn: đang chờ (chờ xử lý + đã thiết kế), đã đóng gói, đang giao, hoàn thành. Không tính đơn huỷ / trả hàng. Cột <b>Còn lại</b> là số còn trong kho hiện nay.</span>
    </div>
    <div class="toolbar" style="margin:10px 0">
      <label class="check" style="display:inline-flex;align-items:center;gap:8px;width:auto"><input type="checkbox" id="stg-all" style="width:auto;margin:0" ${ui.stagesAll ? 'checked' : ''}> Hiện cả sản phẩm đã xong hết</label>
      ${hidden ? `<span class="muted small">Đang ẩn ${hidden} sản phẩm không còn việc dang dở</span>` : ''}
    </div>
    ${ids.length ? `<div class="table-wrap"><table class="stg-table">
      <thead><tr><th>Sản phẩm</th>${COLS.map((col) => `<th class="num ${col.k === 'done' ? 'fin' : ''}"${col.title ? ` title="${esc(col.title)}"` : ''}>${esc(col.label)}</th>`).join('')}<th class="num stg-left" title="Số còn trong kho hiện nay, bằng cột Tồn ở trang Sản phẩm (đã trừ hàng của các đơn đang mở)">Còn lại</th></tr></thead>
      <tbody>${ids.map((id) => {
        const p = product(id);
        const r = q[id];
        const vKeys = Object.keys(r.variants);
        const canOpen = p && hasVariants(p) && vKeys.length > 0 && !(vKeys.length === 1 && vKeys[0] === '');
        const open = canOpen && ui.stages[id];
        const sum = (c) => Object.values(c).reduce((x, y) => x + y, 0);
        return `<tr class="stg-main">
          <td><span class="item">${thumb(p?.image, p?.name, 'sm')}<span><b>${esc(p?.name || '(đã xoá)')}</b>${canOpen ? `<br><button type="button" class="link-btn" data-action="toggle-stages" data-id="${esc(id)}" aria-expanded="${open ? 'true' : 'false'}">${open ? '▾ Ẩn từng phân loại' : '▸ Xem từng phân loại'}</button>` : ''}</span></span></td>
          ${cells(r.total, id)}${remainCell(id)}
        </tr>${open ? vKeys.sort((a, b) => todo(r.variants[b]) - todo(r.variants[a]) || sum(r.variants[b]) - sum(r.variants[a])).map((vk) => `<tr class="stg-sub">
          <td><span class="stg-vname">${esc(variantOf(id, vk)?.name || 'Chưa chọn phân loại')}</span></td>
          ${cells(r.variants[vk], id, vk)}${remainCell(id, vk)}
        </tr>`).join('') : ''}`;
      }).join('')}</tbody>
      <tfoot><tr><td><b>Tổng</b></td>${COLS.map((col) => `<td class="num stg-c ${col.k === 'done' ? 'fin' : ''} ${colSum[col.k] ? '' : 'zero'}">${colSum[col.k] ? `<b>${colSum[col.k]}</b>` : '·'}</td>`).join('')}<td class="num stg-c stg-left"><b>${ids.reduce((n, id) => n + remain(id), 0)}</b></td></tr></tfoot>
    </table></div>` : `<div class="empty">${all.length ? 'Không còn sản phẩm nào đang dang dở.' : 'Chưa có đơn nào đang xử lý trong thời gian này.'}</div>`}
  </section>`;
}

/** The orders behind one number of the stage table: same period, same statuses, lines of that product (and variant). */
function openStageOrders(id, colKey, vk) {
  const col = STAGE_COLS().find((c) => c.k === colKey);
  if (!col) return;
  const [from, to] = periodRange();
  const p = product(id);
  const rows = S.orders
    .filter((o) => o.date >= from && o.date <= to && col.from.includes(o.status))
    .map((o) => ({ o, qty: (o.items || []).filter((l) => l.productId === id && (vk === undefined || (l.variantId || '') === vk)).reduce((n, l) => n + num(l.qty), 0) }))
    .filter((r) => r.qty > 0)
    .sort((a, b) => (a.o.date || '').localeCompare(b.o.date || '') || (a.o.code || '').localeCompare(b.o.code || ''));
  const total = rows.reduce((n, r) => n + r.qty, 0);
  const name = `${p?.name || '(đã xoá)'}${vk === undefined ? '' : ` · ${variantOf(id, vk)?.name || 'Chưa chọn phân loại'}`}`;
  const d = document.createElement('dialog');
  d.className = 'confirm stage-dialog';
  d.innerHTML = `<div class="modal-body">
    <h3 style="margin:0 0 4px">${esc(name)}</h3>
    <p class="small muted" style="margin:0 0 10px">${esc(col.label)}: <b>${total}</b> sản phẩm trong ${rows.length} đơn. Bấm một đơn để mở.</p>
    <div class="stage-list">${rows.map(({ o, qty }) => `<button type="button" class="stage-row" data-order="${esc(o.id)}">
      <span class="chip ${o.platform}">${PLATFORMS[o.platform]?.label || o.platform}</span>
      <span><b>${esc(o.code || '—')}</b> <span class="muted small">${esc(o.customer || '')} · ${fmtDate(o.date)}</span></span>
      <span class="chip st-${o.status}">${esc(STATUSES[o.status] || o.status)}</span>
      <span class="num"><b>×${qty}</b></span>
    </button>`).join('') || '<div class="empty">Không có đơn nào.</div>'}</div>
  </div>
  <div class="modal-foot"><button class="btn ghost" value="close">Đóng</button></div>`;
  let open = '';
  d.addEventListener('click', (e) => {
    const r = e.target.closest('[data-order]');
    if (r) { open = r.dataset.order; d.close(); } else if (e.target.value) d.close();
  });
  d.addEventListener('close', async () => {
    d.remove();
    if (!open) return;
    // the list comes back once the order is closed, redrawn so a changed status or quantity shows
    await openOrderForm(store.get('orders', open));
    if (!modal.open) openStageOrders(id, colKey, vk); // the draft prompt was dismissed: no form opened
    else EventTarget.prototype.addEventListener.call(modal, 'close', () => openStageOrders(id, colKey, vk), { once: true });
  });
  document.body.append(d);
  d.showModal();
}

function pageDashboard() {
  const [from, to, periodLabel] = periodRange();
  const orders = S.orders.filter((o) => o.date >= from && o.date <= to);
  const agg = aggregate(costs, orders);
  const op = operatingCosts(S, from, to);
  const profit = agg.profit - op.total;
  const totalCost = agg.cost + op.total;
  const margin = agg.revenue ? (profit / agg.revenue) * 100 : 0;
  const maxRev = Math.max(1, ...Object.values(agg.byPlatform).map((p) => p.revenue));
  const top = Object.entries(agg.byProduct).sort((a, b) => b[1].profit - a[1].profit).slice(0, 8);
  // Products with variants are checked colour by colour, others by their total.
  const lowP = S.products.filter((p) => !isCombo(p) && !isEndedProduct(p)).flatMap((p) => (hasVariants(p)
    ? p.variants.filter((v) => vStock(p.id, v.id) <= lowOf(p)).map((v) => ({ p, v, n: vStock(p.id, v.id) }))
    : num(stock.products[p.id]) <= lowOf(p) ? [{ p, n: num(stock.products[p.id]) }] : []));
  const lowK = S.packaging.filter((k) => !k.linkProduct && num(stock.packaging[k.id]) <= lowOf(k)); // a tool that is a product is warned as the product
  // Everything at or under its warning level, the ones already out of stock first.
  const shortRows = [
    ...lowP.map(({ p, v, n }) => ({ n, inc: num(v ? stock.incoming.variants[variantKey(p.id, v.id)] : stock.incoming.products[p.id]), low: lowOf(p), kind: '<span class="chip him">Sản phẩm</span>',
      name: `<span class="item">${thumb(v?.image || p.image, v?.name || p.name, 'sm')}${esc(itemLabel(p.id, v?.id))}</span>` })),
    ...lowK.map((k) => ({ n: num(stock.packaging[k.id]), inc: num(stock.incoming.packaging[k.id]), low: lowOf(k), kind: `<span class="chip ${k.shared ? 'friend' : 'backup'}">${k.shared ? 'Vật tư' : 'Đóng gói'}</span>`, name: esc(k.name) })),
  ].sort((a, b) => (a.n <= 0 ? 0 : 1) - (b.n <= 0 ? 0 : 1));
  const unmapped = S.orders.filter((o) => !INACTIVE_STATUSES.has(o.status) && o.items?.some((l) => !l.productId)).length;
  const byStatus = countByStatus(orders);
  const due = toCollect(costs, orders);
  const openNow = [...OPEN_STATUSES].reduce((n, k) => n + byStatus[k], 0);
  const openElsewhere = ui.period === 'all' ? 0 : S.orders.filter((o) => OPEN_STATUSES.has(o.status) && !(o.date >= from && o.date <= to)).length;
  const goMonth = ui.period === 'month' ? ui.dashMonth : '';
  const goFrom = ui.period === 'range' ? ui.rangeFrom || '' : '';
  const goTo = ui.period === 'range' ? ui.rangeTo || '' : '';
  const cur = thisMonth();
  const isMonth = (ym) => ui.period === 'month' && ui.dashMonth === ym;
  const pickedOther = ui.period === 'month' && !isMonth(cur);

  return `
    <div class="page-head">
      <div><h1>Tổng quan</h1><p>Đang xem: <b>${esc(periodLabel)}</b> · doanh thu & lợi nhuận đã trừ giá vốn, đóng gói, phí sàn, ship shop chịu và chi phí vận hành.</p></div>
      ${periodBar()}
    </div>
    <div class="grid kpi">
      <div class="card kpi-card him"><div class="label">Doanh thu</div><div class="value">${money(agg.revenue)}</div></div>
      <div class="card kpi-card her"><div class="label">Tổng chi phí</div><div class="value">${money(totalCost)}</div>${op.total ? `<div class="sub">gồm vận hành ${money(op.total)}</div>` : ''}</div>
      <div class="card kpi-card backup"><div class="label">Lợi nhuận</div><div class="value ${signCls(profit)}">${money(profit)}</div>${op.total ? `<div class="sub">đã trừ chi phí vận hành</div>` : ''}</div>
      <div class="card kpi-card friend"><div class="label">Số đơn · Biên lãi</div><div class="value">${agg.orders} · ${margin.toFixed(1)}%</div></div>
    </div>
    <section class="card stboard" style="margin-top:16px" aria-labelledby="stboard-title">
      <div class="stboard-head">
        <h3 id="stboard-title">Trạng thái đơn hàng</h3>
        <span class="muted small">${orders.length} đơn · <b>${openNow}</b> đơn chưa xong${due.count ? ` · còn thu khi nhận hàng <b class="due-amt">${money(due.amount)}</b> (${due.count} đơn)` : ''}</span>
      </div>
      <div class="stbar" role="img" aria-label="Tỉ lệ đơn theo trạng thái">${orders.length
        ? Object.keys(STATUSES).filter((k) => byStatus[k]).map((k) => `<i style="width:${(byStatus[k] / orders.length) * 100}%;background:var(--st-${k}-edge)" title="${esc(STATUSES[k])}: ${byStatus[k]}"></i>`).join('')
        : ''}</div>
      <div class="stcards">
        <a class="stcard st-total" href="#orders" data-goto-status="" data-goto-month="${esc(goMonth)}" data-goto-from="${esc(goFrom)}" data-goto-to="${esc(goTo)}" title="Xem tất cả các đơn">
          <span class="stcard-label">Tổng đơn hàng</span>
          <b class="stcard-count" id="total-orders">${orders.length}</b>
          <span class="stcard-pct">${openNow} chưa xong</span>
        </a>
        ${Object.entries(STATUSES).map(([k, label]) => `<a class="stcard st-${k} ${byStatus[k] ? '' : 'zero'}" href="#orders" data-goto-status="${k}" data-goto-month="${esc(goMonth)}" data-goto-from="${esc(goFrom)}" data-goto-to="${esc(goTo)}" title="Xem các đơn ${esc(label.toLowerCase())}">
          <span class="stcard-label">${esc(label)}</span>
          <b class="stcard-count">${byStatus[k]}</b>
          <span class="stcard-pct">${orders.length ? Math.round((byStatus[k] / orders.length) * 100) : 0}%</span>
        </a>`).join('')}
      </div>
      ${openElsewhere ? `<p class="small muted stboard-note">Còn <b>${openElsewhere}</b> đơn chưa xong ở thời gian khác. <a href="#dashboard" data-period="all">Xem tất cả</a></p>` : ''}
    </section>
    ${stagesChart(orders)}
    ${unmapped ? `<div class="card" style="margin-top:16px">⚠️ Có <b>${unmapped}</b> đơn có sản phẩm chưa gắn với kho (giá vốn = 0). Mở đơn để chọn sản phẩm.</div>` : ''}
    <div class="grid two" style="margin-top:16px">
      <div class="card">
        <h3>Theo nền tảng</h3>
        ${Object.keys(PLATFORMS).map((k) => {
          const p = agg.byPlatform[k] || { orders: 0, revenue: 0, profit: 0 };
          return `<div style="margin-bottom:12px">
            <div style="display:flex;justify-content:space-between"><span class="chip ${k}">${PLATFORMS[k].label}</span>
              <span class="small muted">${p.orders} đơn · DT ${money(p.revenue)} · <span class="${signCls(p.profit)}">Lãi ${money(p.profit)}</span></span></div>
            <div class="bar" style="margin-top:6px"><i style="width:${(p.revenue / maxRev) * 100}%"></i></div>
          </div>`;
        }).join('')}
      </div>
      <div class="card">
        <h3>Sản phẩm lãi nhiều nhất</h3>
        ${top.length ? `<div class="table-wrap"><table><thead><tr><th>Sản phẩm</th><th class="num">SL</th><th class="num">Doanh thu</th><th class="num">Lãi*</th></tr></thead><tbody>
          ${top.map(([id, r]) => `<tr><td>${esc(product(id)?.name || '?')}</td><td class="num">${r.qty}</td><td class="num">${money(r.revenue)}</td><td class="num ${signCls(r.profit)}">${money(r.profit)}</td></tr>`).join('')}
        </tbody></table></div><p class="small muted">*Lãi gộp: giá bán − giá vốn − đóng gói (chưa trừ phí sàn/ship).</p>` : '<div class="empty">Chưa có đơn hàng</div>'}
      </div>
      <div class="card">
        <h3>Đã hết &amp; sắp hết</h3>
        ${shortRows.length ? `<div class="table-wrap"><table><thead><tr><th>Mặt hàng</th><th>Loại</th><th class="num">Tồn</th></tr></thead><tbody>
          ${shortRows.map((r) => `<tr><td>${r.name}</td><td>${r.kind}</td><td class="num"><b class="neg">${r.n}</b> ${stockBadge(r.n, r.low)}${r.inc ? `<br><span class="small muted">đang về +${r.inc}</span>` : ''}</td></tr>`).join('')}
        </tbody></table></div>` : '<div class="empty">Kho vẫn ổn ✨</div>'}
      </div>
      <div class="card">
        <h3>Chi phí vận hành</h3>
        ${op.items.length ? `<div class="table-wrap"><table><thead><tr><th>Vật tư dùng chung</th><th class="num">SL nhập</th><th class="num">Tiền nhập</th></tr></thead><tbody>
          ${op.items.map((r) => `<tr><td>${esc(r.name)}</td><td class="num">${r.qty}</td><td class="num">${money(r.amount)}</td></tr>`).join('')}
          <tr><td><b>Tổng</b></td><td></td><td class="num"><b>${money(op.total)}</b></td></tr>
        </tbody></table></div><p class="small muted">Tính theo tiền nhập của hàng đã nhận (theo ngày nhận) trong thời gian đang xem. Hàng đang về chưa tính. Điều chỉnh tồn kho không làm đổi số tiền này.</p>`
        : '<div class="empty">Chưa nhập vật tư dùng chung (băng keo, giấy chống sốc, ghim…) trong thời gian này.</div>'}
      </div>
    </div>`;
}

/* ================= ORDERS ================= */
function filteredOrders() {
  const f = ui.orders;
  const q = normalize(f.q);
  return S.orders
    .filter((o) => (!f.platform || o.platform === f.platform) && (!f.status || o.status === f.status)
      && (f.from || f.to ? (!f.from || (o.date || '') >= f.from) && (!f.to || (o.date || '') <= f.to) : (!f.month || (o.date || '').startsWith(f.month))))
    .filter((o) => !q || normalize([o.code, o.customer, o.customerNote, o.note, o.tracking, ...(o.items || []).map((l) => itemLabel(l.productId, l.variantId, l.productName))].join(' ')).includes(q))
    .sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.updatedAt || 0) - (a.updatedAt || 0));
}

/** The ticked orders that are still on screen (a filter or a deletion can hide some). */
function selectedOrders(list = filteredOrders()) {
  const sel = ui.orders.sel;
  const ids = new Set(list.map((o) => o.id));
  for (const id of [...sel]) if (!ids.has(id)) sel.delete(id);
  return list.filter((o) => sel.has(o.id));
}
function bulkBarHtml(list) {
  const picked = selectedOrders(list);
  if (!picked.length) return '';
  return `<span class="bulk-n"><b>${picked.length}</b> đơn đã chọn</span>
    <span class="bulk-lbl">Chuyển sang:</span>
    ${Object.entries(STATUSES).map(([k, v]) => `<button type="button" class="st-btn st-${k}" data-bulk-status="${k}">${esc(v)}</button>`).join('')}
    <button type="button" class="btn ghost sm" data-action="bulk-clear">Bỏ chọn</button>`;
}
/** Redraws the bulk bar and the tick boxes without rebuilding the page (keeps the scroll place). */
function refreshBulk() {
  const list = filteredOrders();
  const picked = selectedOrders(list);
  const bar = $('#bulk-bar');
  if (bar) { bar.innerHTML = bulkBarHtml(list); bar.hidden = !picked.length; }
  $$('[data-sel]').forEach((c) => { c.checked = ui.orders.sel.has(c.dataset.sel); c.closest('tr')?.classList.toggle('picked', c.checked); });
  const all = $('#sel-all');
  if (all) { all.checked = !!list.length && picked.length === list.length; all.indeterminate = picked.length > 0 && picked.length < list.length; }
}
async function bulkSetStatus(status) {
  const chosen = selectedOrders();
  const picked = chosen.filter((o) => o.status !== status);
  if (!chosen.length) return;
  if (!picked.length) return toast(`Các đơn đã chọn đều đang là “${STATUSES[status]}”`);
  const skip = chosen.length - picked.length;
  if (!(await ask(`Chuyển ${picked.length} đơn sang “${STATUSES[status]}”?${skip ? ` (${skip} đơn đã ở trạng thái này, giữ nguyên)` : ''}`, 'Chuyển'))) return;
  await store.upsertMany('orders', picked.map((o) => ({ ...o, status })));
  ui.orders.sel.clear();
  toast(`Đã chuyển ${picked.length} đơn sang “${STATUSES[status]}”`);
  render();
}

function pageOrders() {
  const f = ui.orders;
  const list = filteredOrders();
  const agg = aggregate(costs, list);
  return `
    <div class="page-head">
      <div><h1>Đơn hàng</h1><p>Đơn Shopee nhập từ file Excel của Kênh Người Bán · Đơn Threads/Instagram thêm bằng tay.</p></div>
      <div class="actions">
        <label class="btn ghost">⬆ Nhập file Shopee<input type="file" id="shopee-file" accept=".xlsx,.xls,.csv" hidden></label>
        <button class="btn ghost" data-action="check-delivery" title="Dán mã đơn và chọn file Shopee mới nhất: đơn nào đã hoàn thành sẽ tự chuyển trạng thái">🔎 Kiểm tra đơn đang giao${(() => { const n = S.orders.filter((o) => o.status === 'shipping').length; return n ? ` (${n})` : ''; })()}</button>
        <button class="btn ghost" data-action="paste-order" title="Dán tin đặt hàng khách gửi từ cửa hàng web để tạo đơn">📥 Dán đơn từ khách</button>
        ${store.mode === 'firebase' ? `<button class="btn ${webInbox().length ? 'pink' : 'ghost'}" data-action="web-orders" title="Đơn khách đặt thẳng trên cửa hàng web">📬 Đơn từ web${webInbox().length ? ` (${webInbox().length})` : ''}</button>` : ''}
        <button class="btn ghost" data-action="export-orders">⬇ Xuất đơn hàng</button>
        <button class="btn pink" data-action="new-order">＋ Thêm đơn</button>
      </div>
    </div>
 ${(() => {
      const bad = S.orders.filter((o) => !codeFitsPlatform(o.code, o.platform));
      return bad.length ? `<div class="card" style="margin-bottom:12px;padding:12px 16px;background:var(--st-pending,#fff6e0);display:flex;gap:12px;align-items:center;flex-wrap:wrap"><span>⚠ <b>${bad.length}</b> đơn có mã đơn không khớp nền tảng (VD: ${esc(bad[0].code)} nhưng nền tảng là ${esc(PLATFORMS[bad[0].platform]?.label || bad[0].platform)}).</span><button class="btn sm" data-action="fix-codes">Sửa mã đơn theo nền tảng</button></div>` : '';
    })()}
    <div class="toolbar">
      <input type="search" id="order-q" placeholder="Tìm mã đơn, khách, sản phẩm…" value="${esc(f.q)}">
      <select id="order-platform"><option value="">Mọi nền tảng</option>${Object.entries(PLATFORMS).map(([k, v]) => `<option value="${k}" ${f.platform === k ? 'selected' : ''}>${v.label}</option>`).join('')}</select>
      <select id="order-status" class="st-select ${f.status ? 'st-' + f.status : ''}"><option value="">Mọi trạng thái</option>${Object.entries(STATUSES).map(([k, v]) => `<option value="${k}" ${f.status === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
      <input type="month" id="order-month" value="${esc(f.month)}" title="Xem một tháng" aria-label="Tháng">
      <label class="range-inputs inline" title="Hoặc xem từ ngày nào đến ngày nào"><span>Từ</span><input type="date" id="order-from" value="${esc(f.from || '')}" aria-label="Từ ngày"><span>đến</span><input type="date" id="order-to" value="${esc(f.to || '')}" aria-label="Đến ngày"></label>
      <span class="muted small" style="margin-left:auto">${list.length} đơn · DT ${money(agg.revenue)} · Lãi <b class="${signCls(agg.profit)}">${money(agg.profit)}</b></span>
    </div>
    <div id="bulk-bar" class="bulk-bar" role="region" aria-label="Đổi trạng thái nhiều đơn" ${selectedOrders(list).length ? '' : 'hidden'}>${bulkBarHtml(list)}</div>
    <div class="card table-wrap ord-wrap">
      ${list.length ? `<table class="orders-table">
        <colgroup><col style="width:40px"><col style="width:100px"><col style="width:84px"><col style="width:130px"><col><col style="width:112px"><col style="width:158px"><col style="width:118px"><col style="width:78px"><col style="width:88px"><col style="width:102px"><col style="width:58px"></colgroup>
        <thead><tr><th class="sel-col"><input type="checkbox" id="sel-all" aria-label="Chọn tất cả đơn đang hiện" ${list.length && selectedOrders(list).length === list.length ? 'checked' : ''}></th><th>Ngày</th><th>Nền tảng</th><th>Mã đơn / Khách</th><th>Sản phẩm</th><th class="num">Giá sản phẩm</th><th class="num" title="Phí ship của đơn và ai trả">Phí ship</th><th class="num" title="Giá sản phẩm − giảm giá + phí ship khách trả">Tổng đơn</th><th class="num">Chi phí</th><th class="num">Lợi nhuận</th><th>Trạng thái</th><th></th></tr></thead>
        <tbody>${list.map(orderRow).join('')}</tbody>
      </table>` : '<div class="empty">Chưa có đơn nào. Bấm “＋ Thêm đơn” hoặc nhập file Shopee.</div>'}
    </div>`;
}

/* ---------- status menu ----------
   The browser's own <select> list ignores option colours on some browsers, so the status column uses
   a small list of our own, positioned with `fixed` so the scrolling table can't clip it. */
let stPop = null;
function closeStatusMenu(refocus = false) {
  if (!stPop) return;
  const btn = stPop.btn;
  stPop.el.remove();
  btn.setAttribute('aria-expanded', 'false');
  stPop = null;
  if (refocus && btn.isConnected) btn.focus();
}
function openStatusMenu(btn) {
  closeStatusMenu();
  const o = store.get('orders', btn.dataset.stmenu);
  if (!o) return;
  const el = document.createElement('div');
  el.className = 'st-pop';
  el.setAttribute('role', 'listbox');
  el.innerHTML = Object.entries(STATUSES).map(([k, v]) =>
    `<button type="button" role="option" class="st-opt st-${k}" data-status="${k}" aria-selected="${o.status === k}">${esc(v)}${o.status === k ? '<span aria-hidden="true">✓</span>' : ''}</button>`).join('');
  document.body.append(el);
  const r = btn.getBoundingClientRect();
  const h = el.offsetHeight;
  const up = r.bottom + h + 8 > innerHeight && r.top > h + 8;
  el.style.minWidth = `${Math.max(r.width, 150)}px`;
  el.style.left = `${Math.max(8, Math.min(r.left, innerWidth - el.offsetWidth - 8))}px`;
  el.style.top = `${up ? r.top - h - 6 : r.bottom + 6}px`;
  btn.setAttribute('aria-expanded', 'true');
  stPop = { el, btn, orderId: o.id };
  (el.querySelector('[aria-selected="true"]') || el.firstElementChild).focus();
}
async function setOrderStatus(id, status) {
  const o = store.get('orders', id);
  if (o && o.status !== status) await store.upsert('orders', { ...o, status });
}
document.addEventListener('keydown', (e) => {
  if (!stPop) return;
  if (e.key === 'Escape') { e.preventDefault(); closeStatusMenu(true); return; }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const opts = [...stPop.el.children];
    const i = opts.indexOf(document.activeElement);
    opts[(i + (e.key === 'ArrowDown' ? 1 : opts.length - 1)) % opts.length].focus();
  }
});
window.addEventListener('resize', () => closeStatusMenu());
window.addEventListener('scroll', () => closeStatusMenu(), true);

/** Under the revenue of an order: what the customer paid up front and what is left to collect. */
function payInfo(o) {
  const p = orderPayment(costs, o);
  if (!p.tracked) return '';
  if (INACTIVE_STATUSES.has(o.status)) return p.paid > 0 ? `<div class="pay-paid">Đã cọc ${money(p.paid)}</div>` : '';
  const ship = o.shipPayer !== 'shop' && num(o.shipFee) > 0 ? ` (gồm ship ${money(o.shipFee)})` : '';
  const title = esc(`Khách phải trả ${money(p.total)}${ship} · đã thanh toán ${money(p.paid)}`);
  if (o.status === 'done') return `<div class="pay"><span class="chip pay-ok" title="${title}">Đã thu đủ</span></div>`;
  const paidLine = `<div class="pay-paid">${p.paid > 0 ? 'Đã cọc ' + money(p.paid) : 'Chưa cọc'}</div>`;
  if (p.remaining > 0) return `${paidLine}<div class="pay"><span class="chip pay-due" title="${title}">Còn thu ${money(p.remaining)}</span></div>`;
  if (p.remaining < 0) return `<div class="pay"><span class="chip pay-ok" title="${title}">Đã trả đủ</span> <span class="small muted">dư ${money(-p.remaining)}</span></div>`;
  return `<div class="pay"><span class="chip pay-ok" title="${title}">Đã trả đủ</span></div>`;
}

const shortById = { has: (id) => shortages.short.some((x) => x.order.id === id), get: (id) => shortages.short.find((x) => x.order.id === id) };
const shortText = (x) => `Thiếu: ${x.lines.map((l) => `${shortLabel(l)} ×${l.short}`).join(', ')}`;

/** SPX Express tracking page of a tracking code (codes like SPXVN0123456789). */
const isSpx = (code) => /^SPX/i.test(String(code || '').trim());
const spxUrl = (code) => `https://spx.vn/track?${encodeURIComponent(String(code).trim())}`;

/** 💬 next to an order's code: opens the customer's conversation in a new tab. */
function msgLinkHtml(o) {
  const href = safeLink(o.messageLink);
  return href ? ` <a class="track-link msg-btn" href="${esc(href)}" target="_blank" rel="noopener noreferrer" title="Mở tin nhắn của khách (tab mới)">💬</a>` : '';
}

function orderRow(o) {
  const s = orderSummary(costs, o);
  const inactive = INACTIVE_STATUSES.has(o.status);
  const items = (o.items || []).map((l) => {
    const p = product(l.productId);
    if (!p) return `<span class="chip warn">chưa gắn</span> ${esc(l.productName || '')} ×${l.qty}`;
    const v = variantOf(l.productId, l.variantId);
    return `<span class="item">${thumb(v?.image || p.image, v?.name || p.name, 'sm')}<span>${esc(itemLabel(l.productId, l.variantId))} <span class="muted">×${l.qty}</span>${hasVariants(p) && !v ? ' <span class="chip warn">chưa chọn phân loại</span>' : ''}</span></span>`;
  }).join('');
  const picked = ui.orders.sel.has(o.id);
  return `<tr class="${inactive ? 'inactive' : ''} ${picked ? 'picked' : ''}">
    <td class="sel-col"><input type="checkbox" data-sel="${o.id}" ${picked ? 'checked' : ''} aria-label="Chọn đơn ${esc(o.code || '')}"></td>
    <td>${fmtDate(o.date)}</td>
    <td><span class="chip ${o.platform}">${PLATFORMS[o.platform]?.label || o.platform}</span></td>
    <td><b>${esc(o.code || '—')}</b>${msgLinkHtml(o)}${o.card ? ' <span class="chip her" title="Khách yêu cầu thiết kế thiệp">Có thiệp</span>' : ''}${shortById.has(o.id) ? ` <span class="chip warn" title="${esc(shortText(shortById.get(o.id)))}">Thiếu hàng</span>` : ''}<br><span class="muted small">${esc(o.customer || '')}</span></td>
    <td class="small"><div class="items">${items}</div>${(o.items || []).length ? `<div class="order-total">Tổng: <b>${(o.items || []).reduce((n, l) => n + num(l.qty), 0)}</b> sản phẩm${(o.items || []).length > 1 ? ` <span class="muted">· ${o.items.length} dòng</span>` : ''}</div>` : ''}${o.note?.trim() ? `<div class="order-note"><b>Ghi chú:</b> ${esc(o.note.trim())}</div>` : ''}</td>
    <td class="num">${money(s.gross)}${s.discount ? `<br><span class="small muted">− giảm giá ${money(s.discount)}</span>` : ''}</td>
    <td class="num small">${money(o.shipFee)}<br><span class="muted">${o.shipPayer === 'shop' ? 'Shop chịu' : 'Khách chịu'}</span>${o.tracking ? `<br><button type="button" class="track-btn" data-action="copy-tracking" data-text="${esc(o.tracking)}" title="Bấm để sao chép mã vận đơn">📦 ${esc(o.tracking)}</button>${isSpx(o.tracking) ? ` <a class="track-link" href="${esc(spxUrl(o.tracking))}" target="_blank" rel="noopener" title="Tra cứu trên SPX (mở tab mới)">↗</a>` : ''}` : ''}</td>
    <td class="num"><b>${money(orderPayment(costs, o).total)}</b>${payInfo(o)}</td>
    <td class="num">${money(s.cost)}</td>
    <td class="num ${signCls(s.profit)}"><b>${money(s.profit)}</b></td>
    <td class="st-cell"><button type="button" class="st-btn st-${o.status}" data-stmenu="${o.id}" aria-haspopup="listbox" aria-expanded="false" aria-label="Trạng thái đơn ${esc(o.code || '')}: ${esc(STATUSES[o.status] || '')}">${esc(STATUSES[o.status] || o.status)}<span aria-hidden="true">▾</span></button></td>
    <td style="white-space:nowrap"><button class="icon-btn" data-action="edit-order" data-id="${o.id}" title="Sửa">✎</button><button class="icon-btn del" data-action="del-order" data-id="${o.id}" title="Xoá">🗑</button></td>
  </tr>`;
}

function blankLine() {
  return { productId: '', variantId: '', qty: 1, price: 0, pack1: '', pack2: '', pack3: '', packEach: false };
}

/**
 * Opens the order form. A draft left by an earlier, unfinished form (closed on purpose, Esc, a reload or
 * a new version of the page) is offered back first, so a half-typed order is never lost.
 */
async function openOrderForm(existing) {
  const key = existing?.id || 'new';
  const draft = getDraft(key);
  let restored = null;
  if (draft) {
    const lines = (draft.order.items || []).filter((l) => l.productId || l.productName).length;
    const when = new Date(draft.savedAt).toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });
    const who = draft.order.customer ? `, khách ${draft.order.customer}` : '';
    const stale = existing && draft.baseUpdatedAt && draft.baseUpdatedAt !== existing.updatedAt;
    const choice = await choose(
      `Có ${existing ? 'bản sửa đơn' : 'đơn'} nhập dở lúc ${when}${who}, ${lines} sản phẩm.${stale ? ' Đơn này đã được sửa ở nơi khác kể từ đó.' : ''} Khôi phục để nhập tiếp?`,
      [{ label: 'Khôi phục', value: 'restore', cls: 'btn' }, { label: existing ? 'Bỏ bản nháp' : 'Bỏ, nhập đơn mới', value: 'drop', cls: 'btn ghost' }],
    );
    if (choice === 'restore') restored = draft.order;
    else if (choice === 'drop') deleteDraft(key);
    else return;
  }
  openOrderFormNow(existing, restored);
}

function openOrderFormNow(existing, restored) {
  const base = existing ? structuredClone(existing) : {
    platform: 'instagram', code: '', date: today(), customer: '', status: 'pending', note: '', card: false,
    shipFee: shipFlat(), shipPayer: 'customer', tracking: '', discount: 0, platformFee: 0, paid: null, wrap1: '', wrap2: '', wrap3: '', items: [blankLine()],
  };
  if (!base.items?.length) base.items = [blankLine()];
  const o = restored ? Object.assign(structuredClone(base), structuredClone(restored)) : structuredClone(base);
  if (!o.items?.length) o.items = [blankLine()];
  const key = existing?.id || 'new';
  const baseJson = stable(normalizeOrder(base)); // what "untouched" looks like
  // Shared between the close guard below and the form code inside onMount.
  const ctl = { saving: false, timer: null, snap: null, flush: () => {} };

  /** For a combo line: one group of choices per combo sold, one select per part that has no fixed variant. */
  const picksHtml = (l) => {
    const combo = product(l.productId);
    if (!isCombo(combo)) return '';
    const parts = comboParts(combo);
    const units = Math.max(0, Math.round(num(l.qty)));
    l.picks = Array.from({ length: units }, (_, u) => parts.map((c, i) => (c.variantId ? '' : l.picks?.[u]?.[i] || '')));
    // a part needs a choice when its product has variants and none is fixed, or when it is a pool of products
    const open = parts.map((c, i) => [c, i]).filter(([c]) => isPoolPart(c) || (!c.variantId && hasVariants(product(c.productId))));
    if (!open.length) return '';
    const poolSelect = (c, i, u, unit) => `<select data-pick-u="${u}" data-pick-i="${i}" aria-label="Món ngẫu nhiên cho combo ${u + 1}"><option value="">🎲 Ngẫu nhiên giữa ${esc(c.pool.map((id) => product(id)?.name || '?').join(' / '))} (chọn sau được)</option>${c.pool.map((id) => product(id)).filter(Boolean).map((pp) => (hasVariants(pp)
      ? `<optgroup label="${esc(pp.name)}"><option value="${esc(pp.id)}" ${unit[i] === pp.id ? 'selected' : ''}>${esc(pp.name)} (chưa rõ loại)</option>${pp.variants.map((v) => `<option value="${esc(pp.id + ':' + v.id)}" ${unit[i] === pp.id + ':' + v.id ? 'selected' : ''}>${esc(pp.name)} · ${esc(v.name)} (còn ${vStock(pp.id, v.id)})</option>`).join('')}</optgroup>`
      : `<option value="${esc(pp.id)}" ${unit[i] === pp.id ? 'selected' : ''}>${esc(pp.name)} (còn ${num(stock.products[pp.id])})</option>`)).join('')}</select>`;
    const varSelect = (c, i, u, unit) => { const pp = product(c.productId); return `<select data-pick-u="${u}" data-pick-i="${i}" aria-label="${esc(pp.name)} cho combo ${u + 1}"><option value="">${c.random ? `🎲 ${esc(pp.name)}: ngẫu nhiên (có thể chọn sau)` : `— ${esc(pp.name)} —`}</option>${pp.variants.map((v) => `<option value="${esc(v.id)}" ${v.id === unit[i] ? 'selected' : ''}>${esc(v.name)} (còn ${vStock(pp.id, v.id)})</option>`).join('')}</select>`; };
    const surprise = parts.some((c) => c.random || isPoolPart(c));
    return `<div class="combo-picks"><b class="small">Chọn loại cho từng combo${surprise ? ' <span class="muted">(món 🎲 ngẫu nhiên không bắt buộc)</span>' : ''}</b>${l.picks.map((unit, u) => `<div class="combo-pick">
      <span class="small muted">Combo ${u + 1}</span>
      ${open.map(([c, i]) => (isPoolPart(c) ? poolSelect(c, i, u, unit) : varSelect(c, i, u, unit))).join('')}
    </div>`).join('')}</div>`;
  };

  /** The category shown on a line: the one picked on it, else the one of its product, else all. */
  const lineCat = (l) => (l.cat !== undefined ? l.cat : l.productId && product(l.productId) ? catKey(product(l.productId)) : '');
  const hasCatPicker = () => categoryList().length > 0 || S.products.some(isCombo);
  /** With categories the products are not listed until a category is chosen (a Shopee line still to be mapped is the exception). */
  const needsCategory = (l) => hasCatPicker() && !lineCat(l) && !l.productId && !l.productName;
  const lineHtml = (l, i) => `
    <div class="line" data-line="${i}">
      <div class="field">
        <label class="field">Sản phẩm
          ${hasCatPicker() ? `<select data-f="cat" aria-label="Danh mục sản phẩm"><option value="">— chọn danh mục —</option>${categoryKeys().filter((k) => k === lineCat(l) || !(k !== CAT_NONE && k !== CAT_COMBO && isEndedCat(k))).map((k) => `<option value="${esc(k)}" ${k === lineCat(l) ? 'selected' : ''}>${esc(catLabel(k))}</option>`).join('')}</select>` : ''}
          ${needsCategory(l)
            ? '<select data-f="productId" disabled aria-label="Sản phẩm"><option value="">— chọn danh mục trước —</option></select>'
            : `<select data-f="productId">${productOptionsHtml(lineCat(l) ? S.products.filter((q) => catKey(q) === lineCat(l) || q.id === l.productId) : S.products, l.productId, l.productId ? undefined : (l.productName ? `⚠ ${esc(l.productName)}` : '— chọn sản phẩm —'))}</select>`}
        </label>
        ${hasVariants(product(l.productId)) ? `<select data-f="variantId" aria-label="Phân loại">
          <option value="">— chọn phân loại —</option>
          ${product(l.productId).variants.map((v) => `<option value="${esc(v.id)}" ${v.id === l.variantId ? 'selected' : ''}>${esc(v.name)} · ${money(variantPrice(product(l.productId), v))} (còn ${vStock(l.productId, v.id)})</option>`).join('')}
        </select>` : ''}
      </div>
      <label class="field">SL<input type="number" min="1" data-f="qty" value="${num(l.qty)}"></label>
      <label class="field">Giá bán / cái<input type="number" min="0" step="any" data-f="price" value="${num(l.price)}"></label>
      <label class="field">Bộ đóng gói nhanh
        <select data-f="preset">${options(S.presets, '', '— tự chọn —')}</select>
      </label>
      ${PACK_SLOTS.map((k, j) => `<label class="field">Dụng cụ đóng gói ${j + 1}<select data-f="${k}">${options(toolsFor('product', l[k]), l[k], '— không —')}</select></label>`).join('')}
      <button class="icon-btn del" data-remove-line="${i}" title="Xoá dòng" style="margin-bottom:6px">✕</button>
      <div class="combo-picks-wrap" style="grid-column:1/-1">${picksHtml(l)}</div>
      <div class="tier-note small" style="grid-column:1/-1" hidden></div>
      <div class="meta"></div>
    </div>`;

  const body = `
    <form id="order-form">
      <div class="form-grid">
        <label class="field">Nền tảng
          <select name="platform">${Object.entries(PLATFORMS).map(([k, v]) => `<option value="${k}" ${o.platform === k ? 'selected' : ''}>${v.label}</option>`).join('')}</select>
        </label>
        <label class="field">Mã đơn<input name="code" value="${esc(o.code)}" placeholder="${esc(nextOrderCode(S.orders, o.platform) ? `Để trống = ${nextOrderCode(S.orders, o.platform)}` : 'Mã đơn')}"></label>
        <label class="field">Ngày tạo đơn<input type="date" name="date" value="${esc(o.date)}" required></label>
        <label class="field">Ngày bắt đầu giao<input type="date" name="shippedAt" value="${esc(o.shippedAt || '')}"></label>
        <label class="field">Ngày hoàn thành<input type="date" name="doneAt" value="${esc(o.doneAt || '')}"></label>
        <label class="field">Tên tài khoản (Instagram / Threads)<input name="customer" value="${esc(o.customer)}" placeholder="@username"></label>
        <label class="field">Link tin nhắn khách<span class="msg-link"><input name="messageLink" value="${esc(o.messageLink || '')}" placeholder="https://… (dán link cuộc trò chuyện)"><a id="msg-open" class="btn ghost sm" target="_blank" rel="noopener noreferrer" ${safeLink(o.messageLink) ? `href="${esc(safeLink(o.messageLink))}"` : 'hidden'}>Mở ↗</a></span></label>
        <label class="field">Trạng thái
          <select name="status" class="st-select st-${o.status}">${Object.entries(STATUSES).map(([k, v]) => `<option value="${k}" ${o.status === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
        </label>
        <div class="field"><span>Thiệp</span>
          <label class="check cardcheck"><input type="checkbox" name="card" ${o.card ? 'checked' : ''}> Có thiệp cần thiết kế</label>
        </div>
      </div>
      <h3 style="margin:18px 0 8px">Sản phẩm & đóng gói</h3>
      <div id="lines"></div>
      <div id="dup-warn" role="alert" hidden></div>
      <button type="button" class="btn ghost sm" id="add-line">＋ Thêm sản phẩm</button>
      <button type="button" class="btn ghost sm" id="quick-add" title="Chọn một sản phẩm rồi nhập số lượng của nhiều loại cùng lúc">⚡ Nhập nhanh nhiều loại</button>
      <h3 style="margin:18px 0 4px">Đóng gói cả đơn</h3>
      <p class="small muted" style="margin:0 0 8px">Hộp / túi ngoài chứa tất cả sản phẩm của đơn để ship đi. Mỗi đơn dùng 1 cái, không nhân theo số sản phẩm.</p>
      <div class="form-grid" style="grid-template-columns:repeat(3,1fr)">
        ${WRAP_SLOTS.map((k, j) => `<label class="field">Đóng gói cả đơn ${j + 1}<select name="${k}">${options(toolsFor('order', o[k]), o[k], '— không —')}</select></label>`).join('')}
      </div>
      <h3 style="margin:18px 0 8px">Phí ship & phí khác</h3>
      <div class="form-grid">
        <label class="field" style="grid-column:1/-1">Mã vận đơn<input name="tracking" value="${esc(o.tracking || '')}" placeholder="VD: SPXVN0123456789 (nhập sau khi gửi hàng cũng được)" autocomplete="off"></label>
        <div class="field" style="grid-column:1/-1"><span>Phí ship</span>
          <div class="seg ship-mode" id="ship-mode">
            <button type="button" data-v="flat" class="${shipModeOf(o, shipFlat()) === 'flat' ? 'on' : ''}">Ship đồng giá ${money(shipFlat())}</button>
            <button type="button" data-v="free" class="${shipModeOf(o, shipFlat()) === 'free' ? 'on' : ''}">Freeship <small>(shop chịu ${money(shipFlat())})</small></button>
            <button type="button" data-v="other" class="${shipModeOf(o, shipFlat()) === 'other' ? 'on' : ''}">Phí ship khác</button>
          </div>
        </div>
        <div class="form-grid" id="ship-other" style="grid-column:1/-1;padding:0" ${shipModeOf(o, shipFlat()) === 'other' ? '' : 'hidden'}>
          <label class="field">Số tiền phí ship<input type="number" min="0" step="any" name="shipFee" value="${num(o.shipFee)}"></label>
          <div class="field"><span>Ai trả ship?</span>
            <div class="seg" id="ship-payer">
              <button type="button" data-v="customer" class="${o.shipPayer !== 'shop' ? 'on' : ''}">Khách chịu</button>
              <button type="button" data-v="shop" class="${o.shipPayer === 'shop' ? 'on' : ''}">Shop chịu</button>
            </div>
          </div>
        </div>
        <label class="field">Giảm giá / voucher shop<input type="number" min="0" step="any" name="discount" value="${num(o.discount)}"></label>
        <label class="field" title="Shopee: phí cố định + phí dịch vụ + phí xử lý giao dịch (phí thanh toán). Nhập file Shopee tự cộng đủ ba khoản.">Phí sàn (Shopee: cố định + dịch vụ + xử lý giao dịch)<input type="number" min="0" step="any" name="platformFee" value="${num(o.platformFee)}"></label>
      </div>
      <h3 style="margin:18px 0 8px">Thanh toán của khách</h3>
      <div class="form-grid">
        <label class="field">Khách đã thanh toán / cọc
          <input type="number" min="0" step="any" name="paid" value="${o.paid === null || o.paid === undefined || o.paid === '' ? '' : num(o.paid)}" placeholder="Để trống = không theo dõi">
        </label>
        <div class="field"><span>Nhập nhanh</span>
          <div class="chips" id="pay-quick">
            <button type="button" class="chip-btn" data-pay="0">Chưa trả, thu khi nhận</button>
            <button type="button" class="chip-btn" data-pay="50">Cọc 50%</button>
            <button type="button" class="chip-btn" data-pay="100">Đã trả đủ</button>
            <button type="button" class="chip-btn" data-pay="clear">Không theo dõi</button>
          </div>
        </div>
      </div>
      <div id="pay-box"></div>
      <label class="field" style="margin-top:12px">Ghi chú khách hàng <span class="muted small">(họ tên, SĐT, địa chỉ… chỉ hiện trong chi tiết đơn này)</span><textarea name="customerNote" rows="3">${esc(o.customerNote || '')}</textarea></label>
      <label class="field" style="margin-top:12px">Ghi chú<textarea name="note" rows="2">${esc(o.note)}</textarea></label>
      <div class="summary" id="order-summary"></div>
    </form>`;

  openModal({
    title: existing ? 'Sửa đơn hàng' : 'Thêm đơn hàng',
    body,
    foot: `<span class="form-error" id="order-error" role="alert" hidden></span><button class="btn ghost" data-close2>Huỷ</button><button class="btn" id="save-order">Lưu đơn</button>`,
    // Esc, ✕ and Huỷ all land here: never throw away an order that has been typed into.
    async beforeClose() {
      if (ctl.saving) { toast('Đang lưu đơn, chờ xong rồi đóng nhé'); return false; }
      ctl.flush();
      if (!ctl.snap || stable(ctl.snap()) === baseJson) { deleteDraft(key); return true; }
      const choice = await choose('Đơn này chưa được lưu. Bạn muốn làm gì?', [
        { label: 'Tiếp tục nhập', value: 'stay', cls: 'btn' },
        { label: 'Đóng, giữ bản nháp', value: 'keep', cls: 'btn ghost' },
        { label: 'Bỏ đơn này', value: 'drop', cls: 'btn danger' },
      ]);
      if (choice === 'keep') { markDraftClosed(key); toast('Đã giữ bản nháp. Bấm “＋ Thêm đơn” để nhập tiếp.'); return true; }
      if (choice === 'drop') { deleteDraft(key); return true; }
      return false;
    },
    onMount(m) {
      const form = $('#order-form', m);
      // ---- draft autosave: after every change, and right before the page goes away ----
      const writeDraft = () => {
        ctl.timer = null;
        if (!m.open) return;
        const now = ctl.snap();
        if (stable(now) === baseJson) deleteDraft(key);
        else putDraft(key, { order: now, baseUpdatedAt: existing?.updatedAt || 0, open: true });
      };
      const touchDraft = () => { clearTimeout(ctl.timer); ctl.timer = setTimeout(writeDraft, 300); };
      ctl.flush = () => { if (ctl.timer !== null) { clearTimeout(ctl.timer); writeDraft(); } };
      const onHide = () => { if (document.visibilityState !== 'visible' || document.hidden) ctl.flush(); };
      window.addEventListener('pagehide', ctl.flush);
      document.addEventListener('visibilitychange', onHide);
      m.addEventListener('close', () => {
        clearTimeout(ctl.timer);
        ctl.timer = null;
        window.removeEventListener('pagehide', ctl.flush);
        document.removeEventListener('visibilitychange', onHide);
      }, { once: true });
      const drawLines = () => {
        $('#lines', m).innerHTML = o.items.map(lineHtml).join('');
        o.items.forEach((_, i) => drawMeta(i));
        showTierNotes();
        drawSummary();
      };
      /** Price steps: each line of a product with steps gets the price for the quantity of that product in the order. */
      const showTierNotes = () => {
        // when the form opens, only explain: the prices of a saved order are never changed behind its back
        const totals = {};
        for (const l of o.items) if (l.productId) totals[l.productId] = num(totals[l.productId]) + num(l.qty);
        o.items.forEach((l, i) => {
          const p = product(l.productId);
          const note = $(`[data-line="${i}"] .tier-note`, m);
          if (!note || !p || isCombo(p) || !(p.tiers || []).length) return;
          const steps = [...p.tiers].sort((a, b) => num(a.minQty) - num(b.minQty)).map((t) => `từ ${t.minQty} cái ${money(t.price)}`).join(' · ');
          note.hidden = false;
          note.textContent = `Giá theo số lượng: ${steps}. Đơn này có ${totals[l.productId]} cái.`;
        });
      };
      const applyTiers = () => {
        const totals = {};
        for (const l of o.items) if (l.productId) totals[l.productId] = num(totals[l.productId]) + num(l.qty);
        o.items.forEach((l, i) => {
          const p = product(l.productId);
          const note = $(`[data-line="${i}"] .tier-note`, m);
          if (!note) return;
          if (!p || isCombo(p) || !(p.tiers || []).length) { note.hidden = true; return; }
          const v = variantOf(l.productId, l.variantId);
          const own = v && num(v.price) > 0; // a variant with its own price keeps it
          const steps = [...p.tiers].sort((a, b) => num(a.minQty) - num(b.minQty)).map((t) => `từ ${t.minQty} cái ${money(t.price)}`).join(' · ');
          if (!own && !l.priceManual) {
            l.price = tierPrice(p, totals[l.productId], variantPrice(p, v));
            const inp = $(`[data-line="${i}"] [data-f="price"]`, m);
            if (inp) inp.value = l.price;
            drawMeta(i);
          }
          note.hidden = false;
          note.textContent = own ? `Giá theo số lượng: ${steps} (phân loại này có giá riêng nên không đổi)`
            : l.priceManual ? `Giá theo số lượng: ${steps}. Bạn đã sửa giá tay nên không tự đổi nữa.`
            : `Giá theo số lượng: ${steps}. Đơn này có ${totals[l.productId]} cái → ${money(l.price)}/cái.`;
        });
        drawSummary();
      };
      const drawMeta = (i) => {
        const l = o.items[i];
        const c = lineCost(costs, l, { orderId: existing?.id || '', taken: {} });
        const el = $(`[data-line="${i}"] .meta`, m);
        el.innerHTML = `
          <label style="display:flex;gap:6px;align-items:center;cursor:pointer"><input type="checkbox" data-f="packEach" ${l.packEach ? 'checked' : ''} style="width:auto"> Đóng gói riêng từng cái (×${num(l.qty)})</label>
          <span>Giá vốn SP: <b>${money(c.product)}</b></span>
          <span>Đóng gói: <b>${money(c.packaging)}</b></span>
          <span>Tồn kho: <b>${!l.productId ? '—' : l.variantId ? vStock(l.productId, l.variantId) : num(stock.products[l.productId])}</b></span>
          ${hasVariants(product(l.productId)) && !l.variantId ? '<span class="neg">Chưa chọn phân loại</span>' : ''}
          <span>Lãi dòng: <b class="${signCls(c.profit)}">${money(c.profit)}</b></span>`;
      };
      const drawSummary = () => {
        Object.assign(o, readHeader());
        const s = orderSummary(costs, o);
        $('#order-summary', m).innerHTML = `
          <div><span>Tiền hàng</span><b>${money(s.gross)}</b></div>
          <div><span>Giá vốn SP</span><b>${money(s.product)}</b></div>
          <div><span>Đóng gói</span><b>${money(s.packaging)}</b></div>
          <div><span>Ship shop chịu + phí sàn + giảm giá</span><b>${money(s.ship + s.fee + s.discount)}</b></div>
          <div class="profit ${s.profit < 0 ? 'neg' : ''}"><span>Lợi nhuận</span><b>${money(s.profit)}</b></div>`;
        const pay = orderPayment(costs, o);
        $('#pay-box', m).innerHTML = pay.tracked
          ? `<div class="summary">
              <div><span>Khách phải trả (hàng − giảm giá${o.shipPayer === 'shop' ? '' : ' + ship'})</span><b>${money(pay.total)}</b></div>
              <div><span>Đã thanh toán</span><b>${money(pay.paid)}</b></div>
              <div class="due ${pay.remaining < 0 ? 'over' : pay.remaining === 0 ? 'paid' : ''}"><span>${pay.remaining < 0 ? 'Khách trả dư' : pay.remaining === 0 ? 'Đã trả đủ' : 'Còn lại, thu khi nhận hàng'}</span><b>${money(Math.abs(pay.remaining))}</b></div>
            </div>`
          : '<p class="small muted" style="margin:6px 0 0">Chưa ghi nhận thanh toán. Nhập số tiền khách đã trả (nhập 0 nếu thu hết khi nhận hàng).</p>';
        drawDup();
        touchDraft();
      };
      // New order that repeats a waiting one (same account + product): warn before it is saved twice.
      const dupes = () => (existing ? [] : findDuplicateOrders(S.orders, { ...o, items: o.items }));
      const dupText = (d) => `${d.order.code || 'đơn'} (${fmtDate(d.order.date)}, ${STATUSES[d.order.status]}): ${d.items.map((l) => itemLabel(l.productId, l.variantId, l.productName)).join(', ')}`;
      const drawDup = () => {
        const list = dupes();
        const box = $('#dup-warn', m);
        box.hidden = !list.length;
        box.innerHTML = list.length
          ? `<b>⚠ Có thể trùng đơn.</b> ${esc(o.customer)} đang có đơn chưa xử lý xong với cùng sản phẩm:<ul>${list.map((d) => `<li>${esc(dupText(d))}</li>`).join('')}</ul>`
          : '';
      };
      // flat and freeship are fixed (the flat fee; who pays differs); only "other" uses the typed fee and payer
      const shipChoice = (d) => {
        const mode = $('#ship-mode .on', m).dataset.v;
        if (mode === 'other') return { shipFee: num(d.shipFee), shipPayer: $('#ship-payer .on', m).dataset.v };
        return { shipFee: shipFlat(), shipPayer: mode === 'free' ? 'shop' : 'customer' };
      };
      const readHeader = () => {
        const d = formData(form);
        return {
          platform: d.platform, code: d.code.trim(), messageLink: safeLink(d.messageLink) || (d.messageLink || '').trim(), date: d.date, shippedAt: d.shippedAt || '', doneAt: d.doneAt || '', customer: d.customer.trim(), customerNote: d.customerNote || '', status: d.status, note: d.note, card: d.card === 'on',
          wrap1: d.wrap1 || '', wrap2: d.wrap2 || '', wrap3: d.wrap3 || '',
          ...shipChoice(d), tracking: (d.tracking || '').trim(), discount: num(d.discount), platformFee: num(d.platformFee),
          paid: d.paid === '' || d.paid === undefined ? null : num(d.paid),
        };
      };

      $('#lines', m).addEventListener('change', (e) => {
        const lineEl = e.target.closest('[data-line]');
        if (!lineEl) return;
        const i = +lineEl.dataset.line;
        const l = o.items[i];
        const f = e.target.dataset.f;
        if (e.target.dataset.pickU !== undefined) {
          l.picks[+e.target.dataset.pickU][+e.target.dataset.pickI] = e.target.value;
          return;
        }
        if (f === 'cat') {
          // choosing a category narrows the products offered; a product of another category is cleared
          l.cat = e.target.value;
          if (l.productId && catKey(product(l.productId)) !== l.cat) { l.productId = ''; l.variantId = ''; l.picks = []; l.priceManual = false; }
          $(`[data-line="${i}"]`, m).outerHTML = lineHtml(l, i);
          drawMeta(i);
          applyTiers();
          return;
        }
        if (f === 'productId') {
          l.productId = e.target.value;
          l.cat = l.productId ? catKey(product(l.productId)) : l.cat;
          l.variantId = '';
          l.picks = [];
          const p = product(l.productId);
          if (p) {
            l.price = num(p.salePrice);
            const pr = store.get('presets', p.defaultPreset);
            if (pr) PACK_SLOTS.forEach((k) => (l[k] = pr[k] || ''));
          }
          l.priceManual = false;
          $(`[data-line="${i}"]`, m).outerHTML = lineHtml(l, i);
          drawMeta(i);
          applyTiers();
        } else if (f === 'preset') {
          const pr = store.get('presets', e.target.value);
          if (pr) PACK_SLOTS.forEach((k) => (l[k] = pr[k] || ''));
          PACK_SLOTS.forEach((k) => ($(`[data-line="${i}"] [data-f="${k}"]`, m).value = l[k]));
          drawMeta(i);
        } else if (f === 'variantId') {
          l.variantId = e.target.value;
          const p = product(l.productId);
          l.price = variantPrice(p, variantOf(l.productId, l.variantId));
          l.priceManual = false;
          $(`[data-line="${i}"] [data-f="price"]`, m).value = l.price;
          drawMeta(i);
          applyTiers();
        } else if (f === 'packEach') {
          l.packEach = e.target.checked;
          drawMeta(i);
        } else if (f) {
          l[f] = PACK_SLOTS.includes(f) ? e.target.value : num(e.target.value);
          drawMeta(i);
        }
        drawSummary();
      });
      $('#lines', m).addEventListener('input', (e) => {
        const f = e.target.dataset.f;
        if (f !== 'qty' && f !== 'price') return;
        const i = +e.target.closest('[data-line]').dataset.line;
        o.items[i][f] = num(e.target.value);
        if (f === 'price') o.items[i].priceManual = true; // typed by hand: the steps leave it alone
        if (f === 'qty' && isCombo(product(o.items[i].productId))) $(`[data-line="${i}"] .combo-picks-wrap`, m).innerHTML = picksHtml(o.items[i]);
        drawMeta(i);
        if (f === 'qty') applyTiers();
        drawSummary();
      });
      $('#lines', m).addEventListener('click', (e) => {
        const btn = e.target.closest('[data-remove-line]');
        if (!btn) return;
        o.items.splice(+btn.dataset.removeLine, 1);
        if (!o.items.length) o.items.push(blankLine());
        drawLines();
        applyTiers();
      });
      $('#add-line', m).onclick = () => { o.items.push(blankLine()); drawLines(); };
      // Quick entry: pick a product once, type a quantity for each of its variants, get one line per variant.
      $('#quick-add', m).onclick = () => openQuickAdd(({ product: qp, rows }) => {
        o.items = o.items.filter((l) => l.productId || l.productName); // the empty starter line goes away
        for (const r of rows) {
          const same = o.items.find((l) => l.productId === qp.id && l.variantId === r.variantId);
          if (same) { same.qty = num(same.qty) + r.qty; continue; }
          // like any new line: the product's default packaging set
          const pr = store.get('presets', qp.defaultPreset);
          o.items.push({ productId: qp.id, variantId: r.variantId, qty: r.qty, price: variantPrice(qp, variantOf(qp.id, r.variantId)), pack1: pr?.pack1 || '', pack2: pr?.pack2 || '', pack3: pr?.pack3 || '', packEach: false });
        }
        if (!o.items.length) o.items.push(blankLine());
        drawLines();
        applyTiers();
        toast(`Đã thêm ${rows.length} loại · ${rows.reduce((n, r) => n + r.qty, 0)} cái`);
      });
      $('#pay-quick', m).onclick = (e) => {
        const v = e.target.dataset.pay;
        if (v === undefined) return;
        Object.assign(o, readHeader());
        const { total } = orderPayment(costs, o);
        const half = total / 2;
        form.elements.paid.value = v === 'clear' ? '' : v === '0' ? '0' : v === '100' ? String(Math.round(total)) : String(half >= 500 ? Math.round(half / 1000) * 1000 : Math.round(half));
        drawSummary();
      };
      $('#ship-mode', m).onclick = (e) => {
        const b = e.target.closest('button');
        if (!b?.dataset.v) return;
        $$('#ship-mode button', m).forEach((x) => x.classList.toggle('on', x === b));
        $('#ship-other', m).hidden = b.dataset.v !== 'other';
        drawSummary();
      };
      $('#ship-payer', m).onclick = (e) => {
        if (!e.target.dataset.v) return;
        $$('#ship-payer button', m).forEach((b) => b.classList.toggle('on', b === e.target));
        drawSummary();
      };
      form.addEventListener('input', (e) => { if (!e.target.closest('#lines')) drawSummary(); });
      form.addEventListener('change', (e) => {
        if (e.target.name === 'platform') { // the code follows the platform: IG-… for Instagram, TH-… for Threads
          const c = form.elements.code;
          const cur = c.value.trim();
          const fixed = cur ? fixedOrderCode(S.orders, e.target.value, cur, o.id || '') : cur;
          if (fixed !== cur) { c.value = fixed; toast(`Mã đơn đổi ${cur} → ${fixed} cho khớp nền tảng`); }
          const next = nextOrderCode(S.orders, e.target.value);
          c.placeholder = next ? `Để trống = ${next}` : 'Mã đơn';
        }
        if (e.target.name === 'status') e.target.className = `st-select st-${e.target.value}`;
        if (!e.target.closest('#lines')) drawSummary();
      });
      $('[data-close2]', m).onclick = () => m.requestClose();

      const saveBtn = $('#save-order', m);
      const errEl = $('#order-error', m);
      saveBtn.onclick = async () => {
        if (ctl.saving) return;
        if (!form.reportValidity()) return;
        Object.assign(o, readHeader());
        const items = o.items.filter((l) => l.productId || l.productName).map(({ preset, cat, ...l }) => l);
        if (!items.length) return toast('Chọn ít nhất 1 sản phẩm');
        const noVariant = items.find((l) => hasVariants(product(l.productId)) && !l.variantId);
        if (noVariant && !existing) return notify(`Chọn phân loại (màu, size…) cho "${product(noVariant.productId).name}"`);
        if (!existing) {
          for (const l of items) {
            const combo = product(l.productId);
            if (!isCombo(combo)) continue;
            const missing = comboParts(combo).map((c, i) => [c, i]).filter(([c]) => !isPoolPart(c) && !c.variantId && !c.random && hasVariants(product(c.productId)))
              .find(([, i]) => (l.picks || []).some((unit) => !unit?.[i]) || !(l.picks || []).length);
            if (missing) return notify(`Chọn loại "${product(missing[0].productId).name}" cho từng "${combo.name}"`);
          }
        }
        const dup = existing ? [] : findDuplicateOrders(S.orders, { ...o, items });
        if (dup.length) {
          const pick = await choose(`Đơn này có thể bị trùng. ${o.customer} đang có đơn chưa xử lý xong với cùng sản phẩm:\n${dup.map((d) => '• ' + dupText(d)).join('\n')}\nVẫn tạo đơn mới?`, [
            { value: 'back', label: 'Quay lại kiểm tra' },
            { value: 'save', label: 'Vẫn tạo đơn', cls: 'btn' },
          ]);
          if (pick !== 'save') return;
        }
        if (!o.code) {
          o.code = nextOrderCode(S.orders, o.platform) || `${o.platform.slice(0, 2).toUpperCase()}-${Date.now().toString().slice(-6)}`;
        } else {
          const fixed = fixedOrderCode(S.orders, o.platform, o.code, o.id || '');
          if (fixed !== o.code) { toast(`Mã đơn đổi ${o.code} → ${fixed} cho khớp nền tảng ${PLATFORMS[o.platform]?.label || ''}`); o.code = fixed; }
        }
        form.elements.code.value = o.code;
        if (!existing) o.createdAt ||= Date.now(); // older orders are served first
        o.id ||= uid(); // fixed before the first try, so "Thử lại" can never create a second copy
        errEl.hidden = true;
        ctl.saving = true;
        saveBtn.disabled = true;
        saveBtn.textContent = 'Đang lưu…';
        ctl.flush();
        writeDraft(); // the draft holds the final state while the server answers
        try {
          await store.upsert('orders', { ...o, items });
          if (o.webOrderId) { // came from the web inbox: that entry is done
            const w = store.get('shopOrders', o.webOrderId);
            if (w && w.status === 'new') store.upsert('shopOrders', { ...w, status: 'imported', orderCode: o.code }).catch(() => {});
          }
          clearTimeout(ctl.timer);
          deleteDraft(key);
          ctl.saving = false;
          m.close();
          toast('Đã lưu đơn ✨');
        } catch (err) {
          errEl.textContent = `⚠ Chưa lưu được đơn: ${describeError(err).text}. Đơn vẫn nằm trong form và đã được giữ làm bản nháp.`;
          errEl.hidden = false;
          saveBtn.textContent = 'Thử lại';
        } finally {
          ctl.saving = false;
          saveBtn.disabled = false;
        }
      };
      ctl.snap = () => { Object.assign(o, readHeader()); return normalizeOrder(o); };
      drawLines();
      if (restored) writeDraft(); // a restored draft is "on screen" again
    },
  });
}

/* ---------- Shopee import ---------- */
let xlsxLoading = null;
/** The Excel reader comes from a CDN. A failed download is tried once more (a slow network is the usual cause) and not remembered. */
async function loadXLSX() {
  if (window.XLSX) return window.XLSX;
  xlsxLoading ||= (async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await new Promise((resolve, reject) => {
          const s = document.createElement('script');
          s.src = 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js';
          s.onload = resolve;
          s.onerror = () => { s.remove(); reject(new Error('Không tải được thư viện đọc Excel (kiểm tra mạng).')); };
          document.head.append(s);
        });
        if (window.XLSX) return window.XLSX;
      } catch (e) {
        if (attempt) throw e;
        await new Promise((r) => setTimeout(r, 800));
      }
    }
    throw new Error('Không tải được thư viện đọc Excel (kiểm tra mạng).');
  })().finally(() => { xlsxLoading = null; });
  return xlsxLoading;
}

/** Which product (and variant) a Shopee order line is: remembered choice, then SKU, then name. */
function matchListing(line) {
  const none = { productId: '', variantId: '' };
  const guessVariant = (p) => p.variants?.find((v) => normalize(v.name) === normalize(line.variantName))?.id || '';
  const mapped = settings.shopeeMap[listingKey(line)];
  if (mapped) {
    const [productId, variantId = ''] = mapped.split(':');
    if (product(productId) && (!variantId || variantOf(productId, variantId))) return { productId, variantId };
  }
  if (line.sku) {
    const sku = normalize(line.sku);
    for (const p of S.products) {
      const v = p.variants?.find((x) => x.sku && normalize(x.sku) === sku);
      if (v) return { productId: p.id, variantId: v.id };
    }
    const p = S.products.find((x) => x.sku && normalize(x.sku) === sku);
    if (p) return { productId: p.id, variantId: guessVariant(p) };
  }
  const names = [normalize(line.baseName), normalize(line.productName)].filter(Boolean);
  const p = S.products.find((x) => names.includes(normalize(x.name)));
  return p ? { productId: p.id, variantId: guessVariant(p) } : none;
}
const needsMapping = (line) => {
  const m = matchListing(line);
  return !m.productId || (hasVariants(product(m.productId)) && !m.variantId);
};
const listingOptions = (selected) => S.products.map((p) =>
  `<option value="${esc(p.id)}" ${p.id === selected ? 'selected' : ''}>${esc(p.name)}</option>` +
  (p.variants || []).map((v) => `<option value="${esc(p.id)}:${esc(v.id)}">　↳ ${esc(p.name)} · ${esc(v.name)}</option>`).join('')).join('');

/** The orders of a Shopee export file (.xlsx or .csv), as rowsToOrders gives them. */
async function readShopeeOrders(file) {
  const XLSX = await loadXLSX();
  // A .csv is text (UTF-8): read as bytes it comes out with broken accents and the "Mã đơn hàng" column is not found.
  const wb = /\.csv$/i.test(file.name || '') ? XLSX.read(await file.text(), { type: 'string' }) : XLSX.read(await file.arrayBuffer(), { type: 'array' });
  const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: true, defval: '' });
  return rowsToOrders(rows, { taxRate: taxRate(), piship: { fee: pishipFee(), from: pishipFrom(), to: pishipTo() } });
}

async function importShopeeFile(file) {
  try {
    const parsed = await readShopeeOrders(file);
    if (!parsed.length) return toast('File không có đơn hàng nào');

    const unmatched = new Map();
    for (const o of parsed) for (const l of o.items) if (needsMapping(l)) unmatched.set(listingKey(l), l);
    if (unmatched.size) openMappingDialog(parsed, [...unmatched.entries()]);
    else await commitShopee(parsed);
  } catch (e) {
    console.error(e);
    notify('Lỗi đọc file: ' + e.message);
  }
}

function openMappingDialog(parsed, unmatched) {
  openModal({
    title: 'Gắn sản phẩm Shopee với kho',
    body: `<p class="muted">Có ${unmatched.length} sản phẩm trong file chưa biết là hàng nào trong kho. Chọn một lần, lần sau app tự nhớ.</p>
      <div class="table-wrap"><table><thead><tr><th>Sản phẩm trên Shopee</th><th>SKU</th><th>Hàng trong kho</th></tr></thead><tbody>
      ${unmatched.map(([key, l], i) => `<tr><td>${esc(l.productName)}</td><td class="muted">${esc(l.sku)}</td>
        <td><select data-map="${i}"><option value="">— bỏ qua (gắn sau) —</option><option value="__new">＋ Tạo sản phẩm mới</option>${listingOptions(matchListing(l).productId)}</select></td></tr>`).join('')}
      </tbody></table></div>`,
    foot: `<button class="btn" id="map-ok">Tiếp tục nhập ${parsed.length} đơn</button>`,
    onMount(m) {
      $('#map-ok', m).onclick = async () => {
        const map = { ...settings.shopeeMap };
        const newProducts = [];
        $$('[data-map]', m).forEach((sel) => {
          const [key, l] = unmatched[+sel.dataset.map];
          if (sel.value === '__new') {
            const p = { id: uid(), name: l.productName, sku: l.sku, category: 'other', salePrice: Math.round(l.price), baseCost: 0 };
            newProducts.push(p);
            map[key] = p.id;
          } else if (sel.value) map[key] = sel.value;
        });
        if (newProducts.length) await store.upsertMany('products', newProducts);
        await patchSettings({ shopeeMap: map });
        derive();
        m.close();
        await commitShopee(parsed);
      };
    },
  });
}

async function commitShopee(parsed) {
  derive();
  const existing = new Map(S.orders.filter((o) => o.platform === 'shopee').map((o) => [o.code, o]));
  let added = 0, updated = 0;
  const docs = parsed.map((o) => {
    const old = existing.get(o.code);
    if (old) {
      updated++;
      // Keep packaging/product choices the shop already made; refresh Shopee-side numbers.
      const fill = (l) => {
        if (l.productId && (l.variantId || !hasVariants(product(l.productId)))) return l;
        const m = matchListing(l);
        return { ...l, productId: l.productId || m.productId, variantId: l.variantId || (l.productId && l.productId !== m.productId ? '' : m.variantId) };
      };
      const items = old.items?.length ? old.items.map(fill) : o.items;
      return { ...old, status: mergeShopeeStatus(old.status, o.status), platformFee: o.platformFee, discount: o.discount, shipFee: o.shipFee, tracking: o.tracking || old.tracking || '', items };
    }
    added++;
    o.createdAt = Date.now();
    o.items = o.items.map((l) => {
      const { productId, variantId } = matchListing(l);
      const pr = store.get('presets', product(productId)?.defaultPreset);
      return { ...l, productId, variantId, pack1: pr?.pack1 || '', pack2: pr?.pack2 || '', pack3: pr?.pack3 || '', packEach: false };
    });
    return o;
  });
  const isNew = new Set(docs.filter((d) => !existing.has(d.code)).map((d) => d.code));
  const justDone = docs.filter((d) => existing.get(d.code) && existing.get(d.code).status !== 'done' && d.status === 'done');
  try {
    await store.upsertMany('orders', docs, { quiet: true });
  } catch (err) {
    if (!err.failed) throw err;
    // Some orders did not go through. The ones that did are kept; importing the same file again only
    // adds the missing ones (an order is recognised by its Shopee code), it never duplicates.
    const lost = new Set(err.failed.map((d) => d.code));
    added = [...isNew].filter((c) => !lost.has(c)).length;
    updated = docs.length - err.failed.length - added;
    return notify(`Đã lưu ${docs.length - err.failed.length}/${docs.length} đơn Shopee (thêm ${added}, cập nhật ${updated}). ${err.failed.length} đơn chưa lưu được: ${describeError(err).text}. Bấm nhập lại đúng file này để lưu nốt các đơn còn thiếu. Đơn đã lưu chỉ được cập nhật, không bị trùng.`);
  }
  toast(`Shopee: thêm ${added} đơn, cập nhật ${updated} đơn`);
  if (justDone.length) openDeliveryResult({ checked: justDone.length, complete: justDone.map((order) => ({ order })), stillShipping: [], waiting: [], cancelled: [], returned: [], doneButApp: [], already: [], missing: [], notFound: [] }, 'Đơn vừa hoàn thành theo file Shopee');
}

/* ---------------- check the orders on their way ---------------- */

/** Paste order codes + choose a fresh Shopee export: the orders Shopee says are done become "Hoàn thành". */
function openDeliveryCheck() {
  const shipping = S.orders.filter((o) => o.status === 'shipping' && o.platform === 'shopee').length;
  // every order on its way that has an SPX tracking code is filled in already
  const onWay = S.orders.filter((o) => o.status === 'shipping');
  const spxOnWay = onWay.filter((o) => isSpx(o.tracking));
  const noSpx = onWay.length - spxOnWay.length;
  let file = null;
  openModal({
    title: 'Kiểm tra đơn đang giao',
    wide: false,
    body: `<p style="margin-top:0">${onWay.length ? `Đã tự điền mã vận đơn SPX của <b>${spxOnWay.length}</b> đơn đang giao${noSpx ? ` (còn ${noSpx} đơn đang giao chưa có mã SPX nên không có trong danh sách)` : ''}.` : 'Chưa có đơn nào đang giao.'} Bạn sửa hoặc dán thêm mã tuỳ ý.</p>
      <p class="muted small" style="margin-top:0"><b>Tra trên SPX</b>: mở trang SPX của từng mã, bạn tick các đơn đã giao rồi chuyển sang Hoàn thành. <b>Kiểm tra bằng file Shopee</b>: chọn file xuất đơn mới nhất từ Kênh Người Bán, đơn nào Shopee báo hoàn thành sẽ tự chuyển (xoá hết mã thì kiểm tra tất cả <b>${shipping}</b> đơn Shopee đang giao).</p>
      <textarea id="dc-codes" rows="7" style="width:100%" placeholder="SPXVN0123456789&#10;2611ABCDEFGH12">${spxOnWay.map((o) => esc(String(o.tracking).trim())).join('\n')}</textarea>
      <div style="display:flex;align-items:center;gap:10px;margin-top:8px;flex-wrap:wrap"><label class="btn ghost sm">📎 Chọn file Shopee<input type="file" id="dc-file" accept=".xlsx,.xls,.csv" hidden></label><span id="dc-name" class="small muted">Chưa chọn file</span></div>
      <p class="err" id="dc-err" role="alert" style="margin:8px 0 0"></p>`,
    foot: `<button class="btn ghost" data-close2>Huỷ</button><button class="btn ghost" id="dc-go">Kiểm tra bằng file Shopee</button><button class="btn" id="dc-spx" title="Mở trang SPX của từng mã, bạn tick các đơn đã giao">🔗 Tra trên SPX</button>`,
    onMount(m) {
      $('[data-close2]', m).onclick = () => m.requestClose();
      $('#dc-codes', m).focus();
      $('#dc-spx', m).onclick = () => {
        const list = spxTargets(parseCodes($('#dc-codes', m).value));
        if (!list.length) { $('#dc-err', m).textContent = 'Dán mã vận đơn SPX cần tra, hoặc để trống khi có đơn đang giao đã ghi mã vận đơn.'; return; }
        m.close();
        openSpxCheck(list);
      };
      $('#dc-file', m).onchange = (e) => { file = e.target.files[0] || null; $('#dc-name', m).textContent = file ? file.name : 'Chưa chọn file'; $('#dc-err', m).textContent = ''; };
      $('#dc-go', m).onclick = async () => {
        const err = $('#dc-err', m);
        const codes = parseCodes($('#dc-codes', m).value);
        if (!file) { err.textContent = 'Bạn chọn file xuất đơn Shopee mới nhất nhé.'; return; }
        if (!codes.length && !shipping) { err.textContent = 'Chưa có đơn Shopee nào đang giao. Dán mã đơn cần kiểm tra nhé.'; return; }
        const go = $('#dc-go', m);
        go.disabled = true;
        go.textContent = 'Đang kiểm tra…';
        try {
          const shopee = await readShopeeOrders(file);
          if (!shopee.length) throw new Error('File không có đơn hàng nào');
          derive();
          const res = reviewDelivery({ orders: S.orders, shopee, codes });
          if (res.complete.length) await store.upsertMany('orders', res.complete.map(({ order }) => ({ ...order, status: 'done' })), { quiet: true });
          m.close();
          openDeliveryResult(res, 'Kết quả kiểm tra đơn đang giao');
        } catch (e) {
          err.textContent = e.code ? `Chưa lưu được: ${describeError(e).text}` : e.message;
          go.disabled = false;
          go.textContent = 'Kiểm tra bằng file Shopee';
        }
      };
    },
  });
}

/** Orders to look up on SPX: the pasted codes (an order code or a tracking code), else every shipping order that has a tracking code. */
function spxTargets(codes) {
  const byKey = new Map();
  for (const o of S.orders) if (o.code) byKey.set(String(o.code).trim().toUpperCase(), o);
  for (const o of S.orders) if (o.tracking && !byKey.has(String(o.tracking).trim().toUpperCase())) byKey.set(String(o.tracking).trim().toUpperCase(), o);
  if (!codes.length) return S.orders.filter((o) => o.status === 'shipping' && o.tracking).map((order) => ({ order, tracking: order.tracking }));
  const seen = new Set();
  const out = [];
  for (const c of codes) {
    const order = byKey.get(c.toUpperCase()) || null;
    if (order && seen.has(order.id)) continue;
    if (order) seen.add(order.id);
    out.push({ order, tracking: order ? order.tracking || (isSpx(c) ? c : '') : c });
  }
  return out;
}

/**
 * The orders of an SPX delivery, each with a link to its SPX page. The shop reads the status there and ticks the ones
 * delivered; the ticked orders become "Hoàn thành". Nothing is changed without a tick.
 */
function openSpxCheck(list) {
  const row = (t, i) => {
    const o = t.order;
    const can = o && o.status !== 'done';
    return `<label class="spx-row ${can ? '' : 'off'}">
      <input type="checkbox" data-spx="${i}" ${can ? '' : 'disabled'} aria-label="Đã giao ${esc(o?.code || t.tracking || '')}">
      <span class="spx-info"><b>${esc(o?.code || '(không có đơn trong app)')}</b> <span class="muted small">${esc(o?.customer || '')}${o?.date ? ' · ' + fmtDate(o.date) : ''}</span>
        <span class="small muted">${t.tracking ? `Mã vận đơn: <b>${esc(t.tracking)}</b>` : 'Chưa có mã vận đơn'}</span></span>
      ${o ? `<span class="chip st-${o.status}">${esc(STATUSES[o.status] || o.status)}</span>` : ''}
      ${isSpx(t.tracking) ? `<a class="btn ghost sm" href="${esc(spxUrl(t.tracking))}" target="_blank" rel="noopener">Tra SPX ↗</a>` : t.tracking ? '<span class="small muted" title="Chỉ tra được mã bắt đầu bằng SPX">không phải mã SPX</span>' : ''}
    </label>`;
  };
  openModal({
    title: `Tra đơn trên SPX (${list.length})`,
    wide: false,
    body: `<p class="muted" style="margin-top:0">Bấm <b>Tra SPX ↗</b> để mở trang theo dõi của từng mã (tab mới). Đơn nào SPX ghi <b>đã giao thành công</b> thì tick vào ô trước đơn, rồi bấm <b>Chuyển sang Hoàn thành</b>. Đơn không tick sẽ không bị đổi.</p>
      <div class="spx-list">${list.map(row).join('')}</div>
      <p class="small muted" id="spx-count" style="margin:8px 0 0">Đã tick 0 đơn</p>`,
    foot: `<button class="btn ghost" data-close2>Đóng</button><button class="btn" id="spx-go" disabled>Chuyển sang Hoàn thành</button>`,
    onMount(m) {
      $('[data-close2]', m).onclick = () => m.requestClose();
      const ticked = () => $$('[data-spx]:checked', m).map((c) => list[+c.dataset.spx].order);
      m.addEventListener('change', (e) => {
        if (e.target.dataset.spx === undefined) return;
        const n = ticked().length;
        $('#spx-count', m).textContent = `Đã tick ${n} đơn`;
        $('#spx-go', m).disabled = !n;
      });
      $('#spx-go', m).onclick = async () => {
        const orders = ticked();
        if (!orders.length) return;
        const go = $('#spx-go', m);
        go.disabled = true;
        go.textContent = 'Đang lưu…';
        try {
          await store.upsertMany('orders', orders.map((o) => ({ ...store.get('orders', o.id), status: 'done' })), { quiet: true });
        } catch (err) {
          go.disabled = false;
          go.textContent = 'Chuyển sang Hoàn thành';
          return notify(`Chưa lưu được: ${describeError(err).text}`);
        }
        m.close();
        openDeliveryResult({ checked: orders.length, complete: orders.map((order) => ({ order })), stillShipping: [], waiting: [], cancelled: [], returned: [], doneButApp: [], already: [], missing: [], notFound: [] }, 'Đơn đã hoàn thành (xem trên SPX)');
      };
    },
  });
}

/** The pop-up after a check: the orders that are now "Hoàn thành" first, then what is left to look at. */
function openDeliveryResult(res, title) {
  const when = (d) => (d ? fmtDate(d) : '');
  const row = ({ order: o }) => `<li><b>${esc(o.code || '—')}</b> <span class="muted">${esc(o.customer || '')}${o.date ? ' · ' + when(o.date) : ''}</span>${o.status && o.status !== 'shipping' && o.status !== 'done' ? ` <span class="chip ${'st-' + o.status}">${esc(STATUSES[o.status] || o.status)}</span>` : ''}</li>`;
  const groups = [
    ['stillShipping', '🚚 Vẫn đang giao', ''],
    ['waiting', '⏳ Shopee chưa giao (chưa có gì để đổi)', ''],
    ['doneButApp', 'ℹ️ Shopee báo hoàn thành nhưng đơn trong app chưa ở giai đoạn Đang giao (chưa đổi, bạn tự chuyển nếu đúng)', 'warn'],
    ['cancelled', '⚠ Shopee báo đã huỷ (chưa đổi, bạn kiểm tra)', 'warn'],
    ['returned', '⚠ Shopee báo trả hàng / hoàn tiền (chưa đổi, bạn kiểm tra)', 'warn'],
    ['already', '✓ Đã ở trạng thái Hoàn thành từ trước', ''],
    ['missing', '❓ Không có trong file Shopee (file cũ quá, hoặc không phải đơn Shopee)', ''],
  ].filter(([k]) => res[k].length);
  const n = res.complete.length;
  openModal({
    title,
    wide: false,
    body: `<div class="dc-head ${n ? 'dc-ok' : ''}">${n ? `✅ <b>${n}</b> đơn đã hoàn thành, đã chuyển sang <b>Hoàn thành</b>` : 'Chưa có đơn nào hoàn thành.'}<span class="muted small"> · đã kiểm tra ${res.checked} đơn</span></div>
      ${n ? `<ul class="dc-list dc-done">${res.complete.map(row).join('')}</ul>` : ''}
      ${groups.map(([k, label, cls]) => `<details class="dc-group ${cls}" ${res[k].length <= 8 ? 'open' : ''}><summary>${esc(label)} <b>(${res[k].length})</b></summary><ul class="dc-list">${res[k].map(row).join('')}</ul></details>`).join('')}
      ${res.notFound.length ? `<details class="dc-group warn" open><summary>❓ Mã không tìm thấy trong app <b>(${res.notFound.length})</b></summary><ul class="dc-list">${res.notFound.map((c) => `<li><b>${esc(c)}</b></li>`).join('')}</ul></details>` : ''}`,
    foot: `<button class="btn" data-close2>Đóng</button>`,
    onMount(m) { $('[data-close2]', m).onclick = () => m.requestClose(); },
  });
}

/* ================= IMPORTS (nhập hàng) ================= */
function itemOf(imp) {
  return imp.kind === 'packaging' ? pack(imp.itemId) : product(imp.itemId);
}
const importLabel = (imp) => (imp.kind === 'packaging' ? pack(imp.itemId)?.name : itemLabel(imp.itemId, imp.variantId));

const importAmount = (i) => num(i.qty) * num(i.unitCost) + num(i.extraFee);

/** Slips of one product written together (same order/day, status, supplier) show as one row. */
function rowsOf(list) {
  const groups = new Map();
  for (const i of list) {
    const key = [i.kind, i.itemId, i.batchId || '', i.date, i.status || 'received', i.receivedDate || '', i.supplier || ''].join('|');
    if (!groups.has(key)) groups.set(key, { key, rows: [] });
    groups.get(key).rows.push(i);
  }
  return [...groups.values()];
}

const TRANSIT_CHIP = { shipping_cn: 'st-pending', customs: 'st-packed', cleared: 'st-designed', shipping_vn: 'st-shipping' };
/** Chip of an ordered slip: where it is on the way (older slips without a stage just say "Đang về"). */
const transitChip = (i) => `<span class="chip ${TRANSIT_CHIP[i.transit] || 'pay-due'}">${esc(TRANSIT_STAGES[i.transit] || 'Đang về')}</span>`;
const pad2 = (n) => String(n).padStart(2, '0');
const fmtStamp = (ms) => { const d = new Date(ms); return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
const stampInput = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
const daysSince = (ms) => Math.max(0, Math.floor((Date.now() - ms) / 86400000));
/** Fields to save for a slip that is on its way at `stage` (or, with no stage, not on its way any more). */
const stageFields = (base, stage) => withTransit(base, stage);
const transitSince = (i) => { const h = transitHistory(i).find((x) => x.stage === i.transit); return h ? ` <span class="small muted">từ ${fmtStamp(h.at)}</span>` : ''; };
const transitOptions = (sel, origin = 'cn') => TRANSIT_BY_ORIGIN[origin].map((k) => `<option value="${k}" ${k === (sel || TRANSIT_BY_ORIGIN[origin][0]) ? 'selected' : ''}>${esc(TRANSIT_STAGES[k])}</option>`).join('');
/** "Where was it ordered" switch of a form, with the stage chooser that follows it (only China has several stages). */
const originField = (prefix, slip) => `<div class="field" id="${prefix}-origin-wrap" style="grid-column:1/-1"><span>Hàng đặt ở đâu</span>
        <div class="seg" id="${prefix}-origin" style="justify-self:start"><button type="button" data-v="cn">Trung Quốc</button><button type="button" data-v="vn">Việt Nam</button></div>
        <span class="small muted" id="${prefix}-origin-note"></span></div>
      <label class="field" id="${prefix}-transit" style="grid-column:1/-1">Hàng đang ở đâu<select name="transit">${transitOptions(slip?.transit, originOf(slip))}</select></label>`;
const syncOrigin = (m, prefix, ordered, origin) => {
  $(`#${prefix}-origin-wrap`, m).hidden = !ordered;
  $$(`#${prefix}-origin button`, m).forEach((b) => b.classList.toggle('on', b.dataset.v === origin));
  $(`#${prefix}-transit`, m).hidden = !ordered || origin === 'vn';
  $(`#${prefix}-origin-note`, m).textContent = origin === 'vn' ? 'Hàng trong nước chỉ có một trạng thái: Đang ship về.' : 'Hàng từ Trung Quốc: Đang ship từ TQ → Chờ thông quan → Đã thông quan.';
};
/** What a form saves for the origin/stage of a slip that is (or is not) still on its way. */
const originFields = (ordered, origin, stage) => ({ origin, transit: ordered ? (origin === 'vn' ? 'shipping_vn' : stage || 'shipping_cn') : '' });
/** Wire the origin switch: switching rebuilds the stage list. */
const wireOrigin = (m, prefix, state, after) => {
  $(`#${prefix}-origin`, m).addEventListener('click', (e) => {
    const v = e.target.dataset.v;
    if (!v) return;
    state.origin = v;
    $(`#${prefix}-transit select`, m).innerHTML = transitOptions('', v);
    after();
  });
};

function importRow(i, child = false) {
  const item = itemOf(i);
  const totalRow = importAmount(i);
  const got = isReceived(i);
  const v = i.kind === 'packaging' ? null : variantOf(i.itemId, i.variantId);
  return `<tr${child ? ' class="sub-row"' : ''}>
    <td>${child ? '' : `${fmtDate(i.date)}<br>`}${child ? '' : got ? `<span class="chip pay-ok">Đã nhận${i.receivedDate ? ' ' + fmtDate(i.receivedDate).slice(0, 5) : ''}</span>` : transitChip(i) + (transitSince(i) ? '<br>' + transitSince(i) : '')}</td>
    <td>${child ? `<span class="item sub">${thumb(v?.image || item?.image, v?.name, 'sm')}${esc(v?.name || importLabel(i) || '(đã xoá)')}</span>` : `<span class="item">${i.kind === 'packaging' ? '' : thumb(v?.image || item?.image, item?.name, 'sm')}<a href="javascript:void 0" data-action="edit-item" data-kind="${i.kind}" data-id="${i.itemId}">${esc(importLabel(i) || '(đã xoá)')}</a></span>`}${i.note && !child ? `<br><span class="small muted">${esc(i.note)}</span>` : ''}</td>
    <td>${child ? '' : `<span class="chip ${i.kind === 'packaging' ? (pack(i.itemId)?.shared ? 'friend' : 'backup') : 'him'}">${i.kind === 'packaging' ? (pack(i.itemId)?.shared ? 'Vận hành' : 'Đóng gói') : 'Sản phẩm'}</span>`}</td>
    <td class="num">${num(i.qty)}</td>
    <td class="num">${money(i.unitCost)}</td>
    <td class="num">${money(i.extraFee)}</td>
    <td class="num">${money(num(i.qty) ? totalRow / num(i.qty) : 0)}</td>
    <td class="num"><b>${money(totalRow)}</b></td>
    <td>${child ? '' : esc(i.supplier || '')}</td>
    <td class="small import-note">${child ? '' : esc(i.note || '')}</td>
    <td style="white-space:nowrap">${got ? '' : `<button class="btn ghost sm" data-action="receive-import" data-id="${i.id}">Đã nhận</button> `}<button class="icon-btn" data-action="edit-import" data-id="${i.id}" title="Sửa phiếu">✎</button><button class="icon-btn del" data-action="del-import" data-id="${i.id}" title="Xoá">🗑</button></td>
  </tr>`;
}

/** One summary row (product, number of variants, totals) that opens into one row per variant. */
function groupRows(g) {
  const rows = g.rows, first = rows[0], item = itemOf(first);
  const open = !!ui.imports.open[g.key];
  const qty = rows.reduce((n, i) => n + num(i.qty), 0);
  const amount = rows.reduce((n, i) => n + importAmount(i), 0);
  const fee = rows.reduce((n, i) => n + num(i.extraFee), 0);
  const costs = new Set(rows.map((i) => num(i.unitCost)));
  const got = isReceived(first);
  const head = `<tr class="group-row">
    <td>${fmtDate(first.date)}<br>${got ? `<span class="chip pay-ok">Đã nhận${first.receivedDate ? ' ' + fmtDate(first.receivedDate).slice(0, 5) : ''}</span>` : transitChip(first) + (transitSince(first) ? '<br>' + transitSince(first) : '')}</td>
    <td><span class="item">${first.kind === 'packaging' ? '' : thumb(item?.image, item?.name, 'sm')}<span><a href="javascript:void 0" data-action="edit-item" data-kind="${first.kind}" data-id="${first.itemId}">${esc(item?.name || '(đã xoá)')}</a><br><button class="link-btn" data-action="toggle-import-group" data-key="${esc(g.key)}" aria-expanded="${open}">${open ? '▾ Ẩn chi tiết' : '▸ Xem chi tiết'} · ${rows.length} phân loại</button></span></span></td>
    <td><span class="chip ${first.kind === 'packaging' ? (pack(first.itemId)?.shared ? 'friend' : 'backup') : 'him'}">${first.kind === 'packaging' ? (pack(first.itemId)?.shared ? 'Vận hành' : 'Đóng gói') : 'Sản phẩm'}</span></td>
    <td class="num"><b>${qty}</b></td>
    <td class="num">${costs.size === 1 ? money(first.unitCost) : '—'}</td>
    <td class="num">${money(fee)}</td>
    <td class="num">${money(qty ? amount / qty : 0)}</td>
    <td class="num"><b>${money(amount)}</b></td>
    <td>${esc(first.supplier || '')}</td>
    <td class="small import-note">${esc([...new Set(rows.map((i) => (i.note || '').trim()).filter(Boolean))].join(' · '))}</td>
    <td style="white-space:nowrap">${got ? '' : `<button class="btn ghost sm" data-action="receive-group" data-ids="${rows.map((i) => i.id).join(',')}">Đã nhận</button> `}<button class="icon-btn" data-action="edit-group" data-ids="${rows.map((i) => i.id).join(',')}" title="Sửa cả nhóm">✎</button><button class="icon-btn del" data-action="del-import-group" data-ids="${rows.map((i) => i.id).join(',')}" title="Xoá cả nhóm">🗑</button></td>
  </tr>`;
  return head + (open ? rows.map((i) => importRow(i, true)).join('') : '');
}

/** What was bought in one month: products by category, packaging tools, shared supplies; with the money of each. */
function openImportSummary() {
  const st = { month: thisMonth(), by: 'order' };
  const pct = (x) => `${(x * 100).toFixed(x && x < 0.1 ? 1 : 0)}%`;
  const statusCell = (r) => (r.ordered && r.received ? `<span class="chip pay-ok">Nhận ${r.received}</span> <span class="chip warn">Đang về ${r.ordered}</span>` : r.ordered ? '<span class="chip warn">Đang về</span>' : '<span class="chip pay-ok">Đã nhận</span>');
  // each category gets its own colour (its place in the shop's category list, so it stays the same); no category = grey
  const catTone = (label) => {
    const i = categoryList().indexOf(label);
    if (i >= 0) return TILE_TONES[i % TILE_TONES.length];
    return label === 'Chưa có danh mục' ? 'none' : toneOf({ name: label });
  };
  const rowHtml = (r) => `<tr><td><b>${esc(r.name)}</b>${r.variants.length ? `<br><span class="small muted">${r.variants.map((v) => `${esc(v.name)} ×${v.qty}`).join(' · ')}</span>` : ''}</td>
    <td class="num">${r.qty}</td><td class="num">${money(r.unit)}</td><td class="num">${money(r.goods)}</td><td class="num">${money(r.fee)}</td><td class="num"><b>${money(r.amount)}</b></td><td>${statusCell(r)}</td></tr>`;
  const bodyHtml = () => {
    const s = summarizeImports({ imports: S.imports, products: S.products, packaging: S.packaging, month: st.month, by: st.by, categoryOrder: categoryList() });
    if (!s.sections.length) return `<div class="empty">Tháng ${esc(st.month.split('-').reverse().join('/'))} chưa có phiếu nhập nào${st.by === 'received' ? ' đã nhận hàng' : ''}.</div>`;
    return `<div class="imp-sum-total"><span>Tổng nhập tháng ${esc(st.month.split('-').reverse().join('/'))}</span><b>${money(s.total.amount)}</b>
        <span class="muted small">${s.total.slips} phiếu · ${s.total.qty} cái · tiền hàng ${money(s.total.goods)} + ship / khác ${money(s.total.fee)}</span></div>
      ${s.sections.map((sec) => `<div class="imp-sec imp-sec-${sec.key}">
        <div class="imp-sec-head"><h3>${esc(sec.label)}</h3><span><b>${money(sec.total.amount)}</b> <span class="muted small">${pct(sec.share)} tổng tháng</span></span></div>
        <div class="table-wrap"><table><thead><tr><th>Tên</th><th class="num">SL</th><th class="num">Vốn / đv</th><th class="num">Tiền hàng</th><th class="num">Ship / khác</th><th class="num">Thành tiền</th><th>Trạng thái</th></tr></thead><tbody>
        ${sec.groups.map((g) => `${g.label ? `<tr class="imp-cat imp-tone-${catTone(g.label)}"><td colspan="5"><span class="imp-cat-name">${esc(g.label)}</span> <span class="imp-cat-count">${g.rows.length} sản phẩm</span></td><td class="num"><b>${money(g.total.amount)}</b></td><td></td></tr>` : ''}${g.rows.map(rowHtml).join('')}`).join('')}
        </tbody></table></div></div>`).join('')}`;
  };
  openModal({
    title: '📊 Tổng hợp nhập hàng theo tháng',
    wide: true,
    body: `<div class="imp-sum-bar">
        <div class="month-nav on"><button class="icon-btn" data-ims-step="-1" aria-label="Tháng trước">‹</button><input type="month" id="ims-month" value="${esc(st.month)}" aria-label="Chọn tháng"><button class="icon-btn" data-ims-step="1" aria-label="Tháng sau">›</button></div>
        <div class="seg" id="ims-by"><button type="button" data-v="order">Theo ngày đặt hàng</button><button type="button" data-v="received">Theo ngày nhận hàng</button></div>
      </div><div id="ims-body"></div>`,
    foot: `<button class="btn ghost" id="ims-csv">⬇ Tải bảng (CSV)</button><button class="btn" data-close2>Đóng</button>`,
    onMount(m) {
      const draw = () => {
        $('#ims-month', m).value = st.month;
        $$('#ims-by button', m).forEach((b) => b.classList.toggle('on', b.dataset.v === st.by));
        $('#ims-body', m).innerHTML = bodyHtml();
      };
      draw();
      m.addEventListener('click', (e) => {
        const step = e.target.closest('[data-ims-step]');
        if (step) { st.month = shiftMonth(st.month, +step.dataset.imsStep); draw(); }
        const by = e.target.closest('#ims-by button');
        if (by) { st.by = by.dataset.v; draw(); }
      });
      $('#ims-month', m).addEventListener('change', (e) => { if (e.target.value) { st.month = e.target.value; draw(); } });
      $('#ims-csv', m).onclick = () => download(`nhap-hang-${st.month}.csv`, toCsv(summaryRows(summarizeImports({ imports: S.imports, products: S.products, packaging: S.packaging, month: st.month, by: st.by, categoryOrder: categoryList() }))), 'text/csv');
      $('[data-close2]', m).onclick = () => m.close();
    },
  });
}

function pageImports() {
  const f = ui.imports;
  const q = normalize(f.q);
  const amountOf = (i) => num(i.qty) * num(i.unitCost) + num(i.extraFee);
  const list = S.imports
    .filter((i) => !f.kind || i.kind === f.kind)
    .filter((i) => !f.status || (f.status === 'received' ? isReceived(i) : !isReceived(i) && (f.status === 'ordered' || i.transit === f.status)))
    .filter((i) => !q || normalize([importLabel(i), i.supplier, i.note].join(' ')).includes(q))
    .sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.updatedAt || 0) - (a.updatedAt || 0));
  const gotTotal = list.filter(isReceived).reduce((n, i) => n + amountOf(i), 0);
  const comingRows = list.filter((i) => !isReceived(i));
  const comingTotal = comingRows.reduce((n, i) => n + amountOf(i), 0);
  // Ordered goods are shown by order (batch): slips written together are received together.
  const batches = new Map();
  for (const i of comingRows) {
    const key = i.batchId || i.id;
    if (!batches.has(key)) batches.set(key, []);
    batches.get(key).push(i);
  }
  const batchList = [...batches.entries()].sort((a, b) => (a[1][0].date || '').localeCompare(b[1][0].date || ''));

  return `
    <div class="page-head">
      <div><h1>Nhập hàng</h1><p>Đặt hàng xong thì ghi phiếu <b>Đang đặt</b>. Khi hàng về, bấm <b>Đã nhận hàng</b> thì mới cộng vào kho. Giá vốn = trung bình có trọng số của hàng đã nhận (đã gồm phí ship nhập).</p></div>
      <div class="actions"><button class="btn ghost" data-action="import-summary" title="Xem trong một tháng đã nhập những gì: sản phẩm theo danh mục, dụng cụ, vật tư">📊 Tổng hợp theo tháng</button><button class="btn" data-action="new-parcel" title="Một kiện gồm nhiều mặt hàng, chia phí ship chung">📦 Kiện nhiều mặt hàng</button><button class="btn pink" data-action="new-import">＋ Phiếu nhập</button></div>
    </div>
    <div class="toolbar">
      <input type="search" id="import-q" placeholder="Tìm mặt hàng, nhà cung cấp…" value="${esc(f.q)}">
      <div class="seg">${[['', 'Tất cả'], ['product', 'Sản phẩm'], ['packaging', 'Dụng cụ đóng gói']].map(([k, v]) => `<button data-import-kind="${k}" class="${f.kind === k ? 'on' : ''}">${v}</button>`).join('')}</div>
      <div class="seg">${[['', 'Mọi tình trạng'], ['ordered', 'Tất cả đang về'], ...Object.entries(TRANSIT_STAGES).map(([k, v]) => [k, k === 'shipping_vn' ? 'Đang ship về (VN)' : v]), ['received', 'Đã nhận']].map(([k, v]) => `<button data-import-status="${k}" class="${f.status === k ? 'on' : ''}">${v}</button>`).join('')}</div>
      <span class="muted small" style="margin-left:auto">${list.length} phiếu · Đã nhận ${money(gotTotal)}${comingTotal ? ` · Đang về ${money(comingTotal)}` : ''}</span>
    </div>
    ${batchList.length ? `<section class="card inbound-card" aria-labelledby="inbound-title">
      <div class="inbound-title"><h3 id="inbound-title">Hàng đang về</h3><span class="muted small">${batchList.length} lô · tiền đã đặt ${money(comingTotal)} · chưa tính vào kho, giá vốn và chi phí</span></div>
      <div class="inbound-list">${batchList.map(([key, rows]) => {
        const first = rows[0];
        return `<div class="inbound">
          <div class="inbound-head">
            <div><b>Đặt ngày ${fmtDate(first.date)}</b>${first.supplier ? ` · ${esc(first.supplier)}` : ''}<br><span class="small muted">${rows.length} mặt hàng · ${money(rows.reduce((n, i) => n + amountOf(i), 0))}</span></div>
            <button class="btn sm" data-action="receive-batch" data-batch="${esc(key)}">Đã nhận hàng</button>
          </div>
          ${originOf(first) === 'vn'
            ? `<div class="inbound-stage">${transitChip(first)}<span class="small muted">Hàng đặt trong nước</span></div>`
            : `<label class="inbound-stage">${transitChip(first)}<select data-batch-transit="${esc(key)}" aria-label="Hàng đang ở đâu">${transitOptions(first.transit)}</select></label>`}
          ${first.transit === 'shipping_cn' || first.transit === 'shipping_vn' ? `<p class="small muted" style="margin:0">Đang ship từ ngày đặt hàng ${fmtDate(first.date)}${daysSince(Date.parse(first.date)) ? ` · ${daysSince(Date.parse(first.date))} ngày nay` : ''}</p>` : transitHistory(first).length ? `<ul class="transit-log">${transitHistory(first).map((h) => `<li${h.stage === first.transit ? ' class="now"' : ''}><span>${esc(h.label)}</span><input type="datetime-local" data-batch-at="${esc(key)}" data-stage="${h.stage}" value="${stampInput(h.at)}" aria-label="Thời điểm ${esc(h.label)}">${h.stage === first.transit ? `<span class="small muted">${daysSince(h.at) ? daysSince(h.at) + ' ngày nay' : 'hôm nay'}</span>` : ''}</li>`).join('')}</ul>` : '<p class="small muted" style="margin:0">Chưa có mốc thời gian. Mốc được ghi khi chuyển sang Chờ thông quan.</p>'}
          <ul class="inbound-items">${rowsOf(rows).map((g) => {
            const f = g.rows[0], it = itemOf(f), q = g.rows.reduce((n, i) => n + num(i.qty), 0);
            const label = `<span class="item">${f.kind === 'packaging' ? '' : thumb(it?.image, it?.name, 'sm')}${esc(it?.name || '(đã xoá)')}</span><b>×${q}</b>`;
            if (g.rows.length === 1) return `<li>${f.variantId ? `<span class="item">${thumb(variantOf(f.itemId, f.variantId)?.image || it?.image, it?.name, 'sm')}${esc(importLabel(f))}</span><b>×${q}</b>` : label}</li>`;
            return `<li class="has-sub"><details><summary>${label}<span class="small muted">${g.rows.length} phân loại</span></summary><ul>${g.rows.map((i) => `<li><span>${esc(variantOf(i.itemId, i.variantId)?.name || importLabel(i))}</span><b>×${num(i.qty)}</b></li>`).join('')}</ul></details></li>`;
          }).join('')}</ul>
          ${first.note ? `<div class="small muted">${esc(first.note)}</div>` : ''}
        </div>`;
      }).join('')}</div>
    </section>` : ''}
    <div class="card table-wrap">
      ${list.length ? `<table>
        <thead><tr><th>Ngày đặt</th><th>Mặt hàng</th><th>Loại</th><th class="num">SL</th><th class="num">Giá nhập/đv</th><th class="num">Phí ship/khác</th><th class="num">Vốn/đv</th><th class="num">Thành tiền</th><th>Nhà cung cấp</th><th>Ghi chú</th><th></th></tr></thead>
        <tbody>${rowsOf(list).map((g) => g.rows.length === 1 ? importRow(g.rows[0]) : groupRows(g)).join('')}</tbody>
      </table>` : '<div class="empty">Chưa có phiếu nhập nào.</div>'}
    </div>`;
}

/**
 * Goods arrived: mark the given ordered slips as received, with the date and the quantity that really came.
 * A line left at 0 stays on its way. Only now does the stock grow.
 */
function openReceiveDialog(ids) {
  const rows = ids.map((id) => store.get('imports', id)).filter((i) => i && !isReceived(i));
  if (!rows.length) return;
  openModal({
    title: rows.length > 1 ? `Nhận hàng: lô ${rows.length} mặt hàng` : 'Nhận hàng',
    wide: false,
    body: `<form id="recv-form" class="form-grid" style="grid-template-columns:1fr" onsubmit="return false">
      <label class="field">Ngày nhận hàng<input type="date" name="date" value="${today()}" required></label>
      <div class="vqty">
        <div class="vqty-head"><span>Mặt hàng</span><span>Đặt</span><span>Thực nhận</span></div>
        ${rows.map((i, k) => `<div class="vqty-row">
          <span class="item">${i.kind === 'packaging' ? '' : thumb(variantOf(i.itemId, i.variantId)?.image || itemOf(i)?.image, itemOf(i)?.name, 'sm')}<b>${esc(importLabel(i) || '(đã xoá)')}</b></span>
          <span class="muted">${num(i.qty)}</span>
          <span class="vqty-in"><input type="number" min="0" step="any" data-rq="${k}" value="${num(i.qty)}" aria-label="Thực nhận ${esc(importLabel(i))}"></span>
        </div>`).join('')}
      </div>
      <label class="check" id="rest-wrap" hidden><input type="checkbox" id="keep-rest"> Phần chưa về vẫn đang chờ (giữ phiếu đang về cho số còn thiếu)</label>
      <div class="summary" id="recv-sum"></div>
      <p class="small muted">Dòng nhập 0 vẫn ở trạng thái đang về. Hàng nhận xong mới cộng vào tồn kho, giá vốn và chi phí. Số lượng ghi là số thực nhận, giá mỗi cái giữ nguyên.</p>
    </form>`,
    foot: `<button class="btn ghost" data-close2>Huỷ</button><button class="btn" id="recv-save">Nhập kho</button>`,
    onMount(m) {
      const qtys = () => $$('[data-rq]', m).map((el) => num(el.value));
      const sync = () => {
        const got = qtys();
        $('#rest-wrap', m).hidden = !rows.some((i, k) => got[k] > 0 && got[k] < num(i.qty));
        const lines = got.filter((n) => n > 0).length;
        const money$ = rows.reduce((n, i, k) => n + (got[k] > 0 ? got[k] * num(i.unitCost) + num(i.extraFee) : 0), 0);
        $('#recv-sum', m).innerHTML = `<div><span>Nhập kho</span><b>${lines} / ${rows.length} mặt hàng</b></div><div><span>Tiền nhập (đã nhận)</span><b>${money(money$)}</b></div>`;
      };
      m.addEventListener('input', sync);
      sync();
      $('[data-close2]', m).onclick = () => m.close();
      $('#recv-save', m).onclick = async () => {
        const date = $('#recv-form', m).elements.date.value || today();
        const got = qtys();
        const keep = $('#keep-rest', m).checked;
        const docs = [];
        let received = 0;
        rows.forEach((i, k) => {
          const n = got[k];
          if (!(n > 0)) return;
          received += 1;
          docs.push({ ...i, status: 'received', receivedDate: date, qty: n, ...stageFields(i, '') });
          if (keep && n < num(i.qty)) {
            docs.push({ kind: i.kind, itemId: i.itemId, variantId: i.variantId || '', date: i.date, qty: num(i.qty) - n, unitCost: i.unitCost, extraFee: 0, supplier: i.supplier || '', note: i.note || '', status: 'ordered', origin: originOf(i), ...stageFields(i, i.transit || (originOf(i) === 'vn' ? 'shipping_vn' : 'shipping_cn')), batchId: i.batchId || i.id });
          }
        });
        if (!received) return toast('Nhập số lượng thực nhận cho ít nhất 1 dòng');
        await store.upsertMany('imports', docs);
        m.close();
        toast(`Đã nhập kho ${received} mặt hàng ✓`);
      };
    },
  });
}

/**
 * One parcel with several products/supplies and one shared shipping fee: the fee is split across the
 * lines (by quantity or by goods value) and saved as one import slip per line, in one order (batch).
 */
function openParcelForm() {
  const blank = () => ({ ref: '', variantId: '', qty: 1, unitCost: 0 });
  const lines = [blank(), blank()];
  const st = { status: 'ordered', mode: 'qty', origin: ui.lastOrigin || 'cn' };
  const refOptions = (sel) => `<option value="">— chọn mặt hàng —</option>
    <optgroup label="Sản phẩm">${S.products.filter((p) => !isCombo(p)).map((p) => `<option value="product:${esc(p.id)}" ${sel === 'product:' + p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</optgroup>
    <optgroup label="Dụng cụ đóng gói">${S.packaging.map((k) => `<option value="packaging:${esc(k.id)}" ${sel === 'packaging:' + k.id ? 'selected' : ''}>${esc(k.name)}</option>`).join('')}</optgroup>`;
  const prodOf = (l) => (l.ref.startsWith('product:') ? product(l.ref.slice(8)) : null);

  openModal({
    title: 'Kiện nhiều mặt hàng · chia phí ship chung',
    wide: false,
    body: `<form id="parcel-form" class="form-grid" style="grid-template-columns:1fr 1fr" onsubmit="return false">
      <label class="field">Ngày đặt hàng<input type="date" name="date" value="${today()}" required></label>
      <label class="field">Nhà cung cấp<input name="supplier"></label>
      <div class="field" style="grid-column:1/-1"><span>Tình trạng hàng</span>
        <div class="seg" id="pc-status" style="justify-self:start"><button type="button" data-v="ordered">Đang đặt, chờ hàng về</button><button type="button" data-v="received">Đã nhận, nhập kho</button></div>
      </div>
      ${originField('pc', null)}
      <label class="field" id="pc-recv" style="grid-column:1/-1" hidden>Ngày nhận hàng<input type="date" name="receivedDate" value="${today()}"></label>
      <div id="pc-lines" style="grid-column:1/-1"></div>
      <button type="button" class="btn ghost sm" id="pc-add" style="justify-self:start">＋ Thêm mặt hàng</button><span></span>
      <label class="field">Tổng phí ship cả kiện<input type="number" min="0" step="any" name="fee" value="0"></label>
      <div class="field"><span>Chia phí ship theo</span><div class="seg" id="pc-mode" style="justify-self:start"><button type="button" data-v="qty">Số lượng</button><button type="button" data-v="value">Giá trị hàng</button></div></div>
      <label class="field" style="grid-column:1/-1">Ghi chú<input name="note" placeholder="VD: gộp kiện nặng"></label>
      <div class="summary" style="grid-column:1/-1" id="pc-sum"></div>
    </form>`,
    foot: `<button class="btn ghost" data-close2>Huỷ</button><button class="btn" id="pc-save">Lưu kiện</button>`,
    onMount(m) {
      const form = $('#parcel-form', m);
      const shares = () => allocateShipping(num(form.fee.value), lines, st.mode);
      const drawLines = () => {
        $('#pc-lines', m).innerHTML = `<div class="parcel-lines">${lines.map((l, i) => {
          const p = prodOf(l);
          return `<div class="parcel-line" data-i="${i}">
            <select data-f="ref" aria-label="Mặt hàng">${refOptions(l.ref)}</select>
            ${p && hasVariants(p) ? `<select data-f="variantId" aria-label="Phân loại"><option value="">— phân loại —</option>${p.variants.map((v) => `<option value="${esc(v.id)}" ${v.id === l.variantId ? 'selected' : ''}>${esc(v.name)}</option>`).join('')}</select>` : '<span></span>'}
            <input type="number" min="0" step="any" data-f="qty" value="${num(l.qty)}" aria-label="Số lượng" placeholder="SL">
            <input type="number" min="0" step="any" data-f="unitCost" value="${num(l.unitCost)}" aria-label="Giá nhập" placeholder="Giá nhập">
            <button type="button" class="icon-btn del" data-rm="${i}" title="Bỏ dòng">✕</button>
            <span class="small muted parcel-share" data-share="${i}"></span>
          </div>`;
        }).join('')}</div>`;
      };
      const sync = () => {
        $$('#pc-status button', m).forEach((b) => b.classList.toggle('on', b.dataset.v === st.status));
        $$('#pc-mode button', m).forEach((b) => b.classList.toggle('on', b.dataset.v === st.mode));
        $('#pc-recv', m).hidden = st.status !== 'received';
        syncOrigin(m, 'pc', st.status === 'ordered', st.origin);
        const sh = shares();
        let goods = 0, qty = 0;
        lines.forEach((l, i) => {
          goods += num(l.qty) * num(l.unitCost);
          qty += num(l.qty);
          const el = $(`[data-share="${i}"]`, m);
          if (el) el.textContent = num(l.qty) ? `Ship ${money(sh[i])} → vốn ${money(num(l.unitCost) + sh[i] / num(l.qty))}/cái` : '';
        });
        const fee = num(form.fee.value);
        $('#pc-sum', m).innerHTML = `<div><span>Tổng số lượng</span><b>${qty}</b></div><div><span>Tiền hàng</span><b>${money(goods)}</b></div><div><span>Phí ship</span><b>${money(fee)}</b></div><div><span>Tổng tiền</span><b>${money(goods + fee)}</b></div>`;
      };
      drawLines();
      sync();
      wireOrigin(m, 'pc', st, sync);
      m.addEventListener('click', (e) => {
        const seg = e.target.closest('#pc-status [data-v], #pc-mode [data-v]');
        if (seg) { st[seg.parentElement.id === 'pc-mode' ? 'mode' : 'status'] = seg.dataset.v; sync(); }
        if (e.target.id === 'pc-add') { lines.push(blank()); drawLines(); sync(); }
        const rm = e.target.closest('[data-rm]');
        if (rm && lines.length > 1) { lines.splice(+rm.dataset.rm, 1); drawLines(); sync(); }
      });
      m.addEventListener('input', (e) => {
        const row = e.target.closest('.parcel-line');
        if (row) {
          const l = lines[+row.dataset.i], f = e.target.dataset.f;
          l[f] = e.target.value;
          if (f === 'ref') {
            l.variantId = '';
            const p = prodOf(l);
            if (!num(l.unitCost)) l.unitCost = p ? num(costs.product[p.id]) : num(costs.packaging[l.ref.slice(10)]);
            drawLines();
          }
        }
        sync();
      });
      $('[data-close2]', m).onclick = () => m.close();
      $('#pc-save', m).onclick = async () => {
        if (!form.reportValidity()) return;
        if (lines.some((l) => !l.ref)) return toast('Chọn mặt hàng cho mọi dòng (hoặc bỏ dòng trống)');
        if (lines.some((l) => !(num(l.qty) > 0))) return toast('Số lượng phải lớn hơn 0');
        if (lines.some((l) => { const p = prodOf(l); return p && hasVariants(p) && !l.variantId; })) return toast('Chọn phân loại cho sản phẩm có phân loại');
        const d = formData(form);
        const sh = shares();
        const batchId = uid();
        const docs = lines.map((l, i) => {
          const at = l.ref.indexOf(':');
          const kind = l.ref.slice(0, at), itemId = l.ref.slice(at + 1);
          return {
            kind, itemId, variantId: kind === 'product' ? l.variantId || '' : '', date: d.date, qty: num(l.qty), unitCost: num(l.unitCost),
            extraFee: sh[i], supplier: (d.supplier || '').trim(), note: (d.note || '').trim(), batchId,
            status: st.status, receivedDate: st.status === 'received' ? (d.receivedDate || today()) : '',
            ...stageFields({}, originFields(st.status === 'ordered', st.origin, d.transit).transit), origin: st.origin,
          };
        });
        ui.lastOrigin = st.origin;
        await store.upsertMany('imports', docs);
        m.close();
        toast(st.status === 'received' ? `Đã nhập kho ${docs.length} dòng, phí ship đã chia 📦` : `Đã ghi kiện ${docs.length} dòng. Hàng về thì bấm “Đã nhận hàng”`);
      };
    },
  });
}

/**
 * Edit all the slips of one product written together (its variants) in one form, like when importing:
 * one quantity per variant, shared date/status/price/supplier, and the shipping fee re-split by quantity.
 */
function openGroupEdit(ids) {
  const slips = ids.map((id) => store.get('imports', id)).filter(Boolean);
  if (!slips.length) return;
  const first = slips[0];
  const p = first.kind === 'packaging' ? null : product(first.itemId);
  const label = (first.kind === 'packaging' ? pack(first.itemId)?.name : p?.name) || '(đã xoá)';
  // one row per variant of the product (also those not in this order yet), plus unclassified slips if any
  const rows = (p && hasVariants(p) ? p.variants.map((v) => ({ variantId: v.id, name: v.name, image: v.image })) : []);
  if (slips.some((i) => !i.variantId) || !rows.length) rows.unshift({ variantId: '', name: rows.length ? 'Chưa phân loại' : 'Tất cả', image: p?.image });
  for (const r of rows) {
    r.slips = slips.filter((i) => (i.variantId || '') === r.variantId);
    r.qty = r.slips.reduce((n, i) => n + num(i.qty), 0);
  }
  const costs0 = new Set(slips.map((i) => num(i.unitCost)));
  const st = { status: first.status || 'received', origin: originOf(first) };
  const feeNow = slips.reduce((n, i) => n + num(i.extraFee), 0);

  openModal({
    title: `Sửa cả nhóm · ${esc(label)}`,
    wide: false,
    body: `<form id="ge-form" class="form-grid" style="grid-template-columns:1fr 1fr" onsubmit="return false">
      <label class="field">Ngày đặt hàng<input type="date" name="date" value="${esc(first.date)}" required></label>
      <label class="field">Nhà cung cấp<input name="supplier" value="${esc(first.supplier || '')}"></label>
      <div class="field" style="grid-column:1/-1"><span>Tình trạng hàng</span>
        <div class="seg" id="ge-status" style="justify-self:start"><button type="button" data-v="ordered">Đang đặt, chờ hàng về</button><button type="button" data-v="received">Đã nhận, nhập kho</button></div>
      </div>
      ${originField('ge', first)}
      <label class="field" id="ge-recv" style="grid-column:1/-1">Ngày nhận hàng<input type="date" name="receivedDate" value="${esc(first.receivedDate || today())}"></label>
      <div class="vqty cost" style="grid-column:1/-1">
        <div class="vqty-head"><span>Phân loại</span><span>Đang có</span><span>Số lượng</span><span>Giá nhập</span></div>
        ${rows.map((r, i) => `<div class="vqty-row">
          <span class="item">${p ? thumb(r.image, r.name, 'sm') : ''}<b>${esc(r.name)}</b></span>
          <span class="muted">${r.variantId ? vStock(first.itemId, r.variantId) : ''}</span>
          <span class="vqty-in"><input type="number" min="0" step="any" data-gq="${i}" value="${r.qty}" aria-label="Số lượng ${esc(r.name)}"></span>
          <span class="vqty-in"><input type="number" min="0" step="any" data-gc="${i}" value="${r.slips[0] ? num(r.slips[0].unitCost) : num(first.unitCost)}" aria-label="Giá nhập ${esc(r.name)}"></span>
        </div>`).join('')}
      </div>
      <label class="field">Đặt chung một giá cho mọi phân loại <span class="muted small">(tuỳ chọn)</span><input type="number" min="0" step="any" name="unitCost" value="" placeholder="Để trống = giữ giá từng phân loại"></label>
      <label class="field">Phí ship / khác (cả nhóm)<input type="number" min="0" step="any" name="extraFee" value="${feeNow}"></label>
      <label class="field" style="grid-column:1/-1">Ghi chú<input name="note" value="${esc(first.note || '')}"></label>
      <div class="summary" style="grid-column:1/-1" id="ge-sum"></div>
      <p class="small muted" style="grid-column:1/-1;margin:0">Phí ship được chia lại theo số lượng. Đặt số lượng 0 để bỏ phân loại đó khỏi nhóm.</p>
    </form>`,
    foot: `<button class="btn ghost" data-close2>Huỷ</button><button class="btn" id="ge-save">Lưu</button>`,
    onMount(m) {
      const form = $('#ge-form', m);
      const qtys = () => $$('[data-gq]', m).map((el) => num(el.value));
      // each variant's own price; a price typed in the "one price for all" box wins over them
      const rowPrice = (i) => (form.unitCost.value !== '' ? num(form.unitCost.value) : num($(`[data-gc="${i}"]`, m).value));
      const sync = () => {
        $$('#ge-status button', m).forEach((b) => b.classList.toggle('on', b.dataset.v === st.status));
        $('#ge-recv', m).hidden = st.status !== 'received';
        syncOrigin(m, 'ge', st.status === 'ordered', st.origin);
        const q = qtys();
        const total = q.reduce((a, b) => a + b, 0);
        const goods = rows.reduce((n, r, i) => n + q[i] * rowPrice(i), 0);
        const fee = num(form.extraFee.value);
        $('#ge-sum', m).innerHTML = `<div><span>Tổng số lượng</span><b>${total}</b></div><div><span>Thành tiền</span><b>${money(goods + fee)}</b></div><div><span>Vốn / đơn vị</span><b>${money(total ? (goods + fee) / total : 0)}</b></div>`;
      };
      sync();
      wireOrigin(m, 'ge', st, sync);
      m.addEventListener('input', sync);
      $('#ge-status', m).onclick = (e) => { if (e.target.dataset.v) { st.status = e.target.dataset.v; sync(); } };
      $('[data-close2]', m).onclick = () => m.close();
      $('#ge-save', m).onclick = async () => {
        if (!form.reportValidity()) return;
        const q = qtys();
        if (!q.some((n) => n > 0)) return toast('Cần ít nhất 1 phân loại có số lượng, hoặc xoá cả nhóm');
        const d = formData(form);
        const fees = splitFee(num(d.extraFee), q);
        const common = {
          date: d.date, supplier: (d.supplier || '').trim(), note: (d.note || '').trim(),
          status: st.status, receivedDate: st.status === 'received' ? (d.receivedDate || today()) : '',
          ...originFields(st.status === 'ordered', st.origin, d.transit),
        };
        const stageOf = (base) => stageFields(base, common.transit);
        const save = [], drop = [];
        rows.forEach((r, i) => {
          const keep = r.slips[0];
          r.slips.slice(1).forEach((x) => drop.push(x.id)); // duplicates of the same variant merge into one
          if (!(q[i] > 0)) { if (keep) drop.push(keep.id); return; }
          const unitCost = rowPrice(i);
          if (keep) save.push({ ...keep, ...common, ...stageOf(keep), unitCost, qty: q[i], extraFee: fees[i] });
          else save.push({ kind: first.kind, itemId: first.itemId, variantId: r.variantId, batchId: first.batchId, ...common, ...stageOf(first), unitCost, qty: q[i], extraFee: fees[i] });
        });
        await store.upsertMany('imports', save);
        for (const id of drop) await store.remove('imports', id);
        m.close();
        toast('Đã cập nhật cả nhóm ✓');
      };
    },
  });
}

function openImportForm(existing, preset = {}) {
  const imp = existing ? { ...existing, status: existing.status || 'received' } : {
    kind: preset.kind || ui.imports.kind || 'product', itemId: preset.itemId || '', variantId: '',
    date: today(), qty: 1, unitCost: 0, extraFee: 0, supplier: '', note: '', status: 'ordered',
  };
  // New import of a product: one quantity per variant (e.g. each colour of a trophy).
  // rows: [{ variantId, name, image, qty, isNew }]
  let rows = [];
  const loadRows = () => {
    const p = product(imp.itemId);
    rows = imp.kind === 'product' && hasVariants(p)
      ? p.variants.map((v) => ({ variantId: v.id, name: v.name, image: v.image, qty: 0 }))
      : [];
  };
  if (!existing) loadRows();
  const itemOptions = (kind, sel) => options(kind === 'packaging' ? S.packaging.filter((k) => !k.linkProduct) : S.products.filter((p) => !isCombo(p)), sel, '— chọn —') + '<option value="__new">＋ Mặt hàng mới…</option>';

  openModal({
    title: existing ? 'Sửa phiếu nhập' : 'Phiếu nhập hàng',
    wide: false,
    body: `<form id="import-form" class="form-grid" style="grid-template-columns:1fr 1fr">
      <label class="field">Loại<select name="kind" ${existing ? 'disabled' : ''}><option value="product" ${imp.kind !== 'packaging' ? 'selected' : ''}>Sản phẩm</option><option value="packaging" ${imp.kind === 'packaging' ? 'selected' : ''}>Dụng cụ đóng gói</option></select></label>
      <label class="field">Ngày đặt hàng<input type="date" name="date" value="${esc(imp.date)}" required></label>
      <div class="field" style="grid-column:1/-1"><span>Tình trạng hàng</span>
        <div class="seg" id="imp-status" style="justify-self:start">
          <button type="button" data-v="ordered">Đang đặt, chờ hàng về</button>
          <button type="button" data-v="received">Đã nhận, nhập kho</button>
        </div>
        <span class="small muted" id="imp-status-note"></span>
      </div>
      ${originField('tw', imp)}
      <label class="field" id="recv-wrap" style="grid-column:1/-1">Ngày nhận hàng<input type="date" name="receivedDate" value="${esc(imp.receivedDate || (imp.status === 'received' ? imp.date : today()))}"></label>
      <label class="field" style="grid-column:1/-1">Mặt hàng<select name="itemId" required>${itemOptions(imp.kind, imp.itemId)}</select></label>
      <label class="field" style="grid-column:1/-1" id="new-item-wrap" hidden>Tên mặt hàng mới<input name="newName" placeholder="VD: Cúp pha lê mini"></label>
      <div id="qty-area" style="grid-column:1/-1"></div>
      <label class="field">Giá nhập / đơn vị<input type="number" min="0" step="any" name="unitCost" value="${num(imp.unitCost)}" required></label>
      <label class="field">Phí ship / phí khác (cả lô)<input type="number" min="0" step="any" name="extraFee" value="${num(imp.extraFee)}"></label>
      <label class="field">Nhà cung cấp<input name="supplier" value="${esc(imp.supplier)}"></label>
      <label class="field">Ghi chú<input name="note" value="${esc(imp.note)}"></label>
      <div class="summary" style="grid-column:1/-1" id="imp-sum"></div>
    </form>`,
    foot: `${existing ? '<button class="btn danger" id="imp-del" style="margin-right:auto">Xoá phiếu</button>' : ''}<button class="btn ghost" data-close2>Huỷ</button><button class="btn" id="imp-save">Lưu</button>`,
    onMount(m) {
      const form = $('#import-form', m);
      const stt = { status: imp.status, origin: existing ? originOf(existing) : ui.lastOrigin || 'cn' };
      const drawStatus = () => {
        $$('#imp-status button', m).forEach((b) => b.classList.toggle('on', b.dataset.v === stt.status));
        $('#recv-wrap', m).hidden = stt.status !== 'received';
        syncOrigin(m, 'tw', stt.status === 'ordered', stt.origin);
        $('#imp-status-note', m).textContent = stt.status === 'received'
          ? 'Cộng vào tồn kho, giá vốn và chi phí ngay.'
          : 'Chưa tính vào tồn kho, giá vốn và chi phí. Khi hàng về, bấm “Đã nhận hàng” ở trang Nhập hàng.';
      };
      $('#imp-status', m).onclick = (e) => { if (e.target.dataset.v) { stt.status = e.target.dataset.v; drawStatus(); } };
      drawStatus();
      wireOrigin(m, 'tw', stt, drawStatus);
      // a variant's own price when typed, else the common price box
      const rowCost = (r, common) => (r.cost === '' || r.cost == null ? num(common) : num(r.cost));
      const totalQty = () => (rows.length ? rows.reduce((s, r) => s + num(r.qty), 0) : num(form.qty?.value));

      const drawQty = () => {
        const p = product(imp.itemId);
        const area = $('#qty-area', m);
        if (existing) {
          // Editing one saved row: its quantity, plus which variant it belongs to.
          area.innerHTML = `<div class="form-grid" style="grid-template-columns:1fr 1fr">
            ${imp.kind === 'product' && hasVariants(p) ? `<label class="field">Phân loại<select name="variantId">
              <option value="">— chưa phân loại —</option>${p.variants.map((v) => `<option value="${esc(v.id)}" ${v.id === imp.variantId ? 'selected' : ''}>${esc(v.name)}</option>`).join('')}
            </select></label>` : ''}
            <label class="field">Số lượng<input type="number" min="0" name="qty" value="${num(imp.qty)}" required></label>
          </div>`;
          return;
        }
        if (imp.kind === 'packaging' || !rows.length) {
          area.innerHTML = `<div class="form-grid" style="grid-template-columns:1fr 1fr;align-items:end">
            <label class="field">Số lượng<input type="number" min="0" name="qty" value="${num(imp.qty)}" required></label>
            ${imp.kind === 'product' ? '<button type="button" class="btn ghost sm" id="split-variants" style="justify-self:start">＋ Chia theo phân loại (màu, size…)</button>' : ''}
          </div>`;
          return;
        }
        area.innerHTML = `<div class="vqty cost">
          <div class="vqty-head"><span>Phân loại</span><span>Đang có</span><span>Số lượng nhập</span><span>Giá nhập</span></div>
          ${rows.map((r, i) => `<div class="vqty-row" data-row="${i}">
            <span class="item">${thumb(r.image, r.isNew ? '+' : r.name, 'sm')}${r.isNew
              ? `<input data-rf="name" value="${esc(r.name)}" placeholder="VD: Màu đỏ" aria-label="Tên phân loại" required>`
              : `<b>${esc(r.name)}</b>`}</span>
            <span class="muted">${r.isNew ? 'mới' : vStock(imp.itemId, r.variantId)}</span>
            <span class="vqty-in"><input type="number" min="0" data-rf="qty" value="${num(r.qty)}" aria-label="Số lượng ${esc(r.name)}"></span>
            <span class="vqty-in"><input type="number" min="0" step="any" data-rf="cost" value="${r.cost ?? ''}" placeholder="giá chung" aria-label="Giá nhập ${esc(r.name)}">
              ${r.isNew ? `<button type="button" class="icon-btn del" data-rm="${i}" title="Bỏ phân loại này">✕</button>` : ''}</span>
          </div>`).join('')}
          <button type="button" class="btn ghost sm" id="add-variant-row">＋ Thêm phân loại mới</button>
          <p class="small muted" style="margin:0">Mỗi phân loại có thể có giá nhập riêng. Để trống ô giá thì dùng “Giá nhập / đơn vị” ở dưới.</p>
        </div>`;
      };

      const sync = () => {
        const d = formData(form);
        $('#new-item-wrap', m).hidden = d.itemId !== '__new';
        const qty = totalQty();
        const goods = rows.length ? rows.reduce((n, r) => n + num(r.qty) * rowCost(r, d.unitCost), 0) : qty * num(d.unitCost);
        const total = goods + num(d.extraFee);
        $('#imp-sum', m).innerHTML = `<div><span>Tổng số lượng</span><b>${qty}</b></div><div><span>Thành tiền</span><b>${money(total)}</b></div><div><span>Vốn / đơn vị</span><b>${money(qty ? total / qty : 0)}</b></div>`;
      };
      const redraw = () => { drawQty(); sync(); };

      form.kind.onchange = () => {
        imp.kind = form.kind.value;
        imp.itemId = '';
        rows = [];
        form.itemId.innerHTML = itemOptions(imp.kind, '');
        redraw();
      };
      form.itemId.onchange = () => {
        imp.itemId = form.itemId.value === '__new' ? '' : form.itemId.value;
        if (!existing) loadRows();
        redraw();
      };
      $('#qty-area', m).addEventListener('input', (e) => {
        const rowEl = e.target.closest('[data-row]');
        if (rowEl) rows[+rowEl.dataset.row][e.target.dataset.rf] = e.target.dataset.rf === 'qty' ? num(e.target.value) : e.target.value;
        if (e.target.name === 'qty') imp.qty = num(e.target.value);
        sync();
      });
      $('#qty-area', m).addEventListener('click', (e) => {
        if (e.target.id === 'split-variants' || e.target.id === 'add-variant-row') {
          rows.push({ name: '', qty: 0, isNew: true });
          redraw();
          $(`[data-row="${rows.length - 1}"] [data-rf="name"]`, m)?.focus();
        }
        const rm = e.target.closest('[data-rm]');
        if (rm) { rows.splice(+rm.dataset.rm, 1); redraw(); }
      });
      form.addEventListener('input', (e) => { if (!e.target.closest('#qty-area')) sync(); });
      form.addEventListener('change', sync);
      redraw();
      $('[data-close2]', m).onclick = () => m.close();
      if (existing) $('#imp-del', m).onclick = async () => { if (await ask('Xoá phiếu nhập này?')) { await store.remove('imports', existing.id); m.close(); } };

      $('#imp-save', m).onclick = async () => {
        if (!form.reportValidity()) return;
        const d = formData(form);
        const kind = existing ? imp.kind : d.kind;
        const common = {
          kind, date: d.date, unitCost: num(d.unitCost), supplier: d.supplier.trim(), note: d.note.trim(),
          status: stt.status, receivedDate: stt.status === 'received' ? (d.receivedDate || today()) : '',
          ...originFields(stt.status === 'ordered', stt.origin, d.transit),
        };
        ui.lastOrigin = stt.origin;

        if (existing) {
          await store.upsert('imports', { ...imp, ...common, ...stageFields(imp, common.transit), variantId: d.variantId || '', qty: num(d.qty), extraFee: num(d.extraFee) });
          m.close();
          return toast(stt.status === 'received' ? 'Đã cập nhật phiếu nhập' : 'Đã cập nhật phiếu (đang chờ hàng về)');
        }

        const filled = rows.filter((r) => num(r.qty) > 0);
        if (rows.length && !filled.length) return toast('Nhập số lượng cho ít nhất 1 phân loại');
        if (rows.some((r) => r.isNew && !r.name.trim())) return toast('Đặt tên cho phân loại mới');

        // Create the product, or add the new variants to it.
        let itemId = d.itemId;
        const coll = kind === 'packaging' ? 'packaging' : 'products';
        const newVariants = rows.filter((r) => r.isNew).map((r) => {
          r.variantId = uid();
          return { id: r.variantId, name: r.name.trim(), sku: '', image: '', adjust: 0 };
        });
        if (itemId === '__new') {
          if (!d.newName.trim()) return toast('Nhập tên mặt hàng mới');
          const item = await store.upsert(coll, {
            name: d.newName.trim(),
            ...(coll === 'products' ? { category: 'other', salePrice: 0, variants: newVariants } : {}),
          });
          itemId = item.id;
        } else if (newVariants.length) {
          const p = product(itemId);
          await store.upsert('products', { ...p, variants: [...(p.variants || []), ...newVariants] });
        }

        if (filled.length) {
          const fees = splitFee(num(d.extraFee), filled.map((r) => r.qty));
          const batchId = uid(); // one order: its lines are received together
          await store.upsertMany('imports', filled.map((r, i) => ({ ...common, ...stageFields({}, common.transit), batchId, itemId, variantId: r.variantId, unitCost: rowCost(r, d.unitCost), qty: num(r.qty), extraFee: fees[i] })));
        } else {
          await store.upsert('imports', { ...common, ...stageFields({}, common.transit), batchId: uid(), itemId, variantId: '', qty: num(d.qty), extraFee: num(d.extraFee) });
        }
        m.close();
        toast(stt.status === 'ordered' ? 'Đã ghi phiếu đặt hàng. Hàng về thì bấm “Đã nhận hàng”.' : (filled.length > 1 ? `Đã nhập kho ${filled.length} phân loại 📦` : 'Đã nhập kho 📦'));
      };
    },
  });
}

/* ================= PRODUCTS ================= */
/** Pastel tile colour for a product without a photo, stable per product. */
const TILE_TONES = ['her', 'him', 'friend', 'backup'];
const toneOf = (p) => TILE_TONES[[...(p.id || p.name || '')].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % TILE_TONES.length];
/** Sale price of one variant: its own price, or the product's when not set. */
const variantPrice = (p, v) => (v && num(v.price) > 0 ? num(v.price) : num(p.salePrice));
/** Flag on a product tile: "Đã hết" when nothing is left, "Hết N loại" when only some variants are out, "Sắp hết" when low. */
function tileFlag(p) {
  const low = lowOf(p);
  if (!hasVariants(p)) {
    const st = stockState(stock.products[p.id], low);
    return st === 'out' ? '<span class="chip out ptile-flag">Đã hết</span>' : st === 'low' ? '<span class="chip warn ptile-flag">Sắp hết</span>' : '';
  }
  const ns = p.variants.map((v) => vStock(p.id, v.id));
  const out = ns.filter((n) => stockState(n, low) === 'out').length;
  if (out === ns.length) return '<span class="chip out ptile-flag">Đã hết</span>';
  if (out) return `<span class="chip out ptile-flag">Hết ${out} loại</span>`;
  return ns.some((n) => stockState(n, low) === 'low') ? '<span class="chip warn ptile-flag">Sắp hết</span>' : '';
}

function pageProducts() {
  const q = normalize(ui.products.q);
  const list = S.products.filter((p) => !q || normalize([p.name, p.sku, ...(p.variants || []).flatMap((v) => [v.name, v.sku])].join(' ')).includes(q));
  const plain = list.filter((p) => !isCombo(p));
  const combos = list.filter(isCombo);
  const hasCats = categoryList().length > 0;
  /** Products grouped by category; with no category yet it is one plain "Sản phẩm" area. */
  const sections = () => {
    if (!hasCats) {
      return `<section class="psec" aria-labelledby="psec-products">
      <h2 class="psec-title" id="psec-products">Sản phẩm <span class="psec-count">${plain.length}</span></h2>
      ${plain.length ? `<div class="ptiles">${plain.map(tile).join('')}</div>`
        : `<div class="card empty">${S.products.some((p) => !isCombo(p)) ? 'Không có sản phẩm khớp tìm kiếm.' : 'Chưa có sản phẩm. Bấm “＋ Sản phẩm” để thêm, kèm ảnh và các phân loại.'}</div>`}
    </section>`;
    }
    const named = categoryList();
    // categories no longer sold go to the bottom of the page, after the products with no category
    const keys = [...named.filter((k) => !isEndedCat(k)), CAT_NONE, ...named.filter(isEndedCat)];
    return keys.map((k) => {
      const inCat = plain.filter((p) => catKey(p) === k);
      const total = S.products.filter((p) => !isCombo(p) && catKey(p) === k).length;
      if (k === CAT_NONE && !inCat.length) return '';
      if (q && !inCat.length) return ''; // searching: hide the categories with no match
      return `<section class="psec" aria-labelledby="psec-${esc(k)}">
        <h2 class="psec-title" id="psec-${esc(k)}">${esc(catLabel(k))} <span class="psec-count">${inCat.length}</span>${k !== CAT_NONE && isEndedCat(k) ? ' <span class="chip out" title="Không hiện khi lên đơn mới">Hết bán · ẩn khi lên đơn</span>' : ''}</h2>
        ${inCat.length ? `<div class="ptiles">${inCat.map(tile).join('')}</div>` : `<div class="card empty">${total ? 'Không có sản phẩm khớp tìm kiếm.' : 'Danh mục này chưa có sản phẩm. Mở một sản phẩm, bấm Sửa rồi chọn danh mục.'}</div>`}
      </section>`;
    }).join('');
  };

  const tile = (p) => `<button class="ptile tone-${toneOf(p)} ${isEndedProduct(p) ? 'ended' : ''}" data-action="open-product" data-id="${p.id}">
      <span class="ptile-img">${thumb(p.image, p.name, 'xl')}</span>
      <span class="ptile-name">${esc(p.name)}</span>
      ${isEndedProduct(p) ? '' : tileFlag(p)}
      ${isCombo(p) ? `<span class="chip him ptile-combo">Combo · ${comboParts(p).length} món</span>` : ''}
    </button>`;

  return `
    <div class="page-head">
      <div><h1>Sản phẩm</h1><p>Bấm vào sản phẩm để xem các phân loại, số lượng tồn và giá bán.</p></div>
      <div class="actions"><button class="btn ghost" data-action="manage-cats" title="Thêm, đổi tên, xoá danh mục sản phẩm">🗂 Danh mục</button><button class="btn" data-action="new-combo" title="Ghép nhiều sản phẩm có sẵn thành một combo">🎁 Tạo combo</button><button class="btn pink" data-action="new-product">＋ Sản phẩm</button></div>
    </div>
    <div class="toolbar">
      <input type="search" id="product-q" placeholder="Tìm tên, SKU, màu…" value="${esc(ui.products.q)}">
      <span class="muted small" style="margin-left:auto">${plain.length} sản phẩm${hasCats ? ` · ${categoryList().length} danh mục` : ''} · ${combos.length} combo</span>
    </div>
    ${sections()}
    <section class="psec" aria-labelledby="psec-combos">
      <h2 class="psec-title" id="psec-combos">Combo <span class="psec-count">${combos.length}</span></h2>
      ${combos.length ? `<div class="ptiles">${combos.map(tile).join('')}</div>`
        : `<div class="card empty">${S.products.some((p) => isCombo(p)) ? 'Không có combo khớp tìm kiếm.' : 'Chưa có combo. Bấm “🎁 Tạo combo” để ghép nhiều sản phẩm thành một bộ.'}</div>`}
    </section>
    ${S.products.length && S.presets.length ? `
    <div class="card" style="margin-top:20px">
      <h3>Bảng giá thành theo cách đóng gói</h3>
      <p class="small muted" style="margin-top:-6px">Giá vốn SP + chi phí bộ đóng gói (1 cái). Dùng để chọn giá bán cho từng kiểu gói quà.</p>
      <div class="table-wrap"><table>
        <thead><tr><th>Sản phẩm</th><th class="num">Không gói</th>${S.presets.map((pr) => `<th class="num">${esc(pr.name)}<br><span class="small muted">+${money(presetCost(pr))}</span></th>`).join('')}</tr></thead>
        <tbody>${S.products.map((p) => `<tr><td><span class="item">${thumb(p.image, p.name, 'sm')}${esc(p.name)}</span></td><td class="num">${money(costs.product[p.id])}</td>${S.presets.map((pr) => {
          const c = num(costs.product[p.id]) + presetCost(pr);
          return `<td class="num" ${pr.id === p.defaultPreset ? 'style="background:var(--blue-soft);font-weight:700"' : ''}>${money(c)}</td>`;
        }).join('')}</tr>`).join('')}</tbody>
      </table></div>
    </div>` : ''}`;
}

/** Product detail: its variants with stock and sale price, plus actions. */
function openProductDetail(id) {
  const p = product(id);
  if (!p) return;
  const fullCost = num(costs.product[p.id]) + presetCost(store.get('presets', p.defaultPreset));
  const total = num(stock.products[p.id]);
  const rows = hasVariants(p)
    ? p.variants.map((v) => ({ v, image: v.image, name: v.name, sku: v.sku, n: vStock(p.id, v.id), inc: num(stock.incoming.variants[variantKey(p.id, v.id)]), price: variantPrice(p, v) }))
    : [{ image: p.image, name: 'Tất cả', sku: p.sku, n: total, inc: num(stock.incoming.products[p.id]), price: num(p.salePrice) }];
  const unassigned = hasVariants(p) ? total - rows.reduce((s, r) => s + r.n, 0) : 0;

  openModal({
    title: esc(p.name),
    wide: false,
    body: `<div class="pdetail">
      <div class="pdetail-head">
        <span class="pdetail-img tone-${toneOf(p)}">${thumb(p.image, p.name, 'xl')}</span>
        <dl class="pdetail-facts">
          <div><dt>Tổng tồn kho</dt><dd>${total}</dd></div>
          <div><dt>Giá thành / cái</dt><dd>${money(fullCost)}</dd></div>
          ${p.sku ? `<div><dt>SKU</dt><dd class="small">${esc(p.sku)}</dd></div>` : ''}
        </dl>
      </div>
      <div class="vcards">
        ${rows.map((r) => {
          const profit = r.price - fullCost;
          const state = stockState(r.n, lowOf(p));
          return `<div class="vcard ${state !== 'ok' ? 'low' : ''}">
            ${thumb(r.image, r.name, '')}
            <div class="vcard-name"><b>${esc(r.name)}</b>${r.sku ? `<span class="muted small">${esc(r.sku)}</span>` : ''}</div>
            <div class="vcard-num"><span>Số lượng</span><b>${r.n}</b>${stockBadge(r.n, lowOf(p))}${r.inc ? `<span class="small muted">đang về +${r.inc}</span>` : ''}</div>
            <div class="vcard-num"><span>Giá bán</span><b>${money(r.price)}</b><span class="small ${signCls(profit)}">lãi ${money(profit)}</span></div>
          </div>`;
        }).join('')}
        ${unassigned > 0 ? `<p class="small muted">Còn ${unassigned} cái nhập trước khi chia phân loại (chưa gắn màu). Sửa phiếu nhập để gắn màu.</p>` : ''}
        ${unassigned < 0 ? `<p class="small muted">${-unassigned} cái đã xuất theo combo ngẫu nhiên, chưa biết loại nào. Số lượng từng loại ở trên chưa trừ phần này; mở đơn đó để chọn loại thực tế khi biết.</p>` : ''}
      </div>
      ${p.note ? `<p class="small muted">${esc(p.note)}</p>` : ''}
    </div>`,
    foot: `<button class="btn danger" id="pd-del" style="margin-right:auto">Xoá</button>
      <button class="btn ghost" id="pd-edit">✎ Sửa</button>
      <button class="btn" id="pd-import">＋ Nhập hàng</button>`,
    onMount(m) {
      $('#pd-edit', m).onclick = () => openProductForm(p);
      $('#pd-import', m).onclick = () => openImportForm(undefined, { kind: 'product', itemId: p.id });
      $('#pd-del', m).onclick = async () => {
        if (S.orders.some((o) => o.items?.some((l) => l.productId === p.id))) return notify('Sản phẩm đã có trong đơn hàng, không xoá được.');
        if (combosUsing(p.id).length) return notify(`Sản phẩm đang nằm trong combo: ${combosUsing(p.id).map((c) => c.name).join(', ')}. Sửa hoặc xoá combo trước.`);
        if (await ask(`Xoá sản phẩm "${p.name}"?`)) { await store.remove('products', p.id); m.close(); }
      };
    },
  });
}

/**
 * Combo: a product made of other products (and variants). Its cost and stock come from the parts, so it
 * is never imported; selling it takes its parts out of stock.
 */
function openComboForm(existing) {
  const c = existing ? structuredClone(existing) : { name: '', sku: '', salePrice: 0, note: '', image: '', combo: [], variants: [] };
  const blankPart = () => ({ productId: '', variantId: '', random: false, isPool: false, pool: [], qty: 1 });
  const parts = (c.combo || []).map((x) => ({ productId: x.productId || '', variantId: x.variantId || '', random: !!x.random, isPool: !x.productId && (x.pool || []).length > 0, pool: [...(x.pool || [])], qty: num(x.qty) || 1 }));
  if (!parts.length) parts.push(blankPart(), blankPart());
  const pickable = S.products.filter((p) => !isCombo(p) && p.id !== c.id);
  let busy = 0;

  openModal({
    title: existing ? 'Sửa combo' : 'Tạo combo',
    wide: false,
    body: `<form id="combo-form" class="form-grid" style="grid-template-columns:1fr" onsubmit="return false">
      <div class="pform">
        <div class="pform-img">
          <label class="imgpick" title="Chọn ảnh combo">
            <span id="cb-img-preview">${thumb(c.image, c.name || '+', 'xl')}</span>
            <input type="file" accept="image/*" id="cb-img" hidden>
          </label>
          <button type="button" class="link-btn" id="cb-img-clear" ${c.image ? '' : 'hidden'}>Bỏ ảnh</button>
        </div>
        <div class="pform-main">
          <label class="field">Tên combo<input name="name" value="${esc(c.name)}" placeholder="VD: Combo A" required></label>
          <label class="field">Giá bán cả combo<input type="number" min="0" step="any" name="salePrice" value="${num(c.salePrice)}"></label>
        </div>
      </div>
      <div>
        <h3 style="margin:6px 0 8px">Gồm những sản phẩm nào</h3>
        <div id="cb-parts" class="combo-parts"></div>
        <button type="button" class="btn ghost sm" id="cb-add">＋ Thêm sản phẩm vào combo</button>
      </div>
      <label class="field">Ghi chú<input name="note" value="${esc(c.note || '')}"></label>
      <div class="summary" id="cb-sum"></div>
      <p class="small muted">Chỉ cần chọn sản phẩm. Sản phẩm có nhiều loại (màu, chữ…) thì để "Chọn loại khi lên đơn" (lúc tạo đơn bạn chọn loại cho từng combo), hoặc "Ngẫu nhiên" nếu loại nào cũng được và không cần chọn. Combo không nhập kho riêng: giá vốn là tổng giá vốn các sản phẩm bên trong, bán combo trừ kho đúng loại đã chọn.</p>
    </form>`,
    foot: `<button class="btn ghost" data-close2>Huỷ</button><button class="btn" id="cb-save">Lưu combo</button>`,
    onMount(m) {
      const form = $('#combo-form', m);
      const drawParts = () => {
        $('#cb-parts', m).innerHTML = parts.map((x, i) => {
          const p = product(x.productId);
          return `<div class="combo-part" data-i="${i}">
            <select data-f="productId" aria-label="Sản phẩm"><option value="">— chọn sản phẩm —</option><option value="__pool" ${x.isPool ? 'selected' : ''}>🎲 Ngẫu nhiên giữa nhiều sản phẩm…</option>${productOptionsHtml(pickable, x.productId)}</select>
            ${p && hasVariants(p) ? `<select data-f="variantId" aria-label="Phân loại"><option value="">Chọn loại khi lên đơn</option><option value="__random" ${x.random ? 'selected' : ''}>Ngẫu nhiên (không cần chọn)</option>${p.variants.map((v) => `<option value="${esc(v.id)}" ${v.id === x.variantId ? 'selected' : ''}>Luôn là ${esc(v.name)}</option>`).join('')}</select>` : '<span></span>'}
            <input type="number" min="1" step="1" data-f="qty" value="${num(x.qty)}" aria-label="Số lượng" title="Số lượng trong 1 combo">
            <button type="button" class="icon-btn del" data-rm="${i}" title="Bỏ">✕</button>
            ${x.isPool ? `<div class="pool-picks"><span class="small muted">Tích các sản phẩm có thể rơi vào combo (từ 2 sản phẩm):</span>${pickable.map((q) => `<label class="pool-opt"><input type="checkbox" data-pool="${esc(q.id)}" ${x.pool.includes(q.id) ? 'checked' : ''}> ${esc(q.name)}</label>`).join('')}</div>` : ''}
          </div>`;
        }).join('');
      };
      const filledPart = (x) => (x.isPool ? x.pool.length > 0 : !!x.productId);
      const partCost = (x) => (x.isPool ? (x.pool.length ? x.pool.reduce((n, id) => n + num(costs.product[id]), 0) / x.pool.length : 0) : num(costs.product[x.productId]));
      const partHave = (x) => (x.isPool ? x.pool.reduce((n, id) => n + num(stock.products[id]), 0) : x.variantId ? vStock(x.productId, x.variantId) : num(stock.products[x.productId]));
      const sync = () => {
        const cost = parts.reduce((n, x) => n + num(x.qty) * partCost(x), 0);
        const price = num(form.salePrice.value);
        const made = parts.filter(filledPart).map((x) => Math.floor(partHave(x) / Math.max(1, num(x.qty))));
        $('#cb-sum', m).innerHTML = `<div><span>Giá vốn cả combo${parts.some((x) => x.isPool) ? ' (món ngẫu nhiên tính trung bình)' : ''}</span><b>${money(cost)}</b></div><div><span>Giá bán</span><b>${money(price)}</b></div><div class="profit ${price - cost < 0 ? 'neg' : ''}"><span>Lãi / combo</span><b>${money(price - cost)}</b></div><div><span>Làm được ngay</span><b>${made.length ? Math.min(...made) : 0} bộ</b></div>`;
      };
      drawParts();
      sync();
      m.addEventListener('input', (e) => {
        const row = e.target.closest('.combo-part');
        if (row && e.target.dataset.pool !== undefined) {
          const x = parts[+row.dataset.i], id = e.target.dataset.pool;
          x.pool = e.target.checked ? [...new Set([...x.pool, id])] : x.pool.filter((q) => q !== id);
        } else if (row) {
          const x = parts[+row.dataset.i], f = e.target.dataset.f;
          x[f] = f === 'qty' ? num(e.target.value) : e.target.value;
          if (f === 'variantId') { x.random = x.variantId === '__random'; if (x.random) x.variantId = ''; }
          if (f === 'productId') {
            x.isPool = x.productId === '__pool';
            if (x.isPool) x.productId = '';
            x.variantId = ''; x.random = false;
            drawParts();
          }
        }
        sync();
      });
      m.addEventListener('click', (e) => {
        if (e.target.id === 'cb-add') { parts.push(blankPart()); drawParts(); sync(); }
        const rm = e.target.closest('[data-rm]');
        if (rm && parts.length > 1) { parts.splice(+rm.dataset.rm, 1); drawParts(); sync(); }
      });
      const setImage = (ref) => { c.image = ref; $('#cb-img-preview', m).innerHTML = thumb(ref, form.name.value || '+', 'xl'); $('#cb-img-clear', m).hidden = !ref; };
      $('#cb-img', m).onchange = async (e) => {
        const f = e.target.files[0]; e.target.value = '';
        if (!f) return;
        busy++; $('#cb-save', m).disabled = true;
        try { setImage(await saveImage(f)); } catch (err) { notify('Không tải được ảnh: ' + (err.message || err.code)); } finally { busy--; $('#cb-save', m).disabled = busy > 0; }
      };
      $('#cb-img-clear', m).onclick = () => setImage('');
      $('[data-close2]', m).onclick = () => m.close();
      $('#cb-save', m).onclick = async () => {
        if (!form.reportValidity()) return;
        const filled = parts.filter(filledPart);
        if (filled.length < 2) return toast('Combo cần ít nhất 2 sản phẩm');
        if (parts.some((x) => x.isPool && x.pool.length < 2)) return toast('Món ngẫu nhiên cần tích ít nhất 2 sản phẩm');
        const d = formData(form);
        await store.upsert('products', {
          ...c, name: d.name.trim(), salePrice: num(d.salePrice), note: (d.note || '').trim(), baseCost: 0, variants: [],
          combo: filled.map((x) => (x.isPool
            ? { pool: x.pool, qty: Math.max(1, Math.round(num(x.qty))) }
            : { productId: x.productId, variantId: x.variantId || '', ...(x.random && !x.variantId ? { random: true } : {}), qty: Math.max(1, Math.round(num(x.qty))) })),
        });
        m.close();
        toast('Đã lưu combo 🎁');
      };
    },
  });
}

/** Detail of a combo: what is inside, how many sets can be made, and which part limits it. */
function openComboDetail(id) {
  const p = product(id);
  if (!p) return;
  const cost = num(costs.product[p.id]);
  const made = num(stock.products[p.id]);
  const rows = comboParts(p).map((x) => {
    const part = product(x.productId);
    const pool = isPoolPart(x) ? x.pool.map(product).filter(Boolean) : null;
    const have = pool
      ? pool.reduce((n, q) => n + num(stock.products[q.id]), 0) - num(stock.unassigned?.[poolKey(x.pool)])
      : x.variantId ? vStock(x.productId, x.variantId) : num(stock.products[x.productId]);
    return { x, part, pool, have, sets: Math.floor(have / x.qty) };
  });
  const limit = rows.length ? Math.min(...rows.map((r) => r.sets)) : 0;
  openModal({
    title: esc(p.name),
    wide: false,
    body: `<div class="pdetail">
      <div class="pdetail-head">
        <span class="pdetail-img tone-${toneOf(p)}">${thumb(p.image, p.name, 'xl')}</span>
        <dl class="pdetail-facts">
          <div><dt>Làm được ngay</dt><dd>${made} bộ</dd></div>
          <div><dt>Giá vốn / combo</dt><dd>${money(cost)}</dd></div>
          <div><dt>Giá bán</dt><dd>${money(p.salePrice)} <span class="small ${signCls(num(p.salePrice) - cost)}">lãi ${money(num(p.salePrice) - cost)}</span></dd></div>
        </dl>
      </div>
      <h3 style="margin:10px 0 6px">Gồm</h3>
      <div class="vcards">
        ${rows.map((r) => `<div class="vcard ${r.sets === limit && limit <= 0 ? 'low' : ''}">
          ${thumb(r.pool ? r.pool[0]?.image : variantOf(r.x.productId, r.x.variantId)?.image || r.part?.image, r.pool ? '🎲' : r.part?.name, '')}
          <div class="vcard-name"><b>${esc(r.pool ? `🎲 Ngẫu nhiên: ${r.pool.map((q) => q.name).join(' / ')}` : r.part ? itemLabel(r.x.productId, r.x.variantId) : '(sản phẩm đã xoá)')}</b><span class="muted small">× ${r.x.qty} mỗi combo${r.part && hasVariants(r.part) && !r.x.variantId ? (r.x.random ? ' · ngẫu nhiên' : ' · chọn loại khi lên đơn') : ''}</span></div>
          <div class="vcard-num"><span>Kho có</span><b>${r.have}</b>${r.sets === limit ? '<span class="chip warn">giới hạn</span>' : ''}</div>
          <div class="vcard-num"><span>Đủ cho</span><b>${r.sets} bộ</b></div>
        </div>`).join('')}
      </div>
      ${p.note ? `<p class="small muted">${esc(p.note)}</p>` : ''}
    </div>`,
    foot: `<button class="btn danger" id="cd-del" style="margin-right:auto">Xoá</button><button class="btn" id="cd-edit">✎ Sửa combo</button>`,
    onMount(m) {
      $('#cd-edit', m).onclick = () => openComboForm(p);
      $('#cd-del', m).onclick = async () => {
        if (S.orders.some((o) => o.items?.some((l) => l.productId === p.id))) return notify('Combo đã có trong đơn hàng, không xoá được.');
        if (await ask(`Xoá combo "${p.name}"?`)) { await store.remove('products', p.id); m.close(); }
      };
    },
  });
}

/** Combos that use a product (or one of its variants): it cannot be deleted while they do. */
const combosUsing = (productId, variantId) => S.products.filter((c) => comboParts(c).some((x) => (x.productId === productId && (!variantId || x.variantId === variantId)) || (!variantId && x.pool?.includes(productId))));

/** Move the imports, orders and combo choices of removed variants to the variant they were merged into. */
async function moveVariantHistory(productId, moves) {
  const to = new Map(moves.map((x) => [x.from, x.to]));
  const imports = S.imports.filter((i) => i.itemId === productId && to.has(i.variantId)).map((i) => ({ ...i, variantId: to.get(i.variantId) }));
  if (imports.length) await store.upsertMany('imports', imports);
  const orders = [];
  for (const o of S.orders) {
    let changed = false;
    const items = (o.items || []).map((l) => {
      let line = l;
      if (l.productId === productId && to.has(l.variantId)) { line = { ...line, variantId: to.get(l.variantId) }; changed = true; }
      if (l.picks) { // choices made on a combo line: a variant id, or "productId:variantId" for a pool
        const picks = l.picks.map((unit) => (unit || []).map((pk) => {
          if (to.has(pk)) return to.get(pk);
          const [pid, vid] = String(pk).split(':');
          return pid === productId && vid && to.has(vid) ? (to.get(vid) ? `${pid}:${to.get(vid)}` : pid) : pk;
        }));
        if (JSON.stringify(picks) !== JSON.stringify(l.picks)) { line = { ...line, picks }; changed = true; }
      }
      return line;
    });
    if (changed) orders.push({ ...o, items });
  }
  if (orders.length) await store.upsertMany('orders', orders);
}

/** Add, rename and delete categories. Renaming moves the products with it; deleting leaves them without a category. */
function openCategoryDialog() {
  const rows = categoryList().map((name) => ({ orig: name, name, gone: false, ended: isEndedCat(name) }));
  const d = document.createElement('dialog');
  d.className = 'confirm wrap-dialog';
  const countOf = (g) => S.products.filter((q) => !isCombo(q) && (q.group || '').trim() === g).length;
  const draw = () => {
    d.innerHTML = `<div class="modal-body">
      <h3 style="margin:0 0 6px">🗂 Danh mục sản phẩm</h3>
      <p class="small muted" style="margin:0 0 10px">Chia sản phẩm theo nhóm (VD: Móc khóa gồm móc khóa in ảnh, chữ cái, ngôi sao). Khi lên đơn bạn chọn danh mục trước, rồi chọn sản phẩm trong danh mục đó. Combo luôn là một danh mục riêng.</p>
      <div class="cat-list">${(() => {
        const shown = rows.map((r, i) => [r, i]).filter(([r]) => !r.gone);
        return shown.map(([r, i], pos) => `<div class="cat-row"><span class="cat-move"><button type="button" class="icon-btn" data-catup="${i}" title="Đưa lên" aria-label="Đưa ${esc(r.name)} lên" ${pos === 0 ? 'disabled' : ''}>▲</button><button type="button" class="icon-btn" data-catdown="${i}" title="Đưa xuống" aria-label="Đưa ${esc(r.name)} xuống" ${pos === shown.length - 1 ? 'disabled' : ''}>▼</button></span><input data-cat="${i}" value="${esc(r.name)}" aria-label="Tên danh mục"><span class="small muted">${r.orig ? `${countOf(r.orig)} sản phẩm` : 'mới'}</span><label class="cat-ended" title="Sản phẩm trong danh mục này không hiện khi lên đơn mới"><input type="checkbox" data-catend="${i}" ${r.ended ? 'checked' : ''}> Hết bán</label><button type="button" class="icon-btn del" data-catdel="${i}" title="Xoá danh mục (sản phẩm giữ lại, chưa phân danh mục)">🗑</button></div>`).join('') || '<div class="empty">Chưa có danh mục nào.</div>';
      })()}</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px"><button type="button" class="btn ghost sm" id="cat-add">＋ Thêm danh mục</button>${rows.some((r) => !r.gone && r.ended) ? '' : '<button type="button" class="btn ghost sm" id="cat-add-ended" title="Danh mục để cất sản phẩm không còn bán">＋ Danh mục Hết bán</button>'}</div>
      <p class="small muted" style="margin:8px 0 0">Tích <b>Hết bán</b> cho danh mục chứa sản phẩm không còn bán: các sản phẩm đó vẫn ở trang Sản phẩm nhưng không hiện khi lên đơn mới.</p>
    </div>
    <div class="modal-foot"><button class="btn ghost" value="close">Huỷ</button><button class="btn" value="save">Lưu</button></div>`;
  };
  d.addEventListener('input', (e) => { if (e.target.dataset.cat !== undefined) rows[+e.target.dataset.cat].name = e.target.value; });
  d.addEventListener('change', (e) => { if (e.target.dataset.catend !== undefined) { rows[+e.target.dataset.catend].ended = e.target.checked; draw(); } });
  d.addEventListener('click', (e) => {
    if (e.target.id === 'cat-add') { rows.push({ orig: '', name: '', gone: false, ended: false }); draw(); $$('.cat-row input[data-cat]', d).at(-1)?.focus(); return; }
    if (e.target.id === 'cat-add-ended') {
      rows.push({ orig: '', name: rows.some((r) => !r.gone && r.name.trim() === 'Hết bán') ? 'Hết bán 2' : 'Hết bán', gone: false, ended: true });
      draw();
      return;
    }
    const del = e.target.closest('[data-catdel]');
    if (del) { rows[+del.dataset.catdel].gone = true; draw(); return; }
    // reorder: swap with the next row still shown (rows deleted in this session are skipped)
    const move = e.target.closest('[data-catup], [data-catdown]');
    if (move && !move.disabled) {
      const i = +(move.dataset.catup ?? move.dataset.catdown), step = move.dataset.catup !== undefined ? -1 : 1;
      let j = i + step;
      while (rows[j] && rows[j].gone) j += step;
      if (rows[j]) {
        [rows[i], rows[j]] = [rows[j], rows[i]];
        const keep = d.scrollTop;
        draw();
        d.scrollTop = keep;
        d.querySelector(`[data-cat${step < 0 ? 'up' : 'down'}="${j}"]:not(:disabled)`)?.focus();
      }
      return;
    }
    const v = e.target.closest('button')?.value;
    if (v === 'save') {
      const names = rows.filter((r) => !r.gone).map((r) => r.name.trim()).filter(Boolean);
      if (new Set(names).size !== names.length) return toast('Hai danh mục không được trùng tên');
      d.close('save');
    } else if (v) d.close(v);
  });
  d.addEventListener('close', async () => {
    if (d.returnValue === 'save') {
      const live = rows.filter((r) => !r.gone && r.name.trim());
      const renames = new Map(live.filter((r) => r.orig && r.orig !== r.name.trim()).map((r) => [r.orig, r.name.trim()]));
      const removed = new Set(rows.filter((r) => r.orig && (r.gone || !r.name.trim())).map((r) => r.orig));
      const touched = S.products.filter((q) => !isCombo(q) && ((q.group && renames.has(q.group)) || removed.has(q.group)))
        .map((q) => ({ ...q, group: removed.has(q.group) ? '' : renames.get(q.group) }));
      if (touched.length) await store.upsertMany('products', touched);
      await patchSettings({ categories: live.map((r) => r.name.trim()), endedCategories: live.filter((r) => r.ended).map((r) => r.name.trim()) });
      toast('Đã lưu danh mục');
    }
    d.remove();
  });
  document.body.append(d);
  draw();
  d.showModal();
}

function openProductForm(existing) {
  const p = existing ? structuredClone(existing) : { name: '', sku: '', category: 'her', salePrice: 0, baseCost: 0, defaultPreset: '', lowStock: '', adjust: 0, note: '', image: '', variants: [] };
  p.variants ||= [];
  p.tiers = (p.tiers || []).map((t) => ({ minQty: t.minQty, price: t.price }));
  const linkedTool = existing ? store.state.packaging.find((k) => k.linkProduct === p.id) : null; // the packaging tool that stands for this product
  const imports = existing ? S.imports.filter((i) => i.kind !== 'packaging' && i.itemId === p.id).sort((a, b) => (b.date || '').localeCompare(a.date || '')) : [];
  // A variant with imports or orders can be removed too: its history moves to another variant (or to "no variant")
  // when the form is saved, so cancelling the form changes nothing.
  const moves = []; // [{ from, to }]
  const releasedFromCombos = new Set(); // variant ids to unpin from the combos that fix them
  const used = (vid) => S.imports.some((i) => i.itemId === p.id && i.variantId === vid)
    || S.orders.some((o) => o.items?.some((l) => l.productId === p.id && l.variantId === vid))
    || combosUsing(p.id, vid).length > 0;

  openModal({
    title: existing ? 'Sửa sản phẩm' : 'Thêm sản phẩm',
    body: `<form id="product-form">
      <div class="pform">
        <div class="pform-img">
          <label class="imgpick" id="p-img-pick" title="Chọn ảnh sản phẩm">
            <span id="p-img-preview">${thumb(p.image, p.name || '+', 'xl')}</span>
            <input type="file" accept="image/*" id="p-img" hidden>
          </label>
          <div class="imgpick-actions">
            <label class="btn ghost sm" for="p-img">${p.image ? 'Đổi ảnh' : 'Thêm ảnh'}</label>
            <button type="button" class="btn ghost sm" id="p-img-clear" ${p.image ? '' : 'hidden'}>Bỏ ảnh</button>
          </div>
        </div>
        <div class="form-grid" style="grid-template-columns:1fr 1fr">
          <label class="field" style="grid-column:1/-1">Tên sản phẩm<input name="name" value="${esc(p.name)}" required placeholder="VD: Cúp pha lê mini"></label>
          <label class="field" style="grid-column:1/-1">Danh mục<select name="group" id="p-group"><option value="">— chưa phân danh mục —</option>${categoryList().map((g) => `<option value="${esc(g)}" ${g === (p.group || '') ? 'selected' : ''}>${esc(g)}</option>`).join('')}<option value="__new">＋ Danh mục mới…</option></select></label>
          <label class="field" id="p-group-new" style="grid-column:1/-1" hidden>Tên danh mục mới<input name="groupNew" placeholder="VD: Móc khóa"></label>
          <label class="field" style="grid-column:1/-1">SKU (trùng SKU trên Shopee)<input name="sku" value="${esc(p.sku)}"></label>
          <label class="field">Giá bán<input type="number" min="0" step="any" name="salePrice" value="${num(p.salePrice)}" title="Giá chung; mỗi phân loại có thể đặt giá riêng bên dưới"></label>
          <label class="field">Giá gốc (khi chưa có phiếu nhập)<input type="number" min="0" step="any" name="baseCost" value="${num(p.baseCost)}"></label>
          <label class="field" style="grid-column:1/-1">Bộ đóng gói mặc định<select name="defaultPreset">${options(S.presets, p.defaultPreset, '— không —')}</select></label>
          <label class="field">Cảnh báo khi tồn ≤<input type="number" min="0" name="lowStock" value="${esc(p.lowStock ?? '')}" placeholder="${settings.lowStock}"></label>
          <label class="field" id="adjust-wrap">Điều chỉnh tồn kho (±)<input type="number" name="adjust" value="${num(p.adjust)}" title="Dùng cho hàng hỏng, kiểm kê lệch…"></label>
        </div>
      </div>

      <div class="vsection">
        <div class="vsection-head">
          <h3>Phân loại</h3>
          <span class="muted small">Màu, size, mẫu… Mỗi phân loại có ảnh, giá bán và tồn kho riêng. VD: Cúp → Đỏ, Xanh, Vàng. Để trống giá bán thì dùng giá chung.</span>
        </div>
        <div id="variants"></div>
        <button type="button" class="btn ghost sm" id="add-variant">＋ Thêm phân loại</button>
      </div>

      <div class="vsection">
        <div class="vsection-head">
          <h3>Giá theo số lượng</h3>
          <span class="muted small">Mua nhiều thì giá rẻ hơn. VD: giá 25.000đ, từ 10 cái trở lên còn 22.000đ. Tính theo tổng số cái của sản phẩm này trong một đơn (các phân loại cộng lại).</span>
        </div>
        <div id="tiers"></div>
        <button type="button" class="btn ghost sm" id="add-tier">＋ Thêm mức giá</button>
      </div>

      <div class="vsection">
        <div class="vsection-head">
          <h3>Dùng làm dụng cụ đóng gói</h3>
          <span class="muted small">VD: ảnh in vừa bán riêng, vừa tặng kèm trong gói. Sản phẩm vẫn một kho, một giá vốn; khi chọn làm dụng cụ đóng gói nó trừ kho và tính giá vốn như một sản phẩm.</span>
        </div>
        <label class="check"><input type="checkbox" name="asPackProduct" ${linkedTool && linkedTool.forProduct !== false ? 'checked' : ''}> Đóng gói sản phẩm (hiện trong ô dụng cụ của từng dòng đơn)</label>
        <label class="check"><input type="checkbox" name="asPackOrder" ${linkedTool && linkedTool.forOrder !== false ? 'checked' : ''}> Đóng gói cả đơn (hiện trong ô “Đóng gói cả đơn”)</label>
        <p class="small muted" id="as-pack-note" style="margin:6px 0 0" ${p.variants.length ? '' : 'hidden'}>Sản phẩm có nhiều phân loại: tồn kho trừ vào tổng, không trừ riêng từng phân loại.</p>
      </div>

      <label class="field" style="margin-top:14px">Ghi chú<input name="note" value="${esc(p.note)}"></label>
    </form>
    ${existing ? `<h3 style="margin:16px 0 8px">Lịch sử nhập (${imports.length})</h3>
      ${imports.length ? `<div class="table-wrap"><table><tbody>${imports.map((i) => `<tr><td>${fmtDate(i.date)}${isReceived(i) ? '' : ' ' + transitChip(i)}</td><td>${esc(variantOf(p.id, i.variantId)?.name || '')}</td><td class="num">${num(i.qty)} cái</td><td class="num">${money(i.unitCost)}/cái</td><td><button class="icon-btn" data-edit-imp="${i.id}">✎</button></td></tr>`).join('')}</tbody></table></div>` : '<p class="muted small">Chưa nhập lần nào.</p>'}
      <p class="small">Giá vốn TB: <b>${money(costs.product[p.id])}</b>${costs.fifo?.[p.id] ? ` · đợt đang bán (nhập trước bán trước): <b>${money(fifoNextUnit(costs.fifo[p.id]))}</b>` : ''} · Tồn: <b>${num(stock.products[p.id])}</b></p>` : ''}`,
    foot: `<button class="btn ghost" data-close2>Huỷ</button><button class="btn" id="p-save">Lưu</button>`,
    onMount(m) {
      const form = $('#product-form', m);
      let busy = 0;
      form.group.addEventListener('change', () => { $('#p-group-new', m).hidden = form.group.value !== '__new'; if (form.group.value === '__new') form.groupNew.focus(); });

      const drawVariants = () => {
        $('#adjust-wrap', m).hidden = p.variants.length > 0;
        $('#variants', m).innerHTML = p.variants.length ? `<div class="vedit">
          <div class="vedit-head"><span>Ảnh</span><span>Tên phân loại</span><span>SKU</span><span>Giá bán</span><span>Tồn</span><span title="Điều chỉnh tồn kho (±)">Chỉnh ±</span><span></span></div>
          ${p.variants.map((v, i) => `<div class="vedit-row" data-v="${i}">
            <label class="imgpick sm" title="Chọn ảnh cho ${esc(v.name || 'phân loại')}">${thumb(v.image, v.name || '+', 'sm')}<input type="file" accept="image/*" data-vimg="${i}" hidden></label>
            <input data-vf="name" value="${esc(v.name)}" placeholder="VD: Đỏ" aria-label="Tên phân loại" required>
            <input data-vf="sku" value="${esc(v.sku || '')}" placeholder="SKU Shopee" aria-label="SKU">
            <input type="number" min="0" step="any" data-vf="price" value="${num(v.price) || ''}" placeholder="${num(form.salePrice.value) || 'giá chung'}" aria-label="Giá bán ${esc(v.name)}">
            <b class="vstock">${existing ? vStock(p.id, v.id) : 0}</b>
            <input type="number" data-vf="adjust" value="${num(v.adjust)}" aria-label="Điều chỉnh tồn">
            <button type="button" class="icon-btn del" data-vdel="${i}" title="${used(v.id) ? 'Xoá phân loại (lịch sử nhập/đơn sẽ chuyển sang loại khác)' : 'Xoá phân loại'}">✕</button>
          </div>`).join('')}
        </div>` : '<p class="muted small">Chưa có phân loại. Sản phẩm sẽ tính tồn kho chung.</p>';
      };
      const setImage = (ref) => {
        p.image = ref;
        $('#p-img-preview', m).innerHTML = thumb(ref, form.name.value || '+', 'xl');
        $('#p-img-clear', m).hidden = !ref;
      };
      const upload = async (file, done) => {
        busy++;
        $('#p-save', m).disabled = true;
        try {
          done(await saveImage(file));
        } catch (err) {
          notify('Không tải được ảnh: ' + (err.message || err.code));
        } finally {
          busy--;
          $('#p-save', m).disabled = busy > 0;
        }
      };

      $('#p-img', m).onchange = (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) upload(f, setImage); };
      $('#p-img-clear', m).onclick = () => setImage('');
      $('#variants', m).addEventListener('input', (e) => {
        const row = e.target.closest('[data-v]');
        if (!row || !e.target.dataset.vf) return;
        const v = p.variants[+row.dataset.v];
        const f = e.target.dataset.vf;
        v[f] = f === 'adjust' || f === 'price' ? num(e.target.value) : e.target.value;
      });
      $('#variants', m).addEventListener('change', (e) => {
        const i = e.target.dataset.vimg;
        if (i === undefined || !e.target.files[0]) return;
        const file = e.target.files[0];
        upload(file, (ref) => { p.variants[+i].image = ref; drawVariants(); });
      });
      $('#variants', m).addEventListener('click', async (e) => {
        const del = e.target.closest('[data-vdel]');
        if (!del) return;
        const idx = +del.dataset.vdel;
        const v = p.variants[idx];
        const inCombos = combosUsing(p.id, v.id);
        if (inCombos.length) {
          const names = inCombos.map((c) => c.name).join(', ');
          if (!(await ask(`"${v.name}" đang được cố định trong combo: ${names}. Nếu xoá, combo đó sẽ chuyển thành "chọn loại khi lên đơn" cho sản phẩm này. Tiếp tục xoá?`, 'Xoá loại này'))) return;
          releasedFromCombos.add(v.id);
        }
        const hasHistory = used(v.id);
        let to = '';
        if (hasHistory) {
          const others = p.variants.filter((x) => x.id !== v.id);
          const choice = await choose(`"${v.name || 'Phân loại này'}" đã có phiếu nhập hoặc đơn hàng. Xoá thì lịch sử nhập, đơn và tồn của nó chuyển đi đâu?`, [
            { value: 'cancel', label: 'Huỷ' },
            { value: 'none', label: 'Về "chưa phân loại"' },
            ...(others.length ? [{ value: 'merge', label: 'Gộp vào loại khác', cls: 'btn' }] : []),
          ]);
          if (!choice || choice === 'cancel') return;
          if (choice === 'merge') {
            const target = await choose(`Gộp "${v.name}" vào loại nào?`, [...others.map((x) => ({ value: x.id, label: x.name || '(chưa đặt tên)', cls: 'btn ghost' })), { value: 'cancel', label: 'Huỷ' }]);
            if (!target || target === 'cancel') return;
            to = target;
          }
        }
        if (num(v.adjust)) { // its stock adjustment goes with it
          const t = p.variants.find((x) => x.id === to);
          if (t) t.adjust = num(t.adjust) + num(v.adjust); else p.adjust = num(p.adjust) + num(v.adjust);
        }
        moves.forEach((mv) => { if (mv.to === v.id) mv.to = to; }); // a loại already merged into this one follows it
        if (hasHistory) moves.push({ from: v.id, to });
        p.variants.splice(idx, 1);
        drawVariants();
      });
      $('#add-variant', m).onclick = () => {
        p.variants.push({ id: uid(), name: '', sku: '', image: '', adjust: 0, price: 0 });
        drawVariants();
        $(`[data-v="${p.variants.length - 1}"] [data-vf="name"]`, m).focus();
      };
      $('[data-close2]', m).onclick = () => m.close();
      $$('[data-edit-imp]', m).forEach((b) => (b.onclick = () => openImportForm(store.get('imports', b.dataset.editImp))));
      $('#p-save', m).onclick = async () => {
        if (busy) return toast('Đang tải ảnh, chờ chút…');
        if (!form.reportValidity()) return;
        const d = formData(form);
        let group = d.group === '__new' ? (d.groupNew || '').trim() : d.group;
        if (d.group === '__new' && !group) return toast('Nhập tên cho danh mục mới');
        if (group && !categoryList().includes(group)) await patchSettings({ categories: [...(settings.categories || []), group] });
        if (moves.length) await moveVariantHistory(p.id, moves);
        if (releasedFromCombos.size) {
          const fixed = S.products.filter((c) => comboParts(c).some((x) => x.productId === p.id && releasedFromCombos.has(x.variantId)))
            .map((c) => ({ ...c, combo: c.combo.map((x) => (x.productId === p.id && releasedFromCombos.has(x.variantId) ? { ...x, variantId: '' } : x)) }));
          if (fixed.length) await store.upsertMany('products', fixed);
        }
        const savedProduct = await store.upsert('products', {
          ...p, name: d.name.trim(), category: p.category || 'other', group, sku: d.sku.trim(), salePrice: num(d.salePrice), baseCost: num(d.baseCost),
          defaultPreset: d.defaultPreset, lowStock: d.lowStock === '' ? null : num(d.lowStock),
          adjust: p.variants.length ? num(p.adjust) : num(d.adjust), note: d.note.trim(),
          variants: p.variants.map((v) => ({ ...v, name: v.name.trim(), sku: (v.sku || '').trim(), price: num(v.price) })),
          tiers: p.tiers.filter((t) => num(t.minQty) > 0 && t.price !== '' && Number.isFinite(+t.price))
            .map((t) => ({ minQty: Math.round(num(t.minQty)), price: num(t.price) }))
            .sort((a, b) => a.minQty - b.minQty)
            .filter((t, i, all) => i === 0 || t.minQty !== all[i - 1].minQty),
        });
        // the product as a packaging tool: one tool document linked to it keeps the name and the two lists
        const wantTool = d.asPackProduct === 'on' || d.asPackOrder === 'on';
        const tool = store.state.packaging.find((k) => k.linkProduct === savedProduct.id);
        if (wantTool) {
          await store.upsert('packaging', { ...(tool || {}), name: d.name.trim(), linkProduct: savedProduct.id, baseCost: 0, adjust: 0, shared: false, forProduct: d.asPackProduct === 'on', forOrder: d.asPackOrder === 'on' });
        } else if (tool) {
          await store.upsert('packaging', { ...tool, name: d.name.trim(), forProduct: false, forOrder: false }); // kept for the orders that already used it
        }
        m.close();
        toast('Đã lưu sản phẩm');
      };
      const drawTiers = () => {
        const base = num(form.salePrice.value);
        $('#tiers', m).innerHTML = p.tiers.length ? `<div class="tier-list">${p.tiers.map((t, i) => `<div class="tier-row" data-t="${i}">
          <span>Từ</span><input type="number" min="2" step="1" data-tf="minQty" value="${t.minQty ?? ''}" placeholder="10" aria-label="Từ bao nhiêu cái">
          <span>cái, giá</span><input type="number" min="0" step="any" data-tf="price" value="${t.price ?? ''}" placeholder="22000" aria-label="Giá mỗi cái">
          <span class="small muted">${base && num(t.price) && num(t.price) < base ? `giảm ${money(base - num(t.price))} (${Math.round((1 - num(t.price) / base) * 100)}%)` : ''}</span>
          <button type="button" class="icon-btn del" data-trm="${i}" title="Bỏ mức này">✕</button>
        </div>`).join('')}</div>` : '<p class="small muted" style="margin:0 0 8px">Chưa có. Mọi số lượng đều bán theo giá chung.</p>';
      };
      $('#tiers', m).addEventListener('input', (e) => {
        const row = e.target.closest('[data-t]');
        if (!row || !e.target.dataset.tf) return;
        p.tiers[+row.dataset.t][e.target.dataset.tf] = e.target.value;
        const note = row.querySelector('.small');
        const base = num(form.salePrice.value), price = num(p.tiers[+row.dataset.t].price);
        note.textContent = base && price && price < base ? `giảm ${money(base - price)} (${Math.round((1 - price / base) * 100)}%)` : '';
      });
      $('#tiers', m).addEventListener('click', (e) => {
        const rm = e.target.closest('[data-trm]');
        if (rm) { p.tiers.splice(+rm.dataset.trm, 1); drawTiers(); }
      });
      $('#add-tier', m).onclick = () => { p.tiers.push({ minQty: '', price: '' }); drawTiers(); };
      form.salePrice.addEventListener('input', drawTiers);
      drawTiers();
      drawVariants();
    },
  });
}

/* ================= PACKAGING ================= */
function pagePackaging() {
  const parts = S.packaging.filter((k) => !k.shared);
  const supplies = S.packaging.filter((k) => k.shared);
  const spent = (id) => S.imports.filter((x) => x.kind === 'packaging' && x.itemId === id && isReceived(x)).reduce((n, x) => n + num(x.qty) * num(x.unitCost) + num(x.extraFee), 0);
  const bought = (id) => S.imports.filter((x) => x.kind === 'packaging' && x.itemId === id && isReceived(x)).reduce((n, x) => n + num(x.qty), 0);
  const toolRow = (k) => {
    const st = num(stock.packaging[k.id]);
    const adj = num(k.adjust);
    if (k.linkProduct) {
      const st = num(stock.packaging[k.id]);
      return `<tr><td>${esc(k.name)} <span class="chip him" title="Đây là một sản phẩm: tồn kho và giá vốn lấy từ sản phẩm, sửa ở trang Sản phẩm">Sản phẩm</span></td><td class="num">${money(costs.packaging[k.id])}</td><td class="num ${st <= lowOf(k) ? 'neg' : ''}"><b>${st}</b></td>
      <td style="white-space:nowrap"><button class="btn ghost sm" data-action="open-linked-product" data-id="${esc(k.linkProduct)}">Mở sản phẩm</button></td></tr>`;
    }
    return `<tr><td>${esc(k.name)}</td><td class="num">${money(costs.packaging[k.id])}</td><td class="num ${st <= lowOf(k) ? 'neg' : ''}"><b>${st}</b> ${stockBadge(st, lowOf(k))}${stock.incoming.packaging[k.id] ? `<br><span class="small muted">đang về +${num(stock.incoming.packaging[k.id])}</span>` : ''}${adj ? `<br><span class="small muted">đã chỉnh ${adj > 0 ? '+' : ''}${adj}</span>` : ''}</td>
      <td style="white-space:nowrap"><button class="btn ghost sm" data-action="adjust-pack" data-id="${k.id}">Chỉnh tồn</button> <button class="btn ghost sm" data-action="sell-pack" data-id="${k.id}" title="Cho dụng cụ này hiện thêm ở trang Sản phẩm để bán">＋ Bán như sản phẩm</button> <button class="icon-btn" data-action="edit-item" data-kind="packaging" data-id="${k.id}" title="Sửa">✎</button><button class="icon-btn del" data-action="del-pack" data-id="${k.id}" title="Xoá">🗑</button></td></tr>`;
  };
  /** One list of tools (for products, or for the whole order) with the button to choose which tools are in it. */
  const toolCard = (use, all) => {
    const list = all.filter((k) => inUse(k, use));
    const forOrder = use === 'order';
    return `<div class="card table-wrap pk-parts">
      <div class="pk-head"><h3>${forOrder ? 'Dụng cụ đóng gói đơn hàng' : 'Dụng cụ đóng gói sản phẩm'}</h3>
        <button class="btn ghost sm" data-action="pick-pack-use" data-use="${use}" title="Chọn dụng cụ nào thuộc danh sách này">⚙ Chọn dụng cụ (${list.length}/${all.length})</button></div>
      <p class="small muted" style="margin-top:-2px">${forOrder
        ? 'Hộp / túi ngoài chứa cả đơn để ship. Chỉ những dụng cụ này hiện trong 3 ô “Đóng gói cả đơn” khi lên đơn.'
        : 'Đóng gói riêng từng sản phẩm (túi, thiệp, nametag…). Chỉ những dụng cụ này hiện trong các ô dụng cụ của từng dòng sản phẩm và trong bộ đóng gói.'}${forOrder ? '' : ' Bấm <b>Chỉnh tồn</b> để sửa số lượng cho khớp thực tế.'}</p>
      ${list.length ? `<table><thead><tr><th>Tên</th><th class="num">Giá TB / cái</th><th class="num">Tồn</th><th></th></tr></thead><tbody>${list.map(toolRow).join('')}</tbody></table>`
        : `<div class="empty">${all.length ? 'Chưa chọn dụng cụ nào. Bấm “⚙ Chọn dụng cụ”.' : 'Chưa có dụng cụ nào.'}</div>`}
    </div>`;
  };
  const unassigned = parts.filter((k) => !inUse(k, 'product') && !inUse(k, 'order'));
  return `
    <div class="page-head">
      <div><h1>Đóng gói</h1><p>Dụng cụ đóng gói chia hai nhóm: đóng gói từng sản phẩm và đóng gói cả đơn. Bạn chọn dụng cụ nào thuộc nhóm nào. Thêm vào đó là bộ đóng gói dùng nhanh và vật tư dùng chung không chọn trong đơn (băng keo, giấy chống sốc, ghim…).</p></div>
      <div class="actions"><button class="btn ghost" data-action="new-pack">＋ Dụng cụ</button><button class="btn ghost" data-action="new-shared">＋ Vật tư dùng chung</button><button class="btn pink" data-action="new-preset">＋ Bộ đóng gói</button></div>
    </div>
    <div class="grid pk-grid">
      <div class="pk-left">
        ${toolCard('product', parts)}
        ${toolCard('order', parts)}
      </div>
      <div class="card table-wrap">
        <h3>Bộ đóng gói</h3>
        ${S.presets.length ? `<table><thead><tr><th>Tên bộ</th><th>Gồm</th><th class="num">Chi phí</th><th></th></tr></thead><tbody>
          ${S.presets.map((pr) => `<tr><td><b>${esc(pr.name)}</b></td><td class="small">${PACK_SLOTS.map((k) => pack(pr[k])).filter((x) => x && !x.shared).map((x) => esc(x.name)).join(' + ') || '—'}</td><td class="num">${money(presetCost(pr))}</td>
            <td style="white-space:nowrap"><button class="icon-btn" data-action="edit-preset" data-id="${pr.id}">✎</button><button class="icon-btn del" data-action="del-preset" data-id="${pr.id}">🗑</button></td></tr>`).join('')}
        </tbody></table>` : '<div class="empty">Tạo bộ đóng gói (VD: “Hộp quà cao cấp” = hộp + giấy lót + ruy băng) để chọn nhanh khi lên đơn.</div>'}
      </div>
      ${unassigned.length ? `<div class="card" style="grid-column:1/-1"><p class="small muted" style="margin:0">Chưa thuộc nhóm nào (không hiện trong ô chọn của đơn): ${unassigned.map((k) => `<b>${esc(k.name)}</b>`).join(', ')}.</p></div>` : ''}
      <div class="card" style="grid-column:1/-1">
        <h3>Vật tư dùng chung</h3>
        <p class="small muted" style="margin-top:-6px">Tiền nhập tính hết vào <b>chi phí vận hành</b>. Không chọn trong đơn. Bấm <b>Ghi đã dùng</b> (hoặc sửa ô điều chỉnh tồn kho) để biết đã xài bao nhiêu, số tiền chi phí không đổi.</p>
        ${supplies.length ? `<div class="table-wrap"><table><thead><tr><th>Vật tư</th><th class="num">Đã nhập</th><th class="num">Đã dùng</th><th class="num">Còn</th><th class="num">Tiền đã nhập</th><th></th></tr></thead><tbody>
          ${supplies.map((k) => {
            const st = num(stock.packaging[k.id]);
            const used = Math.max(0, -num(k.adjust));
            return `<tr><td><b>${esc(k.name)}</b></td><td class="num">${bought(k.id)}</td><td class="num">${used}</td>
              <td class="num ${st <= lowOf(k) ? 'neg' : ''}"><b>${st}</b> ${stockBadge(st, lowOf(k))}${stock.incoming.packaging[k.id] ? `<br><span class="small muted">đang về +${num(stock.incoming.packaging[k.id])}</span>` : ''}</td><td class="num">${money(spent(k.id))}</td>
              <td style="white-space:nowrap"><button class="btn ghost sm" data-action="use-pack" data-id="${k.id}">Ghi đã dùng</button>
                <button class="icon-btn" data-action="edit-item" data-kind="packaging" data-id="${k.id}" title="Sửa">✎</button><button class="icon-btn del" data-action="del-pack" data-id="${k.id}" title="Xoá">🗑</button></td></tr>`;
          }).join('')}</tbody></table></div>` : '<div class="empty">Chưa có vật tư dùng chung. Bấm “＋ Vật tư dùng chung” để thêm băng keo, giấy chống sốc, ghim bấm…</div>'}
      </div>
    </div>`;
}

/**
 * Fix the stock of a packaging item (tape, glass bags…): count what is really left, or note what was
 * used up. Only the stock adjustment changes; import slips, prices and operating cost never do, so an
 * estimated quantity on a slip can be corrected here without touching any money figure.
 */
function openStockDialog(k, mode = 'count') {
  const stockNow = num(stock.packaging[k.id]);
  const usedNow = Math.max(0, -num(k.adjust));
  const st = { mode, n: mode === 'count' ? stockNow : 1 };
  openModal({
    title: `Chỉnh tồn kho: ${esc(k.name)}`,
    wide: false,
    body: `<form id="stock-form" class="form-grid" style="grid-template-columns:1fr" onsubmit="return false">
      <div class="seg" id="st-mode" style="justify-self:start">
        <button type="button" data-v="count">Đếm lại số còn</button>
        <button type="button" data-v="used">Ghi đã dùng / hao</button>
      </div>
      <label class="field"><span id="st-label"></span><input type="number" id="st-n" min="0" step="any" required></label>
      <div class="summary" id="st-sum"></div>
      <p class="small muted">Chỉ sửa số lượng tồn kho. Giá nhập, giá trung bình mỗi cái và tiền nhập hàng giữ nguyên.</p>
    </form>`,
    foot: `<button class="btn ghost" data-close2>Huỷ</button><button class="btn" id="st-save">Lưu</button>`,
    onMount(m) {
      const result = () => (st.mode === 'count' ? num(st.n) : stockNow - num(st.n));
      const draw = () => {
        $$('#st-mode button', m).forEach((b) => b.classList.toggle('on', b.dataset.v === st.mode));
        $('#st-label', m).textContent = st.mode === 'count' ? 'Số còn thực tế (đếm được)' : 'Đã dùng / hao thêm bao nhiêu?';
        const diff = result() - stockNow;
        $('#st-sum', m).innerHTML = `<div><span>Tồn kho</span><b>${stockNow} → ${result()}</b></div>`
          + `<div><span>Chênh lệch</span><b class="${signCls(diff)}">${diff > 0 ? '+' : ''}${diff}</b></div>`
          + (k.shared ? `<div><span>Đã dùng</span><b>${usedNow} → ${Math.max(0, usedNow - diff)}</b></div>` : '');
      };
      $('#st-n', m).value = st.n;
      $('#st-n', m).addEventListener('input', (e) => { st.n = e.target.value; draw(); });
      $('#st-mode', m).onclick = (e) => {
        const v = e.target.dataset.v;
        if (!v || v === st.mode) return;
        st.mode = v;
        st.n = v === 'count' ? stockNow : 1;
        $('#st-n', m).value = st.n;
        draw();
      };
      draw();
      $('[data-close2]', m).onclick = () => m.close();
      $('#st-save', m).onclick = async () => {
        if (!$('#stock-form', m).reportValidity()) return;
        const diff = result() - stockNow;
        if (!diff) return toast('Số lượng không đổi');
        await store.upsert('packaging', { ...k, adjust: adjustForCount(k.adjust, stockNow, result()) });
        m.close();
        toast(`Tồn ${esc(k.name)}: ${stockNow} → ${result()}`);
      };
    },
  });
}

/** Choose which packaging tools belong to a list ("product" or "order"): the tools ticked are offered in the order form. */
function openPackUseDialog(use) {
  const all = orderPackaging();
  if (!all.length) return notify('Chưa có dụng cụ đóng gói nào. Bấm “＋ Dụng cụ” để thêm.');
  const forOrder = use === 'order';
  const picked = new Set(all.filter((k) => inUse(k, use)).map((k) => k.id));
  const d = document.createElement('dialog');
  d.className = 'confirm wrap-dialog';
  d.innerHTML = `<div class="modal-body">
    <h3 style="margin:0 0 6px">⚙ ${forOrder ? 'Dụng cụ đóng gói đơn hàng' : 'Dụng cụ đóng gói sản phẩm'}</h3>
    <p class="small muted" style="margin:0 0 10px">${forOrder ? 'Tích hộp / túi ngoài dùng cho cả đơn.' : 'Tích dụng cụ dùng để đóng gói từng sản phẩm.'} Một dụng cụ có thể thuộc cả hai nhóm. Chỉ dụng cụ đã tích mới hiện trong ô chọn khi lên đơn.</p>
    <div class="wrap-list">${all.map((k) => `<label class="wrap-opt"><input type="checkbox" data-w="${esc(k.id)}" ${picked.has(k.id) ? 'checked' : ''}><span>${esc(k.name)}</span><span class="small muted">${money(costs.packaging[k.id])}</span></label>`).join('')}</div>
    <div class="small" id="wrap-count" style="margin-top:8px"></div>
  </div>
  <div class="modal-foot"><button class="btn ghost" value="close">Huỷ</button><button class="btn ghost" value="all">Tích tất cả</button><button class="btn ghost" value="none">Bỏ tích hết</button><button class="btn" value="save">Lưu</button></div>`;
  const count = () => { $('#wrap-count', d).textContent = `Đã chọn ${picked.size} / ${all.length} dụng cụ`; };
  d.addEventListener('change', (e) => {
    if (e.target.dataset.w === undefined) return;
    if (e.target.checked) picked.add(e.target.dataset.w); else picked.delete(e.target.dataset.w);
    count();
  });
  d.addEventListener('click', (e) => {
    const v = e.target.closest('button')?.value;
    if (v === 'all' || v === 'none') {
      picked.clear();
      if (v === 'all') all.forEach((k) => picked.add(k.id));
      $$('input[data-w]', d).forEach((i) => { i.checked = picked.has(i.dataset.w); });
      count();
    } else if (v) d.close(v);
  });
  d.addEventListener('close', async () => {
    if (d.returnValue === 'save') {
      const changed = all.filter((k) => inUse(k, use) !== picked.has(k.id)).map((k) => ({ ...k, [USES[use]]: picked.has(k.id) }));
      if (changed.length) await store.upsertMany('packaging', changed);
      toast(`Đã lưu: ${picked.size} dụng cụ cho ${forOrder ? 'đóng gói đơn hàng' : 'đóng gói sản phẩm'}`);
    }
    d.remove();
  });
  document.body.append(d);
  count();
  d.showModal();
}

function openPackForm(existing, init = {}) {
  const k = existing ? { ...existing } : { name: '', baseCost: 0, lowStock: '', adjust: 0, shared: false, ...init };
  openModal({
    title: existing ? (k.shared ? 'Sửa vật tư dùng chung' : 'Sửa dụng cụ đóng gói') : (k.shared ? 'Thêm vật tư dùng chung' : 'Thêm dụng cụ đóng gói'),
    wide: false,
    body: `<form id="pack-form" class="form-grid" style="grid-template-columns:1fr 1fr">
      <label class="field" style="grid-column:1/-1">Tên<input name="name" value="${esc(k.name)}" required placeholder="VD: Hộp carton 10x10"></label>
      <label class="field">Giá gốc (khi chưa có phiếu nhập)<input type="number" min="0" step="any" name="baseCost" value="${num(k.baseCost)}"></label>
      <label class="field">Cảnh báo khi tồn ≤<input type="number" min="0" name="lowStock" value="${esc(k.lowStock ?? '')}" placeholder="${settings.lowStock}"></label>
      <label class="field">Điều chỉnh tồn kho (±)<input type="number" step="any" name="adjust" value="${num(k.adjust)}" title="Số âm = đã dùng hoặc hao, số dương = đếm thấy thêm"></label>
      <div class="field" id="use-wrap" style="grid-column:1/-1"><span>Dùng cho</span>
        <label class="check"><input type="checkbox" name="forProduct" ${inUse(k, 'product') ? 'checked' : ''}> Đóng gói sản phẩm (từng dòng trong đơn)</label>
        <label class="check"><input type="checkbox" name="forOrder" ${inUse(k, 'order') ? 'checked' : ''}> Đóng gói cả đơn (hộp / túi ngoài)</label></div>
      <label class="check sharedcheck" style="grid-column:1/-1"><input type="checkbox" name="shared" ${k.shared ? 'checked' : ''}> <span><b>Vật tư dùng chung</b> (băng keo, giấy chống sốc, ghim…): tiền nhập tính vào chi phí vận hành, không chọn trong đơn hàng.</span></label>
      <p class="small muted" style="grid-column:1/-1;margin:0">Điều chỉnh tồn kho: số <b>âm</b> = đã dùng hoặc hao, số <b>dương</b> = đếm thấy thêm. Việc này không làm đổi số tiền chi phí.</p>
    </form>
    ${existing ? `<p class="small">Giá TB: <b>${money(costs.packaging[k.id])}</b> · Tồn: <b>${num(stock.packaging[k.id])}</b></p>` : ''}`,
    foot: `<button class="btn ghost" data-close2>Huỷ</button><button class="btn" id="k-save">Lưu</button>`,
    onMount(m) {
      const form = $('#pack-form', m);
      // shared supplies are never picked in an order, so the two lists do not apply to them
      const syncShared = () => { $('#use-wrap', m).hidden = form.shared.checked; };
      form.shared.addEventListener('change', syncShared);
      syncShared();
      $('[data-close2]', m).onclick = () => m.close();
      $('#k-save', m).onclick = async () => {
        if (!form.reportValidity()) return;
        const d = formData(form);
        await store.upsert('packaging', { ...k, name: d.name.trim(), baseCost: num(d.baseCost), lowStock: d.lowStock === '' ? null : num(d.lowStock), adjust: num(d.adjust), shared: d.shared === 'on', forProduct: d.forProduct === 'on', forOrder: d.forOrder === 'on' });
        m.close();
      };
    },
  });
}

function openPresetForm(existing) {
  const pr = existing ? { ...existing } : { name: '', pack1: '', pack2: '', pack3: '' };
  openModal({
    title: existing ? 'Sửa bộ đóng gói' : 'Thêm bộ đóng gói',
    wide: false,
    body: `<form id="preset-form" class="form-grid" style="grid-template-columns:1fr">
      <label class="field">Tên bộ<input name="name" value="${esc(pr.name)}" required placeholder="VD: Gói quà for her"></label>
      ${PACK_SLOTS.map((s, i) => `<label class="field">Dụng cụ ${i + 1}<select name="${s}">${options(toolsFor('product', pr[s]), pr[s], '— không —')}</select></label>`).join('')}
      <div class="summary"><div><span>Chi phí bộ</span><b id="pr-cost"></b></div></div>
    </form>`,
    foot: `<button class="btn ghost" data-close2>Huỷ</button><button class="btn" id="pr-save">Lưu</button>`,
    onMount(m) {
      const form = $('#preset-form', m);
      const sync = () => ($('#pr-cost', m).textContent = money(presetCost(formData(form))));
      form.addEventListener('change', sync);
      sync();
      $('[data-close2]', m).onclick = () => m.close();
      $('#pr-save', m).onclick = async () => {
        if (!form.reportValidity()) return;
        const d = formData(form);
        await store.upsert('presets', { ...pr, name: d.name.trim(), pack1: d.pack1, pack2: d.pack2, pack3: d.pack3 });
        m.close();
      };
    },
  });
}

/* ================= SETTINGS ================= */
/* ================= WEB SHOP (cửa hàng cho khách) ================= */
// The web shop is a separate website. Until the shop sets its own address it is the GitHub Pages address of this repository.
const DEFAULT_SHOP_URL = 'https://tiemnhahani-store.web.app/';
const shopUrl = () => (settings.shopUrl || '').trim() || DEFAULT_SHOP_URL;

/** Status of the live sync: the shop's documents follow the inventory by themselves. */
function shopLiveCard() {
  const st = ui.shopSync;
  const state = !st ? 'Sắp cập nhật…' : st.state === 'error' ? `<span class="neg">Chưa cập nhật được: ${esc(st.text)}</span>`
    : `<span class="pos">✓ Cửa hàng đã khớp với kho</span> <span class="muted">(${st.count} sản phẩm${st.wrote ? `, vừa ghi ${st.wrote} thay đổi` : ''}${st.failed ? `, ${st.failed} ảnh không tải được` : ''}, lúc ${new Date(st.at).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })})</span>`;
  return `<p class="small" style="margin:0 0 8px">${state}</p>
    <label class="check" style="display:flex;gap:8px;align-items:center;width:auto"><input type="checkbox" id="ws-auto" style="width:auto;margin:0" ${settings.shopAuto === false ? '' : 'checked'}> Tự cập nhật cửa hàng khi kho hoặc sản phẩm thay đổi</label>
    <p style="margin:10px 0 0"><button class="btn pink" data-action="sync-shop-now">⟳ Cập nhật cửa hàng ngay</button></p>
    <p class="small muted" style="margin:8px 0 0">Mọi thay đổi về giá, tồn kho, ảnh, sản phẩm ẩn / hiện tự lên cửa hàng sau vài giây khi trang quản lý đang mở. Đơn khách đặt trên cửa hàng về mục <b>📬 Đơn từ web</b> ở trang Đơn hàng.</p>`;
}

function pageWebshop() {
  const open = { ...settings, shopHidden: [] };
  const list = S.products.filter((p) => onShop(p, open));
  const hidden = new Set(settings.shopHidden || []);
  const shown = list.filter((p) => !hidden.has(p.id));
  const stockOf = (p) => (hasVariants(p) ? p.variants.reduce((n, v) => n + Math.max(0, vStock(p.id, v.id)), 0) : Math.max(0, num(stock.products[p.id])));
  const row = (p) => {
    const n = stockOf(p);
    return `<tr class="${hidden.has(p.id) ? 'inactive' : ''}">
      <td style="width:44px"><input type="checkbox" data-wshow="${esc(p.id)}" ${hidden.has(p.id) ? '' : 'checked'} aria-label="Hiện ${esc(p.name)} trên cửa hàng web"></td>
      <td><span class="item">${thumb(p.image, p.name, 'sm')}<span><b>${esc(p.name)}</b><br><span class="small muted">${esc(isCombo(p) ? COMBO_LABEL : (p.group || '').trim() || 'Chưa có danh mục')}</span></span></span></td>
      <td class="num">${money(p.salePrice)}${(p.tiers || []).length ? '<br><span class="small muted">có giá mua nhiều</span>' : ''}</td>
      <td class="num">${n > 0 ? n : '<span class="chip out">Hết hàng</span>'}</td>
      <td><input data-wdesc="${esc(p.id)}" value="${esc(settings.shopDesc?.[p.id] || '')}" placeholder="Mô tả ngắn cho khách (không bắt buộc)" maxlength="300" aria-label="Mô tả ${esc(p.name)}" style="width:100%;min-width:200px"></td>
    </tr>`;
  };
  return `
    <div class="page-head"><div><h1>Cửa hàng web</h1><p>Trang cho khách tự chọn sản phẩm, thêm vào giỏ và điền thông tin đặt hàng. Khách gửi đơn cho bạn bằng một tin nhắn soạn sẵn qua Instagram / Threads.</p></div></div>
    <div class="grid2">
      <div class="card">
        <h3>Thông tin cửa hàng</h3>
        <label class="field">Tên cửa hàng<input id="ws-name" value="${esc(settings.shopName || '')}" placeholder="Hani"></label>
        <label class="field">Lời chào trên trang<input id="ws-welcome" value="${esc(settings.shopWelcome || '')}" placeholder="VD: Món quà nho nhỏ, kỉ niệm &quot;to đùng&quot;"></label>
        <label class="field">Tài khoản Instagram của shop<input id="ws-ig" value="${esc(settings.shopInstagram || '')}" placeholder="vd: hani.shop (không cần @)"></label>
        <label class="field">Tài khoản Threads của shop<input id="ws-threads" value="${esc(settings.shopThreads || '')}" placeholder="vd: hani.shop (không cần @)"></label>
        <label class="field">Địa chỉ website cửa hàng<input id="ws-url" value="${esc(settings.shopUrl || '')}" placeholder="${DEFAULT_SHOP_URL}"></label>
        <p class="small muted" style="margin:6px 0 0">Hai tài khoản này tạo nút “Mở chat” cho khách sau khi họ sao chép tin đặt hàng. Cửa hàng là một website riêng, không liên kết với trang quản lý này. Phí ship đồng giá lấy từ trang Cài đặt (đang là ${money(shipFlat())}).</p>
      </div>
      <div class="card">
        <h3>Đưa lên web</h3>
        <p class="small" style="margin:0 0 8px">Sẽ hiện <b>${shown.length}</b> / ${list.length} sản phẩm. Sản phẩm trong danh mục <b>Hết bán</b> không bao giờ hiện. Số lượng còn lại là số tồn đang có trừ các đơn đang mở.</p>
        ${store.mode === 'firebase' ? shopLiveCard() : `<button class="btn pink" data-action="export-catalog">⬇ Xuất danh mục cho cửa hàng web</button>
        <p class="small muted" style="margin:8px 0 0">Đang dùng chế độ xuất file. Muốn kho và sản phẩm tự đồng bộ lên cửa hàng, chuyển trang quản lý sang Firebase (xem <b>HUONG-DAN-FIREBASE.md</b>).</p>
        <ol class="small" style="margin:10px 0 0;padding-left:20px;line-height:1.55">
          <li>Bấm nút trên, được file <b>catalog.json</b> (ảnh đã thu nhỏ, <b>không có giá vốn hay thông tin khách</b>).</li>
          <li>Đưa file đó vào thư mục <code>docs/</code> của kho mã trên GitHub, thay file catalog.json cũ (hoặc gửi file cho tôi, tôi cập nhật giúp). Chỉ thư mục này được mở công khai cho khách.</li>
          <li>Mỗi lần đổi giá, đổi mô tả hay tồn kho thay đổi nhiều thì xuất lại.</li>
        </ol>`}
        <p class="small muted" style="margin:10px 0 0">Link cửa hàng gửi cho khách: <b>${esc(shopUrl())}</b> <button type="button" class="link-btn" data-action="copy-shop-url">Sao chép</button></p>
      </div>
    </div>
    <div class="card table-wrap" style="margin-top:16px">
      <h3>Sản phẩm hiện trên cửa hàng</h3>
      ${list.length ? `<table><thead><tr><th></th><th>Sản phẩm</th><th class="num">Giá</th><th class="num">Còn</th><th>Mô tả cho khách</th></tr></thead><tbody>${list.map(row).join('')}</tbody></table>` : '<div class="empty">Chưa có sản phẩm nào để đưa lên web.</div>'}
    </div>`;
}

const shrunk = new Map(); // picture reference + size -> small data URL, so a picture is shrunk once per visit
const blobToData = (blob) => new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(r.result); r.onerror = reject; r.readAsDataURL(blob); });
/** The pictures of the products on the shop, shrunk: the product's own at 480px, its variants' at 200px. */
async function catalogImages(list) {
  const want = new Map();
  for (const p of list) if (p.image) want.set(p.image, 480);
  for (const p of list) for (const v of p.variants || []) if (v.image && !want.has(v.image)) want.set(v.image, 200);
  const images = {};
  let failed = 0;
  const queue = [...want];
  const worker = async () => {
    while (queue.length) {
      const [ref, max] = queue.shift();
      const key = `${max}|${ref}`;
      try {
        if (!shrunk.has(key)) {
          const res = await fetch(imgSrc(ref));
          if (!res.ok) throw new Error(res.status);
          shrunk.set(key, await blobToData(await resizeImage(await res.blob(), max)));
        }
        images[ref] = shrunk.get(key);
      } catch { failed += 1; }
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  return { images, failed };
}

/* ---- live sync of the web shop (Firebase): the shop's documents follow products, prices and stock ---- */
let shopKnown = null, shopBusy = false, shopAgain = false, shopTimer = null;
function scheduleShopSync() {
  if (store.mode !== 'firebase' || !store.user || !settings || settings.shopAuto === false) return; // `settings` is not there until the first draw
  clearTimeout(shopTimer);
  shopTimer = setTimeout(() => syncShop(), 4000);
}
/** Write to the shop what changed since the last time. `force` rewrites every product (and removes stale ones). */
async function syncShop({ force = false } = {}) {
  if (store.mode !== 'firebase' || !store.user) return;
  if (shopBusy) { shopAgain = true; return; }
  shopBusy = true;
  try {
    await store.whenReady();
    derive();
    shopKnown ||= await store.readShopKnown();
    const known = force ? { products: Object.fromEntries(Object.keys(shopKnown.products).map((id) => [id, ''])), info: '' } : shopKnown;
    const { images, failed } = await catalogImages(S.products.filter((p) => onShop(p, settings)));
    const catalog = buildCatalog(S, settings, images);
    const diff = diffCatalog(known, catalog);
    if (diff.info || diff.products.length || diff.remove.length) await store.publishShop(diff);
    shopKnown = diff.next;
    ui.shopSync = { state: 'ok', at: Date.now(), wrote: diff.products.length + diff.remove.length, count: catalog.products.length, failed };
  } catch (err) {
    shopKnown = null;
    ui.shopSync = { state: 'error', text: describeError(err).text };
  } finally {
    shopBusy = false;
    if (currentTab() === 'webshop' && !document.querySelector('dialog[open]') && !/INPUT|TEXTAREA/.test(document.activeElement?.tagName || '')) render();
    if (shopAgain) { shopAgain = false; scheduleShopSync(); }
  }
}

/** The orders customers sent from the web shop that nobody has turned into an order yet, oldest first. */
const webInbox = () => (S.shopOrders || []).filter((o) => o.status === 'new').sort((a, b) => num(a.createdAt) - num(b.createdAt));

/** Make the catalog file: pictures are fetched, shrunk and embedded so the shop page needs nothing else. */
async function exportCatalog() {
  const list = S.products.filter((p) => onShop(p, settings));
  if (!list.length) return notify('Chưa có sản phẩm nào để đưa lên cửa hàng web.');
  toast(`Đang chuẩn bị ${list.length} sản phẩm…`, 4000);
  const { images, failed } = await catalogImages(list);
  const catalog = buildCatalog(S, settings, images);
  const json = JSON.stringify(catalog);
  await download('catalog.json', json, 'application/json');
  notify(`Đã xuất catalog.json: ${catalog.products.length} sản phẩm, ${(json.length / 1024 / 1024).toFixed(1)} MB.${failed ? ` ${failed} ảnh không tải được nên sản phẩm đó hiện không có ảnh.` : ''} Đưa file vào thư mục docs/ của kho mã để cập nhật cửa hàng web.`);
}

/**
 * Turn a parsed order message into an order for the form: { prefill } or { error }.
 * `webOrderId` ties the order to its entry in the web inbox, so saving it closes that entry.
 */
function prefillFromMessage(r, webOrderId = '') {
  if (!r.items.length) return { error: 'Không đọc được sản phẩm trong tin này. Tin cần có dòng mã “#HANI …” ở cuối (tin tạo từ cửa hàng web).' };
  const known = r.items.filter((i) => product(i.pid));
  if (!known.length) return { error: 'Các sản phẩm trong tin này không còn trong kho của bạn.' };
  const lost = r.items.length - known.length;
  const totals = {};
  for (const i of known) totals[i.pid] = (totals[i.pid] || 0) + i.qty;
  const items = known.map((i) => {
    const p = product(i.pid);
    const v = i.vid ? variantOf(i.pid, i.vid) : null;
    const pr = store.get('presets', p.defaultPreset);
    return { ...blankLine(), productId: i.pid, variantId: v ? v.id : '', qty: i.qty, price: tierPrice(p, totals[i.pid], variantPrice(p, v)), pack1: pr?.pack1 || '', pack2: pr?.pack2 || '', pack3: pr?.pack3 || '' };
  });
  const note = [r.phone && `SĐT: ${r.phone}`, r.address && `Địa chỉ: ${r.address}`, r.name && `Người nhận: ${r.name}`, r.note && `Khách ghi chú: ${r.note}`, ...r.itemNotes.map((t) => `Ghi chú SP — ${t}`), lost ? `⚠ ${lost} sản phẩm trong tin không còn trong kho, kiểm tra lại với khách.` : ''].filter(Boolean).join('\n');
  const prefill = { platform: 'instagram', date: today(), customer: r.account || r.name, status: 'pending', note, shipFee: shipFlat(), shipPayer: 'customer', items };
  if (webOrderId) prefill.webOrderId = webOrderId;
  return { prefill };
}

/** Cost of the next piece to be sold from a first-in-first-out product. */
const fifoNextUnit = (f) => { let skip = f.total; for (const b of f.batches) { if (skip < b.qty) return b.unit; skip -= b.qty; } return f.batches[f.batches.length - 1].unit; };

/** An order from a chat message the shop owner pasted (free text + a link back to the conversation). */
function prefillFromChat(r) {
  if (!r.items.length && !r.phone && !r.address && !r.account) {
    return { error: 'Không đọc được gì từ tin này. Tin cần có sản phẩm kèm số lượng (VD: “Móc khoá x2”) và/hoặc thông tin khách.' };
  }
  const totals = {};
  for (const i of r.items) if (i.productId) totals[i.productId] = (totals[i.productId] || 0) + i.qty;
  const items = r.items.map((i) => {
    const given = i.price ? Math.round(i.price / i.qty) : 0; // the message prices the whole line
    if (!i.productId) return { ...blankLine(), productName: i.name, qty: i.qty, price: given };
    const p = product(i.productId);
    const v = i.variantId ? variantOf(i.productId, i.variantId) : null;
    const pr = store.get('presets', p.defaultPreset);
    return { ...blankLine(), productId: i.productId, variantId: v ? v.id : '', qty: i.qty, price: given || tierPrice(p, totals[i.productId], variantPrice(p, v)), pack1: pr?.pack1 || '', pack2: pr?.pack2 || '', pack3: pr?.pack3 || '' };
  });
  const lost = r.items.filter((i) => !i.productId);
  const guess = r.items.filter((i) => i.productId && i.fuzzy);
  const goods = items.reduce((n, l) => n + num(l.qty) * num(l.price), 0);
  const customerNote = [r.name && `Họ tên: ${r.name}`, r.phone && `SĐT: ${r.phone}`, r.address && `Địa chỉ: ${r.address}`].filter(Boolean).join('\n');
  const note = [
    r.note && `Khách ghi chú: ${r.note}`,
    r.total && r.total !== goods + num(r.shipPayer === 'shop' ? 0 : r.shipFee) && `⚠ Tin ghi tổng đơn ${money(r.total)}, app tính ${money(goods + num(r.shipPayer === 'shop' ? 0 : r.shipFee))}. Kiểm tra lại giá.`,
    lost.length && `⚠ Chưa gắn được sản phẩm: ${lost.map((i) => `${i.name} ×${i.qty}`).join(', ')}. Chọn lại trong danh sách.`,
    guess.length && `⚠ Đoán theo tên, kiểm tra lại: ${guess.map((i) => `“${i.name}” → ${itemLabel(i.productId, i.variantId)}`).join('; ')}.`,
    r.unread.length && `⚠ Dòng chưa đọc được: ${r.unread.join(' / ')}`,
  ].filter(Boolean).join('\n');
  const prefill = { platform: r.platform || 'instagram', date: today(), customer: r.account || r.name, customerNote, status: 'pending', note, shipFee: r.shipFee, shipPayer: r.shipPayer, items };
  const link = safeLink(r.link);
  if (link) prefill.messageLink = link;
  return { prefill, chat: r };
}

/** Open the order form filled in from a message; asks first when a half-typed new order would be replaced. */
async function openOrderFromMessage(text, webOrderId = '', closeCurrent = () => {}, extra = {}) {
  // a message made by the web shop carries the machine line "#HANI …"; anything else is read as free chat text
  const { prefill, error } = /(^|\n)\s*#HANI\b/.test(String(text)) ? prefillFromMessage(parseOrderMessage(text), webOrderId)
    : prefillFromChat(applyExtras(parseChatOrder(text, S.products, { shipFlat: shipFlat() }), extra));
  if (error) return { error };
  if (getDraft('new') && !(await ask('Bạn đang có một đơn mới nhập dở. Thay bằng đơn từ tin nhắn này?', 'Thay thế'))) return { cancelled: true };
  deleteDraft('new');
  closeCurrent(); // the form and the dialog that started it share one window: close that one before the form opens
  openOrderFormNow(undefined, prefill);
  return {};
}

/** Paste the order message a customer sent from the web shop: it opens a new order already filled in. */
function openPasteOrder() {
  openModal({
    title: 'Dán đơn từ khách',
    wide: false,
    body: `<p class="muted" style="margin-top:0">Dán tin nhắn chứa đơn hàng: <b>sản phẩm + số lượng + phí ship</b>, <b>thông tin khách</b> và <b>link tới cuộc trò chuyện</b>. App mở một đơn mới đã điền sẵn (sản phẩm, số lượng, giá, ship, khách, link) để bạn kiểm tra trước khi lưu. Cũng đọc được tin tạo từ cửa hàng web (có dòng <code>#HANI …</code>).</p>
      <textarea id="paste-msg" rows="11" style="width:100%" placeholder="Móc khoá mica in ảnh x2&#10;Cúp pha lê mini vàng x1&#10;Ship: 15k   (hoặc: freeship)&#10;Tên: Nguyễn Lan&#10;SĐT: 0912345678&#10;Địa chỉ: 12 Lê Lợi, Q.1&#10;IG: @lan.ng&#10;https://www.instagram.com/direct/t/…"></textarea>
      <div class="form-grid" style="margin-top:10px">
        <label class="field">Tên tài khoản (Instagram / Threads)<input id="paste-account" placeholder="@username"></label>
        <label class="field">Link tin nhắn khách<input id="paste-link" placeholder="https://… (dán link cuộc trò chuyện)"></label>
      </div>
      <details class="dc-install" open><summary>Tin mẫu để đồng nghiệp copy</summary>
        <p class="small muted" style="margin:6px 0">Copy tin này, điền vào các ô <b>[ngoặc vuông]</b> (xoá dòng sản phẩm 2 nếu không dùng), rồi gửi cho khách xác nhận hoặc dán lại vào ô trên để tạo đơn. <b>Tên tài khoản</b> và <b>link tin nhắn</b> điền ở hai ô riêng bên trên, không cần đưa vào tin.</p>
        <textarea id="tpl-msg" rows="13" readonly style="width:100%;font-size:13px">${esc(ORDER_TEMPLATE)}</textarea>
        <button type="button" class="btn ghost sm" id="tpl-copy" style="margin-top:6px">📋 Sao chép tin mẫu</button>
        <ul class="small" style="margin:8px 0 0;padding-left:20px;line-height:1.6">
          <li><b>Giá</b> ghi sau dấu hai chấm là giá cả dòng (VD: <b>x 2 : 800k</b> là 2 cái, tổng 800.000đ); không ghi giá thì app lấy giá trong kho.</li>
          <li>Hai ô <b>Tên tài khoản</b> và <b>Link tin nhắn</b> ưu tiên hơn nội dung tin (tin có ghi sẵn thì vẫn đọc nếu hai ô để trống). Họ tên, SĐT, địa chỉ vào <b>Ghi chú khách hàng</b> (chỉ hiện khi mở chi tiết đơn).</li>
        </ul>
      </details>
      <details class="dc-install"><summary>Cách viết tin để app đọc đúng</summary>
        <ul class="small" style="margin:6px 0 0;padding-left:20px;line-height:1.6">
          <li>Mỗi sản phẩm một dòng, số lượng ghi <b>x2</b>, <b>- 2</b> hoặc <b>2 cái</b>. Tên viết tắt, không dấu vẫn nhận (VD: “cup do x2”); không khớp sản phẩm nào thì thành dòng “chưa gắn” để bạn chọn lại.</li>
          <li>Ship: <b>ship 15k</b> / <b>ship đồng giá</b> (khách chịu), <b>freeship</b> hoặc <b>shop chịu ship</b> (shop chịu), số tiền khác thì ghi rõ. Không ghi thì tính ship đồng giá khách chịu.</li>
          <li>Khách: có thể có nhãn (<b>Tên:</b>, <b>SĐT:</b>, <b>Địa chỉ:</b>, <b>IG:</b> / <b>Threads:</b>) hoặc viết thẳng từng dòng. Link tin nhắn dán ở đâu cũng được; link threads.net / instagram.com tự chọn đúng nền tảng.</li>
        </ul></details>
      <p class="err" id="paste-err" role="alert" style="margin:6px 0 0"></p>`,
    foot: `<button class="btn ghost" data-close2>Huỷ</button><button class="btn" id="paste-go">Tạo đơn từ tin nhắn</button>`,
    onMount(m) {
      $('#paste-msg', m).focus();
      $('#tpl-copy', m).onclick = async () => {
        try { await navigator.clipboard.writeText(ORDER_TEMPLATE); toast('Đã sao chép tin mẫu'); }
        catch { const t = $('#tpl-msg', m); t.focus(); t.select(); notify('Chưa tự sao chép được. Tin mẫu đã được bôi đen, bạn bấm Ctrl + C để sao chép.'); }
      };
      $('[data-close2]', m).onclick = () => m.requestClose();
      $('#paste-go', m).onclick = async () => {
        const link = $('#paste-link', m).value.trim();
        if (link && !safeLink(link)) { $('#paste-err', m).textContent = 'Link tin nhắn chưa đúng, cần bắt đầu bằng https://'; return; }
        const out = await openOrderFromMessage($('#paste-msg', m).value, '', () => m.close(), { account: $('#paste-account', m).value, link });
        if (out.error) $('#paste-err', m).textContent = out.error;
      };
    },
  });
}

/** Orders customers sent from the web shop: turn one into an order, or set it aside. */
function openWebOrders() {
  const list = webInbox();
  const when = (t) => new Date(num(t)).toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });
  const lines = (o) => (o.items || []).map((i) => `${esc(itemLabel(i.pid, i.vid))} ×${num(i.qty)}`).join(', ');
  openModal({
    title: `Đơn từ cửa hàng web${list.length ? ` (${list.length})` : ''}`,
    wide: false,
    body: list.length ? `<p class="muted" style="margin-top:0">Khách tự đặt trên cửa hàng web. Bấm <b>Tạo đơn</b> để mở đơn đã điền sẵn, kiểm tra rồi lưu; lưu xong đơn tự rời khỏi danh sách này.</p>
      <div class="web-list">${list.map((o) => `<div class="web-order" data-wid="${esc(o.id)}">
        <div class="web-head"><b>${esc(o.customer?.name || '')}</b>${o.customer?.account ? ` <span class="muted">${esc(o.customer.account)}</span>` : ''}<span class="muted small" style="margin-left:auto">${when(o.createdAt)}</span></div>
        <div class="small">${lines(o) || '—'}</div>
        <div class="small muted">SĐT ${esc(o.customer?.phone || '')} · ${esc(o.customer?.address || '')}</div>
        ${o.customer?.note ? `<div class="small">Ghi chú: ${esc(o.customer.note)}</div>` : ''}
        <div class="web-act"><b>${money(o.total)}</b><span style="flex:1"></span><button class="btn ghost sm" data-web-skip="${esc(o.id)}">Bỏ qua</button><button class="btn sm" data-web-make="${esc(o.id)}">Tạo đơn</button></div>
      </div>`).join('')}</div>` : '<div class="empty">Chưa có đơn nào từ cửa hàng web.</div>',
    foot: '<button class="btn ghost" data-close2>Đóng</button>',
    onMount(m) {
      $('[data-close2]', m).onclick = () => m.requestClose();
      m.addEventListener('click', async (e) => {
        const make = e.target.closest('[data-web-make]');
        const skip = e.target.closest('[data-web-skip]');
        if (make) {
          const o = store.get('shopOrders', make.dataset.webMake);
          if (!o) return;
          const out = await openOrderFromMessage(o.message, o.id, () => m.close());
          if (out.error) notify(out.error);
        }
        if (skip && (await ask('Bỏ qua đơn này? Đơn sẽ rời khỏi danh sách (khách không biết).', 'Bỏ qua'))) {
          const o = store.get('shopOrders', skip.dataset.webSkip);
          if (o) await store.upsert('shopOrders', { ...o, status: 'skipped' });
          skip.closest('.web-order').remove();
        }
      });
    },
  });
}

function pageSettings() {
  const mapCount = Object.keys(settings.shopeeMap || {}).length;
  return `
    <div class="page-head"><div><h1>Cài đặt</h1><p>Lưu trữ, chia sẻ và sao lưu dữ liệu.</p></div></div>
    <div class="grid two">
      <div class="card">
        <h3>Lưu trữ & chia sẻ</h3>
        ${store.mode === 'firebase' ? `
          <p>✅ Đang đồng bộ online qua Firebase. Mọi thay đổi hiện ngay trên máy đồng nghiệp.</p>
          <p class="small muted">Đăng nhập: <b>${esc(store.user?.email || '')}</b></p>
          <div class="toolbar"><button class="btn" data-action="copy-link">Sao chép link gửi đồng nghiệp</button><button class="btn ghost" data-action="sign-out">Đăng xuất</button></div>
          <p class="small muted">Đồng nghiệp cần đăng nhập Google bằng email đã được thêm vào <code>firestore.rules</code>.</p>`
        : store.mode === 'artifact' ? `
          <p>✅ Dữ liệu lưu online và dùng chung. Ai được chia sẻ trang này đều thấy cùng một dữ liệu, cập nhật ngay khi có người sửa.</p>
          <p class="small muted">Để thêm đồng nghiệp: bấm <b>Share</b> ở góc trên trang, mời bằng email với quyền <b>Editor</b> (hoặc Contributor nếu cùng team). Người chỉ có quyền xem sẽ không lưu được thay đổi.</p>`
        : `
          <p>⚠️ Đang ở chế độ <b>chỉ máy này</b>: dữ liệu lưu trong trình duyệt, đồng nghiệp chưa xem được.</p>
          <p class="small muted">Để dùng chung: dùng link trang Hani trên Claude, hoặc tự cấu hình Firebase theo README. Dữ liệu hiện có chuyển sang bằng nút Sao lưu rồi Khôi phục.</p>`}
      </div>
      <div class="card">
        <h3>Sao lưu</h3>
        <div class="toolbar">
          <button class="btn" data-action="backup">⬇ Tải bản sao lưu (.json)</button>
          <label class="btn ghost">⬆ Khôi phục<input type="file" id="restore-file" accept=".json" hidden></label>
          <button class="btn ghost" data-action="export-orders">⬇ Xuất đơn hàng (Excel / CSV)</button>
        </div>
        <p class="small muted">Nên tải bản sao lưu định kỳ. Khôi phục sẽ <b>thay toàn bộ</b> dữ liệu hiện tại.</p>
      </div>
      <div class="card">
        <h3>Thiết lập</h3>
        <label class="field">Mức cảnh báo tồn kho mặc định<input type="number" min="0" id="set-low" value="${num(settings.lowStock)}"></label>
        <label class="field" style="margin-top:12px">Phí ship đồng giá (đ)<input type="number" min="0" step="any" id="set-shipflat" value="${shipFlat()}"></label>
        <label class="field" style="margin-top:12px">Thuế Shopee tính thêm vào phí sàn (% giá bán)<input type="number" min="0" max="20" step="0.1" id="set-tax" value="${taxRate() * 100}"></label>
        <p class="small muted" style="margin:4px 0 0">Mặc định 1,5% (thuế GTGT 1% + TNCN 0,5% Shopee khấu trừ). Khi nhập file Shopee, thuế = tỉ lệ này × (tiền hàng − giảm giá của shop), cộng vào <b>Phí sàn</b> của đơn (đơn huỷ hoặc chưa có phí thì không tính). Nhập 0 nếu không muốn tính. Nhập lại file để đơn cũ cập nhật.</p>
        <label class="field" style="margin-top:12px">Phí dịch vụ PiShip của đơn Shopee (đ)<input type="number" min="0" step="any" id="set-piship" value="${pishipFee()}"></label>
        <div class="form-grid" style="margin-top:8px">
          <label class="field">Áp dụng cho đơn đặt từ ngày<input type="date" id="set-piship-from" value="${esc(pishipFrom())}"></label>
          <label class="field">đến hết ngày<input type="date" id="set-piship-to" value="${esc(pishipTo())}"></label>
        </div>
        <p class="small muted" style="margin:4px 0 0">File Shopee không có cột phí PiShip nên khi nhập file app tự cộng khoản này (mặc định 2.700đ) vào <b>Phí sàn</b> của <b>đơn hoàn thành</b> đặt trong khoảng ngày trên (mặc định 1/11 đến hết 24/11/2026; đơn tạo sau 24/11 không còn PiShip vì đã huỷ đăng ký). <b>Đơn trả hàng</b> trong khoảng đó chỉ còn khoản này (PiShip hoàn phí vận chuyển trả hàng, VD 16.500đ, nên triệt tiêu) và ghi là lỗ ở trang Doanh thu. Đơn ngoài khoảng không cộng. Xoá trống một ô ngày = không giới hạn phía đó. Nhập lại file để đơn đã có cập nhật.</p>
        <p class="small muted" style="margin:4px 0 0">Dùng cho hai lựa chọn <b>Ship</b> và <b>Freeship</b> khi lên đơn. Chỉ áp cho đơn tạo hoặc sửa sau này: đơn đã lưu giữ nguyên số tiền ship của nó.</p>
        <p class="small muted" style="margin-top:12px">Shopee: đã ghi nhớ ${mapCount} sản phẩm được gắn. ${mapCount ? '<button class="btn ghost sm" data-action="clear-map">Xoá ghi nhớ</button>' : ''}</p>
        ${!S.products.length && !S.orders.length ? '<button class="btn pink" data-action="demo">Nạp dữ liệu mẫu để thử</button>' : ''}
      </div>
    </div>`;
}

async function download(name, data, type) {
  const blob = data instanceof Blob ? data : new Blob([data], { type });
  const downloads = store.mode === 'artifact' ? await window.claude.use('downloads') : null;
  if (downloads) {
    try { await downloads.save({ filename: name, data: blob }); } catch { /* viewer declined */ }
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/* ---------- export orders ---------- */
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function openExportDialog() {
  const q = quickRanges();
  const st = ui.export ||= {
    mode: 'month', day: q.today.day, month: q.thisMonth.month, from: q.last7.from, to: q.today.day,
    platforms: Object.keys(PLATFORMS), includeInactive: false, format: 'xlsx',
  };
  const names = { item: itemLabel, pack: (id) => pack(id)?.name || '' };
  const selection = () => {
    const range = exportRange(st);
    const orders = range ? ordersInRange(S.orders, range, { platforms: st.platforms, includeInactive: st.includeInactive }) : [];
    return { range, orders };
  };

  openModal({
    title: 'Xuất đơn hàng',
    wide: false,
    body: `<form id="export-form" class="export">
      <div class="field"><span>Chọn nhanh</span>
        <div class="chips">${Object.entries(q).map(([k, r]) => `<button type="button" class="chip-btn" data-quick="${k}">${r.label}</button>`).join('')}</div>
      </div>
      <div class="field"><span>Xuất theo</span>
        <div class="seg" id="ex-mode">
          <button type="button" data-v="day">Theo ngày</button>
          <button type="button" data-v="month">Theo tháng</button>
          <button type="button" data-v="range">Khoảng tuỳ chọn</button>
        </div>
      </div>
      <div class="form-grid" style="grid-template-columns:1fr 1fr">
        <label class="field" data-show="day">Ngày<input type="date" id="ex-day"></label>
        <label class="field" data-show="month">Tháng<input type="month" id="ex-month"></label>
        <label class="field" data-show="range">Từ ngày<input type="date" id="ex-from"></label>
        <label class="field" data-show="range">Đến ngày<input type="date" id="ex-to"></label>
      </div>
      <div class="field"><span>Nền tảng</span>
        <div class="chips">${Object.entries(PLATFORMS).map(([k, v]) => `<label class="check"><input type="checkbox" data-pf="${k}"> <span class="chip ${k}">${v.label}</span></label>`).join('')}</div>
      </div>
      <label class="check"><input type="checkbox" id="ex-inactive"> Gồm cả đơn đã huỷ / trả hàng (liệt kê nhưng không cộng vào tổng)</label>
      <div class="field"><span>Định dạng file</span>
        <div class="seg" id="ex-format">
          <button type="button" data-v="xlsx">Excel (.xlsx)</button>
          <button type="button" data-v="csv">CSV</button>
        </div>
        <span class="small muted" id="ex-format-note"></span>
      </div>
      <div class="summary" id="ex-sum"></div>
    </form>`,
    foot: `<button class="btn ghost" data-close2>Huỷ</button><button class="btn" id="ex-go">⬇ Tải file</button>`,
    onMount(m) {
      const form = $('#export-form', m);
      const sync = () => {
        $$('#ex-mode button', m).forEach((b) => b.classList.toggle('on', b.dataset.v === st.mode));
        $$('#ex-format button', m).forEach((b) => b.classList.toggle('on', b.dataset.v === st.format));
        $$('[data-show]', m).forEach((el) => (el.hidden = el.dataset.show !== st.mode));
        $('#ex-day', m).value = st.day || '';
        $('#ex-month', m).value = st.month || '';
        $('#ex-from', m).value = st.from || '';
        $('#ex-to', m).value = st.to || '';
        $$('[data-pf]', m).forEach((c) => (c.checked = st.platforms.includes(c.dataset.pf)));
        $('#ex-inactive', m).checked = st.includeInactive;
        $('#ex-format-note', m).textContent = st.format === 'xlsx'
          ? '3 sheet: Tổng hợp · Đơn hàng · Chi tiết sản phẩm'
          : '1 bảng: mỗi dòng một đơn hàng';
        const { range, orders } = selection();
        const total = range ? buildSheets({ orders, costs, range, names }).total : null;
        $('#ex-sum', m).innerHTML = range
          ? `<div><span>Thời gian</span><b>${esc(range.label)}</b></div>
             <div><span>Số đơn</span><b>${orders.length}</b></div>
             <div><span>Doanh thu</span><b>${money(total.revenue)}</b></div>
             <div class="profit ${total.profit < 0 ? 'neg' : ''}"><span>Lợi nhuận</span><b>${money(total.profit)}</b></div>`
          : '<div><span>Thời gian</span><b>Chọn đủ ngày</b></div>';
        const go = $('#ex-go', m);
        go.disabled = !range || !orders.length;
        go.textContent = !range ? '⬇ Tải file' : orders.length ? `⬇ Tải ${orders.length} đơn` : 'Không có đơn nào';
      };
      form.addEventListener('click', (e) => {
        const quick = e.target.closest('[data-quick]');
        if (quick) Object.assign(st, q[quick.dataset.quick]);
        const mode = e.target.closest('#ex-mode [data-v]');
        if (mode) st.mode = mode.dataset.v;
        const fmt = e.target.closest('#ex-format [data-v]');
        if (fmt) st.format = fmt.dataset.v;
        if (quick || mode || fmt) sync();
      });
      form.addEventListener('change', (e) => {
        const t = e.target;
        if (t.id === 'ex-day') st.day = t.value;
        if (t.id === 'ex-month') st.month = t.value;
        if (t.id === 'ex-from') st.from = t.value;
        if (t.id === 'ex-to') st.to = t.value;
        if (t.id === 'ex-inactive') st.includeInactive = t.checked;
        if (t.dataset.pf) st.platforms = $$('[data-pf]', m).filter((c) => c.checked).map((c) => c.dataset.pf);
        sync();
      });
      $('[data-close2]', m).onclick = () => m.close();
      $('#ex-go', m).onclick = async () => {
        const { range, orders } = selection();
        if (!range || !orders.length) return;
        const allPlatforms = Object.keys(PLATFORMS).every((k) => st.platforms.includes(k));
        const sheets = buildSheets({ orders, costs, range, names, operating: allPlatforms ? operatingCosts(S, range.from, range.to) : null });
        const name = `hani-don-hang_${range.slug}`;
        $('#ex-go', m).disabled = true;
        try {
          if (st.format === 'csv') {
            await download(`${name}.csv`, toCsv(sheets.orders), 'text/csv');
          } else {
            await download(`${name}.xlsx`, await toXlsx(sheets), XLSX_TYPE);
          }
          m.close();
        } catch (err) {
          notify('Không tạo được file: ' + (err.message || err.code));
          $('#ex-go', m).disabled = false;
        }
      };
      sync();
    },
  });
}

/** Build the .xlsx workbook: numbers formatted with thousand separators, sensible column widths. */
async function toXlsx(sheets) {
  const XLSX = await loadXLSX();
  const wb = XLSX.utils.book_new();
  const add = (rows, title, widths) => {
    const ws = XLSX.utils.aoa_to_sheet(rows);
    for (const ref of Object.keys(ws)) {
      if (ref[0] !== '!' && ws[ref].t === 'n') ws[ref].z = '#,##0';
    }
    ws['!cols'] = widths.map((wch) => ({ wch }));
    XLSX.utils.book_append_sheet(wb, ws, title);
  };
  add(sheets.summary, 'Tổng hợp', [30, 28, 14, 14]);
  add(sheets.orders, 'Đơn hàng', [11, 10, 16, 18, 13, 9, 40, 9, 12, 10, 12, 12, 10, 10, 10, 11, 12, 12, 12, 14, 14, 24]);
  add(sheets.lines, 'Chi tiết sản phẩm', [11, 10, 16, 12, 28, 14, 9, 12, 12, 12, 30, 10, 12, 12]);
  const out = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
  return new Blob([out], { type: XLSX_TYPE });
}

async function loadDemo() {
  const k = (name, baseCost) => ({ id: uid(), name, baseCost });
  const box = k('Hộp carton nhỏ', 3500), paper = k('Giấy rơm lót', 800), ribbon = k('Ruy băng hồng', 1200), bag = k('Túi zip', 500), card = k('Thiệp cảm ơn', 1500);
  const presets = [
    { id: uid(), name: 'Gói cơ bản', pack1: bag.id, pack2: card.id, pack3: '' },
    { id: uid(), name: 'Hộp quà', pack1: box.id, pack2: paper.id, pack3: ribbon.id },
  ];
  const p1 = { id: uid(), name: 'Móc khoá mica in ảnh', sku: 'MK-01', category: 'her', salePrice: 45000, defaultPreset: presets[0].id };
  const p2 = { id: uid(), name: 'Khung ảnh gỗ 13x18', sku: 'KH-13', category: 'him', salePrice: 120000, defaultPreset: presets[1].id };
  const p3 = { id: uid(), name: 'Set quà anni', sku: 'SET-AN', category: 'friend', salePrice: 259000, defaultPreset: presets[1].id };
  const tape = { ...k('Băng keo trong', 12000), shared: true };
  const wrap = { ...k('Giấy chống sốc', 150000), shared: true };
  const staples = { ...k('Ghim bấm (hộp)', 8000), shared: true, adjust: -2 };
  await store.upsertMany('packaging', [box, paper, ribbon, bag, card, tape, wrap, staples]);
  await store.upsertMany('presets', presets);
  const cup = { id: uid(), name: 'Cúp pha lê mini', sku: 'CUP-01', category: 'friend', salePrice: 89000, defaultPreset: presets[1].id,
    variants: [{ id: uid(), name: 'Đỏ', sku: 'CUP-01-DO' }, { id: uid(), name: 'Xanh', sku: 'CUP-01-XANH' }, { id: uid(), name: 'Vàng', sku: 'CUP-01-VANG', price: 99000 }] };
  await store.upsertMany('products', [p1, p2, p3, cup]);
  const d = today();
  await store.upsertMany('imports', [
    { kind: 'product', itemId: p1.id, date: d, qty: 100, unitCost: 15000, extraFee: 50000, supplier: 'Xưởng in A' },
    { kind: 'product', itemId: p2.id, date: d, qty: 30, unitCost: 55000, extraFee: 30000, supplier: 'Xưởng gỗ B' },
    { kind: 'product', itemId: p3.id, date: d, qty: 20, unitCost: 140000, extraFee: 0, supplier: '' },
    ...cup.variants.map((v, i) => ({ kind: 'product', itemId: cup.id, variantId: v.id, date: d, qty: [12, 8, 4][i], unitCost: 32000, extraFee: [12000, 8000, 4000][i], supplier: 'Xưởng pha lê C' })),
    ...[box, paper, ribbon, bag, card].map((x) => ({ kind: 'packaging', itemId: x.id, date: d, qty: 200, unitCost: x.baseCost, extraFee: 0 })),
    ...[[cup.variants[2], 20], [cup.variants[0], 10]].map(([v, qty]) => ({ kind: 'product', itemId: cup.id, variantId: v.id, date: d, qty, unitCost: 32000, extraFee: 0, supplier: 'Xưởng pha lê C', status: 'ordered', transit: 'shipping_cn', batchId: 'demo-dang-ve' })),
    { kind: 'packaging', itemId: tape.id, date: d, qty: 2, unitCost: 12000, extraFee: 0, supplier: 'Tạp hoá' },
    { kind: 'packaging', itemId: wrap.id, date: d, qty: 1, unitCost: 60000, extraFee: 15000, supplier: 'Shopee' },
    { kind: 'packaging', itemId: staples.id, date: d, qty: 5, unitCost: 8000, extraFee: 0, supplier: 'Tạp hoá' },
  ]);
  await store.upsertMany('orders', [
    { platform: 'instagram', code: 'IG-0001', date: d, customer: '@linh.ng', status: 'done', shipFee: 30000, shipPayer: 'customer', discount: 0, platformFee: 0,
      items: [{ productId: p1.id, qty: 2, price: 45000, pack1: bag.id, pack2: card.id, pack3: '', packEach: true }] },
    { platform: 'threads', code: 'TH-0001', date: d, customer: '@minh', status: 'shipping', tracking: 'SPXVN04812345678', shipFee: 25000, shipPayer: 'shop', discount: 10000, platformFee: 0,
      items: [{ productId: p3.id, qty: 1, price: 259000, pack1: box.id, pack2: paper.id, pack3: ribbon.id }] },
    { platform: 'instagram', code: 'IG-0002', date: d, customer: '@thu.ha', status: 'designed', card: true, shipFee: 30000, shipPayer: 'customer', discount: 0, platformFee: 0,
      items: [{ productId: cup.id, variantId: cup.variants[2].id, qty: 2, price: 89000, pack1: box.id, pack2: paper.id, pack3: ribbon.id }] },
  ]);
  toast('Đã nạp dữ liệu mẫu');
}

/* ================= events ================= */
let lastSel = null;
document.addEventListener('click', async (e) => {
  const bulk = e.target.closest('[data-bulk-status]');
  if (bulk) return bulkSetStatus(bulk.dataset.bulkStatus);
  const selBox = e.target.closest('[data-sel]');
  if (selBox) {
    const ids = filteredOrders().map((o) => o.id);
    if (e.shiftKey && lastSel && ids.includes(lastSel)) {
      const [a, b] = [ids.indexOf(lastSel), ids.indexOf(selBox.dataset.sel)].sort((x, y) => x - y);
      ids.slice(a, b + 1).forEach((id) => (selBox.checked ? ui.orders.sel.add(id) : ui.orders.sel.delete(id)));
    } else if (selBox.checked) ui.orders.sel.add(selBox.dataset.sel); else ui.orders.sel.delete(selBox.dataset.sel);
    lastSel = selBox.dataset.sel;
    return refreshBulk();
  }
  if (e.target.id === 'sel-all') {
    if (e.target.checked) filteredOrders().forEach((o) => ui.orders.sel.add(o.id)); else ui.orders.sel.clear();
    return refreshBulk();
  }
  if (e.target.closest('[data-action="bulk-clear"]')) { ui.orders.sel.clear(); return refreshBulk(); }
  const stOpt = e.target.closest('.st-pop [data-status]');
  if (stOpt) {
    const { orderId } = stPop;
    closeStatusMenu(true);
    await setOrderStatus(orderId, stOpt.dataset.status);
    return;
  }
  const stBtn = e.target.closest('[data-stmenu]');
  if (stBtn) {
    if (stPop?.btn === stBtn) closeStatusMenu(); else openStatusMenu(stBtn);
    return;
  }
  if (stPop) closeStatusMenu();
  const tab = e.target.closest('[data-tab]');
  if (tab) { location.hash = tab.dataset.tab; return; }
  const period = e.target.closest('[data-period]');
  if (period) {
    const k = period.dataset.period;
    if (k === 'this') viewMonth(thisMonth());
    else if (k === 'range') {
      if (ui.period !== 'range') { // start from the month on screen (or this month): first day to today / last day
        const ym = ui.period === 'month' ? ui.dashMonth : thisMonth();
        const last = exportRange({ mode: 'month', month: ym }).to;
        Object.assign(ui, { period: 'range', rangeFrom: `${ym}-01`, rangeTo: last > today() ? today() : last });
      }
    } else ui.period = 'all';
    render();
    return;
  }
  const step = e.target.closest('[data-month-step]');
  if (step && !step.disabled) {
    // From "Tất cả" the arrows start at the current month.
    viewMonth(ui.period === 'month' ? shiftMonth(ui.dashMonth, +step.dataset.monthStep) : thisMonth());
    render();
    return;
  }
  const impStatus = e.target.closest('[data-import-status]');
  if (impStatus) { ui.imports.status = impStatus.dataset.importStatus; render(); return; }
  const kind = e.target.closest('[data-import-kind]');
  if (kind) { ui.imports.kind = kind.dataset.importKind; render(); return; }
  const goto = e.target.closest('[data-goto-status]');
  if (goto) Object.assign(ui.orders, { status: goto.dataset.gotoStatus, month: goto.dataset.gotoMonth || '', from: goto.dataset.gotoFrom || '', to: goto.dataset.gotoTo || '', platform: '', q: '' });

  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const id = btn.dataset.id;
  const confirmDel = async (coll, msg) => { if (await ask(msg)) await store.remove(coll, id); };
  switch (btn.dataset.action) {
    case 'refresh-now': {
      const ok = await store.refresh?.({ manual: true });
      return toast(ok ? 'Đã làm mới dữ liệu' : store.pending > 0 ? 'Đang lưu, thử làm mới lại sau ít giây' : 'Chưa làm mới được, thử lại sau');
    }
    case 'sync-info': return notify(store.lastError ? 'Chưa lưu được: ' + describeError(store.lastError).text : 'Mọi thay đổi đã được lưu.');
    case 'new-order': return openOrderForm();
    case 'edit-order': return openOrderForm(store.get('orders', id));
    case 'del-order': return confirmDel('orders', 'Xoá đơn hàng này?');
    case 'new-import': return openImportForm();
    case 'edit-import': return openImportForm(store.get('imports', id));
    case 'show-short': return showShortDialog();
    case 'copy-tracking': return copyText(btn.dataset.text);
    case 'stage-orders': return openStageOrders(id, btn.dataset.col, btn.dataset.vk);
    case 'toggle-stages': ui.stages[id] = !ui.stages[id]; return render();
    case 'new-parcel': return openParcelForm();
    case 'edit-group': return openGroupEdit(btn.dataset.ids.split(','));
    case 'receive-import': return openReceiveDialog([id]);
    case 'receive-group': return openReceiveDialog(btn.dataset.ids.split(','));
    case 'toggle-import-group': ui.imports.open[btn.dataset.key] = !ui.imports.open[btn.dataset.key]; return render();
    case 'del-import-group': {
      const ids = btn.dataset.ids.split(',');
      if (!(await ask(`Xoá ${ids.length} phiếu nhập của mặt hàng này? Tồn kho và giá vốn sẽ tính lại.`))) return;
      for (const x of ids) await store.remove('imports', x);
      return toast('Đã xoá nhóm phiếu nhập');
    }
    case 'receive-batch': return openReceiveDialog(S.imports.filter((i) => !isReceived(i) && (i.batchId || i.id) === btn.dataset.batch).map((i) => i.id));
    case 'del-import': return confirmDel('imports', 'Xoá phiếu nhập này? Tồn kho và giá vốn sẽ tính lại.');
    case 'new-product': return openProductForm();
    case 'new-combo': return openComboForm();
    case 'manage-cats': return openCategoryDialog();
    case 'open-product': return isCombo(product(id)) ? openComboDetail(id) : openProductDetail(id);
    case 'edit-item':
      e.preventDefault();
      return btn.dataset.kind === 'packaging' ? openPackForm(pack(id)) : openProductForm(product(id));
    case 'new-pack': return openPackForm();
    case 'pick-pack-use': return openPackUseDialog(btn.dataset.use);
    case 'new-shared': return openPackForm(undefined, { shared: true });
    case 'import-summary': return openImportSummary();
    case 'sell-pack': {
      const k = pack(id);
      if (!k || k.linkProduct || k.shared) return;
      const nImp = S.imports.filter((x) => x.kind === 'packaging' && x.itemId === k.id).length;
      if (!(await ask(`Cho “${k.name}” hiện thêm ở trang Sản phẩm để bán? App tạo một sản phẩm cùng tên, chuyển ${nImp} phiếu nhập và số tồn (${num(stock.packaging[k.id])}) sang sản phẩm đó. Từ đó chỉ còn một kho: bán ra hay dùng đóng gói đều trừ chung, nhập hàng làm ở trang Sản phẩm. “${k.name}” vẫn nằm trong các ô dụng cụ đóng gói và các đơn cũ giữ nguyên.`, 'Chuyển'))) return;
      const created = await store.upsert('products', { name: k.name, sku: '', category: 'other', group: '', salePrice: 0, baseCost: num(k.baseCost), adjust: num(k.adjust), lowStock: k.lowStock ?? null, note: '', image: '', variants: [], tiers: [] });
      const moved = S.imports.filter((x) => x.kind === 'packaging' && x.itemId === k.id).map((x) => ({ ...x, kind: 'product', itemId: created.id }));
      if (moved.length) await store.upsertMany('imports', moved);
      await store.upsert('packaging', { ...k, linkProduct: created.id, adjust: 0, baseCost: 0 });
      toast(`“${k.name}” đã có ở trang Sản phẩm. Đặt giá bán cho nó nhé.`);
      return openProductForm(created);
    }
    case 'open-linked-product': { const lp = product(id); return lp ? openProductForm(lp) : undefined; }
    case 'use-pack': return openStockDialog(pack(id), 'used');
    case 'adjust-pack': return openStockDialog(pack(id), 'count');
    case 'del-pack': return confirmDel('packaging', pack(id)?.shared ? 'Xoá vật tư này? Tiền nhập của nó sẽ không còn nằm trong chi phí vận hành.' : 'Xoá dụng cụ này? (Các đơn cũ dùng dụng cụ này sẽ mất chi phí đóng gói tương ứng)');
    case 'new-preset': return openPresetForm();
    case 'edit-preset': return openPresetForm(store.get('presets', id));
    case 'del-preset': return confirmDel('presets', 'Xoá bộ đóng gói này?');
    case 'copy-link':
      try {
        await navigator.clipboard.writeText(location.origin + location.pathname);
        return toast('Đã sao chép link');
      } catch {
        return notify('Không sao chép được. Hãy copy link trên thanh địa chỉ.');
      }
    case 'sign-out': return store.signOut();
    case 'backup': return download(`hani-backup-${today()}.json`, JSON.stringify(store.state, null, 2), 'application/json');
    case 'export-orders': return openExportDialog();
    case 'paste-order': return openPasteOrder();
    case 'resnap-costs': {
      const done = S.orders.filter((o) => o.status === 'done');
      if (!done.length) return toast('Chưa có đơn hoàn thành nào');
      if (!(await ask(`Tính lại giá vốn của ${done.length} đơn đã hoàn thành theo giá nhập hiện tại? Lợi nhuận các đơn cũ sẽ đổi theo giá vốn trung bình bây giờ.`, 'Tính lại'))) return;
      await store.upsertMany('orders', resnapshotDone(store.state, done, { all: true }), { quiet: true });
      return toast(`Đã chốt lại giá vốn cho ${done.length} đơn`);
    }
    case 'fix-codes': {
      const bad = S.orders.filter((o) => !codeFitsPlatform(o.code, o.platform));
      if (!bad.length) return;
      if (!(await ask(`Đổi mã đơn của ${bad.length} đơn cho khớp nền tảng (IG- cho Instagram, TH- cho Threads, giữ số nếu chưa bị trùng)?`, 'Sửa'))) return;
      let working = S.orders.map((o) => ({ ...o }));
      const docs = [];
      for (const o of bad) {
        const code = fixedOrderCode(working, o.platform, o.code, o.id);
        working = working.map((x) => (x.id === o.id ? { ...x, code } : x));
        docs.push({ ...o, code });
      }
      await store.upsertMany('orders', docs, { quiet: true });
      return toast(`Đã sửa mã đơn cho ${docs.length} đơn`);
    }
    case 'check-delivery': return openDeliveryCheck();
    case 'web-orders': return openWebOrders();
    case 'sync-shop-now': return syncShop({ force: true }).then(() => { if (ui.shopSync?.state === 'ok') toast('Đã cập nhật cửa hàng web'); else if (ui.shopSync?.state === 'error') notify('Chưa cập nhật được cửa hàng web: ' + ui.shopSync.text); });
    case 'export-catalog': return exportCatalog();
    case 'copy-shop-url': { try { await navigator.clipboard.writeText(shopUrl()); toast('Đã sao chép link cửa hàng'); } catch { notify(shopUrl()); } return; }
    case 'clear-map': return patchSettings({ shopeeMap: {} });
    case 'demo': return loadDemo();
  }
});

document.addEventListener('input', (e) => {
  const t = e.target;
  if (t.id === 'order-q') { ui.orders.q = t.value; render(); }
  if (t.id === 'import-q') { ui.imports.q = t.value; render(); }
  if (t.id === 'product-q') { ui.products.q = t.value; render(); }
});

document.addEventListener('input', (e) => {
  if (e.target.name !== 'messageLink') return;
  const a = document.getElementById('msg-open');
  const href = safeLink(e.target.value);
  if (a) { a.hidden = !href; if (href) a.href = href; else a.removeAttribute('href'); }
});
document.addEventListener('change', async (e) => {
  const t = e.target;
  if (t.id === 'stg-all') { ui.stagesAll = t.checked; render(); }
  if (t.dataset?.batchAt !== undefined && t.value) {
    const ms = new Date(t.value).getTime();
    if (Number.isFinite(ms)) {
      const docs = S.imports.filter((i) => !isReceived(i) && (i.batchId || i.id) === t.dataset.batchAt).map((i) => ({ ...i, transitAt: { ...(i.transitAt || {}), [t.dataset.stage]: ms } }));
      await store.upsertMany('imports', docs);
      toast('Đã sửa thời điểm');
    }
  }
  if (t.dataset?.batchTransit !== undefined) {
    const key = t.dataset.batchTransit;
    const docs = S.imports.filter((i) => !isReceived(i) && (i.batchId || i.id) === key).map((i) => ({ ...i, ...stageFields(i, t.value) }));
    await store.upsertMany('imports', docs);
    toast(`Đã chuyển sang "${TRANSIT_STAGES[t.value]}"`);
  }
  if (t.id === 'order-platform') { ui.orders.platform = t.value; render(); }
  if (t.id === 'order-status') { ui.orders.status = t.value; render(); }
  if (t.id === 'order-month') { Object.assign(ui.orders, { month: t.value, from: '', to: '' }); render(); }
  if (t.id === 'order-from' || t.id === 'order-to') { ui.orders[t.id === 'order-from' ? 'from' : 'to'] = t.value; if (t.value) ui.orders.month = ''; render(); }
  if (t.id === 'range-from' || t.id === 'range-to') { ui[t.id === 'range-from' ? 'rangeFrom' : 'rangeTo'] = t.value; render(); }
  if (t.id === 'dash-month' && t.value) { viewMonth(t.value); render(); }
  if (t.id === 'ws-auto') { await patchSettings({ shopAuto: t.checked }); if (t.checked) scheduleShopSync(); }
  if (t.id === 'ws-name') await patchSettings({ shopName: t.value.trim() });
  if (t.id === 'ws-welcome') await patchSettings({ shopWelcome: t.value.trim() });
  if (t.id === 'ws-ig') await patchSettings({ shopInstagram: t.value.trim().replace(/^@/, '') });
  if (t.id === 'ws-url') await patchSettings({ shopUrl: t.value.trim() });
  if (t.id === 'ws-threads') await patchSettings({ shopThreads: t.value.trim().replace(/^@/, '') });
  if (t.dataset.wshow !== undefined) {
    const hidden = new Set(settings.shopHidden || []);
    if (t.checked) hidden.delete(t.dataset.wshow); else hidden.add(t.dataset.wshow);
    await patchSettings({ shopHidden: [...hidden] });
  }
  if (t.dataset.wdesc !== undefined) await patchSettings({ shopDesc: { ...(settings.shopDesc || {}), [t.dataset.wdesc]: t.value.trim() } });
  if (t.id === 'set-low') await patchSettings({ lowStock: num(t.value) });
  if (t.id === 'set-shipflat') {
    const v = t.value === '' ? SHIP_FLAT : Math.max(0, Math.round(num(t.value)));
    await patchSettings({ shipFlat: v });
  }
  if (t.id === 'set-piship') await patchSettings({ pishipFee: t.value === '' ? 2700 : Math.max(0, Math.round(num(t.value))) });
  if (t.id === 'set-piship-from') await patchSettings({ pishipFrom: t.value });
  if (t.id === 'set-piship-to') await patchSettings({ pishipTo: t.value });
  if (t.id === 'set-tax') await patchSettings({ taxRatePct: t.value === '' ? 1.5 : Math.min(20, Math.max(0, num(t.value))) });
  if (t.id === 'set-labor') await patchSettings({ laborPerItem: Math.max(0, num(t.value)) });
  if (t.id === 'shopee-file' && t.files[0]) { const f = t.files[0]; t.value = ''; await importShopeeFile(f); } // cleared first: choosing the same file again must fire a new change
  if (t.id === 'restore-file' && t.files[0]) {
    try {
      const backup = JSON.parse(await t.files[0].text());
      if (await ask('Thay toàn bộ dữ liệu hiện tại bằng bản sao lưu này?', 'Khôi phục')) { await restoreBackup(backup); toast('Đã khôi phục'); }
    } catch (err) { notify('File sao lưu không hợp lệ: ' + err.message); }
    t.value = '';
  }
});

window.addEventListener('hashchange', render);

/* ================= boot ================= */
function renderLogin(message = '') {
  $('#app').innerHTML = `
    <div class="login"><div class="card">
      <div class="logo big">hani</div>
      <h2 style="margin-top:18px">Quản lý cửa hàng</h2>
      <p>Đăng nhập bằng tài khoản Google đã được cấp quyền để dùng chung dữ liệu với team.</p>
      ${message ? `<p class="neg small">${esc(message)}</p>` : ''}
      <button class="btn" id="login-btn">Đăng nhập với Google</button>
    </div></div>`;
  $('#login-btn').onclick = () => store.signIn().catch((err) => renderLogin(err.message));
}

function onStoreError(err) {
  if (err.code === 'permission-denied') return renderLogin(`Email ${store.user?.email} chưa được cấp quyền. Nhờ chủ shop thêm email vào firestore.rules.`);
  notify('Chưa lưu được: ' + describeError(err).text);
}

async function boot() {
  $('#app').innerHTML = '<div class="login"><div class="logo big">hani</div></div>';
  await initStore();
  store.onError = onStoreError;
  store.onStatus(updateSyncBadge);
  store.onLive(updateLiveBadge);
  // Someone else added an order: say so, so a live page doesn't look frozen.
  store.onRemote = (coll, docs) => {
    if (coll === 'shopOrders') { toast(docs.length === 1 ? `📬 Đơn mới từ cửa hàng web: ${docs[0].customer?.name || ''}` : `📬 Có ${docs.length} đơn mới từ cửa hàng web`, 8000); return; }
    if (coll !== 'orders') return;
    const codes = docs.map((o) => o.code).filter(Boolean);
    toast(docs.length === 1 ? `Có đơn mới${codes[0] ? ': ' + codes[0] : ''}` : `Có ${docs.length} đơn mới`, 4500);
  };
  store.onLiveError = () => notify('Quyền truy cập trang đã thay đổi. Hãy tải lại trang để tiếp tục.');
  let renderQueued = false, renderDeferred = false, editingEl = null;
  // the box someone has typed into and not yet committed (a "change" event commits it: on Enter or on leaving the box)
  document.addEventListener('input', (e) => { editingEl = e.target; }, true);
  document.addEventListener('change', (e) => { if (editingEl === e.target) editingEl = null; }, true);
  /**
   * Is the person typing in a text box of the page? Redrawing the page then would swap that box for a new one:
   * the cursor jumps to the start and an accent being composed (Telex / VNI) is lost. So data arriving from the
   * server waits until they leave the box. A search box is not included: it redraws the list on purpose as they type.
   */
  const typingInField = () => {
    const a = document.activeElement;
    if (!a || !$('#app')?.contains(a) || !a.matches('input:not([type=search]):not([type=checkbox]):not([type=radio]):not([type=button]):not([type=file]), textarea')) return false;
    return a === editingEl; // typing (or composing a word) and not saved yet
  };
  document.addEventListener('focusout', () => {
    if (!renderDeferred) return;
    setTimeout(() => { if (!renderDeferred || typingInField()) return; renderDeferred = false; render(); }, 0);
  });
  store.onChange(() => {
    scheduleShopSync(); // keep the web shop in step with the inventory (Firebase only)
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      if (firebaseEnabled && !store.user) return;
      if (typingInField()) { renderDeferred = true; return; }
      renderDeferred = false;
      render();
    });
  });
  if (firebaseEnabled) {
    store.init((user) => { if (user) { render(); scheduleShopSync(); } else renderLogin(); }).catch((err) => renderLogin('Không kết nối được Firebase: ' + err.message));
  } else {
    await store.init();
    render();
  }
  store.whenReady().then(async () => {
    // orders made in an earlier month than the one they were completed in: their order date moves to the 1st of the completion month
    const misaligned = store.state.orders.filter((o) => alignOrderDate(o) !== o);
    if (misaligned.length) {
      try { await store.upsertMany('orders', misaligned, { quiet: true }); toast(`Đã chuyển ngày lên đơn của ${misaligned.length} đơn sang đầu tháng hoàn thành`, 6000); } catch { /* tried again next time the page opens */ }
    }
    // orders finished before costs were fixed: fix them once, at today's average prices
    const stale = staleDoneOrders(store.state);
    if (stale.length) {
      try { await store.upsertMany('orders', resnapshotDone(store.state, stale), { quiet: true }); toast(`Đã chốt giá vốn cho ${stale.length} đơn đã hoàn thành`, 6000); } catch { /* tried again next time the page opens */ }
    }
    await resumeDraft(); shortReady = true; render(); });
}

/** After a reload (or a new version of the page) with an order form open: offer that order back. */
async function resumeDraft() {
  if (firebaseEnabled && !store.user) return;
  const keys = openDraftKeys();
  if (!keys.length) return;
  keys.forEach((k) => markDraftClosed(k)); // ask once, not on every later reload
  const existing = keys[0] === 'new' ? undefined : store.get('orders', keys[0]);
  if (keys[0] === 'new' || existing) openOrderForm(existing);
}

window.addEventListener('unhandledrejection', (e) => { if (e.reason?.code) e.preventDefault(); });
boot();
