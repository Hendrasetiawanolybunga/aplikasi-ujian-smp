/* =========================================================
   js/siswa.js
   Logika Dashboard & Pengerjaan Ujian Siswa (mobile-first):
   - Daftar ujian sesuai tingkat/kelas siswa
   - Pengerjaan soal dengan tombol opsi besar (A-D)
   - Timer hitung mundur + auto-submit saat waktu habis
   - Autosave jawaban ke localStorage (anti hilang saat sinyal putus)
   - Deteksi pindah tab (visibilitychange) dengan peringatan
   - Kalkulasi nilai otomatis lalu disimpan ke Firestore
   - Halaman lihat hasil & pembahasan
   ========================================================= */

import { db } from "./firebase-config.js";
import {
  protectPage,
  logout,
  showToast,
  escapeHtml,
  formatDateTime,
  formatDuration,
  confirmDialog
} from "./auth.js";
import {
  collection,
  doc,
  addDoc,
  getDoc,
  getDocs,
  query,
  where,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

/* ---------------- State aplikasi ---------------- */
const state = {
  profile: null,
  settings: {},
  exams: [],       // ujian untuk tingkat siswa
  results: [],     // hasil milik siswa ini
  activeExam: null,
  questions: [],
  answers: {},     // { questionId: "A" }
  flagged: {},     // { questionId: true }
  currentIndex: 0,
  startedAt: null, // timestamp (ms) mulai ujian
  violations: 0,
  timerId: null,
  submitted: false
};

const $ = (id) => document.getElementById(id);
const OPTION_KEYS = ["A", "B", "C", "D"];
const PROGRESS_PREFIX = "cbt_progress_";

/* =========================================================
   UTILITAS
   ========================================================= */

function progressKey(examId) {
  const uid = state.profile ? state.profile.uid : "anon";
  return `${PROGRESS_PREFIX}${uid}_${examId}`;
}

function toMillis(value) {
  if (!value) return 0;
  if (typeof value.toMillis === "function") return value.toMillis();
  if (typeof value.toDate === "function") return value.toDate().getTime();
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? 0 : d.getTime();
}

/** Menentukan tingkat siswa (7/8/9) dari profil. */
function resolveTingkat() {
  const profile = state.profile || {};
  if (profile.tingkat) return String(profile.tingkat);
  const digits = String(profile.kelas || "").replace(/\D/g, "");
  return digits.charAt(0) || "";
}

function friendlyError(error) {
  if (!error) return "Terjadi kesalahan tidak diketahui.";
  if (error.code === "permission-denied") return "Akses ditolak oleh aturan Firestore.";
  if (error.code === "unavailable") return "Koneksi ke server gagal. Periksa jaringan internet Anda.";
  return error.message || "Terjadi kesalahan.";
}

/* Aksen warna & ikon berbeda tiap mapel agar kartu ujian tidak monoton.
   Ikon dipilih dari CSS token yang sudah ada (tanpa gambar eksternal). */
const SUBJECT_STYLES = [
  {
    accent: "blue",
    icon: `<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H19v15H6.5A2.5 2.5 0 0 0 4 20.5z" /><path d="M4 20.5A2.5 2.5 0 0 1 6.5 18H19v3H6.5A2.5 2.5 0 0 1 4 20.5z" /><path d="M9 7h6M9 11h6" />`
  },
  {
    accent: "emerald",
    icon: `<path d="M9 3h6" /><path d="M10 3v6l-5 9a2 2 0 0 0 1.8 3h10.4A2 2 0 0 0 19 18l-5-9V3" /><path d="M7.5 15h9" />`
  },
  {
    accent: "amber",
    icon: `<rect x="5" y="3" width="14" height="18" rx="2" /><path d="M8 7h8" /><path d="M8 11h.01M12 11h.01M16 11h.01M8 15h.01M12 15h.01M16 15h.01" />`
  },
  {
    accent: "violet",
    icon: `<circle cx="12" cy="12" r="9" /><path d="M3 12h18" /><path d="M12 3c2.4 2.6 2.4 15.4 0 18M12 3c-2.4 2.6-2.4 15.4 0 18" />`
  },
  {
    accent: "rose",
    icon: `<path d="M12 3a9 9 0 1 0 0 18 2 2 0 0 0 2-2 2 2 0 0 1 2-2h2a3 3 0 0 0 3-3 9 9 0 0 0-9-9z" /><circle cx="8" cy="10" r="1" /><circle cx="12" cy="7.5" r="1" /><circle cx="15.5" cy="10" r="1" />`
  },
  {
    accent: "cyan",
    icon: `<path d="M4 20h4L20 8l-4-4L4 16z" /><path d="M14 6l4 4" />`
  }
];

/** Memilih aksen + ikon mapel secara konsisten berdasarkan nama mapel. */
function subjectStyle(mapel) {
  const text = String(mapel || "");
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) % 9973;
  return SUBJECT_STYLES[hash % SUBJECT_STYLES.length];
}

