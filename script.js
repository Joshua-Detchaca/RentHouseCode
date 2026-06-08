// ============================================
// DB CDOC Staycation — Booking Manager
// ============================================

const HOUSE_NAME = 'The House';
const BASE_RATE = 1200;
const BASE_GUESTS = 3;
const EXTRA_PER_HEAD = 200;
const MAX_GUESTS = 8;
const DOWNPAYMENT = 200;
const STANDARD_CHECKIN = '14:00';
const STANDARD_CHECKOUT = '12:00';
const STORAGE_KEY = 'bookings';
const SESSION_KEY = 'stayhaus_session';

// Team members — PIN is hashed at runtime and used as the Firebase Auth credential.
// To change a PIN: update the value here AND delete the old Firebase Auth user from
// Firebase Console → Authentication → Users (it will be auto-recreated on next login).
const TEAM = [
  { id: 'm1', name: 'Owner',   role: 'Owner',   pin: '2575', color: '#c2410c' },
  { id: 'm2', name: 'Manager', role: 'Manager', pin: '2575', color: '#1d4ed8' },
];

// Hashes a string with SHA-256 (same algorithm used in firebase.js).
async function sha256hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

const EVENT_COLORS = ['#c2410c','#1d4ed8','#15803d','#b45309','#7c3aed'];

let bookings = [];
let editingId = null;
let calendar = null;
let calendarInitialized = false;
let currentUser = null;
let selectedUserId = null;
let notifiedSet = new Set();

// ----- Storage layer -----
function isFirebaseReady() {
  return window.firebaseAPI && window.firebaseAPI.ready;
}

let firebaseUnsubscribe = null;

function setSyncStatus(state, label) {
  const dot = document.getElementById('syncDot');
  const lbl = document.getElementById('syncLabel');
  if (!dot || !lbl) return;
  dot.className = 'sync-dot' + (state === 'syncing' ? ' syncing' : state === 'error' ? ' error' : '');
  lbl.textContent = label || (state === 'syncing' ? 'Syncing…' : state === 'error' ? 'Offline' : 'Synced');
}

async function loadBookings() {
  setSyncStatus('syncing', 'Loading…');
  try {
    if (isFirebaseReady()) {
      const list = await window.firebaseAPI.load();
      if (list && list.length) {
        bookings = list;
      } else {
        bookings = [];
        await window.firebaseAPI.save(bookings);
      }
      setSyncStatus('ok', 'Cloud synced');
      // Backfill availability doc on every startup — ensures it's always accurate
      // even if bookings were created before availability syncing was added.
      await syncAvailabilityNow();

      if (firebaseUnsubscribe) firebaseUnsubscribe();
      firebaseUnsubscribe = window.firebaseAPI.subscribe((freshList) => {
        const myStamp = bookings.map(b => `${b.id}:${b.updatedAt||b.createdAt||0}`).sort().join('|');
        const newStamp = freshList.map(b => `${b.id}:${b.updatedAt||b.createdAt||0}`).sort().join('|');
        if (myStamp !== newStamp) {
          bookings = freshList;
          refreshAll();
          setSyncStatus('ok', 'Cloud synced');
          syncAvailabilityNow(); // Keep availability in sync when remote changes arrive
        }
      });
    } else {
      const raw = localStorage.getItem(STORAGE_KEY);
      bookings = raw ? JSON.parse(raw) : [];
      setSyncStatus('error', 'Local only');
    }
  } catch (e) {
    console.error('loadBookings error', e);
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      bookings = raw ? JSON.parse(raw) : [];
    } catch { bookings = []; }
    setSyncStatus('error', 'Load failed');
  }
}

async function saveBookings() {
  setSyncStatus('syncing', 'Saving…');
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(bookings)); } catch {}

  try {
    if (isFirebaseReady()) {
      await window.firebaseAPI.save(bookings);
      setSyncStatus('ok', 'Cloud synced');
      await syncAvailabilityNow();
    } else {
      setSyncStatus('error', 'Local only');
    }
  } catch (e) {
    console.error('saveBookings error', e);
    setSyncStatus('error', 'Sync failed');
  }
}

