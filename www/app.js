/* ==========================================================================
   PT GMI — Aplikasi Penggajian & Insentif Merchandiser
   Complete Client-Side State, Business Formulas & Exact A4 PDF Engine
   ========================================================================== */

const STORAGE_KEY = 'pt_gmi_md_payroll_db_v1';
const IDB_NAME = 'pt_gmi_attachments_db_v1';
const IDB_STORE = 'attachment_pages';

// In-memory caches for attachments:
// attachmentPagesCache: Map<attId, string[]> (rendered dataURL images)
// attachmentRawPdfCache: Map<attId, { bytes: Uint8Array, blobUrl: string }>
const attachmentPagesCache = new Map();
const attachmentRawPdfCache = new Map();

function loadScriptOnce(src) {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${src}"]`);
    if (existing && existing.dataset.loaded === '1') {
      resolve();
      return;
    }
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = () => {
      s.dataset.loaded = '1';
      resolve();
    };
    s.onerror = () => reject(new Error(`Gagal memuat ${src}`));
    document.head.appendChild(s);
  });
}

async function getPdfJsLib() {
  const found = () => window.pdfjsLib || window['pdfjs-dist/build/pdf'] || null;
  if (found()) return found();

  const urls = [
    'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js',
    'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js',
    'https://unpkg.com/pdfjs-dist@3.11.174/build/pdf.min.js'
  ];
  for (const url of urls) {
    try {
      await loadScriptOnce(url);
      if (found()) return found();
    } catch (_) {
      // try next CDN
    }
  }
  return null;
}

async function getPdfLib() {
  if (window.PDFLib) return window.PDFLib;
  const urls = [
    'https://cdnjs.cloudflare.com/ajax/libs/pdf-lib/1.17.1/pdf-lib.min.js',
    'https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js',
    'https://unpkg.com/pdf-lib@1.17.1/dist/pdf-lib.min.js'
  ];
  for (const url of urls) {
    try {
      await loadScriptOnce(url);
      if (window.PDFLib) return window.PDFLib;
    } catch (_) {
      // try next CDN
    }
  }
  return null;
}

function setRawPdfCache(attId, uint8) {
  const prev = attachmentRawPdfCache.get(attId);
  if (prev && prev.blobUrl) {
    try { URL.revokeObjectURL(prev.blobUrl); } catch (_) {}
  }
  const blob = new Blob([uint8], { type: 'application/pdf' });
  const blobUrl = URL.createObjectURL(blob);
  attachmentRawPdfCache.set(attId, { bytes: uint8, blobUrl });
  return blobUrl;
}

function idbOpen() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      resolve(null);
      return;
    }
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbPutPages(attId, pages, rawPdfBytes = null) {
  attachmentPagesCache.set(attId, pages || []);
  if (rawPdfBytes) {
    setRawPdfCache(attId, rawPdfBytes);
  }
  try {
    const db = await idbOpen();
    if (!db) return;
    await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const payload = rawPdfBytes
        ? { pages: pages || [], rawPdfBytes }
        : { pages: pages || [] };
      tx.objectStore(IDB_STORE).put(payload, attId);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  } catch (err) {
    console.warn('IndexedDB put gagal (tetap tersimpan di memori sesi):', err);
  }
}

async function idbDeletePages(attId) {
  attachmentPagesCache.delete(attId);
  const prev = attachmentRawPdfCache.get(attId);
  if (prev && prev.blobUrl) {
    try { URL.revokeObjectURL(prev.blobUrl); } catch (_) {}
  }
  attachmentRawPdfCache.delete(attId);
  try {
    const db = await idbOpen();
    if (!db) return;
    await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).delete(attId);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  } catch (err) {
    console.warn('IndexedDB delete gagal:', err);
  }
}

async function idbLoadAllPages() {
  try {
    const db = await idbOpen();
    if (!db) return;
    await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const store = tx.objectStore(IDB_STORE);
      const req = store.openCursor();
      req.onsuccess = e => {
        const cursor = e.target.result;
        if (cursor) {
          const val = cursor.value;
          if (Array.isArray(val)) {
            attachmentPagesCache.set(cursor.key, val);
          } else if (val && typeof val === 'object') {
            attachmentPagesCache.set(cursor.key, Array.isArray(val.pages) ? val.pages : []);
            if (val.rawPdfBytes) {
              const u8 = val.rawPdfBytes instanceof Uint8Array
                ? val.rawPdfBytes
                : new Uint8Array(val.rawPdfBytes);
              setRawPdfCache(cursor.key, u8);
            }
          }
          cursor.continue();
        } else {
          resolve();
        }
      };
      req.onerror = () => reject(req.error);
    });
  } catch (err) {
    console.warn('IndexedDB load gagal:', err);
  }
}

function readImageFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve([reader.result]);
    reader.onerror = () => reject(reader.error || new Error('Gagal membaca gambar'));
    reader.readAsDataURL(file);
  });
}

async function renderPdfFileToImages(file) {
  const arrayBuffer = await file.arrayBuffer();
  const rawBytes = new Uint8Array(arrayBuffer);
  const pdfjs = await getPdfJsLib();

  if (!pdfjs) {
    // Graceful offline fallback: keep raw PDF bytes for native iframe preview & pdf-lib merge
    return { pages: [], rawBytes };
  }

  if (pdfjs.GlobalWorkerOptions) {
    pdfjs.GlobalWorkerOptions.workerSrc =
      'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  }

  let pdf;
  try {
    pdf = await pdfjs.getDocument({ data: rawBytes.slice(0) }).promise;
  } catch (workerErr) {
    pdf = await pdfjs.getDocument({ data: rawBytes.slice(0), disableWorker: true }).promise;
  }

  const pages = [];
  for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
    const page = await pdf.getPage(pageNum);
    const baseViewport = page.getViewport({ scale: 1 });
    const targetScale = Math.min(2.0, Math.max(1.2, 1500 / Math.max(baseViewport.width, baseViewport.height)));
    const viewport = page.getViewport({ scale: targetScale });

    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    await page.render({ canvasContext: ctx, viewport }).promise;
    pages.push(canvas.toDataURL('image/jpeg', 0.92));
  }
  return { pages, rawBytes };
}

function getTotalPayrollPageCount(record) {
  const atts = Array.isArray(record?.attachments) ? record.attachments : [];
  let extraPages = 0;
  atts.forEach(att => {
    const cached = attachmentPagesCache.get(att.id);
    if (cached && cached.length > 0) {
      extraPages += cached.length;
    } else {
      extraPages += Math.max(1, Number(att.pageCount) || 1);
    }
  });
  return 3 + extraPages;
}

const MONTHS_ID = [
  'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
  'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'
];

const MONTHS_SHORT_ID = [
  'Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun',
  'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'
];

const SEED_DITO_MOTOR_DATES_2026_11 = [
  '2026-10-27', '2026-10-28', '2026-10-30', '2026-10-31',
  '2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04',
  '2026-11-06', '2026-11-07', '2026-11-09', '2026-11-10',
  '2026-11-12', '2026-11-13', '2026-11-14', '2026-11-16',
  '2026-11-18', '2026-11-19', '2026-11-21', '2026-11-23',
  '2026-11-26'
];

function createDitoSeedMotorLogs() {
  return SEED_DITO_MOTOR_DATES_2026_11.map(date => ({ date, owner: 'DITO' }));
}

// ==========================================================================
// 1. DEFAULT SEED DATA (November 2026 — MOHAMAD ANGGEL FRANSDITO)
// ==========================================================================

const DEFAULT_GLOBAL_RATES = {
  baseDays: 26,
  upah: 2446881,
  uangMakan: 275000,
  tunjKehadiran: 282876,
  tunjKesehatan: 100000,
  sewaMotorRate: 250000,
  targetBanner: 150,
  targetEvent: 3,
  rateBranding: 10000,
  rateEvent: 125000,
  rateLembur: 17947,
  rateTitik: 0
};

function createSeedData() {
  return {
    ui: {
      activeMonth: '2026-11',
      activeMdId: 'md-dito',
      activeTab: 'overview',
      previewDocType: 'payroll',
      payrollPreviewShowAll: true
    },
    settings: {
      companyName: 'PT GMI',
      companyAddress:
        'Jl. Raya Mastrip No.856 Warugunung, Karang Pilang, Surabaya 60221, Jawa Timur- Indonesia | Phone: (62-31) 60018888, 7666666 | Fax.: (62-31) 60018898 | www.ptsuparmatbk.com',
      city: 'Surabaya',
      createdBy: 'I Made Arya',
      approvedBy: 'Yuki Susanto',
      processedBy: 'Junika Chintia',
      ...DEFAULT_GLOBAL_RATES
    },
    merchandisers: [
      {
        id: 'md-dito',
        fullName: 'MOHAMAD ANGGEL FRANSDITO',
        nickName: 'Dito',
        address: 'DSN. PURWOREJO RT 02 RW 01, KEL. BRINGIN, KEC. BADAS, KAB. KEDIRI',
        ktp: '3506262506040003',
        bank: 'BCA',
        accountNumber: '1401468540'
      },
      {
        id: 'md-taufan',
        fullName: 'TAUFAN ADITYA PRATAMA',
        nickName: 'Taufan',
        address: 'JL. RAYA PARE NO. 14, KEC. PARE, KAB. KEDIRI',
        ktp: '3506181204990002',
        bank: 'BCA',
        accountNumber: '1401982210'
      },
      {
        id: 'md-michael',
        fullName: 'MICHAEL KURNIAWAN',
        nickName: 'Michael',
        address: 'JL. DHARMAWANGSA NO. 42, KOTA SURABAYA',
        ktp: '3578091508000007',
        bank: 'BCA',
        accountNumber: '1402045581'
      }
    ],
    // Keyed by `${monthStr}__${mdId}`
    payrolls: {
      '2026-11__md-dito': {
        month: '2026-11',
        mdId: 'md-dito',
        workDays: 27,
        motorDays: 21,
        motorLogs: createDitoSeedMotorLogs(),
        attendanceNote: 'Note: Bukti Absensi Kehadiran Terlampir',
        attachmentName: 'Absensi_Dito_Nov2026.pdf'
      },
      '2026-11__md-taufan': {
        month: '2026-11',
        mdId: 'md-taufan',
        workDays: 26,
        motorDays: 22,
        motorLogs: [],
        attendanceNote: 'Note: Bukti Absensi Kehadiran Terlampir',
        attachmentName: ''
      },
      '2026-11__md-michael': {
        month: '2026-11',
        mdId: 'md-michael',
        workDays: 26,
        motorDays: 20,
        motorLogs: [],
        attendanceNote: 'Note: Bukti Absensi Kehadiran Terlampir',
        attachmentName: ''
      }
    },
    // Field installation & incentive logs (paired teams give 100% points to each member)
    incentiveLogs: [
      {
        id: 'log-1',
        month: '2026-11',
        date: '2026-11-03',
        type: 'Pasang Banner',
        teamMode: 'Pasangan',
        members: ['md-dito', 'md-taufan'],
        qty: 45,
        notes: 'Area Kediri Utara - Jalur Pare & Badas'
      },
      {
        id: 'log-2',
        month: '2026-11',
        date: '2026-11-08',
        type: 'Pasang Banner',
        teamMode: 'Pasangan',
        members: ['md-dito', 'md-michael'],
        qty: 50,
        notes: 'Area Kediri Kota - Rute Pasar Pahing'
      },
      {
        id: 'log-3',
        month: '2026-11',
        date: '2026-11-12',
        type: 'Pasang Banner',
        teamMode: 'Pasangan',
        members: ['md-dito', 'md-taufan'],
        qty: 40,
        notes: 'Area Gurah & Wates'
      },
      {
        id: 'log-4',
        month: '2026-11',
        date: '2026-11-19',
        type: 'Pasang Banner',
        teamMode: 'Pasangan',
        members: ['md-dito', 'md-michael'],
        qty: 35,
        notes: 'Area Ngasem & Mojoroto'
      }
    ],
    eventProofs: createSeedEventProofs()
  };
}

const EVENT_SLOT_DEFS = [
  { key: 'loadingIn_in', session: 'LOADING IN', type: 'In', label: 'Loading In — In' },
  { key: 'loadingIn_out', session: 'LOADING IN', type: 'Out', label: 'Loading In — Out' },
  { key: 'loadingOut_in', session: 'LOADING OUT', type: 'In', label: 'Loading Out — In' },
  { key: 'loadingOut_out', session: 'LOADING OUT', type: 'Out', label: 'Loading Out — Out' }
];

function createEmptyEventSlots() {
  return {
    loadingIn_in: { fileName: '', waktu: '', koordinat: '', alamat: '' },
    loadingIn_out: { fileName: '', waktu: '', koordinat: '', alamat: '' },
    loadingOut_in: { fileName: '', waktu: '', koordinat: '', alamat: '' },
    loadingOut_out: { fileName: '', waktu: '', koordinat: '', alamat: '' }
  };
}

function createSeedEventProofs() {
  return [
    {
      id: 'evt-seed-wtd-michael',
      month: '2026-11',
      mdId: 'md-michael',
      namaEvent: 'Event WTD',
      lokasiVenue: 'Hotel Mercure Surabaya Grand Mirama',
      tanggalEvent: '2026-11-15',
      tanggalLoadingIn: '2026-11-15',
      tanggalLoadingOut: '2026-11-15',
      koordinatVenue: '-7.289903, 112.739947',
      slots: createEmptyEventSlots()
    }
  ];
}

function ensureEventProofs(data) {
  if (!Array.isArray(data.eventProofs)) {
    data.eventProofs = createSeedEventProofs();
  } else {
    data.eventProofs.forEach(evt => {
      if (!evt.slots || typeof evt.slots !== 'object') {
        evt.slots = createEmptyEventSlots();
      } else {
        EVENT_SLOT_DEFS.forEach(({ key }) => {
          if (!evt.slots[key] || typeof evt.slots[key] !== 'object') {
            evt.slots[key] = { fileName: '', waktu: '', koordinat: '', alamat: '' };
          }
        });
      }
    });
  }
  return data;
}

function ensureGlobalRatesSettings(data) {
  if (!data.settings || typeof data.settings !== 'object') {
    data.settings = {};
  }
  const activeMd =
    (Array.isArray(data.merchandisers) &&
      (data.merchandisers.find(m => m.id === data.ui?.activeMdId) || data.merchandisers[0])) ||
    null;

  Object.keys(DEFAULT_GLOBAL_RATES).forEach(key => {
    if (data.settings[key] === undefined || data.settings[key] === null || data.settings[key] === '') {
      if (activeMd && activeMd[key] !== undefined && activeMd[key] !== null && activeMd[key] !== '') {
        data.settings[key] = Number(activeMd[key]) || 0;
      } else {
        data.settings[key] = DEFAULT_GLOBAL_RATES[key];
      }
    } else {
      const n = Number(data.settings[key]);
      data.settings[key] = Number.isFinite(n) ? n : DEFAULT_GLOBAL_RATES[key];
    }
  });
  data.settings.baseDays = Math.max(1, Number(data.settings.baseDays) || DEFAULT_GLOBAL_RATES.baseDays);
  data.settings.targetBanner = Math.max(1, Number(data.settings.targetBanner) || DEFAULT_GLOBAL_RATES.targetBanner);
  data.settings.targetEvent = Math.max(1, Number(data.settings.targetEvent) || DEFAULT_GLOBAL_RATES.targetEvent);
  return data;
}

function getGlobalRates() {
  const s = state.settings || {};
  return {
    baseDays: Math.max(1, Number(s.baseDays) || DEFAULT_GLOBAL_RATES.baseDays),
    upah: Number(s.upah ?? DEFAULT_GLOBAL_RATES.upah) || 0,
    uangMakan: Number(s.uangMakan ?? DEFAULT_GLOBAL_RATES.uangMakan) || 0,
    tunjKehadiran: Number(s.tunjKehadiran ?? DEFAULT_GLOBAL_RATES.tunjKehadiran) || 0,
    tunjKesehatan: Number(s.tunjKesehatan ?? DEFAULT_GLOBAL_RATES.tunjKesehatan) || 0,
    sewaMotorRate: Number(s.sewaMotorRate ?? DEFAULT_GLOBAL_RATES.sewaMotorRate) || 0,
    targetBanner: Math.max(1, Number(s.targetBanner) || DEFAULT_GLOBAL_RATES.targetBanner),
    targetEvent: Math.max(1, Number(s.targetEvent) || DEFAULT_GLOBAL_RATES.targetEvent),
    rateBranding: Number(s.rateBranding ?? DEFAULT_GLOBAL_RATES.rateBranding) || 0,
    rateEvent: Number(s.rateEvent ?? DEFAULT_GLOBAL_RATES.rateEvent) || 0,
    rateLembur: Number(s.rateLembur ?? DEFAULT_GLOBAL_RATES.rateLembur) || 0,
    rateTitik: Number(s.rateTitik ?? DEFAULT_GLOBAL_RATES.rateTitik) || 0
  };
}

let state = loadState();

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return createSeedData();
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.merchandisers) || parsed.merchandisers.length === 0) {
      return createSeedData();
    }
    // Seamless upgrade: hydrate seed 21 daily motor dates for Nov 2026 Dito if missing
    if (
      parsed.payrolls &&
      parsed.payrolls['2026-11__md-dito'] &&
      !Array.isArray(parsed.payrolls['2026-11__md-dito'].motorLogs)
    ) {
      parsed.payrolls['2026-11__md-dito'].motorLogs = createDitoSeedMotorLogs();
    }
    // Seamless upgrade: migrate per-MD salary/incentive rates & event proofs
    return ensureEventProofs(ensureGlobalRatesSettings(parsed));
  } catch (err) {
    console.warn('Gagal membaca localStorage, menggunakan seed data:', err);
    return createSeedData();
  }
}

function saveState() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (err) {
    console.error('Gagal menyimpan state:', err);
  }
}

// ==========================================================================
// 2. FORMATTING, CUT-OFF DATES & TERBILANG BAHASA INDONESIA
// ==========================================================================

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Matches `gaji MD 2026` exact comma thousands separator (e.g., 3,426,094)
function formatNumberComma(num) {
  const rounded = Math.round(Number(num) || 0);
  return rounded.toLocaleString('en-US');
}

function formatDecimalComma(num) {
  const val = Number(num) || 0;
  return val.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function parseIsoDateParts(isoStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoStr || '').trim());
  if (!m) return null;
  const year = parseInt(m[1], 10);
  const month = parseInt(m[2], 10);
  const day = parseInt(m[3], 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { year, month, day };
}

function formatDateShortId(isoStr) {
  const p = parseIsoDateParts(isoStr);
  if (!p) return '';
  return `${pad2(p.day)}/${pad2(p.month)}/${p.year}`;
}

function formatDateLongId(isoStr) {
  const p = parseIsoDateParts(isoStr);
  if (!p) return '';
  return `${p.day} ${MONTHS_ID[p.month - 1]} ${p.year}`;
}

/**
 * Formats ISO date (e.g. 2026-10-27 or 2026-11-01) -> "27-Okt-26" / "1-Nov-26"
 * Matches exact date formatting in `LAMPIRAN FORM SEWA MOTOR - DITO` PDF
 */
function formatDateMotorId(isoStr) {
  const p = parseIsoDateParts(isoStr);
  if (!p) return String(isoStr || '');
  const yy = String(p.year).slice(-2);
  return `${p.day}-${MONTHS_SHORT_ID[p.month - 1]}-${yy}`;
}

/**
 * Computes Cut-Off Cycle (default 27 prev month s.d 26 current month, delivery 27 current month)
 * Supports optional custom overrides: startDate, endDate, deliveryDate (ISO YYYY-MM-DD)
 */
function getPeriodInfo(monthStr, overrides = null) {
  const [yStr, mStr] = (monthStr || '2026-11').split('-');
  const year = parseInt(yStr, 10) || 2026;
  const month = parseInt(mStr, 10) || 11; // 1-12

  let prevYear = year;
  let prevMonth = month - 1;
  if (prevMonth < 1) {
    prevMonth = 12;
    prevYear = year - 1;
  }

  const defaultStartIso = `${prevYear}-${pad2(prevMonth)}-27`;
  const defaultEndIso = `${year}-${pad2(month)}-26`;
  const defaultDeliveryIso = `${year}-${pad2(month)}-27`;

  const startIso = parseIsoDateParts(overrides?.startDate) ? overrides.startDate : defaultStartIso;
  const endIso = parseIsoDateParts(overrides?.endDate) ? overrides.endDate : defaultEndIso;
  const deliveryIso = parseIsoDateParts(overrides?.deliveryDate) ? overrides.deliveryDate : defaultDeliveryIso;

  const startShort = formatDateShortId(startIso);
  const endShort = formatDateShortId(endIso);
  const rangeShort = `${startShort} s.d ${endShort}`;

  const startLong = formatDateLongId(startIso);
  const endLong = formatDateLongId(endIso);
  const rangeLong = `${startLong} s.d ${endLong}`;

  const deliveryLong = formatDateLongId(deliveryIso);
  const monthLabel = `${MONTHS_ID[month - 1]} ${year}`;
  const shortMonthBadge = `${MONTHS_ID[month - 1].slice(0, 3)} ${year}`;

  return {
    year,
    month,
    monthStr: `${year}-${pad2(month)}`,
    startIso,
    endIso,
    deliveryIso,
    defaultStartIso,
    defaultEndIso,
    defaultDeliveryIso,
    rangeShort,
    rangeLong,
    deliveryLong,
    monthLabel,
    shortMonthBadge
  };
}

