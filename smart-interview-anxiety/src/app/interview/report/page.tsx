"use client";
/**
 * Legacy report page — no longer used.
 * The real per-session report lives at /interview/report/[id].
 * This redirect prevents the page from showing stale localStorage data.
 */
import { useEffect } from "react";
import { useRouter } from "next/navigation";

export default function LegacyReportRedirect() {
  const router = useRouter();
  useEffect(() => {
    router.replace("/history");
  }, [router]);
  return null;
}
