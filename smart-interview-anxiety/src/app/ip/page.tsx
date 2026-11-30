"use client";
import { useEffect, useState } from "react";
import Link from "next/link";

interface NetIp {
  name: string;
  ip: string;
  url: string;
}

export default function MobileConnectPage() {
  const [ips, setIps] = useState<NetIp[]>([]);
  const [loading, setLoading] = useState(true);
  const [copied, setCopied] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/ip")
      .then((res) => res.json())
      .then((data) => {
        setIps(data.ips || []);
        setLoading(false);
      })
      .catch(() => setLoading(false));
  }, []);

  const copyToClipboard = (text: string) => {
    navigator.clipboard.writeText(text);
    setCopied(text);
    setTimeout(() => setCopied(null), 2500);
  };

  return (
    <div style={{ minHeight: "100vh", background: "#0a0d14", color: "#f3f4f6", padding: "40px 20px", fontFamily: "system-ui, -apple-system, sans-serif" }}>
      <div style={{ maxWidth: 640, margin: "0 auto", background: "#111827", borderRadius: 16, border: "1px solid #1f2937", padding: 32, boxShadow: "0 20px 25px -5px rgba(0,0,0,0.5)" }}>
        
        {/* Header */}
        <div style={{ textAlign: "center", marginBottom: 28 }}>
          <div style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 56, height: 56, borderRadius: 16, background: "rgba(99, 102, 241, 0.15)", color: "#818cf8", marginBottom: 16 }}>
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="5" y="2" width="14" height="20" rx="2" ry="2" />
              <line x1="12" y1="18" x2="12.01" y2="18" />
            </svg>
          </div>
          <h1 style={{ fontSize: 24, fontWeight: 800, margin: "0 0 8px 0", color: "#ffffff" }}>
            Connect Your Mobile Phone
          </h1>
          <p style={{ fontSize: 14, color: "#9ca3af", margin: 0 }}>
            Scan the QR code below or type the address in your phone's browser
          </p>
        </div>

        {loading ? (
          <div style={{ textAlign: "center", padding: 40, color: "#9ca3af" }}>
            Detecting local network addresses...
          </div>
        ) : ips.length === 0 ? (
          <div style={{ padding: 20, background: "rgba(239, 68, 68, 0.1)", border: "1px solid rgba(239, 68, 68, 0.3)", borderRadius: 12, textAlign: "center" }}>
            <p style={{ color: "#f87171", fontWeight: 600, margin: "0 0 8px 0" }}>No Active Local Network IP Detected</p>
            <p style={{ fontSize: 13, color: "#9ca3af", margin: 0 }}>
              Make sure your laptop is connected to Wi-Fi or your mobile phone's hotspot.
            </p>
          </div>
        ) : (
          <div>
            {ips.map((item, index) => {
              const qrUrl = `https://api.qrserver.com/v1/create-qr-code/?size=220x220&data=${encodeURIComponent(item.url)}&bgcolor=111827&color=ffffff&margin=10`;
              return (
                <div key={index} style={{ marginBottom: 24, background: "#1f2937", borderRadius: 14, padding: 24, border: "1px solid #374151", textAlign: "center" }}>
                  <div style={{ fontSize: 12, textTransform: "uppercase", letterSpacing: 1, color: "#818cf8", fontWeight: 700, marginBottom: 4 }}>
                    {item.name}
                  </div>

                  {/* QR Code Container */}
                  <div style={{ display: "inline-block", background: "#0a0d14", padding: 12, borderRadius: 12, border: "1px solid #374151", margin: "14px 0" }}>
                    <img
                      src={qrUrl}
                      alt={`Scan to open ${item.url}`}
                      width={200}
                      height={200}
                      style={{ display: "block", borderRadius: 8 }}
                    />
                  </div>

                  <p style={{ fontSize: 13, color: "#9ca3af", margin: "4px 0 14px 0" }}>
                    Point your phone camera at this QR code to open
                  </p>

                  {/* Direct Link */}
                  <div style={{ display: "flex", gap: 8, alignItems: "center", justifyContent: "center", background: "#111827", padding: "10px 14px", borderRadius: 10, border: "1px solid #374151" }}>
                    <code style={{ fontSize: 15, fontWeight: 700, color: "#38bdf8", wordBreak: "break-all" }}>
                      {item.url}
                    </code>
                    <button
                      onClick={() => copyToClipboard(item.url)}
                      style={{
                        padding: "6px 12px",
                        background: copied === item.url ? "#059669" : "#4f46e5",
                        color: "#fff",
                        border: "none",
                        borderRadius: 6,
                        fontSize: 12,
                        fontWeight: 600,
                        cursor: "pointer",
                        whiteSpace: "nowrap",
                        transition: "background 0.2s"
                      }}
                    >
                      {copied === item.url ? "Copied!" : "Copy URL"}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Quick Instructions */}
        <div style={{ marginTop: 24, paddingTop: 20, borderTop: "1px solid #1f2937", fontSize: 13, color: "#9ca3af", lineHeight: 1.6 }}>
          <div style={{ fontWeight: 700, color: "#e5e7eb", marginBottom: 8, display: "flex", alignItems: "center", gap: 6 }}>
            <span>⚡ Quick Checklist:</span>
          </div>
          <ol style={{ margin: 0, paddingLeft: 20 }}>
            <li>Ensure phone and laptop are on the <strong>same Wi-Fi network</strong> (or phone hotspot).</li>
            <li>Scan the QR code with your phone camera or type the blue URL in Chrome/Safari.</li>
            <li>Tap <strong>"Install"</strong> or <strong>"Add to Home Screen"</strong> in your phone browser to use it like a native mobile app!</li>
          </ol>
        </div>

        {/* Back Link */}
        <div style={{ textAlign: "center", marginTop: 24 }}>
          <Link href="/login" style={{ color: "#818cf8", fontSize: 13, textDecoration: "none", fontWeight: 600 }}>
            ← Back to CalmHire App
          </Link>
        </div>

      </div>
    </div>
  );
}
