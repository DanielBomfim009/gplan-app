/* =====================================================================
   Controle Financeiro v2 - aplicativo da casa (duas pessoas, tempo real)
   -----------------------------------------------------------------------
   Como funciona, em uma frase: cada lançamento é UMA linha no banco; o
   aplicativo guarda uma cópia no aparelho para abrir rápido e funcionar
   sem internet; toda alteração entra numa fila que é enviada à nuvem; e
   o que a outra pessoa gravar chega por tempo real e vira um aviso.
   ===================================================================== */

// ---------------------------------------------------------------------
// Configuração e constantes
// ---------------------------------------------------------------------
const CONFIG = window.GPLAN_CONFIG || {};
const SUPABASE_URL = String(CONFIG.supabaseUrl || '').trim();
const SUPABASE_KEY = String(CONFIG.supabaseKey || '').trim();
const APP_VERSION = '5.8.0';
const PAGE_SIZE = 1000;
const RECORRENCIA_MESES = 12;
const LS_NOTIF = 'gplan2:avisos';
const LS_LAST_USER = 'gplan2:ultimo_usuario';
const lsCacheKey = (uid) => `gplan2:cache:${uid}`;
const lsQueueKey = (uid) => `gplan2:fila:${uid}`;
const MEMBER_COLORS = ['#00b4a0', '#ffb300', '#9c7cfa', '#ff8a50', '#00c853', '#00bcd4', '#ff5252', '#4f7cff'];

const DEFAULT_CATEGORIES = {
  expense: [
    { id: 'credit_card', name: 'Cartão', color: '#ffb300' },
    { id: 'home', name: 'Moradia', color: '#00b4a0' },
    { id: 'food', name: 'Alimentação', color: '#00c853' },
    { id: 'transport', name: 'Transporte', color: '#9c7cfa' },
    { id: 'health', name: 'Saúde', color: '#ff5252' },
    { id: 'education', name: 'Educação', color: '#00bcd4' },
    { id: 'leisure', name: 'Lazer', color: '#ff8a50' },
    { id: 'other', name: 'Outros', color: '#6b8a99' }
  ],
  income: [
    { id: 'salary', name: 'Salário', color: '#00c853' },
    { id: 'freelance', name: 'Freelance', color: '#00b4a0' },
    { id: 'investment', name: 'Investimentos', color: '#ffb300' },
    { id: 'other', name: 'Outros', color: '#6b8a99' }
  ]
};

const DEFAULT_ACCOUNTS = [
  { id: 'checking', name: 'Conta Principal', type: 'Conta corrente', color: '#00b4a0', position: 0 },
  { id: 'cash_wallet', name: 'Carteira', type: 'Dinheiro', color: '#ffb300', position: 1 },
  { id: 'reserve', name: 'Reserva', type: 'Investimentos', color: '#9c7cfa', position: 2 }
];

// Abre a conexão com o banco mais cedo (poupa o aperto de mão TLS do primeiro pedido).
if (SUPABASE_URL) {
  try {
    const link = document.createElement('link');
    link.rel = 'preconnect';
    link.href = new URL(SUPABASE_URL).origin;
    link.crossOrigin = 'anonymous';
    document.head.appendChild(link);
  } catch (_) { /* endereço inválido: a tela de configuração avisa */ }
}

const emptyBudgets = () => ({ credit_card: 0, home: 0, food: 0, transport: 0, health: 0, education: 0, leisure: 0, other: 0 });

// ---------------------------------------------------------------------
// Estado em memória (espelho do banco + preferências de tela)
// ---------------------------------------------------------------------
const State = {
  transactions: [],
  goals: [],
  accounts: DEFAULT_ACCOUNTS.map(a => ({ ...a })),
  budgets: emptyBudgets(),
  members: [],
  historico: [],
  convites: [],
  casa: { id: null, nome: CONFIG.nomeDaCasa || 'Nossa casa' },
  profile: { name: '', email: '', photo: null, color: '#00b4a0' },
  categories: DEFAULT_CATEGORIES,
  selectedPaymentMethod: 'credit',
  selectedAccountId: 'checking',
  isRecurring: false,
  controlFilter: 'all',
  controlPeriod: 'custom',
  controlCustomDate: new Date(),
  dashboardPeriod: 'custom',
  dashboardCustomDate: new Date(),
  txCustomDate: new Date(),
  reportCustomDate: new Date(),
  calendarSelectedDate: null
};

let client = null;            // cliente do Supabase
let me = null;                // usuário logado
let myMember = null;          // minha linha em "membros"
let casaId = null;
let channel = null;
let realtimeStatus = 'off';
let realtimeRetryTimer = null;
let skipNextRealtimeReload = false; // logo após carregar tudo, a 1ª conexão não relê
let cacheTimer = null;
let historicoTimer = null;
let queue = [];
let flushRetryTimer = null;
let flushing = false;
let bootToken = 0;
let cloudLoaded = false;
let offlineMode = false;
let lastCloudReadAt = null;
let cacheSavedAt = null;
let renderTimer = null;
let noticeBuffer = [];
let noticeTimer = null;
let isChangingPassword = false;
let legacyCandidate = null;

let currentFilter = { type: 'all' };
let currentTxType = 'expense';
let currentTxStatus = 'pending';
let editingTxId = null;
let editingGoalId = null;
let editingAccountId = null;
let calDate = new Date();
let activeSettingsTab = 'profile';
let activeReportTab = 'summary';
let activeControlTab = 'income';
let activeDashboardTab = 'overview';
let activeGoalsTab = 'all';
let notifPrefs = loadNotifPrefs();

