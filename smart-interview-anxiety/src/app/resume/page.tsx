"use client";
import AppLayout from "@/components/AppLayout";
import { useEffect, useRef, useState } from "react";
import { onAuthStateChanged } from "firebase/auth";
import { auth } from "@/lib/firebase";
import { saveResumeReport, getResumeReports, deleteResumeReport, newId } from "@/lib/storage";
import type { ResumeReport } from "@/types";

type Stage = "upload" | "processing" | "result" | "history";

const MAX_MB = 10;
const MAX_BYTES = MAX_MB * 1024 * 1024;

export default function ResumeAnalyzerPage() {
  const [uid, setUid] = useState<string | null>(null);
  const [stage, setStage] = useState<Stage>("upload");
  const [file, setFile] = useState<File | null>(null);
  const [targetRole, setTargetRole] = useState("Software Developer");
  const [jobDescription, setJobDescription] = useState("");
  const [processStep, setProcessStep] = useState(0);
  const [error, setError] = useState<{ main: string; reason?: string } | null>(null);
  const [report, setReport] = useState<ResumeReport | null>(null);
  const [history, setHistory] = useState<ResumeReport[]>([]);

  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (u) => {
      if (u) {
        setUid(u.uid);
        setHistory(getResumeReports(u.uid));
      }
    });
    return unsub;
  }, []);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (!f) return;
    if (!f.name.match(/\.(pdf|doc|docx)$/i)) {
      setError({ main: "Unsupported file type. Please upload a PDF, DOC, or DOCX file." });
      setFile(null);
      return;
    }
    if (f.size > MAX_BYTES) {
      setError({ main: `File too large (${(f.size / 1024 / 1024).toFixed(1)} MB). Maximum allowed size is ${MAX_MB} MB.` });
      setFile(null);
      return;
    }
    if (f.size === 0) {
      setError({ main: "The selected file is empty." });
      setFile(null);
      return;
    }
    setFile(f);
    setError(null);
  };

  const startAnalysis = async () => {
    if (!file) return;
    setStage("processing");
    setProcessStep(0);
    setError(null);

    try {
      const formData = new FormData();
      formData.append("file", file);
      formData.append("targetRole", targetRole);
      if (jobDescription.trim()) formData.append("jobDescription", jobDescription.trim());

      const stepInterval = setInterval(() => {
        setProcessStep((s) => Math.min(s + 1, 3));
      }, 800);

      const res = await fetch("/api/analyze-resume", { method: "POST", body: formData });
      clearInterval(stepInterval);
      setProcessStep(4);

      const data = await res.json();

      if (!res.ok) {
        setError({ main: data.error || "Analysis failed.", reason: data.reason });
        setStage("upload");
        return;
      }

      const finalReport: ResumeReport = {
        id: newId(),
        userId: uid || "guest",
        fileName: file.name,
        targetRole,
        uploadDate: new Date().toISOString(),
        ...data.report,
      };

      setReport(finalReport);
      if (uid) {
        await saveResumeReport(uid, finalReport);
        setHistory(getResumeReports(uid));
      }
      setStage("result");
    } catch {
      setError({ main: "Network error. Please check your connection and try again." });
      setStage("upload");
    }
  };

  const reset = () => {
    setFile(null);
    setReport(null);
    setError(null);
    setStage("upload");
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const handleDelete = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (confirm("Delete this resume analysis?")) {
      if (uid) {
        deleteResumeReport(uid, id);
        setHistory(getResumeReports(uid));
      }
    }
  };

  return (
    <AppLayout>
      <div className="page-wrap" style={{ maxWidth: 760 }}>
        {/* Header */}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 28 }}>
          <div>
            <h1 className="page-title">Resume Analyzer</h1>
            <p className="page-subtitle">ATS compatibility check based on your actual resume content.</p>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              className={`btn btn-sm ${stage === "upload" || stage === "result" ? "btn-primary" : "btn-outline"}`}
              onClick={() => (stage === "result" ? reset() : setStage("upload"))}
              disabled={stage === "processing"}
            >
              New Upload
            </button>
            <button
              className={`btn btn-sm ${stage === "history" ? "btn-primary" : "btn-outline"}`}
              onClick={() => setStage("history")}
              disabled={stage === "processing"}
            >
              History
            </button>
          </div>
        </div>

        {/* Error */}
        {error && (
          <div className="alert alert-danger" style={{ marginBottom: 20 }}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
              <circle cx="12" cy="12" r="10" /><line x1="12" y1="8" x2="12" y2="12" /><line x1="12" y1="16" x2="12.01" y2="16" />
            </svg>
            <div>
              <div style={{ fontWeight: 700 }}>{error.main}</div>
              {error.reason && <div style={{ marginTop: 4, fontSize: 13, opacity: 0.85 }}>{error.reason}</div>}
            </div>
          </div>
        )}

        {/* ── UPLOAD ───────────────────────────────────────── */}
        {stage === "upload" && (
          <div className="card">
            <div className="card-body">
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16, marginBottom: 24 }}>
                <div className="form-group" style={{ margin: 0 }}>
                  <label className="form-label">Target Job Role</label>
                  <input
                    className="form-input"
                    value={targetRole}
                    onChange={(e) => setTargetRole(e.target.value)}
                    placeholder="e.g. Software Developer"
                  />
                </div>
                <div className="form-group" style={{ margin: 0 }}>
                  <label className="form-label">Job Description (optional)</label>
                  <textarea
                    className="form-input"
                    value={jobDescription}
                    onChange={(e) => setJobDescription(e.target.value)}
                    placeholder="Paste the job description to get a JD match score"
                    rows={3}
                    style={{ resize: "vertical", minHeight: 42 }}
                  />
                </div>
              </div>

              {/* Drop zone */}
              <div
                style={{
                  border: `2px dashed ${file ? "var(--blue)" : "var(--border)"}`,
                  borderRadius: 10,
                  padding: "36px 24px",
                  textAlign: "center",
                  background: file ? "var(--blue-50)" : "var(--bg)",
                  transition: "all 0.2s",
                }}
              >
                <div style={{ fontSize: 32, marginBottom: 12 }}>📄</div>
                {!file ? (
                  <>
                    <div style={{ fontWeight: 600, fontSize: 15, marginBottom: 6 }}>Upload your resume</div>
                    <div style={{ fontSize: 13, color: "var(--text-2)", marginBottom: 20 }}>
                      PDF, DOC, or DOCX · Max {MAX_MB} MB
                    </div>
                    <input
                      type="file"
                      accept=".pdf,.doc,.docx,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                      ref={fileInputRef}
                      onChange={handleFileChange}
                      style={{ display: "none" }}
                      id="resume-upload"
                    />
                    <label htmlFor="resume-upload" className="btn btn-outline" style={{ cursor: "pointer" }}>
                      Select File
                    </label>
                  </>
                ) : (
                  <>
                    <div style={{ fontWeight: 600, fontSize: 14, marginBottom: 4, color: "var(--blue)" }}>
                      {file.name}
                    </div>
                    <div style={{ fontSize: 12, color: "var(--text-2)", marginBottom: 16 }}>
                      {(file.size / 1024).toFixed(0)} KB
                    </div>
                    <div style={{ display: "flex", gap: 10, justifyContent: "center" }}>
                      <button className="btn btn-primary btn-lg" onClick={startAnalysis}>
                        Analyze Resume
                      </button>
                      <button className="btn btn-outline" onClick={reset}>
                        Remove
                      </button>
                    </div>
                  </>
                )}
              </div>

              <div style={{ fontSize: 12, color: "var(--text-3)", marginTop: 12, textAlign: "center" }}>
                Your resume content is used only for analysis and is not stored on our servers.
              </div>
            </div>
          </div>
        )}

        {/* ── PROCESSING ───────────────────────────────────── */}
        {stage === "processing" && (
          <div className="card">
            <div className="card-body" style={{ padding: "60px 40px" }}>
              <div style={{ maxWidth: 300, margin: "0 auto" }}>
                {[
                  "Uploading resume…",
                  "Extracting text from document…",
                  "Validating resume content…",
                  "Analyzing structure & keywords…",
                ].map((label, i) => (
                  <div key={i} style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 16 }}>
                    {processStep > i ? (
                      <span style={{ color: "var(--green)", fontWeight: 700 }}>✓</span>
                    ) : processStep === i ? (
                      <span className="spinner" />
                    ) : (
                      <span style={{ width: 16 }} />
                    )}
                    <span style={{ color: processStep >= i ? "var(--text)" : "var(--text-3)", fontSize: 14 }}>
                      {label}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* ── RESULT ───────────────────────────────────────── */}
        {stage === "result" && report && (
          <div>
            {/* Score Card */}
            <div className="card" style={{ marginBottom: 20 }}>
              <div className="card-body" style={{ display: "flex", alignItems: "center", gap: 24, flexWrap: "wrap" }}>
                {/* ATS Score */}
                <div style={{ textAlign: "center", padding: "12px 24px", borderRight: "1px solid var(--border)", minWidth: 140 }}>
                  <div className="label-cap" style={{ marginBottom: 6 }}>ATS Score</div>
                  <div
                    style={{
                      fontSize: 52,
                      fontWeight: 800,
                      lineHeight: 1,
                      color: report.atsScore >= 75 ? "var(--green)" : report.atsScore >= 55 ? "var(--amber)" : "var(--red)",
                    }}
                  >
                    {report.atsScore}
                    <span style={{ fontSize: 22, color: "var(--text-3)" }}>/100</span>
                  </div>
                  <div style={{ fontSize: 12, color: "var(--text-2)", marginTop: 6, fontWeight: 600 }}>
                    {report.atsScore >= 85 ? "Excellent" : report.atsScore >= 70 ? "Good" : report.atsScore >= 55 ? "Needs Work" : "Poor"}
                  </div>
                </div>

                {/* JD Match Score (if available) */}
                {report.jobDescriptionMatch && (
                  <div style={{ textAlign: "center", padding: "12px 24px", borderRight: "1px solid var(--border)", minWidth: 140 }}>
                    <div className="label-cap" style={{ marginBottom: 6 }}>JD Match Score</div>
                    <div
                      style={{
                        fontSize: 52,
                        fontWeight: 800,
                        lineHeight: 1,
                        color: report.jobDescriptionMatch.matchScore >= 60 ? "var(--green)" : report.jobDescriptionMatch.matchScore >= 40 ? "var(--amber)" : "var(--red)",
                      }}
                    >
                      {report.jobDescriptionMatch.matchScore}
                      <span style={{ fontSize: 22, color: "var(--text-3)" }}>%</span>
                    </div>
                    <div style={{ fontSize: 12, color: "var(--text-2)", marginTop: 6, fontWeight: 600 }}>JD Keyword Match</div>
                  </div>
                )}

                <div style={{ flex: 1 }}>
                  <div style={{ fontWeight: 600, fontSize: 15, marginBottom: 6 }}>{report.fileName}</div>
                  <div style={{ fontSize: 13, color: "var(--text-2)", marginBottom: 3 }}>Target Role: <strong>{report.targetRole}</strong></div>
                  {report.wordCount && <div style={{ fontSize: 13, color: "var(--text-2)", marginBottom: 3 }}>Word Count: ~{report.wordCount}</div>}
                  <div style={{ fontSize: 12, color: "var(--text-3)" }}>Analyzed: {new Date(report.uploadDate).toLocaleDateString("en-IN")}</div>
                  <div style={{ fontSize: 12, color: "var(--green)", marginTop: 4, fontWeight: 600 }}>{report.resumeValidationResult}</div>
                </div>
              </div>
            </div>

            <div className="grid-2">
              {/* Left column */}
              <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
                {/* Contact Info */}
                <div className="card">
                  <div className="card-header"><span className="section-title">Contact Details</span></div>
                  <div className="card-body">
                    {[
                      { key: "email", label: "Email address" },
                      { key: "phone", label: "Phone number" },
                      { key: "linkedin", label: "LinkedIn profile" },
                      { key: "github", label: "GitHub profile" },
                    ].map(({ key, label }) => (
                      <div key={key} style={{ display: "flex", alignItems: "center", gap: 10, padding: "7px 0", borderBottom: "1px solid var(--border)" }}>
                        <span style={{ fontWeight: 700, color: report.contactInformation[key] ? "var(--green)" : "var(--text-3)" }}>
                          {report.contactInformation[key] ? "✓" : "–"}
                        </span>
                        <span style={{ fontSize: 13.5, color: report.contactInformation[key] ? "var(--text)" : "var(--text-3)" }}>{label}</span>
                        <span style={{ marginLeft: "auto", fontSize: 11, fontWeight: 700, color: report.contactInformation[key] ? "var(--green)" : "var(--text-3)" }}>
                          {report.contactInformation[key] ? "DETECTED" : "NOT FOUND"}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Resume Sections */}
                <div className="card">
                  <div className="card-header"><span className="section-title">Resume Sections</span></div>
                  <div className="card-body">
                    {Object.entries(report.detectedSections).map(([sec, status]) => (
                      <div key={sec} style={{ display: "flex", alignItems: "center", gap: 10, padding: "7px 0", borderBottom: "1px solid var(--border)" }}>
                        <span style={{ fontWeight: 700, color: status === "PRESENT" ? "var(--green)" : "var(--amber)" }}>
                          {status === "PRESENT" ? "✓" : "⚠"}
                        </span>
                        <span style={{ fontSize: 13.5 }}>{sec}</span>
                        <span style={{ marginLeft: "auto", fontSize: 11, fontWeight: 700, color: status === "PRESENT" ? "var(--green)" : "var(--text-3)" }}>{status}</span>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Keywords */}
                <div className="card">
                  <div className="card-header">
                    <span className="section-title">Role Keywords — {report.keywordMatches.matchPercentage}% match</span>
                  </div>
                  <div className="card-body">
                    <div className="label-cap" style={{ marginBottom: 8, color: "var(--green)" }}>Detected in your resume</div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 16 }}>
                      {report.keywordMatches.detectedKeywords.length > 0
                        ? report.keywordMatches.detectedKeywords.map((k) => (
                            <span key={k} className="tag" style={{ background: "var(--green-bg)", color: "var(--green)", border: "1px solid var(--green-border)" }}>{k}</span>
                          ))
                        : <span style={{ fontSize: 13, color: "var(--text-3)" }}>None detected</span>}
                    </div>
                    <div className="label-cap" style={{ marginBottom: 8, color: "var(--amber)" }}>Missing (consider adding if applicable)</div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                      {report.keywordMatches.missingKeywords.length > 0
                        ? report.keywordMatches.missingKeywords.map((k) => (
                            <span key={k} className="tag" style={{ background: "var(--bg)", color: "var(--text-2)", border: "1px solid var(--border)" }}>{k}</span>
                          ))
                        : <span style={{ fontSize: 13, color: "var(--green)" }}>All targeted keywords detected!</span>}
                    </div>
                  </div>
                </div>

                {/* JD Keyword Match (if present) */}
                {report.jobDescriptionMatch && (
                  <div className="card">
                    <div className="card-header">
                      <span className="section-title">JD Match — {report.jobDescriptionMatch.matchScore}%</span>
                    </div>
                    <div className="card-body">
                      <div className="label-cap" style={{ marginBottom: 8, color: "var(--green)" }}>Matched JD keywords</div>
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 16 }}>
                        {report.jobDescriptionMatch.matchedKeywords.map((k) => (
                          <span key={k} className="tag" style={{ background: "var(--green-bg)", color: "var(--green)", border: "1px solid var(--green-border)" }}>{k}</span>
                        ))}
                      </div>
                      <div className="label-cap" style={{ marginBottom: 8, color: "var(--amber)" }}>JD keywords not found in resume</div>
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                        {report.jobDescriptionMatch.missingKeywords.map((k) => (
                          <span key={k} className="tag" style={{ background: "var(--bg)", color: "var(--text-2)", border: "1px solid var(--border)" }}>{k}</span>
                        ))}
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* Right column */}
              <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
                {/* Formatting */}
                <div className="card">
                  <div className="card-header"><span className="section-title">Formatting Findings</span></div>
                  <div className="card-body">
                    {report.formattingFindings.map((f, i) => (
                      <div key={i} style={{ display: "flex", gap: 10, padding: "8px 0", borderBottom: i < report.formattingFindings.length - 1 ? "1px solid var(--border)" : "none" }}>
                        <span style={{ fontWeight: 700, color: f.ok ? "var(--green)" : f.warn ? "var(--amber)" : "var(--red)", flexShrink: 0 }}>
                          {f.ok ? "✓" : f.warn ? "⚠" : "✗"}
                        </span>
                        <div>
                          <div style={{ fontSize: 13.5, fontWeight: 600 }}>{f.label}</div>
                          <div style={{ fontSize: 12.5, color: "var(--text-2)", marginTop: 2 }}>{f.desc}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Feedback */}
                <div className="card">
                  <div className="card-header"><span className="section-title">Feedback</span></div>
                  <div className="card-body">
                    <div className="label-cap" style={{ marginBottom: 8, color: "var(--green)" }}>Strengths</div>
                    <ul style={{ paddingLeft: 20, margin: "0 0 16px", fontSize: 13.5, color: "var(--text-2)" }}>
                      {report.strengths.length > 0
                        ? report.strengths.map((s, i) => <li key={i} style={{ marginBottom: 5 }}>{s}</li>)
                        : <li>No notable strengths detected — ensure core sections are present.</li>}
                    </ul>
                    <div className="label-cap" style={{ marginBottom: 8, color: "var(--amber)" }}>Areas to Improve</div>
                    <ul style={{ paddingLeft: 20, margin: 0, fontSize: 13.5, color: "var(--text-2)" }}>
                      {report.improvements.length > 0
                        ? report.improvements.map((s, i) => <li key={i} style={{ marginBottom: 5 }}>{s}</li>)
                        : <li>No major issues found.</li>}
                    </ul>
                  </div>
                </div>

                {/* Score breakdown */}
                <details style={{ fontSize: 13, color: "var(--text-2)" }}>
                  <summary style={{ cursor: "pointer", fontWeight: 600, color: "var(--blue)", padding: "8px 0" }}>
                    How was my ATS score calculated?
                  </summary>
                  <div style={{ marginTop: 8, padding: 16, background: "var(--bg)", borderRadius: 8, border: "1px solid var(--border)" }}>
                    {[
                      ["Contact Info", report.scoreBreakdown.contactInformation, 10],
                      ["Section Headings", report.scoreBreakdown.sectionHeadings, 10],
                      ["Document Structure", report.scoreBreakdown.structure, 15],
                      ["Text Extractability", report.scoreBreakdown.textExtractability, 15],
                      ["Formatting", report.scoreBreakdown.formatting, 15],
                      ["Role Keywords", report.scoreBreakdown.targetKeywords, 15],
                      ["Exp / Projects", report.scoreBreakdown.experienceProjects, 10],
                      ["Readability", report.scoreBreakdown.readability, 10],
                    ].map(([label, score, max]) => (
                      <div key={label as string} style={{ display: "flex", justifyContent: "space-between", marginBottom: 6 }}>
                        <span>{label}</span>
                        <span style={{ fontWeight: 600, color: (score as number) >= (max as number) * 0.7 ? "var(--green)" : "var(--amber)" }}>
                          {score}/{max}
                        </span>
                      </div>
                    ))}
                    <div style={{ display: "flex", justifyContent: "space-between", marginTop: 10, paddingTop: 10, borderTop: "1px solid var(--border)", fontWeight: 700, color: "var(--text)" }}>
                      <span>TOTAL</span><span>{report.atsScore}/100</span>
                    </div>
                  </div>
                </details>
              </div>
            </div>
          </div>
        )}

        {/* ── HISTORY ──────────────────────────────────────── */}
        {stage === "history" && (
          <div className="card">
            <div className="card-header"><span className="section-title">Resume Analysis History</span></div>
            <div className="card-body">
              {history.length === 0 ? (
                <div style={{ textAlign: "center", padding: "40px 0", color: "var(--text-3)", fontSize: 14 }}>
                  No resume analysis history yet. Upload your first resume to get started.
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  {history.map((r) => (
                    <div key={r.id} style={{ display: "flex", alignItems: "center", gap: 16, padding: 16, border: "1px solid var(--border)", borderRadius: 8 }}>
                      <div style={{ fontSize: 24 }}>📄</div>
                      <div style={{ flex: 1 }}>
                        <div style={{ fontWeight: 600, fontSize: 14 }}>{r.fileName}</div>
                        <div style={{ fontSize: 12.5, color: "var(--text-2)", marginTop: 2 }}>
                          {r.targetRole} · ATS: <strong>{r.atsScore}/100</strong>
                          {r.jobDescriptionMatch && <> · JD Match: <strong>{r.jobDescriptionMatch.matchScore}%</strong></>}
                        </div>
                        <div style={{ fontSize: 11, color: "var(--text-3)", marginTop: 4 }}>
                          {new Date(r.uploadDate).toLocaleDateString("en-IN")}
                        </div>
                      </div>
                      <div style={{ display: "flex", gap: 8 }}>
                        <button className="btn btn-primary btn-sm" onClick={() => { setReport(r); setStage("result"); }}>View</button>
                        <button
                          className="btn btn-outline btn-sm"
                          style={{ color: "var(--red)", borderColor: "var(--red-border)" }}
                          onClick={(e) => handleDelete(r.id, e)}
                        >
                          Delete
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </AppLayout>
  );
}