// Pushes accurate availability ranges to the public Firestore doc.
// Uses getStatus() so completed/past bookings are never marked as booked.
async function syncAvailabilityNow() {
  if (!isFirebaseReady()) return;
  const ranges = bookings
    .filter(b => getStatus(b) !== 'completed')
    .map(b => {
      const inDate = b.checkIn.slice(0, 10);
      let outDate = b.checkOut.slice(0, 10);
      if (outDate <= inDate) {
        const next = new Date(inDate);
        next.setDate(next.getDate() + 1);
        outDate = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}-${String(next.getDate()).padStart(2, '0')}`;
      }
      return { in: inDate, out: outDate };
    });
  try {
    await window.firebaseAPI.syncAvailability(ranges);
    // If the guest view is open, update it immediately without waiting for Firestore listener
    if (document.getElementById('guestView').classList.contains('active')) {
      guestRanges = ranges;
      renderGuestCal();
    }
  } catch (e) {
    console.warn('[Stayhaus] Availability sync failed:', e.message);
  }
}

async function pollForUpdates() { /* handled by Firebase onSnapshot */ }

// ----- Session / Auth -----
function loadSession() {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    return TEAM.find(u => u.id === data.userId) || null;
  } catch { return null; }
}

function saveSession(user) {
  localStorage.setItem(SESSION_KEY, JSON.stringify({ userId: user.id, at: Date.now() }));
}

async function logout() {
  localStorage.removeItem(SESSION_KEY);
  if (isFirebaseReady()) {
    try { await window.firebaseAPI.signOut(); } catch (e) { console.warn('signOut error', e); }
  }
  currentUser = null;
  location.reload();
}

function renderLoginUsers() {
  const wrap = document.getElementById('loginUsers');
  wrap.innerHTML = TEAM.map(u => `
    <button class="user-pick" onclick="pickUser('${u.id}')">
      <div class="user-avatar" style="background:${u.color};">${u.name.charAt(0)}</div>
      <div class="user-info">
        <div class="user-name">${escapeHtml(u.name)}</div>
        <div class="user-role">${escapeHtml(u.role)}</div>
      </div>
    </button>
  `).join('');
}

function pickUser(id) {
  selectedUserId = id;
  document.getElementById('loginUsers').style.display = 'none';
  document.getElementById('pinPrompt').style.display = 'block';
  setTimeout(() => document.getElementById('pinInput').focus(), 50);
}

function backToUsers() {
  selectedUserId = null;
  document.getElementById('loginUsers').style.display = 'grid';
  document.getElementById('pinPrompt').style.display = 'none';
  document.getElementById('pinInput').value = '';
  document.getElementById('pinError').style.display = 'none';
}

async function submitPin() {
  const pin  = document.getElementById('pinInput').value.trim();
  const user = TEAM.find(u => u.id === selectedUserId);
  if (!user) return backToUsers();

  const errEl = document.getElementById('pinError');
  const btn   = document.querySelector('#pinPrompt .btn-primary');
  errEl.style.display = 'none';
  if (btn) { btn.disabled = true; btn.textContent = 'Signing in…'; }

  // Compare entered PIN hash against stored PIN hash (PINs never compared as plain text)
  const [enteredHash, storedHash] = await Promise.all([
    sha256hex(pin),
    sha256hex(user.pin)
  ]);

  if (enteredHash !== storedHash) {
    errEl.textContent = 'Wrong PIN — try again';
    errEl.style.display = 'block';
    document.getElementById('pinInput').value = '';
    document.getElementById('pinInput').focus();
    if (btn) { btn.disabled = false; btn.textContent = 'Sign in'; }
    return;
  }

  // PIN correct — sign in to Firebase Auth so Firestore rules allow data access
  if (isFirebaseReady()) {
    try {
      await window.firebaseAPI.signIn(user.id, pin);
    } catch (e) {
      if (e.code === 'wrong-pin') {
        errEl.textContent = 'Wrong PIN — try again';
        errEl.style.display = 'block';
        document.getElementById('pinInput').value = '';
        document.getElementById('pinInput').focus();
        if (btn) { btn.disabled = false; btn.textContent = 'Sign in'; }
        return;
      }
      // Firebase Auth failed for a non-PIN reason — allow local-only access
      console.warn('[Stayhaus] Firebase Auth error:', e.message);
    }
  }

  if (btn) { btn.disabled = false; btn.textContent = 'Sign in'; }
  saveSession(user);
  currentUser = user;
  startApp();
}

function applyUserChip(user) {
  document.getElementById('userChip').style.display = 'flex';
  const av = document.getElementById('userAvatar');
  av.textContent = user.name.charAt(0);
  av.style.background = user.color;
  document.getElementById('userName').textContent = user.name;
  document.getElementById('userRole').textContent = user.role;
}

function uid() { return 'b_' + Math.random().toString(36).slice(2,10); }

// ----- Pricing -----
function calcNights(checkIn, checkOut) {
  const inD = new Date(checkIn.slice(0,10) + 'T00:00:00');
  const outD = new Date(checkOut.slice(0,10) + 'T00:00:00');
  const nights = Math.round((outD - inD) / 86400000);
  return Math.max(1, nights);
}

function calcPrice(checkIn, checkOut, guests) {
  const nights = calcNights(checkIn, checkOut);
  const extraHeads = Math.max(0, (guests || 1) - BASE_GUESTS);
  const base = BASE_RATE * nights;
  const extras = extraHeads * EXTRA_PER_HEAD * nights;
  return { nights, extraHeads, base, extras, total: base + extras };
}

function fmtPHP(n) {
  return '₱' + n.toLocaleString('en-PH');
}

// ----- Status calculation -----
function getStatus(b) {
  const now = new Date();
  const cin = new Date(b.checkIn);
  const cout = new Date(b.checkOut);
  if (b.completed) return 'completed';
  if (now < cin) return 'upcoming';
  if (now >= cin && now < cout) return 'active';
  return 'completed';
}

function findBookingConflict(checkIn, checkOut, ignoreId = null) {
  if (new Date(checkOut) <= new Date(checkIn)) return { invalid: true };
  return bookings.find(b =>
    b.id !== ignoreId &&
    !b.completed &&
    getStatus(b) !== 'completed' &&
    !(new Date(checkOut) <= new Date(b.checkIn) || new Date(checkIn) >= new Date(b.checkOut))
  );
}

function isBookingRangeAvailable(checkIn, checkOut, ignoreId = null) {
  return !findBookingConflict(checkIn, checkOut, ignoreId);
}

// ----- Date helpers -----
function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}
function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}
function fmtDateTime(iso) { return `${fmtDate(iso)} · ${fmtTime(iso)}`; }

// ----- Rendering: Stats -----
function renderStats() {
  const active = bookings.filter(b => getStatus(b) === 'active').length;
  const upcoming = bookings.filter(b => getStatus(b) === 'upcoming').length;
  const total = bookings.length;
  const _t = new Date();
  const todayStr = `${_t.getFullYear()}-${String(_t.getMonth()+1).padStart(2,'0')}-${String(_t.getDate()).padStart(2,'0')}`;
  const checkInsToday = bookings.filter(b => b.checkIn.startsWith(todayStr)).length;
  const checkOutsToday = bookings.filter(b => b.checkOut.startsWith(todayStr) && !b.completed).length;
  const isOccupied = active > 0;

  const totalRevenue = bookings.reduce((sum, b) =>
    sum + calcPrice(b.checkIn, b.checkOut, b.guests).total, 0);
  const dpPending = bookings.filter(b => !b.downpaymentPaid && getStatus(b) !== 'completed').length;

  const html = `
    <div class="stat-card">
      <div class="stat-label">Total bookings</div>
      <div class="stat-value">${total}</div>
      <div class="stat-foot"><span class="stat-dot blue"></span>All time</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">House status</div>
      <div class="stat-value" style="color:${isOccupied ? 'var(--red)' : 'var(--green)'};">${isOccupied ? 'Occupied' : 'Available'}</div>
      <div class="stat-foot"><span class="stat-dot ${isOccupied ? 'red' : ''}"></span>${isOccupied ? 'Guests checked in' : 'Ready to book'}</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">Upcoming check-ins</div>
      <div class="stat-value">${upcoming}</div>
      <div class="stat-foot"><span class="stat-dot amber"></span>${checkInsToday} today</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">Check-outs today</div>
      <div class="stat-value">${checkOutsToday}</div>
      <div class="stat-foot"><span class="stat-dot amber"></span>Pending departure</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">DP pending</div>
      <div class="stat-value" style="color:${dpPending > 0 ? 'var(--amber)' : 'var(--green)'};">${dpPending}</div>
      <div class="stat-foot"><span class="stat-dot ${dpPending > 0 ? 'amber' : ''}"></span>₱200 each</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">Total revenue</div>
      <div class="stat-value" style="font-size:30px;">${fmtPHP(totalRevenue)}</div>
      <div class="stat-foot"><span class="stat-dot"></span>From all bookings</div>
    </div>
  `;
  document.getElementById('statsGrid').innerHTML = html;

  document.getElementById('todayDate').textContent = new Date().toLocaleDateString('en-US',
    { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
}

// ----- Rendering: Reminders -----
function renderReminders() {
  const now = new Date();
  const in7 = new Date(); in7.setDate(in7.getDate()+7);
  const todayStr = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`;

  const upcoming = bookings
    .filter(b => { const d = new Date(b.checkIn); return d >= now && d <= in7 && getStatus(b) === 'upcoming'; })
    .sort((a,b) => new Date(a.checkIn) - new Date(b.checkIn))
    .slice(0,6);

  const outs = bookings
    .filter(b => b.checkOut.startsWith(todayStr) && !b.completed)
    .sort((a,b) => new Date(a.checkOut) - new Date(b.checkOut));

  const renderList = (list, type) => {
    if (!list.length) return `<div style="color:var(--ink-muted);font-size:14px;padding:12px 0;">Nothing scheduled.</div>`;
    return list.map(b => `
      <div class="reminder">
        <div class="reminder-time">${fmtTime(type==='in'?b.checkIn:b.checkOut)}</div>
        <div class="reminder-content">
          <div class="reminder-customer">${escapeHtml(b.name)}</div>
          <div class="reminder-detail">${b.guests} guest${b.guests>1?'s':''} · ${fmtDate(type==='in'?b.checkIn:b.checkOut)}</div>
        </div>
      </div>
    `).join('');
  };

  document.getElementById('upcomingCheckIns').innerHTML = renderList(upcoming, 'in');
  document.getElementById('upcomingCheckOuts').innerHTML = renderList(outs, 'out');
}

// ----- Rendering: Calendar -----
function initCalendar() {
  const el = document.getElementById('calendar');
  calendar = new FullCalendar.Calendar(el, {
    // Using the FullCalendar global build — avoid referencing plugin symbols
    // which may not be present on the global bundle in some builds.
    initialView: 'dayGridMonth',
    height: 'auto',
    headerToolbar: { left: 'prev,next today', center: 'title', right: 'dayGridMonth,timeGridWeek' },
    events: getCalendarEvents(),
    dateClick: (info) => openModal(null, info.dateStr),
    eventClick: (info) => openModal(info.event.id),
    dayCellDidMount: paintDayCell,
    eventDidMount: (info) => {
      info.el.title = info.event.title + ' · ' + (info.event.extendedProps.room || '');
    },
    dayMaxEventRows: 4,
    moreLinkClick: 'popover'
  });

  calendar.render();

  window.addEventListener('resize', () => { try { calendar.updateSize(); } catch (e) {} });

  el.addEventListener('click', (ev) => {
    const btn = ev.target.closest('.fc-button');
    if (!btn) return;
    setTimeout(() => { try { calendar.updateSize(); } catch (e) {} }, 60);
  });
}

function getCalendarEvents() {
  return bookings.filter(b => !b.completed || getStatus(b) === 'active').map((b, i) => {
    const color = EVENT_COLORS[i % EVENT_COLORS.length];
    return {
      id: b.id,
      title: `${b.name} · ${b.guests} pax`,
      start: b.checkIn,
      end: b.checkOut,
      backgroundColor: color,
      textColor: '#fff'
    };
  });
}

function paintDayCell(arg) {
  const dateStr = arg.date.toISOString().slice(0,10);
  let booked = false;
  for (const b of bookings) {
    if (b.completed || getStatus(b) === 'completed') continue;
    const inDate = b.checkIn.slice(0,10);
    const outDate = b.checkOut.slice(0,10);
    if (dateStr >= inDate && dateStr < outDate) { booked = true; break; }
  }
  arg.el.classList.remove('day-available','day-booked','day-partial');
  arg.el.classList.add(booked ? 'day-booked' : 'day-available');
}

function refreshCalendar() {
  if (!calendar) return;
  calendar.removeAllEvents();
  getCalendarEvents().forEach(e => calendar.addEvent(e));
  calendar.render();
}

// ----- Rendering: Bookings table -----
function renderBookings() {
  const q = document.getElementById('searchInput').value.trim().toLowerCase();
  const fDate = document.getElementById('filterDate').value;
  const fStatus = document.getElementById('filterStatus').value;

  let list = bookings.filter(b => getStatus(b) !== 'completed')
    .sort((a,b) => new Date(b.checkIn) - new Date(a.checkIn));

  if (q) {
    list = list.filter(b =>
      b.name.toLowerCase().includes(q) ||
      (b.email||'').toLowerCase().includes(q)
    );
  }
  if (fDate) {
    list = list.filter(b => {
      const inD = b.checkIn.slice(0,10);
      const outD = b.checkOut.slice(0,10);
      return fDate >= inD && fDate <= outD;
    });
  }
  if (fStatus) {
    list = list.filter(b => getStatus(b) === fStatus);
  }

  const tbody = document.getElementById('bookingsBody');
  if (!list.length) {
    tbody.innerHTML = `<tr><td colspan="7"><div class="empty"><div class="empty-title">No bookings found</div><div>Try adjusting your filters or create a new booking.</div></div></td></tr>`;
    return;
  }

  tbody.innerHTML = list.map(b => {
    const status = getStatus(b);
    const price = calcPrice(b.checkIn, b.checkOut, b.guests);
    const dp = b.downpaymentPaid
      ? '<span class="pay-badge paid">DP paid</span>'
      : '<span class="pay-badge unpaid">DP pending</span>';
    return `
      <tr>
        <td class="customer-cell" data-label="Customer">
          ${escapeHtml(b.name)}
          <small>${escapeHtml(b.phone || '')}</small>
        </td>
        <td data-label="Check-in">${fmtDateTime(b.checkIn)}</td>
        <td data-label="Check-out">${fmtDateTime(b.checkOut)}</td>
        <td data-label="Guests">${b.guests || 1}</td>
        <td data-label="Total" style="font-weight:600;">${fmtPHP(price.total)}<br>${dp}</td>
        <td data-label="Status"><span class="badge ${status}">${status}</span></td>
        <td data-label="Actions">
          <div class="row-actions">
            <button class="icon-btn" onclick="openModal('${b.id}')" title="Edit">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
            </button>
            <button class="icon-btn danger" onclick="confirmDelete('${b.id}')" title="Delete">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
            </button>
            <button class="icon-btn" onclick="downloadReceipt('${b.id}')" title="Download Receipt">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
            </button>
          </div>
        </td>
      </tr>
    `;
  }).join('');
}

function renderHistory() {
  const list = bookings.filter(b => getStatus(b) === 'completed')
    .sort((a,b) => new Date(b.checkOut) - new Date(a.checkOut));
  const tbody = document.getElementById('historyBody');
  if (!list.length) {
    tbody.innerHTML = `<tr><td colspan="7"><div class="empty"><div class="empty-title">No history yet</div><div>Completed bookings will appear here.</div></div></td></tr>`;
    return;
  }
  tbody.innerHTML = list.map(b => {
    const price = calcPrice(b.checkIn, b.checkOut, b.guests);
    return `
    <tr>
      <td class="customer-cell" data-label="Customer">${escapeHtml(b.name)}<small>${escapeHtml(b.phone||'')}</small></td>
      <td data-label="Check-in">${fmtDateTime(b.checkIn)}</td>
      <td data-label="Check-out">${fmtDateTime(b.checkOut)}</td>
      <td data-label="Guests">${b.guests || 1}</td>
      <td data-label="Total" style="font-weight:600;">${fmtPHP(price.total)}</td>
      <td data-label="Status"><span class="badge completed">completed</span></td>
      <td data-label="Actions">
        <button class="icon-btn danger" onclick="confirmDelete('${b.id}')" title="Delete">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
        </button>
      </td>
    </tr>
  `;}).join('');
}

// ----- Booking mini calendar -----
let bookingCalYear = new Date().getFullYear();
let bookingCalMonth = new Date().getMonth();

function renderBookingCal() {
  const year = bookingCalYear;
  const month = bookingCalMonth;
  const firstDow = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const daysInPrev = new Date(year, month, 0).getDate();
  const _now = new Date();
  const today = `${_now.getFullYear()}-${String(_now.getMonth()+1).padStart(2,'0')}-${String(_now.getDate()).padStart(2,'0')}`;

  const inDate = document.getElementById('f_in_date').value;
  const outDate = document.getElementById('f_out_date').value;

  document.getElementById('bookingCalTitle').textContent =
    new Date(year, month).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });

  const bookedRanges = bookings
    .filter(b => b.id !== editingId && !b.completed && getStatus(b) !== 'completed')
    .map(b => ({ in: b.checkIn.slice(0, 10), out: b.checkOut.slice(0, 10) }));

  function isBooked(d) {
    return bookedRanges.some(r => r.in === r.out ? d === r.in : d >= r.in && d < r.out);
  }

  let html = '';

  for (let i = firstDow - 1; i >= 0; i--) {
    html += `<div class="bk-cal-day other">${daysInPrev - i}</div>`;
  }

  for (let d = 1; d <= daysInMonth; d++) {
    const ds = `${year}-${String(month + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const booked = isBooked(ds);
    const past = ds < today;

    let cls = 'bk-cal-day';
    if (booked) cls += ' bk-booked';
    else if (past) cls += ' bk-past';
    else cls += ' bk-available';

    if (ds === today) cls += ' bk-today';
    if (ds === inDate) cls += ' bk-start';
    if (ds === outDate) cls += ' bk-end';
    if (inDate && outDate && ds > inDate && ds < outDate) cls += ' bk-range';

    const inTime = document.getElementById('f_in_time').value || STANDARD_CHECKIN;
    const outTime = document.getElementById('f_out_time').value || STANDARD_CHECKOUT;
    let clickable = !past;

    if (!inDate || (inDate && outDate) || ds < inDate) {
      clickable = clickable && !booked;
    } else {
      clickable = clickable && isBookingRangeAvailable(
        `${inDate}T${inTime}`,
        `${ds}T${outTime}`,
        editingId
      );
    }

    html += `<div class="${cls}"${clickable ? ` onclick="bookingCalClick('${ds}')" role="button" tabindex="0"` : ''}>${d}</div>`;
  }

  const totalCells = firstDow + daysInMonth;
  const remainder = totalCells % 7 === 0 ? 0 : 7 - (totalCells % 7);
  for (let i = 1; i <= remainder; i++) {
    html += `<div class="bk-cal-day other">${i}</div>`;
  }

  document.getElementById('bookingCalGrid').innerHTML = html;

  const resetBtn = `<button type="button" onclick="bookingCalReset()" style="float:right;background:none;border:none;cursor:pointer;font-size:11px;color:var(--red);font-family:var(--font-sans);padding:0;">✕ Clear</button>`;
  let summary = 'Tap a date to set check-in';
  if (inDate && !outDate) {
    summary = `${resetBtn}Check-in: <strong>${fmtDate(inDate + 'T12:00')}</strong> &mdash; now tap check-out date`;
  } else if (inDate && outDate) {
    const nights = calcNights(`${inDate}T12:00`, `${outDate}T12:00`);
    summary = `${resetBtn}Check-in: <strong>${fmtDate(inDate + 'T12:00')}</strong> &rarr; Check-out: <strong>${fmtDate(outDate + 'T12:00')}</strong> &nbsp;·&nbsp; ${nights} night${nights > 1 ? 's' : ''}`;
  }
  document.getElementById('bookingCalSelection').innerHTML = summary;
}

function bookingCalClick(dateStr) {
  const inDate = document.getElementById('f_in_date').value;
  const outDate = document.getElementById('f_out_date').value;

  if (!inDate || (inDate && outDate) || dateStr < inDate) {
    document.getElementById('f_in_date').value = dateStr;
    document.getElementById('f_out_date').value = '';
  } else {
    document.getElementById('f_out_date').value = dateStr;
  }

  renderBookingCal();
  updatePricePreview();
}

function bookingCalPrev() {
  bookingCalMonth--;
  if (bookingCalMonth < 0) { bookingCalMonth = 11; bookingCalYear--; }
  renderBookingCal();
}

function bookingCalNext() {
  bookingCalMonth++;
  if (bookingCalMonth > 11) { bookingCalMonth = 0; bookingCalYear++; }
  renderBookingCal();
}

function bookingCalReset() {
  document.getElementById('f_in_date').value = '';
  document.getElementById('f_out_date').value = '';
  renderBookingCal();
  updatePricePreview();
}

// ----- Modal -----
function openModal(id, prefillDate) {
  editingId = id || null;
  const modal = document.getElementById('bookingModal');
  const title = document.getElementById('modalTitle');
  const sub = document.getElementById('modalSub');
  const delBtn = document.getElementById('deleteBtn');
  const coBtn = document.getElementById('checkoutBtn');

  if (id) {
    const b = bookings.find(x => x.id === id);
    if (!b) return;
    title.textContent = 'Edit booking';
    sub.textContent = `Status: ${getStatus(b)}`;
    document.getElementById('f_name').value = b.name || '';
    document.getElementById('f_phone').value = b.phone || '';
    document.getElementById('f_guests').value = b.guests || 1;
    document.getElementById('f_in_date').value = b.checkIn.slice(0,10);
    document.getElementById('f_in_time').value = b.checkIn.slice(11,16);
    document.getElementById('f_out_date').value = b.checkOut.slice(0,10);
    document.getElementById('f_out_time').value = b.checkOut.slice(11,16);
    document.getElementById('f_notes').value = b.notes || '';
    document.getElementById('f_downpayment_paid').checked = !!b.downpaymentPaid;
    delBtn.style.display = 'inline-flex';
    coBtn.style.display = getStatus(b) !== 'completed' ? 'inline-flex' : 'none';
  } else {
    title.textContent = 'New booking';
    sub.textContent = prefillDate ? `for ${fmtDate(prefillDate + 'T12:00')}` : '';
    ['f_name','f_phone','f_notes'].forEach(fid => document.getElementById(fid).value = '');
    document.getElementById('f_downpayment_paid').checked = false;
    document.getElementById('f_guests').value = 2;
    document.getElementById('f_in_time').value = STANDARD_CHECKIN;
    document.getElementById('f_out_time').value = STANDARD_CHECKOUT;
    if (prefillDate) {
      document.getElementById('f_in_date').value = prefillDate;
      const [py, pm, pd] = prefillDate.split('-').map(Number);
      const next = new Date(py, pm - 1, pd + 1);
      document.getElementById('f_out_date').value = `${next.getFullYear()}-${String(next.getMonth()+1).padStart(2,'0')}-${String(next.getDate()).padStart(2,'0')}`;
    } else {
      document.getElementById('f_in_date').value = '';
      document.getElementById('f_out_date').value = '';
    }
    delBtn.style.display = 'none';
    coBtn.style.display = 'none';
  }

  const inVal = document.getElementById('f_in_date').value;
  const calBase = inVal ? new Date(inVal + 'T12:00') : new Date();
  bookingCalYear = calBase.getFullYear();
  bookingCalMonth = calBase.getMonth();

  updatePricePreview();
  renderBookingCal();
  modal.classList.add('active');
}

function updatePricePreview() {
  const inDate = document.getElementById('f_in_date').value;
  const inTime = document.getElementById('f_in_time').value || STANDARD_CHECKIN;
  const outDate = document.getElementById('f_out_date').value;
  const outTime = document.getElementById('f_out_time').value || STANDARD_CHECKOUT;
  const guests = parseInt(document.getElementById('f_guests').value) || 1;

  if (!inDate || !outDate) {
    document.getElementById('priceTotal').textContent = '₱0';
    document.getElementById('priceBreakdown').textContent = 'Set check-in and check-out dates';
    return;
  }
  const checkIn = `${inDate}T${inTime}`;
  const checkOut = `${outDate}T${outTime}`;
  if (new Date(checkOut) <= new Date(checkIn)) {
    document.getElementById('priceTotal').textContent = '₱0';
    document.getElementById('priceBreakdown').textContent = 'Check-out must be after check-in';
    return;
  }
  const p = calcPrice(checkIn, checkOut, guests);
  document.getElementById('priceTotal').textContent = fmtPHP(p.total);
  let breakdown = `${p.nights} night${p.nights>1?'s':''} × ₱${BASE_RATE.toLocaleString('en-PH')}`;
  if (p.extraHeads > 0) {
    breakdown += ` + ${p.extraHeads} extra guest${p.extraHeads>1?'s':''} × ₱${EXTRA_PER_HEAD} × ${p.nights} night${p.nights>1?'s':''}`;
  }
  document.getElementById('priceBreakdown').textContent = breakdown;
}

function closeModal() {
  document.getElementById('bookingModal').classList.remove('active');
  editingId = null;
}

async function saveBooking() {
  const name = document.getElementById('f_name').value.trim();
  const guests = parseInt(document.getElementById('f_guests').value) || 1;
  const inDate = document.getElementById('f_in_date').value;
  const inTime = document.getElementById('f_in_time').value;
  const outDate = document.getElementById('f_out_date').value;
  const outTime = document.getElementById('f_out_time').value;

  if (!name) return toast('Missing name', 'Customer name is required.', 'danger');
  if (guests < 1 || guests > MAX_GUESTS) {
    return toast('Invalid guest count', `Guests must be between 1 and ${MAX_GUESTS}.`, 'danger');
  }
  if (!inDate || !outDate) return toast('Missing dates', 'Check-in and check-out required.', 'danger');

  const checkIn = `${inDate}T${inTime || STANDARD_CHECKIN}`;
  const checkOut = `${outDate}T${outTime || STANDARD_CHECKOUT}`;

  if (new Date(checkOut) <= new Date(checkIn)) {
    return toast('Invalid dates', 'Check-out must be after check-in.', 'danger');
  }

  const conflict = bookings.find(b =>
    b.id !== editingId &&
    getStatus(b) !== 'completed' &&
    !(new Date(checkOut) <= new Date(b.checkIn) || new Date(checkIn) >= new Date(b.checkOut))
  );
  if (conflict) {
    return toast('Date conflict', `The house is already booked by ${conflict.name} during this period.`, 'warning');
  }

  const data = {
    name,
    phone: document.getElementById('f_phone').value.trim(),
    room: HOUSE_NAME,
    guests,
    checkIn, checkOut,
    notes: document.getElementById('f_notes').value.trim(),
    downpaymentPaid: document.getElementById('f_downpayment_paid').checked,
    updatedAt: Date.now(),
    updatedBy: currentUser ? currentUser.id : null
  };

  const price = calcPrice(checkIn, checkOut, guests);

  if (editingId) {
    const idx = bookings.findIndex(b => b.id === editingId);
    bookings[idx] = { ...bookings[idx], ...data };
    await saveBookings();
    toast('Booking updated', `${name}'s reservation saved — ${fmtPHP(price.total)} total.`, 'success');
  } else {
    bookings.push({
      id: uid(),
      ...data,
      createdAt: Date.now(),
      createdBy: currentUser ? currentUser.id : null
    });
    await saveBookings();
    const dpNote = data.downpaymentPaid ? '' : ' · ₱200 downpayment pending';
    toast('Booking created', `${name} booked — ${fmtPHP(price.total)}${dpNote}.`, 'success');
  }
  closeModal();
  refreshAll();
}

