/* =========================================================
   js/guru.js
   Logika Dashboard Guru / Admin:
   - Pengaturan Sekolah (nama sekolah, tahun ajaran, semester)
   - Manajemen Kelas (tingkat 7, 8, 9)
   - Bank Soal (pilihan ganda A-D + kunci jawaban)
   - Pembuatan Paket Ujian
   - Manajemen Akun Siswa
   - Rekap Hasil Ujian + Export CSV
   ========================================================= */

import { db, firebaseConfig } from "./firebase-config.js";
import {
  protectPage,
  logout,
  showToast,
  escapeHtml,
  formatDateTime,
  confirmDialog,
  setButtonLoading
} from "./auth.js";
import {
  initializeApp as initializeSecondaryApp,
  deleteApp
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth as getSecondaryAuth,
  createUserWithEmailAndPassword as createUserOnSecondaryApp,
  signOut as signOutSecondaryApp
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  collection,
  doc,
  addDoc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  getDocs,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

/* ---------------- State aplikasi ---------------- */
const state = {
  profile: null,
  settings: {},
  classes: [],
  questions: [],
  exams: [],
  students: [],
  results: [],
  editingQuestionId: null,
  editingClassId: null,
  editingExamId: null,
  editingStudentId: null,
  questionGambar: ""
};

/** Pintasan getElementById. */
const $ = (id) => document.getElementById(id);

const OPTION_KEYS = ["A", "B", "C", "D"];

/* Batas kompresi gambar soal (agar hemat kuota Firestore Spark tanpa Cloud Storage). */
const ALLOWED_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];
const IMAGE_MAX_WIDTH = 800;
const IMAGE_TARGET_BYTES = 250 * 1024; // 250 KB
const EXAM_SNAPSHOT_MAX_BYTES = 900 * 1024; // batas aman di bawah limit dokumen Firestore 1 MB

/* =========================================================
   UTILITAS
   ========================================================= */

/** Mengurutkan tingkat kelas secara numerik (7, 8, 9). */
function sortClasses(list) {
  return list.slice().sort((a, b) => {
    const t = Number(a.tingkat) - Number(b.tingkat);
    if (t !== 0) return t;
    return String(a.nama || "").localeCompare(String(b.nama || ""), "id");
  });
}

/** Mengambi milidetik dari Firestore Timestamp untuk pengurutan. */
function toMillis(value) {
  if (!value) return 0;
  if (typeof value.toMillis === "function") return value.toMillis();
  if (typeof value.toDate === "function") return value.toDate().getTime();
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? 0 : d.getTime();
}

/** Mengubah nilai jadi aman untuk sel CSV. */
function csvCell(value) {
  const text = value === null || value === undefined ? "" : String(value);
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

/** Mengunduh konten teks sebagai file. */
function downloadFile(filename, content, mime = "text/csv;charset=utf-8") {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

/** Mengacak urutan array (Fisher-Yates) tanpa mengubah array asal. */
function shuffleArray(input) {
  const arr = input.slice();
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/** Menampilkan pesan error Firebase yang ramah. */
function firestoreMessage(error) {
  if (!error) return "Terjadi kesalahan tidak diketahui.";
  if (error.code === "permission-denied") {
    return "Akses ditolak oleh aturan Firestore. Periksa firestore.rules.";
  }
  if (error.code === "unavailable") {
    return "Koneksi ke server gagal. Periksa jaringan internet Anda.";
  }
  if (error.code === "auth/email-already-in-use") {
    return "Email tersebut sudah terdaftar.";
  }
  if (error.code === "auth/weak-password") {
    return "Password terlalu lemah (minimal 6 karakter).";
  }
  if (error.code === "auth/invalid-email") {
    return "Format email tidak valid.";
  }
  return error.message || "Terjadi kesalahan.";
}

/* =========================================================
   KOMPRESI GAMBAR SOAL (HTML5 Canvas -> Base64 Firestore)
   ========================================================= */

/** Menghitung perkiraan ukuran byte dari sebuah data URL Base64. */
function dataUrlBytes(dataUrl) {
  if (!dataUrl) return 0;
  const base64 = String(dataUrl).split(",")[1] || "";
  return Math.ceil((base64.length * 3) / 4);
}

/** Memuat file gambar menjadi elemen Image untuk digambar ke Canvas. */
function loadImageElement(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Gambar tidak dapat dibaca."));
    };
    img.src = url;
  });
}

/**
 * Mengompres & me-resize gambar di sisi klien memakai Canvas.
 * Lebar maksimal 800px, format JPEG kualitas 0.72, lalu diturunkan
 * bertahap sampai ukuran Base64 <= 250 KB.
 * @param {File} file file gambar dari input
 * @returns {Promise<string>} data URL Base64 hasil kompresi
 */
async function compressImage(file) {
  if (!file || !ALLOWED_IMAGE_TYPES.includes(file.type)) {
    throw new Error("Format gambar harus JPG, PNG, atau WebP.");
  }

  const img = await loadImageElement(file);
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Perangkat tidak mendukung pemrosesan gambar.");

  let quality = 0.72;
  let maxWidth = IMAGE_MAX_WIDTH;
  let dataUrl = "";

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const scale = Math.min(1, maxWidth / img.width);
    const width = Math.max(1, Math.round(img.width * scale));
    const height = Math.max(1, Math.round(img.height * scale));

    canvas.width = width;
    canvas.height = height;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);

    dataUrl = canvas.toDataURL("image/jpeg", quality);
    if (dataUrlBytes(dataUrl) <= IMAGE_TARGET_BYTES) break;

    if (quality > 0.42) {
      quality = Math.max(0.42, quality - 0.1);
    } else {
      maxWidth = Math.max(320, Math.round(maxWidth * 0.8));
    }
  }

  return dataUrl;
}

/** Memperbarui panel pratinjau gambar soal (preview, ukuran, hint). */
function renderQuestionImageUI() {
  const panel = $("qGambarPanel");
  const img = $("qGambarPreview");
  const sizeEl = $("qGambarSize");
  const hint = $("qGambarHint");
  if (!panel) return;

  if (state.questionGambar) {
    panel.hidden = false;
    img.src = state.questionGambar;
    sizeEl.textContent = `${(dataUrlBytes(state.questionGambar) / 1024).toFixed(1)} KB`;
    hint.textContent = "Gambar siap disimpan. Gunakan \"Hapus Gambar\" untuk mengganti.";
  } else {
    panel.hidden = true;
    img.removeAttribute("src");
    sizeEl.textContent = "";
    hint.textContent = "Format JPG/PNG/WebP. Gambar otomatis dikompres (maks lebar 800px).";
  }
}

/** Menangani pemilihan file gambar: validasi, kompresi, lalu tampilkan pratinjau. */
async function handleQuestionImageSelect(event) {
  const input = event.target;
  const file = input.files && input.files[0];
  if (!file) return;

  if (!ALLOWED_IMAGE_TYPES.includes(file.type)) {
    showToast("Format gambar harus JPG, PNG, atau WebP.", "error", 4000);
    input.value = "";
    return;
  }
  if (file.size > 8 * 1024 * 1024) {
    showToast("Ukuran file terlalu besar (maksimal 8 MB).", "warn", 4200);
    input.value = "";
    return;
  }

  const hint = $("qGambarHint");
  if (hint) hint.textContent = "Mengompres gambar...";

  try {
    const dataUrl = await compressImage(file);
    state.questionGambar = dataUrl;
    renderQuestionImageUI();
    showToast(`Gambar siap digunakan (${(dataUrlBytes(dataUrl) / 1024).toFixed(1)} KB).`, "success", 2600);
  } catch (error) {
    state.questionGambar = "";
    input.value = "";
    renderQuestionImageUI();
    showToast(error.message || "Gambar gagal diproses.", "error", 4200);
  }
}

