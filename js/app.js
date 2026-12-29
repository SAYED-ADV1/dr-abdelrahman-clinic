// ============================================================
// عيادات دكتور عبد الرحمن وهبة - نظام إدارة العيادات
// ============================================================

const app = firebase.initializeApp(firebaseConfig);
const db = firebase.firestore();
const { FieldValue } = firebase.firestore;

const DAY_NAMES = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
const DEFAULT_APP_NAME = 'عيادات دكتور عبد الرحمن وهبة';
const DOCTOR_LOGIN = '01118273316';
const DOCTOR_PASSWORD = '123456';
const OLD_DOCTOR_LOGIN = '01148473470';

let currentUser = null;
let clinics = [];
let patientAlerts = {}; // phone → آخر تنبيه حالة مريض من الدكتور
let todayBookings = [];
let allPatients = [];
let patientsLoadedAt = 0;
let currentShift = null;
let upcomingBookings = [];
let recognition = null;
let listeningField = null;
let appSettings = {
  appName: DEFAULT_APP_NAME, logo: '', slogan: '',
  bookingStart: '08:00', doctorArrival: '10:00',
  casesPerSlot: 5, staffTabs: ['today', 'settings'], bookingHaltDate: ''
};

// ---------- أدوات ----------
const $ = id => document.getElementById(id);
const todayStr = () => new Date().toISOString().slice(0, 10);
const daysAgoStr = n => { const d = new Date(); d.setDate(d.getDate() - n); return d.toISOString().slice(0, 10); };
const pad = n => String(n).padStart(2, '0');
// تليفون: أرقام فقط — حد أقصى 11 رقم (مفيش فواصل حتى لو الكتابة صوتية)
const cleanPhone = v => (v || '').replace(/\D/g, '').slice(0, 11);

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function normalizeLogin(input) {
  input = input.trim();
  return input.includes('@') ? input.toLowerCase() : input.replace(/\D/g, '');
}

function toast(msg, ms = 3000) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.add('hidden'), ms);
}

function icons() { if (window.lucide) lucide.createIcons(); }

const TAB_TITLES = {
  overview: 'نظرة عامة', today: 'حجوزات اليوم',
  archive: 'الأرشيف', patients: 'المرضى', settings: 'الإعدادات'
};

function showView(name) {
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  $('view-' + name).classList.add('active');
  window.scrollTo(0, 0);
  if (name === 'book') { loadClinicsForBooking().then(checkClinicDay); }
  if (name === 'home') { loadClinics().then(renderClinicsSchedule).catch(() => {}); }
  if (name === 'book') updateHaltUI();
  icons();
}
function goHome() { showView('home'); }

// ---------- إيقاف / إعادة فتح الحجز لهذا اليوم (للطاقم فقط) ----------
function updateHaltUI() {
  const row = $('halt-row');
  if (row) row.classList.toggle('hidden', !currentUser);
  const stopped = appSettings.bookingHaltDate === todayStr();
  const label = stopped ? '✅ إعادة فتح الحجز' : '⛔ إيقاف الحجز';
  const status = stopped ? '⛔ الحجز متوقف اليوم — المرضى لن يستطيعوا الحجز' : '';
  [['halt-btn', 'halt-status'], ['halt-btn-dash', 'halt-status-dash']].forEach(([b, s]) => {
    const btn = $(b), st = $(s);
    if (btn) { btn.textContent = label; btn.className = (stopped ? 'btn-primary' : 'btn-danger') + ' halt-btn'; }
    if (st) st.textContent = status;
  });
}
async function toggleBookingHalt() {
  const today = todayStr();
  const stopping = appSettings.bookingHaltDate !== today;
  if (!confirm(stopping
    ? 'إيقاف الحجز لهذا اليوم؟ لن يستطيع المرضى عمل حجوزات جديدة'
    : 'إعادة فتح الحجز لهذا اليوم؟')) return;
  appSettings.bookingHaltDate = stopping ? today : '';
  try {
    await db.collection('settings').doc('app').set({ bookingHaltDate: appSettings.bookingHaltDate }, { merge: true });
    updateHaltUI();
    toast(stopping ? 'تم إيقاف الحجز لهذا اليوم' : 'تم إعادة فتح الحجز');
  } catch (err) { toast('خطأ: ' + err.message); }
}

function toggleSidebar(open) {
  const sb = $('sidebar'), ov = $('sidebar-overlay');
  const shouldOpen = open !== undefined ? open : !sb.classList.contains('open');
  sb.classList.toggle('open', shouldOpen);
  ov.classList.toggle('show', shouldOpen);
}

function pickType(el) {
  document.querySelectorAll('.type-card').forEach(c => c.classList.remove('selected'));
  el.classList.add('selected');
  $('b-type').value = el.dataset.type;
}

function ageLabel(b) {
  if (b.ageYears != null || b.ageMonths != null) {
    const parts = [];
    if (b.ageYears) parts.push(`${b.ageYears} سنة`);
    if (b.ageMonths) parts.push(`${b.ageMonths} شهر`);
    return parts.join(' و') || 'أقل من شهر';
  }
  if (b.birthMonth && b.birthYear) return `${b.birthMonth}/${b.birthYear}`;
  return b.age ? `${b.age} سنة` : '-';
}

function fmtTime(t) {
  if (!t) return '';
  const parts = t.split(':').map(Number);
  const h = parts[0], m = parts[1] || 0;
  const hh = h % 12 || 12;
  return `${hh}:${pad(m)} ${h < 12 ? 'صباحاً' : 'مساءً'}`;
}

function clinicOpenOn(clinic, dateStr) {
  if (!clinic) return false;
  if (!clinic.days || clinic.days.length === 0) return true;
  const d = new Date((dateStr || todayStr()) + 'T12:00:00');
  return clinic.days.includes(d.getDay());
}
function clinicOpenToday(clinic) { return clinicOpenOn(clinic, todayStr()); }

function checkClinicDay() {
  const clinic = clinics.find(c => c.id === $('b-clinic').value);
  const warn = $('clinic-day-warn');
  const btn = $('book-submit');
  if (!clinic) { warn.classList.add('hidden'); btn.disabled = false; return; }
  if (clinicOpenToday(clinic)) {
    warn.classList.add('hidden');
    btn.disabled = false;
  } else {
    const days = (clinic.days || []).map(d => DAY_NAMES[d]).join('، ');
    warn.textContent = `⚠️ العيادة غير متاحة اليوم — أيام العمل: ${days}`;
    warn.classList.remove('hidden');
    btn.disabled = true;
  }
}

// ---------- اسم البرنامج والشعار ----------
async function loadAppSettings() {
  try {
    const d = await db.collection('settings').doc('app').get();
    if (d.exists) {
      appSettings = {
        appName: DEFAULT_APP_NAME, logo: '', slogan: '',
        bookingStart: '08:00', doctorArrival: '10:00',
        casesPerSlot: 5, staffTabs: ['today', 'settings'],
        ...d.data()
      };
      patientAlerts = d.data().patientAlerts || {};
    }
  } catch (e) { /* نتجاهل */ }
  applyAppSettings();
}

// ---------- إعدادات المواعيد وصلاحيات القوائم ----------
const STAFF_TAB_DEFS = [
  ['overview', 'نظرة عامة'], ['today', 'حجوزات اليوم'], ['archive', 'الأرشيف'],
  ['patients', 'المرضى'], ['settings', 'الإعدادات']
];
let currentTab = 'overview';

function slotTime(seq, clinicId) {
  // ميعاد حضور الدكتور مرتبط بالعيادة — لو مش محدد للعيادة نستخدم الإعداد العام
  const clinic = clinics.find(c => c.id === clinicId);
  const arrival = (clinic && clinic.arrival) || appSettings.doctorArrival || '10:00';
  const [ah, am] = arrival.split(':').map(Number);
  const per = parseInt(appSettings.casesPerSlot) || 5;
  const slot = Math.floor((seq - 1) / per);
  let total = ah * 60 + am + slot * 30;
  // تخطي وقت الاستراحة / الصلاة بتاع العيادة — مفيش كشف في الفترة دي
  if (clinic && clinic.breakStart && clinic.breakEnd) {
    const [bsh, bsm] = clinic.breakStart.split(':').map(Number);
    const [beh, bem] = clinic.breakEnd.split(':').map(Number);
    const bs = bsh * 60 + bsm, be = beh * 60 + bem;
    if (be > bs && total >= bs) {
      total = total < be ? be + (total - bs) : total + (be - bs);
    }
  }
  return `${pad(Math.floor(total / 60) % 24)}:${pad(total % 60)}`;
}

function renderStaffTabsPicker() {
  const box = $('staff-tabs-box');
  if (!box) return;
  box.innerHTML = STAFF_TAB_DEFS.map(([key, label]) => `
    <label class="day-chip staff-check">
      <input type="checkbox" value="${key}" ${(appSettings.staffTabs || []).includes(key) ? 'checked' : ''}>
      ${label}
    </label>`).join('');
}

async function saveStaffTabs() {
  const tabs = [...$('staff-tabs-box').querySelectorAll('input:checked')].map(i => i.value);
  if (!tabs.length) { toast('لازم تختار قائمة واحدة على الأقل'); return; }
  appSettings.staffTabs = tabs;
  await db.collection('settings').doc('app').set(appSettings, { merge: true });
  applyStaffTabs();
  toast('تم حفظ القوائم الظاهرة للموظفين');
}

function applyStaffTabs() {
  const allowed = currentUser && currentUser.role !== 'doctor'
    ? (appSettings.staffTabs || ['today', 'settings']) : null;
  document.querySelectorAll('.nav-item[data-tab]').forEach(b => {
    b.classList.toggle('hidden', !!allowed && !allowed.includes(b.dataset.tab));
  });
  if (allowed && !allowed.includes(currentTab)) switchTab(allowed[0] || 'today');
}