/** Menentukan kelas warna & pesan apresiasi score card sesuai rentang nilai. */
function scoreFeedback(nilai) {
  if (nilai >= 90) return { cls: "score-hero--great", msg: "Luar biasa! Pertahankan prestasi terbaikmu." };
  if (nilai >= 75) return { cls: "score-hero--good", msg: "Bagus sekali! Sedikit lagi menuju sempurna." };
  if (nilai >= 60) return { cls: "score-hero--fair", msg: "Cukup baik. Tingkatkan lagi belajarnya." };
  return { cls: "score-hero--low", msg: "Jangan menyerah, pelajari kembali lalu coba lagi." };
}

/* =========================================================
   NAVIGASI VIEW
   ========================================================= */

function switchView(viewName) {
  document.querySelectorAll(".view").forEach((section) => {
    section.hidden = section.id !== `view-${viewName}`;
  });
  document.querySelectorAll(".nav-item[data-view]").forEach((btn) => {
    btn.classList.toggle("is-active", btn.dataset.view === viewName);
  });
  const shell = $("examShell");
  if (shell) shell.hidden = true;
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function bindNavigation() {
  document.querySelectorAll(".nav-item[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (state.activeExam && !state.submitted) {
        showToast("Selesaikan atau batalkan ujian terlebih dahulu.", "warn");
        return;
      }
      switchView(btn.dataset.view);
    });
  });
  $("backToDashboardBtn").addEventListener("click", () => switchView("dashboard"));
}

/* =========================================================
   PROFIL & PENGATURAN SEKOLAH
   ========================================================= */

function renderProfile() {
  const profile = state.profile;
  const nama = profile.nama || profile.email || "Siswa";
  const initial = String(nama).trim().charAt(0).toUpperCase();

  $("userAvatar").textContent = initial;
  $("profileAvatar").textContent = initial;
  $("profileNama").textContent = nama;
  $("profileEmail").textContent = profile.email || "-";
  $("profileKelasBadge").textContent = `Kelas ${profile.kelas || "-"}`;
  $("greetingName").textContent = `Halo, ${nama.split(" ")[0]}!`;
  $("greetingMeta").textContent = `Kelas ${profile.kelas || "-"} • Tingkat ${resolveTingkat() || "-"}`;

  $("topbarSchool").textContent = state.settings.namaSekolah || "Ujian Online";
  const periode = [state.settings.semester, state.settings.tahunAjaran].filter(Boolean).join(" • ");
  $("topbarPeriode").textContent = periode || "Aplikasi Ujian Online";
}

async function loadSettings() {
  try {
    const snap = await getDoc(doc(db, "settings", "school"));
    state.settings = snap.exists() ? snap.data() : {};
  } catch (error) {
    state.settings = {};
    console.warn("Pengaturan sekolah tidak dapat dimuat:", error.message);
  }
}

/* =========================================================
   DAFTAR UJIAN & HASIL
   ========================================================= */

async function loadExams() {
  const tingkat = resolveTingkat();
  try {
    const snap = await getDocs(collection(db, "exams"));
    state.exams = snap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .filter((exam) => String(exam.kelas) === String(tingkat))
      .sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
  } catch (error) {
    state.exams = [];
    showToast("Gagal memuat daftar ujian: " + friendlyError(error), "error", 4200);
  }
  renderExams();
}

async function loadResults() {
  try {
    // Query difilter berdasarkan uid agar sesuai aturan keamanan Firestore
    // (siswa hanya boleh membaca dokumen hasil miliknya sendiri).
    const q = query(collection(db, "results"), where("uid", "==", state.profile.uid));
    const snap = await getDocs(q);
    state.results = snap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
  } catch (error) {
    state.results = [];
    showToast("Gagal memuat hasil ujian: " + friendlyError(error), "error", 4200);
  }
  renderExams();
}