function getEffectivePeriod(monthStr, mdId) {
  const rec = getPayrollRecord(monthStr, mdId || state.ui.activeMdId);
  return getPeriodInfo(monthStr, rec);
}

/**
 * Indonesian Terbilang converter (rounds decimal to nearest rupiah)
 * Example: 3426093.81 -> "Tiga Juta Empat Ratus Dua Puluh Enam Ribu Sembilan Puluh Empat Rupiah"
 */
function terbilangNumber(n) {
  const satuan = [
    '', 'Satu', 'Dua', 'Tiga', 'Empat', 'Lima',
    'Enam', 'Tujuh', 'Delapan', 'Sembilan', 'Sepuluh', 'Sebelas'
  ];

  n = Math.floor(Math.abs(n));
  if (n < 12) return satuan[n];
  if (n < 20) return `${terbilangNumber(n - 10)} Belas`;
  if (n < 100) {
    const puluh = Math.floor(n / 10);
    const sisa = n % 10;
    return `${satuan[puluh]} Puluh${sisa ? ' ' + terbilangNumber(sisa) : ''}`;
  }
  if (n < 200) {
    const sisa = n - 100;
    return `Seratus${sisa ? ' ' + terbilangNumber(sisa) : ''}`;
  }
  if (n < 1000) {
    const ratus = Math.floor(n / 100);
    const sisa = n % 100;
    return `${satuan[ratus]} Ratus${sisa ? ' ' + terbilangNumber(sisa) : ''}`;
  }
  if (n < 2000) {
    const sisa = n - 1000;
    return `Seribu${sisa ? ' ' + terbilangNumber(sisa) : ''}`;
  }
  if (n < 1000000) {
    const ribu = Math.floor(n / 1000);
    const sisa = n % 1000;
    return `${terbilangNumber(ribu)} Ribu${sisa ? ' ' + terbilangNumber(sisa) : ''}`;
  }
  if (n < 1000000000) {
    const juta = Math.floor(n / 1000000);
    const sisa = n % 1000000;
    return `${terbilangNumber(juta)} Juta${sisa ? ' ' + terbilangNumber(sisa) : ''}`;
  }
  if (n < 1000000000000) {
    const miliar = Math.floor(n / 1000000000);
    const sisa = n % 1000000000;
    return `${terbilangNumber(miliar)} Miliar${sisa ? ' ' + terbilangNumber(sisa) : ''}`;
  }
  return String(n);
}

function terbilangRupiah(amount) {
  const rounded = Math.round(Number(amount) || 0);
  if (rounded === 0) return 'Nol Rupiah';
  const prefix = rounded < 0 ? 'Minus ' : '';
  return `${prefix}${terbilangNumber(rounded).replace(/\s+/g, ' ').trim()} Rupiah`;
}

// ==========================================================================
// 3. BUSINESS CALCULATION ENGINES
// ==========================================================================

function getMdById(mdId) {
  return state.merchandisers.find(m => m.id === mdId) || state.merchandisers[0];
}

function getPayrollRecord(monthStr, mdId) {
  const key = `${monthStr}__${mdId}`;
  if (state.payrolls[key]) {
    if (!Array.isArray(state.payrolls[key].motorLogs)) {
      state.payrolls[key].motorLogs = [];
    }
    if (!Array.isArray(state.payrolls[key].attachments)) {
      state.payrolls[key].attachments = [];
    }
    state.payrolls[key].motorDays = state.payrolls[key].motorLogs.length;
    return state.payrolls[key];
  }
  return {
    month: monthStr,
    mdId,
    workDays: 26,
    motorDays: 0,
    motorLogs: [],
    attachments: [],
    attendanceNote: 'Note: Bukti Absensi Kehadiran Terlampir',
    attachmentName: ''
  };
}

/**
 * Exact PT GMI Payroll Formula (Basis 26 Hari Kerja)
 * motorDays is ALWAYS derived directly from Form Sewa Motor Harian (record.motorLogs.length)
 */
function calculatePayroll(md, record) {
  const rates = getGlobalRates();
  const baseDays = rates.baseDays;
  const upah = rates.upah;
  const uangMakan = rates.uangMakan;
  const tunjKehadiran = rates.tunjKehadiran;
  const tunjKesehatan = rates.tunjKesehatan;
  const sewaMotorRate = rates.sewaMotorRate;

  const workDays = Number(record.workDays) || 0;
  const motorDays = Array.isArray(record.motorLogs) ? record.motorLogs.length : 0;

  const totalGajiMonth = upah + uangMakan + tunjKehadiran + tunjKesehatan;
  const totalGajiDayExact = totalGajiMonth / baseDays;
  const rincianGajiExact = totalGajiDayExact * workDays;
  const sewaMotorExact = (sewaMotorRate / baseDays) * motorDays;
  const totalThpExact = rincianGajiExact + sewaMotorExact;

  const totalGajiDayRounded = Math.round(totalGajiDayExact);
  const rincianGajiRounded = Math.round(rincianGajiExact);
  const sewaMotorRounded = Math.round(sewaMotorExact);
  const totalThpRounded = Math.round(totalThpExact);

  return {
    baseDays,
    upah,
    uangMakan,
    tunjKehadiran,
    tunjKesehatan,
    sewaMotorRate,
    workDays,
    motorDays,
    totalGajiMonth,
    totalGajiDayExact,
    totalGajiDayRounded,
    rincianGajiExact,
    rincianGajiRounded,
    sewaMotorExact,
    sewaMotorRounded,
    totalThpExact,
    totalThpRounded,
    terbilang: terbilangRupiah(totalThpRounded)
  };
}

/**
 * Direct Incentive Entry per (monthStr, mdId) with editable banner installation period
 */
function getLogsForMonth(monthStr) {
  return (state.incentiveLogs || [])
    .filter(log => log.month === monthStr)
    .sort((a, b) => (a.date || '').localeCompare(b.date || ''));
}

function getIncentiveEntry(monthStr, mdId) {
  if (!state.incentiveEntries || typeof state.incentiveEntries !== 'object') {
    state.incentiveEntries = {};
  }
  const key = `${monthStr}__${mdId}`;
  if (state.incentiveEntries[key]) {
    return state.incentiveEntries[key];
  }

  // Seamless migration from any legacy logs for initial value
  const logs = getLogsForMonth(monthStr);
  let bannerPcs = 0;
  let eventCount = 0;
  let lemburHours = 0;
  let titikCount = 0;
  logs.forEach(log => {
    if (!Array.isArray(log.members) || !log.members.includes(mdId)) return;
    const qty = Number(log.qty) || 0;
    if (log.type === 'Pasang Banner') bannerPcs += qty;
    else if (log.type === 'Event') eventCount += qty;
    else if (log.type === 'Lembur') lemburHours += qty;
    else if (log.type === 'Titik Baru') titikCount += qty;
  });

  return {
    month: monthStr,
    mdId,
    startDate: '',
    endDate: '',
    deliveryDate: '',
    bannerPcs,
    eventCount,
    lemburHours,
    titikCount,
    note: 'Note: Bukti Pemasangan Branding Terlampir'
  };
}

function calculateIncentiveForMd(md, monthStr) {
  const entry = getIncentiveEntry(monthStr, md.id);
  const bannerPcs = Math.max(0, Number(entry.bannerPcs) || 0);
  const eventCount = Math.max(0, Number(entry.eventCount) || 0);
  const lemburHours = Math.max(0, Number(entry.lemburHours) || 0);
  const titikCount = Math.max(0, Number(entry.titikCount) || 0);

  const rates = getGlobalRates();
  const targetBanner = rates.targetBanner;
  const achievementPct = targetBanner > 0 ? (bannerPcs / targetBanner) * 100 : 0;
  const targetEvent = rates.targetEvent;
  const eventAchievementPct = targetEvent > 0 ? (eventCount / targetEvent) * 100 : 0;

  const insentifBranding = bannerPcs * rates.rateBranding;
  const insentifEvent = eventCount * rates.rateEvent;
  const insentifLembur = lemburHours * rates.rateLembur;
  const insentifTitik = titikCount * rates.rateTitik;
  const totalInsentif = insentifBranding + insentifEvent + insentifLembur + insentifTitik;

  return {
    entry,
    bannerPcs,
    targetBanner,
    achievementPct,
    eventCount,
    targetEvent,
    eventAchievementPct,
    lemburHours,
    titikCount,
    insentifBranding,
    insentifEvent,
    insentifLembur,
    insentifTitik,
    totalInsentif,
    totalInsentifRounded: Math.round(totalInsentif),
    terbilang: terbilangRupiah(totalInsentif)
  };
}

function calculateBannerTeamRecap(monthStr) {
  const logs = getLogsForMonth(monthStr).filter(l => l.type === 'Pasang Banner');
  const teamMap = new Map();
  let totalPhysicalBanners = 0;

  logs.forEach(log => {
    const qty = Number(log.qty) || 0;
    totalPhysicalBanners += qty;
    const memberNames = (log.members || [])
      .map(id => {
        const m = state.merchandisers.find(x => x.id === id);
        return m ? m.nickName : id;
      })
      .sort((a, b) => a.localeCompare(b));
    const key = memberNames.join(' & ') || 'Tidak Diketahui';
    teamMap.set(key, (teamMap.get(key) || 0) + qty);
  });

  const teams = Array.from(teamMap.entries()).map(([teamLabel, pcs]) => ({
    teamLabel,
    pcs
  }));

  const individuals = state.merchandisers.map(md => {
    const inc = calculateIncentiveForMd(md, monthStr);
    return {
      md,
      achPcs: inc.bannerPcs,
      targetPcs: inc.targetBanner,
      pct: inc.achievementPct
    };
  });

  return {
    teams,
    individuals,
    totalPhysicalBanners
  };
}

// ==========================================================================
// 4. EXACT A4 PDF TEMPLATES (Matching `gaji MD 2026` Pixel-for-Pixel)
// ==========================================================================

const SIG_CREATED_BY_KEY = 'sig_created_by';

function getCreatedBySignatureUrl() {
  const arr = attachmentPagesCache.get(SIG_CREATED_BY_KEY);
  return Array.isArray(arr) && arr.length > 0 ? arr[0] : '';
}

function renderCreatedBySignatureHtml() {
  const sigUrl = getCreatedBySignatureUrl();
  if (!state.settings?.showDigitalSignature || !sigUrl) return '';
  return `<img class="gmi-sign-img" src="${sigUrl}" alt="Tanda Tangan" />`;
}

function syncSignatureToggleUi() {
  const sigUrl = getCreatedBySignatureUrl();
  const isOn = Boolean(state.settings?.showDigitalSignature);
  const ownerName = (state.settings?.createdBy || 'Dibuat Oleh').trim();

  const ownerEl = document.getElementById('sigOwnerNameLabel');
  if (ownerEl) ownerEl.textContent = ownerName;

  ['setShowSigToggle', 'incShowSigToggle', 'prShowSigToggle'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.checked = isOn;
  });

  const setText = document.getElementById('setShowSigText');
  if (setText) setText.textContent = isOn ? 'Aktif' : 'Nonaktif';

  ['incSigStatusBadge', 'prSigStatusBadge'].forEach(id => {
    const badge = document.getElementById(id);
    if (!badge) return;
    if (!sigUrl) {
      badge.className = 'pill-amber';
      badge.textContent = 'Belum ada TTD';
    } else if (isOn) {
      badge.className = 'pill-green';
      badge.textContent = 'Aktif di PDF';
    } else {
      badge.className = 'pill-blue';
      badge.textContent = 'Nonaktif';
    }
  });

  const dropZone = document.getElementById('sigDropZone');
  const preview = document.getElementById('sigPreviewContent');
  const clearBtn = document.getElementById('clearSigBtn');
  if (dropZone && preview) {
    if (sigUrl) {
      dropZone.classList.add('has-sig');
      preview.innerHTML = `<img src="${sigUrl}" alt="Preview Tanda Tangan Digital" />`;
      if (clearBtn) clearBtn.hidden = false;
    } else {
      dropZone.classList.remove('has-sig');
      preview.innerHTML = `<strong>+ Tarik &amp; Lepas / Unggah Gambar Tanda Tangan</strong><span>Format PNG / JPG / WEBP (background transparan disarankan)</span>`;
      if (clearBtn) clearBtn.hidden = true;
    }
  }
}

async function saveCreatedBySignature(dataUrl) {
  await idbPutPages(SIG_CREATED_BY_KEY, [dataUrl]);
  state.settings = { ...state.settings, showDigitalSignature: true };
  saveState();
  renderAll();
  showToast('Tanda tangan digital disimpan & diaktifkan pada PDF');
}

function processSignatureImageFile(file) {
  if (!file) return;
  if (!file.type || !file.type.startsWith('image/')) {
    showToast('File tanda tangan harus berupa gambar (PNG, JPG, WEBP)');
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    const img = new Image();
    img.onload = async () => {
      const maxDim = 900;
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      const scale = w && h ? Math.min(1, maxDim / Math.max(w, h)) : 1;
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(w * scale));
      canvas.height = Math.max(1, Math.round(h * scale));
      const ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      // Preserve PNG transparency cleanly
      const outUrl = canvas.toDataURL('image/png');
      await saveCreatedBySignature(outUrl);
    };
    img.onerror = () => showToast('Gagal memuat gambar tanda tangan');
    img.src = reader.result;
  };
  reader.onerror = () => showToast('Gagal membaca file tanda tangan');
  reader.readAsDataURL(file);
}

function trimTransparentCanvas(srcCanvas) {
  const ctx = srcCanvas.getContext('2d');
  const w = srcCanvas.width;
  const h = srcCanvas.height;
  const imgData = ctx.getImageData(0, 0, w, h).data;
  let minX = w, minY = h, maxX = -1, maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const alpha = imgData[(y * w + x) * 4 + 3];
      if (alpha > 10) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) return null; // empty canvas
  const pad = 10;
  minX = Math.max(0, minX - pad);
  minY = Math.max(0, minY - pad);
  maxX = Math.min(w - 1, maxX + pad);
  maxY = Math.min(h - 1, maxY + pad);
  const out = document.createElement('canvas');
  out.width = maxX - minX + 1;
  out.height = maxY - minY + 1;
  out.getContext('2d').drawImage(srcCanvas, minX, minY, out.width, out.height, 0, 0, out.width, out.height);
  return out.toDataURL('image/png');
}

function renderKopHtml(title) {
  const s = state.settings;
  return `
    <div class="gmi-kop">
      <div class="gmi-kop-company">${escapeHtml(s.companyName)}</div>
      <div class="gmi-kop-title">${escapeHtml(title)}</div>
      <div class="gmi-kop-addr">${escapeHtml(s.companyAddress)}</div>
    </div>
  `;
}

/**
 * PAKET CETAK LAPORAN PENGGAJIAN (2 HALAMAN)
 * Identik 100% dengan file referensi `gaji MD 2026`
 */