async function saveScheduleSettings() {
  appSettings.bookingStart = $('set-book-start').value || '08:00';
  appSettings.casesPerSlot = Math.max(1, parseInt($('set-cases').value) || 5);
  await db.collection('settings').doc('app').set({
    bookingStart: appSettings.bookingStart,
    casesPerSlot: appSettings.casesPerSlot
  }, { merge: true });
  toast('تم حفظ إعدادات المواعيد');
}

function applyAppSettings() {
  const name = appSettings.appName || DEFAULT_APP_NAME;
  const set = (id, v) => { const el = $(id); if (el) el.textContent = v; };
  set('app-name', name);
  set('footer-app-name', name);
  set('dash-app-name', name.length > 22 ? name.slice(0, 22) + '…' : name);
  set('app-tagline', appSettings.slogan || '');
  document.title = name;
  const logoHtml = appSettings.logo
    ? `<img src="${appSettings.logo}" alt="شعار">`
    : '🏥';
  ['app-logo', 'dash-logo', 'login-logo'].forEach(id => {
    const el = $(id); if (el) el.innerHTML = logoHtml;
  });
  const av = $('user-avatar');
  if (av && currentUser) av.textContent = (currentUser.name || '؟').trim().charAt(0);
}

async function saveAppSettings() {
  const name = $('app-name-input').value.trim() || DEFAULT_APP_NAME;
  const file = $('app-logo-input').files[0];

  if (file) {
    if (file.size > 500 * 1024) { toast('حجم الصورة كبير — استخدم صورة أصغر'); return; }
    appSettings.logo = await new Promise(res => {
      const r = new FileReader();
      r.onload = e => res(e.target.result);
      r.readAsDataURL(file);
    });
  }
  appSettings.appName = name;
  appSettings.slogan = $('app-tagline-input').value.trim();
  await db.collection('settings').doc('app').set(appSettings);
  applyAppSettings();
  $('logo-preview').innerHTML = appSettings.logo ? `<img src="${appSettings.logo}">` : '';
  $('app-logo-input').value = '';
  toast('تم حفظ إعدادات البرنامج');
}

// ---------- الإقلاع ----------
async function boot() {
  if (firebaseConfig.apiKey.includes('ضع')) {
    document.body.insertAdjacentHTML('afterbegin',
      '<div style="background:#dc2626;color:#fff;text-align:center;padding:14px;font-size:15px;position:relative;z-index:400">⚠️ لازم تحط إعدادات Firebase في js/firebase-config.js الأول — شوف README-AR.md</div>');
    return;
  }
  try {
    await loadAppSettings();
  } catch (err) {
    console.error(err);
  }
  try {
    await seedDoctor();
  } catch (err) {
    console.error('seedDoctor error:', err);
    document.body.insertAdjacentHTML('afterbegin',
      `<div style="background:#dc2626;color:#fff;text-align:center;padding:14px;font-size:15px;position:relative;z-index:400">⚠️ خطأ في الاتصال بـ Firebase: ${err.message}<br><small>تأكد إن Firestore Database متفعلة وإن Rules مظبوطة</small></div>`);
  }
  const saved = localStorage.getItem('clinic_session');
  if (saved) {
    try {
      const acc = await db.collection('accounts').doc(saved).get();
      if (acc.exists) {
        const d = acc.data();
        currentUser = { id: saved, name: d.name, role: d.role };
        enterDashboard();
        return;
      }
    } catch (e) { /* تجاهل */ }
    localStorage.removeItem('clinic_session');
  }
  showView('home');
}

async function seedDoctor() {
  const ref = db.collection('accounts').doc(DOCTOR_LOGIN);
  const doc = await ref.get();
  if (!doc.exists) {
    // لو حساب الدكتور القديم موجود → انقله للرقم الجديد محتفظين بنفس الباسورد
    const old = await db.collection('accounts').doc(OLD_DOCTOR_LOGIN).get();
    if (old.exists) {
      const data = old.data();
      if (!data.passHash) data.passHash = await sha256(DOCTOR_PASSWORD);
      await ref.set(data);
      await db.collection('accounts').doc(OLD_DOCTOR_LOGIN).delete();
      if (localStorage.getItem('clinic_session') === OLD_DOCTOR_LOGIN) {
        localStorage.setItem('clinic_session', DOCTOR_LOGIN);
      }
    } else {
      await ref.set({
        passHash: await sha256(DOCTOR_PASSWORD),
        name: 'الدكتور عبد الرحمن وهبة',
        role: 'doctor',
        createdAt: FieldValue.serverTimestamp()
      });
    }
  }
}

// ---------- الإدخال الصوتي ----------
function startVoice(fieldId) {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { toast('المتصفح لا يدعم الإدخال الصوتي'); return; }
  if (recognition && listeningField === fieldId) { recognition.stop(); return; }

  if (recognition) recognition.stop();
  recognition = new SR();
  recognition.lang = 'ar-EG';
  recognition.interimResults = false;
  recognition.maxAlternatives = 1;
  listeningField = fieldId;

  const btn = document.querySelector(`.mic-btn[onclick*="${fieldId}"]`);
  btn && btn.classList.add('listening');
  $('voice-indicator').classList.remove('hidden');

  recognition.onresult = e => {
    const text = e.results[0][0].transcript;
    const input = $(fieldId);
    input.value = input.value ? input.value + ' ' + text : text;
    input.dispatchEvent(new Event('input'));
    toast('تم إدخال: ' + text);
  };
  recognition.onend = () => {
    btn && btn.classList.remove('listening');
    $('voice-indicator').classList.add('hidden');
    listeningField = null;
  };
  recognition.onerror = () => {
    btn && btn.classList.remove('listening');
    $('voice-indicator').classList.add('hidden');
    listeningField = null;
    toast('تعذر الإدخال الصوتي');
  };
  recognition.start();
}

// ---------- العيادات ----------
async function loadClinics() {
  const snap = await db.collection('clinics').get();
  clinics = snap.docs.map(d => ({ id: d.id, ...d.data() }));
}

async function loadClinicsForBooking() {
  if (!clinics.length) await loadClinics();
  const sel = $('b-clinic');
  sel.innerHTML = '<option value="">اختر العيادة</option>';
  clinics.filter(c => !c.hidden).forEach(c => {
    const opt = document.createElement('option');
    opt.value = c.id;
    opt.textContent = c.name;
    sel.appendChild(opt);
  });
}

// ---------- حجز موعد ----------
let bookingBusy = false;
$('booking-form').addEventListener('submit', async e => {
  e.preventDefault();
  if (bookingBusy) return; // منع الضغط المتكرر — أول ضغطة بس اللي بتتحفظ
  bookingBusy = true;
  const submitBtn = $('book-submit');
  if (submitBtn) { submitBtn.disabled = true; submitBtn.style.opacity = '.6'; }
  try {
  const clinicId = $('b-clinic').value;
  const clinic = clinics.find(c => c.id === clinicId);
  if (!clinic) { toast('اختر العيادة'); return; }
  if (!clinicOpenToday(clinic)) { toast('العيادة غير متاحة اليوم'); return; }

  // ميعاد بداية الحجز من الإعدادات
  const bs = (appSettings.bookingStart || '08:00').split(':').map(Number);
  const now = new Date();
  if (now.getHours() * 60 + now.getMinutes() < bs[0] * 60 + bs[1]) {
    toast(`الحجز يفتح الساعة ${appSettings.bookingStart}`);
    return;
  }

  const visitType = $('b-type').value;
  const ageYears = parseInt($('b-years').value);
  const ageMonths = parseInt($('b-months').value);
  if (isNaN(ageYears) || isNaN(ageMonths)) { toast('اكتب عمر المريض (سنوات وشهور)'); return; }

  // رقم حجز يومي موحد — الحجز بالترتيب سواء كشف أو استشارة
  const date = todayStr();
  if (appSettings.bookingHaltDate === date) { toast('⛔ الحجز متوقف اليوم'); return; }

  // منع تكرار الحجز — بس لو الاسم ورقم الهاتف الاتنين متطابقين
  try {
    const name = $('b-name').value.trim();
    const phone = cleanPhone($('b-phone').value);
    $('b-phone').value = phone;
    const daySnap = await db.collection('bookings').where('date', '==', date).get();
    const dup = daySnap.docs.some(d => {
      const x = d.data();
      return cleanPhone(x.phone) === phone && x.patientName === name;
    });
    if (dup) { toast('تم الحجز من قبل بنفس الاسم ورقم الهاتف'); return; }
  } catch (err) { /* تجاهل وكمّل */ }

  const isUrgent = visitType === 'مستعجل';
  let seq = null, docId, schedTime = null;
  if (isUrgent) {
    docId = `${date}-urgent-${Date.now()}`; // مستعجل: بدون رقم حجز وبدون موعد
  } else {
    try {
      seq = await nextSeq(date, visitType);
    } catch (err) {
      toast('خطأ في توليد رقم الحجز: ' + err.message);
      return;
    }
    docId = `${date}-b-${seq}`;
    schedTime = slotTime(seq, clinic.id);
  }

  const data = {
    seq,
    patientName: $('b-name').value.trim(),
    phone: cleanPhone($('b-phone').value),
    ageYears,
    ageMonths,
    visitType,
    scheduledTime: schedTime,
    urgent: isUrgent,
    clinicId: clinic.id,
    clinicName: clinic.name,
    date,
    status: 'new',
    paymentStatus: 'unpaid',
    fee: 0,
    diagnosis: '',
    treatment: '',
    createdAt: FieldValue.serverTimestamp()
  };

  try {
    await db.collection('bookings').doc(docId).set(data);
    $('booking-form').classList.add('hidden');
    $('booking-success').classList.remove('hidden');
    $('booking-number').textContent = isUrgent ? 'حجز مستعجل' : seq;
    $('booking-time').textContent = isUrgent
      ? 'اتصل بالعيادة لترتيب الموعد'
      : `موعد الكشف: ${fmtTime(schedTime)}`;
    window.scrollTo(0, 0);
    icons();
  } catch (err) {
    toast('حدث خطأ أثناء الحجز: ' + err.message);
  }
  } finally {
    bookingBusy = false;
    if (submitBtn) { submitBtn.disabled = false; submitBtn.style.opacity = ''; }
  }
});

