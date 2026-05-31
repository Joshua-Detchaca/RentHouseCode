import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js";
import {
  getFirestore, doc, getDoc, setDoc, onSnapshot
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js";

// Edit these values to connect to your Firebase project
const firebaseConfig = {
  apiKey: "AIzaSyC3rh-iXgK7nSFpdR0yGBGtXQPOsS49PAI",
  authDomain: "renthousebusiness-def7f.firebaseapp.com",
  projectId: "renthousebusiness-def7f",
  storageBucket: "renthousebusiness-def7f.firebasestorage.app",
  messagingSenderId: "466798514466",
  appId: "1:466798514466:web:911d3cb1d05a29ccbe557b"
};

const isConfigured = firebaseConfig.apiKey && !firebaseConfig.apiKey.startsWith("YOUR_");

if (isConfigured) {
  try {
    const app = initializeApp(firebaseConfig);
    const db = getFirestore(app);
    const bookingsDoc = doc(db, "stayhaus", "bookings");

    window.firebaseAPI = {
      ready: true,
      async load() {
        const snap = await getDoc(bookingsDoc);
        return snap.exists() ? (snap.data().list || []) : null;
      },
      async save(list) {
        await setDoc(bookingsDoc, { list, updatedAt: Date.now() });
      },
      subscribe(callback) {
        return onSnapshot(bookingsDoc, (snap) => {
          if (snap.exists()) callback(snap.data().list || []);
        });
      }
    };
    console.log("[Stayhaus] Firebase connected.");
  } catch (e) {
    console.error("[Stayhaus] Firebase init failed:", e);
    window.firebaseAPI = { ready: false, error: e.message };
  }
} else {
  window.firebaseAPI = { ready: false, error: "Not configured" };
  console.log("[Stayhaus] Firebase not configured — using localStorage. Edit firebaseConfig in firebase.js to enable cloud sync.");
}