function renderExams() {
  const container = $("examCards");
  const aktifList = state.exams.filter((exam) => exam.aktif !== false);

  const belumDikerjakan = aktifList.filter(
    (exam) => !state.results.some((r) => r.examId === exam.id)
  );
  $("statTersedia").textContent = belumDikerjakan.length;
  $("statSelesai").textContent = state.results.length;

  updateGreetingMsg();

  if (!state.exams.length) {
    container.innerHTML = `<div class="empty">Belum ada ujian untuk kelas Anda. Hubungi guru pengampu.</div>`;
    return;
  }

  container.innerHTML = state.exams
    .map((exam) => {
      const result = state.results.find((r) => r.examId === exam.id);
      const isAktif = exam.aktif !== false;
      const style = subjectStyle(exam.mapel);

      let statusBadge = `<span class="badge badge--emerald">Siap dikerjakan</span>`;
      if (!isAktif) statusBadge = `<span class="badge badge--red">Belum dibuka</span>`;
      else if (result) statusBadge = `<span class="badge badge--navy">Sudah dikerjakan</span>`;

      let action = `<button type="button" class="btn btn--primary btn--block mt-12" data-start-exam="${escapeHtml(exam.id)}">Mulai Ujian</button>`;
      if (!isAktif) {
        action = `<button type="button" class="btn btn--ghost btn--block mt-12" disabled>Belum Dibuka</button>`;
      } else if (result) {
        action =
          `<div class="flex gap-8 mt-12">
             <span class="badge badge--emerald grow" style="justify-content:center;min-height:44px;">Nilai: <strong>${escapeHtml(result.nilai)}</strong></span>
             <button type="button" class="btn btn--ghost" data-view-result="${escapeHtml(result.id)}">Lihat Hasil</button>
           </div>`;
      }

      return `
        <div class="exam-card exam-card--${style.accent}">
          <div class="exam-card__head">
            <span class="subject-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${style.icon}</svg>
            </span>
            <div class="grow">
              <div class="list-item__title">${escapeHtml(exam.judul)}</div>
              <div class="list-item__meta">
                <span class="badge badge--blue">${escapeHtml(exam.mapel)}</span>
                <span class="badge">${escapeHtml(exam.jumlahSoal)} soal</span>
                <span class="badge badge--amber">${escapeHtml(exam.durasi)} menit</span>
              </div>
            </div>
            ${statusBadge}
          </div>
          ${action}
        </div>`;
    })
    .join("");

  container.querySelectorAll("[data-start-exam]").forEach((btn) => {
    btn.addEventListener("click", () => startExam(btn.dataset.startExam));
  });
  container.querySelectorAll("[data-view-result]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const result = state.results.find((r) => r.id === btn.dataset.viewResult);
      if (result) viewResult(result);
    });
  });
}

/** Memperbarui pesan sapaan dinamis pada banner siswa. */
function updateGreetingMsg() {
  const el = $("greetingMsg");
  if (!el) return;

  const aktifList = state.exams.filter((exam) => exam.aktif !== false);
  const belum = aktifList.filter((exam) => !state.results.some((r) => r.examId === exam.id));
  const hour = new Date().getHours();
  const sapaan = hour < 11 ? "Selamat pagi" : hour < 15 ? "Selamat siang" : hour < 18 ? "Selamat sore" : "Selamat malam";

  if (!state.exams.length) {
    el.textContent = "Belum ada ujian. Waktu yang tepat untuk belajar ringan.";
  } else if (!belum.length) {
    el.textContent = "Semua ujian sudah kamu selesaikan. Kerja bagus!";
  } else if (belum.length === 1) {
    el.textContent = "Ada 1 ujian menanti. Semangat mengerjakan!";
  } else {
    el.textContent = `${sapaan}, ada ${belum.length} ujian menanti. Semangat!`;
  }
}

/* =========================================================
   PROGRESS AUTOSAVE (localStorage)
   ========================================================= */

function saveProgress() {
  if (!state.activeExam || state.submitted) return;
  try {
    const payload = {
      examId: state.activeExam.id,
      answers: state.answers,
      flagged: state.flagged,
      currentIndex: state.currentIndex,
      startedAt: state.startedAt,
      violations: state.violations,
      savedAt: Date.now()
    };
    localStorage.setItem(progressKey(state.activeExam.id), JSON.stringify(payload));
  } catch (error) {
    console.warn("Gagal menyimpan progres ke localStorage:", error.message);
  }
}