async function confirmDelete(id) {
  const b = bookings.find(x => x.id === id);
  if (!b) return;
  if (!confirm(`Delete booking for ${b.name}? This frees up the dates and cannot be undone.`)) return;
  bookings = bookings.filter(x => x.id !== id);
  await saveBookings();
  toast('Booking removed', `${b.name}'s reservation has been cleared.`, 'success');
  refreshAll();
}

async function checkoutBooking() {
  if (!editingId) return;
  const b = bookings.find(x => x.id === editingId);
  if (!b) return;
  b.completed = true;
  b.completedAt = Date.now();
  b.updatedAt = Date.now();
  await saveBookings();
  toast('Checkout complete', `${b.name} has checked out. House is now available.`, 'success');
  closeModal();
  refreshAll();
}

// ----- Toasts / Notifications -----
function toast(title, msg, type = 'info') {
  const wrap = document.getElementById('toasts');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  const icon = type === 'success'
    ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 6 9 17l-5-5"/></svg>'
    : type === 'warning'
    ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 9v4M12 17h.01M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/></svg>'
    : type === 'danger'
    ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M15 9l-6 6M9 9l6 6"/></svg>'
    : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/></svg>';
  el.innerHTML = `
    <div class="toast-icon">${icon}</div>
    <div class="toast-body">
      <div class="toast-title">${escapeHtml(title)}</div>
      <div class="toast-msg">${escapeHtml(msg)}</div>
    </div>
  `;
  wrap.appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transform = 'translateX(20px)'; el.style.transition = 'all 0.3s'; }, 5000);
  setTimeout(() => el.remove(), 5400);
}