// رقم تسلسلي يومي موحد — الحجز بالترتيب سواء كشف أو استشارة (1,2,3,4...)
async function nextSeq(date, visitType) {
  return db.runTransaction(async tx => {
    const ref = db.collection('counters').doc(date);
    const snap = await tx.get(ref);
    const d = snap.exists ? snap.data() : {};
    // لو العداد القديم (exam/consult) موجود → نكمل من إجمالي الحجوزات عشان منرجعش لورا
    const base = d.seq || ((d.exam || 0) + (d.consult || 0));
    const n = base + 1;
    tx.set(ref, { date, seq: n }, { merge: true });
    return n;
  });
}

// ---------- حجز / تعديل موعد من لوحة التحكم ----------
async function openBookingModal(b) {
  if (!clinics.length) await loadClinics();
  const isEdit = !!b;
  if (isEdit && b.status === 'done' && currentUser.role !== 'doctor') {
    toast('هذا الحجز "تم الكشف" — التعديل متاح للدكتور فقط');
    return;
  }
  $('modal-title').innerHTML = isEdit
    ? `<i data-lucide="pencil"></i> تعديل الحجز ${b.seq ? '#' + b.seq : '🚨 مستعجل'}`
    : `<i data-lucide="calendar-plus"></i> حجز موعد جديد`;
  $('m-id').value = isEdit ? b.id : '';
  $('m-name').value = isEdit ? b.patientName : '';
  $('m-phone').value = isEdit ? b.phone : '';
  $('m-years').value = isEdit ? (b.ageYears || 0) : '';
  $('m-months').value = isEdit ? (b.ageMonths || 0) : '';
  $('m-type').value = isEdit ? b.visitType : 'كشف';
  $('m-type').disabled = false; // نوع الكشف قابل للتعديل — الترقيم موحد ومش مرتبط بالنوع
  const sel = $('m-clinic');
  sel.innerHTML = '<option value="">اختر العيادة</option>';
  clinics.forEach(c => {
    const opt = document.createElement('option');
    opt.value = c.id;
    opt.textContent = c.name;
    if (isEdit && c.id === b.clinicId) opt.selected = true;
    sel.appendChild(opt);
  });
  $('booking-modal').classList.remove('hidden');
  icons();
}
function closeBookingModal() { $('booking-modal').classList.add('hidden'); }

let modalBusy = false;
$('modal-book-form').addEventListener('submit', async e => {
  e.preventDefault();
  if (modalBusy) return;
  modalBusy = true;
  const saveBtn = $('modal-save-btn');
  if (saveBtn) { saveBtn.disabled = true; saveBtn.style.opacity = '.6'; }
  let savedBooking = null;
  try {
  const id = $('m-id').value;
  const clinic = clinics.find(c => c.id === $('m-clinic').value);
  if (!clinic) { toast('اختر العيادة'); return; }
  const data = {
    patientName: $('m-name').value.trim(),
    phone: cleanPhone($('m-phone').value),
    ageYears: parseInt($('m-years').value) || 0,
    ageMonths: parseInt($('m-months').value) || 0,
    visitType: $('m-type').value,
    clinicId: clinic.id,
    clinicName: clinic.name
  };
  if (!data.patientName || !data.phone) { toast('أدخل اسم المريض ورقم الهاتف'); return; }

  try {
    if (id) {
      const old = [...todayBookings, ...upcomingBookings].find(x => x.id === id);
      if (old && old.status === 'done' && currentUser.role !== 'doctor') {
        toast('هذا الحجز "تم الكشف" — التعديل متاح للدكتور فقط');
        return;
      }
      if (old) data.scheduledTime = old.seq ? slotTime(old.seq, clinic.id) : null;
      await db.collection('bookings').doc(id).update(data);
      savedBooking = { ...(old || {}), ...data, id };
      toast('تم تعديل الحجز');
    } else {
      const date = todayStr();
      // منع التكرار — بس لو الاسم ورقم الهاتف الاتنين متطابقين
      const daySnap = await db.collection('bookings').where('date', '==', date).get();
      const dup = daySnap.docs.some(d => {
        const x = d.data();
        return cleanPhone(x.phone) === data.phone && x.patientName === data.patientName;
      });
      if (dup) { toast('تم الحجز من قبل بنفس الاسم ورقم الهاتف'); return; }
      if (data.visitType === 'مستعجل') {
        const docId = `${date}-urgent-${Date.now()}`;
        savedBooking = { ...data, id: docId, seq: null, date, scheduledTime: null, urgent: true,
          status: 'new', paymentStatus: 'unpaid', fee: 0, diagnosis: '', treatment: '' };
        await db.collection('bookings').doc(docId).set({
          ...savedBooking, createdAt: FieldValue.serverTimestamp()
        });
        toast('تم تسجيل حجز مستعجل — اتصل بالمريض لترتيب الموعد');
      } else {
        const seq = await nextSeq(date, data.visitType);
        const sched = slotTime(seq, clinic.id);
        const docId = `${date}-b-${seq}`;
        savedBooking = { ...data, id: docId, seq, date, scheduledTime: sched,
          urgent: false, status: 'new', paymentStatus: 'unpaid', fee: 0,
          diagnosis: '', treatment: '' };
        await db.collection('bookings').doc(docId).set({
          ...savedBooking, createdAt: FieldValue.serverTimestamp()
        });
        toast(`تم الحجز — رقم الحجز ${seq}`);
      }
    }
    closeBookingModal();
    try { if (savedBooking) showBookingPreview(savedBooking); } catch (e) { console.error(e); }
    await loadTodayData(true);
    loadUpcomingData();
    loadStats(true);
    patientsLoadedAt = 0; // حجز جديد → حدّث قايمة المرضى
  } catch (err) {
    toast('خطأ: ' + err.message);
  }
  } finally {
    modalBusy = false;
    if (saveBtn) { saveBtn.disabled = false; saveBtn.style.opacity = ''; }
  }
});

// ---------- معاينة بيانات الحجز (نفس شكل عرض المريض) ----------
function showBookingPreview(b) {
  const el = $('preview-content');
  if (!el) return;
  el.innerHTML = bookingCardHTML(b, false);
  $('preview-modal').classList.remove('hidden');
  icons();
}
function closePreview() { $('preview-modal').classList.add('hidden'); }

function resetBooking() {
  $('booking-form').reset();
  $('booking-form').classList.remove('hidden');
  $('booking-success').classList.add('hidden');
  $('booking-time').textContent = '';
}

// ---------- استعلام عن الحجز (رقم / اسم / تليفون) ----------
async function searchBookings(q) {
  const results = new Map();
  const add = docs => docs.forEach(d => results.set(d.id, { id: d.id, ...d.data() }));
  try {
    add((await db.collection('bookings').where('phone', '==', q).get()).docs);
    add((await db.collection('bookings')
      .where('patientName', '>=', q)
      .where('patientName', '<=', q + '')
      .get()).docs);
    if (/^\d+$/.test(q)) {
      add((await db.collection('bookings').where('seq', '==', parseInt(q)).get()).docs);
    }
  } catch (err) { /* تجاهل */ }
  return [...results.values()]
    .sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.seq || 0) - (a.seq || 0))
    .slice(0, 10);
}

function bookingCardHTML(b, showDate = true) {
  return `
    <div class="info-row"><span class="label">رقم الحجز</span><span>${b.seq ? '#' + b.seq : 'حجز مستعجل 🚨'}</span></div>
    <div class="info-row"><span class="label">اسم المريض</span><span>${b.patientName}</span></div>
    <div class="info-row"><span class="label">رقم الهاتف</span><span>${b.phone}</span></div>
    <div class="info-row"><span class="label">العمر</span><span>${ageLabel(b)}</span></div>
    <div class="info-row"><span class="label">نوع الكشف</span><span>${b.visitType}</span></div>
    ${b.scheduledTime ? `<div class="info-row"><span class="label">موعد الكشف</span><span><span class="time-badge"><i data-lucide="clock"></i> ${fmtTime(b.scheduledTime)}</span></span></div>` : ''}
    <div class="info-row"><span class="label">العيادة</span><span>${b.clinicName}</span></div>
    ${showDate ? `<div class="info-row"><span class="label">التاريخ</span><span>${b.date}</span></div>` : ''}
    <div class="info-row"><span class="label">حالة الحجز</span><span class="status-badge ${statusClass(b.status)}">${statusLabel(b.status)}</span></div>
    ${b.urgent ? '<div class="info-row"><span class="label">تنبيه</span><span style="color:var(--danger);font-weight:800">اتصل بالعيادة لترتيب الموعد</span></div>' : ''}`;
}

$('inquiry-form').addEventListener('submit', async e => {
  e.preventDefault();
  const q = $('i-query').value.trim();
  const result = $('inquiry-result');
  result.classList.add('hidden');
  if (!q) return;

  try {
    const results = await searchBookings(q);
    if (!results.length) {
      result.innerHTML = '<p class="empty-msg"><i data-lucide="search-x"></i>لا توجد نتائج مطابقة</p>';
    } else {
      // حساب الدور: كام حجز قبله لسه معلّق النهارده
      const posMap = {};
      if (results.some(b => b.date === todayStr())) {
        const snap = await db.collection('bookings').where('date', '==', todayStr()).get();
        const todays = snap.docs.map(d => d.data());
        results.forEach(b => {
          if (b.date !== todayStr()) return;
          posMap[b.id] = b.seq ? todays.filter(x =>
            x.seq < b.seq && !['done', 'cancelled'].includes(x.status)).length : null;
        });
      }
      result.innerHTML = results.map(b => `
        <div style="border-top:2px solid var(--border);padding-top:12px;margin-top:12px">
          <h3 style="color:var(--navy);margin-bottom:8px">حجز ${b.seq ? '#' + b.seq : '🚨 مستعجل'} — ${b.date}</h3>
          ${bookingCardHTML(b)}
          ${b.date === todayStr() && posMap[b.id] !== null ? `<div class="info-row"><span class="label">الدور في العيادة</span><span style="color:var(--teal);font-weight:800">${posMap[b.id] === 0 ? 'دورك الآن' : `متبقي أمامك ${posMap[b.id]} حجز`}</span></div>` : ''}
        </div>`).join('');
    }
    result.classList.remove('hidden');
    icons();
  } catch (err) {
    toast('حدث خطأ: ' + err.message);
  }
});

