import type { Metadata } from "next";
import "./globals.css";
import InstallPrompt from "@/components/InstallPrompt";

export const metadata: Metadata = {
  title: "CalmHire – Prepare Better. Speak Confidently. Interview Ready.",
  description: "CalmHire is a professional interview preparation platform. Practice self-introduction, speaking performance, HR questions, and mock interviews with real performance tracking.",
  manifest: "/manifest.json",
  appleWebApp: {
    capable: true,
    statusBarStyle: "black-translucent",
    title: "CalmHire",
  },
};

export const viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  themeColor: "#0a0d14",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head>
        <link rel="apple-touch-icon" href="/logo.png" />
      </head>
      <body suppressHydrationWarning>
        <InstallPrompt />
        {children}
      </body>
    </html>
  );
}
