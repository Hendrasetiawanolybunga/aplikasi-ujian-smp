/* =========================================================
   js/firebase-config.js
   Konfigurasi & inisialisasi Firebase v10+ (modular/CDN).
   Kredensial project: ujian-smp-demo
   ========================================================= */

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { getFirestore } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

/* -----------------------------------------------------------------
   Konfigurasi Firebase project "ujian-smp-demo".
   ----------------------------------------------------------------- */
export const firebaseConfig = {
  apiKey: "AIzaSyAMbXI7yGIgd80oXZjgrrPwWVRAgbrc-IU",
  authDomain: "ujian-smp-demo.firebaseapp.com",
  projectId: "ujian-smp-demo",
  storageBucket: "ujian-smp-demo.firebasestorage.app",
  messagingSenderId: "924384254485",
  appId: "1:924384254485:web:e27807ff8abd81aa848c1c",
  measurementId: "G-ZER1002BFX"
};

// Inisialisasi Firebase App utama (dipakai seluruh halaman).
export const app = initializeApp(firebaseConfig);

// Layanan Authentication & Firestore.
export const auth = getAuth(app);
export const db = getFirestore(app);