function statusLabel(s) {
  return { new: 'جديد', confirmed: 'مؤكد', done: 'تم الكشف', cancelled: 'ملغي' }[s] || s;
}
function statusClass(s) {
  return { new: 'status-new', confirmed: 'status-confirmed', done: 'status-done', cancelled: 'status-cancelled' }[s] || 'status-new';
}
function payLabel(s) { return s === 'paid' ? 'مدفوع' : 'غير مدفوع'; }

// ---------- تنبيه حالة المريض ----------
function alertFor(b) {
  if (!b) return null;
  if (b.patientAlert && b.patientAlert.text) return b.patientAlert;
  return patientAlerts[cleanPhone(b.phone)] || null;
}
function alertBanner(b) {
  const a = alertFor(b);
  if (!a) return '';
  return `<div class="patient-alert"><i data-lucide="alert-triangle"></i><span>⚠️ تنبيه — ${a.text}${a.by ? ` <small style="opacity:.7">(by ${a.by})</small>` : ''}</span></div>`;
}
async function setPatientAlert(id) {
  const b = [...todayBookings, ...upcomingBookings].find(x => x.id === id);
  if (!b) return;
  const cur = alertFor(b);
  const n = prompt(`تنبيه حالة المريض — ${b.patientName}\n(يظهر لكل حجز قادم لنفس المريض وعند استعراض أي حجز له — سيب فاضي للمسح):`, cur ? cur.text : '');
  if (n === null) return;
  const text = n.trim();
  try {
    // نكتب التنبيه على كل حجوزات نفس المريض (بنفس الهاتف) — القديمة والجديدة تلقائياً عبر الخريطة
    const snap = await db.collection('bookings').where('phone', '==', b.phone).get();
    const batch = db.batch();
    snap.docs.forEach(d => batch.update(d.ref, {
      patientAlert: text ? { text, by: currentUser.name, at: Date.now() } : null
    }));
    if (text) patientAlerts[cleanPhone(b.phone)] = { text, by: currentUser.name, at: Date.now() };
    else delete patientAlerts[cleanPhone(b.phone)];
    await batch.commit();
    // حفظ خريطة التنبيهات في الإعدادات — بدل قراءة كل الحجوزات
    try {
      await db.collection('settings').doc('app').update({
        [`patientAlerts.${cleanPhone(b.phone)}`]: text
          ? { text, by: currentUser.name, at: Date.now() }
          : FieldValue.delete()
      });
    } catch (e) { /* تجاهل */ }
    toast(text ? 'تم حفظ تنبيه المريض' : 'تم مسح التنبيه');
    await loadTodayData();
  } catch (err) { toast('خطأ: ' + err.message); }
}

// تنظيف فوري لخانات التليفون (حذف أي حاجة غير رقمية + حد 11 رقم)
['b-phone', 'm-phone'].forEach(id => {
  const el = $(id);
  if (el) el.addEventListener('input', () => { el.value = cleanPhone(el.value); });
});

// ---------- تسجيل الدخول ----------
$('login-form').addEventListener('submit', async e => {
  e.preventDefault();
  $('login-error').classList.add('hidden');
  const id = normalizeLogin($('l-user').value);
  const pass = $('l-pass').value;

  if (!id || !pass) { showLoginError('أدخل اسم المستخدم وكلمة السر'); return; }

  try {
    const doc = await db.collection('accounts').doc(id).get();
    if (!doc.exists) { showLoginError('بيانات الدخول غير صحيحة'); return; }
    const acc = doc.data();
    if (acc.passHash !== await sha256(pass)) { showLoginError('بيانات الدخول غير صحيحة'); return; }

    currentUser = { id, name: acc.name, role: acc.role };
    localStorage.setItem('clinic_session', id);
    enterDashboard();
  } catch (err) {
    showLoginError('حدث خطأ: ' + err.message);
  }
});

function showLoginError(msg) {
  $('login-error').textContent = msg;
  $('login-error').classList.remove('hidden');
}

// ---------- لوحة التحكم ----------
async function enterDashboard() {
  await loadAppSettings();
  updateHaltUI();
  await loadClinics();
  $('dash-greeting').textContent = `أهلاً، ${currentUser.name}`;
  $('dash-role').textContent = currentUser.role === 'doctor' ? 'دكتور' : 'ممرض / موظف';

  const isDoctor = currentUser.role === 'doctor';
  $('doctor-settings').classList.toggle('hidden', !isDoctor);
  $('doctor-staff').classList.toggle('hidden', !isDoctor);
  $('doctor-app-settings').classList.toggle('hidden', !isDoctor);
  $('doctor-login-settings').classList.toggle('hidden', !isDoctor);
  $('doctor-schedule').classList.toggle('hidden', !isDoctor);
  $('doctor-tabs').classList.toggle('hidden', !isDoctor);
  if (isDoctor) $('current-login').textContent = `رقم الدخول الحالي: ${currentUser.id}`;

  $('set-name').value = currentUser.name || '';
  $('app-name-input').value = appSettings.appName || DEFAULT_APP_NAME;
  $('app-tagline-input').value = appSettings.slogan || '';
  $('logo-preview').innerHTML = appSettings.logo ? `<img src="${appSettings.logo}">` : '';
  $('set-book-start').value = appSettings.bookingStart || '08:00';
  $('set-cases').value = appSettings.casesPerSlot || 5;

  if (isDoctor) {
    renderClinicsManager();
    renderStaffList();
    renderDaysPicker();
    renderStaffTabsPicker();
  }

  await loadTodayData(true);
  showView('dashboard');
  switchTab(appSettings.staffTabs && currentUser.role !== 'doctor' && !appSettings.staffTabs.includes('overview') ? appSettings.staffTabs[0] : 'overview');
  applyStaffTabs();
  loadStats(true);
}

// ---------- بيانات اليوم ----------
// فرز الحجوزات: العاجل أولاً، ثم حسب موعد الكشف (أي تعديل في الموعد بيعيد الترتيب تلقائياً)، ثم الرقم
function sortBookings(list) {
  const tk = b => b.scheduledTime || '99:99';
  return list.sort((a, b) =>
    (a.date || '').localeCompare(b.date || '') ||
    (b.urgent ? 1 : 0) - (a.urgent ? 1 : 0) ||
    tk(a).localeCompare(tk(b)) ||
    (a.seq || 0) - (b.seq || 0));
}

let lastTodayFetch = 0;
async function loadTodayData(force) {
  const t = todayStr();
  // حارس: لو التبويب اتفتح من شوية متعيدش القراءة — نعرض البيانات المحفوظة
  if (!force && Date.now() - lastTodayFetch < 300000) {
    renderToday(); renderUpcoming(); renderShiftButton(); renderNotesBadge();
    return;
  }
  lastTodayFetch = Date.now();
  const [bSnap, sSnap] = await Promise.all([
    db.collection('bookings').where('date', '==', t).get(),
    db.collection('shifts').doc(t).get()
  ]);
  todayBookings = bSnap.docs.map(d => ({ id: d.id, ...d.data() }));
  sortBookings(todayBookings);
  currentShift = sSnap.exists ? { id: sSnap.id, ...sSnap.data() } : null;
  const tc = $('today-count'); if (tc) tc.textContent = todayBookings.length;
  renderToday();
  renderUpcoming();
  renderShiftButton();
  renderNotesBadge();
}

// الحجوزات القادمة بتتحمل بس لما تبويب "حجوزات اليوم" يتفتح — توفير قراءات
async function loadUpcomingData() {
  const t = todayStr();
  try {
    const uSnap = await db.collection('bookings').where('date', '>', t).orderBy('date').limit(50).get();
    upcomingBookings = uSnap.docs.map(d => ({ id: d.id, ...d.data() }));
    sortBookings(upcomingBookings);
  } catch (e) { /* نتجاهل */ }
  renderUpcoming();
}

function renderUpcoming() {
  const list = $('upcoming-list');
  if (!list) return;
  if (!upcomingBookings.length) { list.innerHTML = ''; return; }
  list.innerHTML = `<h3 style="color:var(--navy);font-size:15px;margin:18px 0 10px;display:flex;align-items:center;gap:7px"><i data-lucide="calendar-clock"></i> حجوزات قادمة</h3>` +
    upcomingBookings.map(b => `
    <div class="booking-card${b.status === 'done' ? ' done' : ''}${b.urgent ? ' urgent-card' : ''}">
      ${alertBanner(b)}
      <div class="b-head">
        <span class="b-name">${b.seq ? '#' + b.seq : '🚨'} — ${b.patientName}</span>
        <span style="display:flex;align-items:center;gap:8px">
          <span class="b-num">${b.date}</span>
          ${(currentUser.role === 'doctor' || b.status !== 'done') ? `<button class="btn-edit" onclick="openBookingModal(upcomingBookings.find(x=>x.id==='${b.id}'))"><i data-lucide="pencil"></i> تعديل</button>` : ''}
        </span>
      </div>
      <div class="b-info">
        <span><i data-lucide="phone"></i> ${b.phone}</span>
        <span><i data-lucide="cake"></i> ${ageLabel(b)}</span>
        <span><i data-lucide="building-2"></i> ${b.clinicName}</span>
        <span><i data-lucide="clipboard-list"></i> ${b.visitType}</span>
        ${b.scheduledTime ? `<span class="time-badge"><i data-lucide="clock"></i> ${fmtTime(b.scheduledTime)}</span>` : ''}
      </div>
    </div>`).join('');
  icons();
}