function readProgress(examId) {
  try {
    const raw = localStorage.getItem(progressKey(examId));
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data || data.examId !== examId) return null;
    return data;
  } catch (error) {
    return null;
  }
}

function clearProgress(examId) {
  try {
    localStorage.removeItem(progressKey(examId));
  } catch (error) {
    /* diabaikan */
  }
}

/* =========================================================
   MENGERJAKAN UJIAN
   ========================================================= */

async function startExam(examId) {
  const exam = state.exams.find((e) => e.id === examId);
  if (!exam) return;

  if (state.results.some((r) => r.examId === examId)) {
    showToast("Anda sudah mengerjakan ujian ini.", "warn");
    return;
  }
  if (!Array.isArray(exam.questions) || !exam.questions.length) {
    showToast("Ujian belum memiliki soal.", "error");
    return;
  }

  const totalMenit = Number(exam.durasi) || 0;
  const saved = readProgress(examId);

  // Sisa waktu bila melanjutkan progres lama.
  let remainingText = `${totalMenit} menit`;
  if (saved && saved.startedAt) {
    const elapsed = Math.floor((Date.now() - saved.startedAt) / 1000);
    const sisa = Math.max(0, totalMenit * 60 - elapsed);
    remainingText = formatDuration(sisa);
  }

  const lanjutkan = saved
    ? await confirmDialog({
        title: "Lanjutkan Ujian?",
        message:
          `Anda memiliki progres ujian "${exam.judul}" yang belum selesai.\n\n` +
          `Jawaban tersimpan otomatis: ${Object.keys(saved.answers || {}).length} soal.\n` +
          `Sisa waktu: ${remainingText}.\n\n` +
          "Pilih LANJUTKAN untuk melanjutkan, atau MULAI ULANG untuk mengosongkan jawaban.",
        confirmText: "Lanjutkan",
        cancelText: "Mulai Ulang"
      })
    : true;

  if (saved && !lanjutkan) {
    clearProgress(examId);
  }

  state.activeExam = exam;
  state.questions = exam.questions;
  state.submitted = false;

  if (saved && lanjutkan) {
    state.answers = saved.answers || {};
    state.flagged = saved.flagged || {};
    state.currentIndex = Math.min(saved.currentIndex || 0, exam.questions.length - 1);
    state.startedAt = saved.startedAt || Date.now();
    state.violations = saved.violations || 0;
  } else {
    state.answers = {};
    state.flagged = {};
    state.currentIndex = 0;
    state.startedAt = Date.now();
    state.violations = 0;
  }

  $("examTitle").textContent = exam.judul;
  $("examShell").hidden = false;
  document.body.style.overflow = "hidden";

  renderQuestion();
  renderNumGrid();
  startTimer();
  saveProgress();

  showToast("Ujian dimulai. Jawaban tersimpan otomatis.", "info", 2600);
}

function endExamShell() {
  stopTimer();
  $("examShell").hidden = true;
  closeNavPanel();
  document.body.style.overflow = "";
  state.activeExam = null;
  state.questions = [];
  const fillEl = $("examProgressFill");
  if (fillEl) fillEl.style.width = "0%";
}

function renderQuestion() {
  const exam = state.activeExam;
  if (!exam) return;
  const total = state.questions.length;
  const question = state.questions[state.currentIndex];

  $("examSubtitle").textContent = `Soal ${state.currentIndex + 1} dari ${total}`;
  $("examQuestionLabel").textContent = `Soal ${state.currentIndex + 1} • ${exam.mapel}`;
  $("examQuestionText").textContent = question.pertanyaan || "";

  renderQuestionMedia(question);

  const selected = state.answers[question.id];
  $("examOptions").innerHTML = OPTION_KEYS.map((key) => {
    const isSelected = selected === key;
    return `
      <button type="button" class="option ${isSelected ? "is-selected" : ""}" data-option="${key}">
        <span class="option__key">${key}</span>
        <span class="option__text">${escapeHtml(question["opsi" + key] || "-")}</span>
      </button>`;
  }).join("");

  $("examOptions").querySelectorAll("[data-option]").forEach((btn) => {
    btn.addEventListener("click", () => selectAnswer(btn.dataset.option));
  });

  $("prevBtn").disabled = state.currentIndex === 0;
  $("nextBtn").disabled = state.currentIndex >= total - 1;

  const isFlagged = !!state.flagged[question.id];
  $("flagBtn").textContent = isFlagged ? "Hapus Tanda Ragu" : "Tandai Ragu-ragu";
  $("flagBtn").classList.toggle("btn--warn", isFlagged);
  $("flagBtn").classList.toggle("btn--ghost", !isFlagged);

  animateQuestionCard();
  updateExamProgress();
  $("examBody").scrollTop = 0;
}

