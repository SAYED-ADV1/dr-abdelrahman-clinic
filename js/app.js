// ============================================================
// عيادتي - نظام إدارة العيادات
// تسجيل الدخول: رقم موبايل أو إيميل + كلمة سر (مخزنة كـ hash)
// ============================================================

// ---------- التهيئة ----------
const app = firebase.initializeApp(firebaseConfig);
const db = firebase.firestore();
const { FieldValue } = firebase.firestore;

const DAY_NAMES = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
// حساب الدكتور الثابت - يتغير من هنا لاحقاً
const DOCTOR_LOGIN = '01148473470';
const DOCTOR_PASSWORD = '123456';

let currentUser = null;   // { id, name, role }
let clinics = [];
let todayBookings = [];
let allPatients = [];
let currentShift = null;
let recognition = null;
let listeningField = null;

// ---------- أدوات ----------
const $ = id => document.getElementById(id);
const todayStr = () => new Date().toISOString().slice(0, 10);
const pad = n => String(n).padStart(2, '0');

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

function showView(name) {
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  $('view-' + name).classList.add('active');
  window.scrollTo(0, 0);
  if (name === 'book') loadClinicsForBooking();
}
function goHome() { showView('home'); }

// ---------- الإقلاع ----------
async function boot() {
  if (firebaseConfig.apiKey.includes('ضع')) {
    document.body.insertAdjacentHTML('afterbegin',
      '<div style="background:#dc2626;color:#fff;text-align:center;padding:14px;font-size:15px;position:relative;z-index:400">⚠️ لازم تحط إعدادات Firebase في js/firebase-config.js الأول — شوف README-AR.md</div>');
    return;
  }
  try {
    await seedDoctor();
  } catch (err) {
    console.error('seedDoctor error:', err);
    document.body.insertAdjacentHTML('afterbegin',
      `<div style="background:#dc2626;color:#fff;text-align:center;padding:14px;font-size:15px;position:relative;z-index:400">⚠️ خطأ في الاتصال بـ Firebase: ${err.message}<br><small>تأكد إن Firestore Database متفعلة وإن Rules مظبوطة (شوف README-AR.md)</small></div>`);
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

// إنشاء حساب الدكتور الثابت أول مرة
async function seedDoctor() {
  const ref = db.collection('accounts').doc(DOCTOR_LOGIN);
  const doc = await ref.get();
  if (!doc.exists) {
    await ref.set({
      passHash: await sha256(DOCTOR_PASSWORD),
      name: 'الدكتور',
      role: 'doctor',
      createdAt: FieldValue.serverTimestamp()
    });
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
  clinics.forEach(c => {
    const opt = document.createElement('option');
    opt.value = c.id;
    opt.textContent = c.name;
    sel.appendChild(opt);
  });
}

// ---------- حجز موعد ----------
function generateBookingNumber() {
  const d = new Date();
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `BK-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${rand}`;
}

$('booking-form').addEventListener('submit', async e => {
  e.preventDefault();
  const clinicId = $('b-clinic').value;
  const clinic = clinics.find(c => c.id === clinicId);
  if (!clinic) { toast('اختر العيادة'); return; }

  let number;
  for (let i = 0; i < 5; i++) {
    number = generateBookingNumber();
    const exists = await db.collection('bookings').doc(number).get();
    if (!exists.exists) break;
    if (i === 4) { toast('خطأ: تعذر توليد رقم حجز فريد'); return; }
  }

  const data = {
    number,
    patientName: $('b-name').value.trim(),
    phone: $('b-phone').value.trim(),
    age: parseInt($('b-age').value),
    visitType: $('b-type').value,
    clinicId: clinic.id,
    clinicName: clinic.name,
    date: todayStr(),
    status: 'new',
    paymentStatus: 'unpaid',
    fee: 0,
    diagnosis: '',
    treatment: '',
    createdAt: FieldValue.serverTimestamp()
  };

  try {
    await db.collection('bookings').doc(number).set(data);
    $('booking-form').classList.add('hidden');
    $('booking-success').classList.remove('hidden');
    $('booking-number').textContent = number;
    window.scrollTo(0, 0);
  } catch (err) {
    toast('حدث خطأ أثناء الحجز: ' + err.message);
  }
});

function resetBooking() {
  $('booking-form').reset();
  $('booking-form').classList.remove('hidden');
  $('booking-success').classList.add('hidden');
}

// ---------- استعلام عن الحجز ----------
$('inquiry-form').addEventListener('submit', async e => {
  e.preventDefault();
  const num = $('i-number').value.trim();
  const phone = $('i-phone').value.trim();
  const result = $('inquiry-result');
  result.classList.add('hidden');

  try {
    const doc = await db.collection('bookings').doc(num).get();
    if (!doc.exists) {
      result.innerHTML = '<p class="empty-msg">لا يوجد حجز بهذا الرقم</p>';
      result.classList.remove('hidden');
      return;
    }
    const b = doc.data();
    if (b.phone !== phone) {
      result.innerHTML = '<p class="empty-msg">رقم الهاتف غير مطابق لهذا الحجز</p>';
      result.classList.remove('hidden');
      return;
    }
    result.innerHTML = `
      <h3>نتيجة الاستعلام</h3>
      <div class="info-row"><span class="label">رقم الحجز</span><span>${b.number}</span></div>
      <div class="info-row"><span class="label">اسم المريض</span><span>${b.patientName}</span></div>
      <div class="info-row"><span class="label">رقم الهاتف</span><span>${b.phone}</span></div>
      <div class="info-row"><span class="label">العمر</span><span>${b.age} سنة</span></div>
      <div class="info-row"><span class="label">نوع الكشف</span><span>${b.visitType}</span></div>
      <div class="info-row"><span class="label">العيادة</span><span>${b.clinicName}</span></div>
      <div class="info-row"><span class="label">تاريخ الحجز</span><span>${b.date}</span></div>
      <div class="info-row"><span class="label">حالة الحجز</span><span class="status-badge ${statusClass(b.status)}">${statusLabel(b.status)}</span></div>`;
    result.classList.remove('hidden');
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
  await loadClinics();
  $('dash-greeting').textContent = `أهلاً، ${currentUser.name}`;
  $('dash-role').textContent = currentUser.role === 'doctor' ? 'دكتور' : 'ممرض / موظف';

  const isDoctor = currentUser.role === 'doctor';
  $('doctor-settings').classList.toggle('hidden', !isDoctor);
  $('doctor-staff').classList.toggle('hidden', !isDoctor);

  $('set-name').value = currentUser.name || '';

  if (isDoctor) {
    renderClinicsManager();
    renderStaffList();
    renderDaysPicker();
  }

  await loadTodayData();
  loadPatients();
  showView('dashboard');
  switchTab('today');
}

// ---------- بيانات اليوم ----------
async function loadTodayData() {
  const t = todayStr();
  const [bSnap, sSnap] = await Promise.all([
    db.collection('bookings').where('date', '==', t).get(),
    db.collection('shifts').doc(t).get()
  ]);
  todayBookings = bSnap.docs.map(d => ({ id: d.id, ...d.data() }));
  currentShift = sSnap.exists ? { id: sSnap.id, ...sSnap.data() } : null;
  renderToday();
  renderShiftButton();
}

function renderToday() {
  const list = $('today-list');
  if (!todayBookings.length) {
    list.innerHTML = '<p class="empty-msg">لا توجد حجوزات اليوم</p>';
    return;
  }
  const locked = currentShift && currentShift.status === 'finalized';
  list.innerHTML = todayBookings.map(b => `
    <div class="booking-card" data-id="${b.id}">
      <div class="b-head">
        <span class="b-name">${b.patientName}</span>
        <span class="b-num">${b.number}</span>
      </div>
      <div class="b-info">
        <span>📞 ${b.phone}</span>
        <span>🎂 ${b.age} سنة</span>
        <span>🏥 ${b.clinicName}</span>
        <span>📋 ${b.visitType}</span>
      </div>
      <div class="card-controls">
        <select class="f-status" ${locked ? 'disabled' : ''}>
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
        <summary>التشخيص والعلاج</summary>
        <textarea class="f-diag" placeholder="التشخيص..." ${locked ? 'disabled' : ''}>${b.diagnosis || ''}</textarea>
        <textarea class="f-treatment" placeholder="العلاج..." style="margin-top:8px" ${locked ? 'disabled' : ''}>${b.treatment || ''}</textarea>
        <button class="btn-primary save-btn" style="margin-top:8px;padding:10px">حفظ التشخيص والعلاج</button>
      </details>
    </div>`).join('');

  list.querySelectorAll('.booking-card').forEach(card => {
    const id = card.dataset.id;
    card.querySelectorAll('.save-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const booking = todayBookings.find(x => x.id === id);
        const data = {
          status: card.querySelector('.f-status').value,
          paymentStatus: card.querySelector('.f-pay').value,
          fee: parseFloat(card.querySelector('.f-fee').value) || 0,
          diagnosis: card.querySelector('.f-diag').value,
          treatment: card.querySelector('.f-treatment').value
        };
        try {
          await db.collection('bookings').doc(id).update(data);
          Object.assign(booking, data);
          toast('تم الحفظ');
        } catch (err) { toast('خطأ: ' + err.message); }
      });
    });
  });
}

// ---------- زر تقفيل الشفت ----------
function renderShiftButton() {
  const btn = $('shift-btn');
  if (!currentShift || currentShift.status === 'open') {
    btn.textContent = 'تقفيل الشفت';
    btn.classList.remove('finalize');
    btn.disabled = false;
  } else if (currentShift.status === 'closed') {
    if (currentUser.role === 'doctor') {
      btn.textContent = 'غلق الشفت';
      btn.classList.add('finalize');
      btn.disabled = false;
    } else {
      btn.textContent = 'الشفت مقفول - بانتظار غلق Dr';
      btn.disabled = true;
    }
  } else {
    btn.textContent = 'الشفت مغلق ✓';
    btn.disabled = true;
  }
}

async function handleShift() {
  const t = todayStr();
  const ref = db.collection('shifts').doc(t);

  if (!currentShift || currentShift.status === 'open') {
    const total = todayBookings
      .filter(b => b.status !== 'cancelled')
      .reduce((sum, b) => sum + (parseFloat(b.fee) || 0), 0);

    if (!confirm(`تقفيل الشفت؟\nعدد الحجوزات: ${todayBookings.length}\nإجمالي القيمة: ${total} ج.م`)) return;

    await ref.set({
      date: t,
      status: 'closed',
      total,
      closedBy: currentUser.id,
      closedByName: currentUser.name,
      closedAt: FieldValue.serverTimestamp()
    });
    toast('تم تقفيل الشفت - بانتظار الدكتور لغلقه');
  } else if (currentShift.status === 'closed' && currentUser.role === 'doctor') {
    if (!confirm(`غلق الشفت نهائياً بإجمالي ${currentShift.total} ج.م؟ لن يمكن تعديل الحجوزات بعد ذلك.`)) return;
    await ref.update({
      status: 'finalized',
      finalizedBy: currentUser.id,
      finalizedAt: FieldValue.serverTimestamp()
    });
    toast('تم غلق الشفت');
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
  const snap = await q.get();
  let results = snap.docs.map(d => ({ id: d.id, ...d.data() }));

  if (patient) {
    const p = patient.toLowerCase();
    results = results.filter(b =>
      b.patientName.toLowerCase().includes(p) || b.phone.includes(patient));
  }
  results.sort((a, b) => (b.date || '').localeCompare(a.date || ''));

  if (!results.length) {
    list.innerHTML = '<p class="empty-msg">لا توجد نتائج</p>';
    return;
  }
  list.innerHTML = results.map(b => `
    <div class="booking-card">
      <div class="b-head">
        <span class="b-name">${b.patientName}</span>
        <span class="b-num">${b.number} — ${b.date}</span>
      </div>
      <div class="b-info">
        <span>📞 ${b.phone}</span>
        <span>🎂 ${b.age} سنة</span>
        <span>🏥 ${b.clinicName}</span>
        <span>📋 ${b.visitType}</span>
      </div>
      <div class="b-info">
        <span>الحالة: <span class="status-badge ${statusClass(b.status)}">${statusLabel(b.status)}</span></span>
        <span>الدفع: ${payLabel(b.paymentStatus)}</span>
        <span>القيمة: ${b.fee || 0} ج.م</span>
      </div>
      ${b.diagnosis ? `<div class="p-diag"><strong>التشخيص:</strong> ${b.diagnosis}<br><strong>العلاج:</strong> ${b.treatment || '-'}</div>` : ''}
    </div>`).join('');
}
function clearArchive() {
  $('arch-date').value = '';
  $('arch-patient').value = '';
  $('archive-list').innerHTML = '';
}

// ---------- المرضى ----------
async function loadPatients() {
  const snap = await db.collection('bookings').get();
  const map = {};
  snap.docs.forEach(d => {
    const b = d.data();
    const key = b.phone || b.patientName;
    if (!map[key]) map[key] = { name: b.patientName, phone: b.phone, age: b.age, visits: [] };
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
    list.innerHTML = '<p class="empty-msg">لا يوجد مرضى</p>';
    return;
  }
  list.innerHTML = filtered.map(p => `
    <div class="patient-card">
      <div class="p-head">
        <span class="p-name">${p.name}</span>
        <span class="status-badge status-confirmed">${p.visits.length} زيارة</span>
      </div>
      <div class="p-meta">📞 ${p.phone || '-'} — 🎂 ${p.age} سنة — آخر زيارة: ${p.lastDate || '-'}</div>
      ${p.diagnosis ? `<div class="p-diag"><strong>آخر تشخيص:</strong> ${p.diagnosis}<br><strong>العلاج:</strong> ${p.treatment || '-'}</div>` : '<div class="p-meta">لا يوجد تشخيص مسجل</div>'}
    </div>`).join('');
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

// ---------- إدارة العيادات (دكتور فقط) ----------
let selectedDays = new Set();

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
  await db.collection('clinics').add({ name, days: [...selectedDays].sort() });
  $('new-clinic-name').value = '';
  renderDaysPicker();
  await loadClinics();
  renderClinicsManager();
  toast('تمت إضافة العيادة');
}

function renderClinicsManager() {
  const box = $('clinics-list');
  if (!clinics.length) { box.innerHTML = '<p class="empty-msg">لا توجد عيادات بعد</p>'; return; }
  box.innerHTML = clinics.map(c => `
    <div class="clinic-item">
      <div>
        <div>${c.name}</div>
        <div class="days">الأيام: ${(c.days || []).map(d => DAY_NAMES[d]).join('، ') || 'كل الأيام'}</div>
      </div>
      <button class="btn-danger" style="width:auto;padding:6px 14px;margin:0;font-size:13px" onclick="deleteClinic('${c.id}')">حذف</button>
    </div>`).join('');
}

async function deleteClinic(id) {
  if (!confirm('حذف العيادة؟')) return;
  await db.collection('clinics').doc(id).delete();
  await loadClinics();
  renderClinicsManager();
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
  if (snap.empty) { box.innerHTML = '<p class="empty-msg" style="padding:10px">لا يوجد موظفين</p>'; return; }
  box.innerHTML = '<h4 style="margin-top:14px">الموظفون:</h4>' + snap.docs.map(d => {
    const u = d.data();
    return `<div class="clinic-item"><span>${u.name} — ${d.id}</span><button class="btn-danger" style="width:auto;padding:4px 12px;margin:0;font-size:12px" onclick="deleteStaff('${d.id}')">حذف</button></div>`;
  }).join('');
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
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === name));
  document.querySelectorAll('.tab-content').forEach(c => c.classList.add('hidden'));
  $('tab-' + name).classList.remove('hidden');
  if (name === 'patients') loadPatients();
  if (name === 'today') loadTodayData();
}

// ---------- تشغيل ----------
boot();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