// ---------- ملاحظات الدكتور للطاقم ----------
async function addStaffNote(id) {
  const b = [...todayBookings, ...upcomingBookings].find(x => x.id === id);
  if (!b) return;
  const n = prompt(`ملاحظة للطاقم عن ${b.patientName} (${b.seq ? '#' + b.seq : '🚨 مستعجل'}):`, b.note || '');
  if (n === null) return;
  try {
    await db.collection('bookings').doc(id).update({
      note: n.trim(), noteBy: currentUser.name, noteAt: Date.now()
    });
    b.note = n.trim();
    toast(n.trim() ? 'تم حفظ الملاحظة — ستظهر للطاقم في الإشعارات' : 'تم مسح الملاحظة');
    renderToday();
    renderNotesBadge();
  } catch (err) { toast('خطأ: ' + err.message); }
}

function renderNotesBadge() {
  const dot = $('bell-dot');
  if (!dot) return;
  const seen = +(localStorage.getItem('notes_seen_' + (currentUser ? currentUser.id : '')) || 0);
  const fresh = todayBookings.filter(b => b.note && (b.noteAt || 0) > seen).length;
  dot.classList.toggle('hidden', fresh === 0);
}

function toggleNotes() {
  const p = $('notes-panel');
  const willOpen = p.classList.contains('hidden');
  p.classList.toggle('hidden');
  if (willOpen) {
    const notes = todayBookings.filter(b => b.note);
    p.innerHTML = notes.length
      ? notes.map(b => `<div class="note-item"><strong>${b.seq ? '#' + b.seq : '🚨'} — ${b.patientName}</strong><p>${b.note}</p><small>by ${b.noteBy || ''}</small></div>`).join('')
      : '<div class="note-item"><p>لا توجد ملاحظات</p></div>';
    localStorage.setItem('notes_seen_' + currentUser.id, String(Date.now()));
    $('bell-dot').classList.add('hidden');
    icons();
  }
}

function dashCardHTML(b, locked) {
  const isDoc = currentUser && currentUser.role === 'doctor';
  const diagLocked = locked || !isDoc; // التشخيص والعلاج والمرفقات — للدكتور فقط
  return `
    <div class="booking-card${b.status === 'done' ? ' done' : ''}${b.urgent ? ' urgent-card' : ''}" data-id="${b.id}">
      ${alertBanner(b)}
      <div class="b-head">
        <span class="b-name">${b.seq ? '#' + b.seq : '🚨'} — ${b.patientName}</span>
        <span style="display:flex;align-items:center;gap:8px">
          <span class="b-num">${b.date}</span>
          ${!locked ? `<button class="btn-edit" onclick="openBookingModal([...todayBookings,...upcomingBookings].find(x=>x.id==='${b.id}'))"><i data-lucide="pencil"></i> تعديل</button>` : ''}
          ${currentUser.role === 'doctor' ? `<button class="btn-edit" title="ملاحظة للطاقم" onclick="addStaffNote('${b.id}')"><i data-lucide="sticky-note"></i></button>` : ''}
          ${currentUser.role === 'doctor' ? `<button class="btn-edit" title="تنبيه حالة المريض — يظهر في كل حجوزاته" onclick="setPatientAlert('${b.id}')" style="${alertFor(b) ? 'background:#fef3c7;color:#92400e' : ''}"><i data-lucide="flag"></i></button>` : ''}
          ${b.note ? '<span class="status-badge status-confirmed">📝 ملاحظة</span>' : ''}
          ${alertFor(b) ? '<span class="status-badge status-done">🚩 تنبيه</span>' : ''}
        </span>
      </div>
      <div class="b-info">
        <span><i data-lucide="phone"></i> ${b.phone}</span>
        <span><i data-lucide="cake"></i> ${ageLabel(b)}</span>
        <span><i data-lucide="building-2"></i> ${b.clinicName}</span>
        <span><i data-lucide="clipboard-list"></i> ${b.visitType}</span>
        ${b.scheduledTime ? `<span class="time-badge"><i data-lucide="clock"></i> ${fmtTime(b.scheduledTime)}</span>` : ''}
      </div>
      <div class="card-controls">
        <select class="f-status" ${locked || !isDoc ? 'disabled' : ''}>
          ${['new','confirmed','done','cancelled'].map(s =>
            `<option value="${s}" ${b.status === s ? 'selected' : ''}>${statusLabel(s)}</option>`).join('')}
        </select>
        <select class="f-pay" ${locked ? 'disabled' : ''}>
          <option value="unpaid" ${b.paymentStatus !== 'paid' ? 'selected' : ''}>غير مدفوع</option>
          <option value="paid" ${b.paymentStatus === 'paid' ? 'selected' : ''}>مدفوع نقداً</option>
        </select>
        <div class="fee-input">
          <input type="number" class="f-fee" min="0" value="${b.fee || 0}" placeholder="القيمة" ${locked ? 'disabled' : ''}>
          <span>ج.م</span>
        </div>
        <button class="btn-secondary save-btn" style="margin-top:0;padding:8px" ${locked ? 'disabled' : ''}>حفظ</button>
      </div>
      <details class="diag-box">
        <summary>التشخيص والعلاج والمرفقات</summary>
        <textarea class="f-diag" placeholder="التشخيص..." ${diagLocked ? 'disabled' : ''}>${b.diagnosis || ''}</textarea>
        <textarea class="f-treatment" placeholder="العلاج..." style="margin-top:8px" ${diagLocked ? 'disabled' : ''}>${b.treatment || ''}</textarea>
        <div class="attach-box">
          <label>مرفقات (روشتة / تحاليل / أشعة — حتى 3 صور)</label>
          ${(b.attachments && b.attachments.length) ? `<div class="attach-list">${b.attachments.map(a => `<a href="${a.dataUrl}" target="_blank"><img src="${a.dataUrl}"></a>`).join('')}</div>` : ''}
          <input type="file" class="f-files" accept="image/*" multiple ${diagLocked ? 'disabled' : ''}>
          <div class="attach-list preview"></div>
        </div>
        <button class="btn-primary save-btn save-diag" style="margin-top:8px;padding:10px" ${diagLocked ? 'disabled' : ''}>حفظ التشخيص والعلاج والمرفقات</button>
      </details>
    </div>`;
}

function bindDashCard(card) {
  const id = card.dataset.id;
  card.querySelectorAll('.save-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const booking = [...todayBookings, ...upcomingBookings].find(x => x.id === id);
      const data = {
        status: card.querySelector('.f-status').value,
        paymentStatus: card.querySelector('.f-pay').value,
        fee: parseFloat(card.querySelector('.f-fee').value) || 0,
        diagnosis: card.querySelector('.f-diag').value,
        treatment: card.querySelector('.f-treatment').value
      };
      if (btn.classList.contains('save-diag')) {
        const filesInput = card.querySelector('.f-files');
        const fresh = (filesInput && filesInput._files) || [];
        const merged = [...((booking && booking.attachments) || []), ...fresh].slice(0, 3);
        data.attachments = merged;
        if (filesInput) { filesInput.value = ''; filesInput._files = []; }
      }
      try {
        await db.collection('bookings').doc(id).update(data);
        if (booking) Object.assign(booking, data);
        toast('تم الحفظ');
      } catch (err) { toast('خطأ: ' + err.message); }
    });
  });
  const filesInput = card.querySelector('.f-files');
  if (filesInput) {
    filesInput.addEventListener('change', async () => {
      const picked = [...filesInput.files].slice(0, 3);
      filesInput._files = [];
      const prev = card.querySelector('.preview');
      prev.innerHTML = '';
      for (const f of picked) {
        if (!f.type.startsWith('image/')) { toast('الملف لازم يكون صورة'); continue; }
        const dataUrl = await compressImage(f);
        filesInput._files.push({ name: f.name, dataUrl });
        prev.innerHTML += `<div><a href="${dataUrl}" target="_blank"><img src="${dataUrl}"></a><div class="attach-name">${f.name}</div></div>`;
      }
    });
  }
}

function renderToday() {
  const list = $('today-list');
  const q = ($('today-search') ? $('today-search').value : '').trim();
  let rows = todayBookings;
  if (q) {
    rows = todayBookings.filter(b =>
      b.patientName.includes(q) || (b.phone || '').includes(q) || String(b.seq) === q);
  }
  if (!rows.length) {
    list.innerHTML = `<p class="empty-msg"><i data-lucide="calendar-x"></i>${q ? 'لا توجد نتائج مطابقة' : 'لا توجد حجوزات اليوم'}</p>`;
    icons();
    return;
  }
  const canEditTime = currentUser && currentUser.role === 'doctor';
  list.innerHTML = rows.map(b => `
    <div class="today-row${b.status === 'done' ? ' done' : ''}${b.urgent ? ' urgent' : ''}" onclick="viewBooking('${b.id}')">
      <span class="tr-num${b.seq ? '' : ' urgent'}">${b.seq ? '#' + b.seq : '🚨'}</span>
      <div class="tr-info">
        <strong>${b.patientName}</strong>
        <span>${b.phone} — ${b.clinicName} — ${b.visitType}</span>
      </div>
      <div class="tr-side">
        ${b.scheduledTime ? `<span class="time-badge${canEditTime ? ' editable' : ''}"${canEditTime ? ` onclick="event.stopPropagation();editBookingTime('${b.id}')" title="اضغط لتعديل موعد الكشف"` : ''}><i data-lucide="clock"></i> ${fmtTime(b.scheduledTime)}</span>` : ''}
        <span class="pay-badge ${b.paymentStatus === 'paid' ? 'paid' : 'unpaid'}">${b.paymentStatus === 'paid' ? 'مدفوع' : 'غير مدفوع'}</span>
      </div>
      <button class="btn-primary tr-view" onclick="event.stopPropagation();viewBooking('${b.id}')"><i data-lucide="eye"></i> استعراض الحجز</button>
      ${currentUser && currentUser.role === 'doctor' ? `<button class="btn-danger tr-del" title="حذف الحجز" onclick="event.stopPropagation();deleteBooking('${b.id}')"><i data-lucide="trash-2"></i></button>` : ''}
    </div>`).join('');
  icons();
}