/* =========================================================
   MODAL DETAIL DATA (dipakai seluruh menu Guru/Admin)
   ========================================================= */

/** Membuat satu baris "label : nilai" untuk modal detail. */
function detailRow(label, value) {
  const text =
    value === null || value === undefined || value === "" ? "-" : String(value);
  return `<div class="detail-row">
    <span class="detail-key">${escapeHtml(label)}</span>
    <span class="detail-val">${escapeHtml(text)}</span>
  </div>`;
}

/** Membuat blok konten HTML kustom (opsi jawaban, pertanyaan, dsb.). */
function detailBlock(title, innerHtml) {
  return `<div class="detail-block">
    <div class="detail-block__title">${escapeHtml(title)}</div>
    ${innerHtml}
  </div>`;
}

/**
 * Membuka modal detail generik.
 * @param {{ eyebrow?:string, title:string, bodyHtml:string }} options
 */
function openDetailModal({ eyebrow, title, bodyHtml }) {
  const modal = $("detailModal");
  if (!modal) return;
  $("detailEyebrow").textContent = eyebrow || "Detail Data";
  $("detailTitle").textContent = title || "Detail";
  const body = $("detailBody");
  body.innerHTML = bodyHtml;
  body.scrollTop = 0;
  modal.hidden = false;
  requestAnimationFrame(() => modal.classList.add("modal--show"));
}

/** Menutup modal detail dengan animasi. */
function closeDetailModal() {
  const modal = $("detailModal");
  if (!modal || modal.hidden) return;
  modal.classList.remove("modal--show");
  window.setTimeout(() => {
    modal.hidden = true;
    $("detailBody").innerHTML = "";
  }, 200);
}

/** Mengikat tombol tutup + tombol Esc untuk modal detail. */
function bindDetailModal() {
  const modal = $("detailModal");
  if (!modal) return;
  modal.querySelectorAll("[data-detail-close]").forEach((el) => {
    el.addEventListener("click", closeDetailModal);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeDetailModal();
  });
}

/* =========================================================
   NAVIGASI & INISIALISASI
   ========================================================= */

function switchView(viewName) {
  document.querySelectorAll(".view").forEach((section) => {
    section.hidden = section.id !== `view-${viewName}`;
  });
  document.querySelectorAll(".nav-item[data-view]").forEach((btn) => {
    btn.classList.toggle("is-active", btn.dataset.view === viewName);
  });
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function bindNavigation() {
  document.querySelectorAll(".nav-item[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
  });
}

function renderTopbar() {
  const profile = state.profile || {};
  const initial = String(profile.nama || profile.email || "G").trim().charAt(0).toUpperCase();
  $("userAvatar").textContent = initial;
  $("topbarSchool").textContent = state.settings.namaSekolah || "Dashboard Guru / Admin";
  const periode = [state.settings.semester, state.settings.tahunAjaran].filter(Boolean).join(" • ");
  $("topbarPeriode").textContent = periode || "Lengkapi pengaturan sekolah";
}

function updateStatTiles() {
  $("statKelas").textContent = state.classes.length;
  $("statSoal").textContent = state.questions.length;
  $("statUjian").textContent = state.exams.length;
  $("statSiswa").textContent = state.students.length;
}

/* =========================================================
   1) PENGATURAN SEKOLAH
   ========================================================= */

function bindSettings() {
  $("settingsForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = $("settingsSubmit");

    const payload = {
      namaSekolah: $("setNamaSekolah").value.trim(),
      tahunAjaran: $("setTahunAjaran").value.trim(),
      semester: $("setSemester").value,
      kepalaSekolah: $("setKepalaSekolah").value.trim(),
      updatedAt: serverTimestamp(),
      updatedBy: state.profile ? state.profile.uid : null
    };

    if (!payload.namaSekolah) {
      showToast("Nama sekolah wajib diisi.", "warn");
      return;
    }

    setButtonLoading(button, true, "Menyimpan...");
    try {
      await setDoc(doc(db, "settings", "school"), payload, { merge: true });
      state.settings = { ...state.settings, ...payload };
      renderTopbar();
      showToast("Pengaturan sekolah berhasil disimpan.", "success");
    } catch (error) {
      showToast(firestoreMessage(error), "error", 4200);
    } finally {
      setButtonLoading(button, false);
    }
  });
}

async function loadSettings() {
  try {
    const snap = await getDoc(doc(db, "settings", "school"));
    state.settings = snap.exists() ? snap.data() : {};
  } catch (error) {
    state.settings = {};
    showToast("Gagal memuat pengaturan: " + firestoreMessage(error), "error", 4200);
  }

  $("setNamaSekolah").value = state.settings.namaSekolah || "";
  $("setTahunAjaran").value = state.settings.tahunAjaran || "";
  $("setSemester").value = state.settings.semester || "Ganjil";
  $("setKepalaSekolah").value = state.settings.kepalaSekolah || "";
  renderTopbar();
}

/* =========================================================
   2) MANAJEMEN KELAS
   ========================================================= */

function bindClasses() {
  $("classForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = $("classSubmit");
    const tingkat = $("classTingkat").value;
    const nama = $("className").value.trim();

    if (!nama) {
      showToast("Nama kelas wajib diisi.", "warn");
      return;
    }
    const duplikat = state.classes.some(
      (c) => c.nama.toLowerCase() === nama.toLowerCase() && c.id !== state.editingClassId
    );
    if (duplikat) {
      showToast("Nama kelas sudah ada.", "warn");
      return;
    }

    setButtonLoading(button, true, "Menyimpan...");
    try {
      if (state.editingClassId) {
        await updateDoc(doc(db, "classes", state.editingClassId), { nama, tingkat });
        state.classes = sortClasses(
          state.classes.map((c) =>
            c.id === state.editingClassId ? { ...c, nama, tingkat } : c
          )
        );
        showToast("Kelas berhasil diperbarui.", "success");
      } else {
        const ref = await addDoc(collection(db, "classes"), {
          nama,
          tingkat,
          createdAt: serverTimestamp()
        });
        state.classes = sortClasses([...state.classes, { id: ref.id, nama, tingkat }]);
        showToast("Kelas berhasil ditambahkan.", "success");
      }
      resetClassForm();
      renderClasses();
      populateClassSelectors();
      updateStatTiles();
    } catch (error) {
      showToast(firestoreMessage(error), "error", 4200);
    } finally {
      setButtonLoading(button, false);
    }
  });

  $("classReset").addEventListener("click", resetClassForm);
}

/** Mengembalikan form kelas ke mode "tambah". */
function resetClassForm() {
  state.editingClassId = null;
  $("className").value = "";
  $("classTingkat").value = "7";
  $("classFormTitle").textContent = "Tambah Kelas";
  $("classSubmit").textContent = "Tambah Kelas";
}