function buildPayrollPdfHtml(md, monthStr) {
  const record = getPayrollRecord(monthStr, md.id);
  const period = getPeriodInfo(monthStr, record);
  const calc = calculatePayroll(md, record);
  const s = state.settings;
  const noteText = (record.attendanceNote || 'Note: Bukti Absensi Kehadiran Terlampir').trim();

  // HALAMAN 1: LAPORAN PENGGAJIAN MERCHANDISER
  const page1 = `
    <div class="a4-sheet">
      <div class="gmi-frame">
        ${renderKopHtml('LAPORAN PENGGAJIAN MERCHANDISER')}
        <div class="gmi-body">
          <div class="gmi-section-bar">Informasi Merchandiser</div>

          <table class="gmi-info-table">
            <tr>
              <td class="lbl">Nama</td>
              <td class="val">: ${escapeHtml(md.fullName)}</td>
            </tr>
            <tr>
              <td class="lbl">Alamat</td>
              <td class="val">: ${escapeHtml(md.address)}</td>
            </tr>
            <tr>
              <td class="lbl">No. Ktp</td>
              <td class="val">: ${escapeHtml(md.ktp)}</td>
            </tr>
            <tr>
              <td class="lbl">Nominal Gaji dan Insentif</td>
              <td class="val">
                <span class="gmi-nominal-inline">
                  <span>Rp</span>
                  <span>${formatNumberComma(calc.totalThpRounded)}</span>
                </span>
              </td>
            </tr>
          </table>

          <div class="gmi-section-bar mt-sec">RINCIAN PEMBAYARAN</div>
          <div class="gmi-sub-line">Penggajian Merchandiser</div>

          <table class="gmi-period-table">
            <tr>
              <td class="lbl">Periode Perhitungan</td>
              <td class="val">${escapeHtml(period.rangeShort)}</td>
            </tr>
          </table>

          <!-- Tabel 1: Dasar Perhitungan Gaji -->
          <div class="gmi-block-title">Dasar Perhitungan Gaji</div>
          <table class="gmi-calc-table">
            <thead>
              <tr>
                <th class="col-comp">Komponen</th>
                <th class="col-days">Hari kerja</th>
                <th class="col-nom">Nominal</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>Upah</td>
                <td class="center">${calc.baseDays}</td>
                <td><div class="gmi-rp-cell"><span>Rp</span><span>${formatNumberComma(calc.upah)}</span></div></td>
              </tr>
              <tr>
                <td>Uang Makan</td>
                <td class="center">${calc.baseDays}</td>
                <td><div class="gmi-rp-cell"><span>Rp</span><span>${formatNumberComma(calc.uangMakan)}</span></div></td>
              </tr>
              <tr>
                <td>Tunjangan Kehadiran</td>
                <td class="center">${calc.baseDays}</td>
                <td><div class="gmi-rp-cell"><span>Rp</span><span>${formatNumberComma(calc.tunjKehadiran)}</span></div></td>
              </tr>
              <tr>
                <td>Tunjangan Kesehatan</td>
                <td class="center">${calc.baseDays}</td>
                <td><div class="gmi-rp-cell"><span>Rp</span><span>${formatNumberComma(calc.tunjKesehatan)}</span></div></td>
              </tr>
              <tr>
                <td class="center bold">Total Gaji/Month</td>
                <td class="center bold">${calc.baseDays}</td>
                <td class="bold"><div class="gmi-rp-cell"><span>Rp</span><span>${formatNumberComma(calc.totalGajiMonth)}</span></div></td>
              </tr>
              <tr>
                <td class="center bold">Total Gaji/Day</td>
                <td></td>
                <td class="bold"><div class="gmi-rp-cell"><span>Rp</span><span>${formatNumberComma(calc.totalGajiDayRounded)}</span></div></td>
              </tr>
            </tbody>
          </table>

          <!-- Tabel 2: Rincian Gaji -->
          <div class="gmi-block-title">Rincian Gaji</div>
          <table class="gmi-calc-table">
            <thead>
              <tr>
                <th class="col-comp">Gaji/Day</th>
                <th class="col-days">Hari Kerja</th>
                <th class="col-nom">Jumlah</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td class="center">Total Gaji/Day</td>
                <td class="cyan-cell">${calc.workDays}</td>
                <td><div class="gmi-rp-cell"><span>Rp</span><span>${formatNumberComma(calc.rincianGajiRounded)}</span></div></td>
              </tr>
            </tbody>
          </table>

          <!-- Tabel 3: Tunjangan MD -->
          <div class="gmi-block-title">Tunjangan MD</div>
          <table class="gmi-calc-table">
            <thead>
              <tr>
                <th class="col-comp">Komponen</th>
                <th class="col-days">Hari Pemakaian</th>
                <th class="col-nom">Jumlah</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td class="center">Sewa Motor</td>
                <td class="cyan-cell">${calc.motorDays}</td>
                <td><div class="gmi-rp-cell"><span>Rp</span><span>${formatNumberComma(calc.sewaMotorRounded)}</span></div></td>
              </tr>
            </tbody>
          </table>

          <!-- Highlight Bar: TOTAL TAKE HOME PAY -->
          <table class="gmi-thp-table">
            <tr>
              <td>TOTAL TAKE HOME PAY</td>
              <td><div class="gmi-rp-cell"><span>Rp</span><span>${formatNumberComma(calc.totalThpRounded)}</span></div></td>
            </tr>
          </table>

          <!-- Payment & Bank Info -->
          <table class="gmi-pay-table">
            <tr>
              <td class="lbl red-bold">Biaya Yang Harus di Bayarkan</td>
              <td class="val-bold">
                <span class="gmi-nominal-inline">
                  <span>Rp</span>
                  <span>${formatNumberComma(calc.totalThpRounded)}</span>
                </span>
              </td>
            </tr>
            <tr>
              <td class="lbl">Nama</td>
              <td>: ${escapeHtml(md.fullName)}</td>
            </tr>
            <tr>
              <td class="lbl">Bank</td>
              <td>: ${escapeHtml(md.bank)}</td>
            </tr>
            <tr>
              <td class="lbl">No Rekening</td>
              <td>: ${escapeHtml(md.accountNumber)}</td>
            </tr>
          </table>

          <div class="gmi-note">${escapeHtml(noteText)}</div>

          <div class="gmi-date-right">${escapeHtml(s.city)}, ${escapeHtml(period.deliveryLong)}</div>

          <div class="gmi-sign-grid">
            <div>
              <div class="gmi-sign-role">Dibuat Oleh,</div>
              <div class="gmi-sign-gap">${renderCreatedBySignatureHtml()}</div>
              <div class="gmi-sign-name">${escapeHtml(s.createdBy)}</div>
            </div>
            <div>
              <div class="gmi-sign-role">Disetujui Oleh,</div>
              <div class="gmi-sign-gap"></div>
              <div class="gmi-sign-name">${escapeHtml(s.approvedBy)}</div>
            </div>
            <div>
              <div class="gmi-sign-role">Diproses Oleh,</div>
              <div class="gmi-sign-gap"></div>
              <div class="gmi-sign-name">${escapeHtml(s.processedBy)}</div>
            </div>
          </div>

          <div class="gmi-page-footer">Halaman 1</div>
        </div>
      </div>
    </div>
  `;

  // HALAMAN 2: TANDA TERIMA LAPORAN PENGGAJIAN MERCHANDISER
  const page2 = `
    <div class="a4-sheet">
      <div class="gmi-receipt-frame">
        ${renderKopHtml('TANDA TERIMA LAPORAN PENGGAJIAN MERCHANDISER')}
        <div class="gmi-receipt-body">
          <div class="gmi-receipt-date">Tanggal Penyerahan : ${escapeHtml(period.deliveryLong)}</div>

          <table class="gmi-receipt-table">
            <tr>
              <td class="lbl">Telah diterima dari</td>
              <td>: ${escapeHtml(s.companyName)}</td>
            </tr>
            <tr>
              <td class="lbl">Sejumlah Uang</td>
              <td>
                <span class="gmi-gold-inline">
                  <span>Rp</span>
                  <span>${formatNumberComma(calc.totalThpRounded)}</span>
                </span>
              </td>
            </tr>
            <tr>
              <td class="lbl">Terbilang</td>
              <td>: ${escapeHtml(calc.terbilang)}</td>
            </tr>
            <tr>
              <td class="lbl">Informasi</td>
              <td>: Pembayaran Gaji Merchandiser Tanggal ${escapeHtml(period.rangeLong)}</td>
            </tr>
            <tr>
              <td class="lbl">Pembayaran secara</td>
              <td>: Transfer Bank ke Bank ${escapeHtml(md.bank)} ${escapeHtml(md.accountNumber)} a.n.${escapeHtml(md.fullName)}</td>
            </tr>
          </table>

          <div class="gmi-receipt-total-wrap">
            <div class="gmi-receipt-total-bar">
              <span class="gmi-receipt-total-label">TOTAL</span>
              <span class="gmi-rp-cell"><span>Rp</span><span>${formatNumberComma(calc.totalThpRounded)}</span></span>
            </div>
          </div>

          <div class="gmi-receipt-receiver">
            <div class="gmi-receipt-receiver-inner">Penerima,</div>
          </div>
        </div>
      </div>
    </div>
  `;

  // HALAMAN 3: LAMPIRAN FORM SEWA MOTOR HARIAN
  const defaultOwner = (md.nickName || md.fullName || 'MD').trim().toUpperCase();
  const sortedMotorLogs = [...(record.motorLogs || [])].sort((a, b) =>
    String(a.date || '').localeCompare(String(b.date || ''))
  );

  // Group frequency by owner (if empty, show default owner with record.motorDays)
  const ownerFreqMap = new Map();
  if (sortedMotorLogs.length > 0) {
    sortedMotorLogs.forEach(item => {
      const owner = (item.owner || defaultOwner).trim().toUpperCase();
      ownerFreqMap.set(owner, (ownerFreqMap.get(owner) || 0) + 1);
    });
  } else {
    ownerFreqMap.set(defaultOwner, calc.motorDays);
  }

  const motorDataRows = sortedMotorLogs.length
    ? sortedMotorLogs
        .map(
          item => `
            <tr>
              <td class="center">${escapeHtml(formatDateMotorId(item.date))}</td>
              <td class="center">${escapeHtml((item.owner || defaultOwner).trim().toUpperCase())}</td>
            </tr>
          `
        )
        .join('')
    : `
        <tr>
          <td colspan="2" class="center" style="font-style: italic; color: #555;">Belum ada rincian tanggal sewa motor harian</td>
        </tr>
      `;

  const motorSummaryRows = Array.from(ownerFreqMap.entries())
    .map(
      ([owner, freq]) => `
        <tr>
          <td class="center">${escapeHtml(owner)}</td>
          <td class="center">${freq}</td>
        </tr>
      `
    )
    .join('');

  const page3 = `
    <div class="a4-sheet">
      <div class="gmi-motor-wrap">
        <div class="gmi-motor-title">LAMPIRAN FORM SEWA MOTOR - ${escapeHtml(defaultOwner)}</div>

        <table class="gmi-motor-table">
          <thead>
            <tr>
              <th colspan="2" class="motor-green-head">FORM SEWA MOTOR</th>
            </tr>
            <tr>
              <th class="motor-yellow-head">Tanggal</th>
              <th class="motor-yellow-head">Pemilik Motor</th>
            </tr>
          </thead>
          <tbody>
            ${motorDataRows}
            <tr>
              <td class="motor-yellow-head">Sewa Motor</td>
              <td class="motor-yellow-head">Frekuensi</td>
            </tr>
            ${motorSummaryRows}
          </tbody>
        </table>

        <div class="gmi-motor-date">${escapeHtml(s.city)}, ${escapeHtml(period.deliveryLong)}</div>

        <table class="gmi-motor-sign">
          <tr>
            <td>Diajukan oleh,</td>
            <td>Disetujui oleh,</td>
          </tr>
          <tr class="sign-box-row">
            <td><div class="gmi-motor-sign-cell">${renderCreatedBySignatureHtml()}<span>${escapeHtml(s.createdBy)}</span></div></td>
            <td>${escapeHtml(s.approvedBy)}</td>
          </tr>
        </table>
      </div>
    </div>
  `;

  // HALAMAN 4+: LAMPIRAN TAMBAHAN (PDF / GAMBAR)
  const attachments = Array.isArray(record.attachments) ? record.attachments : [];
  let pageCounter = 3;
  const attachmentSheets = [];

  attachments.forEach(att => {
    const pages = attachmentPagesCache.get(att.id) || [];
    const rawPdf = attachmentRawPdfCache.get(att.id);

    // Imported .PDF files are always appended directly (original pages intact) during PDF export!
    if (rawPdf && rawPdf.blobUrl) {
      const pdfPageCount = Math.max(1, Number(att.pageCount) || 1);
      const startPage = pageCounter + 1;
      const endPage = pageCounter + pdfPageCount;
      pageCounter = endPage;
      const pageRangeLabel =
        pdfPageCount > 1
          ? `Halaman ${startPage} s/d ${endPage} (${pdfPageCount} hal PDF asli)`
          : `Halaman ${startPage} (1 hal PDF asli)`;

      attachmentSheets.push(`
        <div class="a4-sheet" data-raw-pdf-att-id="${escapeHtml(att.id)}">
          <div class="gmi-att-sheet-inner">
            <div class="gmi-att-header">
              <span class="gmi-att-title">FILE PDF LAMPIRAN: ${escapeHtml(att.title || att.fileName)}</span>
              <span class="gmi-att-meta">${escapeHtml(pageRangeLabel)}</span>
            </div>
            <div class="gmi-att-media-box">
              <iframe class="gmi-att-pdf-frame" src="${rawPdf.blobUrl}#toolbar=0&navpanes=0&scrollbar=0" title="${escapeHtml(att.title || att.fileName)}"></iframe>
            </div>
          </div>
        </div>
      `);
      return;
    }

    if (pages.length === 0) {
      pageCounter += 1;
      attachmentSheets.push(`
        <div class="a4-sheet">
          <div class="gmi-att-sheet-inner">
            <div class="gmi-att-header">
              <span class="gmi-att-title">LAMPIRAN: ${escapeHtml(att.title || att.fileName)}</span>
              <span class="gmi-att-meta">Halaman ${pageCounter}</span>
            </div>
            <div class="gmi-att-media-box" style="border: 1px dashed #999; color: #555; font-size: 10pt; padding: 20px; text-align: center;">
              File "${escapeHtml(att.fileName)}" sedang dimuat atau perlu diunggah ulang.
            </div>
          </div>
        </div>
      `);
      return;
    }

    pages.forEach((dataUrl, idx) => {
      pageCounter += 1;
      const partLabel = pages.length > 1 ? ` (Bagian ${idx + 1}/${pages.length})` : '';
      attachmentSheets.push(`
        <div class="a4-sheet">
          <div class="gmi-att-sheet-inner">
            <div class="gmi-att-header">
              <span class="gmi-att-title">LAMPIRAN: ${escapeHtml(att.title || att.fileName)}${escapeHtml(partLabel)}</span>
              <span class="gmi-att-meta">${escapeHtml(md.fullName)} &bull; Halaman ${pageCounter}</span>
            </div>
            <div class="gmi-att-media-box">
              <img class="gmi-att-img" src="${dataUrl}" alt="${escapeHtml(att.title || att.fileName)}" />
            </div>
          </div>
        </div>
      `);
    });
  });

  return page1 + page2 + page3 + attachmentSheets.join('');
}

function getEventPhotoStorageKey(evtId, slotKey) {
  return `evtimg_${evtId}_${slotKey}`;
}

function getEventProofsForMd(monthStr, mdId) {
  if (!Array.isArray(state.eventProofs)) state.eventProofs = [];
  return state.eventProofs
    .filter(evt => evt.month === monthStr && evt.mdId === mdId)
    .sort((a, b) => (a.tanggalEvent || '').localeCompare(b.tanggalEvent || '') || a.id.localeCompare(b.id));
}

function getEventPhotoDataUrl(evt, slotKey) {
  const pages = attachmentPagesCache.get(getEventPhotoStorageKey(evt.id, slotKey));
  return Array.isArray(pages) && pages.length > 0 ? pages[0] : '';
}

function diffMinutesIso(startVal, endVal) {
  if (!startVal || !endVal) return null;
  const s = new Date(startVal);
  const e = new Date(endVal);
  if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime())) return null;
  const mins = (e.getTime() - s.getTime()) / 60000;
  return mins > 0 ? mins : null;
}

function formatDurationLabel(minutes) {
  if (minutes === null || minutes === undefined || minutes <= 0) return '—';
  const hrs = minutes / 60;
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  if (h > 0 && m > 0) return `${hrs.toFixed(1)} jam (${h}j ${m}m)`;
  if (h > 0) return `${h} jam`;
  return `${m} menit`;
}

function formatDateTimeShortId(isoDt) {
  if (!isoDt) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(isoDt));
  if (!m) return String(isoDt);
  const [, y, mo, d, hh, mm] = m;
  return `${d}/${mo}/${y} ${hh}:${mm}`;
}

function getEventProofStats(evt) {
  let photoCount = 0;
  EVENT_SLOT_DEFS.forEach(({ key }) => {
    if (getEventPhotoDataUrl(evt, key)) photoCount += 1;
  });
  const liMins = diffMinutesIso(evt.slots?.loadingIn_in?.waktu, evt.slots?.loadingIn_out?.waktu);
  const loMins = diffMinutesIso(evt.slots?.loadingOut_in?.waktu, evt.slots?.loadingOut_out?.waktu);
  const totalMins = (liMins || 0) + (loMins || 0);
  const totalHours = Math.round((totalMins / 60) * 100) / 100;
  return {
    photoCount,
    isComplete: photoCount === 4,
    liMins,
    loMins,
    totalMins,
    totalHours
  };
}

function compressImageFileToDataUrl(file, maxDim = 1600, quality = 0.86) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = reader.result;
      const img = new Image();
      img.onload = () => {
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        if (!w || !h || (w <= maxDim && h <= maxDim && file.size < 900 * 1024)) {
          resolve(dataUrl);
          return;
        }
        const scale = Math.min(1, maxDim / Math.max(w, h));
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(w * scale);
        canvas.height = Math.round(h * scale);
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.onerror = () => resolve(dataUrl);
      img.src = dataUrl;
    };
    reader.onerror = () => reject(reader.error || new Error('Gagal membaca file gambar'));
    reader.readAsDataURL(file);
  });
}

const EVENTS_PER_A4_PAGE = 3;

function buildEventProofCardHtml(evt) {
  const stats = getEventProofStats(evt);
  const subtitleText = `${evt.namaEvent || 'Kegiatan Event'}${evt.lokasiVenue ? ' - ' + evt.lokasiVenue : ''}`;
  const dateLabel = evt.tanggalEvent ? formatDateLongId(evt.tanggalEvent) : '-';
  const coordLabel = (evt.koordinatVenue || '').trim();

  const renderCell = (slotDef) => {
    const imgUrl = getEventPhotoDataUrl(evt, slotDef.key);

    return `
      <div class="gmi-event-cell">
        <div class="gmi-event-cell-label">${escapeHtml(slotDef.type)}</div>
        <div class="gmi-event-photo-box">
          ${
            imgUrl
              ? `<img src="${imgUrl}" alt="${escapeHtml(slotDef.label)}" />`
              : `<div class="gmi-event-photo-empty"><strong>${escapeHtml(slotDef.type)}</strong><br/>Belum ada foto</div>`
          }
        </div>
      </div>
    `;
  };

  const liDateIso = evt.tanggalLoadingIn || evt.tanggalEvent || '';
  const loDateIso = evt.tanggalLoadingOut || evt.tanggalEvent || '';
  const liDateShort = liDateIso ? formatDateShortId(liDateIso) : '';
  const loDateShort = loDateIso ? formatDateShortId(loDateIso) : '';
  const metaRight = [
    coordLabel ? `GPS: ${coordLabel}` : '',
    `${stats.photoCount}/4 Foto`
  ]
    .filter(Boolean)
    .join(' • ');

  return `
    <div class="gmi-event-card">
      <div class="gmi-event-card-head">
        <span class="gmi-event-card-title">${escapeHtml(subtitleText)}</span>
        <span class="gmi-event-card-meta">${escapeHtml(metaRight)}</span>
      </div>
      <div class="gmi-event-row-groups">
        <div class="gmi-event-group">
          <div class="gmi-event-group-bar">
            <span>LOADING IN</span>
            <span class="gmi-event-group-dur">${escapeHtml(liDateShort)}</span>
          </div>
          <div class="gmi-event-grid-2">
            ${renderCell(EVENT_SLOT_DEFS[0])}
            ${renderCell(EVENT_SLOT_DEFS[1])}
          </div>
        </div>
        <div class="gmi-event-group">
          <div class="gmi-event-group-bar">
            <span>LOADING OUT</span>
            <span class="gmi-event-group-dur">${escapeHtml(loDateShort)}</span>
          </div>
          <div class="gmi-event-grid-2">
            ${renderCell(EVENT_SLOT_DEFS[2])}
            ${renderCell(EVENT_SLOT_DEFS[3])}
          </div>
        </div>
      </div>
    </div>
  `;
}

function buildEventProofSheetHtml(eventsList, md, pageNumber = 3) {
  const list = Array.isArray(eventsList) ? eventsList : [eventsList];
  const mdDisplay = (md.nickName || md.fullName || 'MD').toUpperCase();
  const titleText = `LAMPIRAN LEMBUR - ${mdDisplay}`;
  const totalPhotos = list.reduce((acc, evt) => acc + getEventProofStats(evt).photoCount, 0);
  const totalSlots = list.length * 4;
  const totalMins = list.reduce((acc, evt) => acc + getEventProofStats(evt).totalMins, 0);

  return `
    <div class="a4-sheet">
      <div class="gmi-event-sheet">
        <div class="gmi-event-header">
          <div class="gmi-event-title">${escapeHtml(titleText)}</div>
          <div class="gmi-event-meta-line">
            Personel: ${escapeHtml(md.fullName)}
          </div>
        </div>

        <div class="gmi-event-cards-stack">
          ${list.map(evt => buildEventProofCardHtml(evt)).join('')}
        </div>

        <div class="gmi-event-footer">
          <span>Bukti Kehadiran GPS: ${totalPhotos}/${totalSlots} Foto${totalMins > 0 ? ` &bull; Total Durasi Lembur: ${formatDurationLabel(totalMins)}` : ''}</span>
          <span>Halaman ${pageNumber}</span>
        </div>
      </div>
    </div>
  `;
}

function buildEventProofPagesHtml(eventProofs, md, startPageNumber = 3) {
  const pages = [];
  for (let i = 0; i < eventProofs.length; i += EVENTS_PER_A4_PAGE) {
    const chunk = eventProofs.slice(i, i + EVENTS_PER_A4_PAGE);
    pages.push(buildEventProofSheetHtml(chunk, md, startPageNumber + pages.length));
  }
  return pages.join('');
}

/**
 * PAKET CETAK LAPORAN INSENTIF (2 HALAMAN + HAL 3+ LAMPIRAN BUKTI EVENT)
 * Hal 1: Laporan Pembayaran Insentif Merchandiser
 * Hal 2: Tanda Terima Pembayaran Insentif
 * Hal 3+: Lampiran Lembur & Bukti Foto Event (Grid 4 Foto GPS per Event)
 */