// تعديل موعد الكشف مباشرة من قائمة حجوزات اليوم — للدكتور فقط
async function editBookingTime(id) {
  if (!currentUser || currentUser.role !== 'doctor') return;
  const b = [...todayBookings, ...upcomingBookings].find(x => x.id === id);
  if (!b || b.urgent) return;
  const t = prompt('موعد الكشف الجديد (مثال: 14:30):', b.scheduledTime || '');
  if (t === null) return;
  const m = t.trim().match(/^(\d{1,2})[:：](\d{2})$/);
  if (!m || +m[1] > 23 || +m[2] > 59) { toast('صيغة غير صحيحة — مثال: 14:30'); return; }
  const nt = `${pad(+m[1])}:${m[2]}`;
  try {
    await db.collection('bookings').doc(id).update({ scheduledTime: nt });
    b.scheduledTime = nt;
    sortBookings(todayBookings); sortBookings(upcomingBookings);
    renderToday(); renderUpcoming();
    toast('تم تعديل موعد الكشف');
  } catch (e) { toast('خطأ: ' + e.message); }
}

async function deleteBooking(id) {
  if (!currentUser || currentUser.role !== 'doctor') { toast('الحذف متاح للدكتور فقط'); return; }
  const b = [...todayBookings, ...upcomingBookings].find(x => x.id === id);
  if (!b) return;
  if (!confirm(`حذف حجز ${b.seq ? '#' + b.seq : '🚨 مستعجل'} — ${b.patientName}؟`)) return;
  try {
    await db.collection('bookings').doc(id).delete();
    toast('تم حذف الحجز');
    if ($('detail-modal') && !$('detail-modal').classList.contains('hidden')) closeDetail();
    await loadTodayData(true);
    loadUpcomingData();
    loadStats(true);
    patientsLoadedAt = 0;
  } catch (err) { toast('خطأ: ' + err.message); }
}

function viewBooking(id) {
  const b = [...todayBookings, ...upcomingBookings].find(x => x.id === id);
  if (!b) return;
  const locked = (b.date === todayStr() && currentShift && currentShift.status === 'finalized')
    || (b.status === 'done' && currentUser.role !== 'doctor'); // تم الكشف → مقفول على الموظفين
  const wrap = $('detail-content');
  wrap.innerHTML = dashCardHTML(b, locked);
  bindDashCard(wrap.querySelector('.booking-card'));
  $('detail-modal').classList.remove('hidden');
  icons();
}
function closeDetail() { $('detail-modal').classList.add('hidden'); }

// ضغط الصور قبل الرفع (Firestore حد المستند 1MB)
async function compressImage(file, maxDim = 800, quality = 0.7) {
  return new Promise(res => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * scale);
      c.height = Math.round(img.height * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      res(c.toDataURL('image/jpeg', quality));
    };
    img.onerror = () => { URL.revokeObjectURL(url); res(''); };
    img.src = url;
  });
}

// ---------- زر تقفيل الشفت ----------
function renderShiftButton() {
  const btn = $('shift-btn');
  const isDoctor = currentUser && currentUser.role === 'doctor';
  if (!currentShift || currentShift.status === 'open') {
    btn.textContent = 'تقفيل الشفت';
    btn.classList.remove('finalize');
    btn.disabled = false;
  } else if (currentShift.status === 'pending') {
    if (isDoctor) {
      btn.textContent = 'تأكيد تقفيل الشفت';
      btn.classList.add('finalize');
      btn.disabled = false;
    } else {
      btn.textContent = 'بانتظار تأكيد الدكتور';
      btn.disabled = true;
    }
  } else if (currentShift.status === 'closed') {
    if (isDoctor) {
      btn.textContent = 'غلق الشفت';
      btn.classList.add('finalize');
      btn.disabled = false;
    } else {
      btn.textContent = 'بانتظار غلق Dr';
      btn.disabled = true;
    }
  } else if (currentShift.status === 'finalized') {
    if (isDoctor) {
      btn.textContent = 'فتح شفت جديد';
      btn.classList.remove('finalize');
      btn.disabled = false;
    } else {
      btn.textContent = 'الشفت مغلق ✓';
      btn.disabled = true;
    }
  }
}

async function handleShift() {
  const t = todayStr();
  const ref = db.collection('shifts').doc(t);
  const isDoctor = currentUser.role === 'doctor';
  const total = todayBookings
    .filter(b => b.status !== 'cancelled')
    .reduce((sum, b) => sum + (parseFloat(b.fee) || 0), 0);

  if (!currentShift || currentShift.status === 'open') {
    if (!confirm(isDoctor
      ? `تقفيل الشفت؟\nعدد الحجوزات: ${todayBookings.length}\nإجمالي القيمة: ${total} ج.م`
      : `طلب تقفيل الشفت؟\nسيتم إرسال طلب إلى الدكتور للمراجعة والتأكيد.\nعدد الحجوزات: ${todayBookings.length}\nإجمالي القيمة: ${total} ج.م`)) return;

    await ref.set({
      date: t,
      status: isDoctor ? 'closed' : 'pending',
      total,
      requestedBy: currentUser.id,
      requestedByName: currentUser.name,
      closedBy: isDoctor ? currentUser.id : null,
      closedByName: isDoctor ? currentUser.name : null,
      closedAt: FieldValue.serverTimestamp()
    });
    toast(isDoctor ? 'تم تقفيل الشفت' : 'تم إرسال طلب التقفيل — بانتظار تأكيد الدكتور');
  } else if (currentShift.status === 'pending' && isDoctor) {
    if (!confirm(`تأكيد تقفيل الشفت؟\nالطلب من: ${currentShift.requestedByName || 'موظف'}\nإجمالي القيمة: ${currentShift.total} ج.م`)) return;
    await ref.update({
      status: 'closed',
      confirmedBy: currentUser.id,
      confirmedByName: currentUser.name,
      confirmedAt: FieldValue.serverTimestamp()
    });
    toast('تم تأكيد تقفيل الشفت — اضغط "غلق الشفت" للإنهاء النهائي');
  } else if (currentShift.status === 'closed' && isDoctor) {
    if (!confirm(`غلق الشفت نهائياً بإجمالي ${currentShift.total} ج.م؟ لن يمكن تعديل الحجوزات بعد ذلك.`)) return;
    await ref.update({
      status: 'finalized',
      finalizedBy: currentUser.id,
      finalizedAt: FieldValue.serverTimestamp()
    });
    toast('تم غلق الشفت');
  } else if (currentShift.status === 'finalized' && isDoctor) {
    if (!confirm('فتح شفت جديد لنفس اليوم؟ ستُفتح الحجوزات للتعديل من جديد.')) return;
    await ref.update({
      status: 'open',
      reopenedBy: currentUser.id,
      reopenedByName: currentUser.name,
      reopenedAt: FieldValue.serverTimestamp(),
      finalizedBy: null,
      finalizedAt: null
    });
    toast('تم فتح شفت جديد');
  }
  await loadTodayData();
}

// ---------- الأرشيف ----------
async function searchArchive() {
  const date = $('arch-date').value;
  const patient = $('arch-patient').value.trim();
  const list = $('archive-list');

  let q = db.collection('bookings');
  if (date) q = q.where('date', '==', date);
  else q = q.where('date', '>=', daysAgoStr(90));
  const snap = await q.get();
  const dayResults = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  let results = dayResults;

  if (patient) {
    results = (await searchBookings(patient)).filter(b => !date || b.date === date);
  }
  results.sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.seq || 0) - (a.seq || 0));

  if (!results.length) {
    list.innerHTML = '<p class="empty-msg"><i data-lucide="search-x"></i>لا توجد نتائج</p>';
    icons();
    return;
  }
  // ملخص الإيرادات — يظهر لما الاستعلام بيوم معين (لكل حجوزات اليوم)
  const paid = dayResults.filter(b => b.paymentStatus === 'paid');
  const revenue = paid.reduce((s, b) => s + (parseFloat(b.fee) || 0), 0);
  const unpaidCount = dayResults.filter(b => b.paymentStatus !== 'paid').length;
  const summaryHtml = date ? `
    <div class="arch-summary">
      <div class="as-item"><i data-lucide="calendar-check"></i><div><strong>${dayResults.length}</strong><span>حجز</span></div></div>
      <div class="as-item revenue"><i data-lucide="banknote"></i><div><strong>${revenue} ج.م</strong><span>إجمالي الإيرادات (${paid.length} مدفوع)</span></div></div>
      <div class="as-item"><i data-lucide="clock"></i><div><strong>${unpaidCount}</strong><span>غير مدفوع</span></div></div>
    </div>` : '';

  list.innerHTML = summaryHtml + results.map(b => `
    <div class="booking-card">
      <div class="b-head">
        <span class="b-name">${b.seq ? '#' + b.seq : '🚨'} — ${b.patientName}</span>
        <span class="b-num">${b.date}</span>
      </div>
      <div class="b-info">
        <span><i data-lucide="phone"></i> ${b.phone}</span>
        <span><i data-lucide="cake"></i> ${ageLabel(b)}</span>
        <span><i data-lucide="building-2"></i> ${b.clinicName}</span>
        <span><i data-lucide="clipboard-list"></i> ${b.visitType}</span>
        ${b.scheduledTime ? `<span class="time-badge"><i data-lucide="clock"></i> ${fmtTime(b.scheduledTime)}</span>` : ''}
      </div>
      <div class="b-info">
        <span>الحالة: <span class="status-badge ${statusClass(b.status)}">${statusLabel(b.status)}</span></span>
        <span>الدفع: ${payLabel(b.paymentStatus)}</span>
        <span>القيمة: ${b.fee || 0} ج.م</span>
      </div>
      ${b.diagnosis ? `<div class="p-diag"><strong>التشخيص:</strong> ${b.diagnosis}<br><strong>العلاج:</strong> ${b.treatment || '-'}</div>` : ''}
      ${(b.attachments && b.attachments.length) ? `<div class="attach-list">${b.attachments.map(a => `<a href="${a.dataUrl}" target="_blank"><img src="${a.dataUrl}"></a>`).join('')}</div>` : ''}
    </div>`).join('');
  icons();
}
function clearArchive() {
  $('arch-date').value = '';
  $('arch-patient').value = '';
  $('archive-list').innerHTML = '';
}

