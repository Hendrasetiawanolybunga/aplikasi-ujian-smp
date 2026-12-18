/* =========================================================
   js/auth.js
   - Logika login & logout (Firebase Authentication)
   - Proteksi halaman berdasarkan role (guru / siswa)
   - Helper UI bersama: toast, modal konfirmasi, format tanggal
   File ini diimpor oleh index.html, guru.html, dan siswa.html.
   ========================================================= */

import { auth, db } from "./firebase-config.js";
import {
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  doc,
  getDoc
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

/* =========================================================
   BAGIAN 1 — Helper UI yang dipakai semua halaman
   ========================================================= */

const TOAST_ICONS = {
  success: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 13l4 4L19 7"/></svg>',
  error: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M12 7v6M12 17h.01"/></svg>',
  info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M12 11v6M12 7h.01"/></svg>'
};

/**
 * Mengubah karakter berbahaya menjadi entitas HTML (anti XSS).
 * Selalu gunakan saat menampilkan data dari Firestore.
 * @param {*} value
 * @returns {string}
 */
export function escapeHtml(value) {
  return String(value === null || value === undefined ? "" : value).replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch])
  );
}

/**
 * Menampilkan notifikasi toast di pojok bawah layar.
 * @param {string} message
 * @param {"success"|"error"|"warn"|"info"} [type="info"]
 * @param {number} [duration=3200] durasi tampil dalam milidetik
 */
export function showToast(message, type = "info", duration = 3200) {
  let container = document.getElementById("toast-container");
  if (!container) {
    container = document.createElement("div");
    container.id = "toast-container";
    container.className = "toast-container";
    document.body.appendChild(container);
  }

  const toast = document.createElement("div");
  toast.className = `toast toast--${type}`;
  toast.setAttribute("role", "alert");
  toast.innerHTML =
    `<span class="toast__icon">${TOAST_ICONS[type] || TOAST_ICONS.info}</span>` +
    `<span class="toast__msg">${escapeHtml(message)}</span>`;

  container.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add("toast--show"));

  window.setTimeout(() => {
    toast.classList.remove("toast--show");
    window.setTimeout(() => toast.remove(), 300);
  }, duration);
}

/**
 * Menampilkan dialog konfirmasi. Membutuhkan elemen #confirmModal di HTML.
 * Bila elemen tidak ada, otomatis memakai window.confirm.
 * @param {{title?:string,message?:string,confirmText?:string,cancelText?:string,danger?:boolean}} [opts]
 * @returns {Promise<boolean>}
 */
export function confirmDialog(opts = {}) {
  const options = {
    title: "Konfirmasi",
    message: "",
    confirmText: "Ya, Lanjutkan",
    cancelText: "Batal",
    danger: false,
    ...opts
  };

  return new Promise((resolve) => {
    const modal = document.getElementById("confirmModal");
    if (!modal) {
      resolve(window.confirm(options.message || options.title));
      return;
    }

    const titleEl = modal.querySelector("#confirmTitle");
    const msgEl = modal.querySelector("#confirmMessage");
    const okBtn = modal.querySelector("#confirmOk");
    const cancelBtn = modal.querySelector("#confirmCancel");

    titleEl.textContent = options.title;
    msgEl.textContent = options.message;
    okBtn.textContent = options.confirmText;
    cancelBtn.textContent = options.cancelText;
    okBtn.className = "btn " + (options.danger ? "btn--danger" : "btn--primary");

    modal.hidden = false;
    requestAnimationFrame(() => modal.classList.add("modal--show"));

    const closeHandlers = [];
    const cleanup = () => {
      modal.classList.remove("modal--show");
      window.setTimeout(() => {
        modal.hidden = true;
      }, 200);
      okBtn.removeEventListener("click", onConfirm);
      closeHandlers.forEach(([el, fn]) => el.removeEventListener("click", fn));
    };
    const onConfirm = () => {
      cleanup();
      resolve(true);
    };
    const onCancel = () => {
      cleanup();
      resolve(false);
    };

    okBtn.addEventListener("click", onConfirm);
    modal.querySelectorAll("[data-close]").forEach((el) => {
      el.addEventListener("click", onCancel);
      closeHandlers.push([el, onCancel]);
    });
  });
}

