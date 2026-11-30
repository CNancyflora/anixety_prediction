import { initializeApp, getApps, getApp } from "firebase/app";
import { getAnalytics, isSupported } from "firebase/analytics";
import { getAuth, browserSessionPersistence, setPersistence } from "firebase/auth";
import { getFirestore } from "firebase/firestore";
import { getStorage } from "firebase/storage";

const firebaseConfig = {
  apiKey: "AIzaSyDt3vmuzs1ldHqOhUGOOXeYX8IeiDTj0FA",
  authDomain: "calmhire-ai.firebaseapp.com",
  projectId: "calmhire-ai",
  storageBucket: "calmhire-ai.firebasestorage.app",
  messagingSenderId: "525918837426",
  appId: "1:525918837426:web:87d129d6824274aa11c7ab",
  measurementId: "G-X13C5SE3Z3"
};

// Initialize Firebase only once
const app = !getApps().length ? initializeApp(firebaseConfig) : getApp();

// Initialize Auth
const auth = getAuth(app);

// ── PERSISTENCE FIX ────────────────────────────────────────────────────────
// Firebase defaults to browserLocalPersistence (IndexedDB), which survives
// browser restarts and automatically restores the previous user's session.
// This causes "auto sign-in" behavior when the app is reopened.
//
// We switch to browserSessionPersistence (sessionStorage):
//   • Session persists across page REFRESHES within the same tab ✅
//   • Session is CLEARED when the tab or browser is closed ✅
//   • Fresh browser open = no session = login page shows clean ✅
//   • signOut() still works normally ✅
// ──────────────────────────────────────────────────────────────────────────
if (typeof window !== "undefined") {
  setPersistence(auth, browserSessionPersistence).catch((err) => {
    console.warn("CalmHire: Failed to set auth persistence:", err);
  });
}

const db = getFirestore(app);
const storage = getStorage(app);

// Initialize Analytics conditionally (only on the client side where supported)
let analytics: any = null;
if (typeof window !== "undefined") {
  isSupported().then((supported) => {
    if (supported) {
      analytics = getAnalytics(app);
    }
  });
}

export { app, analytics, auth, db, storage };