// ---------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------
const formatMoney = (v) => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(Number(v) || 0);
const parseMoney = (s) => { if (!s) return 0; return parseFloat(String(s).replace(/[^\d,]/g, '').replace(',', '.')) || 0; };
const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const parseLocalDate = (value) => {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const dateText = String(value).slice(0, 10);
  const match = dateText.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match) {
    const [, year, month, day] = match;
    return new Date(Number(year), Number(month) - 1, Number(day));
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};
const toDateInputValue = (date) => {
  const d = date instanceof Date ? date : new Date(date);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const todayInput = () => toDateInputValue(new Date());
const isDateInput = (value) => /^\d{4}-\d{2}-\d{2}$/.test(String(value || ''));
// Data que conta para o mês: a de pagamento, quando existe; senão, a de vencimento.
const effectiveDate = (t) => (isDateInput(t?.payDate) ? t.payDate : (t?.date || ''));
const hasSeparatePayDate = (t) => isDateInput(t?.payDate) && t.payDate !== t.date;
const shiftMonths = (value, months) => {
  const d = parseLocalDate(value);
  if (!d) return value;
  const first = new Date(d.getFullYear(), d.getMonth() + months, 1);
  const lastDay = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  return toDateInputValue(new Date(first.getFullYear(), first.getMonth(), Math.min(d.getDate(), lastDay)));
};
const PARTIAL_SEP = '_parcial_';
const isPartialPart = (t) => String(t?.id || '').includes(PARTIAL_SEP);
const partialParentId = (t) => String(t?.id || '').split(PARTIAL_SEP)[0];
const partsOf = (id) => State.transactions.filter(t => String(t.id).startsWith(`${id}${PARTIAL_SEP}`));
function partialSummary(t) {
  const parts = partsOf(t.id);
  if (!parts.length) return null;
  const paid = round2(parts.reduce((s, p) => s + p.amount, 0));
  return { paid, count: parts.length, total: round2(paid + t.amount) };
}
const partialSuffix = (t) => {
  const verbo = t.type === 'income' ? 'recebido' : 'pago';
  if (isPartialPart(t)) return ` · parte ${t.type === 'income' ? 'recebida' : 'paga'}`;
  const s = partialSummary(t);
  return s ? ` · ${verbo} ${formatMoney(s.paid)} de ${formatMoney(s.total)}` : '';
};
const cardSuffix = (t) => { const c = cardOf(t); return c ? ` · fatura ${escapeHtml(c.name)} ${formatDayMonth(effectiveDate(t))}` : ''; };
const dueSuffix = (t) => cardOf(t) ? ` · compra ${formatDayMonth(t.date)}${cardSuffix(t)}` : (hasSeparatePayDate(t) ? ` · ${t.type === 'income' ? 'previsto' : 'vence'} ${formatDate(t.date)}` : '');
const getMonthKeyFromDate = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
const getMonthLabel = (date) => date.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' });
const formatDate = (d) => (parseLocalDate(d) || new Date()).toLocaleDateString('pt-BR', { day: '2-digit', month: 'short' });
const formatDayMonth = (d) => { const x = parseLocalDate(d); return x ? `${String(x.getDate()).padStart(2, '0')}/${String(x.getMonth() + 1).padStart(2, '0')}` : ''; };
const formatCurrency = (el) => { let v = el.value.replace(/\D/g, ''); v = (parseInt(v || 0, 10) / 100).toFixed(2).replace('.', ','); el.value = v; };
const getCategory = (id) => [...State.categories.expense, ...State.categories.income].find(c => c.id === id) || { name: 'Outros', color: '#6b8a99' };
const getAccount = (id) => State.accounts.find(a => a.id === id) || State.accounts[0] || { id: 'default', name: 'Conta', type: 'Conta', color: '#00b4a0' };
const normalizeEmail = (email) => String(email || '').trim().toLowerCase();
const parseTimestamp = (value) => { const t = value ? new Date(value).getTime() : 0; return Number.isFinite(t) ? t : 0; };
const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
const GOAL_CATEGORIES = { reserve: 'Reserva', travel: 'Viagem', purchase: 'Compra', debt: 'Dívida', emergency: 'Emergência', other: 'Outro' };
const getGoalCategoryLabel = (category = 'other') => GOAL_CATEGORIES[category] || GOAL_CATEGORIES.other;
const sortTransactionsByDateDesc = (transactions) => [...transactions].sort((a, b) => {
  const dateDiff = (parseLocalDate(effectiveDate(b))?.getTime() || 0) - (parseLocalDate(effectiveDate(a))?.getTime() || 0);
  if (dateDiff !== 0) return dateDiff;
  return String(b.id).localeCompare(String(a.id), 'pt-BR', { numeric: true });
});
const sortTransactionsByDateAsc = (transactions) => [...transactions].sort((a, b) => {
  const dateDiff = (parseLocalDate(effectiveDate(a))?.getTime() || 0) - (parseLocalDate(effectiveDate(b))?.getTime() || 0);
  if (dateDiff !== 0) return dateDiff;
  return String(a.id).localeCompare(String(b.id), 'pt-BR', { numeric: true });
});
const escapeHtml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const escapeJsString = (value) => String(value ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\r?\n/g, ' ');
const initialsOf = (name = '') => String(name).trim().split(/\s+/).map(n => n[0]).filter(Boolean).slice(0, 2).join('').toUpperCase() || '?';

function withTimeout(promise, ms, message) {
  let timerId;
  const timeout = new Promise((_, reject) => { timerId = setTimeout(() => reject(new Error(message)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timerId));
}

function safeSetText(id, value) {
  const el = document.getElementById(id);
  if (el) el.textContent = value;
}

function showToast(message, type = 'success', duration = 3000, { title = '', tag = '' } = {}) {
  const container = document.getElementById('toast-container');
  if (!container) return;
  if (tag) container.querySelectorAll(`[data-tag="${CSS.escape(tag)}"]`).forEach(t => t.remove());
  const removiveis = [...container.children].filter(c => c.id !== 'toast-atualizar');
  while (removiveis.length >= 3) removiveis.shift().remove();
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  if (tag) toast.dataset.tag = tag;
  const icon = type === 'error'
    ? '<svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"/></svg>'
    : type === 'info'
      ? '<svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>'
      : '<svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"/></svg>';
  const text = title
    ? `<div class="toast-text"><strong>${escapeHtml(title)}</strong>${message ? `<span>${escapeHtml(message)}</span>` : ''}</div>`
    : `<span>${escapeHtml(message)}</span>`;
  toast.innerHTML = `${icon}${text}`;
  container.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add('show'));
  setTimeout(() => { toast.classList.remove('show'); setTimeout(() => toast.remove(), 300); }, duration);
}

function showUpdateToast() {
  if (document.getElementById('toast-atualizar')) return;
  const container = document.getElementById('toast-container');
  if (!container) return;
  const toast = document.createElement('div');
  toast.className = 'toast info';
  toast.id = 'toast-atualizar';
  toast.innerHTML = '<div class="toast-text"><strong>Versão nova pronta</strong><span>Toque em Atualizar quando quiser. Nada se perde.</span></div><button type="button" class="toast-btn" onclick="window.location.reload()">Atualizar</button>';
  container.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add('show'));
}

function askConfirm({ title = 'Confirmar', message = '', okLabel = 'Confirmar', cancelLabel = 'Cancelar', danger = false } = {}) {
  return new Promise((resolve) => {
    const modal = document.getElementById('modal-confirm');
    const ok = document.getElementById('confirm-ok');
    const cancel = document.getElementById('confirm-cancel');
    safeSetText('confirm-title', title);
    safeSetText('confirm-message', message);
    ok.textContent = okLabel;
    cancel.textContent = cancelLabel;
    ok.className = `delete-option-btn ${danger ? 'all' : 'single'}`;
    const finish = (value) => {
      modal.classList.remove('active');
      modal.onclick = null;
      ok.onclick = null;
      cancel.onclick = null;
      syncBodyLock();
      resolve(value);
    };
    ok.onclick = () => finish(true);
    cancel.onclick = () => finish(false);
    modal.onclick = (event) => { if (event.target === modal) finish(false); };
    modal.classList.add('active');
    syncBodyLock();
  });
}

function syncBodyLock() {
  const hasActiveLayer = document.querySelector('.modal-overlay.active') || document.querySelector('.sidebar.active');
  document.body.style.overflow = hasActiveLayer ? 'hidden' : '';
  // Fechou a janela com um campo ainda em edição: solta o campo para o teclado do celular
  // fechar junto (senão a tela fica encolhida e a barra de baixo "presa" no meio).
  if (!hasActiveLayer && isTextField(document.activeElement)) document.activeElement.blur();
  if (!hasActiveLayer) settleFixedElements();
}

// Teclado do celular: enquanto um campo está em edição, a barra de baixo e o botão +
// somem (ficariam flutuando no meio da tela, em cima do teclado). Ao fechar o teclado,
// um empurrãozinho na rolagem faz o iPhone recolocar os elementos fixos no lugar.
const isTextField = (el) => Boolean(el && el !== document.body && typeof el.matches === 'function'
  && el.matches('input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit]):not([type=range]):not([type=file]), textarea, select, [contenteditable="true"]'));

function setKeyboardOpen(open) {
  const was = document.body.classList.contains('keyboard-open');
  document.body.classList.toggle('keyboard-open', open);
  if (was && !open) settleFixedElements();
}

// iPhone: depois do teclado (ou da tela de entrada), a página pode ficar rolada além do
// fim e os elementos fixos (barra de baixo, botão +) aparecem deslocados até alguém
// arrastar a tela. Rola para uma posição válida e força o navegador a recolocá-los.
function settleFixedElements() {
  requestAnimationFrame(() => {
    const max = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    const y = Math.min(Math.max(0, window.scrollY), max);
    window.scrollTo(window.scrollX, y > 0 ? y - 1 : 1);
    window.scrollTo(window.scrollX, y);
    ['bottom-nav', 'fab'].forEach(id => {
      const el = document.getElementById(id);
      if (!el) return;
      el.style.transform = 'translateZ(0)';
      void el.offsetHeight; // obriga o navegador a recalcular a posição
      el.style.transform = '';
    });
  });
}

function setupKeyboardWatch() {
  document.addEventListener('focusin', (e) => { if (isTextField(e.target)) setKeyboardOpen(true); });
  document.addEventListener('focusout', (e) => {
    if (!isTextField(e.target)) return;
    setTimeout(() => { if (!isTextField(document.activeElement)) setKeyboardOpen(false); }, 120);
  });
  if (window.visualViewport) {
    const vv = window.visualViewport;
    vv.addEventListener('resize', () => {
      const base = Math.max(window.innerHeight, document.documentElement.clientHeight);
      if (vv.height < base - 150) setKeyboardOpen(true);
      else if (!isTextField(document.activeElement)) setKeyboardOpen(false);
    });
  }
}

// ---------------------------------------------------------------------
// Conversão entre as linhas do banco e os objetos da tela
// ---------------------------------------------------------------------
function txFromRow(r) {
  return {
    id: String(r.id),
    type: r.type === 'income' ? 'income' : 'expense',
    amount: round2(r.amount),
    description: r.description || '',
    date: String(r.date || '').slice(0, 10),
    payDate: isDateInput(String(r.data_pagamento || '').slice(0, 10)) ? String(r.data_pagamento).slice(0, 10) : null,
    parcela: r.parcelas ? Number(r.parcela) || null : null,
    parcelas: r.parcelas ? Number(r.parcelas) || null : null,
    category: r.category || 'other',
    accountId: r.account_id || 'checking',
    paymentMethod: r.payment_method || 'credit',
    status: r.status === 'paid' ? 'paid' : 'pending',
    recurring: Boolean(r.recurring),
    recurringId: r.recurring_id || null,
    isRecurringInstance: false,
    createdBy: r.created_by || null,
    updatedBy: r.updated_by || null,
    updatedAt: r.updated_at || null
  };
}

function txToRow(t) {
  const row = {
    id: String(t.id),
    casa_id: casaId,
    type: t.type === 'income' ? 'income' : 'expense',
    amount: round2(t.amount),
    description: String(t.description || '').slice(0, 200),
    date: isDateInput(t.date) ? t.date : todayInput(),
    category: t.category || 'other',
    account_id: t.accountId || null,
    payment_method: t.paymentMethod || null,
    status: t.status === 'paid' ? 'paid' : 'pending',
    recurring: Boolean(t.recurring),
    recurring_id: t.recurringId || null
  };
  // Só manda a coluna nova se o banco já a tiver (SQL 2.2); vazia = paga no dia do vencimento.
  if (payDateSupported) row.data_pagamento = hasSeparatePayDate(t) ? t.payDate : null;
  if (installmentsSupported) { row.parcela = t.parcelas ? t.parcela : null; row.parcelas = t.parcelas || null; }
  return row;
}

function goalFromRow(r) {
  return {
    id: String(r.id),
    title: r.title || '',
    category: r.category || 'other',
    deadline: r.deadline || '',
    target: round2(r.target),
    current: round2(r.current),
    archived: Boolean(r.archived),
    contributions: Array.isArray(r.contributions) ? r.contributions : [],
    createdAt: r.created_at || null,
    updatedBy: r.updated_by || null
  };
}

function goalToRow(g) {
  return {
    id: String(g.id),
    casa_id: casaId,
    title: String(g.title || '').slice(0, 120),
    category: g.category || 'other',
    deadline: g.deadline || null,
    target: round2(g.target),
    current: round2(g.current),
    archived: Boolean(g.archived),
    contributions: Array.isArray(g.contributions) ? g.contributions.slice(0, 500) : []
  };
}

function accountFromRow(r) {
  return {
    id: String(r.id), name: r.name || 'Conta', type: r.type || 'Conta', color: r.color || '#00b4a0', position: Number(r.position) || 0,
    closeDay: Number(r.dia_fechamento) || null, dueDay: Number(r.dia_vencimento) || null
  };
}

function accountToRow(a) {
  const row = { id: String(a.id), casa_id: casaId, name: String(a.name || 'Conta').slice(0, 60), type: String(a.type || 'Conta').slice(0, 40), color: a.color || '#00b4a0', position: Number(a.position) || 0 };
  if (cardColumnsSupported) { row.dia_fechamento = a.closeDay || null; row.dia_vencimento = a.dueDay || null; }
  return row;
}

// Fatura do cartão ----------------------------------------------------------------------------
let cardColumnsSupported = true;  // o banco já tem dia_fechamento/dia_vencimento em contas (SQL 2.6)?
let cardColumnsChecked = false;
let openInvoiceKey = null;
const isCardType = (type) => /cart[aã]o/i.test(String(type || ''));
const isCard = (a) => Boolean(a && isCardType(a.type) && a.closeDay && a.dueDay);
function cardOf(t) {
  if (!t || t.type !== 'expense') return null;
  const a = State.accounts.find(x => x.id === t.accountId);
  return isCard(a) ? a : null;
}

// Vencimento da fatura em que cai uma compra feita em 'purchase' (AAAA-MM-DD).
function invoiceDueDate(card, purchase) {
  const d = parseLocalDate(purchase);
  if (!d || !isCard(card)) return null;
  const lastOf = (y, m) => new Date(y, m + 1, 0).getDate();
  let month = d.getMonth();
  if (d.getDate() > Math.min(card.closeDay, lastOf(d.getFullYear(), d.getMonth()))) month += 1; // passou do fechamento: próxima fatura
  if (card.dueDay <= card.closeDay) month += 1; // vence no mês seguinte ao fechamento
  const first = new Date(d.getFullYear(), month, 1);
  return toDateInputValue(new Date(first.getFullYear(), first.getMonth(), Math.min(card.dueDay, lastOf(first.getFullYear(), first.getMonth()))));
}

const invoiceKeyOf = (t) => { const c = cardOf(t); return c ? `${c.id}|${effectiveDate(t)}` : null; };
const invoiceItems = (key) => State.transactions.filter(t => invoiceKeyOf(t) === key);

// Separa as compras de cartão em faturas; o resto continua como está.
function splitInvoices(list) {
  const groups = new Map();
  const others = [];
  list.forEach(t => {
    const key = invoiceKeyOf(t);
    if (!key) { others.push(t); return; }
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  });
  const invoices = [...groups.entries()].map(([key, items]) => {
    const card = cardOf(items[0]);
    const all = invoiceItems(key);
    const total = round2(all.reduce((s, t) => s + t.amount, 0));
    const pending = round2(all.filter(t => t.status === 'pending').reduce((s, t) => s + t.amount, 0));
    return { key, card, due: effectiveDate(items[0]), items: sortTransactionsByDateAsc(items), count: all.length, total, pending, paid: pending <= 0.004 };
  }).sort((a, b) => a.due.localeCompare(b.due));
  return { invoices, others };
}

const CARD_SVG = '<svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 10h18M7 15h1m4 0h1m-7 4h12a3 3 0 003-3V8a3 3 0 00-3-3H6a3 3 0 00-3 3v8a3 3 0 003 3z"/></svg>';

function invoiceRowHtml(inv, { compact = false } = {}) {
  const open = openInvoiceKey === inv.key;
  const partial = !inv.paid && inv.pending < inv.total - 0.004;
  const items = open ? `<div class="fatura-items">${inv.items.map(t => `
      <div class="fatura-item" onclick="editTransaction('${escapeJsString(t.id)}')">
        <span class="fatura-item-desc">${escapeHtml(t.description)}${installmentBadge(t)} <em>${formatDayMonth(t.date)}${t.status === 'paid' ? ' · paga' : ''}</em></span>
        <span class="text-expense">-${formatMoney(t.amount)}</span>
      </div>`).join('')}</div>` : '';
  return `
    <div class="fatura-row${open ? ' open' : ''}" data-fatura="${escapeHtml(inv.key)}">
      <div class="tx-item" onclick="toggleInvoice('${escapeJsString(inv.key)}')">
        <div class="tx-icon fatura-icon" style="color:${escapeHtml(inv.card.color)}">${CARD_SVG}</div>
        <div class="tx-content">
          <p class="tx-title">Fatura ${escapeHtml(inv.card.name)} <span class="fatura-badge">${inv.count} ${inv.count === 1 ? 'compra' : 'compras'}</span></p>
          <p class="tx-sub">vence ${formatDayMonth(inv.due)}${partial ? ` · falta ${formatMoney(inv.pending)}` : ''}${compact ? '' : ' · toque para ver as compras'}</p>
        </div>
        <div class="flex items-center gap-2 flex-shrink-0">
          <span class="text-sm font-semibold text-expense">-${formatMoney(inv.total)}</span>
          <button onclick="event.stopPropagation(); payInvoice('${escapeJsString(inv.key)}')" class="toggle-status-btn ${inv.paid ? 'paid' : 'pending'}">${inv.paid ? 'Paga' : 'Pagar fatura'}</button>
        </div>
      </div>
      ${items}
    </div>`;
}

function toggleInvoice(key) {
  openInvoiceKey = openInvoiceKey === key ? null : key;
  renderControlPage();
  updateDashboard();
}

async function payInvoice(key) {
  const all = invoiceItems(key);
  if (!all.length) return;
  const card = cardOf(all[0]);
  const pending = all.filter(t => t.status === 'pending');
  let rows;
  if (pending.length) {
    rows = pending.map(t => ({ ...t, status: 'paid' }));
    showToast(`${pending.length} ${pending.length === 1 ? 'compra' : 'compras'} · ${formatMoney(pending.reduce((s, t) => s + t.amount, 0))}`, 'success', 5000, { title: `Fatura ${card.name} paga` });
  } else {
    const ok = await askConfirm({ title: 'Reabrir a fatura?', message: `As ${all.length} compras da fatura ${card.name} (vence ${formatDayMonth(effectiveDate(all[0]))}) voltam para "a pagar".`, okLabel: 'Reabrir' });
    if (!ok) return;
    rows = all.map(t => ({ ...t, status: 'pending' }));
    showToast('Fatura reaberta.', 'info');
  }
  upsertLocalTransactions(rows);
  enqueue({ table: 'lancamentos', kind: 'upsert', rows: rows.map(txToRow) });
  renderAll();
}

function applyCardSupport() {
  document.getElementById('account-card-wrap')?.classList.toggle('hidden', !cardColumnsSupported || !isCardType(document.getElementById('account-type')?.value));
  document.getElementById('account-card-unsupported')?.classList.toggle('hidden', cardColumnsSupported || !isCardType(document.getElementById('account-type')?.value));
}

async function checkCardColumns() {
  if (!client || cardColumnsChecked) return;
  try {
    const { error } = await client.from('contas').select('dia_fechamento,dia_vencimento').limit(1);
    if (error && !/dia_(fechamento|vencimento)/i.test(String(error.message || ''))) return;
    cardColumnsChecked = true;
    cardColumnsSupported = !error;
  } catch (_) { return; }
  applyCardSupport();
}

function updateAccountCardFields() {
  applyCardSupport();
}

function memberFromRow(r) {
  return { userId: r.user_id, nome: r.nome || 'Pessoa', cor: r.cor || '#00b4a0', foto: r.foto || null, papel: r.papel === 'admin' ? 'admin' : 'membro', createdAt: r.created_at || null, updatedAt: r.updated_at || null };
}

function memberName(userId) {
  if (!userId) return '';
  if (me && userId === me.id) return 'você';
  return State.members.find(m => m.userId === userId)?.nome || 'Alguém';
}

function authorSuffix(tx) {
  if (State.members.length < 2 || !tx?.updatedBy) return '';
  const name = memberName(tx.updatedBy);
  return ` · ${escapeHtml(name)}`;
}

// ---------------------------------------------------------------------
// Cópia local (abre rápido e funciona sem internet)
// ---------------------------------------------------------------------
function saveCache() {
  if (!me) return;
  clearTimeout(cacheTimer);
  cacheTimer = setTimeout(writeCacheNow, 300);
}

function flushCacheNow() {
  if (!cacheTimer) return;
  clearTimeout(cacheTimer);
  cacheTimer = null;
  writeCacheNow();
}

function writeCacheNow() {
  cacheTimer = null;
  if (!me) return;
  try {
    cacheSavedAt = new Date().toISOString();
    localStorage.setItem(lsCacheKey(me.id), JSON.stringify({
      savedAt: cacheSavedAt,
      casaId,
      casaNome: State.casa.nome,
      members: State.members,
      accounts: State.accounts,
      transactions: State.transactions,
      goals: State.goals,
      budgets: State.budgets,
      historico: State.historico,
      lastCloudReadAt
    }));
  } catch (error) {
    console.warn('Não foi possível guardar a cópia local:', error);
  }
}

function loadCache() {
  if (!me) return false;
  try {
    const raw = localStorage.getItem(lsCacheKey(me.id));
    if (!raw) return false;
    const data = JSON.parse(raw);
    if (!data || !Array.isArray(data.transactions)) return false;
    casaId = data.casaId || casaId;
    State.casa.nome = data.casaNome || State.casa.nome;
    State.members = Array.isArray(data.members) ? data.members : [];
    State.accounts = Array.isArray(data.accounts) && data.accounts.length ? data.accounts : DEFAULT_ACCOUNTS.map(a => ({ ...a }));
    State.transactions = sortTransactionsByDateDesc(data.transactions);
    State.goals = Array.isArray(data.goals) ? data.goals : [];
    State.budgets = { ...emptyBudgets(), ...(data.budgets || {}) };
    State.historico = Array.isArray(data.historico) ? data.historico : [];
    lastCloudReadAt = data.lastCloudReadAt || null;
    cacheSavedAt = data.savedAt || null;
    const mine = State.members.find(m => m.userId === me.id);
    if (mine) {
      applyMemberToProfile(mine);
      if (!myMember) myMember = { user_id: mine.userId, casa_id: casaId, papel: mine.papel, nome: mine.nome };
    }
    return true;
  } catch (error) {
    console.warn('Cópia local ilegível:', error);
    return false;
  }
}

function rememberLastUser() {
  try {
    localStorage.setItem(LS_LAST_USER, JSON.stringify({ id: me.id, email: me.email || '' }));
  } catch (_) { /* sem espaço */ }
}

function getLastUser() {
  try { return JSON.parse(localStorage.getItem(LS_LAST_USER) || 'null'); } catch (_) { return null; }
}

// ---------------------------------------------------------------------
// Fila de alterações (gravadas na nuvem assim que houver internet)
// ---------------------------------------------------------------------
function loadQueue() {
  try { queue = JSON.parse(localStorage.getItem(lsQueueKey(me.id)) || '[]'); } catch (_) { queue = []; }
  if (!Array.isArray(queue)) queue = [];
  updateQueueView();
}

function saveQueue() {
  try { localStorage.setItem(lsQueueKey(me.id), JSON.stringify(queue)); } catch (error) { console.warn('Fila não guardada:', error); }
  updateQueueView();
}

function updateQueueView() {
  safeSetText('settings-queue-count', String(queue.length));
  renderDataHealthPanel();
}

function enqueue(op) {
  if (!me) return;
  queue.push({ ...op, opId: newId(), at: new Date().toISOString() });
  saveQueue();
  saveCache();
  if (navigator.onLine && client) {
    setSyncStatus('Enviando para a nuvem...', 'saving');
  } else {
    setSyncStatus('Sem internet. Guardado no aparelho.', 'warn', 'Será enviado assim que a conexão voltar.');
  }
  flushQueue();
}

// Erro de DADO (o banco entendeu e recusou: regra, chave, coluna inexistente, exceção
// escrita no SQL). Tentar de novo não resolve; a alteração vai para "recusadas".
// Qualquer OUTRO erro (sem internet, banco pausado/restaurando, 5xx, 540, página HTML,
// sessão vencida, sem status nenhum) é passageiro: a fila tenta de novo, sem nunca descartar.
function isDataError(error, status = 0) {
  const code = String(error?.code || '');
  if (code === 'PGRST301') return false; // JWT vencido: renova e tenta de novo
  if (/^PGRST(1\d\d|20\d)$/.test(code)) return true; // pedido mal formado, coluna ou relação inexistente
  if (/^(22|23|42|P0)/.test(code)) return true; // dado inválido, regra/chave violada, sem permissão, exceção do SQL
  return [400, 409, 422].includes(Number(status || 0)) && Boolean(code);
}

let rejected = []; // alterações recusadas pelo banco (guardadas no aparelho, nunca perdidas)
const lsRejectedKey = (uid) => `gplan2:recusadas:${uid}`;

function loadRejected() {
  try { rejected = JSON.parse(localStorage.getItem(lsRejectedKey(me.id)) || '[]'); } catch (_) { rejected = []; }
  if (!Array.isArray(rejected)) rejected = [];
  renderRejected();
}

function saveRejected() {
  try { localStorage.setItem(lsRejectedKey(me.id), JSON.stringify(rejected)); } catch (error) { console.warn('Recusadas não guardadas:', error); }
  renderRejected();
}

function describeOp(op) {
  const rows = Array.isArray(op.rows) ? op.rows : [];
  const first = rows[0] || {};
  const what = first.description || first.title || first.name || op.match?.endpoint || (op.ids ? `${op.ids.length} item(ns)` : op.table);
  const kind = op.kind === 'upsert' ? 'gravar' : op.kind === 'update' ? 'alterar' : 'excluir';
  return `${kind} em ${op.table}: ${what}${rows.length > 1 ? ` e mais ${rows.length - 1}` : ''}`;
}

function parkRejected(op, error) {
  rejected.push({ ...op, erro: String(error?.message || error || 'erro'), codigo: String(error?.code || ''), recusadaEm: new Date().toISOString() });
  saveRejected();
  showToast(`${describeOp(op)}. Guardei em Configurações, Backup, para tentar de novo ou baixar.`, 'error', 9000, { title: 'O banco recusou uma alteração' });
}

function renderRejected() {
  const card = document.getElementById('rejected-card');
  if (!card) return;
  card.classList.toggle('hidden', !rejected.length);
  if (!rejected.length) return;
  safeSetText('rejected-count', rejected.length === 1 ? '1 alteração recusada pelo banco' : `${rejected.length} alterações recusadas pelo banco`);
  const list = document.getElementById('rejected-list');
  if (list) list.innerHTML = rejected.slice(-5).reverse().map(r => `<div class="rejected-item"><strong>${escapeHtml(describeOp(r))}</strong><span>${escapeHtml(r.erro)}</span></div>`).join('');
}

function retryRejected() {
  if (!rejected.length) return;
  const again = rejected.splice(0).map(({ erro, codigo, recusadaEm, tentativas, ...op }) => op);
  saveRejected();
  again.forEach(op => queue.push(op));
  saveQueue();
  showToast(`${again.length} alteração(ões) de volta na fila.`, 'info');
  flushQueue();
}

function exportRejected() {
  const blob = new Blob([JSON.stringify({ app: 'Controle Financeiro', type: 'recusadas', version: APP_VERSION, exported_at: new Date().toISOString(), recusadas: rejected }, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `controle_financeiro_recusadas_${todayInput()}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

function discardRejected() {
  askConfirm({ title: 'Apagar as recusadas?', message: 'Elas somem deste aparelho. Baixe uma cópia antes, se quiser guardar.', okLabel: 'Apagar', danger: true }).then(ok => {
    if (!ok) return;
    rejected = [];
    saveRejected();
  });
}

async function execOp(op) {
  const table = client.from(op.table);
  switch (op.kind) {
    case 'upsert':
      return withTimeout(table.upsert(op.rows, { onConflict: op.onConflict || 'id' }), 20000, 'Tempo esgotado ao gravar.');
    case 'delete':
      return withTimeout(table.delete().in('id', op.ids).eq('casa_id', casaId), 20000, 'Tempo esgotado ao excluir.');
    case 'deleteWhere':
      return withTimeout(table.delete().eq(op.column, op.value).eq('casa_id', casaId), 20000, 'Tempo esgotado ao excluir.');
    case 'update':
      return withTimeout(table.update(op.patch).match(op.match), 20000, 'Tempo esgotado ao atualizar.');
    case 'deleteMatch':
      return withTimeout(table.delete().match(op.match), 20000, 'Tempo esgotado ao excluir.');
    default:
      return { error: { message: `Operação desconhecida: ${op.kind}` } };
  }
}

async function flushQueue() {
  if (flushing || !client || !me || !casaId || offlineMode) return;
  if (!navigator.onLine) { setSyncStatus('Sem internet. Guardado no aparelho.', 'warn', `${queue.length} alteração(ões) esperando.`); return; }
  if (!queue.length) return;
  flushing = true;
  try {
    while (queue.length) {
      const op = queue[0];
      let result;
      try {
        result = await execOp(op);
      } catch (error) {
        result = { error };
      }
      if (result?.error) {
        const status = Number(result?.status || result?.error?.status || 0);
        if (payDateSupported && /data_pagamento/i.test(String(result.error.message || ''))) {
          // Banco ainda sem a coluna da data de pagamento: segue sem ela e avisa uma vez.
          payDateSupported = false;
          payDateChecked = true;
          applyPayDateSupport();
          queue.forEach(q => { if (q.table === 'lancamentos' && Array.isArray(q.rows)) q.rows.forEach(r => { delete r.data_pagamento; }); });
          saveQueue();
          continue;
        }
        if (installmentsSupported && /parcela/i.test(String(result.error.message || ''))) {
          // Banco ainda sem as colunas do parcelamento (SQL 2.5): segue sem elas.
          installmentsSupported = false;
          installmentsChecked = true;
          applyInstallmentSupport();
          queue.forEach(q => { if (q.table === 'lancamentos' && Array.isArray(q.rows)) q.rows.forEach(r => { delete r.parcela; delete r.parcelas; }); });
          saveQueue();
          continue;
        }
        if (cardColumnsSupported && /dia_(fechamento|vencimento)/i.test(String(result.error.message || ''))) {
          // Banco ainda sem os dias da fatura (SQL 2.6): segue sem eles.
          cardColumnsSupported = false;
          cardColumnsChecked = true;
          applyCardSupport();
          queue.forEach(q => { if (q.table === 'contas' && Array.isArray(q.rows)) q.rows.forEach(r => { delete r.dia_fechamento; delete r.dia_vencimento; }); });
          saveQueue();
          continue;
        }
        if (op.table === 'push_assinaturas') {
          console.warn('Cadastro de aviso não gravado (falta o SQL 2.3?):', result.error);
          queue.shift();
          saveQueue();
          continue;
        }
        if (isDataError(result.error, status)) {
          console.warn('O banco recusou uma alteração (guardada em recusadas):', result.error, op);
          queue.shift();
          parkRejected(op, result.error);
          saveQueue();
          continue;
        }
        // Erro passageiro (sem internet, banco pausado/restaurando, 5xx, 540, HTML, sessão...):
        // espera crescente (8 s, 16 s, 32 s, 64 s, no máximo 2 min) e tenta de novo. Nunca descarta.
        op.tentativas = (op.tentativas || 0) + 1;
        saveQueue();
        const wait = Math.min(120000, 8000 * (2 ** Math.min(op.tentativas - 1, 4)));
        const motivo = String(result.error.message || '').replace(/<[^>]+>/g, ' ').trim().slice(0, 120) || (status ? `HTTP ${status}` : 'sem resposta');
        setSyncStatus(`Nuvem fora de alcance. Tentando de novo em ${Math.round(wait / 1000)} s.`, 'warn', `${queue.length} alteração(ões) guardada(s). Motivo: ${motivo}`);
        clearTimeout(flushRetryTimer);
        flushRetryTimer = setTimeout(flushQueue, wait);
        return;
      }
      delete op.tentativas;
      queue.shift();
      saveQueue();
    }
    setSyncStatus('Tudo sincronizado.', 'ok', `Confirmado às ${new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}.`);
  } finally {
    flushing = false;
  }
}

// ---------------------------------------------------------------------
// Status de sincronização na tela
// ---------------------------------------------------------------------
function setSyncStatus(text, mode = 'ok', detail = '') {
  safeSetText('settings-sync-text', text);
  safeSetText('settings-sync-detail', detail);
  const dot = document.getElementById('settings-sync-dot');
  const chip = dot?.closest('.sync-status-chip');
  if (dot) {
    dot.classList.remove('warn', 'off', 'saving');
    if (['warn', 'off', 'saving'].includes(mode)) dot.classList.add(mode);
  }
  if (chip) {
    chip.classList.remove('warn', 'off', 'saving');
    if (['warn', 'off', 'saving'].includes(mode)) chip.classList.add(mode);
  }
  updateLiveIndicator();
  renderDataHealthPanel();
}

function updateLiveIndicator() {
  const dot = document.getElementById('live-indicator');
  const text = document.getElementById('live-text');
  if (!dot || !text) return;
  dot.classList.remove('ok', 'warn', 'off');
  if (offlineMode || !navigator.onLine) {
    dot.classList.add('off');
    text.textContent = queue.length ? `Sem internet · ${queue.length} para enviar` : 'Sem internet · cópia do aparelho';
    dot.title = 'Sem internet';
    return;
  }
  if (realtimeStatus === 'SUBSCRIBED') {
    dot.classList.add('ok');
    text.textContent = 'Visão geral da casa';
    dot.title = 'Tempo real ligado';
    return;
  }
  dot.classList.add('warn');
  text.textContent = cloudLoaded ? 'Conectando ao tempo real...' : 'Carregando da nuvem...';
  dot.title = 'Conectando';
}

function otherMembersLabel() {
  const others = State.members.filter(m => m.userId !== me?.id).map(m => m.nome);
  if (!others.length) return 'a casa';
  if (others.length === 1) return others[0];
  return `${others.slice(0, -1).join(', ')} e ${others[others.length - 1]}`;
}

function formatDataHealthDate(value) {
  const time = parseTimestamp(value);
  if (!time) return 'Ainda não';
  return new Date(time).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function renderDataHealthPanel() {
  const container = document.getElementById('settings-data-health');
  if (!container) return;
  const status = document.getElementById('settings-data-health-status');
  const statusText = offlineMode || !navigator.onLine ? 'Sem internet' : queue.length ? 'Enviando' : cloudLoaded ? 'Protegido' : 'Carregando';
  if (status) {
    status.textContent = statusText;
    status.className = `text-xs font-semibold ${statusText === 'Protegido' ? 'text-brand' : statusText === 'Enviando' ? 'text-warning' : 'text-[#86a8b7]'}`;
  }
  safeSetText('settings-cloud-last-sync', formatDataHealthDate(lastCloudReadAt));
  const item = (label, value, note) => `
    <div class="data-health-item">
      <div class="data-health-label">${escapeHtml(label)}</div>
      <div class="data-health-value">${escapeHtml(value)}</div>
      <div class="data-health-note">${escapeHtml(note)}</div>
    </div>`;
  container.innerHTML = [
    item('Cópia no aparelho', formatDataHealthDate(cacheSavedAt), 'Atualizada a cada alteração.'),
    item('Esperando envio', String(queue.length), queue.length ? 'Serão enviadas quando houver internet.' : 'Nada pendente.'),
    item('Nuvem', formatDataHealthDate(lastCloudReadAt), realtimeStatus === 'SUBSCRIBED' ? 'Tempo real ligado.' : 'Tempo real desligado.')
  ].join('');
}

// ---------------------------------------------------------------------
// Supabase: conexão, login, sessão
// ---------------------------------------------------------------------
function hasConfig() {
  return Boolean(SUPABASE_URL && SUPABASE_KEY);
}

function ensureClient() {
  if (client) return client;
  if (!hasConfig() || !window.supabase?.createClient) return null;
  client = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
  });
  return client;
}

function hideSplash() {
  const splash = document.getElementById('splash');
  if (!splash) return;
  splash.classList.add('off');
  setTimeout(() => splash.remove(), 400);
}

function showShell(which) {
  hideSplash();
  document.getElementById('setup-shell')?.classList.toggle('hidden', which !== 'setup');
  document.getElementById('auth-shell')?.classList.toggle('hidden', which !== 'auth');
  const appVisible = which === 'app';
  document.getElementById('app')?.classList.toggle('hidden', !appVisible);
  document.getElementById('bottom-nav')?.classList.toggle('hidden', !appVisible);
  document.getElementById('fab')?.classList.toggle('hidden', !appVisible);
  if (!appVisible) toggleSidebar(false);
  else setTimeout(settleFixedElements, 60); // saiu da tela de entrada (teclado): barra no lugar
}

function updateAuthConnectivityState() {
  const offline = !navigator.onLine;
  document.getElementById('auth-offline-card')?.classList.toggle('active', offline);
  ['auth-email', 'auth-password', 'auth-submit-btn'].forEach(id => document.getElementById(id)?.toggleAttribute('disabled', offline));
  if (offline) safeSetText('auth-status', 'Sem internet no momento. Conecte-se para entrar.');
}

function openLoginScreen(statusText = '') {
  showShell('auth');
  setAuthMode('login');
  updateAuthConnectivityState();
  if (statusText) safeSetText('auth-status', statusText);
  const emailInput = document.getElementById('auth-email');
  const last = getLastUser();
  if (emailInput && !emailInput.value && last?.email) emailInput.value = last.email;
  setTimeout(() => document.getElementById(emailInput?.value ? 'auth-password' : 'auth-email')?.focus(), 80);
}

function friendlyAuthError(error) {
  const message = String(error?.message || error || '');
  if (/invalid login credentials/i.test(message)) return 'E-mail ou senha incorretos.';
  if (/email not confirmed/i.test(message)) return 'Este e-mail ainda não foi confirmado no Supabase.';
  if (/rate limit|too many/i.test(message)) return 'Muitas tentativas. Aguarde um minuto e tente de novo.';
  if (/fetch|network/i.test(message)) return 'Não consegui falar com o banco. Confira a internet.';
  return message || 'Falha ao entrar.';
}

async function submitAuth(event) {
  event?.preventDefault?.();
  const c = ensureClient();
  if (!c) { safeSetText('auth-status', 'Banco não configurado neste aplicativo.'); return; }
  if (!navigator.onLine) { updateAuthConnectivityState(); return; }
  const email = normalizeEmail(document.getElementById('auth-email')?.value);
  const password = document.getElementById('auth-password')?.value || '';
  const button = document.getElementById('auth-submit-btn');
  safeSetText('auth-status', 'Entrando...');
  if (button) button.disabled = true;
  try {
    const { data, error } = await withTimeout(c.auth.signInWithPassword({ email, password }), 20000, 'Tempo esgotado ao entrar.');
    if (error) throw error;
    if (!data?.session?.user) throw new Error('Não foi possível abrir a sessão.');
    safeSetText('auth-status', 'Conta conectada. Carregando a casa...');
    // O onAuthStateChange cuida do resto (SIGNED_IN).
  } catch (error) {
    safeSetText('auth-status', friendlyAuthError(error));
    if (isNetworkishError(error) && navigator.onLine) {
      internetWorks().then(ok => { if (ok) { safeSetText('auth-status', `O banco parece pausado. ${PAUSED_HINT}`); watchDbComeback(); } });
    }
  } finally {
    if (button) button.disabled = false;
  }
}

async function forgotPassword() {
  const c = ensureClient();
  if (!c) return;
  const email = normalizeEmail(document.getElementById('auth-email')?.value);
  if (!email) { safeSetText('auth-status', 'Digite seu e-mail no campo acima e toque de novo em "Esqueci minha senha".'); return; }
  safeSetText('auth-status', 'Enviando e-mail de recuperação...');
  try {
    const redirectTo = `${location.origin}${location.pathname}`;
    const { error } = await withTimeout(c.auth.resetPasswordForEmail(email, { redirectTo }), 20000, 'Tempo esgotado.');
    if (error) throw error;
    safeSetText('auth-status', `Enviei um link para ${email}. Abra o e-mail neste aparelho e escolha a nova senha.`);
  } catch (error) {
    safeSetText('auth-status', friendlyAuthError(error));
    if (isNetworkishError(error) && navigator.onLine) {
      internetWorks().then(ok => { if (ok) { safeSetText('auth-status', `O banco parece pausado. ${PAUSED_HINT}`); watchDbComeback(); } });
    }
  }
}

async function logout() {
  if (queue.length) {
    const ok = await askConfirm({
      title: 'Alterações ainda não enviadas',
      message: `Existem ${queue.length} alteração(ões) esperando internet. Se sair agora, elas são perdidas. Sair mesmo assim?`,
      okLabel: 'Sair e perder',
      danger: true
    });
    if (!ok) return;
  }
  const c = ensureClient();
  teardownRealtime();
  await removePushSubscription();
  try { if (c) await withTimeout(c.auth.signOut(), 10000, 'Tempo esgotado ao sair.'); } catch (error) { console.warn('Falha ao encerrar sessão:', error); }
  clearTimeout(cacheTimer);
  cacheTimer = null;
  try {
    if (me) { localStorage.removeItem(lsCacheKey(me.id)); localStorage.removeItem(lsQueueKey(me.id)); }
    // Guarda só o e-mail, para já vir preenchido na próxima entrada.
    localStorage.setItem(LS_LAST_USER, JSON.stringify({ id: '', email: me?.email || '' }));
  } catch (_) { /* ok */ }
  resetSessionState();
  openLoginScreen('Sessão encerrada. Entre novamente para ver os dados da casa.');
}

function resetSessionState() {
  bootToken++;
  clearTimeout(cacheTimer);
  cacheTimer = null;
  me = null;
  myMember = null;
  casaId = null;
  queue = [];
  rejected = [];
  cloudLoaded = false;
  offlineMode = false;
  lastCloudReadAt = null;
  cacheSavedAt = null;
  State.transactions = [];
  State.goals = [];
  State.accounts = DEFAULT_ACCOUNTS.map(a => ({ ...a }));
  State.budgets = emptyBudgets();
  State.members = [];
  State.historico = [];
  State.convites = [];
  State.profile = { name: '', email: '', photo: null, color: '#00b4a0' };
  realtimeStatus = 'off';
  cloudLegacyCandidate = null;
  renderAll();
}

async function initAuth() {
  const c = ensureClient();
  if (!c) {
    // Sem biblioteca ou sem configuração: tenta abrir a cópia do aparelho.
    if (!hasConfig()) { showShell('setup'); return; }
    if (!enterOfflineModeIfPossible()) openLoginScreen('A biblioteca do banco não carregou. Confira a internet e abra de novo.');
    return;
  }

  let gotEvent = false;
  c.auth.onAuthStateChange((event, session) => {
    gotEvent = true;
    if (event === 'PASSWORD_RECOVERY') {
      setTimeout(() => openPasswordChangeModal(), 0);
    }
    if (isChangingPassword && event === 'USER_UPDATED') return;
    if (session?.user) {
      if (event === 'TOKEN_REFRESHED' && me?.id === session.user.id) { me = session.user; return; }
      if (me?.id === session.user.id && cloudLoaded) { me = session.user; return; }
      setTimeout(() => bootstrapSession(session.user), 0);
      return;
    }
    if (event === 'SIGNED_OUT' || event === 'INITIAL_SESSION') {
      if (me && event === 'INITIAL_SESSION') return;
      if (!navigator.onLine && enterOfflineModeIfPossible()) return;
      resetSessionState();
      openLoginScreen('Entre com sua conta para ver os dados da casa.');
    }
  });

  // Se nada acontecer em alguns segundos (sem internet, sessão travada), abre a cópia local.
  setTimeout(() => {
    if (!gotEvent && !me) {
      if (!enterOfflineModeIfPossible()) openLoginScreen('Entre com sua conta para ver os dados da casa.');
    }
  }, 4000);
}

function enterOfflineModeIfPossible() {
  const last = getLastUser();
  if (!last?.id) return false;
  me = { id: last.id, email: last.email || '' };
  if (!loadCache()) { me = null; return false; }
  loadQueue();
  offlineMode = true;
  showShell('app');
  renderAll();
  setSyncStatus('Sem internet. Mostrando a cópia deste aparelho.', 'off', 'As alterações feitas agora serão enviadas quando a conexão voltar.');
  return true;
}

// ---------------------------------------------------------------------
// Carregar a casa (cópia local primeiro, nuvem em seguida)
// ---------------------------------------------------------------------
// Coluna de ordenação de cada tabela ("orcamentos" não tem coluna id).
const ORDER_COLUMN = { orcamentos: 'category' };

async function fetchAll(table) {
  const rows = [];
  let from = 0;
  const orderBy = ORDER_COLUMN[table] || 'id';
  for (;;) {
    const { data, error } = await withTimeout(
      client.from(table).select('*').eq('casa_id', casaId).order(orderBy, { ascending: true }).range(from, from + PAGE_SIZE - 1),
      30000,
      `Tempo esgotado ao ler ${table}.`
    );
    if (error) throw new Error(`Falha ao ler ${table}: ${error.message || error}`);
    rows.push(...(data || []));
    if (!data || data.length < PAGE_SIZE) break;
    from += PAGE_SIZE;
  }
  return rows;
}

function applyMemberToProfile(member) {
  State.profile.name = member.nome || State.profile.name;
  State.profile.photo = member.foto || null;
  State.profile.color = member.cor || '#00b4a0';
}

async function bootstrapSession(user) {
  const token = ++bootToken;
  const switching = me && me.id !== user.id;
  if (switching) resetSessionState();
  me = user;
  State.profile.email = user.email || '';
  offlineMode = false;
  rememberLastUser();
  showShell('app');
  loadQueue();
  loadRejected();
  if (loadCache()) renderAll();
  setSyncStatus('Carregando da nuvem...', 'saving');
  updateLiveIndicator();

  try {
    const { data: members, error: membersError } = await withTimeout(client.from('membros').select('*'), 30000, 'Tempo esgotado ao ler os membros.');
    if (token !== bootToken) return;
    if (membersError) throw new Error(`Falha ao ler membros: ${membersError.message || membersError}`);
    myMember = (members || []).find(m => m.user_id === me.id) || null;
    if (!myMember) {
      setSyncStatus('Sua conta ainda não está na casa.', 'off', 'Rode o arquivo supabase_v2.sql no SQL Editor do Supabase e entre de novo.');
      showToast('Sua conta ainda não entrou na casa. Rode o SQL do banco e entre de novo.', 'error', 6000);
      return;
    }
    casaId = myMember.casa_id;
    State.members = (members || []).map(memberFromRow);
    applyMemberToProfile(memberFromRow(myMember));

    const [casaRows, contas, lancamentos, metas, orcamentos] = await Promise.all([
      withTimeout(client.from('casas').select('*').eq('id', casaId).limit(1), 30000, 'Tempo esgotado ao ler a casa.'),
      fetchAll('contas'),
      fetchAll('lancamentos'),
      fetchAll('metas'),
      fetchAll('orcamentos')
    ]);
    if (token !== bootToken) return;
    if (casaRows.error) throw new Error(`Falha ao ler casas: ${casaRows.error.message || casaRows.error}`);
    State.casa = { id: casaId, nome: casaRows.data?.[0]?.nome || CONFIG.nomeDaCasa || 'Nossa casa' };
    State.accounts = contas.length ? contas.map(accountFromRow).sort((a, b) => a.position - b.position) : DEFAULT_ACCOUNTS.map(a => ({ ...a }));
    // Mantém as alterações ainda não enviadas por cima do que veio da nuvem.
    State.transactions = sortTransactionsByDateDesc(mergePendingTransactions(lancamentos.map(txFromRow)));
    State.goals = mergePendingGoals(metas.map(goalFromRow));
    State.budgets = emptyBudgets();
    orcamentos.forEach(o => { State.budgets[o.category] = round2(o.amount); });
    cloudLoaded = true;
    lastCloudReadAt = new Date().toISOString();
    saveCache();
    renderAll();
    checkPayDateColumn();
    checkInstallmentColumns();
    checkCardColumns();
    syncPushSubscription();
    setSyncStatus(queue.length ? 'Enviando alterações guardadas...' : 'Tudo sincronizado.', queue.length ? 'saving' : 'ok');
    skipNextRealtimeReload = true; // acabou de ler tudo da nuvem
    subscribeRealtime();
    await flushQueue();
    if (token !== bootToken) return;
    handleStartupShortcuts();
    fetchHistorico();
    if (souAdmin()) fetchConvites();
    await offerLegacyImport(false);
    if (token !== bootToken) return;
    remindDueBills();
    maybeAskName();
  } catch (error) {
    if (token !== bootToken) return;
    console.warn('Falha ao carregar a nuvem (tratada na tela):', error);
    const hasLocal = State.transactions.length > 0 || State.goals.length > 0;
    const detail = describeCloudError(error);
    setSyncStatus(hasLocal ? 'Nuvem indisponível. Mostrando a cópia deste aparelho.' : 'Não consegui carregar a nuvem.', 'off', detail);
    explainCloudFailure(error).then(explained => {
      if (!explained && !hasLocal) showToast(`Não consegui carregar os dados. ${detail}`, 'error', 8000);
    });
    scheduleRealtimeRetry(15000);
  }
}

// Internet funciona mas o banco não responde? Quase sempre é o projeto PAUSADO no
// Supabase (plano grátis, 7 dias sem uso). Avisa o que fazer e fica de olho: quando
// o banco voltar, recarrega sozinho (cache e fila ficam guardados; nada se perde).
let dbRetryTimer = null;
const isNetworkishError = (error) => /fetch|network|load failed|resolve|name_not_resolved|tempo esgotado|timeout/i.test(String(error?.message || error || ''));

async function internetWorks() {
  try { const r = await fetch(`./manifest.json?x=${Date.now()}`, { cache: 'no-store' }); return r.ok; } catch (_) { return false; }
}

async function dbReachable() {
  if (!SUPABASE_URL) return false;
  try { const r = await fetch(`${SUPABASE_URL}/auth/v1/settings`, { headers: { apikey: SUPABASE_KEY }, cache: 'no-store' }); return r.ok; } catch (_) { return false; }
}

function watchDbComeback() {
  clearTimeout(dbRetryTimer);
  let ms = 60000;
  try { ms = Number(sessionStorage.getItem('gplan2:db_retry_ms')) || 60000; } catch (_) { /* ok */ }
  dbRetryTimer = setTimeout(async () => {
    if (await dbReachable()) { window.location.reload(); return; }
    watchDbComeback();
  }, ms);
}

const PAUSED_HINT = 'O Supabase grátis pausa o projeto depois de 7 dias sem uso. Abra supabase.com, projeto controle-casa, e toque em Restore project. Suas alterações ficam guardadas neste aparelho e serão enviadas quando o banco voltar.';

async function explainCloudFailure(error) {
  if (!isNetworkishError(error) || !navigator.onLine) return false;
  if (!(await internetWorks())) return false;
  setSyncStatus('O banco está fora do ar (provavelmente pausado).', 'off', PAUSED_HINT);
  showToast('Abra supabase.com e toque em Restore project. Nada se perde: envio tudo quando o banco voltar.', 'error', 12000, { title: 'Banco pausado', tag: 'banco-pausado' });
  watchDbComeback();
  return true;
}

function describeCloudError(error) {
  const message = String(error?.message || error || 'erro desconhecido');
  if (/fetch|network|load failed|resolve|name_not_resolved/i.test(message)) {
    return `${message}. Sem resposta do banco: confira a internet. Se o projeto no Supabase estiver pausado (7 dias sem uso), abra supabase.com e clique em Restore.`;
  }
  if (/jwt|expired|401|refresh/i.test(message)) return `${message}. Sua sessão venceu: saia e entre de novo.`;
  return message;
}

function mergePendingTransactions(cloudTxs) {
  const byId = new Map(cloudTxs.map(t => [t.id, t]));
  queue.forEach(op => {
    if (op.table !== 'lancamentos') return;
    if (op.kind === 'upsert') op.rows.forEach(row => byId.set(String(row.id), { ...(byId.get(String(row.id)) || {}), ...txFromRow(row), updatedBy: me?.id || null }));
    if (op.kind === 'delete') op.ids.forEach(id => byId.delete(String(id)));
    if (op.kind === 'deleteWhere' && op.column === 'recurring_id') {
      [...byId.values()].filter(t => t.recurringId === op.value).forEach(t => byId.delete(t.id));
    }
  });
  return [...byId.values()];
}

function mergePendingGoals(cloudGoals) {
  const byId = new Map(cloudGoals.map(g => [g.id, g]));
  queue.forEach(op => {
    if (op.table !== 'metas') return;
    if (op.kind === 'upsert') op.rows.forEach(row => byId.set(String(row.id), { ...(byId.get(String(row.id)) || {}), ...goalFromRow(row) }));
    if (op.kind === 'delete') op.ids.forEach(id => byId.delete(String(id)));
  });
  return [...byId.values()];
}

async function syncNow() {
  if (!client || !me) { showToast('Entre na conta para sincronizar.', 'error'); return; }
  if (!navigator.onLine) { showToast('Sem internet agora. Assim que voltar, envio tudo sozinho.', 'error'); return; }
  setSyncStatus('Sincronizando...', 'saving');
  try {
    await flushQueue();
    await reloadFromCloud();
    showToast('Sincronizado com a nuvem.');
  } catch (error) {
    showToast(`Não consegui sincronizar: ${error?.message || error}`, 'error');
  }
}

async function reloadFromCloud() {
  if (!client || !me || !casaId) return;
  const token = bootToken;
  const [members, contas, lancamentos, metas, orcamentos] = await Promise.all([
    withTimeout(client.from('membros').select('*'), 30000, 'Tempo esgotado ao ler os membros.'),
    fetchAll('contas'), fetchAll('lancamentos'), fetchAll('metas'), fetchAll('orcamentos')
  ]);
  if (token !== bootToken) return;
  if (members.error) throw members.error;
  State.members = (members.data || []).map(memberFromRow);
  const mine = State.members.find(m => m.userId === me.id);
  if (mine) applyMemberToProfile(mine);
  if (contas.length) State.accounts = contas.map(accountFromRow).sort((a, b) => a.position - b.position);
  State.transactions = sortTransactionsByDateDesc(mergePendingTransactions(lancamentos.map(txFromRow)));
  State.goals = mergePendingGoals(metas.map(goalFromRow));
  State.budgets = emptyBudgets();
  orcamentos.forEach(o => { State.budgets[o.category] = round2(o.amount); });
  cloudLoaded = true;
  lastCloudReadAt = new Date().toISOString();
  saveCache();
  renderAll();
  setSyncStatus(queue.length ? 'Enviando alterações guardadas...' : 'Tudo sincronizado.', queue.length ? 'saving' : 'ok');
}

function handleStartupShortcuts() {
  const params = new URLSearchParams(location.search);
  if (params.get('action') === 'new') openModalTx();
  if (params.get('page')) openPage(params.get('page'));
  if (params.has('action') || params.has('page')) history.replaceState(null, '', location.pathname);
}

// ---------------------------------------------------------------------
// Tempo real
// ---------------------------------------------------------------------
function subscribeRealtime() {
  if (!client || !casaId) return;
  teardownRealtime();
  channel = client.channel(`casa-${casaId}`);
  ['lancamentos', 'metas', 'contas', 'orcamentos', 'membros', 'historico'].forEach(table => {
    channel.on('postgres_changes', { event: '*', schema: 'public', table, filter: `casa_id=eq.${casaId}` }, payload => onRealtime(table, payload));
  });
  channel.subscribe((status) => {
    realtimeStatus = status;
    updateLiveIndicator();
    renderDataHealthPanel();
    if (status === 'SUBSCRIBED') {
      clearTimeout(realtimeRetryTimer);
      if (skipNextRealtimeReload) {
        skipNextRealtimeReload = false; // acabamos de carregar tudo; nada a reler
      } else {
        // Reconectou depois de uma queda: pode ter perdido algo, relê sem travar a tela.
        reloadFromCloud().catch(error => console.warn('Releitura após reconectar falhou:', error));
      }
    }
    if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
      scheduleRealtimeRetry(10000);
    }
  });
}

function teardownRealtime() {
  clearTimeout(realtimeRetryTimer);
  if (channel && client) {
    try { client.removeChannel(channel); } catch (_) { /* ok */ }
  }
  channel = null;
  realtimeStatus = 'off';
  updateLiveIndicator();
}

function scheduleRealtimeRetry(ms) {
  clearTimeout(realtimeRetryTimer);
  realtimeRetryTimer = setTimeout(() => {
    if (!me || !client || !navigator.onLine) return;
    if (!casaId) { bootstrapSession(me); return; }
    subscribeRealtime();
    flushQueue();
  }, ms);
}

function onRealtime(table, payload) {
  const eventType = payload?.eventType;
  const row = eventType === 'DELETE' ? payload.old : payload.new;
  if (!row) return;
  const author = row.updated_by || row.created_by || null;
  const byMe = author && me && author === me.id;

  switch (table) {
    case 'lancamentos': {
      if (eventType === 'DELETE') {
        State.transactions = State.transactions.filter(t => t.id !== String(row.id));
      } else {
        const tx = txFromRow(row);
        const idx = State.transactions.findIndex(t => t.id === tx.id);
        if (idx > -1) State.transactions[idx] = tx; else State.transactions.push(tx);
        State.transactions = sortTransactionsByDateDesc(State.transactions);
      }
      break;
    }
    case 'metas': {
      if (eventType === 'DELETE') {
        State.goals = State.goals.filter(g => g.id !== String(row.id));
      } else {
        const goal = goalFromRow(row);
        const idx = State.goals.findIndex(g => g.id === goal.id);
        if (idx > -1) State.goals[idx] = goal; else State.goals.push(goal);
      }
      break;
    }
    case 'contas': {
      if (eventType === 'DELETE') {
        State.accounts = State.accounts.filter(a => a.id !== String(row.id));
      } else {
        const account = accountFromRow(row);
        const idx = State.accounts.findIndex(a => a.id === account.id);
        if (idx > -1) State.accounts[idx] = account; else State.accounts.push(account);
        State.accounts.sort((a, b) => a.position - b.position);
      }
      if (!State.accounts.length) State.accounts = DEFAULT_ACCOUNTS.map(a => ({ ...a }));
      populateAccountOptions();
      break;
    }
    case 'orcamentos': {
      if (eventType === 'DELETE') State.budgets[row.category] = 0;
      else State.budgets[row.category] = round2(row.amount);
      break;
    }
    case 'historico': {
      if (eventType !== 'INSERT') return;
      State.historico = [historicoFromRow(row), ...State.historico.filter(h => h.id !== String(row.id))].slice(0, 40);
      renderHistorico();
      saveCache();
      return; // o próprio lançamento já gera o aviso
    }
    case 'membros': {
      if (eventType === 'DELETE') {
        if (row.user_id === me?.id) {
          showToast('Você foi tirado desta casa pelo administrador.', 'error', 6000);
          setTimeout(() => logout(), 1500);
          return;
        }
        State.members = State.members.filter(m => m.userId !== row.user_id);
      } else {
        const member = memberFromRow(row);
        const idx = State.members.findIndex(m => m.userId === member.userId);
        if (idx > -1) State.members[idx] = member; else State.members.push(member);
        if (member.userId === me?.id) { applyMemberToProfile(member); myMember = { ...(myMember || {}), ...row }; }
        if (eventType === 'INSERT' && souAdmin()) fetchConvites(); // alguém entrou: o convite deixou de estar pendente
      }
      break;
    }
    default:
      return;
  }

  lastCloudReadAt = new Date().toISOString();
  saveCache();
  scheduleRender();
  if (!byMe && author) collectNotice(table, eventType, row, author);
}

function collectNotice(table, eventType, row, author) {
  if (!notifPrefs.outros) return;
  noticeBuffer.push({ table, eventType, row, author });
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(flushNotices, 500);
}

function flushNotices() {
  const items = noticeBuffer.splice(0);
  if (!items.length) return;
  const who = memberName(items[0].author);
  const whoCap = who.charAt(0).toUpperCase() + who.slice(1);
  let title = `${whoCap} atualizou a casa`;
  let body = `${items.length} alterações`;
  const partIns = items.find(i => i.table === 'lancamentos' && i.eventType === 'INSERT' && String(i.row?.id || '').includes(PARTIAL_SEP));
  const upd = items.filter(i => i.table === 'lancamentos' && i.eventType === 'UPDATE');
  if (items.length > 1 && upd.length === items.length && upd.every(i => i.row?.status === 'paid')) {
    const acc = State.accounts.find(a => a.id === upd[0].row.account_id);
    if (isCard(acc) && upd.every(i => i.row.account_id === acc.id)) {
      title = `${whoCap} pagou a fatura ${acc.name}`;
      body = `${upd.length} compras · ${formatMoney(upd.reduce((s, i) => s + Number(i.row.amount || 0), 0))}`;
      showToast(body, 'info', 6000, { title });
      showDeviceNotification(title, body);
      return;
    }
  }
  if (partIns && items.length <= 2) {
    const parentItem = items.find(i => i !== partIns && String(i.row?.id) === String(partIns.row.id).split(PARTIAL_SEP)[0]);
    title = `${whoCap} ${partIns.row.type === 'income' ? 'recebeu uma parte' : 'pagou uma parte'}`;
    body = `${partIns.row.description} · ${formatMoney(partIns.row.amount)}${parentItem ? ` · faltam ${formatMoney(parentItem.row.amount)}` : ''}`;
    showToast(body, 'info', 6000, { title });
    showDeviceNotification(title, body);
    return;
  }
  if (items.length === 1) {
    const { table, eventType, row } = items[0];
    if (table === 'lancamentos') {
      const kind = row.type === 'income' ? 'uma receita' : 'uma despesa';
      const value = formatMoney(row.amount);
      const when = formatDayMonth(row.data_pagamento || row.date);
      if (eventType === 'INSERT') { title = `${whoCap} lançou ${kind}`; body = `${row.description} · ${value} · ${when}`; }
      else if (eventType === 'DELETE') { title = `${whoCap} excluiu ${kind}`; body = `${row.description} · ${value}`; }
      else if (row.status === 'paid') { title = `${whoCap} ${row.type === 'income' ? 'recebeu' : 'pagou'}`; body = `${row.description} · ${value}`; }
      else { title = `${whoCap} alterou ${kind}`; body = `${row.description} · ${value} · ${when}`; }
    } else if (table === 'metas') {
      title = eventType === 'DELETE' ? `${whoCap} excluiu a meta` : `${whoCap} atualizou a meta`;
      body = `${row.title} · ${formatMoney(row.current)} de ${formatMoney(row.target)}`;
    } else if (table === 'contas') {
      title = `${whoCap} alterou as contas`;
      body = row.name || '';
    } else if (table === 'orcamentos') {
      title = `${whoCap} alterou o orçamento`;
      body = `${getCategory(row.category).name}: ${formatMoney(row.amount)}`;
    } else if (table === 'membros') {
      title = `${whoCap} atualizou o perfil`;
      body = row.nome || '';
    }
  } else {
    const txCount = items.filter(i => i.table === 'lancamentos').length;
    if (txCount === items.length) {
      const inserts = items.filter(i => i.eventType === 'INSERT').length;
      if (inserts === items.length) { title = `${whoCap} lançou ${inserts} lançamentos`; body = items[0].row.description ? `${items[0].row.description} e outros` : ''; }
      else { title = `${whoCap} alterou ${items.length} lançamentos`; body = items[0].row.description ? `${items[0].row.description} e outros` : ''; }
    } else {
      title = `${whoCap} fez ${items.length} alterações`;
      body = '';
    }
  }
  showToast(body, 'info', 6000, { title });
  showDeviceNotification(title, body);
}

// ---------------------------------------------------------------------
// Avisos no aparelho
// ---------------------------------------------------------------------
function loadNotifPrefs() {
  try {
    const saved = JSON.parse(localStorage.getItem(LS_NOTIF) || '{}');
    return { enabled: Boolean(saved.enabled), outros: saved.outros !== false, vencimentos: saved.vencimentos !== false, lastDueReminder: saved.lastDueReminder || '' };
  } catch (_) {
    return { enabled: false, outros: true, vencimentos: true, lastDueReminder: '' };
  }
}

function saveNotifPrefs() {
  try { localStorage.setItem(LS_NOTIF, JSON.stringify(notifPrefs)); } catch (_) { /* ok */ }
  renderNotifSettings();
}

function renderNotifSettings() {
  const status = document.getElementById('notif-status');
  const button = document.getElementById('notif-enable-btn');
  const supported = 'Notification' in window;
  const permission = supported ? Notification.permission : 'unsupported';
  let text = 'Desligados';
  let cls = 'text-xs font-semibold text-[#86a8b7]';
  if (!supported) text = 'Sem suporte neste navegador';
  else if (permission === 'denied') { text = 'Bloqueados pelo navegador'; cls = 'text-xs font-semibold text-expense'; }
  else if (permission === 'granted' && notifPrefs.enabled) { text = 'Ligados'; cls = 'text-xs font-semibold text-brand'; }
  if (status) { status.textContent = text; status.className = cls; }
  if (button) {
    button.textContent = permission === 'granted' && notifPrefs.enabled ? 'Desligar avisos neste aparelho' : 'Ligar avisos neste aparelho';
    button.disabled = !supported || permission === 'denied';
    button.style.opacity = button.disabled ? '0.6' : '';
  }
  document.getElementById('notif-toggle-outros')?.classList.toggle('active', notifPrefs.outros);
  document.getElementById('notif-toggle-vencimentos')?.classList.toggle('active', notifPrefs.vencimentos);
  const ligado = supported && permission === 'granted' && notifPrefs.enabled;
  const bg = document.getElementById('notif-bg-status');
  if (bg) {
    let msg = '';
    if (!supported) msg = '';
    else if (!VAPID_PUBLIC_KEY) msg = 'Com o app fechado: ainda não configurado (falta a chave no config.js).';
    else if (!('PushManager' in window)) msg = `Com o app fechado: este navegador não recebe avisos.${isIOS() ? ' No iPhone, instale o app na tela inicial.' : ''}`;
    else if (ligado) msg = pushSubscriptionActive ? 'Com o app fechado: ligado neste aparelho.' : 'Com o app fechado: ligando...';
    else msg = 'Com o app fechado: desligado.';
    bg.textContent = msg;
  }
  document.getElementById('notif-test-btn')?.classList.toggle('hidden', !ligado);
}

const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const VAPID_PUBLIC_KEY = String(CONFIG.vapidPublicKey || '').trim();
let pushSubscriptionActive = false; // este aparelho está cadastrado para receber avisos com o app fechado

function urlBase64ToUint8Array(base64) {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}

const pushSupported = () => Boolean(VAPID_PUBLIC_KEY) && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

function deviceLabel() {
  const ua = navigator.userAgent;
  const so = /iPhone|iPad|iPod/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac/.test(ua) ? 'Mac' : 'Aparelho';
  const instalado = window.navigator.standalone || window.matchMedia?.('(display-mode: standalone)')?.matches;
  return `${so} · ${instalado ? 'aplicativo' : 'navegador'}`;
}

// Garante (ou retira) o cadastro deste aparelho para avisos com o app fechado.
async function syncPushSubscription() {
  if (!me || !casaId) return;
  const quer = pushSupported() && Notification.permission === 'granted' && notifPrefs.enabled;
  try {
    const registration = await navigator.serviceWorker?.getRegistration?.();
    if (!registration?.pushManager) { pushSubscriptionActive = false; renderNotifSettings(); return; }
    let sub = await registration.pushManager.getSubscription();
    if (!quer) {
      if (sub) {
        const endpoint = sub.endpoint;
        await sub.unsubscribe().catch(() => false);
        enqueue({ table: 'push_assinaturas', kind: 'deleteMatch', match: { endpoint } });
      }
      pushSubscriptionActive = false;
      renderNotifSettings();
      return;
    }
    if (!sub) sub = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY) });
    const json = sub.toJSON ? sub.toJSON() : {};
    enqueue({
      table: 'push_assinaturas', kind: 'upsert', onConflict: 'endpoint',
      rows: [{ endpoint: sub.endpoint, user_id: me.id, casa_id: casaId, p256dh: json.keys?.p256dh || '', auth: json.keys?.auth || '', aparelho: deviceLabel() }]
    });
    pushSubscriptionActive = true;
  } catch (error) {
    console.warn('Cadastro de aviso em segundo plano falhou:', error);
    pushSubscriptionActive = false;
  }
  renderNotifSettings();
}

// Ao sair da conta: este aparelho deixa de receber avisos desta pessoa.
async function removePushSubscription() {
  try {
    const registration = await navigator.serviceWorker?.getRegistration?.();
    const sub = await registration?.pushManager?.getSubscription?.();
    if (sub) {
      const endpoint = sub.endpoint;
      await sub.unsubscribe().catch(() => false);
      if (client) await withTimeout(client.from('push_assinaturas').delete().eq('endpoint', endpoint), 5000, 'Tempo esgotado.');
    }
  } catch (error) {
    console.warn('Não consegui retirar o cadastro de avisos:', error);
  }
  pushSubscriptionActive = false;
}

async function testNotification() {
  await showDeviceNotification('Teste de aviso', 'Este aviso veio do próprio aparelho.', { force: true });
  if (!pushSubscriptionActive || !client) { showToast('Aviso de teste mostrado neste aparelho.', 'success'); return; }
  try {
    const { data, error } = await withTimeout(client.rpc('testar_push'), 15000, 'Tempo esgotado.');
    if (error) throw error;
    showToast(String(data || 'Pedido enviado.'), 'info', 7000, { title: 'Teste pela nuvem' });
  } catch (error) {
    const msg = String(error?.message || error);
    showToast(/testar_push/i.test(msg) ? 'Falta rodar o SQL 2.3 no Supabase.' : msg, 'error', 7000, { title: 'Teste pela nuvem não saiu' });
  }
}

async function enableDeviceNotifications() {
  if (!('Notification' in window)) { showToast('Este navegador não mostra notificações.', 'error'); return; }
  if (Notification.permission === 'granted' && notifPrefs.enabled) {
    notifPrefs.enabled = false;
    saveNotifPrefs();
    showToast('Avisos desligados neste aparelho.');
    syncPushSubscription();
    return;
  }
  try {
    const permission = await Notification.requestPermission();
    if (permission === 'granted') {
      notifPrefs.enabled = true;
      saveNotifPrefs();
      showToast('Você será avisado do que a outra pessoa fizer, mesmo com o app fechado.', 'success', 5000, { title: 'Avisos ligados' });
      showDeviceNotification('Avisos ligados', 'O Controle Financeiro vai avisar por aqui.', { force: true });
      syncPushSubscription();
    } else {
      saveNotifPrefs();
      showToast('Permissão não concedida pelo navegador.', 'error');
    }
  } catch (error) {
    showToast(`Não consegui pedir a permissão: ${error?.message || error}`, 'error');
  }
}

function toggleNotifPref(key) {
  if (!['outros', 'vencimentos'].includes(key)) return;
  notifPrefs[key] = !notifPrefs[key];
  saveNotifPrefs();
}

async function showDeviceNotification(title, body, { force = false } = {}) {
  if (!('Notification' in window) || Notification.permission !== 'granted' || !notifPrefs.enabled) return;
  if (!force && pushSubscriptionActive) return; // a nuvem manda o aviso a este aparelho (sem duplicar)
  if (!force && !document.hidden) return; // com o app na frente, o aviso na tela já basta
  const options = { body, icon: 'logo-192.png', badge: 'logo-192.png', tag: `gplan-${Date.now()}`, lang: 'pt-BR' };
  try {
    const registration = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : null;
    if (registration) await registration.showNotification(title, options);
    else new Notification(title, options);
  } catch (error) {
    console.warn('Notificação não exibida:', error);
  }
}

function getDueExpenses() {
  const today = todayInput();
  return State.transactions.filter(t => t.type === 'expense' && t.status === 'pending' && effectiveDate(t) && effectiveDate(t) <= today);
}

function updateDueAlerts() {
  const box = document.getElementById('due-alerts');
  if (!box) return;
  const due = getDueExpenses();
  if (!due.length) { box.classList.add('hidden'); return; }
  const total = due.reduce((s, t) => s + t.amount, 0);
  const overdue = due.filter(t => effectiveDate(t) < todayInput()).length;
  safeSetText('due-alerts-title', due.length === 1 ? '1 conta vencendo ou atrasada' : `${due.length} contas vencendo ou atrasadas`);
  safeSetText('due-alerts-detail', `${formatMoney(total)} no total${overdue ? ` · ${overdue} já ${overdue === 1 ? 'passou' : 'passaram'} da data` : ''}`);
  box.classList.remove('hidden');
}

function remindDueBills() {
  if (!notifPrefs.vencimentos) return;
  const today = todayInput();
  if (notifPrefs.lastDueReminder === today) return;
  const due = getDueExpenses();
  if (!due.length) return;
  notifPrefs.lastDueReminder = today;
  saveNotifPrefs();
  const total = due.reduce((s, t) => s + t.amount, 0);
  showToast(`${due.length} conta(s) vencendo ou atrasada(s), somando ${formatMoney(total)}.`, 'info', 6000);
}

// ---------------------------------------------------------------------
// Importar dados da versão antiga (guardados no navegador) e backups
// ---------------------------------------------------------------------
function extractStatePayload(raw) {
  if (!raw) return null;
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return parsed?.app_state || parsed?.state || parsed?.data?.app_state || parsed?.data?.state || parsed;
}

function countPayloadTransactions(payload) {
  return Array.isArray(payload?.transactions) ? payload.transactions.filter(t => t && !t.isRecurringInstance).length : 0;
}

function findLegacyData() {
  const candidates = [];
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i) || '';
      const isLegacy = key === 'golbuy_v6' || /^golbuy_v\d+:/.test(key);
      if (!isLegacy) continue;
      if (key.endsWith(':meta') || key.includes(':quick_access') || key.includes(':last_active_email')) continue;
      try {
        const parsed = JSON.parse(localStorage.getItem(key) || 'null');
        const payload = extractStatePayload(parsed);
        const count = countPayloadTransactions(payload);
        if (!count) continue;
        candidates.push({ key, payload, count, goals: Array.isArray(payload.goals) ? payload.goals.length : 0, at: parseTimestamp(parsed?.created_at || parsed?.updated_at || parsed?.exported_at) });
      } catch (_) { /* chave ilegível */ }
    }
  } catch (_) { /* sem localStorage */ }
  candidates.sort((a, b) => (b.count - a.count) || (b.at - a.at));
  return candidates[0] || null;
}

// Se a versão nova rodar no MESMO projeto do Supabase da versão antiga, os
// lançamentos antigos ainda estão na tabela user_states (um JSON por usuário).
let cloudLegacyCandidate = null; // null = ainda não procurou; false = não há

async function findCloudLegacy() {
  if (!client || !me || offlineMode || !navigator.onLine) return null;
  try {
    const { data, error } = await withTimeout(
      client.from('user_states').select('app_state, updated_at').eq('user_id', me.id).maybeSingle(),
      15000,
      'Tempo esgotado ao procurar a nuvem antiga.'
    );
    if (error || !data?.app_state) return null;
    const payload = extractStatePayload(data.app_state);
    const count = countPayloadTransactions(payload);
    if (!count) return null;
    return {
      key: 'nuvem-antiga',
      origem: 'na nuvem antiga (mesmo projeto do Supabase)',
      payload,
      count,
      goals: Array.isArray(payload.goals) ? payload.goals.length : 0,
      at: parseTimestamp(data.updated_at)
    };
  } catch (_) {
    return null;
  }
}

function pickLegacyCandidate() {
  const local = findLegacyData();
  if (local) local.origem = 'guardados neste aparelho';
  const candidates = [local, cloudLegacyCandidate].filter(Boolean).sort((a, b) => (b.count - a.count) || (b.at - a.at));
  return candidates[0] || null;
}

function updateLegacyCard() {
  const card = document.getElementById('legacy-import-card');
  if (!card) return;
  legacyCandidate = pickLegacyCandidate();
  card.classList.toggle('hidden', !legacyCandidate);
  if (legacyCandidate) {
    safeSetText('legacy-import-text', `Encontrei ${legacyCandidate.count} lançamentos e ${legacyCandidate.goals} metas da versão antiga ${legacyCandidate.origem}.`);
  }
}

async function offerLegacyImport(manual = false) {
  if (cloudLegacyCandidate === null) cloudLegacyCandidate = (await findCloudLegacy()) || false;
  updateLegacyCard();
  if (!legacyCandidate) { if (manual) showToast('Não há dados da versão antiga neste aparelho nem na nuvem antiga.', 'error'); return; }
  if (!manual && State.transactions.length > 0) return; // a casa já tem dados; só por pedido
  const ok = await askConfirm({
    title: 'Trazer os dados antigos?',
    message: `Encontrei ${legacyCandidate.count} lançamentos e ${legacyCandidate.goals} metas da versão antiga ${legacyCandidate.origem}. Quer importar tudo para a casa agora?`,
    okLabel: 'Importar'
  });
  if (!ok) return;
  await importPayload(legacyCandidate.payload, legacyCandidate.key === 'nuvem-antiga' ? 'nuvem antiga' : 'versão antiga');
}

async function importPayload(payload, sourceLabel = 'backup') {
  if (!me || !casaId) { showToast('Entre na conta e aguarde a casa carregar antes de importar.', 'error'); return; }
  const transactions = Array.isArray(payload.transactions) ? payload.transactions.filter(t => t && !t.isRecurringInstance) : [];
  const goals = Array.isArray(payload.goals) ? payload.goals : [];
  const accounts = Array.isArray(payload.accounts) ? payload.accounts : [];
  const budgets = payload.budgets && typeof payload.budgets === 'object' ? payload.budgets : {};

  // Contas que não existem ainda
  const knownAccountIds = new Set(State.accounts.map(a => a.id));
  const newAccounts = accounts.filter(a => a?.id && !knownAccountIds.has(String(a.id))).map((a, index) => ({
    id: String(a.id), name: a.name || 'Conta', type: a.type || 'Conta', color: a.color || '#00b4a0', position: State.accounts.length + index
  }));
  newAccounts.forEach(a => { State.accounts.push(a); knownAccountIds.add(a.id); });
  if (newAccounts.length) enqueue({ table: 'contas', kind: 'upsert', rows: newAccounts.map(accountToRow) });

  const existingTxIds = new Set(State.transactions.map(t => t.id));
  const txs = transactions.map(t => ({
    id: String(t.id || newId()),
    type: t.type === 'income' ? 'income' : 'expense',
    amount: round2(t.amount),
    description: t.description || t.title || 'Lançamento',
    date: isDateInput(t.date) ? t.date : toDateInputValue(parseLocalDate(t.date) || new Date()),
    payDate: isDateInput(t.payDate) ? t.payDate : null,
    parcela: Number(t.parcelas) ? Number(t.parcela) || null : null,
    parcelas: Number(t.parcelas) || null,
    category: t.category || 'other',
    accountId: knownAccountIds.has(String(t.accountId)) ? String(t.accountId) : (State.accounts[0]?.id || 'checking'),
    paymentMethod: t.paymentMethod || 'credit',
    status: t.status === 'paid' ? 'paid' : 'pending',
    recurring: Boolean(t.recurring),
    recurringId: t.recurringId || null,
    isRecurringInstance: false,
    updatedBy: me.id
  })).filter(t => !existingTxIds.has(t.id));
  txs.forEach(t => State.transactions.push(t));
  State.transactions = sortTransactionsByDateDesc(State.transactions);
  for (let i = 0; i < txs.length; i += 200) {
    enqueue({ table: 'lancamentos', kind: 'upsert', rows: txs.slice(i, i + 200).map(txToRow) });
  }

  const existingGoalIds = new Set(State.goals.map(g => g.id));
  const newGoals = goals.filter(g => g?.id && !existingGoalIds.has(String(g.id))).map(g => ({
    id: String(g.id), title: g.title || 'Meta', category: g.category || 'other', deadline: g.deadline || '',
    target: round2(g.target), current: round2(g.current), archived: Boolean(g.archived),
    contributions: Array.isArray(g.contributions) ? g.contributions : [], createdAt: g.createdAt || new Date().toISOString()
  }));
  newGoals.forEach(g => State.goals.push(g));
  if (newGoals.length) enqueue({ table: 'metas', kind: 'upsert', rows: newGoals.map(goalToRow) });

  const budgetRows = Object.entries(budgets).filter(([, v]) => Number(v) > 0).map(([category, amount]) => ({ casa_id: casaId, category, amount: round2(amount) }));
  budgetRows.forEach(b => { State.budgets[b.category] = b.amount; });
  if (budgetRows.length) enqueue({ table: 'orcamentos', kind: 'upsert', rows: budgetRows, onConflict: 'casa_id,category' });

  saveCache();
  populateAccountOptions();
  if (txs.length) focusViewsOnTransactionMonth();
  renderAll();
  updateLegacyCard();
  showToast(`Importei ${txs.length} lançamentos e ${newGoals.length} metas da ${sourceLabel}.`, 'success', 5000);
}

function focusViewsOnTransactionMonth() {
  const txs = State.transactions.filter(t => parseLocalDate(effectiveDate(t)));
  if (!txs.length) return;
  const now = new Date();
  const currentMonthTx = txs.find(t => { const d = parseLocalDate(effectiveDate(t)); return d.getMonth() === now.getMonth() && d.getFullYear() === now.getFullYear(); });
  const base = currentMonthTx ? parseLocalDate(effectiveDate(currentMonthTx)) : parseLocalDate(effectiveDate(sortTransactionsByDateDesc(txs)[0]));
  const focus = new Date(base.getFullYear(), base.getMonth(), 1);
  State.dashboardPeriod = 'custom';
  State.dashboardCustomDate = new Date(focus);
  State.txCustomDate = new Date(focus);
  State.reportCustomDate = new Date(focus);
  State.controlPeriod = 'custom';
  State.controlCustomDate = new Date(focus);
  const controlLabel = document.getElementById('control-period-label');
  if (controlLabel) controlLabel.textContent = getMonthLabel(focus);
  calDate = new Date(focus);
  initTxDatePicker();
  initControlDatePicker();
  initReportDatePicker();
}

function exportData() {
  const data = JSON.stringify({
    app: 'Controle Financeiro',
    type: 'backup',
    version: APP_VERSION,
    exported_at: new Date().toISOString(),
    casa: State.casa.nome,
    email: me?.email || '',
    app_state: {
      transactions: State.transactions,
      goals: State.goals,
      accounts: State.accounts,
      budgets: State.budgets
    }
  }, null, 2);
  const blob = new Blob([data], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `controle_financeiro_backup_${todayInput()}.json`;
  a.click();
  URL.revokeObjectURL(url);
  showToast('Cópia de segurança exportada!');
}

function importData(event) {
  const file = event?.target?.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async (loadEvent) => {
    try {
      const parsed = JSON.parse(String(loadEvent.target?.result || '{}'));
      const payload = extractStatePayload(parsed);
      const count = countPayloadTransactions(payload);
      const goals = Array.isArray(payload?.goals) ? payload.goals.length : 0;
      if (!payload || (!count && !goals)) throw new Error('Arquivo sem dados reconhecíveis do Controle Financeiro.');
      const ok = await askConfirm({
        title: 'Importar cópia de segurança?',
        message: `O arquivo tem ${count} lançamentos e ${goals} metas. Lançamentos já existentes (mesmo código) não são duplicados.`,
        okLabel: 'Importar'
      });
      if (!ok) return;
      await importPayload(payload, 'cópia de segurança');
    } catch (error) {
      console.error('Falha ao importar backup:', error);
      showToast(error?.message || 'Não foi possível importar este arquivo.', 'error');
    } finally {
      event.target.value = '';
    }
  };
  reader.readAsText(file);
}

// ---------------------------------------------------------------------
// Cálculos financeiros
// ---------------------------------------------------------------------
function filterByDateRange(transactions, targetDate, mode = 'month') {
  const target = parseLocalDate(targetDate) || new Date();
  const tYear = target.getFullYear();
  const tMonth = target.getMonth();
  const tDay = target.getDate();
  return transactions.filter(t => {
    const txDate = parseLocalDate(effectiveDate(t));
    if (!txDate) return false;
    if (mode === 'month') return txDate.getMonth() === tMonth && txDate.getFullYear() === tYear;
    if (mode === 'day') return txDate.getDate() === tDay && txDate.getMonth() === tMonth && txDate.getFullYear() === tYear;
    return false;
  });
}

function filterByPeriod(transactions, period, customDate = null) {
  const now = parseLocalDate(customDate) || new Date();
  return transactions.filter(t => {
    const txDate = parseLocalDate(effectiveDate(t));
    if (!txDate) return false;
    if (period === 'month' || period === 'custom') return txDate.getMonth() === now.getMonth() && txDate.getFullYear() === now.getFullYear();
    if (period === 'week') {
      const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      return txDate >= weekAgo && txDate <= new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59);
    }
    if (period === 'year') return txDate.getFullYear() === now.getFullYear();
    return true;
  });
}

function getMonthTransactions(date) {
  return filterByDateRange(State.transactions, date, 'month');
}

// Saldo de cada carteira = só o que já entrou e já saiu (pendentes e meses futuros não contam).
// Cartão de crédito mostra a fatura em aberto (compras ainda não pagas).
function calculateAccountBalances(transactions) {
  return State.accounts.map(account => {
    const mine = transactions.filter(tx => (tx.accountId || State.accounts[0]?.id) === account.id);
    const openInvoice = round2(mine.filter(tx => tx.type === 'expense' && tx.status === 'pending').reduce((s, tx) => s + tx.amount, 0));
    return { ...account, balance: cashTotals(mine).balance, openInvoice };
  });
}

// Dinheiro de verdade: tudo o que já entrou menos tudo o que já saiu, de QUALQUER mês.
// É o número que tem de bater com o banco (mais o dinheiro guardado fora dele).
function cashTotals(transactions = State.transactions) {
  const paid = transactions.filter(t => t.status === 'paid');
  const income = round2(paid.filter(t => t.type === 'income').reduce((s, t) => s + t.amount, 0));
  const expense = round2(paid.filter(t => t.type === 'expense').reduce((s, t) => s + t.amount, 0));
  return { income, expense, balance: round2(income - expense) };
}

function cashBalance(transactions = State.transactions) {
  return cashTotals(transactions).balance;
}

function getBudgetSummary(transactions) {
  return State.categories.expense.map(category => {
    const spent = transactions.filter(tx => tx.type === 'expense' && tx.category === category.id).reduce((sum, tx) => sum + tx.amount, 0);
    const budget = Number(State.budgets?.[category.id] || 0);
    return { ...category, spent, budget, remaining: Math.max(0, budget - spent), percent: budget > 0 ? (spent / budget) * 100 : 0 };
  });
}

function buildMonthlyHealth(transactions) {
  const sum = (filter) => transactions.filter(filter).reduce((s, tx) => s + tx.amount, 0);
  const paidIncome = sum(tx => tx.type === 'income' && tx.status === 'paid');
  const paidExpense = sum(tx => tx.type === 'expense' && tx.status === 'paid');
  const pendingIncome = sum(tx => tx.type === 'income' && tx.status === 'pending');
  const pendingExpense = sum(tx => tx.type === 'expense' && tx.status === 'pending');
  const realBalance = paidIncome - paidExpense;
  const committed = Math.max(0, pendingExpense - pendingIncome);
  const free = realBalance + pendingIncome - pendingExpense; // sobra (ou falta) no fim do mês
  const count = (filter) => transactions.filter(filter).length;
  return {
    realBalance, committed, free, paidIncome, paidExpense, pendingIncome, pendingExpense,
    pendingIncomeCount: count(tx => tx.type === 'income' && tx.status === 'pending'),
    pendingExpenseCount: count(tx => tx.type === 'expense' && tx.status === 'pending')
  };
}

const MONTH_NAMES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const monthNameOfKey = (key) => MONTH_NAMES[Number(String(key).slice(5, 7)) - 1] || '';
const previousMonthKey = (key) => getMonthKeyFromDate(new Date(Number(key.slice(0, 4)), Number(key.slice(5, 7)) - 2, 1));

// Fotografia do mês escolhido, como uma conta de papel:
//   Dinheiro hoje (tudo o que já entrou menos tudo o que já saiu, de qualquer mês)
//   +/- o que ainda está em aberto ANTES do mês (atrasados; nos meses futuros, também os meses do meio)
//   + o que falta receber no mês - o que falta pagar no mês
//   = sobra (ou falta) no fim do mês.
// Mês que já passou: só o resultado dele (recebido - pago naquele mês).
function buildMonthPicture(monthKey, transactions = State.transactions) {
  const keyOf = (t) => (isDateInput(effectiveDate(t)) ? effectiveDate(t).slice(0, 7) : '');
  const todayKey = todayInput().slice(0, 7);
  const total = (list) => round2(list.reduce((s, t) => s + t.amount, 0));
  const pick = (list, type, status) => list.filter(t => t.type === type && t.status === status);
  const inMonth = transactions.filter(t => keyOf(t) === monthKey);
  const before = transactions.filter(t => t.status === 'pending' && keyOf(t) && keyOf(t) < monthKey);
  const cash = cashTotals(transactions);
  const p = {
    monthKey,
    mode: monthKey < todayKey ? 'past' : (monthKey === todayKey ? 'current' : 'future'),
    cash: cash.balance,
    cashIncome: cash.income,
    cashExpense: cash.expense,
    paidIncome: total(pick(inMonth, 'income', 'paid')),
    paidExpense: total(pick(inMonth, 'expense', 'paid')),
    pendingIncome: total(pick(inMonth, 'income', 'pending')),
    pendingExpense: total(pick(inMonth, 'expense', 'pending')),
    pendingIncomeCount: pick(inMonth, 'income', 'pending').length,
    pendingExpenseCount: pick(inMonth, 'expense', 'pending').length,
    beforeIncome: total(pick(before, 'income', 'pending')),
    beforeExpense: total(pick(before, 'expense', 'pending')),
    beforeCount: before.length
  };
  p.monthResult = round2(p.paidIncome - p.paidExpense);
  p.start = round2(p.cash + p.beforeIncome - p.beforeExpense);
  p.end = round2(p.start + p.pendingIncome - p.pendingExpense);
  return p;
}

// "Como está o mês" em forma de conta, igual a uma conta de papel.
function renderMonthEquation(containerId, p, { header = true } = {}) {
  const box = document.getElementById(containerId);
  if (!box || !p) return;
  const itens = (n) => (n === 1 ? '1 item' : `${n} itens`);
  const vai = (n) => (n === 1 ? 'vai' : 'vão');
  const money = (v) => `${v < 0 ? '- ' : ''}${formatMoney(Math.abs(v))}`;
  const mes = monthNameOfKey(p.monthKey);
  const head = header ? '<div class="section-header"><h2 class="section-title">Como está o mês</h2></div>' : '';
  if (p.mode === 'past') {
    const aberto = p.pendingIncomeCount + p.pendingExpenseCount;
    box.innerHTML = `${head}
    <div class="conta-linhas">
      <div class="conta-linha">
        <div class="conta-texto"><strong>Recebido em ${mes}</strong><span>O que entrou neste mês</span></div>
        <b class="text-income">+ ${formatMoney(p.paidIncome)}</b>
      </div>
      <div class="conta-linha">
        <div class="conta-texto"><strong>- Pago em ${mes}</strong><span>O que saiu neste mês</span></div>
        <b class="text-expense">- ${formatMoney(p.paidExpense)}</b>
      </div>
      <div class="conta-linha total">
        <div class="conta-texto"><strong>= Resultado de ${mes}</strong><span>Mês que já passou</span></div>
        <b class="${p.monthResult >= 0 ? 'text-brand' : 'text-expense'}">${money(p.monthResult)}</b>
      </div>
    </div>
    ${aberto ? `<p class="conta-nota">Ficaram em aberto: falta receber ${formatMoney(p.pendingIncome)} e falta pagar ${formatMoney(p.pendingExpense)}. Eles entram como atrasados na conta do mês atual.</p>` : ''}`;
    return;
  }
  const sobra = p.end >= 0;
  const beforeNet = round2(p.beforeIncome - p.beforeExpense);
  const beforeLabel = p.mode === 'current' ? 'Atrasados de meses anteriores' : `Ainda em aberto até ${monthNameOfKey(previousMonthKey(p.monthKey))}`;
  const beforeRow = p.beforeCount ? `
      <div class="conta-linha">
        <div class="conta-texto"><strong>${beforeNet < 0 ? '-' : '+'} ${beforeLabel}</strong><span>Falta receber ${formatMoney(p.beforeIncome)} e falta pagar ${formatMoney(p.beforeExpense)}</span></div>
        <b class="${beforeNet >= 0 ? 'text-income' : 'text-expense'}">${beforeNet < 0 ? '- ' : '+ '}${formatMoney(Math.abs(beforeNet))}</b>
      </div>` : '';
  box.innerHTML = `${head}
    <div class="conta-linhas">
      <div class="conta-linha">
        <div class="conta-texto"><strong>Dinheiro hoje</strong><span>Tudo o que já entrou (${formatMoney(p.cashIncome)}) menos tudo o que já saiu (${formatMoney(p.cashExpense)}), de qualquer mês</span><button type="button" class="conta-acertar" onclick="openBalanceAdjust()">Não bate com o banco? Acertar</button></div>
        <b class="${p.cash >= 0 ? 'text-brand' : 'text-expense'}">${money(p.cash)}</b>
      </div>${beforeRow}
      <button type="button" class="conta-linha" onclick="openPage('control'); switchControlTab('income')">
        <div class="conta-texto"><strong>+ Falta receber em ${mes}</strong><span>${itens(p.pendingIncomeCount)} ainda ${vai(p.pendingIncomeCount)} entrar</span></div>
        <b class="text-income">+ ${formatMoney(p.pendingIncome)}</b>
      </button>
      <button type="button" class="conta-linha" onclick="openPage('control'); switchControlTab('expense')">
        <div class="conta-texto"><strong>- Falta pagar em ${mes}</strong><span>${itens(p.pendingExpenseCount)} ainda ${vai(p.pendingExpenseCount)} sair</span></div>
        <b class="text-expense">- ${formatMoney(p.pendingExpense)}</b>
      </button>
      <div class="conta-linha total">
        <div class="conta-texto"><strong>= ${sobra ? 'Sobra' : 'Falta'} no fim de ${mes}</strong><span>Se tudo for recebido e pago</span></div>
        <b class="${sobra ? 'text-brand' : 'text-expense'}">${money(p.end)}</b>
      </div>
    </div>
    ${sobra ? '' : `<p class="conta-alerta">Hoje vocês têm ${money(p.cash)}. Somando o que falta receber e tirando o que falta pagar até o fim de ${mes}, faltam ${formatMoney(Math.abs(p.end))}.</p>`}`;
}

// "Não bate com o banco? Acertar": a pessoa diz quanto tem de verdade e o app lança a
// diferença como "Ajuste de saldo", já recebido/pago, com a data de hoje.
function balanceAdjustTarget() {
  const raw = document.getElementById('ajuste-amount')?.value || '';
  if (!raw.replace(/\D/g, '')) return null;
  const value = round2(parseMoney(raw));
  return document.getElementById('ajuste-negativo')?.checked ? -value : value;
}

function updateBalanceAdjustPreview() {
  const el = document.getElementById('ajuste-preview');
  if (!el) return;
  const target = balanceAdjustTarget();
  if (target === null) { el.textContent = ''; return; }
  const diff = round2(target - cashBalance());
  if (Math.abs(diff) < 0.005) el.textContent = 'Já está igual. Nada a lançar.';
  else if (diff > 0) el.textContent = `O app vai lançar "Ajuste de saldo": receita de ${formatMoney(diff)}, já recebida, com a data de hoje.`;
  else el.textContent = `O app vai lançar "Ajuste de saldo": despesa de ${formatMoney(-diff)}, já paga, com a data de hoje.`;
}

function openBalanceAdjust() {
  const cash = cashBalance();
  safeSetText('ajuste-info', `O app mostra ${cash < 0 ? '- ' : ''}${formatMoney(Math.abs(cash))}: tudo o que já entrou menos tudo o que já saiu. Quanto vocês têm de verdade hoje? Some o saldo do banco com o dinheiro guardado fora dele que você quer que o app conte.`);
  document.getElementById('ajuste-amount').value = '';
  const neg = document.getElementById('ajuste-negativo');
  if (neg) neg.checked = false;
  updateBalanceAdjustPreview();
  document.getElementById('modal-ajuste')?.classList.add('active');
  syncBodyLock();
  setTimeout(() => document.getElementById('ajuste-amount')?.focus(), 120);
}

function closeBalanceAdjust() { document.getElementById('modal-ajuste')?.classList.remove('active'); syncBodyLock(); }

function confirmBalanceAdjust(e) {
  e?.preventDefault?.();
  const target = balanceAdjustTarget();
  if (target === null) { showToast('Informe quanto vocês têm hoje.', 'error'); return; }
  const diff = round2(target - cashBalance());
  if (Math.abs(diff) < 0.005) { closeBalanceAdjust(); showToast('Já está igual ao banco. Nada foi lançado.', 'info'); return; }
  const account = State.accounts.find(a => !isCard(a)) || State.accounts[0];
  const tx = {
    id: newId(), type: diff > 0 ? 'income' : 'expense', amount: Math.abs(diff), description: 'Ajuste de saldo',
    date: todayInput(), payDate: null, category: 'other', accountId: account?.id || 'checking', paymentMethod: 'pix',
    status: 'paid', recurring: false, recurringId: null, parcela: null, parcelas: null, isRecurringInstance: false
  };
  upsertLocalTransactions([tx]);
  enqueue({ table: 'lancamentos', kind: 'upsert', rows: [txToRow(tx)] });
  closeBalanceAdjust();
  renderAll();
  showToast(`Lancei um Ajuste de saldo de ${formatMoney(Math.abs(diff))}. O Dinheiro hoje agora é ${target < 0 ? '- ' : ''}${formatMoney(Math.abs(target))}.`, 'success', 6000, { title: 'Saldo acertado' });
}

function buildDashboardInsights(transactions, picture = null) {
  const monthHealth = buildMonthlyHealth(transactions);
  const budgetSummary = getBudgetSummary(transactions).filter(item => item.budget > 0);
  const exceeded = budgetSummary.filter(item => item.percent > 100).sort((a, b) => b.percent - a.percent);
  const highUsage = budgetSummary.filter(item => item.percent >= 80 && item.percent <= 100).sort((a, b) => b.percent - a.percent);
  const biggest = getBudgetSummary(transactions).sort((a, b) => b.spent - a.spent)[0];
  const insights = [];
  if (picture && picture.mode !== 'past' && picture.end < 0) insights.push(`Se tudo for pago e recebido, ${monthNameOfKey(picture.monthKey)} fecha faltando ${formatMoney(Math.abs(picture.end))}. Vale segurar novas despesas ou adiar algum pagamento.`);
  if (exceeded[0]) insights.push(`O orçamento de ${exceeded[0].name} estourou: ${exceeded[0].percent.toFixed(0)}% usado, ${formatMoney(exceeded[0].spent)} no mês.`);
  else if (highUsage[0]) insights.push(`${highUsage[0].name} já consumiu ${highUsage[0].percent.toFixed(0)}% do limite mensal.`);
  if (monthHealth.pendingExpense > 0 || monthHealth.pendingIncome > 0) insights.push(`Existem ${formatMoney(monthHealth.pendingExpense)} a pagar e ${formatMoney(monthHealth.pendingIncome)} a receber no período.`);
  if (biggest && biggest.spent > 0) insights.push(`A categoria com maior peso no mês foi ${biggest.name}, com ${formatMoney(biggest.spent)}.`);
  if (!insights.length) insights.push('Sem sinais de risco no período. A movimentação está equilibrada.');
  return insights.slice(0, 4);
}

function buildMonthlyProfitSummary(transactions) {
  const monthly = {};
  transactions.forEach(t => {
    const date = parseLocalDate(effectiveDate(t));
    if (!date) return;
    const key = getMonthKeyFromDate(date);
    if (!monthly[key]) monthly[key] = { key, label: date.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' }), income: 0, expense: 0, profit: 0 };
    if (t.type === 'income') monthly[key].income += Number(t.amount || 0);
    if (t.type === 'expense') monthly[key].expense += Number(t.amount || 0);
    monthly[key].profit = monthly[key].income - monthly[key].expense;
  });
  const months = Object.values(monthly).sort((a, b) => b.key.localeCompare(a.key));
  const totalProfit = months.reduce((sum, item) => sum + item.profit, 0);
  return { months, totalProfit, averageProfit: months.length ? totalProfit / months.length : 0 };
}

function buildRecurringSeries(baseTx, count = RECORRENCIA_MESES) {
  const startDate = parseLocalDate(baseTx?.date) || new Date();
  const startDay = startDate.getDate();
  const recurringId = baseTx.recurringId || `${baseTx.id || newId()}_r`;
  const series = [];
  for (let i = 0; i < count; i += 1) {
    const monthStart = new Date(startDate.getFullYear(), startDate.getMonth() + i, 1);
    const lastDay = new Date(monthStart.getFullYear(), monthStart.getMonth() + 1, 0).getDate();
    const date = new Date(monthStart.getFullYear(), monthStart.getMonth(), Math.min(startDay, lastDay));
    const suffix = `${monthStart.getFullYear()}_${String(monthStart.getMonth() + 1).padStart(2, '0')}`;
    series.push({
      ...baseTx,
      id: i === 0 ? String(baseTx.id || `${recurringId}_${suffix}`) : `${recurringId}_${suffix}`,
      date: toDateInputValue(date),
      payDate: hasSeparatePayDate(baseTx) ? shiftMonths(baseTx.payDate, i) : null,
      recurring: true,
      recurringId,
      parcela: null,
      parcelas: null,
      isRecurringInstance: false
    });
  }
  return series;
}

// ---------------------------------------------------------------------
// Renderização
// ---------------------------------------------------------------------
function scheduleRender() {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(renderAll, 120);
}

function renderAll() {
  updateMonthBars();
  updateDashboard();
  renderTransactions();
  renderControlPage();
  renderCalendar();
  renderGoals();
  renderReports();
  renderSettingsAccounts();
  renderBudgetSettings();
  renderMembers();
  renderCasaPanel();
  renderHistorico();
  renderDataHealthPanel();
  updateAllAvatars();
  updateDueAlerts();
  updateLiveIndicator();
  safeSetText('sidebar-casa-name', State.casa.nome);
  safeSetText('casa-nome', State.casa.nome);
}

function closeAllDropdowns() {
  document.querySelectorAll('[id^="dropdown-"]').forEach(d => d.classList.add('hidden'));
}

function txIconHtml(type, size = 'w-5 h-5') {
  const path = type === 'income'
    ? '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M7 11l5-5m0 0l5 5m-5-5v12"/>'
    : '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M17 13l-5 5m0 0l-5-5m5 5V6"/>';
  return `<div class="tx-icon ${type === 'income' ? 'bg-income/15' : 'bg-expense/15'}"><svg class="${size} ${type === 'income' ? 'text-income' : 'text-expense'}" fill="none" stroke="currentColor" viewBox="0 0 24 24">${path}</svg></div>`;
}

const installmentBadge = (t) => (t?.parcelas
  ? `<span class="parcela-badge${t.parcela === t.parcelas ? ' last' : ''}">${t.parcela}/${t.parcelas}${t.parcela === t.parcelas ? ' · última' : ''}</span>`
  : '');
const RECURRING_BADGE = '<span class="recurring-badge"><svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"/></svg>Rec</span>';

function updateDashboard() {
  updateDashboardPeriodContext();
  let visibleTx = State.dashboardPeriod === 'custom'
    ? filterByDateRange(State.transactions, State.dashboardCustomDate, 'month')
    : filterByPeriod(State.transactions, State.dashboardPeriod);

  const income = visibleTx.filter(t => t.type === 'income').reduce((s, t) => s + t.amount, 0);
  const expense = visibleTx.filter(t => t.type === 'expense').reduce((s, t) => s + t.amount, 0);
  const balance = income - expense;
  safeSetText('dash-balance', formatMoney(balance));
  safeSetText('dash-income', formatMoney(income));
  safeSetText('dash-expense', formatMoney(expense));

  const insightBaseDate = State.dashboardPeriod === 'custom' ? State.dashboardCustomDate : new Date();
  const monthFocusTransactions = getMonthTransactions(insightBaseDate);
  const health = buildMonthlyHealth(monthFocusTransactions);
  safeSetText('health-real-balance', formatMoney(health.realBalance));
  safeSetText('health-committed', formatMoney(health.committed));
  safeSetText('health-free', formatMoney(health.free));
  const picture = buildMonthPicture(getMonthKeyFromDate(parseLocalDate(insightBaseDate) || new Date()));
  renderMonthEquation('conta-mes-dashboard', picture);
  const sav = document.getElementById('dash-savings');
  if (sav) { sav.textContent = formatMoney(health.realBalance); sav.className = `value ${health.realBalance >= 0 ? 'text-brand' : 'text-expense'}`; }
  const bal = document.getElementById('dash-balance');
  if (bal) bal.className = balance >= 0 ? 'text-brand' : 'text-expense';
  safeSetText('health-period-label', getMonthLabel(insightBaseDate));

  const pendingIncome = visibleTx.filter(t => t.type === 'income' && t.status === 'pending').reduce((s, t) => s + t.amount, 0);
  const pendingExpense = visibleTx.filter(t => t.type === 'expense' && t.status === 'pending').reduce((s, t) => s + t.amount, 0);
  const pendingAlerts = document.getElementById('pending-alerts');
  if (pendingAlerts) {
    if (pendingIncome > 0 || pendingExpense > 0) {
      pendingAlerts.classList.remove('hidden');
      safeSetText('dash-pending-income', formatMoney(pendingIncome));
      safeSetText('dash-pending-expense', formatMoney(pendingExpense));
    } else {
      pendingAlerts.classList.add('hidden');
    }
  }

  const insightsEl = document.getElementById('dashboard-insights');
  if (insightsEl) insightsEl.innerHTML = buildDashboardInsights(monthFocusTransactions, picture).map(item => `<div class="insight-item">${escapeHtml(item)}</div>`).join('');

  renderCategories(visibleTx, expense);
  renderRecentTransactions(visibleTx);
  renderNextPending(visibleTx);
}

function renderCategories(transactions, totalExpense) {
  const byCat = {};
  transactions.filter(t => t.type === 'expense').forEach(t => { byCat[t.category] = (byCat[t.category] || 0) + t.amount; });
  const entries = Object.entries(byCat).sort((a, b) => b[1] - a[1]);
  const emptyEl = document.getElementById('dash-categories-empty');
  const listEl = document.getElementById('dash-categories');
  if (!emptyEl || !listEl) return;
  if (!entries.length) { emptyEl.classList.remove('hidden'); listEl.classList.add('hidden'); return; }
  emptyEl.classList.add('hidden');
  listEl.classList.remove('hidden');
  listEl.innerHTML = entries.map(([catId, amount]) => {
    const cat = getCategory(catId);
    const pct = totalExpense > 0 ? (amount / totalExpense * 100).toFixed(1) : 0;
    return `
      <div class="py-3 border-b border-brand/5">
        <div class="flex items-start justify-between gap-3 mb-2">
          <div class="flex items-center gap-2 min-w-0">
            <span class="w-2.5 h-2.5 rounded-full" style="background: ${cat.color}"></span>
            <span class="text-sm text-white">${escapeHtml(cat.name)}</span>
          </div>
          <div class="flex items-center gap-3 flex-shrink-0">
            <span class="text-sm font-semibold text-white">${formatMoney(amount)}</span>
            <span class="text-xs text-[#6b8a99]">${pct}%</span>
          </div>
        </div>
        <div class="h-1.5 rounded-full overflow-hidden" style="background: rgba(19, 42, 60, 0.8)">
          <div class="h-full rounded-full transition-all" style="width: ${pct}%; background: ${cat.color}"></div>
        </div>
      </div>`;
  }).join('');
}

function renderNextPending(transactions) {
  const listEl = document.getElementById('dash-next-list');
  const emptyEl = document.getElementById('dash-next-empty');
  if (!listEl || !emptyEl) return;
  const { invoices, others } = splitInvoices(transactions.filter(t => t.status === 'pending'));
  const entries = [
    ...invoices.map(inv => ({ date: inv.due, inv })),
    ...others.map(t => ({ date: effectiveDate(t), t }))
  ].sort((a, b) => a.date.localeCompare(b.date)).slice(0, 6);
  if (!entries.length) { emptyEl.classList.remove('hidden'); listEl.classList.add('hidden'); return; }
  emptyEl.classList.add('hidden');
  listEl.classList.remove('hidden');
  const today = todayInput();
  listEl.innerHTML = entries.map(({ inv, t }) => {
    if (inv) return invoiceRowHtml(inv, { compact: true });
    const income = t.type === 'income';
    const late = effectiveDate(t) < today;
    return `
      <div class="tx-item" onclick="editTransaction('${escapeJsString(t.id)}')">
        ${txIconHtml(t.type)}
        <div class="tx-content">
          <p class="tx-title">${escapeHtml(t.description)}${installmentBadge(t)}</p>
          <p class="tx-sub">${late ? '<span class="text-expense font-semibold">atrasado · </span>' : ''}${formatDate(effectiveDate(t))}${dueSuffix(t)}${partialSuffix(t)}</p>
        </div>
        <div class="flex items-center gap-2 flex-shrink-0">
          <span class="text-sm font-semibold ${income ? 'text-income' : 'text-expense'}">${income ? '+' : '-'}${formatMoney(t.amount)}</span>
          <button onclick="event.stopPropagation(); toggleTransactionStatus('${escapeJsString(t.id)}')" class="toggle-status-btn pending">${income ? 'Receber' : 'Pagar'}</button>
        </div>
      </div>`;
  }).join('');
}

function renderRecentTransactions(transactions) {
  const visible = sortTransactionsByDateDesc(transactions).slice(0, 5);
  const emptyEl = document.getElementById('dash-tx-empty');
  const listEl = document.getElementById('dash-tx-list');
  if (!emptyEl || !listEl) return;
  if (!visible.length) { emptyEl.classList.remove('hidden'); listEl.classList.add('hidden'); return; }
  emptyEl.classList.add('hidden');
  listEl.classList.remove('hidden');
  listEl.innerHTML = visible.map(t => {
    const cat = getCategory(t.category);
    const account = getAccount(t.accountId);
    return `
      <div class="tx-item" onclick="editTransaction('${escapeJsString(t.id)}')">
        ${txIconHtml(t.type)}
        <div class="tx-content">
          <p class="tx-title">${escapeHtml(t.description)} ${t.status === 'pending' ? '<span style="color:#ff8a50;font-size:9px;margin-left:4px;">Pendente</span>' : ''}${t.parcelas ? installmentBadge(t) : (t.recurring ? RECURRING_BADGE : '')}</p>
          <p class="tx-sub">${escapeHtml(cat.name)} - ${escapeHtml(account.name)}${authorSuffix(t)}</p>
        </div>
        <div class="tx-right">
          <p class="tx-amount ${t.type === 'income' ? 'text-income' : 'text-expense'}">${t.type === 'income' ? '+' : '-'}${formatMoney(t.amount)}</p>
        </div>
      </div>`;
  }).join('');
}

function renderControlPage() {
  const periodFiltered = sortTransactionsByDateDesc(
    State.controlPeriod === 'custom'
      ? filterByDateRange(State.transactions, State.controlCustomDate, 'month')
      : filterByPeriod(State.transactions, State.controlPeriod)
  );
  const incomes = periodFiltered.filter(t => t.type === 'income');
  const expenses = periodFiltered.filter(t => t.type === 'expense');
  const sum = (list) => list.reduce((s, t) => s + t.amount, 0);
  safeSetText('control-pending-income', formatMoney(sum(incomes)));
  safeSetText('control-pending-expense', formatMoney(sum(expenses)));
  safeSetText('control-received', formatMoney(sum(incomes.filter(t => t.status === 'paid'))));
  safeSetText('control-income-pending', formatMoney(sum(incomes.filter(t => t.status === 'pending'))));
  safeSetText('control-paid', formatMoney(sum(expenses.filter(t => t.status === 'paid'))));
  safeSetText('control-expense-pending', formatMoney(sum(expenses.filter(t => t.status === 'pending'))));
  renderControlList('income', incomes);
  renderControlList('expense', expenses);
}

function renderControlList(type, transactions) {
  const emptyEl = document.getElementById(`control-${type}-empty`);
  const listEl = document.getElementById(`control-${type}-list`);
  if (!emptyEl || !listEl) return;
  let filtered = transactions;
  if (State.controlFilter === 'pending') filtered = transactions.filter(t => t.status === 'pending');
  else if (State.controlFilter === 'paid') filtered = transactions.filter(t => t.status === 'paid');
  safeSetText(`control-${type}-count`, String(filtered.length));
  safeSetText(`control-${type}-tab-count`, String(filtered.length));
  if (!filtered.length) { emptyEl.classList.remove('hidden'); listEl.classList.add('hidden'); return; }
  emptyEl.classList.add('hidden');
  listEl.classList.remove('hidden');
  const { invoices, others } = type === 'expense' ? splitInvoices(filtered) : { invoices: [], others: filtered };
  listEl.innerHTML = invoices.map(inv => invoiceRowHtml(inv)).join('') + others.map(t => {
    const account = getAccount(t.accountId);
    const isPending = t.status === 'pending';
    const statusText = type === 'income' ? (isPending ? 'A Receber' : 'Recebido') : (isPending ? 'A Pagar' : 'Pago');
    return `
      <div class="tx-item" onclick="editTransaction('${escapeJsString(t.id)}')">
        ${txIconHtml(type)}
        <div class="tx-content">
          <p class="tx-title">${escapeHtml(t.description)} ${t.parcelas ? installmentBadge(t) : (t.recurring ? RECURRING_BADGE : '')}</p>
          <p class="tx-sub">${formatDate(effectiveDate(t))} - ${escapeHtml(account.name)}${dueSuffix(t)}${partialSuffix(t)}${authorSuffix(t)}</p>
        </div>
        <div class="flex items-center gap-2 flex-shrink-0">
          <span class="text-sm font-semibold ${type === 'income' ? 'text-income' : 'text-expense'}">${type === 'income' ? '+' : '-'}${formatMoney(t.amount)}</span>
          <button onclick="event.stopPropagation(); toggleTransactionStatus('${escapeJsString(t.id)}')" class="toggle-status-btn ${isPending ? 'pending' : 'paid'}">${statusText}</button>
        </div>
      </div>`;
  }).join('');
}

function updateTransactionTypeTabs(monthTransactions = []) {
  if (!['all', 'income', 'expense'].includes(currentFilter.type)) currentFilter.type = 'all';
  document.querySelectorAll('[data-tx-type-tab]').forEach(btn => btn.classList.toggle('active', btn.dataset.txTypeTab === currentFilter.type));
  safeSetText('tx-all-tab-count', String(monthTransactions.length));
  safeSetText('tx-income-tab-count', String(monthTransactions.filter(t => t.type === 'income').length));
  safeSetText('tx-expense-tab-count', String(monthTransactions.filter(t => t.type === 'expense').length));
}

function renderTransactions() {
  updateTxPeriodContext();
  let visible = filterByDateRange(State.transactions, State.txCustomDate, 'month');
  updateTransactionTypeTabs(visible);
  if (currentFilter.type !== 'all') visible = visible.filter(t => t.type === currentFilter.type);
  visible = sortTransactionsByDateDesc(visible);
  const listEl = document.getElementById('tx-list');
  const emptyEl = document.getElementById('tx-list-empty');
  if (!listEl || !emptyEl) return;
  safeSetText('tx-count-label', `${visible.length} ${visible.length === 1 ? 'transação' : 'transações'}`);
  if (!visible.length) { listEl.classList.add('hidden'); emptyEl.classList.remove('hidden'); return; }
  listEl.classList.remove('hidden');
  emptyEl.classList.add('hidden');
  listEl.innerHTML = visible.map(t => {
    const cat = getCategory(t.category);
    const account = getAccount(t.accountId);
    return `
      <div class="tx-item">
        ${txIconHtml(t.type)}
        <div class="tx-content">
          <p class="tx-title">${escapeHtml(t.description)} ${t.status === 'pending' ? '<span style="color:#ff8a50;font-size:9px;margin-left:4px;">Pendente</span>' : ''}${t.parcelas ? installmentBadge(t) : (t.recurring ? RECURRING_BADGE : '')}</p>
          <p class="tx-sub">${escapeHtml(cat.name)} - ${formatDate(effectiveDate(t))} - ${escapeHtml(account.name)}${dueSuffix(t)}${partialSuffix(t)}${authorSuffix(t)}</p>
        </div>
        <div class="flex items-center gap-2 flex-shrink-0">
          <span class="tx-amount ${t.type === 'income' ? 'text-income' : 'text-expense'}">${t.type === 'income' ? '+' : '-'}${formatMoney(t.amount)}</span>
          <button onclick="editTransaction('${escapeJsString(t.id)}')" class="w-8 h-8 rounded-lg bg-brand/10 flex items-center justify-center text-brand hover:bg-brand/20 transition-colors" aria-label="Editar">
            <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"/></svg>
          </button>
        </div>
      </div>`;
  }).join('');
}

// Metas
function normalizeGoalDeadline(value) {
  if (!value) return '';
  const match = String(value).trim().match(/^(\d{4})-(\d{2})/);
  return match ? `${match[1]}-${match[2]}` : '';
}

function parseGoalDeadline(value) {
  const normalized = normalizeGoalDeadline(value);
  if (!normalized) return null;
  const [year, month] = normalized.split('-').map(Number);
  const date = new Date(year, month, 0);
  return Number.isNaN(date.getTime()) ? null : date;
}

function getGoalDeadlineLabel(value) {
  const date = parseGoalDeadline(value);
  return date ? date.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' }) : 'Sem prazo';
}

function getGoalMonthsRemaining(value) {
  const deadline = parseGoalDeadline(value);
  if (!deadline) return null;
  const today = new Date();
  return ((deadline.getFullYear() - today.getFullYear()) * 12) + (deadline.getMonth() - today.getMonth()) + 1;
}

function getGoalProgress(goal) {
  const target = Math.max(0, Number(goal?.target) || 0);
  const current = Math.max(0, Number(goal?.current) || 0);
  const pct = target > 0 ? Math.min(100, Math.round((current / target) * 100)) : 0;
  const remaining = Math.max(0, target - current);
  const monthsRemaining = getGoalMonthsRemaining(goal?.deadline);
  const monthlyRequired = monthsRemaining && monthsRemaining > 0 ? remaining / monthsRemaining : 0;
  const archived = Boolean(goal?.archived);
  let status = { label: 'Em andamento', className: '', rank: 3, detail: 'Meta sem prazo definido.' };
  if (archived) status = { label: 'Arquivada', className: 'archived', rank: 6, detail: 'Meta guardada no histórico.' };
  else if (target > 0 && current >= target) status = { label: 'Concluída', className: 'complete', rank: 5, detail: 'Objetivo alcançado.' };
  else if (monthsRemaining !== null && monthsRemaining <= 0) status = { label: 'Atrasada', className: 'overdue', rank: 0, detail: 'Prazo vencido. Reajuste o prazo ou faça um novo aporte.' };
  else if (pct >= 80) status = { label: 'Quase lá', className: 'warning', rank: 2, detail: 'Meta perto de ser concluída.' };
  else if (monthsRemaining !== null && monthsRemaining <= 1) status = { label: 'Prioridade', className: 'warning', rank: 1, detail: 'Prazo muito próximo.' };
  else if (monthsRemaining !== null) status = { label: 'No prazo', className: '', rank: 3, detail: `${monthsRemaining} ${monthsRemaining === 1 ? 'mês restante' : 'meses restantes'}.` };
  return { target, current, pct, remaining, completed: target > 0 && current >= target, archived, monthsRemaining, monthlyRequired, status };
}

function updateGoalsSummary(goals = State.goals) {
  if (!['all', 'active', 'completed', 'archived'].includes(activeGoalsTab)) activeGoalsTab = 'all';
  const summary = goals.reduce((acc, goal) => {
    const progress = getGoalProgress(goal);
    if (progress.archived) { acc.archived += 1; return acc; }
    acc.current += progress.current;
    acc.target += progress.target;
    acc.remaining += progress.remaining;
    if (!progress.completed) acc.monthlyNeeded += progress.monthlyRequired;
    if (progress.completed) acc.completed += 1;
    return acc;
  }, { current: 0, target: 0, remaining: 0, completed: 0, archived: 0, monthlyNeeded: 0 });
  const visibleGoals = goals.filter(goal => !getGoalProgress(goal).archived);
  const activeCount = visibleGoals.filter(goal => !getGoalProgress(goal).completed).length;
  safeSetText('goals-total-current', formatMoney(summary.current));
  safeSetText('goals-total-target', formatMoney(summary.target));
  safeSetText('goals-total-remaining', formatMoney(summary.remaining));
  safeSetText('goals-completed-count', `${summary.completed}/${visibleGoals.length}`);
  safeSetText('goals-monthly-needed', formatMoney(summary.monthlyNeeded));
  safeSetText('goals-archived-count', String(summary.archived));
  safeSetText('goal-all-tab-count', String(visibleGoals.length));
  safeSetText('goal-active-tab-count', String(activeCount));
  safeSetText('goal-completed-tab-count', String(summary.completed));
  safeSetText('goal-archived-tab-count', String(summary.archived));
  document.querySelectorAll('[data-goal-tab]').forEach(btn => btn.classList.toggle('active', btn.dataset.goalTab === activeGoalsTab));
}

function switchGoalsTab(tab = 'all') {
  activeGoalsTab = ['all', 'active', 'completed', 'archived'].includes(tab) ? tab : 'all';
  renderGoals();
}

function sortGoalsForDisplay(goals = []) {
  return [...goals].sort((a, b) => {
    const ap = getGoalProgress(a);
    const bp = getGoalProgress(b);
    if (ap.status.rank !== bp.status.rank) return ap.status.rank - bp.status.rank;
    const aDeadline = parseGoalDeadline(a.deadline)?.getTime() || Number.MAX_SAFE_INTEGER;
    const bDeadline = parseGoalDeadline(b.deadline)?.getTime() || Number.MAX_SAFE_INTEGER;
    if (aDeadline !== bDeadline) return aDeadline - bDeadline;
    return bp.pct - ap.pct;
  });
}

function renderGoals() {
  const emptyEl = document.getElementById('goals-empty');
  const listEl = document.getElementById('goals-list');
  if (!emptyEl || !listEl) return;
  const goals = Array.isArray(State.goals) ? State.goals : [];
  updateGoalsSummary(goals);
  const filteredGoals = sortGoalsForDisplay(goals.filter(goal => {
    const progress = getGoalProgress(goal);
    if (activeGoalsTab === 'archived') return progress.archived;
    if (activeGoalsTab === 'active') return !progress.archived && !progress.completed;
    if (activeGoalsTab === 'completed') return !progress.archived && progress.completed;
    return !progress.archived;
  }));
  if (!goals.length) {
    emptyEl.innerHTML = `<strong>Nenhuma meta cadastrada</strong><p class="text-sm">Crie uma meta para acompanhar quanto falta guardar.</p><button class="mt-4 px-6 py-2.5 bg-brand text-white font-semibold rounded-xl hover:bg-brand-light transition-colors" onclick="openModalGoal()">Criar Meta</button>`;
    emptyEl.classList.remove('hidden'); listEl.classList.add('hidden'); return;
  }
  if (!filteredGoals.length) {
    emptyEl.innerHTML = `<strong>Nenhuma meta nesta visão</strong><p class="text-sm">Altere o filtro para visualizar suas outras metas.</p><button class="mt-4 px-6 py-2.5 bg-brand/15 text-brand font-semibold rounded-xl hover:bg-brand/25 transition-colors" onclick="switchGoalsTab('all')">Ver Todas</button>`;
    emptyEl.classList.remove('hidden'); listEl.classList.add('hidden'); return;
  }
  emptyEl.classList.add('hidden');
  listEl.classList.remove('hidden');
  listEl.innerHTML = filteredGoals.map(g => {
    const progress = getGoalProgress(g);
    const contributions = Array.isArray(g.contributions) ? g.contributions : [];
    const recent = contributions.slice().sort((a, b) => (parseLocalDate(b.date)?.getTime() || 0) - (parseLocalDate(a.date)?.getTime() || 0)).slice(0, 3);
    const historyHtml = recent.length
      ? `<div class="goal-history"><div class="goal-history-title">Últimos aportes</div>${recent.map(item => `<div class="goal-history-row"><span>${formatDate(item.date)}${item.by ? ` · ${escapeHtml(memberName(item.by))}` : ''}</span><span>${formatMoney(Number(item.amount) || 0)}</span></div>`).join('')}</div>`
      : '';
    const id = escapeJsString(g.id);
    const primaryAction = progress.archived
      ? `<button onclick="restoreGoal('${id}')" class="goal-add-btn">Restaurar Meta</button>`
      : progress.completed
        ? `<button onclick="archiveGoal('${id}')" class="goal-add-btn">Arquivar Meta</button>`
        : `<button onclick="openModalGoalAdd('${id}')" class="goal-add-btn">Adicionar Valor</button>`;
    const monthlyGoalText = progress.archived || progress.completed ? formatMoney(0) : progress.monthsRemaining && progress.monthsRemaining > 0 ? formatMoney(progress.monthlyRequired) : 'Sem prazo';
    const archiveOrDeleteButton = progress.archived
      ? `<button onclick="deleteGoalPermanently('${id}')" class="goal-icon-btn danger" title="Excluir definitivamente" aria-label="Excluir definitivamente"><svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6M9 7h6m2 0H7m3 0V5a2 2 0 012-2h0a2 2 0 012 2v2"/></svg></button>`
      : `<button onclick="archiveGoal('${id}')" class="goal-icon-btn warn" title="Arquivar meta" aria-label="Arquivar meta"><svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 8l4 4 4-4m-8 8h14a2 2 0 002-2V7a2 2 0 00-2-2h-4l-2-2H7a2 2 0 00-2 2v11z"/></svg></button>`;
    return `
      <div class="card goal-card">
        <div class="goal-card-head">
          <h3 class="goal-title">${escapeHtml(g.title)}</h3>
          <span class="goal-status ${progress.status.className}">${progress.status.label}</span>
        </div>
        <div class="goal-meta-row">
          <span class="goal-chip">${escapeHtml(getGoalCategoryLabel(g.category))}</span>
          <span class="goal-chip">${escapeHtml(getGoalDeadlineLabel(g.deadline))}</span>
          <span class="goal-chip">${progress.pct}% concluído</span>
        </div>
        <div class="goal-progress-track"><div class="goal-progress-bar ${progress.status.className}" style="width: ${progress.pct}%"></div></div>
        <div class="goal-money-row">
          <div class="goal-money-item"><span class="goal-money-label">Atual</span><strong class="goal-money-value">${formatMoney(progress.current)}</strong></div>
          <div class="goal-money-item"><span class="goal-money-label">Meta</span><strong class="goal-money-value text-brand">${formatMoney(progress.target)}</strong></div>
          <div class="goal-money-item"><span class="goal-money-label">Falta</span><strong class="goal-money-value text-warning">${formatMoney(progress.remaining)}</strong></div>
          <div class="goal-money-item"><span class="goal-money-label">Por mês</span><strong class="goal-money-value text-brand">${monthlyGoalText}</strong></div>
        </div>
        <p class="goal-plan-note">${escapeHtml(progress.status.detail)}${!progress.archived && !progress.completed && progress.monthsRemaining ? ` Sugestão: guardar ${formatMoney(progress.monthlyRequired)} por mês.` : ''}</p>
        ${historyHtml}
        <div class="goal-action-row">
          ${primaryAction}
          <button onclick="editGoal('${id}')" class="goal-icon-btn" title="Editar meta" aria-label="Editar meta"><svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"/></svg></button>
          ${archiveOrDeleteButton}
        </div>
      </div>`;
  }).join('');
}

// Relatórios
function renderReports() {
  updateReportPeriodContext();
  const monthTx = filterByDateRange(State.transactions, State.reportCustomDate, 'month');
  const income = monthTx.filter(t => t.type === 'income').reduce((s, t) => s + t.amount, 0);
  const expense = monthTx.filter(t => t.type === 'expense').reduce((s, t) => s + t.amount, 0);
  safeSetText('report-total-income', formatMoney(income));
  safeSetText('report-total-expense', formatMoney(expense));
  safeSetText('report-balance', formatMoney(income - expense));
  renderMonthEquation('conta-mes-report', buildMonthPicture(getMonthKeyFromDate(parseLocalDate(State.reportCustomDate) || new Date())), { header: false });

  const profitSummary = buildMonthlyProfitSummary(State.transactions);
  const selectedKey = getMonthKeyFromDate(State.reportCustomDate);
  safeSetText('report-month-profit', formatMoney(profitSummary.months.find(item => item.key === selectedKey)?.profit || 0));
  safeSetText('report-total-profit', formatMoney(profitSummary.totalProfit));
  safeSetText('report-average-profit', formatMoney(profitSummary.averageProfit));

  const profitList = document.getElementById('report-monthly-profit-list');
  if (profitList) {
    if (profitSummary.months.length) {
      const maxAbs = Math.max(...profitSummary.months.map(item => Math.abs(item.profit)), 1);
      profitList.innerHTML = profitSummary.months.slice(0, 12).map(item => `
        <div class="report-bar-container">
          <div class="report-bar-header">
            <span class="text-white font-medium">${escapeHtml(item.label)}</span>
            <span class="${item.profit >= 0 ? 'text-brand' : 'text-expense'} text-right font-semibold">${formatMoney(item.profit)}</span>
          </div>
          <div class="report-bar-bg"><div class="report-bar-fill" style="width: ${Math.max(4, Math.abs(item.profit) / maxAbs * 100)}%; background-color: ${item.profit >= 0 ? '#00b4a0' : '#ff5252'}"></div></div>
          <div class="flex justify-between text-[10px] text-[#6b8a99] mt-1"><span>Receitas: ${formatMoney(item.income)}</span><span>Despesas: ${formatMoney(item.expense)}</span></div>
        </div>`).join('');
    } else {
      profitList.innerHTML = '<p class="text-center text-sm text-[#6b8a99]">Sem meses com movimentação para calcular rendimento.</p>';
    }
  }

  const breakdown = (containerId, type, total, emptyText) => {
    const container = document.getElementById(containerId);
    if (!container) return;
    const byCat = {};
    monthTx.filter(t => t.type === type).forEach(t => { byCat[t.category] = (byCat[t.category] || 0) + t.amount; });
    const entries = Object.entries(byCat).sort((a, b) => b[1] - a[1]);
    if (!entries.length) { container.innerHTML = `<p class="text-center text-sm text-[#6b8a99]">${emptyText}</p>`; return; }
    container.innerHTML = entries.map(([catId, amount]) => {
      const cat = getCategory(catId);
      const pct = total > 0 ? (amount / total * 100) : 0;
      return `
        <div class="report-bar-container">
          <div class="report-bar-header">
            <span class="text-white font-medium">${escapeHtml(cat.name)}</span>
            <span class="text-[#6b8a99] text-right">${formatMoney(amount)} (${pct.toFixed(1)}%)</span>
          </div>
          <div class="report-bar-bg"><div class="report-bar-fill" style="width: ${pct}%; background-color: ${cat.color}"></div></div>
        </div>`;
    }).join('');
  };
  breakdown('report-expenses-breakdown', 'expense', expense, 'Sem dados de despesas');
  breakdown('report-income-breakdown', 'income', income, 'Sem dados de receitas');
  renderFluxo();

  const budgetContainer = document.getElementById('report-budget-breakdown');
  if (budgetContainer) {
    const budgetSummary = getBudgetSummary(monthTx).filter(item => item.budget > 0);
    budgetContainer.innerHTML = budgetSummary.length
      ? budgetSummary.map(item => `
        <div class="report-bar-container">
          <div class="report-bar-header">
            <span class="text-white font-medium">${escapeHtml(item.name)}</span>
            <span class="text-[#6b8a99] text-right">${formatMoney(item.spent)} de ${formatMoney(item.budget)} (${item.percent.toFixed(0)}%)</span>
          </div>
          <div class="report-bar-bg"><div class="report-bar-fill" style="width: ${Math.min(item.percent, 100)}%; background-color: ${item.percent > 100 ? '#ff5252' : item.percent >= 80 ? '#ffb300' : '#00b4a0'}"></div></div>
        </div>`).join('')
      : '<p class="text-center text-sm text-[#6b8a99]">Defina limites de orçamento em Configurações, aba Contas.</p>';
  }
}

// Fluxo por data: cada dia com movimento, com o que entra, o que sai e o que
// sobra (ou falta) para a próxima data. O que falta num dia vira "acumulado"
// e é abatido na próxima data em que entra dinheiro.
let fluxoCarry = (() => { try { return localStorage.getItem('gplan2:fluxo_carry') !== '0'; } catch (_) { return true; } })();
let fluxoOpenDate = null;

// No fluxo por data, tudo entra pela PRIMEIRA data do lançamento: a despesa no dia
// do vencimento e a receita no dia previsto, mesmo que o pagamento ou o recebimento
// estejam marcados para depois (decisão do dono, 13/11/2026).
const fluxoDate = (t) => (t.date || '');

// Cada lançamento conta no mês em que é pago/recebido (igual ao Painel, Transações e
// Resumo) e fica no dia do VENCIMENTO. Vencidos em meses anteriores: linha "Antes".
// Pago antes de vencer (vencimento no mês seguinte): fica no dia do pagamento.
function buildDailyFlow(counted, opening = 0, preview = [], monthKey = '') {
  const byDate = new Map();
  const slot = (key) => { if (!byDate.has(key)) byDate.set(key, { items: [], preview: [] }); return byDate.get(key); };
  counted.forEach(t => {
    let key = isDateInput(fluxoDate(t)) ? fluxoDate(t) : effectiveDate(t);
    if (!isDateInput(key)) return;
    if (monthKey && key.slice(0, 7) !== monthKey) key = effectiveDate(t); // venceu em outro mês: fica no dia do pagamento
    slot(key).items.push(t);
  });
  preview.forEach(t => { if (isDateInput(t.date)) slot(t.date).preview.push(t); });
  let running = round2(opening);
  const sum = (list, type) => round2(list.filter(t => t.type === type).reduce((s, t) => s + t.amount, 0));
  return [...byDate.keys()].sort().map(key => {
    const { items: raw, preview: rawPreview } = byDate.get(key);
    const items = sortTransactionsByDateAsc(raw);
    const later = sortTransactionsByDateAsc(rawPreview);
    const income = sum(items, 'income');
    const expense = sum(items, 'expense');
    const before = running;
    running = round2(before + income - expense);
    return {
      key, items, later, income, expense, before, after: running,
      laterIncome: sum(later, 'income'), laterExpense: sum(later, 'expense'),
      pending: items.filter(t => t.status === 'pending').length
    };
  });
}

function toggleFluxoCarry() {
  fluxoCarry = !fluxoCarry;
  try { localStorage.setItem('gplan2:fluxo_carry', fluxoCarry ? '1' : '0'); } catch (_) { /* ok */ }
  renderReports();
}

function toggleFluxoDate(key) {
  fluxoOpenDate = fluxoOpenDate === key ? null : key;
  renderReports();
}

function renderFluxo() {
  const box = document.getElementById('report-fluxo');
  if (!box) return;
  const monthKey = getMonthKeyFromDate(State.reportCustomDate);
  const monthOf = (t) => (isDateInput(effectiveDate(t)) ? effectiveDate(t).slice(0, 7) : '');
  const counted = State.transactions.filter(t => monthOf(t) === monthKey);
  const preview = []; // pedido do dono (26/11): sem itens em cinza do mês seguinte
  const opening = fluxoCarry
    ? round2(State.transactions.filter(t => monthOf(t) && monthOf(t) < monthKey).reduce((s, t) => s + (t.type === 'income' ? t.amount : -t.amount), 0))
    : 0;
  const rows = buildDailyFlow(counted, opening, preview, monthKey);
  const carryBtn = document.getElementById('fluxo-carry-btn');
  if (carryBtn) carryBtn.textContent = fluxoCarry ? 'Começar o mês do zero' : 'Trazer saldo dos meses anteriores';
  if (!rows.length) { box.innerHTML = '<p class="text-center text-sm text-[#6b8a99]">Sem lançamentos neste mês.</p>'; return; }
  const weekday = (key) => (parseLocalDate(key)?.toLocaleDateString('pt-BR', { weekday: 'short' }) || '').replace('.', '');
  const shortMonth = (t) => (parseLocalDate(effectiveDate(t))?.toLocaleDateString('pt-BR', { month: 'short' }) || '').replace('.', '');
  const money = (v) => `${v < 0 ? '- ' : ''}${formatMoney(Math.abs(v))}`;
  const openingHtml = fluxoCarry
    ? `<div class="fluxo-opening"><span>Vem dos meses anteriores</span><strong class="${opening >= 0 ? 'text-brand' : 'text-expense'}">${money(opening)}</strong></div>`
    : '';
  const itemHtml = (t, later) => `<div class="fluxo-item${later ? ' later' : ''}"><span class="fluxo-item-desc">${escapeHtml(t.description)}${t.parcelas ? ` ${t.parcela}/${t.parcelas}` : ''}${t.status === 'pending' && !later ? ' <em>pendente</em>' : ''}${later ? ` <em>conta em ${escapeHtml(shortMonth(t))} (${t.type === 'income' ? 'recebe' : 'paga'} ${formatDayMonth(t.payDate)})</em>` : (hasSeparatePayDate(t) ? ` <em>vence ${formatDayMonth(t.date)} · ${t.type === 'income' ? 'recebe' : 'paga'} ${formatDayMonth(t.payDate)}</em>` : '')}</span><span class="${t.type === 'income' ? 'text-income' : 'text-expense'}">${t.type === 'income' ? '+' : '-'}${formatMoney(t.amount)}</span></div>`;
  const last = rows[rows.length - 1];
  box.innerHTML = openingHtml + rows.map(r => {
    const open = fluxoOpenDate === r.key;
    const isBefore = r.key.endsWith('-00');
    const laterMonth = r.later.length ? shortMonth(r.later[0]) : '';
    const carryIn = r.before > 0 ? `<span class="fluxo-carry text-brand">+ sobra anterior ${formatMoney(r.before)}</span>` : '';
    const carryOut = r.before < 0 ? `<span class="fluxo-carry text-expense">+ acumulado ${formatMoney(-r.before)}</span>` : '';
    const laterIn = r.laterIncome ? `<span class="fluxo-carry fluxo-later">${formatMoney(r.laterIncome)} conta em ${escapeHtml(laterMonth)}</span>` : '';
    const laterOut = r.laterExpense ? `<span class="fluxo-carry fluxo-later">${formatMoney(r.laterExpense)} conta em ${escapeHtml(laterMonth)}</span>` : '';
    const saldoNote = r.after < 0
      ? '<span class="fluxo-carry text-expense">falta: vai para a próxima data</span>'
      : (r.before < 0 ? '<span class="fluxo-carry text-brand">acumulado quitado</span>' : '');
    const items = open
      ? `<div class="fluxo-items">${r.items.map(t => itemHtml(t, false)).join('')}${r.later.map(t => itemHtml(t, true)).join('')}</div>`
      : '';
    const dateCell = isBefore
      ? '<div class="fluxo-date"><strong class="fluxo-before">Antes</strong><span>vencidos</span></div>'
      : `<div class="fluxo-date"><strong>${r.key.slice(8, 10)}</strong><span>${escapeHtml(weekday(r.key))}</span>${r.pending ? `<em>${r.pending} pend.</em>` : ''}</div>`;
    return `
      <div class="fluxo-row${open ? ' open' : ''}" data-fluxo-date="${r.key}">
        <button type="button" class="fluxo-head" onclick="toggleFluxoDate('${r.key}')" aria-expanded="${open}">
          ${dateCell}
          <div class="fluxo-cols">
            <div class="fluxo-col"><span class="fluxo-lbl">Entradas</span><span class="fluxo-val text-income">${formatMoney(r.income)}</span>${carryIn}${laterIn}</div>
            <div class="fluxo-col"><span class="fluxo-lbl">Saídas</span><span class="fluxo-val text-expense">${formatMoney(r.expense)}</span>${carryOut}${laterOut}</div>
            <div class="fluxo-col"><span class="fluxo-lbl">Saldo</span><span class="fluxo-val ${r.after >= 0 ? 'text-brand' : 'text-expense'}">${money(r.after)}</span>${saldoNote}</div>
          </div>
        </button>
        ${items}
      </div>`;
  }).join('') + `<div class="fluxo-total"><span>Fim do mês</span><strong class="${last.after >= 0 ? 'text-brand' : 'text-expense'}">${last.after >= 0 ? 'sobra ' : 'falta '}${formatMoney(Math.abs(last.after))}</strong></div>`;
}

// Calendário
function renderCalendar() {
  const monthNames = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];
  safeSetText('cal-month-year', `${monthNames[calDate.getMonth()]} ${calDate.getFullYear()}`);
  const grid = document.getElementById('cal-grid');
  if (!grid) return;
  const firstDay = new Date(calDate.getFullYear(), calDate.getMonth(), 1);
  const lastDay = new Date(calDate.getFullYear(), calDate.getMonth() + 1, 0);
  const startPadding = firstDay.getDay();
  const prevMonth = new Date(calDate.getFullYear(), calDate.getMonth(), 0);
  let html = '';
  for (let i = startPadding - 1; i >= 0; i -= 1) html += `<div class="calendar-day muted">${prevMonth.getDate() - i}</div>`;
  const monthTx = filterByDateRange(State.transactions, calDate, 'month');
  const todayStr = todayInput();
  for (let d = 1; d <= lastDay.getDate(); d += 1) {
    const dateStr = `${calDate.getFullYear()}-${String(calDate.getMonth() + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const dayTx = monthTx.filter(t => effectiveDate(t) === dateStr);
    const dayIncome = dayTx.some(t => t.type === 'income');
    const dayExpense = dayTx.some(t => t.type === 'expense');
    let dayClass = 'calendar-day';
    if (State.calendarSelectedDate === dateStr) dayClass += ' selected';
    else if (dateStr === todayStr) dayClass += ' today';
    html += `
      <button type="button" class="${dayClass}" onclick="selectCalendarDay('${dateStr}')" aria-label="Ver lançamentos de ${String(d).padStart(2, '0')}/${String(calDate.getMonth() + 1).padStart(2, '0')}/${calDate.getFullYear()}">
        <span>${d}</span>
        ${dayTx.length ? `<div class="calendar-day-dots">${dayIncome ? '<span class="calendar-dot bg-income"></span>' : ''}${dayExpense ? '<span class="calendar-dot bg-expense"></span>' : ''}</div>` : ''}
      </button>`;
  }
  grid.innerHTML = html;
  updateCalendarSummary(monthTx);
}

function selectCalendarDay(dateStr) {
  State.calendarSelectedDate = State.calendarSelectedDate === dateStr ? null : dateStr;
  renderCalendar();
}

function clearCalendarFilter() { State.calendarSelectedDate = null; renderCalendar(); }

function calToday() {
  setSharedMonth(new Date());
  State.calendarSelectedDate = todayInput();
  renderCalendar();
}

function calPrev() { shiftSharedMonth(-1); }
function calNext() { shiftSharedMonth(1); }

function updateCalendarSummary(monthTx) {
  const listEl = document.getElementById('cal-day-list');
  const titleEl = document.getElementById('cal-detail-title');
  const clearBtn = document.getElementById('cal-clear-filter');
  if (!listEl || !titleEl || !clearBtn) return;
  let displayTx = sortTransactionsByDateAsc(monthTx);
  if (State.calendarSelectedDate) {
    displayTx = sortTransactionsByDateAsc(monthTx.filter(t => effectiveDate(t) === State.calendarSelectedDate));
    const dateObj = parseLocalDate(State.calendarSelectedDate);
    titleEl.textContent = `Dia ${dateObj.getDate()} de ${dateObj.toLocaleDateString('pt-BR', { month: 'long' })}`;
    clearBtn.classList.remove('hidden');
  } else {
    titleEl.textContent = 'Resumo do Mês';
    clearBtn.classList.add('hidden');
  }
  const sum = (filter) => displayTx.filter(filter).reduce((s, t) => s + t.amount, 0);
  const income = sum(t => t.type === 'income');
  const expense = sum(t => t.type === 'expense');
  safeSetText('cal-income', formatMoney(income));
  safeSetText('cal-expense', formatMoney(expense));
  safeSetText('cal-balance', formatMoney(income - expense));
  safeSetText('cal-pending', formatMoney(sum(t => t.type === 'expense' && t.status === 'pending')));

  const todayKey = todayInput();
  const monthSorted = sortTransactionsByDateAsc(monthTx);
  const nextTx = monthSorted.find(t => t.type === 'expense' && t.status === 'pending' && effectiveDate(t) >= todayKey)
    || monthSorted.find(t => t.status === 'pending' && effectiveDate(t) >= todayKey)
    || monthSorted.find(t => effectiveDate(t) >= todayKey)
    || monthSorted[0];
  const nextAmountEl = document.getElementById('cal-next-amount');
  if (nextTx) {
    safeSetText('cal-next-title', nextTx.description || 'Lançamento');
    safeSetText('cal-next-detail', `${formatDate(effectiveDate(nextTx))} - ${getCategory(nextTx.category).name} - ${getAccount(nextTx.accountId).name}`);
    if (nextAmountEl) { nextAmountEl.textContent = `${nextTx.type === 'income' ? '+' : '-'}${formatMoney(nextTx.amount)}`; nextAmountEl.className = `calendar-next-amount ${nextTx.type === 'income' ? 'text-income' : 'text-expense'}`; }
  } else {
    safeSetText('cal-next-title', 'Sem lançamentos');
    safeSetText('cal-next-detail', 'Nenhuma movimentação neste mês.');
    if (nextAmountEl) { nextAmountEl.textContent = formatMoney(0); nextAmountEl.className = 'calendar-next-amount'; }
  }

  if (displayTx.length) {
    listEl.innerHTML = displayTx.map(t => {
      const isPending = t.status === 'pending';
      const statusText = t.type === 'income' ? (isPending ? 'A receber' : 'Recebido') : (isPending ? 'A pagar' : 'Pago');
      return `
        <div class="tx-item" onclick="editTransaction('${escapeJsString(t.id)}')">
          ${txIconHtml(t.type, 'w-4 h-4')}
          <div class="tx-content">
            <p class="tx-title text-xs">${escapeHtml(t.description)}${installmentBadge(t)}</p>
            <p class="tx-sub text-[10px]">${formatDate(effectiveDate(t))} - ${escapeHtml(getCategory(t.category).name)} - ${escapeHtml(getAccount(t.accountId).name)} - ${statusText}${dueSuffix(t)}${partialSuffix(t)}${authorSuffix(t)}</p>
          </div>
          <span class="text-xs font-semibold ${t.type === 'income' ? 'text-income' : 'text-expense'}">${t.type === 'income' ? '+' : '-'}${formatMoney(t.amount)}</span>
        </div>`;
    }).join('');
  } else {
    listEl.innerHTML = `<p class="text-center text-xs text-[#6b8a99] py-4">${State.calendarSelectedDate ? 'Sem transações neste dia.' : 'Sem lançamentos neste mês.'}</p>`;
  }
}

// Configurações
function renderSettingsAccounts() {
  const container = document.getElementById('settings-accounts-list');
  if (!container) return;
  const balances = calculateAccountBalances(State.transactions);
  container.innerHTML = balances.map(account => `
    <div class="account-summary-item cursor-pointer" onclick="openModalAccount('${escapeJsString(account.id)}')">
      <div class="account-summary-name">
        <span class="account-dot" style="background:${escapeHtml(account.color)}"></span>
        <div class="min-w-0">
          <div class="account-summary-title">${escapeHtml(account.name)}</div>
          <div class="account-summary-type">${escapeHtml(account.type)}${isCard(account) ? ` · fecha dia ${account.closeDay}, vence dia ${account.dueDay}` : ''}</div>
        </div>
      </div>
      <div class="account-summary-balance${isCard(account) ? '' : (account.balance < 0 ? ' text-expense' : '')}">${isCard(account) ? `${formatMoney(account.openInvoice)}<small>em aberto</small>` : `${account.balance < 0 ? '- ' : ''}${formatMoney(Math.abs(account.balance))}<small>já entrou menos já saiu</small>`}</div>
    </div>`).join('');
}

function renderBudgetSettings() {
  const container = document.getElementById('settings-budgets-list');
  if (!container) return;
  if (document.activeElement && container.contains(document.activeElement)) return; // não atrapalha quem está digitando
  const summary = getBudgetSummary(getMonthTransactions(new Date()));
  container.innerHTML = summary.map(item => `
    <div class="budget-row">
      <div class="budget-meta">
        <div class="budget-name">${escapeHtml(item.name)}</div>
        <div class="budget-sub">Gasto no mês: ${formatMoney(item.spent)}${item.budget > 0 ? ` de ${formatMoney(item.budget)}` : ''}</div>
      </div>
      <input type="text" inputmode="numeric" class="input-styled budget-input" value="${item.budget ? item.budget.toFixed(2).replace('.', ',') : ''}" placeholder="0,00" oninput="formatCurrency(this)" onchange="updateBudget('${item.id}', this.value)">
    </div>`).join('');
}

const PENCIL_SVG = '<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"/></svg>';

function renderMembers() {
  const container = document.getElementById('casa-members');
  if (!container) return;
  if (!State.members.length) { container.innerHTML = '<div class="admin-empty">Ainda não carregou quem está na casa.</div>'; return; }
  const admin = souAdmin();
  container.innerHTML = State.members.map(m => {
    const isMe = m.userId === me?.id;
    const badges = `${isMe ? ' <span class="member-you">você</span>' : ''}${m.papel === 'admin' ? ' <span class="member-you">administrador</span>' : ''}`;
    const id = escapeJsString(m.userId);
    const actions = (admin || isMe) ? `
      <div class="auth-quick-actions">
        <button type="button" class="member-btn" title="Renomear" aria-label="Renomear" onclick="renameMember('${id}')">${PENCIL_SVG}</button>
        ${admin && !isMe ? `<button type="button" class="member-btn danger" title="Tirar da casa" aria-label="Tirar da casa" onclick="removeMember('${id}')">×</button>` : ''}
      </div>` : '';
    return `
    <div class="member-item">
      <div class="member-avatar" style="background:${escapeHtml(m.cor)}">${m.foto ? `<img src="${m.foto}" alt="">` : escapeHtml(initialsOf(m.nome))}</div>
      <div class="min-w-0 flex-1">
        <div class="member-name">${escapeHtml(m.nome)}${badges}</div>
        <div class="member-meta">${isMe ? escapeHtml(me?.email || '') : 'Compartilha esta casa'}</div>
      </div>
      ${actions}
    </div>`;
  }).join('');
}

function renderColorSwatches(containerId, selected, onPickName) {
  const container = document.getElementById(containerId);
  if (!container) return;
  container.innerHTML = MEMBER_COLORS.map(color => `<button type="button" class="swatch${color === selected ? ' active' : ''}" style="background:${color}" onclick="${onPickName}('${color}')" aria-label="Cor ${color}"></button>`).join('');
}

function selectProfileColor(color) {
  State.profile.color = color;
  renderColorSwatches('settings-color-swatches', color, 'selectProfileColor');
  updateAllAvatars();
}

function selectAccountColor(color) {
  const input = document.getElementById('account-color');
  if (input) input.value = color;
  renderColorSwatches('account-color-swatches', color, 'selectAccountColor');
}

function loadProfileToSettings() {
  const nameInput = document.getElementById('settings-name');
  const emailInput = document.getElementById('settings-email');
  if (nameInput) nameInput.value = State.profile.name || '';
  if (emailInput) emailInput.value = me?.email || State.profile.email || '';
  renderColorSwatches('settings-color-swatches', State.profile.color, 'selectProfileColor');
  updateProfilePhoto();
  renderSettingsAccounts();
  renderBudgetSettings();
  renderMembers();
  renderDataHealthPanel();
  renderNotifSettings();
  updateLegacyCard();
  safeSetText('app-version', APP_VERSION);
  switchSettingsTab(activeSettingsTab, { scroll: false });
}

function switchSettingsTab(tab = 'profile', { scroll = true } = {}) {
  activeSettingsTab = tab;
  document.querySelectorAll('[data-settings-tab]').forEach(btn => btn.classList.toggle('active', btn.dataset.settingsTab === tab));
  document.querySelectorAll('[data-settings-panel]').forEach(panel => {
    const show = panel.dataset.settingsPanel === tab && (!panel.hasAttribute('data-admin-only') || souAdmin());
    panel.classList.toggle('hidden', !show);
  });
  if (tab === 'casa') { renderCasaPanel(); fetchHistorico(); if (souAdmin()) fetchConvites(); }
  if (scroll && !document.getElementById('page-settings')?.classList.contains('hidden')) document.querySelector('#page-settings .settings-tabs')?.scrollIntoView({ block: 'nearest' });
}

function switchReportTab(tab = 'summary', { scroll = true } = {}) {
  activeReportTab = tab;
  document.querySelectorAll('[data-report-tab]').forEach(btn => btn.classList.toggle('active', btn.dataset.reportTab === tab));
  document.querySelectorAll('[data-report-panel]').forEach(panel => panel.classList.toggle('hidden', panel.dataset.reportPanel !== tab));
  if (scroll && !document.getElementById('page-reports')?.classList.contains('hidden')) document.querySelector('#page-reports .section-tabs')?.scrollIntoView({ block: 'nearest' });
}

function switchControlTab(tab = 'income', { scroll = true } = {}) {
  activeControlTab = tab;
  document.querySelectorAll('[data-control-tab]').forEach(btn => btn.classList.toggle('active', btn.dataset.controlTab === tab));
  document.querySelectorAll('[data-control-panel]').forEach(panel => panel.classList.toggle('hidden', panel.dataset.controlPanel !== tab));
  if (scroll && !document.getElementById('page-control')?.classList.contains('hidden')) document.querySelector('#page-control .section-tabs')?.scrollIntoView({ block: 'nearest' });
}

function switchDashboardTab(tab = 'overview', { scroll = true } = {}) {
  activeDashboardTab = tab;
  document.querySelectorAll('[data-dashboard-tab]').forEach(btn => btn.classList.toggle('active', btn.dataset.dashboardTab === tab));
  document.querySelectorAll('[data-dashboard-panel]').forEach(panel => panel.classList.toggle('hidden', panel.dataset.dashboardPanel !== tab));
  if (scroll && !document.getElementById('page-dashboard')?.classList.contains('hidden')) document.querySelector('#page-dashboard .section-tabs')?.scrollIntoView({ block: 'nearest' });
}

function updateProfilePhoto() {
  const photoEl = document.getElementById('profile-photo');
  if (!photoEl) return;
  photoEl.innerHTML = State.profile.photo ? `<img src="${State.profile.photo}" alt="Perfil">` : `<span id="profile-photo-initials">${escapeHtml(initialsOf(State.profile.name || me?.email || ''))}</span>`;
  photoEl.style.background = State.profile.photo ? '' : `linear-gradient(135deg, ${State.profile.color} 0%, #008577 100%)`;
  updateAllAvatars();
}

function updateAllAvatars() {
  const name = State.profile.name || me?.email?.split('@')[0] || 'Entrar';
  const initials = initialsOf(name);
  const inner = State.profile.photo ? `<img src="${State.profile.photo}" alt="Perfil">` : `<span>${escapeHtml(initials)}</span>`;
  const sidebarAvatar = document.getElementById('sidebar-avatar');
  if (sidebarAvatar) { sidebarAvatar.innerHTML = State.profile.photo ? inner : `<span id="sidebar-avatar-text">${escapeHtml(initials)}</span>`; sidebarAvatar.style.background = State.profile.photo ? '' : `linear-gradient(135deg, ${State.profile.color} 0%, #008577 100%)`; }
  safeSetText('sidebar-profile-name', name);
  safeSetText('sidebar-profile-type', me?.email || 'Conta da casa');
  ['dashboard', 'control', 'transactions', 'calendar', 'goals', 'reports', 'settings'].forEach(h => {
    const el = document.getElementById(`header-avatar-${h}`);
    if (el) { el.innerHTML = inner; el.style.background = State.profile.photo ? '' : `linear-gradient(135deg, ${State.profile.color} 0%, #008577 100%)`; }
  });
}

function updateProfilePreview() {
  State.profile.name = document.getElementById('settings-name')?.value || '';
  updateAllAvatars();
}

function resizeImageToDataUrl(file, maxSize = 192) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Não consegui ler a imagem.'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Imagem inválida.'));
      img.onload = () => {
        const scale = Math.min(1, maxSize / Math.max(img.width, img.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', 0.85));
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

async function handleProfilePhoto(event) {
  const file = event.target.files?.[0];
  if (!file) return;
  try {
    State.profile.photo = await resizeImageToDataUrl(file);
    updateProfilePhoto();
    await saveProfile();
  } catch (error) {
    showToast(error?.message || 'Não consegui usar essa foto.', 'error');
  } finally {
    event.target.value = '';
  }
}

async function saveProfile() {
  State.profile.name = (document.getElementById('settings-name')?.value || State.profile.name || '').trim() || (me?.email?.split('@')[0] || 'Pessoa');
  updateAllAvatars();
  const mine = State.members.find(m => m.userId === me?.id);
  if (mine) { mine.nome = State.profile.name; mine.cor = State.profile.color; mine.foto = State.profile.photo; }
  renderMembers();
  if (!me) return;
  enqueue({ table: 'membros', kind: 'update', match: { user_id: me.id }, patch: { nome: State.profile.name, cor: State.profile.color, foto: State.profile.photo } });
  showToast('Perfil salvo!');
}

// ---------------------------------------------------------------------
// Navegação, seletores de mês e menus
// ---------------------------------------------------------------------
function toggleSidebar(forceState) {
  const sidebar = document.getElementById('sidebar');
  const overlay = document.getElementById('sidebar-overlay');
  if (!sidebar || !overlay) return;
  const shouldOpen = typeof forceState === 'boolean' ? forceState : !sidebar.classList.contains('active');
  sidebar.classList.toggle('active', shouldOpen);
  overlay.classList.toggle('active', shouldOpen);
  syncBodyLock();
}

function openPage(page) {
  if (document.activeElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) document.activeElement.blur();
  if (!document.getElementById(`page-${page}`)) page = 'dashboard';
  document.querySelectorAll('section[id^="page-"]').forEach(s => s.classList.add('hidden'));
  document.getElementById(`page-${page}`)?.classList.remove('hidden');
  document.querySelectorAll('.nav-item').forEach(n => n.classList.toggle('active', n.dataset.page === page));
  document.querySelectorAll('.sidebar-item').forEach(i => i.classList.toggle('active', i.dataset.page === page));
  if (page === 'calendar') renderCalendar();
  if (page === 'transactions') { renderTransactions(); initTxDatePicker(); }
  if (page === 'goals') renderGoals();
  if (page === 'reports') { renderReports(); initReportDatePicker(); switchReportTab(activeReportTab, { scroll: false }); }
  if (page === 'settings') { loadProfileToSettings(); renderNotifSettings(); }
  if (page === 'control') { renderControlPage(); initControlDatePicker(); switchControlTab(activeControlTab, { scroll: false }); }
  if (page === 'dashboard') { updateDashboard(); switchDashboardTab(activeDashboardTab, { scroll: false }); }
  updateAllAvatars();
  closeAllDropdowns();
  toggleSidebar(false);
  window.scrollTo({ top: 0 });
}

function setMonthInput(id, date) {
  const input = document.getElementById(id);
  if (input) input.value = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

// Um mês só para todas as abas (Início, Controle, Lançamentos, Calendário, Relatórios).
const sharedMonth = () => State.dashboardCustomDate || new Date();

function setSharedMonth(date, { render = true } = {}) {
  const base = date instanceof Date ? date : (parseLocalDate(date) || new Date());
  const d = new Date(base.getFullYear(), base.getMonth(), 1);
  State.dashboardPeriod = 'custom';
  State.dashboardCustomDate = new Date(d);
  State.txCustomDate = new Date(d);
  State.reportCustomDate = new Date(d);
  State.controlPeriod = 'custom';
  State.controlCustomDate = new Date(d);
  calDate = new Date(d);
  State.calendarSelectedDate = null;
  ['dashboard-date-input', 'tx-date-input', 'report-date-input', 'control-date-input'].forEach(id => setMonthInput(id, d));
  safeSetText('control-period-label', getMonthLabel(d));
  updateMonthBars();
  if (render) renderAll();
}

function shiftSharedMonth(delta) {
  const d = sharedMonth();
  setSharedMonth(new Date(d.getFullYear(), d.getMonth() + delta, 1));
}

function updateMonthBars() {
  const d = sharedMonth();
  const label = getMonthLabel(d);
  const now = new Date();
  const isCurrent = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();
  document.querySelectorAll('.month-bar-label').forEach(el => { el.textContent = label.charAt(0).toUpperCase() + label.slice(1); });
  document.querySelectorAll('.month-bar-today').forEach(el => el.classList.toggle('hidden', isCurrent));
}

function setDashboardCurrentMonth() { setSharedMonth(new Date()); }

function closeDashboardMonthPicker() { document.getElementById('dashboard-month-picker')?.classList.add('hidden'); }

function openDashboardMonthPicker() {
  const picker = document.getElementById('dashboard-month-picker');
  if (!picker) return;
  if (picker.classList.contains('hidden')) {
    picker.classList.remove('hidden');
    setMonthInput('dashboard-date-input', State.dashboardCustomDate);
    State.dashboardPeriod = 'custom';
  } else {
    picker.classList.add('hidden');
  }
  closeAllDropdowns();
  updateDashboard();
}

function updateDashboardFromInput(val) { if (!val) return; const [y, m] = val.split('-'); closeDashboardMonthPicker(); setSharedMonth(new Date(Number(y), Number(m) - 1, 1)); }
function changeDashboardMonth(delta) { shiftSharedMonth(delta); }

function getDashboardPeriodContext() {
  const now = new Date();
  if (State.dashboardPeriod === 'custom') return { title: getMonthLabel(State.dashboardCustomDate), detail: 'Mês específico selecionado para o painel.' };
  if (State.dashboardPeriod === 'week') return { title: 'Esta semana', detail: `Referência: ${getMonthLabel(now)}.` };
  if (State.dashboardPeriod === 'year') return { title: String(now.getFullYear()), detail: 'Todos os lançamentos do ano atual.' };
  if (State.dashboardPeriod === 'all') return { title: 'Todo período', detail: 'Todos os lançamentos cadastrados.' };
  return { title: getMonthLabel(now), detail: 'Mês atual do calendário.' };
}

function updateDashboardPeriodContext() {
  const context = getDashboardPeriodContext();
  safeSetText('dashboard-context-period', context.title);
  safeSetText('dashboard-context-detail', context.detail);
  safeSetText('pending-period-label', context.detail);
}

function initTxDatePicker() { setMonthInput('tx-date-input', State.txCustomDate); updateTxPeriodContext(); }
function updateTxPeriodContext() { safeSetText('tx-context-period', getMonthLabel(State.txCustomDate)); safeSetText('tx-context-detail', 'Lançamentos do período selecionado.'); }
function closeTxMonthPicker() { document.getElementById('tx-month-picker')?.classList.add('hidden'); }
function toggleTxMonthPicker() { setMonthInput('tx-date-input', State.txCustomDate); document.getElementById('tx-month-picker')?.classList.toggle('hidden'); closeAllDropdowns(); }
function setTxCurrentMonth() { closeTxMonthPicker(); setSharedMonth(new Date()); }
function updateTxFromInput(val) { if (!val) return; const [y, m] = val.split('-'); closeTxMonthPicker(); setSharedMonth(new Date(Number(y), Number(m) - 1, 1)); }
function changeTxMonth(delta) { shiftSharedMonth(delta); }

function initControlDatePicker() {
  setMonthInput('control-date-input', State.controlCustomDate);
  if (State.controlPeriod === 'custom') safeSetText('control-period-label', getMonthLabel(State.controlCustomDate));
}
function updateControlFromInput(val) { if (!val) return; const [y, m] = val.split('-'); closeControlMonthPicker(); setSharedMonth(new Date(Number(y), Number(m) - 1, 1)); }
function changeControlMonth(delta) { shiftSharedMonth(delta); }
function closeControlMonthPicker() { document.getElementById('control-month-picker')?.classList.add('hidden'); }
function openControlMonthPicker() { initControlDatePicker(); document.getElementById('control-month-picker')?.classList.remove('hidden'); }

function initReportDatePicker() { setMonthInput('report-date-input', State.reportCustomDate); updateReportPeriodContext(); }
function updateReportPeriodContext() { safeSetText('report-context-period', getMonthLabel(State.reportCustomDate)); safeSetText('report-context-detail', 'Indicadores do período selecionado.'); }
function closeReportMonthPicker() { document.getElementById('report-month-picker')?.classList.add('hidden'); }
function toggleReportMonthPicker() { setMonthInput('report-date-input', State.reportCustomDate); document.getElementById('report-month-picker')?.classList.toggle('hidden'); closeAllDropdowns(); }
function setReportCurrentMonth() { closeReportMonthPicker(); setSharedMonth(new Date()); }
function updateReportFromInput(val) { if (!val) return; const [y, m] = val.split('-'); closeReportMonthPicker(); setSharedMonth(new Date(Number(y), Number(m) - 1, 1)); }
function changeReportMonth(delta) { shiftSharedMonth(delta); }

function toggleDropdown(id) {
  const dropdown = document.getElementById(`dropdown-${id}`);
  document.querySelectorAll('[id^="dropdown-"]').forEach(d => { if (d.id !== `dropdown-${id}`) d.classList.add('hidden'); });
  dropdown?.classList.toggle('hidden');
}

function setControlPeriod(value, label) {
  State.controlPeriod = value;
  safeSetText('control-period-label', label);
  closeAllDropdowns();
  if (value === 'custom') openControlMonthPicker(); else closeControlMonthPicker();
  renderControlPage();
}

function setFilter(type, value) {
  currentFilter[type] = value;
  closeAllDropdowns();
  renderTransactions();
}

function filterControl(filter) {
  State.controlFilter = filter;
  document.querySelectorAll('.control-filter-btn').forEach(btn => btn.classList.toggle('active', btn.dataset.filter === filter));
  renderControlPage();
}

// ---------------------------------------------------------------------
// Lançamentos
// ---------------------------------------------------------------------
function openModalTx() {
  const modal = document.getElementById('modal-tx');
  if (!modal) return;
  document.getElementById('form-tx')?.reset();
  document.getElementById('tx-id').value = '';
  document.getElementById('tx-date').value = todayInput();
  setTxPayDate(todayInput(), false);
  safeSetText('modal-tx-title', 'Nova Transação');
  editingTxId = null;
  setTxType('expense');
  setTxStatus('pending');
  State.selectedPaymentMethod = 'credit';
  State.selectedAccountId = State.accounts[0]?.id || 'checking';
  populateAccountOptions();
  State.isRecurring = false;
  State.isInstallment = false;
  updatePaymentMethodUI();
  updateRecurringUI();
  resetInstallmentFields();
  updateInstallmentUI();
  document.getElementById('delete-tx-btn')?.classList.add('hidden');
  renderPartialBox(null);
  modal.classList.add('active');
  syncBodyLock();
  // Foca o valor só se a pessoa ainda não tocou em outro campo (senão o cursor pulava de volta).
  setTimeout(() => { if (!document.getElementById('form-tx')?.contains(document.activeElement)) document.getElementById('tx-amount')?.focus(); }, 120);
}

// Vencimento x pagamento ------------------------------------------------
let txPayTouched = false;      // o usuário mexeu na data de pagamento deste lançamento?
let payDateSupported = true;   // o banco já tem a coluna data_pagamento (SQL 2.2)?
let payDateChecked = false;

function setTxPayDate(value, touched) {
  const input = document.getElementById('tx-pay-date');
  if (input) input.value = isDateInput(value) ? value : '';
  txPayTouched = Boolean(touched);
  updateTxPayHint();
}

function txSelectedCard() {
  if (currentTxType !== 'expense') return null;
  const a = State.accounts.find(x => x.id === document.getElementById('tx-account')?.value);
  return isCard(a) ? a : null;
}

// Data de pagamento automática: o próprio vencimento, ou o vencimento da fatura se for cartão.
function autoPayDateFor(due) {
  const card = txSelectedCard();
  return card ? (invoiceDueDate(card, due) || due) : due;
}

function onTxDueDateInput() {
  const due = document.getElementById('tx-date')?.value;
  if (!txPayTouched && isDateInput(due)) setTxPayDate(autoPayDateFor(due), false);
  else updateTxPayHint();
}

function onTxAccountChange() {
  State.selectedAccountId = document.getElementById('tx-account')?.value || State.selectedAccountId;
  if (txSelectedCard()) { State.selectedPaymentMethod = 'credit'; updatePaymentMethodUI(); }
  onTxDueDateInput();
}

function onTxPayDateInput() {
  const due = document.getElementById('tx-date')?.value;
  const pay = document.getElementById('tx-pay-date')?.value;
  txPayTouched = isDateInput(pay) && pay !== due;
  updateTxPayHint();
}

function setTxPayNextMonth() {
  const due = document.getElementById('tx-date')?.value || todayInput();
  setTxPayDate(shiftMonths(due, 1), true);
}

function readTxPayDate() {
  if (!payDateSupported) return null;
  const due = document.getElementById('tx-date')?.value;
  const pay = document.getElementById('tx-pay-date')?.value;
  return isDateInput(pay) && pay !== due ? pay : null;
}

function updateTxPayHint() {
  const hint = document.getElementById('tx-pay-hint');
  if (!hint) return;
  if (!payDateSupported) { hint.textContent = ''; return; }
  const due = parseLocalDate(document.getElementById('tx-date')?.value);
  const pay = parseLocalDate(document.getElementById('tx-pay-date')?.value);
  const card = txSelectedCard();
  safeSetText('tx-date-label', card ? 'Data da compra' : (currentTxType === 'expense' ? 'Vencimento' : 'Data prevista'));
  safeSetText('tx-pay-date-label', card ? 'Fatura vence' : (currentTxType === 'expense' ? 'Pagamento' : 'Recebimento'));
  if (card && due && pay && toDateInputValue(pay) === invoiceDueDate(card, toDateInputValue(due))) {
    hint.textContent = `Compra no cartão ${card.name}: entra na fatura que vence em ${formatDayMonth(toDateInputValue(pay))} (${getMonthLabel(pay)}).`;
    return;
  }
  if (!due || !pay || getMonthKeyFromDate(due) === getMonthKeyFromDate(pay)) { hint.textContent = 'Aparece no mês do pagamento.'; return; }
  const verbo = currentTxType === 'income' ? 'Prevista para' : 'Vence em';
  hint.textContent = `${verbo} ${getMonthLabel(due)}; conta em ${getMonthLabel(pay)}.`;
}

function applyPayDateSupport() {
  document.getElementById('tx-pay-wrap')?.classList.toggle('hidden', !payDateSupported);
  document.getElementById('tx-pay-unsupported')?.classList.toggle('hidden', payDateSupported);
  if (!payDateSupported) console.warn('O banco ainda não tem a coluna data_pagamento: rode o v2/supabase_v2_2_pagamento.sql.');
}

async function checkPayDateColumn() {
  if (!client || payDateChecked) return;
  try {
    const { error } = await client.from('lancamentos').select('data_pagamento').limit(1);
    if (error && !/data_pagamento/i.test(String(error.message || ''))) return; // outro erro: tenta na próxima carga
    payDateChecked = true;
    payDateSupported = !error;
  } catch (_) { return; }
  applyPayDateSupport();
}

// Parcelamento numerado -------------------------------------------------------------------------
let installmentsSupported = true;  // o banco já tem as colunas parcela/parcelas (SQL 2.5)?
let installmentsChecked = false;

function buildInstallmentSeries(baseTx, total, start = 1) {
  return buildRecurringSeries(baseTx, total - start + 1).map((t, i) => ({ ...t, parcela: start + i, parcelas: total }));
}

function editingInstallmentTx() {
  const tx = editingTxId ? State.transactions.find(t => t.id === editingTxId) : null;
  return tx?.parcelas ? tx : null;
}

function installmentSeries(tx) {
  if (!tx?.recurringId) return [tx];
  return sortTransactionsByDateAsc(State.transactions.filter(t => t.recurringId === tx.recurringId && t.parcelas));
}

function resetInstallmentFields() {
  const total = document.getElementById('tx-installments');
  const start = document.getElementById('tx-installment-start');
  if (total) total.value = '2';
  if (start) start.value = '1';
}

function toggleInstallment() {
  if (editingInstallmentTx()) return; // já é parcela: a numeração fica como está
  State.isInstallment = !State.isInstallment;
  if (State.isInstallment) { State.isRecurring = false; updateRecurringUI(); }
  updateInstallmentUI();
}

function updateInstallmentUI() {
  const editing = editingInstallmentTx();
  document.getElementById('installment-toggle')?.classList.toggle('active', State.isInstallment);
  document.getElementById('installment-fields')?.classList.toggle('hidden', !State.isInstallment || Boolean(editing));
  updateInstallmentHint();
}

function updateInstallmentHint() {
  const info = document.getElementById('installment-info');
  if (!info) return;
  const editing = editingInstallmentTx();
  let text = '';
  if (editing) {
    const series = installmentSeries(editing);
    const pending = series.filter(t => t.status === 'pending');
    const last = series[series.length - 1];
    text = `Parcela ${editing.parcela} de ${editing.parcelas}. ${pending.length ? `Faltam ${pending.length} parcela(s) (${formatMoney(pending.reduce((s, t) => s + t.amount, 0))})` : 'Todas pagas'}${last ? `; a última é em ${getMonthLabel(parseLocalDate(effectiveDate(last)) || new Date())}` : ''}.`;
  } else if (State.isInstallment) {
    const total = Math.round(Number(document.getElementById('tx-installments')?.value) || 0);
    const start = Math.round(Number(document.getElementById('tx-installment-start')?.value) || 1);
    const amount = parseMoney(document.getElementById('tx-amount')?.value);
    if (total >= 2 && start >= 1 && start <= total) {
      const qtd = total - start + 1;
      const first = parseLocalDate(document.getElementById('tx-date')?.value) || new Date();
      const lastDate = new Date(first.getFullYear(), first.getMonth() + qtd - 1, 1);
      text = `${start === 1 ? `${total} parcelas` : `Parcelas ${start} a ${total} (${qtd} lançamentos)`}${amount > 0 ? ` de ${formatMoney(amount)} = ${formatMoney(amount * qtd)}` : ''}, até ${getMonthLabel(lastDate)}. O valor informado é o de cada parcela.`;
    }
  }
  info.textContent = text;
  info.classList.toggle('hidden', !text);
}

function applyInstallmentSupport() {
  document.getElementById('installment-wrap')?.classList.toggle('hidden', !installmentsSupported);
  if (!installmentsSupported) console.warn('O banco ainda não tem as colunas do parcelamento: rode o v2/supabase_v2_5_parcelas.sql.');
}

async function checkInstallmentColumns() {
  if (!client || installmentsChecked) return;
  try {
    const { error } = await client.from('lancamentos').select('parcela,parcelas').limit(1);
    if (error && !/parcela/i.test(String(error.message || ''))) return;
    installmentsChecked = true;
    installmentsSupported = !error;
  } catch (_) { return; }
  applyInstallmentSupport();
}

function closeModalTx() { document.getElementById('modal-tx')?.classList.remove('active'); syncBodyLock(); }

function setTxType(type) {
  currentTxType = type;
  document.getElementById('btn-expense')?.classList.toggle('active', type === 'expense');
  document.getElementById('btn-income')?.classList.toggle('active', type === 'income');
  const select = document.getElementById('tx-category');
  if (select) select.innerHTML = '<option value="">Selecione...</option>' + State.categories[type].map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');
  safeSetText('tx-date-label', type === 'expense' ? 'Vencimento' : 'Data prevista');
  safeSetText('tx-pay-date-label', type === 'expense' ? 'Pagamento' : 'Recebimento');
  updateTxPayHint();
  setTxStatus(currentTxStatus);
}

function setTxStatus(status) {
  currentTxStatus = status;
  safeSetText('status-pending-label', currentTxType === 'expense' ? 'A Pagar' : 'A Receber');
  safeSetText('status-paid-label', currentTxType === 'expense' ? 'Pago' : 'Recebido');
  document.getElementById('btn-status-pending')?.classList.toggle('active', status === 'pending');
  document.getElementById('btn-status-paid')?.classList.toggle('active', status === 'paid');
}

function selectPaymentMethod(method) { State.selectedPaymentMethod = method; updatePaymentMethodUI(); }

function populateAccountOptions() {
  const select = document.getElementById('tx-account');
  if (!select) return;
  select.innerHTML = State.accounts.map(account => `<option value="${escapeHtml(account.id)}">${escapeHtml(account.name)} - ${escapeHtml(account.type)}</option>`).join('');
  select.value = State.selectedAccountId || State.accounts[0]?.id || '';
}

function updatePaymentMethodUI() {
  document.querySelectorAll('.payment-method').forEach(el => el.classList.toggle('active', el.dataset.method === State.selectedPaymentMethod));
}

function toggleRecurring() { State.isRecurring = !State.isRecurring; if (State.isRecurring && State.isInstallment && !editingInstallmentTx()) { State.isInstallment = false; updateInstallmentUI(); } updateRecurringUI(); }
function updateRecurringUI() { document.getElementById('recurring-toggle')?.classList.toggle('active', State.isRecurring); }

function upsertLocalTransactions(list) {
  const byId = new Map(State.transactions.map(t => [t.id, t]));
  list.forEach(t => byId.set(t.id, { ...t, updatedBy: me?.id || null }));
  State.transactions = sortTransactionsByDateDesc([...byId.values()]);
}

function saveTransaction(e) {
  e?.preventDefault?.();
  const amount = parseMoney(document.getElementById('tx-amount').value);
  const description = document.getElementById('tx-desc').value.trim();
  const category = document.getElementById('tx-category').value;
  if (amount <= 0) { showToast('Informe um valor maior que zero.', 'error'); return; }
  if (!description) { showToast('Informe a descrição.', 'error'); return; }
  if (!category) { showToast('Escolha a categoria.', 'error'); return; }
  const existingTx = editingTxId ? State.transactions.find(t => t.id === editingTxId) : null;
  const tx = {
    id: editingTxId || newId(),
    type: currentTxType,
    amount: round2(amount),
    description,
    date: document.getElementById('tx-date').value || todayInput(),
    payDate: readTxPayDate(),
    category,
    accountId: document.getElementById('tx-account').value || State.accounts[0]?.id || 'checking',
    paymentMethod: State.selectedPaymentMethod,
    status: currentTxStatus,
    recurring: State.isRecurring || Boolean(existingTx?.parcelas),
    recurringId: (State.isRecurring || existingTx?.parcelas) ? (existingTx?.recurringId || `${editingTxId || Date.now()}_r`) : null,
    parcela: existingTx?.parcelas ? existingTx.parcela : null,
    parcelas: existingTx?.parcelas || null,
    isRecurringInstance: false
  };

  let rows;
  if (State.isInstallment && !existingTx?.parcelas) {
    const total = Math.round(Number(document.getElementById('tx-installments')?.value) || 0);
    const start = Math.round(Number(document.getElementById('tx-installment-start')?.value) || 1);
    if (total < 2 || total > 120) { showToast('Informe de 2 a 120 parcelas.', 'error'); return; }
    if (start < 1 || start > total) { showToast(`A parcela inicial tem de ser de 1 a ${total}.`, 'error'); return; }
    rows = buildInstallmentSeries({ ...tx, recurring: true, recurringId: `${newId()}_r` }, total, start);
    if (existingTx) State.transactions = State.transactions.filter(t => t.id !== editingTxId);
    showToast(start === 1 ? `Parcelamento criado: ${total} parcelas de ${formatMoney(tx.amount)}.` : `Parcelamento criado: parcelas ${start} a ${total} de ${formatMoney(tx.amount)}.`);
  } else if (State.isRecurring && !existingTx?.recurring) {
    rows = buildRecurringSeries(tx);
    if (existingTx) State.transactions = State.transactions.filter(t => t.id !== editingTxId);
    showToast(`Recorrência criada: ${rows.length} lançamentos mensais.`);
  } else {
    rows = [tx];
    showToast(editingTxId ? 'Transação atualizada!' : 'Transação salva!');
  }
  upsertLocalTransactions(rows);
  enqueue({ table: 'lancamentos', kind: 'upsert', rows: rows.map(txToRow) });
  closeModalTx();
  renderAll();
}

function editTransaction(id) {
  const tx = State.transactions.find(t => t.id === id);
  if (!tx) return;
  editingTxId = id;
  document.getElementById('tx-id').value = id;
  document.getElementById('tx-amount').value = tx.amount.toFixed(2).replace('.', ',');
  document.getElementById('tx-desc').value = tx.description;
  document.getElementById('tx-date').value = tx.date;
  setTxPayDate(tx.payDate || tx.date, hasSeparatePayDate(tx));
  safeSetText('modal-tx-title', 'Editar Transação');
  setTxType(tx.type);
  document.getElementById('tx-category').value = tx.category;
  State.selectedAccountId = tx.accountId || State.accounts[0]?.id || 'checking';
  populateAccountOptions();
  State.selectedPaymentMethod = tx.paymentMethod || 'credit';
  updatePaymentMethodUI();
  setTxStatus(tx.status || 'paid');
  State.isRecurring = Boolean(tx.recurring && !tx.parcelas);
  State.isInstallment = Boolean(tx.parcelas);
  updateRecurringUI();
  resetInstallmentFields();
  updateInstallmentUI();
  document.getElementById('delete-tx-btn')?.classList.remove('hidden');
  renderPartialBox(tx);
  document.getElementById('modal-tx')?.classList.add('active');
  syncBodyLock();
}

// Pagamento / recebimento parcial ---------------------------------------------------------------
let partialTargetId = null;

function renderPartialBox(tx) {
  const box = document.getElementById('tx-partial-box');
  if (!box) return;
  if (!tx) { box.classList.add('hidden'); return; }
  const income = tx.type === 'income';
  const info = document.getElementById('tx-partial-info');
  const btn = document.getElementById('tx-partial-btn');
  const undo = document.getElementById('tx-partial-undo-btn');
  let text = '';
  if (isPartialPart(tx)) {
    const parent = State.transactions.find(t => t.id === partialParentId(tx));
    text = `Esta é uma parte ${income ? 'recebida' : 'paga'} em ${formatDayMonth(effectiveDate(tx))}.${parent ? ` Ainda ${parent.status === 'paid' ? (income ? 'recebido' : 'pago') : 'falta'} ${formatMoney(parent.amount)} em "${parent.description}".` : ''}`;
  } else {
    const s = partialSummary(tx);
    if (s) text = `${income ? 'Recebido' : 'Pago'} ${formatMoney(s.paid)} em ${s.count} parte(s), de ${formatMoney(s.total)}. ${tx.status === 'paid' ? 'Quitado.' : `Faltam ${formatMoney(tx.amount)}.`}`;
  }
  if (info) { info.textContent = text; info.classList.toggle('hidden', !text); }
  if (btn) {
    btn.textContent = income ? 'Receber uma parte' : 'Pagar uma parte';
    btn.classList.toggle('hidden', isPartialPart(tx) || tx.status === 'paid');
  }
  if (undo) {
    undo.textContent = income ? 'Desfazer este recebimento parcial' : 'Desfazer este pagamento parcial';
    undo.classList.toggle('hidden', !isPartialPart(tx));
  }
  box.classList.toggle('hidden', !text && isPartialPart(tx) === false && tx.status === 'paid');
}

function openPartialModal() {
  const tx = State.transactions.find(t => t.id === editingTxId);
  if (!tx || tx.status === 'paid' || isPartialPart(tx)) return;
  partialTargetId = tx.id;
  const income = tx.type === 'income';
  const s = partialSummary(tx);
  safeSetText('partial-title', income ? 'Receber uma parte' : 'Pagar uma parte');
  safeSetText('partial-info', `${tx.description}: falta${income ? ' receber' : ' pagar'} ${formatMoney(tx.amount)}${s ? ` (já ${income ? 'recebido' : 'pago'} ${formatMoney(s.paid)} de ${formatMoney(s.total)})` : ''}. Informe quanto ${income ? 'entrou' : 'saiu'} agora.`);
  safeSetText('partial-date-label', income ? 'Data do recebimento' : 'Data do pagamento');
  document.getElementById('partial-amount').value = '';
  document.getElementById('partial-date').value = todayInput();
  document.getElementById('modal-partial')?.classList.add('active');
  syncBodyLock();
  setTimeout(() => document.getElementById('partial-amount')?.focus(), 120);
}

function closePartialModal() { document.getElementById('modal-partial')?.classList.remove('active'); syncBodyLock(); }

function confirmPartial(e) {
  e?.preventDefault?.();
  const tx = State.transactions.find(t => t.id === partialTargetId);
  if (!tx || tx.status === 'paid') { closePartialModal(); return; }
  const income = tx.type === 'income';
  const amount = round2(parseMoney(document.getElementById('partial-amount').value));
  const dateValue = document.getElementById('partial-date').value;
  const date = isDateInput(dateValue) ? dateValue : todayInput();
  if (amount <= 0) { showToast('Informe um valor maior que zero.', 'error'); return; }
  const payDate = date === tx.date ? null : date;
  let rows;
  let message;
  if (amount >= tx.amount - 0.005) {
    rows = [{ ...tx, status: 'paid', payDate }];
    message = amount > tx.amount + 0.005
      ? `O valor era maior que o que faltava (${formatMoney(tx.amount)}). Marquei como ${income ? 'recebido' : 'pago'}.`
      : `${income ? 'Recebido' : 'Pago'} o que faltava. Quitado!`;
  } else {
    const part = { ...tx, id: `${tx.id}${PARTIAL_SEP}${newId()}`, amount, status: 'paid', payDate, recurring: false, recurringId: null, isRecurringInstance: false };
    const remaining = { ...tx, amount: round2(tx.amount - amount) };
    rows = [part, remaining];
    message = `${income ? 'Recebido' : 'Pago'} ${formatMoney(amount)}. Faltam ${formatMoney(remaining.amount)}.`;
  }
  upsertLocalTransactions(rows);
  enqueue({ table: 'lancamentos', kind: 'upsert', rows: rows.map(txToRow) });
  closePartialModal();
  closeModalTx();
  renderAll();
  showToast(message, 'success', 5000, { title: income ? 'Recebimento parcial' : 'Pagamento parcial' });
}

async function undoPartial() {
  const part = State.transactions.find(t => t.id === editingTxId);
  if (!part || !isPartialPart(part)) return;
  const income = part.type === 'income';
  const parent = State.transactions.find(t => t.id === partialParentId(part));
  const ok = await askConfirm({
    title: income ? 'Desfazer recebimento parcial?' : 'Desfazer pagamento parcial?',
    message: parent && parent.status !== 'paid'
      ? `${formatMoney(part.amount)} volta para "${parent.description}", que passa a faltar ${formatMoney(round2(parent.amount + part.amount))}.`
      : `Esta parte de ${formatMoney(part.amount)} volta a ficar ${income ? 'a receber' : 'a pagar'}.`,
    okLabel: 'Desfazer'
  });
  if (!ok) return;
  if (parent && parent.status !== 'paid') {
    const updated = { ...parent, amount: round2(parent.amount + part.amount) };
    State.transactions = State.transactions.filter(t => t.id !== part.id);
    upsertLocalTransactions([updated]);
    enqueue({ table: 'lancamentos', kind: 'delete', ids: [part.id] });
    enqueue({ table: 'lancamentos', kind: 'upsert', rows: [txToRow(updated)] });
  } else {
    const updated = { ...part, status: 'pending', payDate: null };
    upsertLocalTransactions([updated]);
    enqueue({ table: 'lancamentos', kind: 'upsert', rows: [txToRow(updated)] });
  }
  closeModalTx();
  renderAll();
  showToast('Parcial desfeito.', 'info');
}

function showDeleteOptions() {
  const tx = State.transactions.find(t => t.id === editingTxId);
  if (tx && tx.recurring && tx.recurringId) {
    document.getElementById('modal-delete-recurring')?.classList.add('active');
    syncBodyLock();
  } else {
    deleteTransaction('single');
  }
}

function deleteTransaction(mode) {
  if (!editingTxId) return;
  const tx = State.transactions.find(t => t.id === editingTxId);
  if (!tx) return;
  if (mode === 'all' && tx.recurringId) {
    State.transactions = State.transactions.filter(t => t.recurringId !== tx.recurringId);
    enqueue({ table: 'lancamentos', kind: 'deleteWhere', column: 'recurring_id', value: tx.recurringId });
    showToast('Recorrência excluída.', 'error');
  } else {
    State.transactions = State.transactions.filter(t => t.id !== editingTxId);
    enqueue({ table: 'lancamentos', kind: 'delete', ids: [editingTxId] });
    showToast('Transação excluída.', 'error');
  }
  closeDeleteModal();
  closeModalTx();
  renderAll();
}

function closeDeleteModal() { document.getElementById('modal-delete-recurring')?.classList.remove('active'); syncBodyLock(); }

function toggleTransactionStatus(id) {
  const tx = State.transactions.find(t => t.id === id);
  if (!tx) return;
  const updated = { ...tx, status: tx.status === 'paid' ? 'pending' : 'paid' };
  upsertLocalTransactions([updated]);
  enqueue({ table: 'lancamentos', kind: 'upsert', rows: [txToRow(updated)] });
  renderAll();
  showToast(updated.status === 'paid' ? (tx.type === 'income' ? 'Marcado como recebido.' : 'Marcado como pago.') : 'Voltou para pendente.');
}

// ---------------------------------------------------------------------
// Metas
// ---------------------------------------------------------------------
function openModalGoal() {
  document.getElementById('modal-goal')?.classList.add('active');
  safeSetText('modal-goal-title', 'Nova Meta');
  ['goal-id', 'goal-title', 'goal-deadline', 'goal-target', 'goal-current'].forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
  document.getElementById('goal-category').value = 'reserve';
  editingGoalId = null;
  syncBodyLock();
}

function editGoal(id) {
  const goal = State.goals.find(g => g.id === id);
  if (!goal) return;
  editingGoalId = id;
  safeSetText('modal-goal-title', 'Editar Meta');
  document.getElementById('goal-id').value = id;
  document.getElementById('goal-title').value = goal.title || '';
  document.getElementById('goal-category').value = goal.category || 'other';
  document.getElementById('goal-deadline').value = normalizeGoalDeadline(goal.deadline);
  document.getElementById('goal-target').value = Number(goal.target || 0).toFixed(2).replace('.', ',');
  document.getElementById('goal-current').value = Number(goal.current || 0).toFixed(2).replace('.', ',');
  document.getElementById('modal-goal')?.classList.add('active');
  syncBodyLock();
}

function closeModalGoal() { document.getElementById('modal-goal')?.classList.remove('active'); syncBodyLock(); }

function openModalGoalAdd(id) {
  const goal = State.goals.find(g => g.id === id);
  if (!goal) return;
  editingGoalId = id;
  document.getElementById('goal-add-id').value = id;
  safeSetText('goal-add-name', goal.title);
  safeSetText('goal-add-current', formatMoney(goal.current));
  safeSetText('goal-add-target', formatMoney(goal.target));
  document.getElementById('goal-add-amount').value = '';
  document.getElementById('goal-add-date').value = todayInput();
  document.getElementById('modal-goal-add')?.classList.add('active');
  syncBodyLock();
}

function closeModalGoalAdd() { document.getElementById('modal-goal-add')?.classList.remove('active'); syncBodyLock(); }

function persistGoal(goal) {
  const idx = State.goals.findIndex(g => g.id === goal.id);
  if (idx > -1) State.goals[idx] = goal; else State.goals.push(goal);
  enqueue({ table: 'metas', kind: 'upsert', rows: [goalToRow(goal)] });
  renderGoals();
  renderAll();
}

function saveGoal(e) {
  e?.preventDefault?.();
  const title = document.getElementById('goal-title').value.trim();
  const target = parseMoney(document.getElementById('goal-target').value);
  const current = parseMoney(document.getElementById('goal-current').value) || 0;
  const existingGoal = editingGoalId ? State.goals.find(g => g.id === editingGoalId) : null;
  if (!title) { showToast('Informe o nome da meta.', 'error'); return; }
  if (target <= 0) { showToast('Informe um valor de meta válido.', 'error'); return; }
  const goal = {
    id: editingGoalId || newId(),
    title,
    category: document.getElementById('goal-category').value || 'other',
    deadline: normalizeGoalDeadline(document.getElementById('goal-deadline').value),
    target: round2(target),
    current: round2(Math.min(current, target)),
    archived: Boolean(existingGoal?.archived),
    createdAt: existingGoal?.createdAt || new Date().toISOString(),
    contributions: Array.isArray(existingGoal?.contributions) ? existingGoal.contributions : []
  };
  closeModalGoal();
  persistGoal(goal);
  showToast('Meta salva!');
}

function addToGoal(e) {
  e?.preventDefault?.();
  const id = document.getElementById('goal-add-id').value;
  const amount = parseMoney(document.getElementById('goal-add-amount').value);
  const date = document.getElementById('goal-add-date').value || todayInput();
  const goal = State.goals.find(g => g.id === id);
  if (!goal) { showToast('Meta não encontrada.', 'error'); return; }
  if (amount <= 0) { showToast('Informe um valor válido.', 'error'); return; }
  const progress = getGoalProgress(goal);
  const applied = round2(Math.min(amount, progress.remaining));
  if (applied <= 0) { showToast('Essa meta já está concluída.', 'error'); return; }
  const updated = {
    ...goal,
    current: round2(Math.min((Number(goal.current) || 0) + applied, Number(goal.target) || 0)),
    contributions: [{ id: newId(), amount: applied, date, by: me?.id || null }, ...(Array.isArray(goal.contributions) ? goal.contributions : [])]
  };
  closeModalGoalAdd();
  persistGoal(updated);
  showToast('Valor adicionado à meta!');
}

function archiveGoal(id) { const goal = State.goals.find(g => g.id === id); if (!goal) return; persistGoal({ ...goal, archived: true }); showToast('Meta arquivada.'); }
function restoreGoal(id) { const goal = State.goals.find(g => g.id === id); if (!goal) return; persistGoal({ ...goal, archived: false }); showToast('Meta restaurada.'); }

async function deleteGoalPermanently(id) {
  const goal = State.goals.find(g => g.id === id);
  if (!goal) return;
  const ok = await askConfirm({ title: 'Excluir meta?', message: `A meta "${goal.title}" será excluída para sempre.`, okLabel: 'Excluir', danger: true });
  if (!ok) return;
  State.goals = State.goals.filter(g => g.id !== id);
  enqueue({ table: 'metas', kind: 'delete', ids: [id] });
  renderGoals();
  showToast('Meta excluída.', 'error');
}

// ---------------------------------------------------------------------
// Contas, carteiras e orçamento
// ---------------------------------------------------------------------
function openModalAccount(id = '') {
  const account = id ? State.accounts.find(a => a.id === id) : null;
  editingAccountId = account ? account.id : null;
  safeSetText('modal-account-title', account ? 'Editar carteira' : 'Nova carteira');
  document.getElementById('account-id').value = account?.id || '';
  document.getElementById('account-name').value = account?.name || '';
  document.getElementById('account-type').value = account?.type || 'Conta corrente';
  document.getElementById('account-close-day').value = account?.closeDay || '';
  document.getElementById('account-due-day').value = account?.dueDay || '';
  applyCardSupport();
  const color = account?.color || MEMBER_COLORS[State.accounts.length % MEMBER_COLORS.length];
  document.getElementById('account-color').value = color;
  renderColorSwatches('account-color-swatches', color, 'selectAccountColor');
  document.getElementById('delete-account-btn')?.classList.toggle('hidden', !account);
  document.getElementById('modal-account')?.classList.add('active');
  syncBodyLock();
}

function closeModalAccount() { document.getElementById('modal-account')?.classList.remove('active'); syncBodyLock(); }

function saveAccount(e) {
  e?.preventDefault?.();
  const name = document.getElementById('account-name').value.trim();
  if (!name) { showToast('Informe o nome da conta.', 'error'); return; }
  const existing = editingAccountId ? State.accounts.find(a => a.id === editingAccountId) : null;
  const account = {
    id: existing?.id || newId(),
    name,
    type: document.getElementById('account-type').value || 'Conta',
    color: document.getElementById('account-color').value || '#00b4a0',
    position: existing?.position ?? State.accounts.length,
    closeDay: null,
    dueDay: null
  };
  if (isCardType(account.type) && cardColumnsSupported) {
    const close = Math.round(Number(document.getElementById('account-close-day').value) || 0);
    const due = Math.round(Number(document.getElementById('account-due-day').value) || 0);
    if (close || due) {
      if (close < 1 || close > 31 || due < 1 || due > 31) { showToast('Informe os dias da fatura de 1 a 31.', 'error'); return; }
      account.closeDay = close;
      account.dueDay = due;
    }
  }
  const idx = State.accounts.findIndex(a => a.id === account.id);
  if (idx > -1) State.accounts[idx] = account; else State.accounts.push(account);
  State.selectedAccountId = account.id;
  enqueue({ table: 'contas', kind: 'upsert', rows: [accountToRow(account)] });
  closeModalAccount();
  populateAccountOptions();
  renderAll();
  showToast(existing ? 'Conta atualizada!' : 'Conta adicionada!');
}

async function deleteAccount() {
  if (!editingAccountId) return;
  const account = State.accounts.find(a => a.id === editingAccountId);
  if (!account) return;
  const inUse = State.transactions.filter(t => t.accountId === account.id).length;
  if (inUse) { showToast(`Esta conta tem ${inUse} lançamento(s). Mova ou exclua antes.`, 'error', 5000); return; }
  if (State.accounts.length <= 1) { showToast('Mantenha ao menos uma conta.', 'error'); return; }
  const ok = await askConfirm({ title: 'Excluir conta?', message: `A conta "${account.name}" será removida.`, okLabel: 'Excluir', danger: true });
  if (!ok) return;
  State.accounts = State.accounts.filter(a => a.id !== account.id);
  enqueue({ table: 'contas', kind: 'delete', ids: [account.id] });
  closeModalAccount();
  populateAccountOptions();
  renderAll();
  showToast('Conta excluída.', 'error');
}

function updateBudget(categoryId, value) {
  const amount = round2(parseMoney(value));
  State.budgets[categoryId] = amount;
  enqueue({ table: 'orcamentos', kind: 'upsert', rows: [{ casa_id: casaId, category: categoryId, amount }], onConflict: 'casa_id,category' });
  renderAll();
}

// ---------------------------------------------------------------------
// Senha
// ---------------------------------------------------------------------
function openPasswordChangeModal() {
  const modal = document.getElementById('modal-password-change');
  if (!modal) return;
  document.getElementById('force-new-password').value = '';
  document.getElementById('force-confirm-password').value = '';
  safeSetText('force-password-status', '');
  modal.classList.add('active');
  syncBodyLock();
  setTimeout(() => document.getElementById('force-new-password')?.focus(), 120);
}

function closePasswordChangeModal() { document.getElementById('modal-password-change')?.classList.remove('active'); syncBodyLock(); }

async function changeCurrentPassword(event = null, source = 'settings') {
  event?.preventDefault?.();
  if (isChangingPassword) return;
  const forced = source === 'forced';
  const newPassword = document.getElementById(forced ? 'force-new-password' : 'settings-new-password')?.value || '';
  const confirmPassword = document.getElementById(forced ? 'force-confirm-password' : 'settings-confirm-password')?.value || '';
  const statusId = forced ? 'force-password-status' : null;
  const submitBtn = document.getElementById(forced ? 'force-password-submit' : 'settings-password-submit');
  const originalLabel = submitBtn?.textContent || 'Atualizar senha';
  if (newPassword.length < 6) { if (statusId) safeSetText(statusId, 'Use pelo menos 6 caracteres.'); showToast('Use pelo menos 6 caracteres.', 'error'); return; }
  if (newPassword !== confirmPassword) { if (statusId) safeSetText(statusId, 'A confirmação não confere.'); showToast('A confirmação da senha não confere.', 'error'); return; }
  const c = ensureClient();
  if (!c) { showToast('Banco indisponível.', 'error'); return; }
  try {
    isChangingPassword = true;
    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Atualizando...'; }
    if (statusId) safeSetText(statusId, 'Atualizando senha...');
    const { error } = await withTimeout(c.auth.updateUser({ password: newPassword }), 20000, 'Tempo esgotado ao atualizar a senha.');
    if (error) throw error;
    ['settings-new-password', 'settings-confirm-password', 'force-new-password', 'force-confirm-password'].forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
    if (statusId) safeSetText(statusId, 'Senha atualizada.');
    showToast('Senha atualizada com sucesso.');
    closePasswordChangeModal();
    if (forced && location.hash) history.replaceState(null, '', location.pathname);
  } catch (error) {
    if (statusId) safeSetText(statusId, `Falha: ${error.message}`);
    showToast(`Não consegui atualizar a senha: ${error.message}`, 'error');
  } finally {
    isChangingPassword = false;
    if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = originalLabel; }
  }
}


// ---------------------------------------------------------------------
// Casa: administrador, convites, atividade, pergunta do nome
// ---------------------------------------------------------------------
function souAdmin() {
  return myMember?.papel === 'admin';
}

function askText({ title = 'Informe', message = '', value = '', placeholder = '', okLabel = 'Salvar', type = 'text', maxLength = 60 } = {}) {
  return new Promise((resolve) => {
    const modal = document.getElementById('modal-prompt');
    const form = document.getElementById('prompt-form');
    const input = document.getElementById('prompt-input');
    const cancel = document.getElementById('prompt-cancel');
    if (!modal || !form || !input || !cancel) { resolve(null); return; }
    safeSetText('prompt-title', title);
    safeSetText('prompt-message', message);
    safeSetText('prompt-ok', okLabel);
    input.type = type;
    input.value = value;
    input.placeholder = placeholder;
    input.maxLength = maxLength;
    const finish = (result) => {
      modal.classList.remove('active');
      form.onsubmit = null;
      cancel.onclick = null;
      modal.onclick = null;
      syncBodyLock();
      resolve(result);
    };
    form.onsubmit = (event) => { event.preventDefault(); finish(input.value.trim()); };
    cancel.onclick = () => finish(null);
    modal.onclick = (event) => { if (event.target === modal) finish(null); };
    modal.classList.add('active');
    syncBodyLock();
    setTimeout(() => input.focus(), 120);
  });
}

function renderCasaPanel() {
  const admin = souAdmin();
  document.getElementById('casa-nome-form')?.classList.toggle('hidden', !admin);
  safeSetText('casa-papel', admin ? 'Você é o administrador' : 'Quem compartilha');
  safeSetText('casa-members-hint', admin
    ? 'Toque no lápis para renomear alguém ou no × para tirar da casa. Para trazer mais gente, use "Convidar pessoa".'
    : 'Só o administrador da casa convida ou remove pessoas. Você pode mudar o seu nome em Perfil.');
  const input = document.getElementById('casa-nome-input');
  if (input && document.activeElement !== input) input.value = State.casa.nome || '';
  renderConvites();
}

async function saveCasaName() {
  if (!souAdmin()) { showToast('Só o administrador muda o nome da casa.', 'error'); return; }
  const nome = (document.getElementById('casa-nome-input')?.value || '').trim();
  if (!nome) { showToast('Digite um nome para a casa.', 'error'); return; }
  State.casa.nome = nome;
  renderAll();
  enqueue({ table: 'casas', kind: 'update', match: { id: casaId }, patch: { nome } });
  showToast('Nome da casa salvo.');
}

async function renameMember(userId) {
  const member = State.members.find(m => m.userId === userId);
  if (!member) return;
  if (userId !== me?.id && !souAdmin()) { showToast('Só o administrador renomeia outra pessoa.', 'error'); return; }
  const nome = await askText({ title: 'Nome da pessoa', message: 'Como essa pessoa deve aparecer nos lançamentos?', value: member.nome, placeholder: 'Nome', maxLength: 40 });
  if (!nome) return;
  member.nome = nome;
  if (userId === me?.id) { State.profile.name = nome; if (myMember) myMember.nome = nome; const input = document.getElementById('settings-name'); if (input) input.value = nome; }
  renderAll();
  enqueue({ table: 'membros', kind: 'update', match: { user_id: userId }, patch: { nome } });
  showToast('Nome atualizado.');
}

async function removeMember(userId) {
  if (!souAdmin() || userId === me?.id) return;
  const member = State.members.find(m => m.userId === userId);
  if (!member) return;
  const ok = await askConfirm({ title: 'Tirar da casa?', message: `${member.nome} deixa de ver e de lançar nesta casa. O que essa pessoa já lançou continua.`, okLabel: 'Tirar da casa', danger: true });
  if (!ok) return;
  State.members = State.members.filter(m => m.userId !== userId);
  renderAll();
  enqueue({ table: 'membros', kind: 'deleteMatch', match: { user_id: userId } });
  showToast(`${member.nome} saiu da casa.`);
}

async function fetchConvites() {
  if (!client || !casaId || !souAdmin() || offlineMode || !navigator.onLine) return;
  try {
    const { data, error } = await withTimeout(
      client.from('convites').select('*').eq('casa_id', casaId).order('criado_em', { ascending: false }),
      15000,
      'Tempo esgotado ao ler os convites.'
    );
    if (error) throw error;
    State.convites = (data || []).map(c => ({ email: c.email, usadoEm: c.usado_em || null, criadoEm: c.criado_em || null }));
    renderConvites();
  } catch (error) {
    console.warn('Convites indisponíveis:', error);
  }
}

function renderConvites() {
  const container = document.getElementById('casa-convites');
  if (!container) return;
  const pendentes = State.convites.filter(c => !c.usadoEm);
  if (!pendentes.length) { container.innerHTML = '<div class="admin-empty">Nenhum convite pendente.</div>'; return; }
  container.innerHTML = pendentes.map(c => `
    <div class="member-item">
      <div class="member-avatar" style="background:#1a3649">@</div>
      <div class="min-w-0 flex-1">
        <div class="member-name">${escapeHtml(c.email)}</div>
        <div class="member-meta">Esperando a pessoa criar a conta no app</div>
      </div>
      <button type="button" class="member-btn danger" title="Cancelar convite" aria-label="Cancelar convite" onclick="removeInvite('${escapeJsString(c.email)}')">×</button>
    </div>`).join('');
}

function inviteMember() {
  if (!souAdmin()) { showToast('Só o administrador convida.', 'error'); return; }
  const input = document.getElementById('convite-email');
  const email = normalizeEmail(input?.value);
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { showToast('Digite um e-mail válido.', 'error'); return; }
  State.convites = [{ email, usadoEm: null, criadoEm: new Date().toISOString() }, ...State.convites.filter(c => c.email !== email)];
  renderConvites();
  enqueue({ table: 'convites', kind: 'upsert', rows: [{ email, casa_id: casaId }], onConflict: 'email' });
  if (input) input.value = '';
  showToast(`Convite registrado para ${email}. Agora é só a pessoa criar a conta no app com esse e-mail.`, 'success', 6000);
}

function removeInvite(email) {
  State.convites = State.convites.filter(c => c.email !== email);
  renderConvites();
  enqueue({ table: 'convites', kind: 'deleteMatch', match: { email, casa_id: casaId } });
  showToast('Convite cancelado.');
}

function historicoFromRow(r) {
  return { id: String(r.id), userId: r.user_id || null, acao: r.acao || '', tabela: r.tabela || '', itemId: r.item_id || '', descricao: r.descricao || '', valor: r.valor == null ? null : round2(r.valor), criadoEm: r.criado_em || null };
}

function describeHistorico(h) {
  const quem = h.userId ? memberName(h.userId) : 'alguém';
  const nome = quem === 'você' ? 'Você' : quem;
  const verbos = {
    criou: 'lançou', alterou: 'alterou', excluiu: 'excluiu', pagou: 'marcou como pago', reabriu: 'voltou para pendente',
    'pagou parte': 'pagou uma parte', 'recebeu parte': 'recebeu uma parte',
    'criou meta': 'criou a meta', 'alterou meta': 'atualizou a meta', 'excluiu meta': 'excluiu a meta', 'apagou tudo': 'apagou todos os dados da casa'
  };
  const valor = h.valor != null && h.acao !== 'apagou tudo' ? ` · ${formatMoney(h.valor)}` : '';
  const tom = h.acao.startsWith('excluiu') || h.acao === 'apagou tudo' ? 'danger' : h.acao === 'alterou' || h.acao === 'reabriu' ? 'warn' : '';
  return { titulo: `${nome} ${verbos[h.acao] || h.acao}`, detalhe: h.descricao ? `${h.descricao}${valor}` : '', tom };
}

function renderHistorico() {
  const container = document.getElementById('casa-historico');
  if (!container) return;
  if (!State.historico.length) { container.innerHTML = '<div class="admin-empty">Nenhuma atividade registrada ainda.</div>'; return; }
  container.innerHTML = State.historico.slice(0, 40).map(h => {
    const d = describeHistorico(h);
    const quando = h.criadoEm ? new Date(h.criadoEm).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
    return `
      <div class="admin-audit-item">
        <span class="admin-audit-dot ${d.tom}"></span>
        <div class="min-w-0">
          <div class="admin-audit-title">${escapeHtml(d.titulo)}</div>
          ${d.detalhe ? `<div class="admin-audit-meta">${escapeHtml(d.detalhe)}</div>` : ''}
        </div>
        <div class="admin-audit-time">${escapeHtml(quando)}</div>
      </div>`;
  }).join('');
}

async function fetchHistorico(manual = false) {
  if (!client || !casaId || offlineMode || !navigator.onLine) return;
  try {
    const { data, error } = await withTimeout(
      client.from('historico').select('*').eq('casa_id', casaId).order('criado_em', { ascending: false }).limit(40),
      15000,
      'Tempo esgotado ao ler a atividade.'
    );
    if (error) throw error;
    State.historico = (data || []).map(historicoFromRow);
    renderHistorico();
    saveCache();
    if (manual) { if (souAdmin()) fetchConvites(); showToast('Atividade atualizada.'); }
  } catch (error) {
    console.warn('Atividade indisponível:', error);
    const container = document.getElementById('casa-historico');
    if (container && !State.historico.length) container.innerHTML = '<div class="admin-empty">Atividade indisponível. Rode o arquivo supabase_v2_1_casa.sql no Supabase.</div>';
  }
}

async function clearHouseData() {
  if (!souAdmin()) { showToast('Só o administrador pode apagar tudo.', 'error'); return; }
  if (!client || !navigator.onLine || offlineMode) { showToast('Precisa de internet para apagar tudo.', 'error'); return; }
  const typed = await askText({
    title: 'Apagar todos os dados da casa',
    message: `Isso apaga ${State.transactions.length} lançamentos, ${State.goals.length} metas e os orçamentos, para todo mundo, sem volta. Para confirmar, digite APAGAR.`,
    placeholder: 'APAGAR',
    okLabel: 'Apagar tudo',
    maxLength: 10
  });
  if (typed == null) return;
  if (typed.toUpperCase() !== 'APAGAR') { showToast('Não apaguei nada: a palavra não confere.', 'error'); return; }
  try {
    const { data, error } = await withTimeout(client.rpc('apagar_tudo_da_casa'), 30000, 'Tempo esgotado ao apagar.');
    if (error) throw error;
    queue = queue.filter(op => !['lancamentos', 'metas', 'orcamentos'].includes(op.table));
    saveQueue();
    State.transactions = [];
    State.goals = [];
    State.budgets = emptyBudgets();
    saveCache();
    renderAll();
    fetchHistorico();
    showToast(`Tudo apagado: ${data?.lancamentos ?? 0} lançamentos e ${data?.metas ?? 0} metas.`, 'success', 6000);
  } catch (error) {
    showToast(`Não consegui apagar: ${error?.message || error}`, 'error', 6000);
  }
}

function setAuthMode(mode = 'login') {
  const signup = mode === 'signup';
  document.getElementById('auth-form')?.classList.toggle('hidden', signup);
  document.getElementById('auth-signup-toggle')?.classList.toggle('hidden', signup);
  document.getElementById('signup-form')?.classList.toggle('hidden', !signup);
  safeSetText('auth-subtitle', signup ? 'Crie sua conta com o e-mail que recebeu o convite.' : 'Use o e-mail e a senha da sua conta.');
  safeSetText('auth-status', '');
  if (signup) setTimeout(() => document.getElementById('signup-name')?.focus(), 80);
}

function friendlySignupError(error) {
  const message = String(error?.message || error || '');
  if (/database error/i.test(message)) return 'Este e-mail não foi convidado para a casa. Peça ao administrador para convidar e tente de novo.';
  if (/already registered|already exists|already been registered/i.test(message)) return 'Este e-mail já tem conta. Toque em "Já tenho conta" e entre.';
  if (/signups? not allowed|signup is disabled/i.test(message)) return 'O cadastro está desligado no Supabase. O administrador precisa ligar "Allow new users to sign up".';
  if (/password/i.test(message)) return 'A senha precisa ter pelo menos 6 caracteres.';
  return friendlyAuthError(error);
}

async function submitSignup(event) {
  event?.preventDefault?.();
  const c = ensureClient();
  if (!c) return;
  if (!navigator.onLine) { safeSetText('auth-status', 'Sem internet no momento. Conecte-se para criar a conta.'); return; }
  const name = (document.getElementById('signup-name')?.value || '').trim();
  const email = normalizeEmail(document.getElementById('signup-email')?.value);
  const password = document.getElementById('signup-password')?.value || '';
  const confirm = document.getElementById('signup-confirm')?.value || '';
  if (!name) { safeSetText('auth-status', 'Digite seu nome.'); return; }
  if (!email) { safeSetText('auth-status', 'Digite o e-mail que recebeu o convite.'); return; }
  if (password.length < 6) { safeSetText('auth-status', 'A senha precisa ter pelo menos 6 caracteres.'); return; }
  if (password !== confirm) { safeSetText('auth-status', 'As senhas não conferem.'); return; }
  const button = document.getElementById('signup-submit-btn');
  if (button) button.disabled = true;
  safeSetText('auth-status', 'Criando sua conta...');
  try {
    const { data, error } = await withTimeout(
      c.auth.signUp({ email, password, options: { data: { name }, emailRedirectTo: `${location.origin}${location.pathname}` } }),
      25000,
      'Tempo esgotado ao criar a conta.'
    );
    if (error) throw error;
    if (data?.session?.user) { safeSetText('auth-status', 'Conta criada. Entrando...'); return; } // SIGNED_IN cuida do resto
    setAuthMode('login');
    const emailInput = document.getElementById('auth-email');
    if (emailInput) emailInput.value = email;
    safeSetText('auth-status', `Conta criada. Confirme pelo link que enviamos para ${email} e depois entre aqui.`);
  } catch (error) {
    safeSetText('auth-status', friendlySignupError(error));
  } finally {
    if (button) button.disabled = false;
  }
}

async function maybeAskName() {
  if (!me || !myMember) return;
  const prefix = normalizeEmail(me.email).split('@')[0];
  if (!prefix || myMember.nome !== prefix) return; // nome ainda é o pedaço do e-mail
  const key = `gplan2:nome_perguntado:${me.id}`;
  try {
    if (localStorage.getItem(key)) return;
    localStorage.setItem(key, '1');
  } catch (_) { /* ok */ }
  const sugestao = prefix.charAt(0).toUpperCase() + prefix.slice(1);
  const nome = await askText({ title: 'Como você quer aparecer?', message: 'Esse nome aparece nos lançamentos para a outra pessoa. Dá para mudar depois em Configurações, Perfil.', value: sugestao, placeholder: 'Seu nome', maxLength: 40 });
  if (!nome) return;
  State.profile.name = nome;
  myMember.nome = nome;
  const mine = State.members.find(m => m.userId === me.id);
  if (mine) mine.nome = nome;
  const input = document.getElementById('settings-name');
  if (input) input.value = nome;
  renderAll();
  enqueue({ table: 'membros', kind: 'update', match: { user_id: me.id }, patch: { nome } });
  showToast('Nome salvo!');
}

// ---------------------------------------------------------------------
// Início
// ---------------------------------------------------------------------
document.addEventListener('DOMContentLoaded', () => {
  safeSetText('app-version', APP_VERSION);
  initTxDatePicker();
  initReportDatePicker();
  populateAccountOptions();
  renderAll();
  renderNotifSettings();
  initAuth();

  window.addEventListener('online', () => {
    updateAuthConnectivityState();
    updateLiveIndicator();
    if (!me) return;
    if (offlineMode && ensureClient()) {
      // Voltou a internet: sai do modo cópia local e carrega de verdade.
      offlineMode = false;
      const c = ensureClient();
      c.auth.getSession().then(({ data }) => {
        if (data?.session?.user) bootstrapSession(data.session.user);
        else openLoginScreen('A internet voltou. Entre de novo para sincronizar.');
      }).catch(() => openLoginScreen('A internet voltou. Entre de novo para sincronizar.'));
      return;
    }
    setSyncStatus('Internet de volta. Enviando o que ficou guardado...', 'saving');
    flushQueue();
    if (realtimeStatus !== 'SUBSCRIBED') scheduleRealtimeRetry(500);
  });

  window.addEventListener('offline', () => {
    updateAuthConnectivityState();
    updateLiveIndicator();
    if (me) setSyncStatus('Sem internet. As alterações ficam guardadas neste aparelho.', 'warn', 'Nada se perde. Quando a conexão voltar, eu envio.');
  });

  let hiddenAt = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { hiddenAt = Date.now(); flushCacheNow(); return; }
    if (!me || offlineMode || !navigator.onLine) return;
    flushQueue();
    const awayMs = hiddenAt ? Date.now() - hiddenAt : 0;
    if (realtimeStatus !== 'SUBSCRIBED') scheduleRealtimeRetry(300);
    else if (awayMs > 60000) reloadFromCloud().catch(error => console.warn('Releitura ao voltar falhou:', error)); // muito tempo fora: o tempo real pode ter perdido algo
    if (awayMs > 60000 && 'serviceWorker' in navigator) navigator.serviceWorker.getRegistration().then(r => r?.update()).catch(() => null); // procura versão nova
  });
  window.addEventListener('pagehide', flushCacheNow);
  setupKeyboardWatch();
  setTimeout(hideSplash, 8000); // segurança: nunca deixar a tela de abertura presa

  if ('serviceWorker' in navigator) {
    let refreshing = false;
    const hadController = Boolean(navigator.serviceWorker.controller);
    const pageStartedAt = Date.now();
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      // Uma versão nova assumiu. Logo na abertura, recarrega sem ninguém notar
      // (a tela de abertura ainda está na frente); no meio do uso, só avisa e
      // deixa a pessoa escolher a hora, sem piscar a tela.
      if (refreshing || !hadController) return;
      if (Date.now() - pageStartedAt < 5000) { refreshing = true; window.location.reload(); return; }
      showUpdateToast();
    });
    navigator.serviceWorker.addEventListener('message', (event) => {
      const data = event.data || {};
      // O aviso chegou pela nuvem com o app na frente; se o tempo real estiver fora, mostra na tela.
      if (data.type === 'PUSH_VISTO' && data.dados?.title && realtimeStatus !== 'SUBSCRIBED') showToast(data.dados.body || '', 'info', 6000, { title: data.dados.title });
    });
    navigator.serviceWorker.register('sw.js').then(registration => {
      registration.update();
      if (registration.waiting) registration.waiting.postMessage({ type: 'SKIP_WAITING' });
      registration.addEventListener('updatefound', () => {
        const worker = registration.installing;
        if (!worker) return;
        worker.addEventListener('statechange', () => {
          if (worker.state === 'installed' && navigator.serviceWorker.controller) worker.postMessage({ type: 'SKIP_WAITING' });
        });
      });
    }).catch(error => console.log('Service worker não registrado:', error));
  }

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.dropdown') && !e.target.closest('[id^="dropdown-"]')) closeAllDropdowns();
    if (!e.target.closest('#dashboard-month-picker') && !e.target.closest('[data-dashboard-month-toggle]')) closeDashboardMonthPicker();
    if (!e.target.closest('#tx-month-picker') && !e.target.closest('[data-tx-month-toggle]')) closeTxMonthPicker();
    if (!e.target.closest('#report-month-picker') && !e.target.closest('[data-report-month-toggle]')) closeReportMonthPicker();
    if (!e.target.closest('#control-month-picker') && !e.target.closest('#dropdown-control-period') && !e.target.closest('[onclick*="control-period"]')) closeControlMonthPicker();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    closeAllDropdowns();
    closeDashboardMonthPicker();
    closeTxMonthPicker();
    closeReportMonthPicker();
    closeControlMonthPicker();
    toggleSidebar(false);
    closeModalTx();
    closeModalGoal();
    closeModalGoalAdd();
    closeDeleteModal();
    closeModalAccount();
    closeBalanceAdjust();
    document.getElementById('prompt-cancel')?.click();
  });
});