/** Memicu animasi masuk halus pada kartu soal setiap kali berpindah soal. */
function animateQuestionCard() {
  const card = document.querySelector("#examShell .question-card");
  if (!card) return;
  card.classList.remove("q-enter");
  void card.offsetWidth; // memaksa reflow agar animasi dapat diputar ulang
  card.classList.add("q-enter");
}

/** Memperbarui progress bar jumlah soal yang sudah dijawab. */
function updateExamProgress() {
  const total = state.questions.length;
  const answered = state.questions.filter((q) => state.answers[q.id]).length;
  const persen = total ? Math.round((answered / total) * 100) : 0;

  const countEl = $("examProgressCount");
  const totalEl = $("examProgressTotal");
  const fillEl = $("examProgressFill");
  if (countEl) countEl.textContent = answered;
  if (totalEl) totalEl.textContent = total;
  if (fillEl) fillEl.style.width = `${persen}%`;
}

/** Menampilkan gambar soal (opsional) beserta keterangannya di atas teks soal. */
function renderQuestionMedia(question) {
  const media = $("examQuestionMedia");
  const img = $("examQuestionImage");
  const caption = $("examQuestionCaption");
  if (!media || !img || !caption) return;

  const gambar = question ? question.gambar : "";
  if (gambar) {
    media.hidden = false;
    img.src = gambar;
    img.alt = question.gambarKet || "Gambar soal";
    img.onclick = () => openLightbox(gambar);
    if (question.gambarKet) {
      caption.textContent = question.gambarKet;
      caption.hidden = false;
    } else {
      caption.textContent = "";
      caption.hidden = true;
    }
  } else {
    media.hidden = true;
    img.removeAttribute("src");
    img.onclick = null;
    caption.textContent = "";
    caption.hidden = true;
  }
}

/* =========================================================
   LIGHTBOX GAMBAR SOAL (tap untuk perbesar)
   ========================================================= */

function openLightbox(src) {
  const lightbox = $("lightbox");
  const img = $("lightboxImg");
  if (!lightbox || !img || !src) return;
  img.src = src;
  lightbox.hidden = false;
  requestAnimationFrame(() => lightbox.classList.add("lightbox--show"));
  document.body.style.overflow = "hidden";
}

function closeLightbox() {
  const lightbox = $("lightbox");
  if (!lightbox || lightbox.hidden) return;
  lightbox.classList.remove("lightbox--show");
  window.setTimeout(() => {
    lightbox.hidden = true;
    $("lightboxImg").removeAttribute("src");
  }, 200);
  document.body.style.overflow = state.activeExam ? "hidden" : "";
}

function bindLightbox() {
  const lightbox = $("lightbox");
  if (!lightbox) return;
  lightbox.querySelectorAll("[data-lightbox-close]").forEach((el) => {
    el.addEventListener("click", closeLightbox);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeLightbox();
  });
}

function selectAnswer(key) {
  const question = state.questions[state.currentIndex];
  if (!question) return;
  state.answers[question.id] = key;
  saveProgress();
  renderQuestion();
  renderNumGrid();
}

function goToQuestion(index) {
  if (index < 0 || index >= state.questions.length) return;
  state.currentIndex = index;
  saveProgress();
  renderQuestion();
  renderNumGrid();
}

function toggleFlag() {
  const question = state.questions[state.currentIndex];
  if (!question) return;
  state.flagged[question.id] = !state.flagged[question.id];
  saveProgress();
  renderQuestion();
  renderNumGrid();
}