// ----- Check upcoming events for notifications -----
function checkNotifications() {
  const now = new Date();
  bookings.forEach(b => {
    if (b.completed) return;
    const cin = new Date(b.checkIn);
    const cout = new Date(b.checkOut);
    const minsToCheckin = (cin - now) / 60000;
    const minsToCheckout = (cout - now) / 60000;

    const inKey = `in_${b.id}`;
    const outKey = `out_${b.id}`;

    if (minsToCheckin > 0 && minsToCheckin <= 120 && !notifiedSet.has(inKey)) {
      toast('Check-in soon', `${b.name} arrives at ${fmtTime(b.checkIn)} (${b.guests} guests).`, 'warning');
      notifiedSet.add(inKey);
    }
    if (minsToCheckout > 0 && minsToCheckout <= 120 && !notifiedSet.has(outKey)) {
      toast('Check-out soon', `${b.name} departs at ${fmtTime(b.checkOut)}.`, 'warning');
      notifiedSet.add(outKey);
    }
    if (now > cout && !b.completed) {
      const compKey = `done_${b.id}`;
      if (!notifiedSet.has(compKey)) {
        toast('Booking completed', `${b.name}'s stay has ended.`, 'success');
        notifiedSet.add(compKey);
      }
    }
  });
}

// ----- Receipt Generation -----
function downloadReceipt(bookingId) {
  const booking = bookings.find(b => b.id === bookingId);
  if (!booking) return toast('Error', 'Booking not found', 'danger');

  const price = calcPrice(booking.checkIn, booking.checkOut, booking.guests);
  const nights = price.nights;
  const scheduleDate = new Date(booking.checkIn).toLocaleDateString('en-US', {
    month: 'long', day: 'numeric', year: 'numeric'
  });

  // Generate receipt HTML
  const receiptHtml = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="UTF-8">
      <title>Receipt - ${booking.name}</title>
      <style>
        body {
          font-family: 'Courier New', monospace;
          background: white;
          color: #1a1a1a;
          margin: 0;
          padding: 20px;
          line-height: 1.6;
        }
        .receipt-container {
          max-width: 600px;
          margin: 0 auto;
          border: 2px solid #1a1a1a;
          padding: 40px;
          background: white;
        }
        .date-line {
          margin-bottom: 40px;
          font-weight: bold;
          font-size: 14px;
        }
        .date-line u {
          text-decoration: underline;
        }
        .title {
          text-align: center;
          font-size: 24px;
          font-weight: bold;
          margin: 40px 0;
          letter-spacing: 2px;
        }
        .content {
          margin: 40px 0;
          font-size: 14px;
          line-height: 1.8;
        }
        .content strong {
          font-weight: bold;
        }
        .footer {
          margin-top: 80px;
          text-align: right;
          font-size: 14px;
        }
        .signature-line {
          margin-top: 40px;
          border-top: 1px solid #1a1a1a;
          padding-top: 10px;
          text-align: center;
        }
      </style>
    </head>
    <body>
      <div class="receipt-container">
        <div class="date-line">
          DATE: <u>${scheduleDate}</u>
        </div>
        
        <div class="title">
          ACKNOWLEDGMENT RECEIPT
        </div>
        
        <div class="content">
          <p>
            Received from <strong>${escapeHtml(booking.name)}</strong>, The amount of <strong>${fmtPHP(price.total)}</strong>. 
            Payment for ${nights} day${nights > 1 ? 's' : ''} ${escapeHtml(booking.room || 'The House')}.
          </p>
        </div>
        
        <div class="footer">
          <div class="signature-line">
            ${escapeHtml(currentUser ? currentUser.name : 'Owner')}<br>
            Owner
          </div>
        </div>
      </div>
    </body>
    </html>
  `;

  // Open in new window and trigger download
  const printWindow = window.open('', '_blank');
  printWindow.document.write(receiptHtml);
  printWindow.document.close();
  
  // Give the window a moment to load, then trigger print dialog
  setTimeout(() => {
    printWindow.print();
  }, 250);
  
  toast('Receipt opened', 'A new window opened with the receipt. Use Print or Save as PDF from the print dialog.', 'success');
}

// ----- Utilities -----
function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
}

function refreshAll() {
  renderStats();
  renderReminders();
  renderBookings();
  renderHistory();
  refreshCalendar();
}

// ----- Guest / Customer View -----
let guestCalYear  = new Date().getFullYear();
let guestCalMonth = new Date().getMonth();
let guestRanges   = []; // { in, out } date strings only — no personal info

function enterGuestMode() {
  const loginEl = document.getElementById('loginScreen');
  const guestEl = document.getElementById('guestView');
  if (loginEl) loginEl.classList.remove('active');
  if (guestEl) {
    guestEl.classList.add('active');
    window.location.hash = 'availability';
    guestCalYear  = new Date().getFullYear();
    guestCalMonth = new Date().getMonth();
    renderGuestCal();
    loadGuestAvailability();
  } else {
    // If guest view isn't embedded in this page, open the standalone preview
    window.location.href = 'customer.html';
  }
}

function exitGuestMode() {
  document.getElementById('guestView').classList.remove('active');
  history.replaceState(null, '', window.location.pathname);
  if (!currentUser) {
    renderLoginUsers();
    document.getElementById('loginScreen').classList.add('active');
  }
}

async function loadGuestAvailability() {
  if (!isFirebaseReady()) {
    // No Firebase — try localStorage first, otherwise load demo guest ranges
    const stored = localStorage.getItem('stayhaus_availability');
    if (stored) {
      try {
        guestRanges = JSON.parse(stored);
      } catch (e) {
        guestRanges = [];
      }
    }
    if (!guestRanges || !guestRanges.length) {
      guestRanges = [
        { in: '2026-06-09', out: '2026-06-13' },
        { in: '2026-06-15', out: '2026-06-18' },
        { in: '2026-06-20', out: '2026-06-25' }
      ];
    }
    renderGuestCal();
    return;
  }
  // Show a subtle loading state in the grid while we fetch
  document.getElementById('guestCalGrid').innerHTML =
    '<div style="grid-column:1/-1;text-align:center;padding:28px 0;color:var(--ink-muted);font-size:13px;">Loading availability…</div>';
  try {
    guestRanges = await window.firebaseAPI.loadAvailability();
    renderGuestCal();
    // Subscribe so the calendar updates instantly when admin creates or deletes a booking
    window.firebaseAPI.subscribeAvailability(fresh => {
      guestRanges = fresh;
      renderGuestCal();
    });
  } catch (e) {
    console.warn('[Guest] Could not load availability:', e.message);
    renderGuestCal(); // Render anyway so calendar is usable
  }
}

function renderGuestCal() {
  const now   = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`;
  const firstDow    = new Date(guestCalYear, guestCalMonth, 1).getDay();
  const daysInMonth = new Date(guestCalYear, guestCalMonth + 1, 0).getDate();
  const daysInPrev  = new Date(guestCalYear, guestCalMonth, 0).getDate();

  document.getElementById('guestCalTitle').textContent =
    new Date(guestCalYear, guestCalMonth).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });

  function isBooked(ds) {
    return guestRanges.some(r => r.in === r.out ? ds === r.in : ds >= r.in && ds < r.out);
  }

  let html = '';

  for (let i = firstDow - 1; i >= 0; i--) {
    html += `<div class="guest-day other">${daysInPrev - i}</div>`;
  }

  for (let d = 1; d <= daysInMonth; d++) {
    const ds = `${guestCalYear}-${String(guestCalMonth+1).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
    const isPast  = ds < today;
    const isToday = ds === today;
    const booked  = !isPast && isBooked(ds);

    let cls = 'guest-day';
    if (isPast)       cls += ' past';
    else if (booked)  cls += ' booked';
    else              cls += ' avail';
    if (isToday)      cls += ' today';

    html += `<div class="${cls}">${d}</div>`;
  }

  const totalCells = firstDow + daysInMonth;
  const remainder  = totalCells % 7 === 0 ? 0 : 7 - (totalCells % 7);
  for (let i = 1; i <= remainder; i++) {
    html += `<div class="guest-day other">${i}</div>`;
  }

  document.getElementById('guestCalGrid').innerHTML = html;
}

function guestCalPrev() {
  guestCalMonth--;
  if (guestCalMonth < 0) { guestCalMonth = 11; guestCalYear--; }
  renderGuestCal();
}

function guestCalNext() {
  guestCalMonth++;
  if (guestCalMonth > 11) { guestCalMonth = 0; guestCalYear++; }
  renderGuestCal();
}

function guestGoToday() {
  const now = new Date();
  guestCalYear  = now.getFullYear();
  guestCalMonth = now.getMonth();
  renderGuestCal();
}

// ----- Share modal -----
function openShareModal() {
  const url = window.location.origin + window.location.pathname + '#availability';
  document.getElementById('shareUrlInput').value = url;
  document.getElementById('shareCopyBtn').textContent = 'Copy';
  document.getElementById('shareModal').classList.add('active');
  document.getElementById('sidebar').classList.remove('open');
  document.getElementById('sidebarOverlay').classList.remove('active');
}

function closeShareModal() {
  document.getElementById('shareModal').classList.remove('active');
}

function copyShareUrl() {
  const input = document.getElementById('shareUrlInput');
  navigator.clipboard.writeText(input.value).then(() => {
    const btn = document.getElementById('shareCopyBtn');
    btn.textContent = 'Copied!';
    setTimeout(() => { btn.textContent = 'Copy'; }, 2000);
  }).catch(() => {
    input.select();
    document.execCommand('copy');
  });
}

// ----- Theme -----
function toggleTheme() {
  const cur = document.documentElement.dataset.theme;
  const next = cur === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  localStorage.setItem('stayhaus_theme', next);
  document.getElementById('themeLabel').textContent = next === 'dark' ? 'Light mode' : 'Dark mode';
  document.getElementById('themeIcon').innerHTML = next === 'dark'
    ? '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>'
    : '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>';
}

function applyStoredTheme() {
  const t = localStorage.getItem('stayhaus_theme');
  if (t === 'dark') {
    document.documentElement.dataset.theme = 'dark';
    document.getElementById('themeLabel').textContent = 'Light mode';
    document.getElementById('themeIcon').innerHTML = '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>';
  }
}

// ----- Navigation -----
function navigate(page) {
  document.querySelectorAll('.nav-item').forEach(n => n.classList.toggle('active', n.dataset.page === page));
  document.querySelectorAll('.mobile-nav-item').forEach(n => n.classList.toggle('active', n.dataset.page === page));
  document.querySelectorAll('.page').forEach(p => p.classList.toggle('active', p.id === `page-${page}`));
  if (page === 'calendar') {
    setTimeout(() => {
      if (!calendarInitialized) {
        initCalendar();
        calendarInitialized = true;
      } else if (calendar) {
        calendar.render();
        calendar.updateSize();
      }
    }, 50);
  }
  if (page === 'history') renderHistory();
  document.getElementById('sidebar').classList.remove('open');
  document.getElementById('sidebarOverlay').classList.remove('active');
}

// ----- Init -----
document.addEventListener('DOMContentLoaded', () => {
  applyStoredTheme();

  document.getElementById('pinInput').addEventListener('keypress', (e) => {
    if (e.key === 'Enter') submitPin();
  });

  // Close share modal when clicking backdrop
  document.getElementById('shareModal').addEventListener('click', (e) => {
    if (e.target.id === 'shareModal') closeShareModal();
  });

  // If URL ends with #availability, show guest calendar directly
  if (window.location.hash === '#availability') {
    enterGuestMode();
    return;
  }

  if (isFirebaseReady()) {
    // Wait for Firebase Auth to resolve — covers both fresh logins and restored sessions
    const unsub = window.firebaseAPI.onAuthChange(fbUser => {
      unsub();
      if (fbUser) {
        const userId = fbUser.email.split('@')[0]; // e.g. "m1"
        const user   = TEAM.find(u => u.id === userId);
        if (user) {
          currentUser = user;
          startApp();
          return;
        }
      }
      // Not authenticated — show login
      renderLoginUsers();
    });
  } else {
    // Firebase not available — fall back to localStorage session
    const existing = loadSession();
    if (existing) {
      currentUser = existing;
      startApp();
    } else {
      renderLoginUsers();
    }
  }
});

async function startApp() {
  document.getElementById('loginScreen').classList.remove('active');
  applyUserChip(currentUser);

  document.querySelectorAll('.nav-item').forEach(n =>
    n.addEventListener('click', () => navigate(n.dataset.page))
  );
  document.querySelectorAll('.mobile-nav-item').forEach(n =>
    n.addEventListener('click', () => navigate(n.dataset.page))
  );

  document.getElementById('newBookingBtn').addEventListener('click', () => openModal());
  document.getElementById('newBookingBtn2').addEventListener('click', () => openModal());
  document.getElementById('modalClose').addEventListener('click', closeModal);
  document.getElementById('cancelBtn').addEventListener('click', closeModal);
  document.getElementById('saveBtn').addEventListener('click', saveBooking);
  document.getElementById('deleteBtn').addEventListener('click', () => {
    if (editingId) confirmDelete(editingId);
    closeModal();
  });
  document.getElementById('checkoutBtn').addEventListener('click', checkoutBooking);
  document.getElementById('themeToggle').addEventListener('click', () => { toggleTheme(); refreshCalendar(); });

  document.getElementById('searchInput').addEventListener('input', renderBookings);
  document.getElementById('filterDate').addEventListener('change', renderBookings);
  document.getElementById('filterStatus').addEventListener('change', renderBookings);
  document.getElementById('clearFilters').addEventListener('click', () => {
    document.getElementById('searchInput').value = '';
    document.getElementById('filterDate').value = '';
    document.getElementById('filterStatus').value = '';
    renderBookings();
  });

  document.getElementById('menuBtn').addEventListener('click', () => {
    const sidebar = document.getElementById('sidebar');
    const overlay = document.getElementById('sidebarOverlay');
    sidebar.classList.toggle('open');
    overlay.classList.toggle('active', sidebar.classList.contains('open'));
  });

  document.getElementById('sidebarOverlay').addEventListener('click', () => {
    document.getElementById('sidebar').classList.remove('open');
    document.getElementById('sidebarOverlay').classList.remove('active');
  });

  document.getElementById('bookingModal').addEventListener('click', (e) => {
    if (e.target.id === 'bookingModal') closeModal();
  });

  ['f_in_time','f_out_time','f_guests'].forEach(fid => {
    document.getElementById(fid).addEventListener('input', updatePricePreview);
    document.getElementById(fid).addEventListener('change', updatePricePreview);
  });

  try {
    await loadBookings();
  } catch (e) {
    console.error('loadBookings failed:', e);
    bookings = [];
  }

  refreshAll();

  setTimeout(() => toast(
    `Welcome, ${currentUser.name}`,
    `₱1,200/night · +₱200/extra head · ₱200 non-refundable DP required.`,
    'info'
  ), 400);

  checkNotifications();
  setInterval(checkNotifications, 60000);
  setInterval(refreshAll, 60000);
}
