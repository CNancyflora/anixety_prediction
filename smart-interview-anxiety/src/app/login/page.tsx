"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useEffect } from "react";
import {
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged,
  fetchSignInMethodsForEmail,
  sendEmailVerification,
  GoogleAuthProvider,
  signInWithPopup,
} from "firebase/auth";
import { auth, db } from "@/lib/firebase";
import { collection, query, where, getDocs, limit, doc, getDoc } from "firebase/firestore";
import { clearAllCache, saveProfile } from "@/lib/storage";
import type { UserProfile } from "@/types";

type AuthState = "checking" | "ready";

export default function LoginPage() {
  const router = useRouter();
  const [authState, setAuthState] = useState<AuthState>("checking");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    // The login page is always a "start fresh" screen.
    // If Firebase has any existing session (e.g. from the same browser tab session),
    // sign it out immediately before showing the form.
    // This prevents the previous user's data from leaking into a new login.
    const unsub = onAuthStateChanged(auth, async (user) => {
      unsub(); // Only check once
      if (user) {
        // There is an active session — sign it out silently so the user
        // sees a clean login form and must authenticate explicitly.
        try {
          await signOut(auth);
          clearAllCache();
        } catch {
          // Ignore sign-out errors
        }
      }
      setAuthState("ready");
    });

    return () => unsub();
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setLoading(true);

    const normalizedEmail = email.trim().toLowerCase();

    // Check if account is genuinely registered before reporting status
    let isRegistered = false;
    let checkSucceeded = false;
    try {
      const methods = await fetchSignInMethodsForEmail(auth, normalizedEmail);
      if (methods && methods.length > 0) {
        isRegistered = true;
        checkSucceeded = true;
      }
    } catch {
      // Handled if email enumeration protection is active
    }

    if (!isRegistered) {
      try {
        const userQ = query(collection(db, "users"), where("email", "==", normalizedEmail), limit(1));
        const userSnap = await getDocs(userQ);
        checkSucceeded = true;
        if (!userSnap.empty) {
          isRegistered = true;
        } else if (email.trim() !== normalizedEmail) {
          const rawQ = query(collection(db, "users"), where("email", "==", email.trim()), limit(1));
          const rawSnap = await getDocs(rawQ);
          if (!rawSnap.empty) isRegistered = true;
        }
      } catch {
        // Firestore unauthenticated read may be blocked by security rules
      }
    }

    try {
      const cred = await signInWithEmailAndPassword(auth, normalizedEmail, password);
      if (!cred.user.emailVerified) {
        try {
          await sendEmailVerification(cred.user);
        } catch {}
        await signOut(auth);
        clearAllCache();
        setError("Please verify your email address before logging in. A new verification link has been sent to your email.");
        return;
      }
      // Ensure profile exists under users/{uid} if created on another platform
      try {
        const existing = await getDoc(doc(db, "users", cred.user.uid));
        if (!existing.exists()) {
          await saveProfile(cred.user.uid, {
            uid: cred.user.uid,
            fullName: cred.user.displayName || normalizedEmail.split("@")[0],
            email: normalizedEmail,
            education: "",
            college: "",
            targetRole: "General",
            experienceLevel: "fresher",
            interviewGoal: "",
            createdAt: new Date().toISOString(),
          });
        }
      } catch {}
      // Navigate to dashboard — history/data will be fetched fresh for this user
      router.replace("/dashboard");
    } catch (err: any) {
      const code = err.code || "";
      if (code.includes("user-not-found")) {
        setError("No account found with this email. Please create an account.");
      } else if (code.includes("wrong-password")) {
        setError("Incorrect password. Please try again.");
      } else if (code.includes("invalid-credential")) {
        if (isRegistered) {
          setError("Incorrect password. Please try again.");
        } else if (checkSucceeded) {
          setError("No account found with this email. Please create an account.");
        } else {
          setError("Incorrect email or password. Please check your details or use Continue with Google.");
        }
      } else if (code.includes("too-many-requests")) {
        setError("Too many attempts. Please try again later.");
      } else {
        setError("Login failed. Please check your details and try again.");
      }
    } finally {
      setLoading(false);
    }
  };

  const handleGoogleSignIn = async () => {
    setError("");
    setLoading(true);
    try {
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: "select_account" });
      const cred = await signInWithPopup(auth, provider);
      const u = cred.user;
      const userRef = doc(db, "users", u.uid);
      const existing = await getDoc(userRef);
      if (!existing.exists()) {
        const profile: UserProfile = {
          uid: u.uid,
          fullName: u.displayName || (u.email ? u.email.split("@")[0] : "User"),
          email: (u.email || "").toLowerCase(),
          education: "",
          college: "",
          targetRole: "General",
          experienceLevel: "fresher",
          interviewGoal: "",
          createdAt: new Date().toISOString(),
        };
        await saveProfile(u.uid, profile);
      }
      router.replace("/dashboard");
    } catch (err: any) {
      const code = err.code || "";
      if (code.includes("popup-closed-by-user")) {
        setError("Google Sign-In was cancelled.");
      } else if (code.includes("popup-blocked")) {
        setError("Popup was blocked by your browser. Please allow popups for this site and try again.");
      } else if (code.includes("unauthorized-domain")) {
        setError("This domain is not authorized for Google Sign-In in Firebase Authentication.");
      } else if (code.includes("operation-not-allowed")) {
        setError("Google Sign-In is not enabled in Firebase Authentication.");
      } else if (code.includes("account-exists-with-different-credential")) {
        setError("An account already exists with this email using a different sign-in method.");
      } else {
        setError(err.message || "Google Sign-In failed. Please try again.");
      }
    } finally {
      setLoading(false);
    }
  };

  // Show loading spinner while we check (and possibly clear) the existing session
  if (authState === "checking") {
    return (
      <div className="auth-page">
        <div
          className="auth-card"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            minHeight: 200,
          }}
        >
          <div className="spinner spinner-lg" />
        </div>
      </div>
    );
  }

  // Auth cleared / no session — show fresh login form
  return (
    <div className="auth-page">
      <div className="auth-card">
        <div className="auth-logo">
          <div className="auth-logo-name">CalmHire</div>
          <div className="auth-logo-tag">
            Prepare Better. Speak Confidently. Interview Ready.
          </div>
        </div>

        <h2
          style={{
            fontSize: 20,
            fontWeight: 700,
            marginBottom: 20,
            color: "var(--text)",
          }}
        >
          Sign in to your account
        </h2>

        {error && (
          <div className="alert alert-danger" style={{ marginBottom: 16 }}>
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={2}
            >
              <circle cx="12" cy="12" r="10" />
              <line x1="12" y1="8" x2="12" y2="12" />
              <line x1="12" y1="16" x2="12.01" y2="16" />
            </svg>
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit}>
          <div className="form-group">
            <label className="form-label">Email address</label>
            <input
              type="email"
              className="form-input"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              autoComplete="email"
            />
          </div>
          <div className="form-group">
            <label className="form-label">Password</label>
            <input
              type="password"
              className="form-input"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Your password"
              autoComplete="current-password"
            />
          </div>

          <div
            style={{ textAlign: "right", marginBottom: 20, marginTop: -8 }}
          >
            <Link
              href="/forgot-password"
              style={{ fontSize: 13, color: "var(--blue)", fontWeight: 500 }}
            >
              Forgot password?
            </Link>
          </div>

          <button
            type="submit"
            className="btn btn-primary btn-full btn-lg"
            disabled={loading}
          >
            {loading ? (
              <>
                <span className="spinner" /> Signing in…
              </>
            ) : (
              "Sign In"
            )}
          </button>
        </form>

        <div className="divider-text" style={{ margin: "20px 0" }}>
          or
        </div>

        <button
          type="button"
          onClick={handleGoogleSignIn}
          disabled={loading}
          className="btn btn-full btn-lg"
          style={{
            background: "#fff",
            color: "var(--text)",
            border: "1px solid var(--border, #CBD5E1)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: 10,
            marginBottom: 16,
            fontWeight: 600,
          }}
        >
          <svg width="18" height="18" viewBox="0 0 24 24">
            <path fill="#4285F4" d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17z"/>
            <path fill="#34A853" d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.14C3.26 21.3 7.31 24 12 24z"/>
            <path fill="#FBBC05" d="M5.28 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.99-3.14z"/>
            <path fill="#EA4335" d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.99 3.14c.95-2.85 3.6-4.96 6.72-4.96z"/>
          </svg>
          Continue with Google
        </button>

        <p style={{ textAlign: "center", fontSize: 14, color: "var(--text-2)" }}>
          Don&apos;t have an account?{" "}
          <Link href="/register" style={{ color: "var(--blue)", fontWeight: 600 }}>
            Create one
          </Link>
        </p>
      </div>
    </div>
  );
}