// ---------- المرضى ----------
async function loadPatients() {
  // كاش 10 دقايق — القايمة بتقرا حجم كبير من السجلات فممنوع تتحدث مع كل فتحة
  if (Date.now() - patientsLoadedAt < 600000) { renderPatients(); return; }
  patientsLoadedAt = Date.now();
  const snap = await db.collection('bookings').where('date', '>=', daysAgoStr(90)).get();
  const map = {};
  snap.docs.forEach(d => {
    const b = d.data();
    const key = b.phone || b.patientName;
    if (!map[key]) map[key] = { name: b.patientName, phone: b.phone, birth: ageLabel(b), visits: [] };
    map[key].visits.push(b);
    if (b.diagnosis) { map[key].diagnosis = b.diagnosis; map[key].treatment = b.treatment; }
    map[key].lastDate = (map[key].lastDate || '') > (b.date || '') ? map[key].lastDate : (b.date || '');
  });
  allPatients = Object.values(map);
  renderPatients();
}

function renderPatients() {
  const q = ($('pat-search').value || '').trim().toLowerCase();
  const list = $('patients-list');
  const filtered = allPatients.filter(p =>
    !q || p.name.toLowerCase().includes(q) || (p.phone || '').includes(q));

  if (!filtered.length) {
    list.innerHTML = '<p class="empty-msg"><i data-lucide="users"></i>لا يوجد مرضى</p>';
    icons();
    return;
  }
  list.innerHTML = filtered.map(p => `
    <div class="patient-card">
      <div class="p-head">
        <span class="p-name">${p.name}</span>
        <span class="status-badge status-confirmed">${p.visits.length} زيارة</span>
      </div>
      <div class="p-meta"><i data-lucide="phone"></i> ${p.phone || '-'} — <i data-lucide="cake"></i> ${p.birth} — آخر زيارة: ${p.lastDate || '-'}</div>
      ${p.diagnosis ? `<div class="p-diag"><strong>آخر تشخيص:</strong> ${p.diagnosis}<br><strong>العلاج:</strong> ${p.treatment || '-'}</div>` : '<div class="p-meta">لا يوجد تشخيص مسجل</div>'}
    </div>`).join('');
  icons();
}

// ---------- الإعدادات ----------
async function saveSettings() {
  const name = $('set-name').value.trim();
  const pass = $('set-pass').value;

  if (name && name !== currentUser.name) {
    await db.collection('accounts').doc(currentUser.id).update({ name });
    if (currentUser.role !== 'doctor') {
      await db.collection('staff').doc(currentUser.id).update({ name }).catch(() => {});
    }
    currentUser.name = name;
    $('dash-greeting').textContent = `أهلاً، ${name}`;
  }
  if (pass) {
    await db.collection('accounts').doc(currentUser.id).update({ passHash: await sha256(pass) });
    toast('تم تغيير كلمة السر');
    $('set-pass').value = '';
  }
  if (!pass) toast('تم الحفظ');
}

// ---------- تغيير رقم دخول الدكتور ----------
async function changeDoctorLogin() {
  const id = normalizeLogin($('new-login-phone').value);
  if (!id) { toast('اكتب الرقم الجديد'); return; }
  if (id === currentUser.id) { toast('ده نفس الرقم الحالي'); return; }
  if (id === DOCTOR_LOGIN && currentUser.role !== 'doctor') { toast('الرقم ده محجوز'); return; }

  const exists = await db.collection('accounts').doc(id).get();
  if (exists.exists) { toast('الرقم ده مستخدم بالفعل'); return; }

  const acc = await db.collection('accounts').doc(currentUser.id).get();
  await db.collection('accounts').doc(id).set(acc.data());
  await db.collection('accounts').doc(currentUser.id).delete();
  localStorage.setItem('clinic_session', id);
  currentUser.id = id;
  $('new-login-phone').value = '';
  $('current-login').textContent = `رقم الدخول الحالي: ${id}`;
  toast('تم تغيير رقم الدخول — سجل خروج وادخل بالرقم الجديد');
}

// ---------- إدارة العيادات (دكتور فقط) ----------
let selectedDays = new Set();
let editingClinicId = null;

function renderDaysPicker() {
  const box = $('clinic-days');
  box.innerHTML = '';
  selectedDays = new Set();
  DAY_NAMES.forEach((name, i) => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'day-chip';
    chip.textContent = name;
    chip.onclick = () => {
      chip.classList.toggle('selected');
      chip.classList.contains('selected') ? selectedDays.add(i) : selectedDays.delete(i);
    };
    box.appendChild(chip);
  });
}

async function addClinic() {
  const name = $('new-clinic-name').value.trim();
  if (!name) { toast('اكتب اسم العيادة'); return; }
  if (!selectedDays.size) { toast('حدد أيام العمل'); return; }
  const days = [...selectedDays].sort();
  const startTime = $('new-clinic-start').value || null;
  const endTime = $('new-clinic-end').value || null;
  const address = $('new-clinic-address').value.trim() || null;
  const mapLink = $('new-clinic-map').value.trim() || null;
  const arrival = $('new-clinic-arrival').value || null;
  const breakStart = $('new-clinic-break-start').value || null;
  const breakEnd = $('new-clinic-break-end').value || null;

  if (editingClinicId) {
    await db.collection('clinics').doc(editingClinicId).update({ name, days, startTime, endTime, address, mapLink, arrival, breakStart, breakEnd });
    editingClinicId = null;
    toast('تم تعديل العيادة');
  } else {
    await db.collection('clinics').add({ name, days, startTime, endTime, address, mapLink, arrival, breakStart, breakEnd });
    toast('تمت إضافة العيادة');
  }
  $('new-clinic-name').value = '';
  $('new-clinic-start').value = '';
  $('new-clinic-end').value = '';
  $('new-clinic-address').value = '';
  $('new-clinic-map').value = '';
  $('new-clinic-arrival').value = '';
  $('new-clinic-break-start').value = '';
  $('new-clinic-break-end').value = '';
  renderDaysPicker();
  await loadClinics();
  renderClinicsManager();
}

function editClinic(id) {
  const c = clinics.find(x => x.id === id);
  if (!c) return;
  editingClinicId = id;
  $('new-clinic-name').value = c.name;
  $('new-clinic-start').value = c.startTime || '';
  $('new-clinic-end').value = c.endTime || '';
  $('new-clinic-address').value = c.address || '';
  $('new-clinic-map').value = c.mapLink || '';
  $('new-clinic-arrival').value = c.arrival || '';
  $('new-clinic-break-start').value = c.breakStart || '';
  $('new-clinic-break-end').value = c.breakEnd || '';
  renderDaysPicker();
  (c.days || []).forEach(d => {
    const chip = $('clinic-days').children[d];
    if (chip) { chip.classList.add('selected'); selectedDays.add(d); }
  });
  $('new-clinic-name').scrollIntoView({ behavior: 'smooth' });
  toast('عدّل البيانات واضغط "إضافة العيادة" للحفظ');
}

function renderClinicsManager() {
  const box = $('clinics-list');
  if (!clinics.length) { box.innerHTML = '<p class="empty-msg"><i data-lucide="building-2"></i>لا توجد عيادات بعد</p>'; icons(); return; }
  box.innerHTML = clinics.map(c => `
    <div class="clinic-item">
      <div>
        <div>${c.name}${c.hidden ? ' <span class="status-badge status-cancelled">مخفية عن المرضى</span>' : ''}</div>
        <div class="days">الأيام: ${(c.days || []).map(d => DAY_NAMES[d]).join('، ') || 'كل الأيام'}${c.startTime ? ` — من ${fmtTime(c.startTime)} إلى ${fmtTime(c.endTime || '23:00')}` : ''}${c.arrival ? ` — كشف من ${fmtTime(c.arrival)}` : ''}${c.breakStart ? ` — استراحة ${fmtTime(c.breakStart)}-${fmtTime(c.breakEnd || '23:00')}` : ''}${c.address ? ` — ${c.address}` : ''}</div>
      </div>
      <div class="clinic-actions">
        <button class="btn-edit" onclick="toggleClinicVisibility('${c.id}')">${c.hidden ? 'إظهار' : 'إخفاء'}</button>
        <button class="btn-edit" onclick="editClinic('${c.id}')">تعديل</button>
        <button class="btn-danger" onclick="deleteClinic('${c.id}')">حذف</button>
      </div>
    </div>`).join('');
  icons();
}

// إظهار / إخفاء العيادة في قائمة حجز المرضى — للدكتور فقط
async function toggleClinicVisibility(id) {
  const c = clinics.find(x => x.id === id);
  if (!c) return;
  const hiding = !c.hidden;
  if (!confirm(hiding
    ? `إخفاء "${c.name}" من قائمة حجز المرضى؟`
    : `إظهار "${c.name}" للمرضى في قائمة الحجز؟`)) return;
  try {
    await db.collection('clinics').doc(id).update({ hidden: hiding });
    c.hidden = hiding;
    renderClinicsManager();
    renderClinicsSchedule();
    loadClinicsForBooking();
    toast(hiding ? `تم إخفاء "${c.name}" عن المرضى` : `تم إظهار "${c.name}" للمرضى`);
  } catch (err) { toast('خطأ: ' + err.message); }
}