function renderNumGrid() {
  const grid = $("numGrid");
  const answeredCount = state.questions.filter((q) => state.answers[q.id]).length;

  grid.innerHTML = state.questions
    .map((q, index) => {
      const classes = ["num"];
      if (state.answers[q.id]) classes.push("is-answered");
      if (index === state.currentIndex) classes.push("is-current");
      if (state.flagged[q.id]) classes.push("is-flagged");
      return `<button type="button" class="${classes.join(" ")}" data-num="${index}">${index + 1}</button>`;
    })
    .join("");

  grid.querySelectorAll("[data-num]").forEach((btn) => {
    btn.addEventListener("click", () => {
      goToQuestion(Number(btn.dataset.num));
      closeNavPanel();
    });
  });

  $("navSummary").textContent = `${answeredCount} terjawab dari ${state.questions.length} soal`;
}

function openNavPanel() {
  const panel = $("navPanel");
  panel.hidden = false;
  requestAnimationFrame(() => panel.classList.add("nav-panel--show"));
}

function closeNavPanel() {
  const panel = $("navPanel");
  if (!panel || panel.hidden) return;
  panel.classList.remove("nav-panel--show");
  window.setTimeout(() => {
    panel.hidden = true;
  }, 260);
}

/* =========================================================
   TIMER
   ========================================================= */

function remainingSeconds() {
  if (!state.activeExam || !state.startedAt) return 0;
  const total = (Number(state.activeExam.durasi) || 0) * 60;
  const elapsed = Math.floor((Date.now() - state.startedAt) / 1000);
  return Math.max(0, total - elapsed);
}

function startTimer() {
  stopTimer();
  updateTimerDisplay();
  state.timerId = window.setInterval(updateTimerDisplay, 1000);
}

function stopTimer() {
  if (state.timerId) {
    window.clearInterval(state.timerId);
    state.timerId = null;
  }
}

function updateTimerDisplay() {
  const sisa = remainingSeconds();
  $("examTimerText").textContent = formatDuration(sisa);

  const timer = $("examTimer");
  timer.classList.toggle("is-warning", sisa <= 300 && sisa > 60);
  timer.classList.toggle("is-danger", sisa <= 60);

  if (sisa <= 0 && state.activeExam && !state.submitted) {
    showToast("Waktu habis! Ujian dikumpulkan otomatis.", "warn", 4000);
    finishExam(true);
  }
}

/* =========================================================
   ANTI PINDAH TAB
   ========================================================= */

function handleVisibilityChange() {
  if (document.hidden && state.activeExam && !state.submitted) {
    state.violations += 1;
    saveProgress();
    showWarningModal();
  }
}

function showWarningModal() {
  const modal = $("warningModal");
  const msg = $("warningMessage");
  msg.textContent =
    `Anda terdeteksi berpindah dari halaman ujian. Aktivitas ini dicatat oleh sistem.\n\n` +
    `Total peringatan: ${state.violations} kali.`;
  modal.hidden = false;
  requestAnimationFrame(() => modal.classList.add("modal--show"));
  if (navigator.vibrate) navigator.vibrate(200);
}

function closeWarningModal() {
  const modal = $("warningModal");
  modal.classList.remove("modal--show");
  window.setTimeout(() => {
    modal.hidden = true;
  }, 200);
}

/* =========================================================
   MENYELESAIKAN UJIAN & MENGHITUNG NILAI
   ========================================================= */

