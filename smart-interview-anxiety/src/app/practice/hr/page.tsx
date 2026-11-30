"use client";
import AppLayout from "@/components/AppLayout";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { onAuthStateChanged } from "firebase/auth";
import { auth } from "@/lib/firebase";
import { HR_PRACTICE_QUESTIONS } from "@/lib/questions";
import {
  AudioAnalyzer,
  computeAudioMetrics,
  computeTranscriptMetrics,
  mergeMetrics,
  computeSpeakingConfidence,
  createSpeechRecognizer,
  isSpeechRecognitionAvailable,
  evaluateHRAnswer,
  enumerateAudioInputDevices,
  getPhysicalAudioStream,
  type AudioDebugState,
} from "@/lib/speechAnalysis";
import { savePractice, newId } from "@/lib/storage";
import type { SpeechMetrics } from "@/types";

type Stage = "setup" | "recording" | "reviewing" | "done" | "error";

export default function HRPracticePage() {
  const [uid, setUid] = useState<string | null>(null);
  const [stage, setStage] = useState<Stage>("setup");
  const [qIndex, setQIndex] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const [volume, setVolume] = useState(0);
  const [transcript, setTranscript] = useState("");
  const [sessionMetrics, setSessionMetrics] = useState<{ q: typeof HR_PRACTICE_QUESTIONS[0]; metrics: SpeechMetrics; elapsed: number }[]>([]);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  // Audio hardware & live preview
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>("");
  const [preTestVolume, setPreTestVolume] = useState<number>(0);
  const [debugState, setDebugState] = useState<AudioDebugState | null>(null);
  const [showCalculation, setShowCalculation] = useState(false);

  const analyzerRef = useRef<AudioAnalyzer | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const timerRef = useRef<any>(null);
  const volTimerRef = useRef<any>(null);
  const recognizerRef = useRef<any>(null);
  const transcriptRef = useRef("");
  const transcriptConfRef = useRef<number | null>(null);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, u => { if (u) setUid(u.uid); });
    return unsub;
  }, []);

  // Enumerate audio input devices & prioritize physical mic
  useEffect(() => {
    enumerateAudioInputDevices().then(({ devices: devs, defaultPhysicalId }) => {
      setDevices(devs);
      if (defaultPhysicalId && !selectedDeviceId) {
        setSelectedDeviceId(defaultPhysicalId);
      }
    });
  }, [selectedDeviceId]);

  // Live microphone preview tester during setup stage
  useEffect(() => {
    let previewStream: MediaStream | null = null;
    let previewCtx: AudioContext | null = null;
    let previewInterval: any = null;

    if (stage === "setup") {
      const startPreview = async () => {
        try {
          previewStream = await getPhysicalAudioStream({ deviceId: selectedDeviceId || undefined });
          const devs = await navigator.mediaDevices.enumerateDevices();
          setDevices(devs.filter(d => d.kind === "audioinput"));

          const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
          previewCtx = new AudioCtx();
          if (previewCtx.state === "suspended") {
            previewCtx.resume().catch(() => {});
          }

          const source = previewCtx.createMediaStreamSource(previewStream);
          const gain = previewCtx.createGain();
          gain.gain.value = 3.0; // 3x preamp for live meter
          source.connect(gain);

          const analyser = previewCtx.createAnalyser();
          analyser.fftSize = 512;
          gain.connect(analyser);

          const silenceGain = previewCtx.createGain();
          silenceGain.gain.value = 0;
          analyser.connect(silenceGain);
          silenceGain.connect(previewCtx.destination);

          const timeData = new Uint8Array(analyser.fftSize);
          const freqData = new Uint8Array(analyser.frequencyBinCount);
          previewInterval = setInterval(() => {
            if (previewCtx && previewCtx.state === "suspended") {
              previewCtx.resume().catch(() => {});
            }
            analyser.getByteTimeDomainData(timeData);
            analyser.getByteFrequencyData(freqData);

            let peak = 0;
            for (let i = 0; i < timeData.length; i++) {
              const diff = Math.abs(timeData[i] - 128);
              if (diff > peak) peak = diff;
            }

            let freqSum = 0;
            for (let i = 0; i < freqData.length; i++) freqSum += freqData[i];
            const freqAvg = freqSum / freqData.length;

            const timeVol = Math.min(100, Math.round((peak / 128) * 160));
            const freqVol = Math.min(100, Math.round(freqAvg * 2.5));
            const vol = Math.max(timeVol, freqVol);

            setPreTestVolume(vol);
          }, 50);
        } catch (e) {
          console.warn("Audio preview note:", e);
        }
      };
      startPreview();
    }

    return () => {
      clearInterval(previewInterval);
      previewStream?.getTracks().forEach(t => t.stop());
      previewCtx?.close().catch(() => {});
    };
  }, [stage, selectedDeviceId]);

  useEffect(() => {
    return () => {
      clearInterval(timerRef.current);
      clearInterval(volTimerRef.current);
      streamRef.current?.getTracks().forEach(t => t.stop());
    };
  }, []);

  const question = HR_PRACTICE_QUESTIONS[qIndex];
  const isLast = qIndex === HR_PRACTICE_QUESTIONS.length - 1;

  const startRecording = async () => {
    setError("");
    transcriptRef.current = "";
    setTranscript("");
    setElapsed(0);

    const AudioCtx = typeof window !== 'undefined' ? (window.AudioContext || (window as any).webkitAudioContext) : null;
    const userGestureCtx = AudioCtx ? new AudioCtx() : undefined;
    if (userGestureCtx && userGestureCtx.state === "suspended") {
      userGestureCtx.resume().catch(() => {});
    }

    try {
      const stream = await getPhysicalAudioStream({ deviceId: selectedDeviceId || undefined });
      streamRef.current = stream;

      const audioTracks = stream.getAudioTracks();
      if (!audioTracks || audioTracks.length === 0 || !audioTracks[0].enabled || audioTracks[0].readyState !== "live") {
        throw new Error("Microphone unavailable or inactive. Please check your physical audio device.");
      }

      const analyzer = new AudioAnalyzer();
      await analyzer.connect(stream, userGestureCtx);
      await analyzer.calibrate(400); // 400ms ambient noise calibration
      analyzerRef.current = analyzer;
      analyzer.startRecording();

      if (isSpeechRecognitionAvailable()) {
        const rec = createSpeechRecognizer();
        if (rec) {
          rec.onresult = (e: any) => {
            let t = "";
            let c = 0;
            for (let i = 0; i < e.results.length; i++) {
              t += e.results[i][0].transcript + " ";
              c += e.results[i][0].confidence;
            }
            transcriptRef.current = t.trim();
            setTranscript(t.trim());
            transcriptConfRef.current = e.results.length > 0 ? c / e.results.length : 0;
          };
          rec.start();
          recognizerRef.current = rec;
        }
      }

      setElapsed(0);
      timerRef.current = setInterval(() => {
        setElapsed(e => e + 1);
      }, 1000);

      volTimerRef.current = setInterval(() => {
        if (analyzerRef.current) {
          setVolume(analyzerRef.current.getCurrentVolume());
          setDebugState(analyzerRef.current.getDebugState());
        }
      }, 50);

      setStage("recording");
    } catch (err: any) {
      setError(err.name === "NotAllowedError" ? "Microphone permission is required for voice practice." : (err.message || "Could not start recording. Check your microphone."));
      setStage("error");
    }
  };

  const stopRecording = async () => {
    clearInterval(timerRef.current);
    clearInterval(volTimerRef.current);
    recognizerRef.current?.stop();

    const { samples, duration, noiseFloor } = analyzerRef.current?.stop() ?? { samples: [], duration: elapsed, noiseFloor: 0.001 };
    streamRef.current?.getTracks().forEach(t => t.stop());

    const audioM = computeAudioMetrics(samples, duration || elapsed, noiseFloor);
    const txM = transcriptRef.current ? computeTranscriptMetrics(transcriptRef.current, audioM.speechDuration ?? 0, transcriptConfRef.current) : null;
    const merged = mergeMetrics(audioM, txM);

    setSessionMetrics(prev => [...prev, { q: question, metrics: merged, elapsed }]);
    setShowCalculation(false);
    setStage("reviewing");
  };

  const retryCurrentQuestion = () => {
    // Remove last metric if recorded for this question
    setSessionMetrics(prev => prev.slice(0, prev.length - 1));
    startRecording();
  };

  const nextQuestion = async () => {
    if (isLast) {
      if (uid) {
        setSaving(true);
        for (const sm of sessionMetrics) {
          const sci = computeSpeakingConfidence(sm.metrics);
          await savePractice(uid, {
            id: newId(),
            userId: uid,
            type: "hr",
            questionId: sm.q.id,
            questionText: sm.q.text,
            completedAt: new Date().toISOString(),
            duration: sm.elapsed,
            metrics: sm.metrics,
            speakingConfidenceIndicator: sci
          });
        }
        setSaving(false);
      }
      setStage("done");
    } else {
      setQIndex(i => i + 1);
      startRecording();
    }
  };

  const lastM = sessionMetrics[sessionMetrics.length - 1];
  const fmt = (s: number) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;

  return (
    <AppLayout>
      <div className="page-wrap" style={{ maxWidth: 640 }}>
        <div style={{ marginBottom: 24 }}>
          <Link href="/dashboard" style={{ fontSize: 13, color: "var(--text-3)" }}>← Dashboard</Link>
          <h1 className="page-title" style={{ marginTop: 8 }}>HR Question Practice</h1>
          <p className="page-subtitle">5 common HR questions · Record each answer</p>
        </div>

        {/* Progress */}
        <div style={{ marginBottom: 20 }}>
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13, marginBottom: 6 }}>
            <span style={{ fontWeight: 600 }}>Question {qIndex + 1} of {HR_PRACTICE_QUESTIONS.length}</span>
            <span style={{ color: "var(--text-3)" }}>{sessionMetrics.length} completed</span>
          </div>
          <div className="progress-bar">
            <div className="progress-fill progress-blue" style={{ width: `${(sessionMetrics.length / HR_PRACTICE_QUESTIONS.length) * 100}%` }} />
          </div>
        </div>

        {/* Setup (first question) */}
        {stage === "setup" && (
          <div className="card">
            <div className="card-body">
              <div className="alert alert-info" style={{ marginBottom: 20 }}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}><circle cx="12" cy="12" r="10" /><line x1="12" y1="16" x2="12" y2="12" /><line x1="12" y1="8" x2="12.01" y2="8" /></svg>
                Your responses will be recorded for performance analysis. Answer each question as you would in a real interview.
              </div>

              {/* Hardware Microphone Selector */}
              {devices.length > 0 && (
                <div style={{ marginBottom: 16, padding: "12px 14px", background: "var(--bg)", borderRadius: 8, border: "1px solid var(--border)" }}>
                  <label style={{ display: "block", fontSize: 12, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.05em", color: "var(--text-3)", marginBottom: 6 }}>
                    Microphone Device
                  </label>
                  <select
                    value={selectedDeviceId}
                    onChange={e => setSelectedDeviceId(e.target.value)}
                    style={{
                      width: "100%",
                      padding: "8px 10px",
                      borderRadius: 6,
                      border: "1px solid var(--border)",
                      background: "var(--card-bg, #fff)",
                      fontSize: 13,
                      color: "var(--text)",
                      outline: "none"
                    }}
                  >
                    {devices.map(d => (
                      <option key={d.deviceId} value={d.deviceId}>
                        {d.label || `Microphone (${d.deviceId.slice(0, 8)}...)`}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {/* Live Mic Test Meter */}
              <div style={{ marginBottom: 20, padding: "12px 14px", background: "var(--bg)", borderRadius: 8, border: "1px solid var(--border)" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
                  <span style={{ fontSize: 12, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.05em", color: "var(--text-3)" }}>
                    Microphone Input Test (Speak to verify)
                  </span>
                  <span style={{ fontSize: 12, fontWeight: 600, color: preTestVolume > 10 ? "var(--green)" : "var(--text-3)" }}>
                    {preTestVolume > 10 ? "✓ Sound Detected" : "Waiting for sound..."}
                  </span>
                </div>
                <div style={{ height: 10, background: "rgba(0,0,0,0.06)", borderRadius: 5, overflow: "hidden" }}>
                  <div style={{
                    height: "100%",
                    width: `${Math.min(100, preTestVolume)}%`,
                    background: preTestVolume > 10 ? "var(--green, #10b981)" : "var(--blue, #2563eb)",
                    borderRadius: 5,
                    transition: "width 0.08s ease"
                  }} />
                </div>
              </div>

              <div style={{ fontWeight: 600, fontSize: 14, marginBottom: 12 }}>Questions in this session:</div>
              {HR_PRACTICE_QUESTIONS.map((q, i) => (
                <div key={q.id} style={{ display: "flex", gap: 10, padding: "10px 0", borderBottom: "1px solid var(--border)", fontSize: 13.5, color: "var(--text-2)" }}>
                  <span style={{ fontWeight: 700, color: "var(--blue)", minWidth: 20 }}>{i + 1}.</span>
                  {q.text}
                </div>
              ))}
              <button className="btn btn-primary btn-full btn-lg" style={{ marginTop: 20 }} onClick={startRecording}>
                Start Session → (Q1)
              </button>
            </div>
          </div>
        )}

        {/* Recording */}
        {stage === "recording" && (
          <div className="card">
            <div className="card-body">
              <div className="question-card" style={{ marginBottom: 20 }}>
                <div className="question-num">Question {qIndex + 1} of {HR_PRACTICE_QUESTIONS.length}</div>
                <div className="question-text">{question.text}</div>
              </div>

              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 16 }}>
                <div className="rec-indicator"><div className="rec-dot" /> Recording</div>
                <div style={{ fontSize: 26, fontWeight: 800, fontVariantNumeric: "tabular-nums" }}>{fmt(elapsed)}</div>
              </div>

              {/* Real-time Voice Activity Badge */}
              <div style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 8,
                padding: "6px 14px",
                borderRadius: 20,
                fontSize: 13,
                fontWeight: 700,
                background: debugState?.isSpeechActive ? "rgba(16, 185, 129, 0.12)" : "rgba(100, 116, 139, 0.12)",
                color: debugState?.isSpeechActive ? "#059669" : "#64748b",
                border: `1px solid ${debugState?.isSpeechActive ? "rgba(16, 185, 129, 0.3)" : "rgba(100, 116, 139, 0.2)"}`,
                marginBottom: 16
              }}>
                <span style={{
                  width: 8,
                  height: 8,
                  borderRadius: "50%",
                  background: debugState?.isSpeechActive ? "#10b981" : "#94a3b8",
                  boxShadow: debugState?.isSpeechActive ? "0 0 8px #10b981" : "none"
                }} />
                {debugState?.isSpeechActive
                  ? `🟢 SPEAKING DETECTED · Speech: ${(debugState.speechDuration || 0).toFixed(1)}s`
                  : `⏸️ PAUSE / SILENCE · Speech: ${(debugState?.speechDuration || 0).toFixed(1)}s`}
              </div>

              {/* Real-time Volume Visualizer */}
              <div style={{ height: 40, background: "var(--bg)", borderRadius: 8, display: "flex", alignItems: "center", padding: "0 8px", gap: 3, marginBottom: 16, overflow: "hidden" }}>
                {Array.from({ length: 24 }).map((_, i) => {
                  const normalizedVol = volume / 255;
                  const h = Math.max(4, Math.min(32, normalizedVol * 32 * (0.5 + Math.sin(i * 0.4) * 0.4 + Math.random() * 0.2)));
                  return (
                    <div
                      key={i}
                      style={{
                        width: 4,
                        borderRadius: 2,
                        background: debugState?.isSpeechActive ? "var(--green, #10b981)" : "var(--blue-light, #93c5fd)",
                        height: `${h}px`,
                        transition: "height 0.08s ease"
                      }}
                    />
                  );
                })}
              </div>

              {transcript && (
                <div style={{ background: "var(--bg)", borderRadius: 8, padding: 10, marginBottom: 16, fontSize: 13, color: "var(--text-2)", lineHeight: 1.6, maxHeight: 60, overflow: "auto" }}>
                  <span style={{ fontSize: 11, fontWeight: 700, color: "var(--text-3)" }}>Transcript · </span>
                  {transcript}
                </div>
              )}

              <button className="btn btn-danger btn-full" onClick={stopRecording}>Finish Answer</button>
            </div>
          </div>
        )}

        {/* Reviewing */}
        {stage === "reviewing" && lastM && (
          <div className="card" style={{ marginBottom: 20 }}>
            <div className="card-header"><span className="section-title">HR Answer Performance</span></div>
            <div className="card-body">
              <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 12, color: "var(--text-2)", padding: "10px", background: "var(--bg)", borderRadius: 8 }}>
                Question: {lastM.q.text}
              </div>

              {(() => {
                const evalResult = evaluateHRAnswer(lastM.q, lastM.metrics);

                if (evalResult.status !== "valid" || !evalResult.scores) {
                  return (
                    <div style={{ padding: "20px", background: evalResult.status === "no_speech" ? "rgba(239, 68, 68, 0.08)" : "var(--amber-bg)", borderRadius: 8, marginBottom: 20, textAlign: "center", border: `1px solid ${evalResult.status === "no_speech" ? "rgba(239, 68, 68, 0.2)" : "var(--amber-border)"}` }}>
                      <h3 style={{ fontSize: 18, fontWeight: 700, color: evalResult.status === "no_speech" ? "var(--red, #dc2626)" : "var(--amber)", marginBottom: 8 }}>
                        {evalResult.statusMessage}
                      </h3>
                      <p style={{ fontSize: 14, color: "var(--text-2)", marginBottom: 14 }}>
                        {evalResult.status === "no_speech"
                          ? `No speech detected during this answer (${lastM.elapsed}s). Please verify your microphone and speak clearly.`
                          : "Unable to calculate a reliable result because there isn't enough usable answer data."}
                      </p>
                      <button
                        className="btn btn-outline btn-sm"
                        onClick={retryCurrentQuestion}
                        style={{ fontWeight: 600 }}
                      >
                        Try This Question Again
                      </button>
                    </div>
                  );
                }

                const s = evalResult.scores;
                const f = evalResult.feedback!;
                const m = lastM.metrics;

                return (
                  <>
                    <div style={{ textAlign: "center", marginBottom: 24, paddingBottom: 24, borderBottom: "1px solid var(--border)" }}>
                      <div style={{ fontSize: 13, color: "var(--text-3)", textTransform: "uppercase", letterSpacing: "0.05em", fontWeight: 700, marginBottom: 4 }}>Answer Quality</div>
                      <div style={{ fontSize: 48, fontWeight: 800, color: (s.overall ?? 0) >= 70 ? "var(--green)" : (s.overall ?? 0) >= 50 ? "var(--amber)" : "var(--red)", lineHeight: 1 }}>
                        {s.overall !== null ? s.overall : "--"}<span style={{ fontSize: 20, color: "var(--text-3)" }}>%</span>
                      </div>
                    </div>

                    <div className="grid-2" style={{ gap: 24, marginBottom: 24 }}>
                      <div>
                        <div className="label-cap" style={{ marginBottom: 12 }}>Content</div>
                        <MetricRow label="Relevance" value={s.relevance !== null ? `${s.relevance}%` : "N/A"} />
                        <MetricRow label="Completeness" value={s.completeness !== null ? `${s.completeness}%` : "N/A"} />
                        <MetricRow label="Content Quality" value={s.contentQuality !== null ? `${s.contentQuality}%` : "N/A"} />
                        <MetricRow label="Structure" value={s.structure !== null ? `${s.structure}%` : "N/A"} />
                        <MetricRow label="Specificity" value={s.specificity !== null ? `${s.specificity}%` : "N/A"} />
                      </div>
                      <div>
                        <div className="label-cap" style={{ marginBottom: 12 }}>Speaking Timing</div>
                        <MetricRow label="Total Duration" value={`${lastM.elapsed}s`} />
                        <MetricRow label="Speech Duration" value={`${m.speechDuration.toFixed(1)}s`} />
                        <MetricRow label="Silence Duration" value={`${(m.silenceDuration ?? Math.max(0, m.totalDuration - m.speechDuration)).toFixed(1)}s`} />
                        <MetricRow label="Speech / Total Ratio" value={`${(m.speechToSilenceRatio * 100).toFixed(0)}%`} />
                        <MetricRow label="Speaking Rate" value={m.wordsPerMinute ? `${m.wordsPerMinute} WPM` : "N/A"} />
                        <MetricRow label="Filler Words" value={m.fillerWordCount !== null ? String(m.fillerWordCount) : "N/A"} />
                        <MetricRow label="Long Pauses" value={String(m.longPauseCount)} />
                      </div>
                    </div>

                    <div style={{ marginBottom: 24 }}>
                      <div className="label-cap" style={{ color: "var(--green)", marginBottom: 8 }}>What You Did Well</div>
                      <ul style={{ margin: 0, paddingLeft: 20, fontSize: 14, color: "var(--text-2)", lineHeight: 1.6 }}>
                        {f.strengths.map((str, i) => <li key={i}>{str}</li>)}
                      </ul>
                    </div>

                    <div style={{ marginBottom: 24 }}>
                      <div className="label-cap" style={{ color: "var(--red)", marginBottom: 8 }}>What Needs Improvement</div>
                      <ul style={{ margin: 0, paddingLeft: 20, fontSize: 14, color: "var(--text-2)", lineHeight: 1.6 }}>
                        {f.weaknesses.map((w, i) => <li key={i}>{w}</li>)}
                      </ul>
                    </div>

                    <div style={{ marginBottom: 24, padding: 16, background: "var(--bg)", borderRadius: 8 }}>
                      <div className="label-cap" style={{ color: "var(--blue)", marginBottom: 6 }}>How to Improve</div>
                      <div style={{ fontSize: 14, color: "var(--text-2)" }}>{f.actionable}</div>
                    </div>

                    {s.overall !== null && (
                      <div style={{ marginBottom: 24 }}>
                        <button className="btn btn-outline btn-sm" onClick={() => setShowCalculation(!showCalculation)} style={{ width: "100%", justifyContent: "space-between" }}>
                          How was this score calculated? <span>{showCalculation ? "▲" : "▼"}</span>
                        </button>

                        {showCalculation && (
                          <div style={{ marginTop: 12, background: "var(--bg)", borderRadius: 8, padding: 16, fontSize: 13, fontFamily: "monospace" }}>
                            <div style={{ display: "flex", justifyContent: "space-between" }}><span>Relevance</span><span>{s.relevance !== null ? `${s.relevance} × 25% = ${(s.relevance * 0.25).toFixed(1)}` : 'N/A'}</span></div>
                            <div style={{ display: "flex", justifyContent: "space-between" }}><span>Completeness</span><span>{s.completeness !== null ? `${s.completeness} × 20% = ${(s.completeness * 0.20).toFixed(1)}` : 'N/A'}</span></div>
                            <div style={{ display: "flex", justifyContent: "space-between" }}><span>Content</span><span>{s.contentQuality !== null ? `${s.contentQuality} × 20% = ${(s.contentQuality * 0.20).toFixed(1)}` : 'N/A'}</span></div>
                            <div style={{ display: "flex", justifyContent: "space-between" }}><span>Structure</span><span>{s.structure !== null ? `${s.structure} × 15% = ${(s.structure * 0.15).toFixed(1)}` : 'N/A'}</span></div>
                            <div style={{ display: "flex", justifyContent: "space-between" }}><span>Clarity</span><span>{s.clarity !== null ? `${s.clarity} × 10% = ${(s.clarity * 0.10).toFixed(1)}` : 'N/A'}</span></div>
                            <div style={{ display: "flex", justifyContent: "space-between" }}><span>Specificity</span><span>{s.specificity !== null ? `${s.specificity} × 10% = ${(s.specificity * 0.10).toFixed(1)}` : 'N/A'}</span></div>
                            <div style={{ borderTop: "1px dashed var(--border)", margin: "8px 0", paddingTop: 8, display: "flex", justifyContent: "space-between", fontWeight: "bold" }}>
                              <span>Final Score</span><span>{s.overall !== null ? s.overall.toFixed(1) : 'N/A'}</span>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </>
                );
              })()}

              <button className="btn btn-primary btn-full btn-lg" onClick={nextQuestion} disabled={saving}>
                {saving ? <><span className="spinner" /> Saving…</> : isLast ? "Finish Session →" : `Next Question →`}
              </button>
            </div>
          </div>
        )}

        {/* Error */}
        {stage === "error" && (
          <div className="card"><div className="card-body">
            <div className="alert alert-danger" style={{ marginBottom: 16 }}><span>{error}</span></div>
            <button className="btn btn-outline" onClick={() => setStage("setup")}>← Back</button>
          </div></div>
        )}

        {/* Done */}
        {stage === "done" && (
          <div className="card">
            <div className="card-body" style={{ textAlign: "center" }}>
              <div style={{ fontSize: 40, marginBottom: 12 }}>✅</div>
              <h2 style={{ fontSize: 20, fontWeight: 700, marginBottom: 8 }}>HR Practice Complete</h2>
              <p style={{ color: "var(--text-2)", fontSize: 14, marginBottom: 24 }}>{sessionMetrics.length} of {HR_PRACTICE_QUESTIONS.length} questions answered and saved.</p>
              <div style={{ display: "flex", gap: 10, justifyContent: "center" }}>
                <Link href="/dashboard" className="btn btn-outline">Dashboard</Link>
                <Link href="/interview/setup" className="btn btn-primary">Start Mock Interview →</Link>
              </div>
            </div>
          </div>
        )}
      </div>
    </AppLayout>
  );
}

function MetricRow({ label, value, highlight }: { label: string; value: string; highlight?: "ok" | "warn" }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", padding: "8px 0", borderBottom: "1px solid var(--border)" }}>
      <span style={{ fontSize: 13, color: "var(--text-2)" }}>{label}</span>
      <span style={{ fontWeight: 700, fontSize: 13.5, color: highlight === "ok" ? "var(--green)" : highlight === "warn" ? "var(--amber)" : "var(--text)" }}>{value}</span>
    </div>
  );
}