/** Mengisi form kelas dengan data yang akan diedit. */
function startEditClass(classId) {
  const kelas = state.classes.find((c) => c.id === classId);
  if (!kelas) return;
  state.editingClassId = classId;
  $("classTingkat").value = kelas.tingkat || "7";
  $("className").value = kelas.nama || "";
  $("classFormTitle").textContent = "Edit Kelas";
  $("classSubmit").textContent = "Perbarui Kelas";
  switchView("kelas");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

/** Menampilkan modal detail kelas. */
function openClassDetail(classId) {
  const kelas = state.classes.find((c) => c.id === classId);
  if (!kelas) return;
  const anggota = state.students.filter((s) => String(s.kelas) === String(kelas.nama)).length;
  openDetailModal({
    eyebrow: "Manajemen Kelas",
    title: `Kelas ${kelas.nama}`,
    bodyHtml: [
      detailRow("Nama Kelas", kelas.nama),
      detailRow("Tingkat", `Kelas ${kelas.tingkat}`),
      detailRow("Jumlah Siswa", `${anggota} siswa`),
      detailRow("ID Dokumen", kelas.id),
      detailRow("Dibuat", kelas.createdAt ? formatDateTime(kelas.createdAt) : "-")
    ].join("")
  });
}

async function loadClasses() {
  try {
    const snap = await getDocs(collection(db, "classes"));
    state.classes = sortClasses(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
  } catch (error) {
    state.classes = [];
    showToast("Gagal memuat kelas: " + firestoreMessage(error), "error", 4200);
  }
  renderClasses();
  populateClassSelectors();
  updateStatTiles();
}

function renderClasses() {
  const container = $("classList");
  if (!state.classes.length) {
    container.innerHTML = `<div class="empty">Belum ada kelas. Tambahkan kelas seperti "7A" atau "8B".</div>`;
    return;
  }

  container.innerHTML = state.classes
    .map(
      (kelas) => `
      <div class="list-item">
        <div class="list-item__top">
          <div>
            <div class="list-item__title">${escapeHtml(kelas.nama)}</div>
            <div class="list-item__meta"><span>Tingkat ${escapeHtml(kelas.tingkat)}</span></div>
          </div>
          <span class="badge badge--blue">Kelas ${escapeHtml(kelas.tingkat)}</span>
        </div>
        <div class="list-item__actions">
          <button type="button" class="btn btn--ghost btn--sm" data-detail-class="${escapeHtml(kelas.id)}">Detail</button>
          <button type="button" class="btn btn--ghost btn--sm" data-edit-class="${escapeHtml(kelas.id)}">Edit</button>
          <button type="button" class="btn btn--danger btn--sm" data-delete-class="${escapeHtml(kelas.id)}">Hapus</button>
        </div>
      </div>`
    )
    .join("");

  container.querySelectorAll("[data-detail-class]").forEach((btn) => {
    btn.addEventListener("click", () => openClassDetail(btn.dataset.detailClass));
  });
  container.querySelectorAll("[data-edit-class]").forEach((btn) => {
    btn.addEventListener("click", () => startEditClass(btn.dataset.editClass));
  });
  container.querySelectorAll("[data-delete-class]").forEach((btn) => {
    btn.addEventListener("click", () => deleteClass(btn.dataset.deleteClass));
  });
}

async function deleteClass(classId) {
  const kelas = state.classes.find((c) => c.id === classId);
  if (!kelas) return;

  const ok = await confirmDialog({
    title: "Hapus Kelas",
    message: `Hapus kelas "${kelas.nama}"? Siswa pada kelas ini tidak akan terhapus, namun kelasnya hilang dari daftar.`,
    confirmText: "Hapus Kelas",
    danger: true
  });
  if (!ok) return;

  try {
    await deleteDoc(doc(db, "classes", classId));
    state.classes = state.classes.filter((c) => c.id !== classId);
    renderClasses();
    populateClassSelectors();
    updateStatTiles();
    showToast("Kelas berhasil dihapus.", "success");
  } catch (error) {
    showToast(firestoreMessage(error), "error", 4200);
  }
}

/* =========================================================
   3) BANK SOAL
   ========================================================= */

function bindQuestions() {
  $("questionForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = $("questionSubmit");

    const payload = {
      kelas: $("qKelas").value,
      mapel: $("qMapel").value.trim(),
      pertanyaan: $("qPertanyaan").value.trim(),
      opsiA: $("qOpsiA").value.trim(),
      opsiB: $("qOpsiB").value.trim(),
      opsiC: $("qOpsiC").value.trim(),
      opsiD: $("qOpsiD").value.trim(),
      kunci: $("qKunci").value,
      gambar: state.questionGambar || "",
      gambarKet: $("qGambarKet").value.trim(),
      updatedAt: serverTimestamp()
    };

    if (!payload.mapel) return showToast("Mata pelajaran wajib diisi.", "warn");
    if (!payload.pertanyaan) return showToast("Pertanyaan wajib diisi.", "warn");
    if (!payload.opsiA || !payload.opsiB || !payload.opsiC || !payload.opsiD) {
      return showToast("Semua opsi A-D wajib diisi.", "warn");
    }

    setButtonLoading(button, true, "Menyimpan...");
    try {
      if (state.editingQuestionId) {
        await updateDoc(doc(db, "questions", state.editingQuestionId), payload);
        showToast("Soal berhasil diperbarui.", "success");
      } else {
        payload.createdAt = serverTimestamp();
        payload.createdBy = state.profile ? state.profile.uid : null;
        await addDoc(collection(db, "questions"), payload);
        showToast("Soal berhasil ditambahkan.", "success");
      }
      resetQuestionForm();
      await loadQuestions();
    } catch (error) {
      showToast(firestoreMessage(error), "error", 4200);
    } finally {
      setButtonLoading(button, false);
    }
  });

  $("questionReset").addEventListener("click", resetQuestionForm);
  $("qGambar").addEventListener("change", handleQuestionImageSelect);
  $("qGambarRemove").addEventListener("click", () => {
    state.questionGambar = "";
    $("qGambar").value = "";
    renderQuestionImageUI();
    showToast("Gambar soal dihapus.", "info", 1800);
  });
  $("filterKelasSoal").addEventListener("change", renderQuestions);
  $("filterMapelSoal").addEventListener("change", renderQuestions);
}

function resetQuestionForm() {
  state.editingQuestionId = null;
  state.questionGambar = "";
  $("questionId").value = "";
  $("qPertanyaan").value = "";
  $("qOpsiA").value = "";
  $("qOpsiB").value = "";
  $("qOpsiC").value = "";
  $("qOpsiD").value = "";
  $("qKunci").value = "A";
  $("qGambar").value = "";
  $("qGambarKet").value = "";
  $("questionFormTitle").textContent = "Tambah Soal Baru";
  $("questionSubmit").textContent = "Simpan Soal";
  renderQuestionImageUI();
}

function startEditQuestion(questionId) {
  const soal = state.questions.find((q) => q.id === questionId);
  if (!soal) return;

  state.editingQuestionId = questionId;
  state.questionGambar = soal.gambar || "";
  $("questionId").value = questionId;
  $("qKelas").value = soal.kelas || "7";
  $("qMapel").value = soal.mapel || "";
  $("qPertanyaan").value = soal.pertanyaan || "";
  $("qOpsiA").value = soal.opsiA || "";
  $("qOpsiB").value = soal.opsiB || "";
  $("qOpsiC").value = soal.opsiC || "";
  $("qOpsiD").value = soal.opsiD || "";
  $("qKunci").value = soal.kunci || "A";
  $("qGambar").value = "";
  $("qGambarKet").value = soal.gambarKet || "";
  $("questionFormTitle").textContent = "Edit Soal";
  $("questionSubmit").textContent = "Perbarui Soal";
  renderQuestionImageUI();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

/** Menampilkan modal detail soal: pertanyaan utuh + opsi A-D + kunci hijau. */
function openQuestionDetail(questionId) {
  const soal = state.questions.find((q) => q.id === questionId);
  if (!soal) return;

  const opsiHtml = OPTION_KEYS.map((key) => {
    const isCorrect = soal.kunci === key;
    return `<div class="detail-option ${isCorrect ? "detail-option--correct" : ""}">
      <span class="key-chip ${isCorrect ? "key-chip--correct" : ""}">${key}</span>
      <span class="grow">${escapeHtml(soal["opsi" + key] || "-")}${isCorrect ? " <strong>(Kunci Jawaban)</strong>" : ""}</span>
    </div>`;
  }).join("");

  openDetailModal({
    eyebrow: "Bank Soal",
    title: `Soal Kelas ${soal.kelas} • ${soal.mapel}`,
    bodyHtml: [
      detailRow("Mata Pelajaran", soal.mapel),
      detailRow("Kelas / Tingkat", `Kelas ${soal.kelas}`),
      detailRow("Kunci Jawaban", soal.kunci),
      detailRow("Ada Gambar", soal.gambar ? "Ya" : "Tidak"),
      detailRow("Dibuat", soal.createdAt ? formatDateTime(soal.createdAt) : "-"),
      soal.updatedAt ? detailRow("Terakhir Diperbarui", formatDateTime(soal.updatedAt)) : "",
      soal.gambar
        ? detailBlock(
            "Gambar Soal",
            `<div class="detail-media">
              <img class="question-media__img" src="${soal.gambar}" alt="${escapeHtml(soal.gambarKet || "Gambar soal")}" />
              ${soal.gambarKet ? `<div class="question-media__caption">${escapeHtml(soal.gambarKet)}</div>` : ""}
            </div>`
          )
        : "",
      detailBlock("Pertanyaan", `<div class="detail-question">${escapeHtml(soal.pertanyaan)}</div>`),
      detailBlock("Pilihan Jawaban (A–D)", opsiHtml)
    ].join("")
  });
}

async function deleteQuestion(questionId) {
  const soal = state.questions.find((q) => q.id === questionId);
  if (!soal) return;

  const ok = await confirmDialog({
    title: "Hapus Soal",
    message: "Yakin ingin menghapus soal ini dari Bank Soal? Tindakan ini tidak dapat dibatalkan.",
    confirmText: "Hapus Soal",
    danger: true
  });
  if (!ok) return;

  try {
    await deleteDoc(doc(db, "questions", questionId));
    state.questions = state.questions.filter((q) => q.id !== questionId);
    if (state.editingQuestionId === questionId) resetQuestionForm();
    renderQuestions();
    refreshMapelOptions();
    updateStatTiles();
    showToast("Soal berhasil dihapus.", "success");
  } catch (error) {
    showToast(firestoreMessage(error), "error", 4200);
  }
}

async function loadQuestions() {
  try {
    const snap = await getDocs(collection(db, "questions"));
    state.questions = snap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
  } catch (error) {
    state.questions = [];
    showToast("Gagal memuat soal: " + firestoreMessage(error), "error", 4200);
  }
  refreshMapelOptions();
  renderQuestions();
  updateExamAvailability();
  updateStatTiles();
}

function uniqueMapel() {
  return Array.from(new Set(state.questions.map((q) => q.mapel).filter(Boolean))).sort((a, b) =>
    a.localeCompare(b, "id")
  );
}

function refreshMapelOptions() {
  const mapelList = uniqueMapel();

  // Datalist untuk input mapel
  $("mapelList").innerHTML = mapelList
    .map((m) => `<option value="${escapeHtml(m)}"></option>`)
    .join("");

  // Dropdown filter mapel (pertahankan pilihan aktif)
  const filter = $("filterMapelSoal");
  const current = filter.value;
  filter.innerHTML =
    `<option value="">Semua Mapel</option>` +
    mapelList.map((m) => `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`).join("");
  filter.value = mapelList.includes(current) ? current : "";
}

function renderQuestions() {
  const kelasFilter = $("filterKelasSoal").value;
  const mapelFilter = $("filterMapelSoal").value;

  const list = state.questions.filter((q) => {
    const okKelas = !kelasFilter || String(q.kelas) === kelasFilter;
    const okMapel = !mapelFilter || q.mapel === mapelFilter;
    return okKelas && okMapel;
  });

  $("questionCount").textContent = `${list.length} soal`;
  const container = $("questionList");

  if (!list.length) {
    container.innerHTML = `<div class="empty">Belum ada soal pada filter ini. Tambahkan soal baru di atas.</div>`;
    updateExamAvailability();
    return;
  }

  container.innerHTML = list
    .map(
      (q, index) => `
      <div class="list-item">
        <div class="list-item__top">
          <div>
            <div class="list-item__title">${index + 1}. ${escapeHtml(q.pertanyaan)}</div>
            <div class="list-item__meta">
              <span class="badge badge--blue">Kelas ${escapeHtml(q.kelas)}</span>
              <span class="badge badge--emerald">${escapeHtml(q.mapel)}</span>
              ${q.gambar ? `<span class="badge badge--amber">Ada Gambar</span>` : ""}
            </div>
          </div>
        </div>
        ${q.gambar ? `<img class="thumb js-qthumb" data-src="${q.gambar}" alt="${escapeHtml(q.gambarKet || "Gambar soal")}" />` : ""}
        <div class="mt-12">
          ${OPTION_KEYS.map((key) => {
            const isCorrect = q.kunci === key;
            return `<div class="opt-row mb-8">
              <span class="key-chip ${isCorrect ? "key-chip--correct" : ""}">${key}</span>
              <span>${escapeHtml(q["opsi" + key])}${isCorrect ? ' <strong>(Kunci)</strong>' : ""}</span>
            </div>`;
          }).join("")}
        </div>
        <div class="list-item__actions">
          <button type="button" class="btn btn--ghost btn--sm" data-detail-question="${escapeHtml(q.id)}">Detail</button>
          <button type="button" class="btn btn--ghost btn--sm" data-edit-question="${escapeHtml(q.id)}">Edit</button>
          <button type="button" class="btn btn--danger btn--sm" data-delete-question="${escapeHtml(q.id)}">Hapus</button>
        </div>
      </div>`
    )
    .join("");

  container.querySelectorAll(".js-qthumb").forEach((img) => {
    img.src = img.dataset.src;
  });
  container.querySelectorAll("[data-detail-question]").forEach((btn) => {
    btn.addEventListener("click", () => openQuestionDetail(btn.dataset.detailQuestion));
  });
  container.querySelectorAll("[data-edit-question]").forEach((btn) => {
    btn.addEventListener("click", () => startEditQuestion(btn.dataset.editQuestion));
  });
  container.querySelectorAll("[data-delete-question]").forEach((btn) => {
    btn.addEventListener("click", () => deleteQuestion(btn.dataset.deleteQuestion));
  });

  updateExamAvailability();
}

/* =========================================================
   4) PEMBUATAN UJIAN
   ========================================================= */

function bindExams() {
  $("examForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = $("examSubmit");
    const isEdit = Boolean(state.editingExamId);

    const judul = $("eJudul").value.trim();
    const kelas = $("eKelas").value;
    const mapel = $("eMapel").value.trim();
    const durasi = Number($("eDurasi").value);
    const jumlahSoal = Number($("eJumlahSoal").value);
    const acak = $("eAcak").checked;

    if (!judul) return showToast("Judul ujian wajib diisi.", "warn");
    if (!mapel) return showToast("Mata pelajaran wajib diisi.", "warn");
    if (!durasi || durasi < 1) return showToast("Durasi ujian tidak valid.", "warn");
    if (!jumlahSoal || jumlahSoal < 1) return showToast("Jumlah soal tidak valid.", "warn");

    const tersedia = state.questions.filter(
      (q) => String(q.kelas) === kelas && q.mapel.toLowerCase() === mapel.toLowerCase()
    );
    if (!tersedia.length) {
      return showToast("Belum ada soal untuk kelas & mapel tersebut.", "warn");
    }
    if (jumlahSoal > tersedia.length) {
      return showToast(`Hanya tersedia ${tersedia.length} soal untuk pilihan ini.`, "warn");
    }

    const terpilih = (acak ? shuffleArray(tersedia) : tersedia).slice(0, jumlahSoal);
    const questionsSnapshot = terpilih.map((q) => ({
      id: q.id,
      pertanyaan: q.pertanyaan,
      opsiA: q.opsiA,
      opsiB: q.opsiB,
      opsiC: q.opsiC,
      opsiD: q.opsiD,
      kunci: q.kunci,
      gambar: q.gambar || "",
      gambarKet: q.gambarKet || ""
    }));

    // Gambar disimpan sebagai Base64 di dalam dokumen ujian.
    // Batasi ukuran agar tidak melewati limit dokumen Firestore (1 MB).
    const snapshotBytes = JSON.stringify(questionsSnapshot).length;
    if (snapshotBytes > EXAM_SNAPSHOT_MAX_BYTES) {
      return showToast(
        "Ukuran paket ujian terlalu besar (melebihi batas aman 900 KB). Kurangi jumlah soal bergambar atau gunakan gambar yang lebih kecil.",
        "error",
        6000
      );
    }

    setButtonLoading(button, true, isEdit ? "Memperbarui..." : "Membuat...");
    try {
      if (isEdit) {
        await updateDoc(doc(db, "exams", state.editingExamId), {
          judul,
          kelas,
          mapel,
          durasi,
          jumlahSoal: questionsSnapshot.length,
          questions: questionsSnapshot,
          updatedAt: serverTimestamp()
        });

        state.exams = sortExams(
          state.exams.map((e) =>
            e.id === state.editingExamId
              ? { ...e, judul, kelas, mapel, durasi, jumlahSoal: questionsSnapshot.length, questions: questionsSnapshot }
              : e
          )
        );
        showToast("Paket ujian berhasil diperbarui.", "success");
      } else {
        const ref = await addDoc(collection(db, "exams"), {
          judul,
          kelas,
          mapel,
          durasi,
          jumlahSoal: questionsSnapshot.length,
          questions: questionsSnapshot,
          aktif: true,
          createdAt: serverTimestamp(),
          createdBy: state.profile ? state.profile.uid : null,
          createdByName: state.profile ? state.profile.nama || "" : ""
        });

        state.exams = sortExams([
          ...state.exams,
          {
            id: ref.id,
            judul,
            kelas,
            mapel,
            durasi,
            jumlahSoal: questionsSnapshot.length,
            questions: questionsSnapshot,
            aktif: true,
            createdAt: new Date()
          }
        ]);
        showToast("Ujian berhasil dibuat.", "success");
      }

      resetExamForm();
      renderExams();
      refreshExamFilters();
      updateExamAvailability();
      updateStatTiles();
    } catch (error) {
      showToast(firestoreMessage(error), "error", 4200);
    } finally {
      setButtonLoading(button, false);
      updateExamAvailability();
    }
  });

  $("eKelas").addEventListener("change", updateExamAvailability);
  $("eMapel").addEventListener("input", updateExamAvailability);
  $("examReset").addEventListener("click", resetExamForm);
}

/** Mengembalikan form ujian ke mode "buat baru". */
function resetExamForm() {
  state.editingExamId = null;
  $("examForm").reset();
  $("eDurasi").value = 60;
  $("eJumlahSoal").value = 20;
  $("eAcak").checked = true;
  $("examFormTitle").textContent = "Buat Paket Ujian Baru";
  $("examSubmit").textContent = "Buat Ujian";
  updateExamAvailability();
}

/** Mengisi form ujian dengan data yang akan diedit. */
function startEditExam(examId) {
  const ujian = state.exams.find((e) => e.id === examId);
  if (!ujian) return;

  state.editingExamId = examId;
  $("eJudul").value = ujian.judul || "";
  $("eKelas").value = ujian.kelas || "7";
  $("eMapel").value = ujian.mapel || "";
  $("eDurasi").value = ujian.durasi || 60;
  $("eJumlahSoal").value = ujian.jumlahSoal || 20;
  $("eAcak").checked = true;
  $("examFormTitle").textContent = "Edit Paket Ujian";
  $("examSubmit").textContent = "Perbarui Ujian";
  switchView("ujian");
  updateExamAvailability();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

/** Menampilkan modal detail paket ujian lengkap dengan daftar soal. */
function openExamDetail(examId) {
  const ujian = state.exams.find((e) => e.id === examId);
  if (!ujian) return;

  const soalList = Array.isArray(ujian.questions) ? ujian.questions : [];
  const soalHtml = soalList.length
    ? soalList
        .map(
          (q, index) => `
        <div class="detail-option">
          <span class="key-chip">${index + 1}</span>
          <span class="grow">${escapeHtml(q.pertanyaan || "-")}
            <small class="muted">Kunci: <strong>${escapeHtml(q.kunci || "-")}</strong></small>
          </span>
        </div>`
        )
        .join("")
    : `<div class="detail-note">Belum ada soal pada paket ujian ini.</div>`;

  openDetailModal({
    eyebrow: "Paket Ujian",
    title: ujian.judul,
    bodyHtml: [
      detailRow("Kelas / Tingkat", `Kelas ${ujian.kelas}`),
      detailRow("Mata Pelajaran", ujian.mapel),
      detailRow("Jumlah Soal", `${ujian.jumlahSoal} soal`),
      detailRow("Durasi", `${ujian.durasi} menit`),
      detailRow("Status", ujian.aktif ? "Aktif (dapat dikerjakan)" : "Nonaktif"),
      detailRow("Dibuat", ujian.createdAt ? formatDateTime(ujian.createdAt) : "-"),
      ujian.createdByName ? detailRow("Dibuat Oleh", ujian.createdByName) : "",
      ujian.updatedAt ? detailRow("Terakhir Diperbarui", formatDateTime(ujian.updatedAt)) : "",
      detailBlock(`Daftar Soal (${soalList.length})`, soalHtml)
    ].join("")
  });
}


function sortExams(list) {
  return list.slice().sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
}

function updateExamAvailability() {
  const hint = $("eJumlahSoalHint");
  if (!hint) return;
  const kelas = $("eKelas").value;
  const mapel = $("eMapel").value.trim().toLowerCase();
  if (!mapel) {
    hint.textContent = "Masukkan mata pelajaran untuk melihat jumlah soal tersedia.";
    return;
  }
  const tersedia = state.questions.filter(
    (q) => String(q.kelas) === kelas && q.mapel.toLowerCase() === mapel
  ).length;
  hint.textContent = `Tersedia: ${tersedia} soal untuk pilihan ini.`;
}

async function loadExams() {
  try {
    const snap = await getDocs(collection(db, "exams"));
    state.exams = sortExams(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
  } catch (error) {
    state.exams = [];
    showToast("Gagal memuat ujian: " + firestoreMessage(error), "error", 4200);
  }
  renderExams();
  refreshExamFilters();
  updateStatTiles();
}

function renderExams() {
  const container = $("examList");
  if (!state.exams.length) {
    container.innerHTML = `<div class="empty">Belum ada ujian. Buat paket ujian dari Bank Soal di atas.</div>`;
    return;
  }

  container.innerHTML = state.exams
    .map(
      (ujian) => `
      <div class="list-item">
        <div class="list-item__top">
          <div>
            <div class="list-item__title">${escapeHtml(ujian.judul)}</div>
            <div class="list-item__meta">
              <span class="badge badge--blue">Kelas ${escapeHtml(ujian.kelas)}</span>
              <span class="badge badge--emerald">${escapeHtml(ujian.mapel)}</span>
              <span class="badge">${escapeHtml(ujian.jumlahSoal)} soal</span>
              <span class="badge badge--amber">${escapeHtml(ujian.durasi)} menit</span>
              <span class="badge ${ujian.aktif ? "badge--emerald" : "badge--red"}">${ujian.aktif ? "Aktif" : "Nonaktif"}</span>
            </div>
          </div>
        </div>
        <div class="list-item__meta mt-8"><span>Dibuat: ${escapeHtml(formatDateTime(ujian.createdAt))}</span></div>
        <div class="list-item__actions">
          <button type="button" class="btn btn--ghost btn--sm" data-detail-exam="${escapeHtml(ujian.id)}">Detail</button>
          <button type="button" class="btn btn--ghost btn--sm" data-edit-exam="${escapeHtml(ujian.id)}">Edit</button>
          <button type="button" class="btn btn--ghost btn--sm" data-toggle-exam="${escapeHtml(ujian.id)}">
            ${ujian.aktif ? "Nonaktifkan" : "Aktifkan"}
          </button>
          <button type="button" class="btn btn--danger btn--sm" data-delete-exam="${escapeHtml(ujian.id)}">Hapus</button>
        </div>
      </div>`
    )
    .join("");

  container.querySelectorAll("[data-detail-exam]").forEach((btn) => {
    btn.addEventListener("click", () => openExamDetail(btn.dataset.detailExam));
  });
  container.querySelectorAll("[data-edit-exam]").forEach((btn) => {
    btn.addEventListener("click", () => startEditExam(btn.dataset.editExam));
  });
  container.querySelectorAll("[data-toggle-exam]").forEach((btn) => {
    btn.addEventListener("click", () => toggleExam(btn.dataset.toggleExam));
  });
  container.querySelectorAll("[data-delete-exam]").forEach((btn) => {
    btn.addEventListener("click", () => deleteExam(btn.dataset.deleteExam));
  });
}

async function toggleExam(examId) {
  const ujian = state.exams.find((e) => e.id === examId);
  if (!ujian) return;
  const nextAktif = !ujian.aktif;

  try {
    await updateDoc(doc(db, "exams", examId), { aktif: nextAktif });
    ujian.aktif = nextAktif;
    renderExams();
    refreshExamFilters();
    showToast(nextAktif ? "Ujian diaktifkan." : "Ujian dinonaktifkan.", "success");
  } catch (error) {
    showToast(firestoreMessage(error), "error", 4200);
  }
}

async function deleteExam(examId) {
  const ujian = state.exams.find((e) => e.id === examId);
  if (!ujian) return;

  const ok = await confirmDialog({
    title: "Hapus Ujian",
    message: `Hapus ujian "${ujian.judul}"? Hasil ujian siswa yang sudah tersimpan tidak akan terhapus.`,
    confirmText: "Hapus Ujian",
    danger: true
  });
  if (!ok) return;

  try {
    await deleteDoc(doc(db, "exams", examId));
    state.exams = state.exams.filter((e) => e.id !== examId);
    if (state.editingExamId === examId) resetExamForm();
    renderExams();
    refreshExamFilters();
    updateStatTiles();
    showToast("Ujian berhasil dihapus.", "success");
  } catch (error) {
    showToast(firestoreMessage(error), "error", 4200);
  }
}

/* =========================================================
   5) MANAJEMEN SISWA
   ========================================================= */

function bindStudents() {
  $("studentForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = $("studentSubmit");
    const isEdit = Boolean(state.editingStudentId);

    const nama = $("sNama").value.trim();
    const email = $("sEmail").value.trim();
    const password = $("sPassword").value;
    const kelas = $("sKelas").value;

    if (!nama) return showToast("Nama siswa wajib diisi.", "warn");
    if (!kelas) return showToast("Pilih kelas siswa terlebih dahulu.", "warn");

    // Email & password hanya divalidasi saat membuat akun baru
    // (pada mode edit keduanya dikelola oleh Firebase Authentication).
    if (!isEdit) {
      if (!email) return showToast("Email wajib diisi.", "warn");
      if (!password || password.length < 6) return showToast("Password minimal 6 karakter.", "warn");
    }

    const kelasObj = state.classes.find((c) => c.nama === kelas);
    const tingkat = kelasObj ? kelasObj.tingkat : String(kelas).replace(/\D/g, "").charAt(0);

    setButtonLoading(button, true, isEdit ? "Menyimpan..." : "Membuat akun...");
    try {
      if (isEdit) {
        await updateDoc(doc(db, "users", state.editingStudentId), { nama, kelas, tingkat });
        state.students = state.students.map((s) =>
          s.id === state.editingStudentId ? { ...s, nama, kelas, tingkat } : s
        );
        showToast(`Data siswa "${nama}" berhasil diperbarui.`, "success", 3600);
      } else {
        const uid = await createStudentAccount({ nama, email, password, kelas, tingkat });
        state.students = [
          { id: uid, nama, email, kelas, tingkat, role: "siswa", aktif: true, createdAt: new Date() },
          ...state.students
        ];
        showToast(`Akun siswa "${nama}" berhasil dibuat.`, "success", 4000);
      }

      resetStudentForm();
      renderStudents();
      updateStatTiles();
    } catch (error) {
      showToast(firestoreMessage(error), "error", 4200);
    } finally {
      setButtonLoading(button, false);
    }
  });

  $("filterKelasSiswa").addEventListener("change", renderStudents);
  $("studentReset").addEventListener("click", resetStudentForm);
}

/** Mengembalikan form siswa ke mode "tambah akun". */
function resetStudentForm() {
  state.editingStudentId = null;
  $("studentForm").reset();
  $("sEmail").disabled = false;
  $("sPassword").disabled = false;
  $("studentFormTitle").textContent = "Tambah Akun Siswa";
  $("studentSubmit").textContent = "Tambah Siswa";
}

/** Mengisi form siswa dengan data yang akan diedit. */
function startEditStudent(uid) {
  const siswa = state.students.find((s) => s.id === uid);
  if (!siswa) return;

  state.editingStudentId = uid;
  $("sNama").value = siswa.nama || "";
  $("sEmail").value = siswa.email || "";
  $("sEmail").disabled = true;
  $("sPassword").value = "";
  $("sPassword").disabled = true;
  populateClassSelectors();
  $("sKelas").value = siswa.kelas || "";
  $("studentFormTitle").textContent = "Edit Data Siswa";
  $("studentSubmit").textContent = "Simpan Perubahan";
  switchView("siswa");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

/** Menampilkan modal detail akun siswa. */
function openStudentDetail(uid) {
  const siswa = state.students.find((s) => s.id === uid);
  if (!siswa) return;

  const hasil = state.results.filter((r) => r.uid === uid);
  const rata = hasil.length
    ? (hasil.reduce((a, b) => a + (Number(b.nilai) || 0), 0) / hasil.length).toFixed(1)
    : "-";

  openDetailModal({
    eyebrow: "Data Siswa",
    title: siswa.nama,
    bodyHtml: [
      detailRow("Nama Lengkap", siswa.nama),
      detailRow("Email", siswa.email),
      detailRow("Kelas", siswa.kelas ? `Kelas ${siswa.kelas}` : "-"),
      detailRow("Tingkat", siswa.tingkat ? `Tingkat ${siswa.tingkat}` : "-"),
      detailRow("Status Akun", siswa.aktif === false ? "Nonaktif" : "Aktif"),
      detailRow("UID (docId)", siswa.id),
      detailRow("Dibuat", siswa.createdAt ? formatDateTime(siswa.createdAt) : "-"),
      detailRow("Ujian Dikerjakan", `${hasil.length} ujian`),
      detailRow("Rata-rata Nilai", rata)
    ].join("")
  });
}

/**
 * Membuat akun Auth siswa tanpa mengganggu sesi Guru yang sedang login.
 * Caranya: gunakan instance Firebase App sekunder, lalu hapus setelah selesai.
 */
async function createStudentAccount({ nama, email, password, kelas, tingkat }) {
  const secondaryName = `student-creator-${Date.now()}`;
  const secondaryApp = initializeSecondaryApp(firebaseConfig, secondaryName);
  try {
    const secondaryAuth = getSecondaryAuth(secondaryApp);
    const credential = await createUserOnSecondaryApp(secondaryAuth, email, password);

    await setDoc(doc(db, "users", credential.user.uid), {
      nama,
      email,
      role: "siswa",
      kelas,
      tingkat,
      aktif: true,
      createdAt: serverTimestamp()
    });

    await signOutSecondaryApp(secondaryAuth);
    return credential.user.uid;
  } finally {
    await deleteApp(secondaryApp).catch(() => {});
  }
}

async function loadStudents() {
  try {
    const snap = await getDocs(collection(db, "users"));
    state.students = snap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .filter((u) => u.role === "siswa")
      .sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
  } catch (error) {
    state.students = [];
    showToast("Gagal memuat data siswa: " + firestoreMessage(error), "error", 4200);
  }
  renderStudents();
  updateStatTiles();
}

function renderStudents() {
  const filter = $("filterKelasSiswa").value;
  const list = state.students.filter((s) => !filter || String(s.kelas) === filter);
  const container = $("studentList");

  $("studentCount").textContent = `${list.length} siswa`;

  if (!list.length) {
    container.innerHTML = `<div class="empty">Belum ada akun siswa pada filter ini.</div>`;
    return;
  }

  container.innerHTML = list
    .map(
      (siswa) => `
      <div class="list-item">
        <div class="list-item__top">
          <div>
            <div class="list-item__title">${escapeHtml(siswa.nama)}</div>
            <div class="list-item__meta">
              <span>${escapeHtml(siswa.email)}</span>
              <span class="badge badge--blue">Kelas ${escapeHtml(siswa.kelas)}</span>
            </div>
          </div>
        </div>
        <div class="list-item__actions">
          <button type="button" class="btn btn--ghost btn--sm" data-detail-student="${escapeHtml(siswa.id)}">Detail</button>
          <button type="button" class="btn btn--ghost btn--sm" data-edit-student="${escapeHtml(siswa.id)}">Edit</button>
          <button type="button" class="btn btn--danger btn--sm" data-delete-student="${escapeHtml(siswa.id)}">Hapus Akun</button>
        </div>
      </div>`
    )
    .join("");

  container.querySelectorAll("[data-detail-student]").forEach((btn) => {
    btn.addEventListener("click", () => openStudentDetail(btn.dataset.detailStudent));
  });
  container.querySelectorAll("[data-edit-student]").forEach((btn) => {
    btn.addEventListener("click", () => startEditStudent(btn.dataset.editStudent));
  });
  container.querySelectorAll("[data-delete-student]").forEach((btn) => {
    btn.addEventListener("click", () => deleteStudent(btn.dataset.deleteStudent));
  });
}

async function deleteStudent(uid) {
  const siswa = state.students.find((s) => s.id === uid);
  if (!siswa) return;

  const ok = await confirmDialog({
    title: "Hapus Akun Siswa",
    message:
      `Hapus akses login untuk "${siswa.nama}"?\n\n` +
      "Akun akan dihapus dari sistem sehingga siswa tidak dapat login lagi. " +
      "Untuk menghapus akun Authentication-nya secara permanen, hapus manual di Firebase Console > Authentication.",
    confirmText: "Hapus Akun",
    danger: true
  });
  if (!ok) return;

  try {
    await deleteDoc(doc(db, "users", uid));
    state.students = state.students.filter((s) => s.id !== uid);
    if (state.editingStudentId === uid) resetStudentForm();
    renderStudents();
    updateStatTiles();
    showToast("Akun siswa berhasil dihapus dari sistem.", "success", 4000);
  } catch (error) {
    showToast(firestoreMessage(error), "error", 4200);
  }
}

function populateClassSelectors() {
  const options = state.classes
    .map((c) => `<option value="${escapeHtml(c.nama)}">${escapeHtml(c.nama)} (Tingkat ${escapeHtml(c.tingkat)})</option>`)
    .join("");

  const sKelas = $("sKelas");
  const currentStudentClass = sKelas.value;
  sKelas.innerHTML = options || `<option value="">Belum ada kelas — tambahkan dulu</option>`;
  if (state.classes.some((c) => c.nama === currentStudentClass)) sKelas.value = currentStudentClass;

  const filterSiswa = $("filterKelasSiswa");
  const currentFilter = filterSiswa.value;
  filterSiswa.innerHTML = `<option value="">Semua Kelas</option>` + options;
  if (state.classes.some((c) => c.nama === currentFilter)) filterSiswa.value = currentFilter;
}

/* =========================================================
   6) REKAP HASIL & EXPORT CSV
   ========================================================= */

function bindResults() {
  $("exportCsvBtn").addEventListener("click", exportResultsCsv);
  $("refreshHasilBtn").addEventListener("click", async () => {
    showToast("Menyegarkan data hasil ujian...", "info", 1500);
    await loadResults();
  });
  $("hasilExamFilter").addEventListener("change", renderResults);
  $("hasilKelasFilter").addEventListener("change", renderResults);
}

async function loadResults() {
  try {
    const snap = await getDocs(collection(db, "results"));
    state.results = snap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
  } catch (error) {
    state.results = [];
    showToast("Gagal memuat hasil ujian: " + firestoreMessage(error), "error", 4200);
  }
  renderResults();
}

function refreshExamFilters() {
  const select = $("hasilExamFilter");
  const current = select.value;
  select.innerHTML =
    `<option value="">Semua Ujian</option>` +
    state.exams
      .map((e) => `<option value="${escapeHtml(e.id)}">${escapeHtml(e.judul)} — Kelas ${escapeHtml(e.kelas)}</option>`)
      .join("");
  if (state.exams.some((e) => e.id === current)) select.value = current;
}

function getFilteredResults() {
  const examFilter = $("hasilExamFilter").value;
  const kelasFilter = $("hasilKelasFilter").value;
  return state.results.filter((r) => {
    const okExam = !examFilter || r.examId === examFilter;
    const okKelas = !kelasFilter || String(r.kelas) === kelasFilter;
    return okExam && okKelas;
  });
}

function renderResults() {
  const list = getFilteredResults();
  const container = $("hasilList");

  // Statistik ringkas
  if (list.length) {
    const nilai = list.map((r) => Number(r.nilai) || 0);
    const rata = nilai.reduce((a, b) => a + b, 0) / nilai.length;
    $("statPeserta").textContent = list.length;
    $("statRata").textContent = rata.toFixed(1);
    $("statMax").textContent = Math.max(...nilai);
    $("statMin").textContent = Math.min(...nilai);
  } else {
    $("statPeserta").textContent = "0";
    $("statRata").textContent = "0";
    $("statMax").textContent = "0";
    $("statMin").textContent = "0";
  }

  if (!list.length) {
    container.innerHTML = `<div class="empty">Belum ada hasil ujian pada filter ini.</div>`;
    return;
  }

  container.innerHTML = `
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>No</th>
            <th>Nama Siswa</th>
            <th>Kelas</th>
            <th>Ujian</th>
            <th>Mapel</th>
            <th>Nilai</th>
            <th>B / S / K</th>
            <th>Pindah Tab</th>
            <th>Waktu Selesai</th>
            <th>Aksi</th>
          </tr>
        </thead>
        <tbody>
          ${list
            .map((r, index) => {
              const nilai = Number(r.nilai) || 0;
              const badgeClass = nilai >= 75 ? "badge--emerald" : nilai >= 60 ? "badge--amber" : "badge--red";
              return `<tr>
                <td>${index + 1}</td>
                <td>${escapeHtml(r.nama)}</td>
                <td>${escapeHtml(r.kelasNama || r.kelas)}</td>
                <td>${escapeHtml(r.examJudul)}</td>
                <td>${escapeHtml(r.mapel)}</td>
                <td><span class="badge ${badgeClass}">${nilai}</span></td>
                <td>${escapeHtml(r.benar)} / ${escapeHtml(r.salah)} / ${escapeHtml(r.kosong)}</td>
                <td>${escapeHtml(r.pelanggaran || 0)}×</td>
                <td>${escapeHtml(formatDateTime(r.createdAt))}</td>
                <td><button type="button" class="btn btn--ghost btn--sm" data-detail-result="${escapeHtml(r.id)}">Detail</button></td>
              </tr>`;
            })
            .join("")}
        </tbody>
      </table>
    </div>`;

  container.querySelectorAll("[data-detail-result]").forEach((btn) => {
    btn.addEventListener("click", () => openResultDetail(btn.dataset.detailResult));
  });
}

/** Menampilkan modal detail satu baris rekap hasil ujian. */
function openResultDetail(resultId) {
  const r = state.results.find((x) => x.id === resultId);
  if (!r) return;

  const nilai = Number(r.nilai) || 0;
  const predikat =
    nilai >= 90 ? "Sangat Baik" : nilai >= 75 ? "Baik" : nilai >= 60 ? "Cukup" : "Perlu Belajar Lagi";

  openDetailModal({
    eyebrow: "Rekap Hasil Ujian",
    title: r.examJudul || "Hasil Ujian",
    bodyHtml: [
      detailBlock(
        "Profil Siswa",
        [
          detailRow("Nama Siswa", r.nama),
          detailRow("Kelas", r.kelasNama || r.kelas),
          detailRow("UID Siswa", r.uid)
        ].join("")
      ),
      detailBlock(
        "Detail Ujian",
        [
          detailRow("Nama Ujian", r.examJudul),
          detailRow("Mata Pelajaran", r.mapel),
          detailRow("Waktu Mulai", r.waktuMulai ? formatDateTime(r.waktuMulai) : "-"),
          detailRow(
            "Waktu Selesai",
            r.waktuSelesai ? formatDateTime(r.waktuSelesai) : r.createdAt ? formatDateTime(r.createdAt) : "-"
          )
        ].join("")
      ),
      detailBlock(
        "Hasil Penilaian",
        [
          detailRow("Nilai Akhir", nilai),
          detailRow("Predikat", predikat),
          detailRow("Jawaban Benar", r.benar),
          detailRow("Jawaban Salah", r.salah),
          detailRow("Tidak Dijawab", r.kosong),
          detailRow("Total Soal", r.jumlahSoal),
          detailRow("Peringatan Pindah Tab", `${r.pelanggaran || 0} kali`)
        ].join("")
      )
    ].join("")
  });
}

function exportResultsCsv() {
  const list = getFilteredResults();
  if (!list.length) {
    showToast("Tidak ada data untuk diekspor.", "warn");
    return;
  }

  const header = [
    "No",
    "Nama Siswa",
    "Kelas",
    "Ujian",
    "Mata Pelajaran",
    "Nilai",
    "Benar",
    "Salah",
    "Kosong",
    "Total Soal",
    "Pindah Tab",
    "Waktu Selesai"
  ];

  const lines = [header.map(csvCell).join(",")];
  list.forEach((r, index) => {
    lines.push(
      [
        index + 1,
        r.nama,
        r.kelasNama || r.kelas,
        r.examJudul,
        r.mapel,
        r.nilai,
        r.benar,
        r.salah,
        r.kosong,
        r.jumlahSoal,
        r.pelanggaran || 0,
        formatDateTime(r.createdAt)
      ]
        .map(csvCell)
        .join(",")
    );
  });

  // Tambahkan BOM agar Excel membaca UTF-8 dengan benar.
  const csv = "\uFEFF" + lines.join("\r\n");
  const stamp = new Date().toISOString().slice(0, 10);
  downloadFile(`rekap-hasil-ujian-${stamp}.csv`, csv);
  showToast(`Berhasil mengekspor ${list.length} baris data.`, "success");
}

/* =========================================================
   MULAI APLIKASI
   ========================================================= */

async function init() {
  try {
    state.profile = await protectPage("guru");
  } catch (error) {
    return; // protectPage sudah menangani notifikasi & redirect.
  }

  bindNavigation();
  bindDetailModal();
  bindSettings();
  bindClasses();
  bindQuestions();
  bindExams();
  bindStudents();
  bindResults();

  $("logoutBtn").addEventListener("click", async () => {
    const ok = await confirmDialog({
      title: "Keluar",
      message: "Yakin ingin keluar dari aplikasi?",
      confirmText: "Keluar"
    });
    if (ok) logout();
  });

  await Promise.all([
    loadSettings(),
    loadClasses(),
    loadQuestions(),
    loadExams(),
    loadStudents(),
    loadResults()
  ]);

  showToast(`Selamat datang, ${state.profile.nama || "Guru"}!`, "success", 2200);
}

init();