async function finishExam(autoSubmit = false) {
  if (!state.activeExam || state.submitted) return;

  const belumDijawab = state.questions.filter((q) => !state.answers[q.id]).length;

  if (!autoSubmit) {
    const ok = await confirmDialog({
      title: "Selesai Ujian?",
      message: belumDijawab
        ? `Masih ada ${belumDijawab} soal yang belum dijawab. Yakin ingin mengumpulkan jawaban sekarang?`
        : "Semua soal sudah dijawab. Kumpulkan jawaban dan lihat nilai Anda?",
      confirmText: "Ya, Kumpulkan",
      cancelText: "Periksa Lagi",
      danger: belumDijawab > 0
    });
    if (!ok) return;
  }

  state.submitted = true;
  stopTimer();

  const hasil = hitungNilai();
  const exam = state.activeExam;

  try {
    const ref = await addDoc(collection(db, "results"), {
      examId: exam.id,
      examJudul: exam.judul,
      mapel: exam.mapel,
      kelas: exam.kelas,
      kelasNama: state.profile.kelas || "",
      uid: state.profile.uid,
      nama: state.profile.nama || state.profile.email || "Siswa",
      jawaban: state.answers,
      jumlahSoal: state.questions.length,
      benar: hasil.benar,
      salah: hasil.salah,
      kosong: hasil.kosong,
      nilai: hasil.nilai,
      pelanggaran: state.violations,
      waktuMulai: new Date(state.startedAt),
      waktuSelesai: serverTimestamp(),
      createdAt: serverTimestamp()
    });

    const resultObject = {
      id: ref.id,
      examId: exam.id,
      examJudul: exam.judul,
      mapel: exam.mapel,
      kelas: exam.kelas,
      kelasNama: state.profile.kelas || "",
      uid: state.profile.uid,
      nama: state.profile.nama || "Siswa",
      jawaban: state.answers,
      jumlahSoal: state.questions.length,
      benar: hasil.benar,
      salah: hasil.salah,
      kosong: hasil.kosong,
      nilai: hasil.nilai,
      pelanggaran: state.violations,
      createdAt: new Date()
    };

    const questionsSnapshot = state.questions;
    clearProgress(exam.id);
    state.results.unshift(resultObject);
    endExamShell();
    renderExams();
    showResult(resultObject, questionsSnapshot);

    showToast(
      autoSubmit ? "Waktu habis. Jawaban berhasil dikumpulkan." : "Ujian selesai. Nilai tersimpan.",
      autoSubmit ? "warn" : "success",
      3600
    );
  } catch (error) {
    state.submitted = false;
    startTimer();
    showToast(
      "Gagal menyimpan hasil: " + friendlyError(error) + " Jawaban Anda masih tersimpan di perangkat, coba kumpulkan lagi.",
      "error",
      6000
    );
    saveProgress();
  }
}

function hitungNilai() {
  let benar = 0;
  let salah = 0;
  let kosong = 0;

  state.questions.forEach((question) => {
    const jawaban = state.answers[question.id];
    if (!jawaban) {
      kosong += 1;
    } else if (jawaban === question.kunci) {
      benar += 1;
    } else {
      salah += 1;
    }
  });

  const total = state.questions.length || 1;
  const nilai = Math.round((benar / total) * 100);
  return { benar, salah, kosong, nilai };
}

/* =========================================================
   MENAMPILKAN HASIL & PEMBAHASAN
   ========================================================= */

/**
 * Menampilkan halaman hasil.
 * @param {object} result data hasil dari Firestore
 * @param {Array|null} questionsSnapshot daftar soal (sudah termasuk kunci) untuk pembahasan
 */
function showResult(result, questionsSnapshot = null) {
  const nilai = Number(result.nilai) || 0;

  $("resultNilai").textContent = nilai;
  $("resultJudul").textContent = result.examJudul || "Nilai Ujian";
  $("resultBenar").textContent = result.benar;
  $("resultSalah").textContent = result.salah;
  $("resultKosong").textContent = result.kosong;
  $("resultTotal").textContent = result.jumlahSoal;
  $("resultMapel").textContent = result.mapel || "-";
  $("resultWaktu").textContent = formatDateTime(result.createdAt);
  $("resultPelanggaran").textContent = `${result.pelanggaran || 0} kali`;

  // Score card hidup: warna & pesan apresiasi menyesuaikan rentang nilai.
  const feedback = scoreFeedback(nilai);
  const hero = document.querySelector(".score-hero");
  if (hero) {
    hero.classList.remove("score-hero--great", "score-hero--good", "score-hero--fair", "score-hero--low");
    hero.classList.add(feedback.cls);
  }
  const msgEl = $("resultMsg");
  if (msgEl) msgEl.textContent = feedback.msg;

  renderReview(result, questionsSnapshot);
  switchView("result");
}

async function viewResult(result) {
  // Ambil daftar soal ujian untuk menampilkan kunci jawaban pada pembahasan.
  let questions = null;
  try {
    const snap = await getDoc(doc(db, "exams", result.examId));
    if (snap.exists()) {
      questions = snap.data().questions || null;
    }
  } catch (error) {
    console.warn("Tidak dapat memuat soal untuk pembahasan:", error.message);
  }
  showResult(result, questions);
}