function buildIncentivePdfHtml(md, monthStr) {
  const inc = calculateIncentiveForMd(md, monthStr);
  const rates = getGlobalRates();
  const period = getPeriodInfo(monthStr, inc.entry);
  const s = state.settings;
  const noteText = (inc.entry.note || 'Note: Bukti Pemasangan Branding Terlampir').trim();
  const monthNameOnly = MONTHS_ID[period.month - 1] || '';
  const fmtDotOrDash = (val) => {
    const rounded = Math.round(Number(val) || 0);
    return rounded === 0 ? '-' : rounded.toLocaleString('id-ID');
  };
  const fmtAchQty = (val) => {
    const n = Number(val) || 0;
    return Number.isInteger(n) ? n.toLocaleString('id-ID') : String(n).replace('.', ',');
  };
  const brandingPctLabel = `${Math.round(inc.achievementPct)}%`;
  const eventPctLabel = `${Math.round(inc.eventAchievementPct)}%`;

  // HALAMAN 1: LAPORAN PEMBAYARAN INSENTIF MERCHANDISER
  const page1 = `
    <div class="a4-sheet">
      <div class="gmi-frame">
        ${renderKopHtml('LAPORAN PEMBAYARAN INSENTIF MERCHANDISER')}
        <div class="gmi-body">
          <div class="gmi-section-bar">Informasi Merchandiser</div>

          <table class="gmi-info-table">
            <tr>
              <td class="lbl">Nama</td>
              <td class="val">: ${escapeHtml(md.fullName)} (${escapeHtml(md.nickName)})</td>
            </tr>
            <tr>
              <td class="lbl">Alamat</td>
              <td class="val">: ${escapeHtml(md.address)}</td>
            </tr>
            <tr>
              <td class="lbl">No. Ktp</td>
              <td class="val">: ${escapeHtml(md.ktp)}</td>
            </tr>
            <tr>
              <td class="lbl">Nominal Pembayaran Insentif</td>
              <td class="val">
                <span class="gmi-nominal-inline">
                  <span>Rp</span>
                  <span>${formatNumberComma(inc.totalInsentifRounded)}</span>
                </span>
              </td>
            </tr>
          </table>

          <div class="gmi-section-bar mt-sec">RINCIAN PEMBAYARAN</div>
          <div class="gmi-sub-line">Insentif Merchandiser</div>

          <table class="gmi-period-table">
            <tr>
              <td class="lbl">Periode Pemasangan</td>
              <td class="val">${escapeHtml(period.rangeShort)}</td>
            </tr>
          </table>

          <!-- Hasil Ketercapaian Branding -->
          <div class="gmi-block-title">Hasil Ketercapaian Branding Bulan ${escapeHtml(monthNameOnly)}</div>
          <table class="gmi-inc-ach-table">
            <thead>
              <tr>
                <th style="width: 34%;">Bonus Per Bulan</th>
                <th style="width: 15%;">Ach</th>
                <th style="width: 15%;">Satuan</th>
                <th style="width: 15%;">Presentase</th>
                <th style="width: 21%;">Jumlah</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>Insentif Branding</td>
                <td class="center">${fmtAchQty(inc.bannerPcs)}</td>
                <td class="center">Pcs</td>
                <td class="center">${escapeHtml(brandingPctLabel)}</td>
                <td><div class="gmi-rp-cell"><span>Rp</span><span>${fmtDotOrDash(inc.insentifBranding)}</span></div></td>
              </tr>
              <tr>
                <td>Insentif Event</td>
                <td class="center">${fmtAchQty(inc.eventCount)}</td>
                <td class="center">Event</td>
                <td class="center">${escapeHtml(eventPctLabel)}</td>
                <td><div class="gmi-rp-cell"><span>Rp</span><span>${fmtDotOrDash(inc.insentifEvent)}</span></div></td>
              </tr>
              <tr>
                <td>Insentif Lembur</td>
                <td class="center">${fmtAchQty(inc.lemburHours)}</td>
                <td class="center">Jam</td>
                <td class="center"></td>
                <td><div class="gmi-rp-cell"><span>Rp</span><span>${fmtDotOrDash(inc.insentifLembur)}</span></div></td>
              </tr>
              <tr>
                <td>Insentif Pencarian Titik branding</td>
                <td class="center">${fmtAchQty(inc.titikCount)}</td>
                <td class="center">Titik</td>
                <td class="center">0%</td>
                <td><div class="gmi-rp-cell"><span>Rp</span><span>${fmtDotOrDash(inc.insentifTitik)}</span></div></td>
              </tr>
              <tr class="inc-ach-total-row">
                <td colspan="4" class="total-lbl">Total</td>
                <td><div class="gmi-rp-cell"><span>Rp</span><span>${fmtDotOrDash(inc.totalInsentifRounded)}</span></div></td>
              </tr>
            </tbody>
          </table>

          <!-- Payment & Bank Info -->
          <table class="gmi-pay-table">
            <tr>
              <td class="lbl red-bold">Biaya Yang Harus di Bayarkan</td>
              <td class="val-bold">
                <span class="gmi-nominal-inline">
                  <span>Rp</span>
                  <span>${formatNumberComma(inc.totalInsentifRounded)}</span>
                </span>
              </td>
            </tr>
            <tr>
              <td class="lbl">Nama</td>
              <td>: ${escapeHtml(md.fullName)}</td>
            </tr>
            <tr>
              <td class="lbl">Bank</td>
              <td>: ${escapeHtml(md.bank)}</td>
            </tr>
            <tr>
              <td class="lbl">No Rekening</td>
              <td>: ${escapeHtml(md.accountNumber)}</td>
            </tr>
          </table>

          <div class="gmi-note">${escapeHtml(noteText)}</div>

          <div class="gmi-date-right">${escapeHtml(s.city)}, ${escapeHtml(period.deliveryLong)}</div>

          <div class="gmi-sign-grid">
            <div>
              <div class="gmi-sign-role">Dibuat Oleh,</div>
              <div class="gmi-sign-gap">${renderCreatedBySignatureHtml()}</div>
              <div class="gmi-sign-name">${escapeHtml(s.createdBy)}</div>
            </div>
            <div>
              <div class="gmi-sign-role">Disetujui Oleh,</div>
              <div class="gmi-sign-gap"></div>
              <div class="gmi-sign-name">${escapeHtml(s.approvedBy)}</div>
            </div>
            <div>
              <div class="gmi-sign-role">Diproses Oleh,</div>
              <div class="gmi-sign-gap"></div>
              <div class="gmi-sign-name">${escapeHtml(s.processedBy)}</div>
            </div>
          </div>

          <div class="gmi-page-footer">Halaman 1</div>
        </div>
      </div>
    </div>
  `;

  // HALAMAN 2: TANDA TERIMA PEMBAYARAN INSENTIF MERCHANDISER
  const page2 = `
    <div class="a4-sheet">
      <div class="gmi-receipt-frame">
        ${renderKopHtml('TANDA TERIMA PEMBAYARAN INSENTIF MERCHANDISER')}
        <div class="gmi-receipt-body">
          <div class="gmi-receipt-date">Tanggal Penyerahan : ${escapeHtml(period.deliveryLong)}</div>

          <table class="gmi-receipt-table">
            <tr>
              <td class="lbl">Telah diterima dari</td>
              <td>: ${escapeHtml(s.companyName)}</td>
            </tr>
            <tr>
              <td class="lbl">Sejumlah Uang</td>
              <td>
                <span class="gmi-gold-inline">
                  <span>Rp</span>
                  <span>${formatNumberComma(inc.totalInsentifRounded)}</span>
                </span>
              </td>
            </tr>
            <tr>
              <td class="lbl">Terbilang</td>
              <td>: ${escapeHtml(inc.terbilang)}</td>
            </tr>
            <tr>
              <td class="lbl">Informasi</td>
              <td>: Pembayaran Insentif Merchandiser Tanggal ${escapeHtml(period.rangeLong)}</td>
            </tr>
            <tr>
              <td class="lbl">Pembayaran secara</td>
              <td>: Transfer Bank ke Bank ${escapeHtml(md.bank)} ${escapeHtml(md.accountNumber)} a.n.${escapeHtml(md.fullName)}</td>
            </tr>
          </table>

          <div class="gmi-receipt-total-wrap">
            <div class="gmi-receipt-total-bar">
              <span class="gmi-receipt-total-label">TOTAL</span>
              <span class="gmi-rp-cell"><span>Rp</span><span>${formatNumberComma(inc.totalInsentifRounded)}</span></span>
            </div>
          </div>

          <div class="gmi-receipt-receiver">
            <div class="gmi-receipt-receiver-inner">Penerima,</div>
          </div>
        </div>
      </div>
    </div>
  `;

  const eventProofs = getEventProofsForMd(monthStr, md.id);
  const eventPagesHtml = buildEventProofPagesHtml(eventProofs, md, 3);

  return page1 + page2 + eventPagesHtml;
}

window.printSingleEventProof = function (eventId) {
  if (window.MobileBridge && window.MobileBridge.isNative()) { window.downloadSingleEventProof(eventId); return; }
  const evt = (state.eventProofs || []).find(e => e.id === eventId);
  if (!evt) return;
  const md = getMdById(evt.mdId);
  const printRoot = document.getElementById('printRoot');
  printRoot.innerHTML = buildEventProofSheetHtml(evt, md, 1);

  const safeEvent = (evt.namaEvent || 'Event').replace(/[^A-Za-z0-9]+/g, '_');
  const safeMd = (md.nickName || md.fullName || 'MD').replace(/[^A-Za-z0-9]+/g, '_');
  const originalTitle = document.title;
  document.title = `Lampiran_Event_${safeMd}_${safeEvent}`;

  const restore = () => {
    document.title = originalTitle;
    window.removeEventListener('afterprint', restore);
  };
  window.addEventListener('afterprint', restore);

  setTimeout(() => window.print(), 100);
};