/**
 * Mengubah Firestore Timestamp / Date / angka menjadi teks tanggal-waktu.
 * @param {*} value
 * @returns {string}
 */
export function formatDateTime(value) {
  if (!value) return "-";
  let date;
  if (typeof value.toDate === "function") date = value.toDate();
  else if (value instanceof Date) date = value;
  else date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  return date.toLocaleString("id-ID", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  });
}

/**
 * Mengubah detik menjadi format mm:ss atau hh:mm:ss.
 * @param {number} totalSeconds
 * @returns {string}
 */
export function formatDuration(totalSeconds) {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/**
 * Menandai tombol sebagai loading / normal.
 * @param {HTMLButtonElement} button
 * @param {boolean} isLoading
 * @param {string} [loadingText="Memproses..."]
 */
export function setButtonLoading(button, isLoading, loadingText = "Memproses...") {
  if (!button) return;
  if (isLoading) {
    if (!button.dataset.originalHtml) button.dataset.originalHtml = button.innerHTML;
    button.disabled = true;
    button.innerHTML = `<span class="spinner"></span><span>${escapeHtml(loadingText)}</span>`;
  } else {
    button.disabled = false;
    if (button.dataset.originalHtml) {
      button.innerHTML = button.dataset.originalHtml;
      delete button.dataset.originalHtml;
    }
  }
}

/* =========================================================
   BAGIAN 2 — Profil & proteksi halaman
   ========================================================= */

/**
 * Mengambil data profil pengguna dari koleksi `users`.
 * Jika pembacaan ditolak (mis. aturan Firestore belum dipasang), detail error
 * dicatat ke console agar mudah didiagnosis, lalu error diteruskan ke pemanggil.
 * @param {string} uid
 * @returns {Promise<object|null>}
 */
export async function getUserProfile(uid) {
  try {
    const snap = await getDoc(doc(db, "users", uid));
    if (!snap.exists()) return null;
    return { uid, ...snap.data() };
  } catch (error) {
    console.error(
      `[auth] Gagal membaca dokumen users/${uid}:`,
      error && error.code,
      error && error.message,
      error
    );
    throw error;
  }
}

/** Kembali ke halaman login dengan pesan. */
function backToLogin(message) {
  if (message) showToast(message, "error", 2600);
  window.setTimeout(() => window.location.replace("index.html"), message ? 1200 : 0);
}

/**
 * Melindungi halaman: memastikan pengguna sudah login dan memiliki role
 * yang sesuai. Jika tidak, pengguna dialihkan ke halaman yang tepat.
 * @param {"guru"|"siswa"} expectedRole
 * @returns {Promise<object>} profil pengguna
 */
export function protectPage(expectedRole) {
  return new Promise((resolve, reject) => {
    onAuthStateChanged(auth, async (user) => {
      if (!user) {
        window.location.replace("index.html");
        return;
      }
      try {
        const profile = await getUserProfile(user.uid);
        if (!profile) {
          await signOut(auth);
          backToLogin("Akun belum terdaftar di sistem. Hubungi admin.");
          return;
        }
        if (profile.aktif === false) {
          await signOut(auth);
          backToLogin("Akun Anda dinonaktifkan. Hubungi admin.");
          return;
        }
        if (expectedRole && profile.role !== expectedRole) {
          window.location.replace(profile.role === "guru" ? "guru.html" : "siswa.html");
          return;
        }
        resolve(profile);
      } catch (error) {
        console.error(
          "[auth] protectPage gagal memuat profil:",
          error && error.code,
          error && error.message,
          error
        );
        showToast("Gagal memuat profil pengguna: " + friendlyAuthError(error), "error", 5000);
        reject(error);
      }
    });
  });
}

/**
 * Logout lalu kembali ke halaman login.
 */
export async function logout() {
  try {
    await signOut(auth);
    window.location.replace("index.html");
  } catch (error) {
    showToast("Gagal keluar: " + error.message, "error");
  }
}

/**
 * Menerjemahkan kode error Firebase (Auth maupun Firestore) ke bahasa Indonesia.
 * Termasuk error Firestore "permission-denied" yang muncul setelah login
 * berhasil namun dokumen users/{uid} tidak boleh dibaca.
 */
function friendlyAuthError(error) {
  const code = error && error.code ? error.code : "";
  const map = {
    "auth/invalid-email": "Format email tidak valid.",
    "auth/user-disabled": "Akun ini telah dinonaktifkan.",
    "auth/user-not-found": "Akun tidak ditemukan. Periksa email Anda.",
    "auth/wrong-password": "Kata sandi salah.",
    "auth/invalid-credential": "Email atau kata sandi salah.",
    "auth/too-many-requests": "Terlalu banyak percobaan. Coba lagi beberapa saat.",
    "auth/network-request-failed": "Koneksi gagal. Periksa jaringan internet Anda.",
    "auth/invalid-api-key": "Konfigurasi Firebase belum diisi dengan benar (periksa js/firebase-config.js).",
    "permission-denied":
      "Login berhasil, tetapi data Anda ditolak oleh aturan Firestore (rules). " +
      "Buka Firebase Console > Firestore Database > Rules, lalu salin & Publish isi firestore.rules.txt.",
    "unavailable": "Tidak dapat terhubung ke server Firestore. Periksa koneksi internet Anda.",
    "failed-precondition": "Firestore belum siap. Pastikan Firestore Database sudah dibuat (mode Production/Native) di Firebase Console."
  };
  if (map[code]) return map[code];
  return error && error.message ? error.message : "Terjadi kesalahan tidak diketahui.";
}

/* =========================================================
   BAGIAN 3 — Inisialisasi halaman login (index.html)
   ========================================================= */

/**
 * Mengisi nama sekolah pada header halaman login.
 * Pembacaan settings/school bersifat TAMBAHAN (boleh gagal): dipanggil tanpa
 * await dan seluruhnya dibungkus try/catch sehingga TIDAK PERNAH menggagalkan
 * proses login, apa pun status aturan Firestore.
 */
async function loadSchoolNameIntoHeader() {
  const target = document.getElementById("schoolNameLogin");
  if (!target) return;
  try {
    const snap = await getDoc(doc(db, "settings", "school"));
    if (snap.exists()) {
      const data = snap.data();
      const name = data.namaSekolah || "Aplikasi Ujian Online";
      const periode = [data.semester, data.tahunAjaran].filter(Boolean).join(" • ");
      target.textContent = periode ? `${name} — ${periode}` : name;
      document.title = `Login — ${name}`;
    }
  } catch (error) {
    // Baca settings bisa gagal bila rules belum dipasang; abaikan agar login tetap bisa dibuka.
    console.warn(
      "Tidak dapat memuat nama sekolah (diabaikan):",
      error && error.code,
      error && error.message
    );
  }
}

function initLoginPage() {
  const form = document.getElementById("loginForm");
  if (!form) return;

  const yearEl = document.getElementById("loginYear");
  if (yearEl) yearEl.textContent = `© ${new Date().getFullYear()} Aplikasi Ujian Online (CBT)`;

  // Pembacaan settings/school TIDAK di-await (non-blocking) dan tidak boleh
  // menggagalkan proses login, apa pun hasilnya.
  loadSchoolNameIntoHeader();

  // --- Tab pilihan Guru/Admin atau Siswa ---
  const tabs = Array.from(document.querySelectorAll(".tab"));
  const hint = document.getElementById("loginHint");
  let activeRole = "guru";

  const roleHint = {
    guru: "Masuk sebagai Guru / Admin",
    siswa: "Masuk sebagai Siswa"
  };

  tabs.forEach((tab) => {
    tab.addEventListener("click", () => {
      activeRole = tab.dataset.tab;
      tabs.forEach((t) => {
        const isActive = t === tab;
        t.classList.toggle("is-active", isActive);
        t.setAttribute("aria-selected", String(isActive));
      });
      if (hint) hint.textContent = roleHint[activeRole] || "";
    });
  });

  // --- Toggle lihat kata sandi ---
  const passwordInput = document.getElementById("password");
  const toggleBtn = document.getElementById("togglePassword");
  if (toggleBtn && passwordInput) {
    toggleBtn.addEventListener("click", () => {
      const show = passwordInput.type === "password";
      passwordInput.type = show ? "text" : "password";
      toggleBtn.textContent = show ? "Sembunyi" : "Lihat";
      toggleBtn.setAttribute("aria-label", show ? "Sembunyikan kata sandi" : "Tampilkan kata sandi");
    });
  }

  // --- Submit login ---
  const submitBtn = document.getElementById("loginBtn");
  form.addEventListener("submit", async (event) => {
    event.preventDefault();

    const email = String(document.getElementById("email").value || "").trim();
    const password = String(passwordInput.value || "");

    if (!email || !password) {
      showToast("Email dan kata sandi wajib diisi.", "warn");
      return;
    }

    setButtonLoading(submitBtn, true, "Memeriksa...");
    try {
      const credential = await signInWithEmailAndPassword(auth, email, password);

      // Login Authentication BERHASIL. Mulai titik ini, error yang muncul
      // berasal dari pembacaan Firestore (mis. aturan/rules belum dipasang).
      let profile;
      try {
        profile = await getUserProfile(credential.user.uid);
      } catch (profileError) {
        // Bila pembacaan users/{uid} gagal setelah login berhasil, hampir selalu
        // penyebabnya adalah aturan Firestore belum diterbitkan/di-publish.
        console.error(
          `[auth] Login OK untuk ${credential.user.uid}, tetapi gagal membaca users/${credential.user.uid}:`,
          profileError && profileError.code,
          profileError && profileError.message,
          profileError
        );
        await signOut(auth).catch(() => {});
        throw profileError;
      }

      if (!profile) {
        await signOut(auth);
        throw new Error("Akun belum terdaftar di sistem. Hubungi admin.");
      }
      if (profile.aktif === false) {
        await signOut(auth);
        throw new Error("Akun Anda dinonaktifkan. Hubungi admin.");
      }
      if (activeRole === "guru" && profile.role !== "guru") {
        await signOut(auth);
        throw new Error("Akun ini bukan akun Guru/Admin. Silakan pilih tab Siswa.");
      }
      if (activeRole === "siswa" && profile.role !== "siswa") {
        await signOut(auth);
        throw new Error("Akun ini bukan akun Siswa. Silakan pilih tab Guru/Admin.");
      }

      showToast(`Selamat datang, ${profile.nama || email}!`, "success", 1600);
      window.setTimeout(() => {
        window.location.href = profile.role === "guru" ? "guru.html" : "siswa.html";
      }, 500);
    } catch (error) {
      console.error("[auth] Proses login gagal:", error && error.code, error && error.message, error);
      showToast(friendlyAuthError(error), "error", 5200);
    } finally {
      setButtonLoading(submitBtn, false);
    }
  });

  // --- Jika sudah login, langsung arahkan ke dashboard sesuai role ---
  onAuthStateChanged(auth, async (user) => {
    if (!user) return;
    try {
      const profile = await getUserProfile(user.uid);
      if (profile && profile.aktif !== false) {
        window.location.replace(profile.role === "guru" ? "guru.html" : "siswa.html");
      }
    } catch (error) {
      console.warn(
        "[auth] Auto-redirect dilewati:",
        error && error.code,
        error && error.message
      );
    }
  });
}

// Jalankan hanya jika halaman ini memiliki form login (index.html).
if (document.getElementById("loginForm")) {
  initLoginPage();
}