function renderReview(result, questions) {
  const container = $("resultReview");
  const jawaban = result.jawaban || {};

  if (!Array.isArray(questions) || !questions.length) {
    container.innerHTML = `<div class="empty">Detail pembahasan tidak tersedia untuk ujian ini.</div>`;
    return;
  }

  container.innerHTML = questions
    .map((q, index) => {
      const dipilih = jawaban[q.id] || null;
      const isBenar = dipilih === q.kunci;
      const statusBadge = !dipilih
        ? `<span class="badge badge--amber">Tidak dijawab</span>`
        : isBenar
        ? `<span class="badge badge--emerald">Benar</span>`
        : `<span class="badge badge--red">Salah</span>`;

      const mediaHtml = q.gambar
        ? `<div class="review-item__media">
            <img class="question-media__img js-review-img" data-src="${q.gambar}" alt="${escapeHtml(q.gambarKet || "Gambar soal")}" />
            ${q.gambarKet ? `<div class="question-media__caption">${escapeHtml(q.gambarKet)}</div>` : ""}
          </div>`
        : "";

      return `
        <div class="review-item">
          <div class="review-item__head">
            <strong>Soal ${index + 1}</strong>
            ${statusBadge}
          </div>
          ${mediaHtml}
          <p>${escapeHtml(q.pertanyaan)}</p>
          <div class="mt-8">
            ${OPTION_KEYS.map((key) => {
              const isKunci = q.kunci === key;
              const isPilih = dipilih === key;
              const tags = [isKunci ? "Kunci Jawaban" : "", isPilih ? "Jawaban Anda" : ""]
                .filter(Boolean)
                .join(" • ");
              const cls = isKunci ? "key-chip--correct" : "";
              return `<div class="opt-row mb-8">
                <span class="key-chip ${cls}">${key}</span>
                <span class="grow">${escapeHtml(q["opsi" + key] || "-")}${tags ? ` <small class="muted">(${tags})</small>` : ""}</span>
              </div>`;
            }).join("")}
          </div>
        </div>`;
    })
    .join("");

  // Muat gambar dari data-src (Base64) lalu aktifkan tap untuk perbesar.
  container.querySelectorAll(".js-review-img").forEach((img) => {
    img.src = img.dataset.src;
    img.addEventListener("click", () => openLightbox(img.dataset.src));
  });
}

/* =========================================================
   EVENT BINDING
   ========================================================= */

function bindExamControls() {
  $("prevBtn").addEventListener("click", () => goToQuestion(state.currentIndex - 1));
  $("nextBtn").addEventListener("click", () => goToQuestion(state.currentIndex + 1));
  $("flagBtn").addEventListener("click", toggleFlag);
  $("openNavBtn").addEventListener("click", openNavPanel);
  $("finishBtn").addEventListener("click", () => finishExam(false));
  $("finishFromNavBtn").addEventListener("click", () => finishExam(false));
  $("warningOk").addEventListener("click", closeWarningModal);

  bindLightbox();

  $("navPanel").querySelectorAll("[data-close-nav]").forEach((el) => {
    el.addEventListener("click", closeNavPanel);
  });

  document.addEventListener("visibilitychange", handleVisibilityChange);

  window.addEventListener("beforeunload", (event) => {
    if (state.activeExam && !state.submitted) {
      saveProgress();
      event.preventDefault();
      event.returnValue = "";
      return "";
    }
    return undefined;
  });

  // Simpan progres saat halaman disembunyikan/ditutup.
  window.addEventListener("pagehide", saveProgress);
}

/* =========================================================
   MULAI APLIKASI
   ========================================================= */

async function init() {
  try {
    state.profile = await protectPage("siswa");
  } catch (error) {
    return; // penanganan sudah dilakukan protectPage.
  }

  bindNavigation();
  bindExamControls();

  $("logoutBtn").addEventListener("click", async () => {
    const ok = await confirmDialog({
      title: "Keluar",
      message: "Yakin ingin keluar dari aplikasi?",
      confirmText: "Keluar"
    });
    if (ok) logout();
  });

  $("refreshExamsBtn").addEventListener("click", async () => {
    showToast("Menyegarkan daftar ujian...", "info", 1400);
    await Promise.all([loadExams(), loadResults()]);
  });

  await loadSettings();
  renderProfile();
  await Promise.all([loadExams(), loadResults()]);

  showToast(`Selamat datang, ${state.profile.nama || "Siswa"}!`, "success", 2200);
}

init();