window.downloadSingleEventProof = async function (eventId) {
  const evt = (state.eventProofs || []).find(e => e.id === eventId);
  if (!evt) return;
  const md = getMdById(evt.mdId);
  if (typeof window.html2pdf === 'undefined') {
    window.printSingleEventProof(eventId);
    return;
  }
  showToast('Menyiapkan PDF 1 halaman Lampiran Event A4...');
  const temp = document.createElement('div');
  temp.innerHTML = buildEventProofSheetHtml(evt, md, 1);
  const sheet = temp.querySelector('.a4-sheet');
  sheet.style.boxShadow = 'none';
  sheet.style.margin = '0';
  sheet.style.width = '210mm';
  sheet.style.height = '297mm';
  sheet.style.padding = '14mm';
  sheet.style.boxSizing = 'border-box';
  sheet.style.overflow = 'hidden';
  sheet.style.zoom = '1';
  sheet.style.background = '#ffffff';

  const imgs = Array.from(sheet.querySelectorAll('img'));
  await Promise.all(imgs.map(img => (img.decode ? img.decode().catch(() => {}) : Promise.resolve())));

  const safeEvent = (evt.namaEvent || 'Event').replace(/[^A-Za-z0-9]+/g, '_');
  const safeMd = (md.nickName || md.fullName || 'MD').replace(/[^A-Za-z0-9]+/g, '_');
  const fileName = `Lampiran_Event_${safeMd}_${safeEvent}.pdf`;
  try {
    const canvas = await window
      .html2pdf()
      .set({
        margin: 0,
        html2canvas: { scale: 2, useCORS: true, backgroundColor: '#ffffff', logging: false, scrollX: 0, scrollY: 0 },
        jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' }
      })
      .from(sheet.cloneNode(true))
      .toCanvas()
      .get('canvas');
    const pdfDoc = await window
      .html2pdf()
      .set({ margin: 0, jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' } })
      .from(document.createElement('div'))
      .toPdf()
      .get('pdf');
    pdfDoc.addImage(canvas.toDataURL('image/jpeg', 0.96), 'JPEG', 0, 0, 210, 297, undefined, 'FAST');
    if (window.MobileBridge) { await window.MobileBridge.saveJsPdf(pdfDoc, fileName); } else { pdfDoc.save(fileName); }
    showToast(`Berhasil menyiapkan ${fileName} (1 halaman A4)`);
  } catch (err) {
    console.error('Export single event PDF gagal:', err);
    window.printSingleEventProof(eventId);
  }
};

// ==========================================================================
// 5. PDF EXPORT ENGINE (Vector A4 Print + Direct .pdf Download)
// ==========================================================================

function printPdfPackage(docType) {
  if (window.MobileBridge && window.MobileBridge.isNative()) { downloadPdfDirect(docType); return; }
  const md = getMdById(state.ui.activeMdId);
  const monthStr = state.ui.activeMonth;

  // If payroll contains raw PDF attachments (unrendered iframes), Chrome's window.print()
  // prints a dark gray box for PDF iframes — automatically use exact A4 downloadPdfDirect instead!
  if (docType === 'payroll') {
    const rec = getPayrollRecord(monthStr, md.id);
    const hasRawPdf = (rec.attachments || []).some(
      att => !(attachmentPagesCache.get(att.id)?.length > 0) && attachmentRawPdfCache.has(att.id)
    );
    if (hasRawPdf && typeof window.html2pdf !== 'undefined') {
      showToast('Menggabungkan lampiran PDF ke format A4 presisi...');
      downloadPdfDirect(docType);
      return;
    }
  }

  const printRoot = document.getElementById('printRoot');

  printRoot.innerHTML =
    docType === 'incentive'
      ? buildIncentivePdfHtml(md, monthStr)
      : buildPayrollPdfHtml(md, monthStr);

  const safeName = md.fullName.replace(/[^A-Za-z0-9]+/g, '_');
  const prefix = docType === 'incentive' ? 'Insentif_MD' : 'Gaji_MD';
  const originalTitle = document.title;
  document.title = `${prefix}_${monthStr}_${safeName}`;

  const restore = () => {
    document.title = originalTitle;
    window.removeEventListener('afterprint', restore);
  };
  window.addEventListener('afterprint', restore);

  setTimeout(() => {
    window.print();
  }, 100);
}

async function downloadPdfDirect(docType) {
  const md = getMdById(state.ui.activeMdId);
  const monthStr = state.ui.activeMonth;
  const record = getPayrollRecord(monthStr, md.id);
  const safeName = md.fullName.replace(/[^A-Za-z0-9]+/g, '_');
  const prefix = docType === 'incentive' ? 'Insentif_MD' : 'Gaji_MD';
  const fileName = `${prefix}_${monthStr}_${safeName}.pdf`;

  if (typeof window.html2pdf === 'undefined') {
    showToast('Membuka dialog Cetak / Save as PDF A4 presisi...');
    printPdfPackage(docType);
    return;
  }

  showToast('Menyiapkan file PDF A4 dengan margin rapi...');

  // Build detached DOM container (never mounted in shifted viewport) so html2pdf mounts each sheet at exact (0,0) with ZERO left/right offset clipping
  const tempContainer = document.createElement('div');
  tempContainer.innerHTML =
    docType === 'incentive'
      ? buildIncentivePdfHtml(md, monthStr)
      : buildPayrollPdfHtml(md, monthStr);

  const sheets = Array.from(tempContainer.querySelectorAll('.a4-sheet'));
  sheets.forEach(sheet => {
    sheet.style.boxShadow = 'none';
    sheet.style.margin = '0';
    sheet.style.width = '210mm';
    sheet.style.height = '297mm';
    sheet.style.padding = '14mm';
    sheet.style.boxSizing = 'border-box';
    sheet.style.overflow = 'hidden';
    sheet.style.zoom = '1';
    sheet.style.background = '#ffffff';
  });

  try {
    // Pre-decode any embedded images so html2canvas never captures blank <img>
    const imgs = Array.from(tempContainer.querySelectorAll('img'));
    await Promise.all(
      imgs.map(img =>
        img.decode ? img.decode().catch(() => {}) : Promise.resolve()
      )
    );

    const hasRawPdfSheets = sheets.some(
      s => s.dataset.rawPdfAttId && attachmentRawPdfCache.has(s.dataset.rawPdfAttId)
    );

    // Helper to capture one detached .a4-sheet to high-res JPEG dataURL (exact 210x297mm, zero offset!)
    const captureSheetToJpeg = async (sheetIdx) => {
      const sheetClone = sheets[sheetIdx].cloneNode(true);
      const canvas = await window
        .html2pdf()
        .set({
          margin: 0,
          html2canvas: {
            scale: 2,
            useCORS: true,
            backgroundColor: '#ffffff',
            logging: false,
            scrollX: 0,
            scrollY: 0
          },
          jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' }
        })
        .from(sheetClone)
        .toCanvas()
        .get('canvas');
      return canvas.toDataURL('image/jpeg', 0.98);
    };

    // Path A: Imported .PDF files present -> DIRECTLY APPEND all original pages of each imported .PDF in exact order!
    if (hasRawPdfSheets) {
      // Helper to trigger safe blob download
      const triggerPdfDownload = async (bytes, totalPages) => {
        if (window.MobileBridge) {
          await window.MobileBridge.saveAndShareBytes(bytes, fileName, 'application/pdf');
        } else {
          const blob = new Blob([bytes], { type: 'application/pdf' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url; a.download = fileName;
          document.body.appendChild(a); a.click(); a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 15000);
        }
        showToast(`Berhasil menyiapkan ${fileName} (${totalPages} halaman)`);
      };

      // Build ordered list of PDF binary chunks (DOM A4 pages + raw imported PDF bytes in exact sequence)
      const pdfChunks = [];
      let pendingDomPdf = null;

      const flushDomPdf = () => {
        if (pendingDomPdf) {
          pdfChunks.push(new Uint8Array(pendingDomPdf.output('arraybuffer')));
          pendingDomPdf = null;
        }
      };

      for (let i = 0; i < sheets.length; i++) {
        const sheet = sheets[i];
        const rawPdfAttId = sheet.dataset.rawPdfAttId;

        if (rawPdfAttId && attachmentRawPdfCache.has(rawPdfAttId)) {
          flushDomPdf();
          pdfChunks.push(attachmentRawPdfCache.get(rawPdfAttId).bytes);
        } else {
          const imgData = await captureSheetToJpeg(i);
          if (!pendingDomPdf) {
            pendingDomPdf = await window
              .html2pdf()
              .set({
                margin: 0,
                jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' }
              })
              .from(document.createElement('div'))
              .toPdf()
              .get('pdf');
          } else {
            pendingDomPdf.addPage('a4', 'portrait');
          }
          pendingDomPdf.addImage(imgData, 'JPEG', 0, 0, 210, 297, undefined, 'FAST');
        }
      }
      flushDomPdf();

      // Primary: Local zero-dependency SimplePdfMerger (100% offline, appends exact original PDF pages)
      if (window.SimplePdfMerger) {
        try {
          const mergedResult = await window.SimplePdfMerger.merge(pdfChunks);
          await triggerPdfDownload(mergedResult.bytes, mergedResult.pageCount);
          return;
        } catch (localMergeErr) {
          console.warn('SimplePdfMerger gagal, mencoba pdf-lib fallback:', localMergeErr);
        }
      }

      // Secondary fallback: pdf-lib direct copyPages (if online)
      const pdfLib = await getPdfLib();
      if (pdfLib) {
        const merged = await pdfLib.PDFDocument.create();
        for (const chunkBytes of pdfChunks) {
          const srcPdf = await pdfLib.PDFDocument.load(chunkBytes);
          const copied = await merged.copyPages(srcPdf, srcPdf.getPageIndices());
          copied.forEach(p => merged.addPage(p));
        }
        const finalBytes = await merged.save();
        await triggerPdfDownload(finalBytes, merged.getPageCount());
        return;
      }

      showToast('Gagal menggabungkan file PDF lampiran. Pastikan file PDF tidak terenkripsi password.');
      return;
    }

    // Path B: No imported .PDF attachments -> render every A4 sheet cleanly via jsPDF (210x297mm)
    let pdfDoc = null;
    for (let i = 0; i < sheets.length; i++) {
      const sheet = sheets[i];
      if (sheet.dataset.rawPdfAttId && attachmentRawPdfCache.has(sheet.dataset.rawPdfAttId)) {
        // Replace uncapturable iframe with a clear informative note if offline without pdf-lib/pdf.js
        const box = sheet.querySelector('.gmi-att-media-box');
        if (box) {
          box.innerHTML =
            '<div style="border:1px dashed #64748b;padding:24px;text-align:center;color:#334155;font-size:10.5pt;line-height:1.5;max-width:85%;">' +
            '<strong>File PDF terlampir tersimpan, namun browser sedang offline (pdf.js / pdf-lib belum termuat).</strong><br/><br/>' +
            'Sambungkan ke internet lalu klik <em>Export PDF Gaji</em> lagi untuk menggabungkan halaman PDF otomatis, atau unggah lampiran dalam format gambar (JPG/PNG) untuk mode offline.' +
            '</div>';
        }
      }
      const imgData = await captureSheetToJpeg(i);
      if (!pdfDoc) {
        pdfDoc = await window
          .html2pdf()
          .set({
            margin: 0,
            jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' }
          })
          .from(document.createElement('div'))
          .toPdf()
          .get('pdf');
      } else {
        pdfDoc.addPage('a4', 'portrait');
      }
      pdfDoc.addImage(imgData, 'JPEG', 0, 0, 210, 297, undefined, 'FAST');
    }

    if (pdfDoc) {
      if (window.MobileBridge) { await window.MobileBridge.saveJsPdf(pdfDoc, fileName); } else { pdfDoc.save(fileName); }
      showToast(`Berhasil menyiapkan ${fileName} (${sheets.length} halaman A4)`);
    }
  } catch (err) {
    console.error('html2pdf error:', err);
    showToast('Beralih ke Cetak PDF A4 browser...');
    printPdfPackage(docType);
  }
}

// ==========================================================================
// 6. UI RENDERING FUNCTIONS
// ==========================================================================

const TAB_META = {
  overview: {
    title: 'Ringkasan Operasional',
    subtitle: 'Monitoring penggajian & insentif Merchandiser berbasis cut-off 27 s/d 26'
  },
  payroll: {
    title: 'Modul Penggajian Bulanan',
    subtitle: 'Kalkulasi prorata 26 hari kerja, form sewa motor harian, terbilang & PDF 3 halaman'
  },
  incentive: {
    title: 'Modul Insentif & Bukti Event',
    subtitle: 'Periode banner, jumlah branding, lampiran bukti foto event GPS (Loading In/Out) & PDF A4 otomatis'
  },
  master: {
    title: 'Master Data Merchandiser',
    subtitle: 'Biodata & rekening bank per personel MD (komponen gaji & tarif insentif diatur di Pengaturan & Kop)'
  },
  preview: {
    title: 'Studio Pratinjau & Export PDF A4',
    subtitle: 'Verifikasi tata letak dokumen identik PT GMI sebelum dicetak atau diunduh'
  },
  settings: {
    title: 'Pengaturan Tarif Gaji, Insentif & Kop Surat',
    subtitle: 'Atur komponen gaji standar, target & tarif insentif seragam untuk semua MD, kop surat & backup data'
  }
};

function renderAll() {
  syncGlobalControls();
  renderSidebarCutoff();
  renderOverviewTab();
  renderPayrollTab();
  renderIncentiveTab();
  renderMasterTab();
  renderPreviewStudio();
  renderSettingsTab();
  syncSignatureToggleUi();
}

function syncGlobalControls() {
  const monthInput = document.getElementById('globalMonth');
  const mdSelect = document.getElementById('globalMd');
  monthInput.value = state.ui.activeMonth;

  // Ensure activeMdId exists
  if (!state.merchandisers.some(m => m.id === state.ui.activeMdId)) {
    state.ui.activeMdId = state.merchandisers[0]?.id || '';
  }

  mdSelect.innerHTML = state.merchandisers
    .map(
      m =>
        `<option value="${escapeHtml(m.id)}" ${m.id === state.ui.activeMdId ? 'selected' : ''}>${escapeHtml(m.fullName)} (${escapeHtml(m.nickName)})</option>`
    )
    .join('');
}

function renderSidebarCutoff() {
  const period = getEffectivePeriod(state.ui.activeMonth, state.ui.activeMdId);
  document.getElementById('sidebarCutoffText').textContent = period.rangeShort;
  document.getElementById('sidebarDeliveryText').textContent = `Penyerahan: ${period.deliveryLong}`;
}

function renderOverviewTab() {
  const monthStr = state.ui.activeMonth;
  const activeMd = getMdById(state.ui.activeMdId);
  const activeRecord = getPayrollRecord(monthStr, activeMd.id);
  const period = getPeriodInfo(monthStr, activeRecord);
  const activePayroll = calculatePayroll(activeMd, activeRecord);
  const activeInc = calculateIncentiveForMd(activeMd, monthStr);
  const teamRecap = calculateBannerTeamRecap(monthStr);

  // Sum all MDs payroll
  let totalAllThp = 0;
  const rowsHtml = state.merchandisers
    .map(md => {
      const rec = getPayrollRecord(monthStr, md.id);
      const p = calculatePayroll(md, rec);
      const inc = calculateIncentiveForMd(md, monthStr);
      totalAllThp += p.totalThpRounded;
      const pctClass = inc.achievementPct >= 100 ? 'pill-green' : 'pill-amber';

      return `
        <tr>
          <td>
            <strong>${escapeHtml(md.fullName)}</strong><br/>
            <span class="muted-text">${escapeHtml(md.nickName)} • ${escapeHtml(md.bank)} ${escapeHtml(md.accountNumber)}</span>
          </td>
          <td class="text-center"><span class="pill-blue">${p.workDays} hr</span></td>
          <td class="text-center">${p.motorDays} hr</td>
          <td class="text-right"><strong>Rp ${formatNumberComma(p.totalThpRounded)}</strong></td>
          <td class="text-center">
            ${formatNumberComma(inc.bannerPcs)} / ${formatNumberComma(inc.targetBanner)}
            <span class="${pctClass}">${inc.achievementPct.toFixed(1)}%</span>
          </td>
          <td class="text-right">Rp ${formatNumberComma(inc.totalInsentifRounded)}</td>
          <td class="text-center">
            <button class="btn btn-outline btn-sm" onclick="quickSelectAndExport('${escapeHtml(md.id)}', 'payroll')">PDF Gaji</button>
          </td>
        </tr>
      `;
    })
    .join('');

  document.getElementById('ovPeriodBadge').textContent = period.shortMonthBadge;
  document.getElementById('ovThpValue').textContent = `Rp ${formatNumberComma(activePayroll.totalThpRounded)}`;
  document.getElementById('ovThpDetail').textContent = `${activePayroll.workDays} hari kerja • ${activePayroll.motorDays} hari sewa motor`;

  document.getElementById('ovAchBadge').textContent = `${activeInc.achievementPct.toFixed(1)}%`;
  document.getElementById('ovIncentiveValue').textContent = `Rp ${formatNumberComma(activeInc.totalInsentifRounded)}`;
  document.getElementById('ovIncentiveDetail').textContent = `${formatNumberComma(activeInc.bannerPcs)} Pcs dari target ${formatNumberComma(activeInc.targetBanner)} Pcs`;

  document.getElementById('ovMdCountBadge').textContent = `${state.merchandisers.length} MD`;
  document.getElementById('ovAllPayrollValue').textContent = `Rp ${formatNumberComma(totalAllThp)}`;

  const totalAllBanners = state.merchandisers.reduce((sum, m) => sum + calculateIncentiveForMd(m, monthStr).bannerPcs, 0);
  document.getElementById('ovTotalBannerValue').textContent = `${formatNumberComma(totalAllBanners)} Pcs`;
  document.getElementById('ovBannerFoot').textContent = `Total branding dipasang seluruh MD bulan ini`;

  document.getElementById('overviewMdTableBody').innerHTML = rowsHtml;

  document.getElementById('overviewProfileBox').innerHTML = `
    <div class="profile-row"><span>Nama Lengkap</span><span>${escapeHtml(activeMd.fullName)}</span></div>
    <div class="profile-row"><span>No. KTP</span><span>${escapeHtml(activeMd.ktp)}</span></div>
    <div class="profile-row"><span>Rekening</span><span>${escapeHtml(activeMd.bank)} — ${escapeHtml(activeMd.accountNumber)}</span></div>
    <div class="profile-row"><span>Periode Cut-Off</span><span>${escapeHtml(period.rangeShort)}</span></div>
    <div class="profile-row"><span>Tanggal Penyerahan</span><span>${escapeHtml(period.deliveryLong)}</span></div>
    <div class="profile-row"><span>Take Home Pay</span><span style="color:#059669">Rp ${formatNumberComma(activePayroll.totalThpRounded)}</span></div>
  `;
}

function renderPayrollTab() {
  const monthStr = state.ui.activeMonth;
  const md = getMdById(state.ui.activeMdId);
  const record = getPayrollRecord(monthStr, md.id);
  const period = getPeriodInfo(monthStr, record);
  const calc = calculatePayroll(md, record);

  document.getElementById('prCutoffDisplay').textContent = period.rangeShort;
  document.getElementById('prStartDate').value = period.startIso;
  document.getElementById('prEndDate').value = period.endIso;
  document.getElementById('prDeliveryDate').value = period.deliveryIso;

  const workDaysInput = document.getElementById('prWorkDays');
  const noteInput = document.getElementById('prAttendanceNote');

  workDaysInput.value = record.workDays;
  document.getElementById('prMotorDaysDisplay').textContent = `${calc.motorDays} Hari`;
  noteInput.value = record.attendanceNote || 'Note: Bukti Absensi Kehadiran Terlampir';

  // Render Lampiran Tambahan list
  renderAttachmentList(record);

  document.getElementById('payrollCalcBreakdown').innerHTML = `
    <div class="calc-row">
      <div>
        <strong>Total Gaji / Month</strong>
        <span class="calc-formula">Upah (${formatNumberComma(calc.upah)}) + Makan (${formatNumberComma(calc.uangMakan)}) + Kehadiran (${formatNumberComma(calc.tunjKehadiran)}) + Kesehatan (${formatNumberComma(calc.tunjKesehatan)})</span>
      </div>
      <span class="calc-val">Rp ${formatNumberComma(calc.totalGajiMonth)}</span>
    </div>
    <div class="calc-row">
      <div>
        <strong>Total Gaji / Day</strong>
        <span class="calc-formula">Rp ${formatNumberComma(calc.totalGajiMonth)} ÷ ${calc.baseDays} hari = Rp ${formatDecimalComma(calc.totalGajiDayExact)}</span>
      </div>
      <span class="calc-val">Rp ${formatNumberComma(calc.totalGajiDayRounded)}</span>
    </div>
    <div class="calc-row">
      <div>
        <strong>Rincian Gaji Aktual (${calc.workDays} hari)</strong>
        <span class="calc-formula">Rp ${formatDecimalComma(calc.totalGajiDayExact)} × ${calc.workDays} hari = Rp ${formatDecimalComma(calc.rincianGajiExact)}</span>
      </div>
      <span class="calc-val">Rp ${formatNumberComma(calc.rincianGajiRounded)}</span>
    </div>
    <div class="calc-row">
      <div>
        <strong>Tunjangan Sewa Motor (${calc.motorDays} hari)</strong>
        <span class="calc-formula">(Rp ${formatNumberComma(calc.sewaMotorRate)} ÷ ${calc.baseDays}) × ${calc.motorDays} hari = Rp ${formatDecimalComma(calc.sewaMotorExact)}</span>
      </div>
      <span class="calc-val">Rp ${formatNumberComma(calc.sewaMotorRounded)}</span>
    </div>
    <div class="calc-row highlight">
      <div>
        <strong>TOTAL TAKE HOME PAY</strong>
        <span class="calc-formula">Eksak: Rp ${formatDecimalComma(calc.totalThpExact)} → dibulatkan ke rupiah terdekat</span>
      </div>
      <span class="calc-val">Rp ${formatNumberComma(calc.totalThpRounded)}</span>
    </div>
  `;

  document.getElementById('prTerbilangText').textContent = calc.terbilang;

  // Render Form Sewa Motor Harian
  renderMotorLogSection(md, record);

  const totalPages = getTotalPayrollPageCount(record);
  const prPrintBtn = document.getElementById('prPrintPdfBtn');
  if (prPrintBtn) prPrintBtn.textContent = `Cetak / Simpan PDF (${totalPages} Hal)`;
  const ovExportPayrollBtn = document.getElementById('ovExportPayrollBtn');
  if (ovExportPayrollBtn) ovExportPayrollBtn.textContent = `Export PDF Laporan Penggajian (${totalPages} Halaman)`;

  // Render Live Mini A4 Preview
  const previewContainer = document.getElementById('payrollLivePreview');
  previewContainer.innerHTML = buildPayrollPdfHtml(md, monthStr);
  if (!state.ui.payrollPreviewShowAll) {
    previewContainer.querySelectorAll('.a4-sheet').forEach((sheet, idx) => {
      if (idx > 0) sheet.style.display = 'none';
    });
  }
  document.getElementById('prTogglePageBtn').textContent = state.ui.payrollPreviewShowAll
    ? 'Tampilkan Hal 1 Saja'
    : `Lihat Semua (${totalPages} Hal)`;

  requestAnimationFrame(scalePreviewSheets);
}

function renderAttachmentList(record) {
  const atts = Array.isArray(record.attachments) ? record.attachments : [];
  const totalAttPages = atts.reduce((acc, a) => {
    const cached = attachmentPagesCache.get(a.id);
    return acc + (cached && cached.length > 0 ? cached.length : Math.max(1, Number(a.pageCount) || 1));
  }, 0);

  document.getElementById('attCountBadge').textContent =
    atts.length > 0 ? `${atts.length} File (+${totalAttPages} Hal)` : '0 Lampiran';

  const summaryEl = document.getElementById('attMergeSummary');
  if (summaryEl) {
    if (atts.length > 0) {
      summaryEl.hidden = false;
      summaryEl.innerHTML = `
        <span>Auto-Merge Aktif: 3 Hal Gaji + ${totalAttPages} Hal Lampiran = <strong>${3 + totalAttPages} Halaman PDF</strong></span>
        <button type="button" class="btn btn-success btn-sm" onclick="downloadPdfDirect('payroll')">Export PDF (${3 + totalAttPages} Hal)</button>
      `;
    } else {
      summaryEl.hidden = true;
      summaryEl.innerHTML = '';
    }
  }

  const listEl = document.getElementById('prAttachmentList');
  if (atts.length === 0) {
    listEl.innerHTML =
      '<div class="att-empty">Belum ada lampiran. Klik <strong>+ Tambah File PDF / Gambar</strong> — halaman PDF yang dipilih otomatis di-merge menjadi Halaman 4+ saat Export PDF.</div>';
    return;
  }

  let runningPage = 3;
  listEl.innerHTML = atts
    .map((att, idx) => {
      const pages = attachmentPagesCache.get(att.id) || [];
      const thumbSrc = pages[0] || '';
      const isPdf = att.mimeType === 'application/pdf' || /\.pdf$/i.test(att.fileName || '');
      const count = pages.length > 0 ? pages.length : Math.max(1, Number(att.pageCount) || 1);
      const startP = runningPage + 1;
      const endP = runningPage + count;
      runningPage = endP;
      const rangeText = count > 1 ? `Auto-Merge Hal ${startP}–${endP}` : `Auto-Merge Hal ${startP}`;
      return `
        <div class="att-item">
          ${
            thumbSrc
              ? `<img class="att-thumb" src="${thumbSrc}" alt="Preview" />`
              : `<div class="att-thumb ${isPdf ? 'att-pdf-badge' : ''}">${isPdf ? 'PDF' : 'IMG'}</div>`
          }
          <div class="att-info">
            <input
              type="text"
              class="att-title-edit"
              value="${escapeHtml(att.title || att.fileName)}"
              onchange="updateAttachmentTitle('${escapeHtml(att.id)}', this.value)"
              title="Klik untuk ubah label lampiran"
            />
            <span class="att-meta">${escapeHtml(att.fileName)} &bull; ${count} hal &bull; <strong>${rangeText}</strong></span>
          </div>
          <div class="att-actions">
            <button type="button" class="btn btn-outline btn-sm" onclick="moveAttachment('${escapeHtml(att.id)}', -1)" ${idx === 0 ? 'disabled' : ''} title="Naikkan urutan">&uarr;</button>
            <button type="button" class="btn btn-outline btn-sm" onclick="moveAttachment('${escapeHtml(att.id)}', 1)" ${idx === atts.length - 1 ? 'disabled' : ''} title="Turunkan urutan">&darr;</button>
            <button type="button" class="btn btn-outline btn-sm" onclick="removeAttachment('${escapeHtml(att.id)}')" title="Hapus lampiran">&times;</button>
          </div>
        </div>
      `;
    })
    .join('');
}

async function addAttachmentsFromFiles(fileList, customTitle = '') {
  const files = Array.from(fileList || []);
  if (files.length === 0) return;

  const monthStr = state.ui.activeMonth;
  const mdId = state.ui.activeMdId;
  const key = `${monthStr}__${mdId}`;
  const existing = getPayrollRecord(monthStr, mdId);
  const nextAtts = [...(existing.attachments || [])];

  showToast(`Memproses ${files.length} file lampiran...`);

  let addedPages = 0;
  let addedFiles = 0;

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
    const isImg = /^image\//i.test(file.type) || /\.(png|jpe?g|webp)$/i.test(file.name);

    if (!isPdf && !isImg) {
      showToast(`Format tidak didukung (${file.name}). Gunakan PDF, PNG, JPG, atau WEBP.`);
      continue;
    }

    try {
      let pages = [];
      let rawBytes = null;
      let pageCount = 1;

      if (isPdf) {
        // Store raw original PDF directly so its exact pages are appended intact to Export PDF
        rawBytes = new Uint8Array(await file.arrayBuffer());
        if (window.SimplePdfMerger) {
          pageCount = await window.SimplePdfMerger.countPages(rawBytes);
        }
      } else {
        pages = await readImageFileAsDataUrl(file);
        pageCount = pages.length || 1;
      }

      const attId = `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      await idbPutPages(attId, pages, rawBytes);

      const baseName = file.name.replace(/\.[^.]+$/, '');
      const title =
        customTitle && files.length === 1
          ? customTitle
          : customTitle
            ? `${customTitle} (${i + 1})`
            : baseName;

      nextAtts.push({
        id: attId,
        title,
        fileName: file.name,
        mimeType: file.type || (isPdf ? 'application/pdf' : 'image/jpeg'),
        pageCount
      });
      addedFiles += 1;
      addedPages += pageCount;
    } catch (err) {
      console.error('Gagal memproses lampiran:', err);
      showToast(`Gagal memproses ${file.name}: ${err.message || err}`);
    }
  }

  if (addedFiles > 0) {
    state.payrolls[key] = {
      ...existing,
      month: monthStr,
      mdId,
      attachments: nextAtts
    };
    saveState();
    renderPayrollTab();
    renderPreviewStudio();
    showToast(`${addedFiles} lampiran (${addedPages} halaman) ditambahkan ke Export PDF`);
  }
}

window.updateAttachmentTitle = function (attId, newTitle) {
  const key = `${state.ui.activeMonth}__${state.ui.activeMdId}`;
  const existing = getPayrollRecord(state.ui.activeMonth, state.ui.activeMdId);
  const atts = [...(existing.attachments || [])];
  const target = atts.find(a => a.id === attId);
  if (!target) return;
  target.title = newTitle.trim() || target.fileName;
  state.payrolls[key] = { ...existing, attachments: atts };
  saveState();
  renderPayrollTab();
  renderPreviewStudio();
};

window.moveAttachment = function (attId, delta) {
  const key = `${state.ui.activeMonth}__${state.ui.activeMdId}`;
  const existing = getPayrollRecord(state.ui.activeMonth, state.ui.activeMdId);
  const atts = [...(existing.attachments || [])];
  const idx = atts.findIndex(a => a.id === attId);
  const targetIdx = idx + delta;
  if (idx < 0 || targetIdx < 0 || targetIdx >= atts.length) return;
  const [item] = atts.splice(idx, 1);
  atts.splice(targetIdx, 0, item);
  state.payrolls[key] = { ...existing, attachments: atts };
  saveState();
  renderPayrollTab();
  renderPreviewStudio();
};

window.removeAttachment = async function (attId) {
  const key = `${state.ui.activeMonth}__${state.ui.activeMdId}`;
  const existing = getPayrollRecord(state.ui.activeMonth, state.ui.activeMdId);
  const atts = (existing.attachments || []).filter(a => a.id !== attId);
  await idbDeletePages(attId);
  state.payrolls[key] = { ...existing, attachments: atts };
  saveState();
  renderPayrollTab();
  renderPreviewStudio();
  showToast('Lampiran dihapus dari Export PDF');
};

// Mini calendar state for Form Sewa Motor Harian (can navigate to any month/year)
let motorCalState = { year: 2026, month: 11, syncedMonthStr: '' };

function syncMotorCalMonthIfNeeded() {
  if (motorCalState.syncedMonthStr !== state.ui.activeMonth) {
    const [y, m] = (state.ui.activeMonth || '2026-11').split('-').map(Number);
    motorCalState.year = y || 2026;
    motorCalState.month = m || 11;
    motorCalState.syncedMonthStr = state.ui.activeMonth;
  }
}

function renderMotorLogSection(md, record) {
  syncMotorCalMonthIfNeeded();

  const defaultOwner = (md.nickName || md.fullName || 'MD').trim().toUpperCase();
  const ownerInput = document.getElementById('motorLogOwner');
  if (!ownerInput.value || ownerInput.dataset.mdId !== md.id) {
    ownerInput.value = defaultOwner;
    ownerInput.dataset.mdId = md.id;
  }

  const dateInput = document.getElementById('motorLogDate');
  if (!dateInput.value) {
    dateInput.value = `${motorCalState.year}-${pad2(motorCalState.month)}-01`;
  }

  const logs = [...(record.motorLogs || [])].sort((a, b) =>
    String(a.date || '').localeCompare(String(b.date || ''))
  );
  const selectedSet = new Set(logs.map(l => l.date));

  document.getElementById('motorFreqBadge').textContent = `${logs.length} Hari`;

  // Render mini calendar for motorCalState.year / motorCalState.month
  const y = motorCalState.year;
  const m = motorCalState.month; // 1-12
  document.getElementById('motorCalMonthLabel').textContent = `${MONTHS_ID[m - 1]} ${y}`;

  const firstDow = new Date(y, m - 1, 1).getDay(); // 0=Sun..6=Sat
  const daysInMonth = new Date(y, m, 0).getDate();
  const cells = [];
  for (let i = 0; i < firstDow; i++) {
    cells.push('<span class="motor-cal-day empty"></span>');
  }
  for (let d = 1; d <= daysInMonth; d++) {
    const iso = `${y}-${pad2(m)}-${pad2(d)}`;
    const isSel = selectedSet.has(iso);
    cells.push(
      `<button type="button" class="motor-cal-day ${isSel ? 'selected' : ''}" onclick="toggleMotorDate('${iso}')" title="${escapeHtml(formatDateMotorId(iso))}">${d}</button>`
    );
  }
  document.getElementById('motorCalGrid').innerHTML = cells.join('');

  // Render daily table
  document.getElementById('motorLogTableBody').innerHTML = logs.length
    ? logs
        .map(
          (item, idx) => `
          <tr>
            <td class="text-center">${idx + 1}</td>
            <td><strong>${escapeHtml(formatDateMotorId(item.date))}</strong> <span class="muted-text">(${escapeHtml(item.date)})</span></td>
            <td>${escapeHtml((item.owner || defaultOwner).toUpperCase())}</td>
            <td class="text-center">
              <button type="button" class="btn btn-outline btn-sm" onclick="removeMotorLog('${escapeHtml(item.date)}')" title="Hapus tanggal">✕</button>
            </td>
          </tr>
        `
        )
        .join('')
    : `<tr><td colspan="4" class="text-center muted-text">Belum ada tanggal dipilih. Pilih tanggal bebas di atas atau klik kalender.</td></tr>`;
}

function mutateMotorLogs(mutatorFn) {
  const monthStr = state.ui.activeMonth;
  const md = getMdById(state.ui.activeMdId);
  const key = `${monthStr}__${md.id}`;
  const existing = getPayrollRecord(monthStr, md.id);
  const nextLogs = mutatorFn([...(existing.motorLogs || [])], md);
  nextLogs.sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));

  state.payrolls[key] = {
    ...existing,
    month: monthStr,
    mdId: md.id,
    motorLogs: nextLogs,
    motorDays: nextLogs.length
  };
  saveState();
  renderOverviewTab();
  renderPayrollTab();
  renderPreviewStudio();
}

window.toggleMotorDate = function (isoDate) {
  const ownerInput = document.getElementById('motorLogOwner');
  mutateMotorLogs((logs, md) => {
    const idx = logs.findIndex(x => x.date === isoDate);
    if (idx >= 0) {
      logs.splice(idx, 1);
    } else {
      const owner = (ownerInput?.value || md.nickName || 'MD').trim().toUpperCase();
      logs.push({ date: isoDate, owner });
    }
    return logs;
  });
};

window.removeMotorLog = function (isoDate) {
  mutateMotorLogs(logs => logs.filter(x => x.date !== isoDate));
};

function renderIncentiveTab() {
  const monthStr = state.ui.activeMonth;
  const md = getMdById(state.ui.activeMdId);
  const inc = calculateIncentiveForMd(md, monthStr);
  const rates = getGlobalRates();
  const period = getPeriodInfo(monthStr, inc.entry);

  // KPI cards
  document.getElementById('incPctBadge').textContent = `${inc.achievementPct.toFixed(2)}%`;
  document.getElementById('incAchValue').textContent = `${formatNumberComma(inc.bannerPcs)} Pcs`;
  document.getElementById('incTargetFoot').textContent = `Target Bulanan: ${formatNumberComma(inc.targetBanner)} Pcs`;

  document.getElementById('incBrandRateBadge').textContent = `Rp ${formatNumberComma(rates.rateBranding)}/Pcs`;
  document.getElementById('incBrandValue').textContent = `Rp ${formatNumberComma(inc.insentifBranding)}`;
  document.getElementById('incBrandFoot').textContent = `${formatNumberComma(inc.bannerPcs)} Pcs × Rp ${formatNumberComma(rates.rateBranding)}`;

  const extraSum = inc.insentifEvent + inc.insentifLembur + inc.insentifTitik;
  document.getElementById('incExtraValue').textContent = `Rp ${formatNumberComma(extraSum)}`;
  document.getElementById('incExtraFoot').textContent = `${inc.eventCount} Event • ${inc.lemburHours} Jam • ${inc.titikCount} Titik`;

  document.getElementById('incTotalValue').textContent = `Rp ${formatNumberComma(inc.totalInsentifRounded)}`;
  document.getElementById('incTerbilangShort').textContent = inc.terbilang;

  // Populate Periode Tanggal Pemasangan Banner inputs
  document.getElementById('incCutoffDisplay').textContent = period.rangeShort;
  document.getElementById('incStartDate').value = period.startIso;
  document.getElementById('incEndDate').value = period.endIso;
  document.getElementById('incDeliveryDate').value = period.deliveryIso;

  // Populate direct branding & extra incentive inputs
  document.getElementById('incInputBannerPcs').value = inc.bannerPcs;
  document.getElementById('incInputEvent').value = inc.eventCount;
  document.getElementById('incInputLembur').value = inc.lemburHours;
  document.getElementById('incInputTitik').value = inc.titikCount;
  document.getElementById('incNoteInput').value = inc.entry.note || 'Note: Bukti Pemasangan Branding Terlampir';

  document.getElementById('incBannerRateHint').textContent = `Tarif Rp ${formatNumberComma(rates.rateBranding)} / Pcs`;
  document.getElementById('incEventRateHint').textContent = `Tarif Rp ${formatNumberComma(rates.rateEvent)} / Event • Target ${rates.targetEvent} Event/bln`;
  document.getElementById('incLemburRateHint').textContent = `Tarif Rp ${formatNumberComma(rates.rateLembur)} / Jam`;
  document.getElementById('incTitikRateHint').textContent = `Tarif Rp ${formatNumberComma(rates.rateTitik)} / Titik`;

  // Breakdown card
  document.getElementById('incentiveCalcBreakdown').innerHTML = `
    <div class="calc-row">
      <div>
        <strong>Insentif Branding (${formatNumberComma(inc.bannerPcs)} Pcs)</strong>
        <span class="calc-formula">${formatNumberComma(inc.bannerPcs)} Pcs × Rp ${formatNumberComma(rates.rateBranding)}</span>
      </div>
      <span class="calc-val">Rp ${formatNumberComma(inc.insentifBranding)}</span>
    </div>
    <div class="calc-row">
      <div>
        <strong>Insentif Event (${formatNumberComma(inc.eventCount)} Event)</strong>
        <span class="calc-formula">${formatNumberComma(inc.eventCount)} Event × Rp ${formatNumberComma(rates.rateEvent)}</span>
      </div>
      <span class="calc-val">Rp ${formatNumberComma(inc.insentifEvent)}</span>
    </div>
    <div class="calc-row">
      <div>
        <strong>Insentif Lembur (${formatNumberComma(inc.lemburHours)} Jam)</strong>
        <span class="calc-formula">${formatNumberComma(inc.lemburHours)} Jam × Rp ${formatNumberComma(rates.rateLembur)}</span>
      </div>
      <span class="calc-val">Rp ${formatNumberComma(inc.insentifLembur)}</span>
    </div>
    <div class="calc-row">
      <div>
        <strong>Insentif Pencarian Titik Branding (${formatNumberComma(inc.titikCount)} Titik)</strong>
        <span class="calc-formula">${formatNumberComma(inc.titikCount)} Titik × Rp ${formatNumberComma(rates.rateTitik)}</span>
      </div>
      <span class="calc-val">Rp ${formatNumberComma(inc.insentifTitik)}</span>
    </div>
    <div class="calc-row highlight">
      <div>
        <strong>TOTAL INSENTIF DITERIMA</strong>
        <span class="calc-formula">Periode Pemasangan: ${escapeHtml(period.rangeShort)}</span>
      </div>
      <span class="calc-val">Rp ${formatNumberComma(inc.totalInsentifRounded)}</span>
    </div>
  `;

  document.getElementById('incTerbilangFull').textContent = inc.terbilang;

  // Render Lampiran Bukti Event & Lembur section
  renderEventProofSection(md, monthStr);

  // Render Live Mini A4 Preview (Insentif 2 Halaman + Hal 3+ Lampiran Event ringkas max 3 event/halaman)
  const eventProofs = getEventProofsForMd(monthStr, md.id);
  const eventPageCount = Math.ceil(eventProofs.length / EVENTS_PER_A4_PAGE);
  const totalIncPages = 2 + eventPageCount;

  const incPrintBtn = document.getElementById('incPrintPdfBtn');
  if (incPrintBtn) {
    incPrintBtn.textContent = `Cetak / Simpan PDF (${totalIncPages} Hal)`;
  }
  const incPreviewTitle = document.getElementById('incPreviewTitle');
  if (incPreviewTitle) {
    incPreviewTitle.textContent = `Live Preview A4 — Insentif MD (${totalIncPages} Halaman)`;
  }
  const incPreviewSub = document.getElementById('incPreviewSub');
  if (incPreviewSub) {
    incPreviewSub.textContent =
      eventPageCount > 0
        ? `Hal 1: Laporan Insentif • Hal 2: Tanda Terima • Hal 3${eventPageCount > 1 ? `–${totalIncPages}` : ''}: Lampiran Event (${eventProofs.length} event, ringkas 1 baris)`
        : 'Hal 1: Laporan Pembayaran Insentif • Hal 2: Tanda Terima';
  }

  const incPreviewContainer = document.getElementById('incentiveLivePreview');
  if (incPreviewContainer) {
    if (typeof state.ui.incentivePreviewShowAll === 'undefined') {
      state.ui.incentivePreviewShowAll = true;
    }
    incPreviewContainer.innerHTML = buildIncentivePdfHtml(md, monthStr);
    if (!state.ui.incentivePreviewShowAll) {
      incPreviewContainer.querySelectorAll('.a4-sheet').forEach((sheet, idx) => {
        if (idx > 0) sheet.style.display = 'none';
      });
    }
    const toggleBtn = document.getElementById('incTogglePageBtn');
    if (toggleBtn) {
      toggleBtn.textContent = state.ui.incentivePreviewShowAll
        ? 'Tampilkan Hal 1 Saja'
        : `Lihat Semua (${totalIncPages} Hal)`;
    }
    scalePreviewSheets();
    requestAnimationFrame(scalePreviewSheets);
  }
}

let activeEventProofId = null;

function renderEventProofSection(md, monthStr) {
  const picSelect = document.getElementById('evtPicSelect');
  if (picSelect) {
    picSelect.innerHTML = state.merchandisers
      .map(
        m =>
          `<option value="${escapeHtml(m.id)}" ${m.id === md.id ? 'selected' : ''}>${escapeHtml(m.nickName)} — ${escapeHtml(m.fullName)}</option>`
      )
      .join('');
  }

  const dateInput = document.getElementById('evtTanggalInput');
  if (dateInput && !dateInput.value) {
    dateInput.value = `${monthStr}-15`;
  }

  const events = getEventProofsForMd(monthStr, md.id);
  const chip = document.getElementById('eventProofCountChip');
  if (chip) chip.textContent = `${events.length} Event`;

  const summaryBar = document.getElementById('eventSummaryBar');
  const completeCount = events.filter(e => getEventProofStats(e).isComplete).length;
  const totalMins = events.reduce((acc, e) => acc + getEventProofStats(e).totalMins, 0);
  const totalHrs = Math.round((totalMins / 60) * 100) / 100;
  if (summaryBar) {
    if (events.length === 0) {
      summaryBar.innerHTML = `<span>Belum ada lampiran event untuk <strong>${escapeHtml(md.nickName)}</strong> pada bulan ini. Tambahkan event di atas atau pilih personel MD lain (contoh seed: <strong>Michael — Event WTD</strong>).</span>`;
    } else {
      const evtPages = Math.ceil(events.length / EVENTS_PER_A4_PAGE);
      summaryBar.innerHTML = `
        <span><strong>${escapeHtml(md.nickName)}:</strong> ${events.length} Event &bull; <strong>${completeCount}</strong> Lengkap (4/4 foto)</span>
        <span class="pill-blue">+${evtPages} Hal A4 (maks ${EVENTS_PER_A4_PAGE} event/hal)</span>
      `;
    }
  }

  if (events.length > 0 && !events.some(e => e.id === activeEventProofId)) {
    activeEventProofId = events[0].id;
  } else if (events.length === 0) {
    activeEventProofId = null;
  }

  const listEl = document.getElementById('eventProofList');
  if (listEl) {
    if (events.length === 0) {
      listEl.innerHTML = `<div class="att-empty">Belum ada kegiatan event tercatat untuk <strong>${escapeHtml(md.nickName)}</strong> pada periode <strong>${escapeHtml(monthStr)}</strong>.</div>`;
    } else {
      listEl.innerHTML = events
        .map(evt => {
          const st = getEventProofStats(evt);
          const isAct = evt.id === activeEventProofId;
          const badgeClass = st.isComplete ? 'pill-green' : 'pill-amber';
          const badgeText = st.isComplete ? '4/4 Foto Lengkap' : `${st.photoCount}/4 Foto`;
          return `
            <div class="event-item ${isAct ? 'active' : ''}" onclick="selectEventProof('${escapeHtml(evt.id)}')">
              <div class="event-item-info">
                <div class="event-item-title">${escapeHtml(evt.namaEvent)}</div>
                <div class="event-item-sub">${escapeHtml(evt.lokasiVenue || '-')} &bull; ${escapeHtml(evt.tanggalEvent ? formatDateLongId(evt.tanggalEvent) : '-')}</div>
                <div class="event-item-badges">
                  <span class="${badgeClass}">${badgeText}</span>
                  ${st.totalMins > 0 ? `<span class="pill-blue">${formatDurationLabel(st.totalMins)}</span>` : ''}
                </div>
              </div>
              <div class="event-item-actions" onclick="event.stopPropagation()">
                <button type="button" class="btn btn-outline btn-sm" onclick="editEventProof('${escapeHtml(evt.id)}')" title="Ubah Nama, Lokasi, Tanggal, PIC, atau Koordinat Event">Edit</button>
                <button type="button" class="btn btn-outline btn-sm" onclick="selectEventProof('${escapeHtml(evt.id)}')">Foto</button>
                <button type="button" class="btn btn-outline btn-sm" onclick="printSingleEventProof('${escapeHtml(evt.id)}')" title="Cetak 1 Halaman A4">Cetak A4</button>
                <button type="button" class="btn btn-primary btn-sm" onclick="downloadSingleEventProof('${escapeHtml(evt.id)}')" title="Unduh 1 Halaman PDF">PDF</button>
                <button type="button" class="btn btn-outline btn-sm" onclick="deleteEventProof('${escapeHtml(evt.id)}')" title="Hapus Event">✕</button>
              </div>
            </div>
          `;
        })
        .join('');
    }
  }

  const editorEl = document.getElementById('eventProofEditor');
  if (!editorEl) return;
  const activeEvt = events.find(e => e.id === activeEventProofId);
  if (!activeEvt) {
    editorEl.hidden = true;
    editorEl.innerHTML = '';
    return;
  }

  const st = getEventProofStats(activeEvt);
  editorEl.hidden = false;

  const renderSlotCard = (slotDef) => {
    const imgUrl = getEventPhotoDataUrl(activeEvt, slotDef.key);
    const inputId = `evtFile_${activeEvt.id}_${slotDef.key}`;
    return `
      <div class="event-slot-card">
        <div class="event-slot-head">
          <strong>${escapeHtml(slotDef.type)} (${escapeHtml(slotDef.session)})</strong>
          ${
            imgUrl
              ? `<button type="button" class="btn btn-outline btn-sm" style="padding:2px 7px;min-height:24px;font-size:11px;" onclick="removeEventSlotPhoto('${escapeHtml(activeEvt.id)}','${slotDef.key}')">Hapus Foto</button>`
              : `<span class="muted-text" style="font-size:11px;">Belum ada</span>`
          }
        </div>
        <label class="event-slot-drop ${imgUrl ? 'has-photo' : ''}" for="${inputId}"
          title="Klik atau tarik & lepas (drag & drop) foto GPS ke kotak ini"
          ondragenter="handleEventSlotDragEnter(event)"
          ondragover="handleEventSlotDragOver(event)"
          ondragleave="handleEventSlotDragLeave(event)"
          ondrop="handleEventSlotPhotoDrop(event,'${escapeHtml(activeEvt.id)}','${slotDef.key}')">
          ${
            imgUrl
              ? `<img src="${imgUrl}" alt="${escapeHtml(slotDef.label)}" />`
              : `<div class="event-slot-placeholder"><strong>+ Tarik &amp; Lepas / Unggah Foto ${escapeHtml(slotDef.type)}</strong>Drag &amp; drop file, Galeri, atau Kamera</div>`
          }
          <input type="file" id="${inputId}" accept="image/*" hidden onchange="handleEventSlotPhotoUpload(event,'${escapeHtml(activeEvt.id)}','${slotDef.key}')" />
        </label>
      </div>
    `;
  };

  editorEl.innerHTML = `
    <div class="event-editor-head">
      <div>
        <h4>Upload 4 Foto GPS — ${escapeHtml(activeEvt.namaEvent)}</h4>
        <p>${escapeHtml(activeEvt.lokasiVenue || '-')} &bull; PIC: <strong>${escapeHtml(md.nickName)}</strong></p>
      </div>
      <div class="btn-group-inline">
        <button type="button" class="btn btn-outline btn-sm" onclick="printSingleEventProof('${escapeHtml(activeEvt.id)}')">Cetak 1 Hal A4</button>
        <button type="button" class="btn btn-primary btn-sm" onclick="downloadSingleEventProof('${escapeHtml(activeEvt.id)}')">Unduh PDF Event</button>
      </div>
    </div>

    <div class="event-session-group">
      <div class="event-session-label">
        <span>SESI 1: LOADING IN</span>
        <label class="event-session-date-wrap">
          <span>Tanggal:</span>
          <input type="date" class="event-session-date-input"
            value="${escapeHtml(activeEvt.tanggalLoadingIn || activeEvt.tanggalEvent || '')}"
            onchange="updateEventSessionDate('${escapeHtml(activeEvt.id)}','tanggalLoadingIn',this.value)" />
        </label>
      </div>
      <div class="event-slots-grid">
        ${renderSlotCard(EVENT_SLOT_DEFS[0])}
        ${renderSlotCard(EVENT_SLOT_DEFS[1])}
      </div>
    </div>

    <div class="event-session-group">
      <div class="event-session-label">
        <span>SESI 2: LOADING OUT</span>
        <label class="event-session-date-wrap">
          <span>Tanggal:</span>
          <input type="date" class="event-session-date-input"
            value="${escapeHtml(activeEvt.tanggalLoadingOut || activeEvt.tanggalEvent || '')}"
            onchange="updateEventSessionDate('${escapeHtml(activeEvt.id)}','tanggalLoadingOut',this.value)" />
        </label>
      </div>
      <div class="event-slots-grid">
        ${renderSlotCard(EVENT_SLOT_DEFS[2])}
        ${renderSlotCard(EVENT_SLOT_DEFS[3])}
      </div>
    </div>
  `;
}

window.selectEventProof = function (eventId) {
  activeEventProofId = eventId;
  renderIncentiveTab();
};

function resetEventProofForm() {
  const editIdEl = document.getElementById('evtEditId');
  const headingEl = document.getElementById('evtFormHeading');
  const submitBtn = document.getElementById('addEventProofBtn');
  const cancelBtn = document.getElementById('cancelEditEventBtn');

  if (editIdEl) editIdEl.value = '';
  if (headingEl) headingEl.textContent = 'Tambah Kegiatan Event Baru';
  if (submitBtn) submitBtn.textContent = '+ Tambah Event';
  if (cancelBtn) cancelBtn.hidden = true;

  document.getElementById('evtNamaInput').value = '';
  document.getElementById('evtLokasiInput').value = '';
  document.getElementById('evtKoordinatInput').value = '';
  document.getElementById('evtTanggalInput').value = `${state.ui.activeMonth}-15`;
  const picSelect = document.getElementById('evtPicSelect');
  if (picSelect) picSelect.value = state.ui.activeMdId;
}

window.editEventProof = function (eventId) {
  const evt = (state.eventProofs || []).find(e => e.id === eventId);
  if (!evt) return;

  activeEventProofId = evt.id;
  document.getElementById('evtEditId').value = evt.id;
  document.getElementById('evtNamaInput').value = evt.namaEvent || '';
  document.getElementById('evtLokasiInput').value = evt.lokasiVenue || '';
  document.getElementById('evtTanggalInput').value = evt.tanggalEvent || `${state.ui.activeMonth}-15`;
  document.getElementById('evtKoordinatInput').value = evt.koordinatVenue || '';
  const picSelect = document.getElementById('evtPicSelect');
  if (picSelect) picSelect.value = evt.mdId || state.ui.activeMdId;

  const headingEl = document.getElementById('evtFormHeading');
  const submitBtn = document.getElementById('addEventProofBtn');
  const cancelBtn = document.getElementById('cancelEditEventBtn');
  if (headingEl) headingEl.textContent = `Edit Event: ${evt.namaEvent || ''}`;
  if (submitBtn) submitBtn.textContent = 'Simpan Perubahan';
  if (cancelBtn) cancelBtn.hidden = false;

  const formBox = document.getElementById('eventFormBox');
  if (formBox && formBox.scrollIntoView) {
    formBox.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  const namaInput = document.getElementById('evtNamaInput');
  if (namaInput) namaInput.focus();
};

window.deleteEventProof = async function (eventId) {
  const evt = (state.eventProofs || []).find(e => e.id === eventId);
  if (!evt) return;
  if (!confirm(`Hapus lampiran event "${evt.namaEvent}" beserta foto-fotonya?`)) return;
  for (const { key } of EVENT_SLOT_DEFS) {
    await idbDeletePages(getEventPhotoStorageKey(evt.id, key));
  }
  state.eventProofs = state.eventProofs.filter(e => e.id !== eventId);
  if (activeEventProofId === eventId) activeEventProofId = null;
  if (document.getElementById('evtEditId')?.value === eventId) {
    resetEventProofForm();
  }
  saveState();
  renderIncentiveTab();
  showToast(`Event "${evt.namaEvent}" dihapus`);
};

async function processEventSlotPhotoFile(file, eventId, slotKey) {
  if (!file) return;
  if (!file.type || !file.type.startsWith('image/')) {
    showToast('File harus berupa gambar (JPG, PNG, WEBP, dll)');
    return;
  }
  const evt = (state.eventProofs || []).find(x => x.id === eventId);
  if (!evt) return;
  try {
    const dataUrl = await compressImageFileToDataUrl(file);
    await idbPutPages(getEventPhotoStorageKey(eventId, slotKey), [dataUrl]);
    if (!evt.slots) evt.slots = createEmptyEventSlots();
    evt.slots[slotKey] = {
      ...(evt.slots[slotKey] || {}),
      fileName: file.name
    };
    saveState();
    renderIncentiveTab();
    showToast(`Foto "${file.name}" berhasil disimpan`);
  } catch (err) {
    console.error('Upload foto event gagal:', err);
    showToast('Gagal menyimpan foto event');
  }
}

window.handleEventSlotPhotoUpload = async function (e, eventId, slotKey) {
  const file = e.target.files?.[0];
  e.target.value = '';
  await processEventSlotPhotoFile(file, eventId, slotKey);
};

window.handleEventSlotDragEnter = function (e) {
  e.preventDefault();
  e.stopPropagation();
  e.currentTarget.classList.add('drag-over');
};

window.handleEventSlotDragOver = function (e) {
  e.preventDefault();
  e.stopPropagation();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  e.currentTarget.classList.add('drag-over');
};

window.handleEventSlotDragLeave = function (e) {
  e.preventDefault();
  e.stopPropagation();
  if (!e.currentTarget.contains(e.relatedTarget)) {
    e.currentTarget.classList.remove('drag-over');
  }
};

window.handleEventSlotPhotoDrop = async function (e, eventId, slotKey) {
  e.preventDefault();
  e.stopPropagation();
  e.currentTarget.classList.remove('drag-over');
  const file = e.dataTransfer?.files?.[0];
  if (!file) return;
  await processEventSlotPhotoFile(file, eventId, slotKey);
};

window.removeEventSlotPhoto = async function (eventId, slotKey) {
  const evt = (state.eventProofs || []).find(x => x.id === eventId);
  if (!evt) return;
  await idbDeletePages(getEventPhotoStorageKey(eventId, slotKey));
  if (evt.slots && evt.slots[slotKey]) {
    evt.slots[slotKey].fileName = '';
  }
  saveState();
  renderIncentiveTab();
  showToast('Foto slot event dihapus');
};

window.updateEventSessionDate = function (eventId, field, value) {
  const evt = (state.eventProofs || []).find(x => x.id === eventId);
  if (!evt) return;
  evt[field] = value;
  saveState();
  renderIncentiveTab();
};

window.updateEventSlotMeta = function (eventId, slotKey, field, value) {
  const evt = (state.eventProofs || []).find(x => x.id === eventId);
  if (!evt) return;
  if (!evt.slots) evt.slots = createEmptyEventSlots();
  if (!evt.slots[slotKey]) evt.slots[slotKey] = { fileName: '', waktu: '', koordinat: '', alamat: '' };
  evt.slots[slotKey][field] = value;
  saveState();
  renderIncentiveTab();
};

function renderMasterTab() {
  const rates = getGlobalRates();
  const totalMonth =
    rates.upah + rates.uangMakan + rates.tunjKehadiran + rates.tunjKesehatan;

  document.getElementById('masterMdTableBody').innerHTML = state.merchandisers
    .map(md => {
      return `
        <tr>
          <td>
            <strong>${escapeHtml(md.fullName)}</strong><br/>
            <span class="muted-text">Panggilan: ${escapeHtml(md.nickName)}</span>
          </td>
          <td>${escapeHtml(md.ktp)}</td>
          <td>${escapeHtml(md.bank)} • ${escapeHtml(md.accountNumber)}</td>
          <td class="text-right"><strong>Rp ${formatNumberComma(totalMonth)}</strong></td>
          <td class="text-center">${formatNumberComma(rates.targetBanner)} Pcs</td>
          <td class="text-center">
            <button class="btn btn-outline btn-sm" onclick="editMasterMd('${escapeHtml(md.id)}')">Edit</button>
            ${
              state.merchandisers.length > 1
                ? `<button class="btn btn-outline btn-sm" onclick="deleteMasterMd('${escapeHtml(md.id)}')" title="Hapus">✕</button>`
                : ''
            }
          </td>
        </tr>
      `;
    })
    .join('');

  // Load currently active MD into form if form is empty
  if (!document.getElementById('mdId').value) {
    loadMdIntoForm(getMdById(state.ui.activeMdId));
  }
}

function loadMdIntoForm(md) {
  if (!md) return;
  document.getElementById('mdFormTitle').textContent = `Edit Master: ${md.nickName}`;
  document.getElementById('mdId').value = md.id;
  document.getElementById('mdFullName').value = md.fullName;
  document.getElementById('mdNickName').value = md.nickName;
  document.getElementById('mdAddress').value = md.address;
  document.getElementById('mdKtp').value = md.ktp;
  document.getElementById('mdBank').value = md.bank;
  document.getElementById('mdAccount').value = md.accountNumber;
}

function renderPreviewStudio() {
  // Standalone preview studio tab removed; live A4 previews live inside Penggajian & Insentif tabs.
}

/**
 * Dynamically scales A4 preview sheets to fit Phone & Tablet screens cleanly
 * without ever affecting print or PDF export (which enforce zoom: 1).
 */
function scalePreviewSheets() {
  const A4_PX = 794; // 210mm at 96dpi
  const configs = [
    { id: 'payrollLivePreview', maxScale: 0.72, pad: 20 },
    { id: 'incentiveLivePreview', maxScale: 0.72, pad: 20 }
  ];

  configs.forEach(({ id, maxScale, pad }) => {
    const container = document.getElementById(id);
    if (!container || container.offsetParent === null) return;
    const avail = Math.max(240, container.clientWidth - pad);
    const scale = Math.min(maxScale, Math.max(0.32, avail / A4_PX));
    container.querySelectorAll('.a4-sheet').forEach(sheet => {
      sheet.style.zoom = scale.toFixed(3);
    });
  });
}

function renderSettingsTab() {
  const s = state.settings;
  const rates = getGlobalRates();

  document.getElementById('setUpah').value = rates.upah;
  document.getElementById('setUangMakan').value = rates.uangMakan;
  document.getElementById('setTunjKehadiran').value = rates.tunjKehadiran;
  document.getElementById('setTunjKesehatan').value = rates.tunjKesehatan;
  document.getElementById('setSewaMotorRate').value = rates.sewaMotorRate;
  document.getElementById('setBaseDays').value = rates.baseDays;
  document.getElementById('setTargetBanner').value = rates.targetBanner;
  document.getElementById('setTargetEvent').value = rates.targetEvent;
  document.getElementById('setRateBranding').value = rates.rateBranding;
  document.getElementById('setRateEvent').value = rates.rateEvent;
  document.getElementById('setRateLembur').value = rates.rateLembur;
  document.getElementById('setRateTitik').value = rates.rateTitik;

  document.getElementById('setCompanyName').value = s.companyName;
  document.getElementById('setCompanyAddress').value = s.companyAddress;
  document.getElementById('setCity').value = s.city;
  document.getElementById('setCreatedBy').value = s.createdBy;
  document.getElementById('setApprovedBy').value = s.approvedBy;
  document.getElementById('setProcessedBy').value = s.processedBy;
}

// ==========================================================================
// 7. NAVIGATION & EVENT HANDLERS
// ==========================================================================

function openSidebarDrawer() {
  document.getElementById('sidebar').classList.add('open');
  const bd = document.getElementById('sidebarBackdrop');
  if (bd) bd.classList.add('show');
  document.body.style.overflow = 'hidden';
}

function closeSidebarDrawer() {
  document.getElementById('sidebar').classList.remove('open');
  const bd = document.getElementById('sidebarBackdrop');
  if (bd) bd.classList.remove('show');
  document.body.style.overflow = '';
}

function switchTab(tabId) {
  if (!document.getElementById(`tab-${tabId}`)) {
    tabId = 'overview';
  }
  state.ui.activeTab = tabId;
  saveState();

  document.querySelectorAll('.nav-item').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tab === tabId);
  });

  document.querySelectorAll('#mobileBottomNav .mob-nav-btn[data-tab]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tab === tabId);
  });
  const moreBtn = document.getElementById('mobMoreMenuBtn');
  if (moreBtn) {
    moreBtn.classList.toggle('active', tabId === 'settings');
  }

  document.querySelectorAll('.tab-panel').forEach(panel => {
    panel.classList.toggle('active', panel.id === `tab-${tabId}`);
  });

  const meta = TAB_META[tabId] || TAB_META.overview;
  document.getElementById('topbarTitle').textContent = meta.title;
  document.getElementById('topbarSubtitle').textContent = meta.subtitle;

  closeSidebarDrawer();

  if (tabId === 'payroll') renderPayrollTab();
  if (tabId === 'incentive') renderIncentiveTab();

  if (window.innerWidth <= 960) {
    window.scrollTo({ top: 0, behavior: 'instant' });
  }
  scalePreviewSheets();
  requestAnimationFrame(scalePreviewSheets);
}

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => {
    el.classList.remove('show');
  }, 3000);
}

// Global inline button helpers
window.quickSelectAndExport = function (mdId, docType) {
  state.ui.activeMdId = mdId;
  state.ui.previewDocType = docType;
  saveState();
  renderAll();
  downloadPdfDirect(docType);
};

window.editMasterMd = function (mdId) {
  const md = state.merchandisers.find(x => x.id === mdId);
  if (md) {
    loadMdIntoForm(md);
    showToast(`Mengedit profil ${md.nickName}`);
  }
};

window.deleteMasterMd = function (mdId) {
  if (state.merchandisers.length <= 1) return;
  const md = state.merchandisers.find(x => x.id === mdId);
  if (!md) return;
  if (!confirm(`Hapus master Merchandiser "${md.fullName}"?`)) return;

  state.merchandisers = state.merchandisers.filter(x => x.id !== mdId);
  if (state.ui.activeMdId === mdId) {
    state.ui.activeMdId = state.merchandisers[0].id;
  }
  saveState();
  document.getElementById('mdId').value = '';
  renderAll();
  showToast('Data Merchandiser dihapus');
};

window.deleteIncentiveLog = function (logId) {
  state.incentiveLogs = state.incentiveLogs.filter(x => x.id !== logId);
  saveState();
  renderAll();
  showToast('Log aktivitas dihapus');
};

function bindEvents() {
  // Sidebar navigation
  document.querySelectorAll('.nav-item').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  document.querySelectorAll('[data-goto]').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.goto));
  });

  document.getElementById('menuToggle').addEventListener('click', () => {
    const sb = document.getElementById('sidebar');
    if (sb.classList.contains('open')) closeSidebarDrawer();
    else openSidebarDrawer();
  });

  const sidebarCloseBtn = document.getElementById('sidebarCloseBtn');
  if (sidebarCloseBtn) sidebarCloseBtn.addEventListener('click', closeSidebarDrawer);

  const sidebarBackdrop = document.getElementById('sidebarBackdrop');
  if (sidebarBackdrop) sidebarBackdrop.addEventListener('click', closeSidebarDrawer);

  document.querySelectorAll('#mobileBottomNav .mob-nav-btn[data-tab]').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  const mobMoreMenuBtn = document.getElementById('mobMoreMenuBtn');
  if (mobMoreMenuBtn) mobMoreMenuBtn.addEventListener('click', openSidebarDrawer);

  let resizeRaf = 0;
  window.addEventListener('resize', () => {
    cancelAnimationFrame(resizeRaf);
    resizeRaf = requestAnimationFrame(() => {
      if (window.innerWidth > 960) closeSidebarDrawer();
      scalePreviewSheets();
    });
  });

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && document.getElementById('sidebar').classList.contains('open')) {
      closeSidebarDrawer();
    }
  });

  // Global Month & MD selector
  document.getElementById('globalMonth').addEventListener('change', e => {
    if (!e.target.value) return;
    state.ui.activeMonth = e.target.value;
    saveState();
    renderAll();
  });

  document.getElementById('globalMd').addEventListener('change', e => {
    state.ui.activeMdId = e.target.value;
    saveState();
    loadMdIntoForm(getMdById(state.ui.activeMdId));
    renderAll();
  });

  // Custom Personel MD Quick Modal (Add & Edit right from Topbar)
  const customModal = document.getElementById('customMdModal');
  const openCustomMdModal = (editMd = null) => {
    if (editMd) {
      document.getElementById('customMdModalTitle').textContent = `Edit Personel MD: ${editMd.nickName}`;
      document.getElementById('qMdId').value = editMd.id;
      document.getElementById('qMdFullName').value = editMd.fullName || '';
      document.getElementById('qMdNickName').value = editMd.nickName || '';
      document.getElementById('qMdAddress').value = editMd.address || '';
      document.getElementById('qMdKtp').value = editMd.ktp || '';
      document.getElementById('qMdBank').value = editMd.bank || 'BCA';
      document.getElementById('qMdAccount').value = editMd.accountNumber || '';
    } else {
      document.getElementById('customMdModalTitle').textContent = 'Tambah Personel MD Custom';
      document.getElementById('qMdId').value = '';
      document.getElementById('qMdFullName').value = '';
      document.getElementById('qMdNickName').value = '';
      document.getElementById('qMdAddress').value = '';
      document.getElementById('qMdKtp').value = '';
      document.getElementById('qMdBank').value = 'BCA';
      document.getElementById('qMdAccount').value = '';
    }
    customModal.hidden = false;
    setTimeout(() => document.getElementById('qMdFullName').focus(), 20);
  };

  const closeCustomMdModal = () => {
    customModal.hidden = true;
  };

  document.getElementById('quickAddMdBtn').addEventListener('click', () => openCustomMdModal(null));
  document.getElementById('quickEditMdBtn').addEventListener('click', () => {
    openCustomMdModal(getMdById(state.ui.activeMdId));
  });
  document.getElementById('closeCustomMdModalBtn').addEventListener('click', closeCustomMdModal);
  document.getElementById('cancelCustomMdModalBtn').addEventListener('click', closeCustomMdModal);
  customModal.addEventListener('click', e => {
    if (e.target === customModal) closeCustomMdModal();
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !customModal.hidden) closeCustomMdModal();
  });

  // Auto-suggest nickname when typing full name for a new MD
  document.getElementById('qMdFullName').addEventListener('input', e => {
    const nickInput = document.getElementById('qMdNickName');
    if (!document.getElementById('qMdId').value && !nickInput.dataset.touched) {
      const words = e.target.value.trim().split(/\s+/).filter(Boolean);
      const first = words[0] || '';
      nickInput.value = first ? first.charAt(0).toUpperCase() + first.slice(1).toLowerCase() : '';
    }
  });
  document.getElementById('qMdNickName').addEventListener('input', e => {
    e.target.dataset.touched = e.target.value.trim() ? '1' : '';
  });

  document.getElementById('customMdModalForm').addEventListener('submit', e => {
    e.preventDefault();
    const editId = document.getElementById('qMdId').value;
    const fullName = document.getElementById('qMdFullName').value.trim().toUpperCase();
    const nickName = document.getElementById('qMdNickName').value.trim();
    if (!fullName || !nickName) return;

    const address = document.getElementById('qMdAddress').value.trim().toUpperCase();
    const ktp = document.getElementById('qMdKtp').value.trim();
    const bank = (document.getElementById('qMdBank').value.trim() || 'BCA').toUpperCase();
    const accountNumber = document.getElementById('qMdAccount').value.trim();

    if (editId) {
      const idx = state.merchandisers.findIndex(m => m.id === editId);
      if (idx >= 0) {
        state.merchandisers[idx] = {
          ...state.merchandisers[idx],
          fullName,
          nickName,
          address,
          ktp,
          bank,
          accountNumber
        };
        loadMdIntoForm(state.merchandisers[idx]);
      }
      saveState();
      closeCustomMdModal();
      renderAll();
      showToast(`Personel MD "${fullName}" berhasil diperbarui`);
    } else {
      const newMd = {
        id: `md-${Date.now()}`,
        fullName,
        nickName,
        address: address || '-',
        ktp: ktp || '-',
        bank,
        accountNumber: accountNumber || '-'
      };
      state.merchandisers.push(newMd);
      state.ui.activeMdId = newMd.id;
      document.getElementById('qMdNickName').dataset.touched = '';
      saveState();
      loadMdIntoForm(newMd);
      closeCustomMdModal();
      renderAll();
      showToast(`Personel MD "${fullName}" disimpan & dipilih`);
    }
  });

  // Quick Export Buttons (Default to exact A4 PDF export with merged attachments & 14mm margins)
  document.getElementById('quickExportPayrollBtn').addEventListener('click', () => downloadPdfDirect('payroll'));
  document.getElementById('ovExportPayrollBtn').addEventListener('click', () => downloadPdfDirect('payroll'));
  document.getElementById('ovExportIncentiveBtn').addEventListener('click', () => downloadPdfDirect('incentive'));

  // Payroll live update
  const updatePayrollLive = (customDates = null) => {
    const monthStr = state.ui.activeMonth;
    const mdId = state.ui.activeMdId;
    const key = `${monthStr}__${mdId}`;
    const existing = getPayrollRecord(monthStr, mdId);

    const startDate =
      customDates && 'startDate' in customDates
        ? customDates.startDate
        : document.getElementById('prStartDate').value || existing.startDate || '';
    const endDate =
      customDates && 'endDate' in customDates
        ? customDates.endDate
        : document.getElementById('prEndDate').value || existing.endDate || '';
    const deliveryDate =
      customDates && 'deliveryDate' in customDates
        ? customDates.deliveryDate
        : document.getElementById('prDeliveryDate').value || existing.deliveryDate || '';

    state.payrolls[key] = {
      ...existing,
      month: monthStr,
      mdId,
      startDate,
      endDate,
      deliveryDate,
      workDays: Math.max(0, Number(document.getElementById('prWorkDays').value) || 0),
      motorDays: Array.isArray(existing.motorLogs) ? existing.motorLogs.length : 0,
      attendanceNote: document.getElementById('prAttendanceNote').value
    };
    saveState();
    renderSidebarCutoff();
    renderOverviewTab();
    renderPayrollTab();
    renderPreviewStudio();
  };

  const resetCustomPeriod = () => {
    const monthStr = state.ui.activeMonth;
    const mdId = state.ui.activeMdId;
    const key = `${monthStr}__${mdId}`;
    const existing = getPayrollRecord(monthStr, mdId);
    state.payrolls[key] = {
      ...existing,
      month: monthStr,
      mdId,
      startDate: '',
      endDate: '',
      deliveryDate: ''
    };
    saveState();
    renderSidebarCutoff();
    renderOverviewTab();
    renderPayrollTab();
    renderPreviewStudio();
    showToast('Periode dikembalikan ke default cut-off 27 s/d 26');
  };

  ['prWorkDays', 'prAttendanceNote'].forEach(id => {
    document.getElementById(id).addEventListener('input', () => updatePayrollLive());
  });

  ['prStartDate', 'prEndDate', 'prDeliveryDate'].forEach(id => {
    document.getElementById(id).addEventListener('change', () => updatePayrollLive());
  });

  document.getElementById('prResetPeriodBtn').addEventListener('click', resetCustomPeriod);

  document.getElementById('prAttachmentFile').addEventListener('change', async e => {
    const titleInput = document.getElementById('attTitleInput');
    const customTitle = titleInput ? titleInput.value.trim() : '';
    await addAttachmentsFromFiles(e.target.files, customTitle);
    e.target.value = '';
    if (titleInput) titleInput.value = '';
  });

  document.getElementById('savePayrollBtn').addEventListener('click', () => {
    updatePayrollLive();
    showToast('Rekap penggajian berhasil disimpan');
  });

  document.getElementById('prPrintPdfBtn').addEventListener('click', () => printPdfPackage('payroll'));
  document.getElementById('prDownloadPdfBtn').addEventListener('click', () => downloadPdfDirect('payroll'));

  document.getElementById('prTogglePageBtn').addEventListener('click', () => {
    state.ui.payrollPreviewShowAll = !state.ui.payrollPreviewShowAll;
    saveState();
    renderPayrollTab();
  });

  // Form Sewa Motor Harian handlers
  document.getElementById('motorLogForm').addEventListener('submit', e => {
    e.preventDefault();
    const dateVal = document.getElementById('motorLogDate').value;
    const ownerVal = document.getElementById('motorLogOwner').value.trim().toUpperCase();
    if (!dateVal) return;

    let added = false;
    mutateMotorLogs((logs, md) => {
      const owner = ownerVal || (md.nickName || 'MD').toUpperCase();
      const existingIdx = logs.findIndex(x => x.date === dateVal);
      if (existingIdx >= 0) {
        logs[existingIdx].owner = owner;
      } else {
        logs.push({ date: dateVal, owner });
        added = true;
      }
      return logs;
    });

    // Jump mini-calendar to the added date's month so user sees it highlighted
    const parsed = parseIsoDateParts(dateVal);
    if (parsed) {
      motorCalState.year = parsed.year;
      motorCalState.month = parsed.month;
      renderPayrollTab();
    }
    showToast(
      added
        ? `Tanggal ${formatDateMotorId(dateVal)} ditambahkan`
        : `Pemilik motor pada ${formatDateMotorId(dateVal)} diperbarui`
    );
  });

  document.getElementById('motorCalPrevBtn').addEventListener('click', () => {
    syncMotorCalMonthIfNeeded();
    motorCalState.month -= 1;
    if (motorCalState.month < 1) {
      motorCalState.month = 12;
      motorCalState.year -= 1;
    }
    renderPayrollTab();
  });

  document.getElementById('motorCalNextBtn').addEventListener('click', () => {
    syncMotorCalMonthIfNeeded();
    motorCalState.month += 1;
    if (motorCalState.month > 12) {
      motorCalState.month = 1;
      motorCalState.year += 1;
    }
    renderPayrollTab();
  });

  document.getElementById('motorClearAllBtn').addEventListener('click', () => {
    const md = getMdById(state.ui.activeMdId);
    const rec = getPayrollRecord(state.ui.activeMonth, md.id);
    if (!rec.motorLogs || rec.motorLogs.length === 0) return;
    if (!confirm('Hapus seluruh daftar tanggal sewa motor harian pada periode ini?')) return;
    mutateMotorLogs(() => []);
    showToast('Daftar sewa motor harian dikosongkan');
  });

  // Direct Insentif & Pemasangan Branding live update
  const updateIncentiveLive = (customDates = null) => {
    const monthStr = state.ui.activeMonth;
    const mdId = state.ui.activeMdId;
    if (!state.incentiveEntries || typeof state.incentiveEntries !== 'object') {
      state.incentiveEntries = {};
    }
    const key = `${monthStr}__${mdId}`;
    const existing = getIncentiveEntry(monthStr, mdId);

    const startDate =
      customDates && 'startDate' in customDates
        ? customDates.startDate
        : document.getElementById('incStartDate').value || existing.startDate || '';
    const endDate =
      customDates && 'endDate' in customDates
        ? customDates.endDate
        : document.getElementById('incEndDate').value || existing.endDate || '';
    const deliveryDate =
      customDates && 'deliveryDate' in customDates
        ? customDates.deliveryDate
        : document.getElementById('incDeliveryDate').value || existing.deliveryDate || '';

    state.incentiveEntries[key] = {
      ...existing,
      month: monthStr,
      mdId,
      startDate,
      endDate,
      deliveryDate,
      bannerPcs: Math.max(0, Number(document.getElementById('incInputBannerPcs').value) || 0),
      eventCount: Math.max(0, Number(document.getElementById('incInputEvent').value) || 0),
      lemburHours: Math.max(0, Number(document.getElementById('incInputLembur').value) || 0),
      titikCount: Math.max(0, Number(document.getElementById('incInputTitik').value) || 0),
      note: document.getElementById('incNoteInput').value
    };
    saveState();
    renderOverviewTab();
    renderIncentiveTab();
    renderPreviewStudio();
  };

  const resetIncentivePeriod = () => {
    const monthStr = state.ui.activeMonth;
    const mdId = state.ui.activeMdId;
    if (!state.incentiveEntries || typeof state.incentiveEntries !== 'object') {
      state.incentiveEntries = {};
    }
    const key = `${monthStr}__${mdId}`;
    const existing = getIncentiveEntry(monthStr, mdId);
    state.incentiveEntries[key] = {
      ...existing,
      month: monthStr,
      mdId,
      startDate: '',
      endDate: '',
      deliveryDate: ''
    };
    saveState();
    renderIncentiveTab();
    renderPreviewStudio();
    showToast('Periode pemasangan dikembalikan ke default 27 s/d 26');
  };

  ['incInputBannerPcs', 'incInputEvent', 'incInputLembur', 'incInputTitik', 'incNoteInput'].forEach(id => {
    document.getElementById(id).addEventListener('input', () => updateIncentiveLive());
  });

  ['incStartDate', 'incEndDate', 'incDeliveryDate'].forEach(id => {
    document.getElementById(id).addEventListener('change', () => updateIncentiveLive());
  });

  document.getElementById('incResetPeriodBtn').addEventListener('click', resetIncentivePeriod);
  document.getElementById('saveIncentiveBtn').addEventListener('click', () => {
    updateIncentiveLive();
    showToast('Data insentif & pemasangan branding disimpan');
  });

  document.getElementById('incPrintPdfBtn').addEventListener('click', () => printPdfPackage('incentive'));
  document.getElementById('incDownloadPdfBtn').addEventListener('click', () => downloadPdfDirect('incentive'));

  const incQuickDownloadBtn = document.getElementById('incQuickDownloadBtn');
  if (incQuickDownloadBtn) {
    incQuickDownloadBtn.addEventListener('click', () => downloadPdfDirect('incentive'));
  }

  const incTogglePageBtn = document.getElementById('incTogglePageBtn');
  if (incTogglePageBtn) {
    incTogglePageBtn.addEventListener('click', () => {
      state.ui.incentivePreviewShowAll = !(state.ui.incentivePreviewShowAll !== false);
      saveState();
      renderIncentiveTab();
    });
  }

  // Lampiran Bukti Event & Lembur — Add / Edit Event & Sync to Incentive Form
  const cancelEditEventBtn = document.getElementById('cancelEditEventBtn');
  if (cancelEditEventBtn) {
    cancelEditEventBtn.addEventListener('click', () => {
      resetEventProofForm();
    });
  }

  const addEventProofBtn = document.getElementById('addEventProofBtn');
  if (addEventProofBtn) {
    addEventProofBtn.addEventListener('click', () => {
      const editId = document.getElementById('evtEditId')?.value || '';
      const namaEvent = document.getElementById('evtNamaInput').value.trim();
      const lokasiVenue = document.getElementById('evtLokasiInput').value.trim();
      const tanggalEvent = document.getElementById('evtTanggalInput').value || `${state.ui.activeMonth}-15`;
      const koordinatVenue = document.getElementById('evtKoordinatInput').value.trim();
      const mdId = document.getElementById('evtPicSelect').value || state.ui.activeMdId;

      if (!namaEvent || !lokasiVenue) {
        showToast('Isi Nama Event dan Lokasi / Venue terlebih dahulu');
        return;
      }

      if (!Array.isArray(state.eventProofs)) state.eventProofs = [];

      if (editId) {
        const idx = state.eventProofs.findIndex(e => e.id === editId);
        if (idx >= 0) {
          const prev = state.eventProofs[idx];
          state.eventProofs[idx] = {
            ...prev,
            mdId,
            namaEvent,
            lokasiVenue,
            tanggalEvent,
            tanggalLoadingIn: prev.tanggalLoadingIn || tanggalEvent,
            tanggalLoadingOut: prev.tanggalLoadingOut || tanggalEvent,
            koordinatVenue
          };
          activeEventProofId = prev.id;
          if (state.ui.activeMdId !== mdId) {
            state.ui.activeMdId = mdId;
          }
          resetEventProofForm();
          saveState();
          renderAll();
          showToast(`Perubahan event "${namaEvent}" berhasil disimpan`);
          return;
        }
      }

      const newEvt = {
        id: `evt-${Date.now()}`,
        month: state.ui.activeMonth,
        mdId,
        namaEvent,
        lokasiVenue,
        tanggalEvent,
        tanggalLoadingIn: tanggalEvent,
        tanggalLoadingOut: tanggalEvent,
        koordinatVenue,
        slots: createEmptyEventSlots()
      };
      state.eventProofs.push(newEvt);
      activeEventProofId = newEvt.id;

      // Switch active MD if user picked another PIC so they see the newly added event right away
      if (state.ui.activeMdId !== mdId) {
        state.ui.activeMdId = mdId;
      }

      resetEventProofForm();
      saveState();
      renderAll();
      showToast(`Event "${namaEvent}" ditambahkan — silakan unggah 4 foto GPS`);
    });
  }

  const syncEventToIncBtn = document.getElementById('syncEventToIncBtn');
  if (syncEventToIncBtn) {
    syncEventToIncBtn.addEventListener('click', () => {
      const monthStr = state.ui.activeMonth;
      const mdId = state.ui.activeMdId;
      const events = getEventProofsForMd(monthStr, mdId);
      const completeEvents = events.filter(e => getEventProofStats(e).isComplete).length;

      document.getElementById('incInputEvent').value = completeEvents;
      updateIncentiveLive();
      showToast(`Tersinkron: ${completeEvents} event lengkap (4/4 foto)`);
    });
  }

  // Master Merchandiser Form (Biodata & Rekening Bank only — salary & incentive rates are global in Pengaturan & Kop)
  document.getElementById('addNewMdBtn').addEventListener('click', () => {
    document.getElementById('mdFormTitle').textContent = 'Tambah Merchandiser Baru';
    document.getElementById('mdId').value = '';
    document.getElementById('mdFullName').value = '';
    document.getElementById('mdNickName').value = '';
    document.getElementById('mdAddress').value = '';
    document.getElementById('mdKtp').value = '';
    document.getElementById('mdBank').value = 'BCA';
    document.getElementById('mdAccount').value = '';
    document.getElementById('mdFullName').focus();
  });

  document.getElementById('cancelMdEditBtn').addEventListener('click', () => {
    loadMdIntoForm(getMdById(state.ui.activeMdId));
  });

  document.getElementById('masterMdForm').addEventListener('submit', e => {
    e.preventDefault();
    const existingId = document.getElementById('mdId').value;
    const payload = {
      id: existingId || `md-${Date.now()}`,
      fullName: document.getElementById('mdFullName').value.trim().toUpperCase(),
      nickName: document.getElementById('mdNickName').value.trim(),
      address: document.getElementById('mdAddress').value.trim().toUpperCase(),
      ktp: document.getElementById('mdKtp').value.trim(),
      bank: document.getElementById('mdBank').value.trim().toUpperCase(),
      accountNumber: document.getElementById('mdAccount').value.trim()
    };

    const idx = state.merchandisers.findIndex(m => m.id === payload.id);
    if (idx >= 0) {
      state.merchandisers[idx] = { ...state.merchandisers[idx], ...payload };
    } else {
      state.merchandisers.push(payload);
      state.ui.activeMdId = payload.id;
    }

    saveState();
    loadMdIntoForm(payload);
    renderAll();
    showToast(`Master "${payload.nickName}" berhasil disimpan`);
  });

  // Global Salary & Incentive Rates Form (Pengaturan & Kop — berlaku seragam untuk semua personel MD)
  document.getElementById('globalRatesForm').addEventListener('submit', e => {
    e.preventDefault();
    state.settings = {
      ...state.settings,
      upah: Math.max(0, Number(document.getElementById('setUpah').value) || 0),
      uangMakan: Math.max(0, Number(document.getElementById('setUangMakan').value) || 0),
      tunjKehadiran: Math.max(0, Number(document.getElementById('setTunjKehadiran').value) || 0),
      tunjKesehatan: Math.max(0, Number(document.getElementById('setTunjKesehatan').value) || 0),
      sewaMotorRate: Math.max(0, Number(document.getElementById('setSewaMotorRate').value) || 0),
      baseDays: Math.max(1, Number(document.getElementById('setBaseDays').value) || 26),
      targetBanner: Math.max(1, Number(document.getElementById('setTargetBanner').value) || 150),
      targetEvent: Math.max(1, Number(document.getElementById('setTargetEvent').value) || 3),
      rateBranding: Math.max(0, Number(document.getElementById('setRateBranding').value) || 0),
      rateEvent: Math.max(0, Number(document.getElementById('setRateEvent').value) || 0),
      rateLembur: Math.max(0, Number(document.getElementById('setRateLembur').value) || 0),
      rateTitik: Math.max(0, Number(document.getElementById('setRateTitik').value) || 0)
    };
    saveState();
    renderAll();
    showToast('Komponen gaji standar & tarif insentif global berhasil disimpan untuk semua MD');
  });

  // Settings Form (Kop Surat & Penandatangan — preserve global rates)
  document.getElementById('settingsForm').addEventListener('submit', e => {
    e.preventDefault();
    state.settings = {
      ...state.settings,
      companyName: document.getElementById('setCompanyName').value.trim(),
      companyAddress: document.getElementById('setCompanyAddress').value.trim(),
      city: document.getElementById('setCity').value.trim(),
      createdBy: document.getElementById('setCreatedBy').value.trim(),
      approvedBy: document.getElementById('setApprovedBy').value.trim(),
      processedBy: document.getElementById('setProcessedBy').value.trim()
    };
    saveState();
    renderAll();
    showToast('Pengaturan kop surat & penandatangan disimpan');
  });

  // Digital Signature Toggle Switches (Synced across Pengaturan, Penggajian & Insentif)
  ['setShowSigToggle', 'incShowSigToggle', 'prShowSigToggle'].forEach(id => {
    const toggle = document.getElementById(id);
    if (!toggle) return;
    toggle.addEventListener('change', () => {
      const checked = Boolean(toggle.checked);
      if (checked && !getCreatedBySignatureUrl()) {
        showToast('Unggah atau gambar tanda tangan dulu di Pengaturan & Kop');
      }
      state.settings = { ...state.settings, showDigitalSignature: checked };
      saveState();
      renderAll();
      if (getCreatedBySignatureUrl()) {
        showToast(checked ? 'Tanda tangan digital ditampilkan di PDF' : 'Tanda tangan digital dinonaktifkan di PDF');
      }
    });
  });

  // Live owner label update when typing "Dibuat Oleh"
  const setCreatedByEl = document.getElementById('setCreatedBy');
  if (setCreatedByEl) {
    setCreatedByEl.addEventListener('input', () => {
      const ownerEl = document.getElementById('sigOwnerNameLabel');
      if (ownerEl) ownerEl.textContent = setCreatedByEl.value.trim() || 'Dibuat Oleh';
    });
  }

  // Digital Signature Upload & Drag-Drop
  const sigFileInput = document.getElementById('sigFileInput');
  if (sigFileInput) {
    sigFileInput.addEventListener('change', e => {
      const file = e.target.files?.[0];
      e.target.value = '';
      processSignatureImageFile(file);
    });
  }

  const sigDropZone = document.getElementById('sigDropZone');
  if (sigDropZone) {
    ['dragenter', 'dragover'].forEach(evtName => {
      sigDropZone.addEventListener(evtName, e => {
        e.preventDefault();
        e.stopPropagation();
        sigDropZone.classList.add('drag-over');
      });
    });
    sigDropZone.addEventListener('dragleave', e => {
      e.preventDefault();
      e.stopPropagation();
      if (!sigDropZone.contains(e.relatedTarget)) {
        sigDropZone.classList.remove('drag-over');
      }
    });
    sigDropZone.addEventListener('drop', e => {
      e.preventDefault();
      e.stopPropagation();
      sigDropZone.classList.remove('drag-over');
      const file = e.dataTransfer?.files?.[0];
      processSignatureImageFile(file);
    });
  }

  const clearSigBtn = document.getElementById('clearSigBtn');
  if (clearSigBtn) {
    clearSigBtn.addEventListener('click', async () => {
      if (!confirm('Hapus gambar tanda tangan digital tersimpan?')) return;
      await idbDeletePages(SIG_CREATED_BY_KEY);
      renderAll();
      showToast('Tanda tangan digital dihapus');
    });
  }

  // Interactive Signature Canvas Pad (Mouse & Touch)
  const sigPadWrap = document.getElementById('sigPadWrap');
  const sigCanvas = document.getElementById('sigCanvas');
  const openSigDrawBtn = document.getElementById('openSigDrawBtn');
  const sigPadClearBtn = document.getElementById('sigPadClearBtn');
  const sigPadCancelBtn = document.getElementById('sigPadCancelBtn');
  const sigPadSaveBtn = document.getElementById('sigPadSaveBtn');

  if (sigCanvas && sigPadWrap) {
    const ctx = sigCanvas.getContext('2d');
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#0f172a';
    ctx.lineWidth = 3.2;
    let drawing = false;

    const getCanvasPos = (e) => {
      const rect = sigCanvas.getBoundingClientRect();
      const clientX = e.touches ? e.touches[0].clientX : e.clientX;
      const clientY = e.touches ? e.touches[0].clientY : e.clientY;
      return {
        x: (clientX - rect.left) * (sigCanvas.width / rect.width),
        y: (clientY - rect.top) * (sigCanvas.height / rect.height)
      };
    };

    const startDraw = (e) => {
      e.preventDefault();
      drawing = true;
      const { x, y } = getCanvasPos(e);
      ctx.beginPath();
      ctx.moveTo(x, y);
    };

    const moveDraw = (e) => {
      if (!drawing) return;
      e.preventDefault();
      const { x, y } = getCanvasPos(e);
      ctx.lineTo(x, y);
      ctx.stroke();
    };

    const endDraw = () => {
      drawing = false;
    };

    sigCanvas.addEventListener('mousedown', startDraw);
    sigCanvas.addEventListener('mousemove', moveDraw);
    window.addEventListener('mouseup', endDraw);
    sigCanvas.addEventListener('touchstart', startDraw, { passive: false });
    sigCanvas.addEventListener('touchmove', moveDraw, { passive: false });
    window.addEventListener('touchend', endDraw);

    if (openSigDrawBtn) {
      openSigDrawBtn.addEventListener('click', () => {
        sigPadWrap.hidden = !sigPadWrap.hidden;
        if (!sigPadWrap.hidden) {
          ctx.clearRect(0, 0, sigCanvas.width, sigCanvas.height);
        }
      });
    }
    if (sigPadClearBtn) {
      sigPadClearBtn.addEventListener('click', () => {
        ctx.clearRect(0, 0, sigCanvas.width, sigCanvas.height);
      });
    }
    if (sigPadCancelBtn) {
      sigPadCancelBtn.addEventListener('click', () => {
        sigPadWrap.hidden = true;
      });
    }
    if (sigPadSaveBtn) {
      sigPadSaveBtn.addEventListener('click', async () => {
        const trimmedUrl = trimTransparentCanvas(sigCanvas);
        if (!trimmedUrl) {
          showToast('Silakan coret tanda tangan terlebih dahulu');
          return;
        }
        sigPadWrap.hidden = true;
        await saveCreatedBySignature(trimmedUrl);
      });
    }
  }

  // Backup Export / Import / Reset
  document.getElementById('exportJsonBtn').addEventListener('click', async () => {
    const jsonName = `PT_GMI_Payroll_Backup_${state.ui.activeMonth}.json`;
    const jsonStr = JSON.stringify(state, null, 2);
    if (window.MobileBridge) {
      await window.MobileBridge.saveTextFile(jsonStr, jsonName, 'application/json');
    } else {
      const blob = new Blob([jsonStr], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = jsonName; a.click();
      URL.revokeObjectURL(url);
    }
    showToast('Backup JSON berhasil disiapkan');
  });

  document.getElementById('importJsonInput').addEventListener('change', e => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = ev => {
      try {
        const parsed = JSON.parse(ev.target.result);
        if (!Array.isArray(parsed.merchandisers)) throw new Error('Format tidak valid');
        state = ensureEventProofs(ensureGlobalRatesSettings(parsed));
        saveState();
        document.getElementById('mdId').value = '';
        renderAll();
        showToast('Database berhasil dipulihkan dari JSON');
      } catch (err) {
        showToast('Gagal mengimpor file JSON: format tidak valid');
      }
    };
    reader.readAsText(file);
  });

  document.getElementById('resetSeedBtn').addEventListener('click', () => {
    if (!confirm('Reset seluruh data kembali ke seed data awal November 2026 (MOHAMAD ANGGEL FRANSDITO)?')) return;
    state = createSeedData();
    saveState();
    document.getElementById('mdId').value = '';
    renderAll();
    showToast('Data berhasil direset ke seed data awal');
  });
}

// ==========================================================================
// 8. INIT
// ==========================================================================

document.addEventListener('DOMContentLoaded', async () => {
  bindEvents();
  renderAll();
  switchTab(state.ui.activeTab || 'overview');
  await idbLoadAllPages();
  renderAll();
});
