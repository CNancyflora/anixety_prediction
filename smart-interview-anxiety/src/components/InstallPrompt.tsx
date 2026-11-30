"use client";
import { useEffect, useState } from "react";

export default function InstallPrompt() {
  const [deferredPrompt, setDeferredPrompt] = useState<any>(null);
  const [showBanner, setShowBanner] = useState(false);
  const [isStandalone, setIsStandalone] = useState(false);

  useEffect(() => {
    // Check if already running in standalone (installed app) mode
    if (window.matchMedia("(display-mode: standalone)").matches || (window.navigator as any).standalone) {
      setIsStandalone(true);
      return;
    }

    const handler = (e: any) => {
      e.preventDefault();
      setDeferredPrompt(e);
      setShowBanner(true);
    };

    window.addEventListener("beforeinstallprompt", handler);

    // Show banner on mobile devices even if beforeinstallprompt hasn't fired yet
    const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
    if (isMobile) {
      setShowBanner(true);
    }

    return () => window.removeEventListener("beforeinstallprompt", handler);
  }, []);

  const handleInstallClick = async () => {
    if (deferredPrompt) {
      deferredPrompt.prompt();
      const { outcome } = await deferredPrompt.userChoice;
      if (outcome === "accepted") {
        setShowBanner(false);
      }
      setDeferredPrompt(null);
    } else {
      alert("To install CalmHire:\n\n• On Android (Chrome): Tap the 3 dots (⋮) in top-right > 'Install App' or 'Add to Home screen'.\n• On iPhone (Safari): Tap Share (square with arrow) > 'Add to Home Screen'.");
    }
  };

  if (isStandalone || !showBanner) return null;

  return (
    <div
      style={{
        background: "linear-gradient(135deg, #4f46e5 0%, #3730a3 100%)",
        color: "#fff",
        padding: "10px 16px",
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        borderRadius: 12,
        marginBottom: 16,
        boxShadow: "0 4px 12px rgba(79, 70, 229, 0.3)",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <span style={{ fontSize: 20 }}>📲</span>
        <div>
          <div style={{ fontWeight: 700, fontSize: 13 }}>Download CalmHire App</div>
          <div style={{ fontSize: 11, opacity: 0.85 }}>Install on your phone home screen</div>
        </div>
      </div>
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <a
          href="/app-debug.apk"
          download="CalmHire.apk"
          style={{
            background: "#ffffff",
            color: "#4f46e5",
            textDecoration: "none",
            borderRadius: 8,
            padding: "8px 14px",
            fontSize: 12,
            fontWeight: 700,
            display: "inline-flex",
            alignItems: "center",
            gap: 4,
          }}
        >
          ⬇️ Download APK
        </a>
        <button
          onClick={() => setShowBanner(false)}
          style={{
            background: "transparent",
            color: "rgba(255,255,255,0.7)",
            border: "none",
            fontSize: 16,
            cursor: "pointer",
            padding: "4px 8px",
          }}
        >
          ✕
        </button>
      </div>
    </div>
  );
}
