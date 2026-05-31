import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js";
import {
  getFirestore, doc, getDoc, setDoc, onSnapshot
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js";
import {
  getAuth,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signOut as fbSignOut,
  onAuthStateChanged,
  setPersistence,
  browserLocalPersistence
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js";

const firebaseConfig = {
  apiKey: "AIzaSyC3rh-iXgK7nSFpdR0yGBGtXQPOsS49PAI",
  authDomain: "renthousebusiness-def7f.firebaseapp.com",
  projectId: "renthousebusiness-def7f",
  storageBucket: "renthousebusiness-def7f.firebasestorage.app",
  messagingSenderId: "466798514466",
  appId: "1:466798514466:web:911d3cb1d05a29ccbe557b"
};

// Derives a strong Firebase password from a PIN so the raw PIN is never sent to Firebase.
async function deriveKey(pin) {
  const buf = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(pin + ':dbcdoc-stayhaus-2024')
  );
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

const isConfigured = firebaseConfig.apiKey && !firebaseConfig.apiKey.startsWith("YOUR_");

if (isConfigured) {
  try {
    const app = initializeApp(firebaseConfig);
    const db  = getFirestore(app);
    const auth = getAuth(app);

    // Persist auth session across page reloads
    await setPersistence(auth, browserLocalPersistence);

    const bookingsDoc = doc(db, "stayhaus", "bookings");
    const availDoc    = doc(db, "stayhaus", "availability"); // public — dates only

    window.firebaseAPI = {
      ready: true,

      // ── Bookings (admin-only via Firestore rules) ──

      async load() {
        const snap = await getDoc(bookingsDoc);
        return snap.exists() ? (snap.data().list || []) : null;
      },

      async save(list) {
        await setDoc(bookingsDoc, { list, updatedAt: Date.now() });
      },

      // Writes only date ranges to the public availability doc.
      // Caller (script.js) is responsible for filtering with getStatus()
      // so completion detection is accurate.
      async syncAvailability(ranges) {
        await setDoc(availDoc, { ranges, updatedAt: Date.now() });
      },

      subscribe(callback) {
        return onSnapshot(bookingsDoc, snap => {
          if (snap.exists()) callback(snap.data().list || []);
        });
      },

      // ── Availability (public read, admin write via Firestore rules) ──

      async loadAvailability() {
        const snap = await getDoc(availDoc);
        return snap.exists() ? (snap.data().ranges || []) : [];
      },

      subscribeAvailability(callback) {
        return onSnapshot(availDoc, snap => {
          if (snap.exists()) callback(snap.data().ranges || []);
        });
      },

      // ── Authentication ──

      async signIn(userId, pin) {
        const email    = `${userId}@stayhaus.app`;
        const password = await deriveKey(pin);
        try {
          await signInWithEmailAndPassword(auth, email, password);
        } catch (e) {
          if (e.code === 'auth/user-not-found' || e.code === 'auth/invalid-credential') {
            // First-time setup: auto-create the Firebase Auth account
            try {
              await createUserWithEmailAndPassword(auth, email, password);
            } catch (ce) {
              if (ce.code === 'auth/email-already-in-use') {
                // Account exists but PIN is wrong
                const err = new Error('Wrong PIN');
                err.code  = 'wrong-pin';
                throw err;
              }
              throw ce;
            }
          } else {
            throw e;
          }
        }
      },

      async signOut() {
        await fbSignOut(auth);
      },

      onAuthChange(callback) {
        return onAuthStateChanged(auth, callback);
      },

      isSignedIn() {
        return !!auth.currentUser;
      }
    };

    console.log("[Stayhaus] Firebase connected.");
  } catch (e) {
    console.error("[Stayhaus] Firebase init failed:", e);
    window.firebaseAPI = { ready: false, error: e.message };
  }
} else {
  window.firebaseAPI = { ready: false, error: "Not configured" };
  console.log("[Stayhaus] Firebase not configured — using localStorage.");
}