async function deleteClinic(id) {
  if (!confirm('حذف العيادة؟')) return;
  await db.collection('clinics').doc(id).delete();
  await loadClinics();
  renderClinicsManager();
}

// ---------- مواعيد وأماكن العيادات في الصفحة الرئيسية ----------
function clinicMapUrl(c) {
  if (c.mapLink) return c.mapLink;
  const q = encodeURIComponent(`${c.name} ${c.address || ''}`.trim());
  return `https://www.google.com/maps/search/?api=1&query=${q}`;
}

function renderClinicsSchedule() {
  const box = $('clinics-schedule');
  if (!box) return;
  const visible = clinics.filter(c => !c.hidden);
  if (!visible.length) { box.innerHTML = ''; return; }
  const openToday = todayStr();
  box.innerHTML = `<h3 class="sched-title"><i data-lucide="map-pin"></i> مواعيد وأماكن العيادات</h3>` +
    visible.map(c => {
      const isOpen = clinicOpenOn(c, openToday);
      const days = (c.days && c.days.length) ? c.days.map(d => DAY_NAMES[d]).join('، ') : 'كل أيام الأسبوع';
      const hours = c.startTime ? `${fmtTime(c.startTime)} — ${fmtTime(c.endTime || '23:00')}` : 'طوال اليوم';
      return `<div class="clinic-sched-card${isOpen ? '' : ' closed-today'}">
        <div class="cs-head">
          <strong>${c.name}</strong>
          <span class="cs-badge ${isOpen ? 'open' : 'closed'}">${isOpen ? 'مفتوحة اليوم' : 'مغلقة اليوم'}</span>
        </div>
        <div class="cs-row"><i data-lucide="calendar-days"></i><span>${days}</span></div>
        <div class="cs-row"><i data-lucide="clock"></i><span>${hours}</span></div>
        ${c.arrival ? `<div class="cs-row"><i data-lucide="stethoscope"></i><span>ميعاد الكشف: ${fmtTime(c.arrival)}</span></div>` : ''}
        ${c.address ? `<div class="cs-row"><i data-lucide="map-pin"></i><span>${c.address}</span></div>` : ''}
        <a class="cs-map" href="${clinicMapUrl(c)}" target="_blank" rel="noopener"><i data-lucide="navigation"></i> الموقع على الخريطة</a>
      </div>`;
    }).join('');
  icons();
}

// ---------- إضافة موظف (دكتور فقط) ----------
async function addStaff() {
  const name = $('st-name').value.trim();
  const user = $('st-user').value.trim();
  const pass = $('st-pass').value;
  if (!name || !user || !pass) { toast('أدخل كل البيانات'); return; }

  const id = normalizeLogin(user);
  if (!id) { toast('اسم المستخدم غير صالح'); return; }
  if (id === DOCTOR_LOGIN) { toast('هذا الحساب موجود بالفعل'); return; }

  const existing = await db.collection('accounts').doc(id).get();
  if (existing.exists) { toast('اسم المستخدم ده مسجل بالفعل'); return; }

  try {
    await db.collection('accounts').doc(id).set({
      passHash: await sha256(pass),
      name, role: 'nurse',
      createdAt: FieldValue.serverTimestamp()
    });
    await db.collection('staff').doc(id).set({ name });
    $('st-name').value = $('st-user').value = $('st-pass').value = '';
    renderStaffList();
    toast('تمت إضافة الحساب');
  } catch (err) {
    toast('خطأ: ' + err.message);
  }
}

async function renderStaffList() {
  const box = $('staff-list');
  const snap = await db.collection('staff').get();
  if (snap.empty) { box.innerHTML = '<p class="empty-msg" style="padding:10px">لا يوجد موظفين</p>'; icons(); return; }
  box.innerHTML = '<h4 style="margin-top:14px">الموظفون:</h4>' + snap.docs.map(d => {
    const u = d.data();
    return `<div class="clinic-item"><span>${u.name} — ${d.id}</span><button class="btn-danger" style="width:auto;padding:4px 12px;margin:0;font-size:12px" onclick="deleteStaff('${d.id}')">حذف</button></div>`;
  }).join('');
  icons();
}

async function deleteStaff(id) {
  if (!confirm('حذف حساب الموظف؟')) return;
  await db.collection('staff').doc(id).delete();
  await db.collection('accounts').doc(id).delete();
  renderStaffList();
  toast('تم حذف الحساب');
}

// ---------- تسجيل الخروج ----------
function logout() {
  localStorage.removeItem('clinic_session');
  currentUser = null;
  showView('home');
}

// ---------- تبديل التبويبات ----------
function switchTab(name) {
  if (currentUser && currentUser.role !== 'doctor' &&
      !(appSettings.staffTabs || ['today', 'settings']).includes(name)) {
    toast('القائمة دي غير متاحة لحسابك');
    return;
  }
  currentTab = name;
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === name));
  document.querySelectorAll('.nav-item[data-tab]').forEach(t => t.classList.toggle('active', t.dataset.tab === name));
  document.querySelectorAll('.tab-content').forEach(c => c.classList.add('hidden'));
  $('tab-' + name).classList.remove('hidden');
  const pt = $('page-title'); if (pt) pt.textContent = TAB_TITLES[name] || '';
  toggleSidebar(false);
  if (name === 'patients') loadPatients();
  if (name === 'today') { loadTodayData(); loadUpcomingData(); updateHaltUI(); }
  if (name === 'overview') loadStats();
  icons();
}

// ---------- نظرة عامة: إحصائيات ورسوم ----------
let lastStatsFetch = 0;
async function loadStats(force) {
  // كاش 5 دقايق — الإحصائيات بتقرا يوم + آخر 8 أيام كل فتحة
  if (!force && Date.now() - lastStatsFetch < 300000) return;
  lastStatsFetch = Date.now();
  try {
    const [todaySnap, allSnap] = await Promise.all([
      db.collection('bookings').where('date', '==', todayStr()).get(),
      db.collection('bookings').where('date', '>=', daysAgoStr(8)).get()
    ]);
    const t = todayStr();
    const todays = todaySnap.docs.map(d => d.data());
    const all = allSnap.docs.map(d => d.data());

    const patients = new Set(all.map(b => b.phone || b.patientName)).size;
    const pending = todays.filter(b => !['done', 'cancelled'].includes(b.status)).length;
    const revenue = todays.filter(b => b.paymentStatus === 'paid')
      .reduce((s, b) => s + (parseFloat(b.fee) || 0), 0);

    const cards = [
      { icon: 'calendar-check', label: 'حجوزات اليوم', value: todays.length, color: 'var(--teal)', bg: 'var(--teal-soft)' },
      { icon: 'clock', label: 'حجوزات معلقة', value: pending, color: 'var(--navy-3)', bg: 'var(--blue-soft)' },
      { icon: 'users', label: 'إجمالي المرضى', value: patients, color: '#7c3aed', bg: '#ede9fe' },
      { icon: 'banknote', label: 'إيراد اليوم (مدفوع)', value: revenue + ' ج.م', color: 'var(--success)', bg: '#dcfce7' }
    ];
    $('stats-grid').innerHTML = cards.map(c => `
      <div class="stat-card" style="--stat-color:${c.color};--stat-bg:${c.bg}">
        <div class="stat-icon"><i data-lucide="${c.icon}"></i></div>
        <div class="stat-info"><strong>${c.value}</strong><span>${c.label}</span></div>
      </div>`).join('');

    renderCharts(todays, all);
    const tc = $('today-count'); if (tc) tc.textContent = todays.length;
    icons();
  } catch (e) { console.error(e); }
}

let charts = {};
function renderCharts(todays, all) {
  if (!window.Chart) return;
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(); d.setDate(d.getDate() - i);
    const ds = d.toISOString().slice(0, 10);
    days.push({ label: DAY_NAMES[d.getDay()], count: all.filter(b => b.date === ds).length });
  }
  if (charts.week) charts.week.destroy();
  charts.week = new Chart($('chart-week'), {
    type: 'bar',
    data: {
      labels: days.map(d => d.label),
      datasets: [{
        label: 'الحجوزات', data: days.map(d => d.count),
        backgroundColor: 'rgba(14,159,138,.75)', borderRadius: 8, maxBarThickness: 42
      }]
    },
    options: {
      plugins: { legend: { display: false } },
      scales: { y: { beginAtZero: true, ticks: { precision: 0 } } }
    }
  });

  const types = { 'كشف': 0, 'استشارة': 0, 'مستعجل': 0 };
  todays.forEach(b => { if (types[b.visitType] !== undefined) types[b.visitType]++; });
  if (charts.types) charts.types.destroy();
  charts.types = new Chart($('chart-types'), {
    type: 'doughnut',
    data: {
      labels: Object.keys(types),
      datasets: [{
        data: Object.values(types),
        backgroundColor: ['#0e9f8a', '#1e4a75', '#dc2626'],
        borderWidth: 0
      }]
    },
    options: { plugins: { legend: { position: 'bottom' } }, cutout: '62%' }
  });
}

// ---------- تشغيل ----------
// تحديث تلقائي كل 15 دقيقة — تظهر الحجوزات الجديدة في لوحة التحكم بدون ريفرش
setInterval(() => {
  const active = document.querySelector('.view.active');
  if (currentUser && document.visibilityState === 'visible' &&
      active && active.id === 'view-dashboard' && currentTab === 'today') {
    loadTodayData();
    loadUpcomingData();
  }
}, 15 * 60 * 1000);

// استعادة الاتصال بـ Firestore لو النتقطع — بيحل مشكلة "client is offline"
window.addEventListener('online', () => { try { db.enableNetwork(); } catch (e) {} });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') { try { db.enableNetwork(); } catch (e) {} }
});

boot();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
