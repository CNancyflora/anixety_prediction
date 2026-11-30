"use client";
import AppLayout from "@/components/AppLayout";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { onAuthStateChanged } from "firebase/auth";
import { auth } from "@/lib/firebase";
import { SPEAKING_QUESTIONS } from "@/lib/questions";
import { AudioAnalyzer, computeAudioMetrics, computeTranscriptMetrics, mergeMetrics, computeSpeakingConfidence, createSpeechRecognizer, isSpeechRecognitionAvailable, computePerformanceBreakdown, enumerateAudioInputDevices, getPhysicalAudioStream, type AudioDebugState } from "@/lib/speechAnalysis";
import { savePractice, newId } from "@/lib/storage";
import type { SpeechMetrics } from "@/types";

type Stage = "setup" | "consent" | "calibrating" | "recording" | "done" | "error";

function VadDebugPanel({ debug }: { debug: AudioDebugState | null }) {
  if (!debug) return null;
  return (
    <div style={{
      marginTop: 12,
      padding: 12,
      background: "#0d1b2a",
      borderRadius: 8,
      border: "1px solid #1e3a5f",
      fontFamily: "monospace",
      fontSize: 12,
      color: "#e0e6ed"
    }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8, borderBottom: "1px solid #1e3a5f", paddingBottom: 4 }}>
        <span style={{ fontWeight: 700, color: "#60a5fa" }}>⚙️ VAD Live Diagnostics</span>
        <span style={{
          padding: "2px 6px",
          borderRadius: 4,
          fontSize: 10,
          fontWeight: 700,
          background: debug.isSpeechActive ? "#15803d" : "#334155",
          color: "#ffffff"
        }}>
          {debug.isSpeechActive ? "VOICE ACTIVE" : "SILENCE"}
        </span>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "6px 16px" }}>
        <div><span style={{ color: "#94a3b8" }}>Microphone:</span> <span style={{ color: debug.micTrackLive ? "#4ade80" : "#f87171" }}>{debug.micTrackLive ? "Connected (Live)" : "Offline / Inactive"}</span></div>
        <div><span style={{ color: "#94a3b8" }}>AudioContext:</span> <span style={{ color: debug.audioContextState === 'running' ? "#4ade80" : "#facc15" }}>{debug.audioContextState}</span></div>
        <div><span style={{ color: "#94a3b8" }}>Current RMS:</span> <span style={{ fontWeight: 700 }}>{debug.currentRms.toFixed(4)}</span></div>
        <div><span style={{ color: "#94a3b8" }}>Noise Floor:</span> <span>{debug.noiseFloor.toFixed(4)}</span></div>
        <div><span style={{ color: "#94a3b8" }}>Speech Threshold:</span> <span style={{ color: "#38bdf8" }}>{debug.speechThreshold.toFixed(4)}</span></div>
        <div><span style={{ color: "#94a3b8" }}>Speech Duration:</span> <span style={{ fontWeight: 700, color: "#4ade80" }}>{debug.speechDuration.toFixed(1)}s</span></div>
        <div><span style={{ color: "#94a3b8" }}>Speech Segments:</span> <span>{debug.segmentCount}</span></div>
      </div>
    </div>
  );
}

export default function SpeakingPracticePage() {
  const [uid, setUid] = useState<string | null>(null);
  const [stage, setStage] = useState<Stage>("setup");
  const [qIndex, setQIndex] = useState(0);
  const [error, setError] = useState("");
  const [elapsed, setElapsed] = useState(0);
  const [volume, setVolume] = useState(0);
  const [transcript, setTranscript] = useState("");
  const [metrics, setMetrics] = useState<SpeechMetrics | null>(null);
  const [sci, setSci] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [debugOpen, setDebugOpen] = useState(true);
  const [debugState, setDebugState] = useState<AudioDebugState | null>(null);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>("");
  const [preTestVolume, setPreTestVolume] = useState<number>(0);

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

  // Enumerate audio input devices
  useEffect(() => {
    enumerateAudioInputDevices().then(({ devices: devs, defaultPhysicalId }) => {
      setDevices(devs);
      if (defaultPhysicalId && !selectedDeviceId) {
        setSelectedDeviceId(defaultPhysicalId);
      }
    });
  }, [stage, selectedDeviceId]);

  // Live microphone preview tester during consent stage
  useEffect(() => {
    let previewStream: MediaStream | null = null;
    let previewCtx: AudioContext | null = null;
    let previewInterval: any = null;

    if (stage === "consent") {
      const startPreview = async () => {
        try {
          const constraints: any = {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: true,
          };
          if (selectedDeviceId) {
            constraints.deviceId = { exact: selectedDeviceId };
          }
          previewStream = await navigator.mediaDevices.getUserMedia({ audio: constraints });
          
          // Re-enumerate to get human-readable device labels now that permission was granted
          const devs = await navigator.mediaDevices.enumerateDevices();
          setDevices(devs.filter(d => d.kind === "audioinput"));

          const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
          previewCtx = new AudioCtx();
          if (previewCtx.state === "suspended") {
            previewCtx.resume().catch(() => {});
          }

          const source = previewCtx.createMediaStreamSource(previewStream);
          const gain = previewCtx.createGain();
          gain.gain.value = 3.0; // 3x preamp for sensitive meter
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

  useEffect(() => () => {
    clearInterval(timerRef.current);
    clearInterval(volTimerRef.current);
    streamRef.current?.getTracks().forEach(t => t.stop());
  }, []);

  const question = SPEAKING_QUESTIONS[qIndex];
  const fmt = (s: number) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;

  const startRecording = async () => {
    setError(""); transcriptRef.current = ""; setTranscript(""); setElapsed(0);
    
    // Create AudioContext synchronously within user click gesture to prevent Chromium suspending it
    const AudioCtx = typeof window !== "undefined" ? (window.AudioContext || (window as any).webkitAudioContext) : null;
    const userGestureCtx = AudioCtx ? new AudioCtx() : undefined;
    if (userGestureCtx && userGestureCtx.state === 'suspended') {
      userGestureCtx.resume().catch(() => {});
    }

    try {
      const stream = await getPhysicalAudioStream({ deviceId: selectedDeviceId || undefined });
      const audioTracks = stream.getAudioTracks();
      if (!audioTracks || audioTracks.length === 0 || !audioTracks[0].enabled || audioTracks[0].readyState !== "live") {
        throw new Error("Microphone unavailable or inactive. Please check your audio device.");
      }
      if (audioTracks[0].muted) {
        setError("Warning: Your microphone appears to be muted in Windows system settings or by a hardware key.");
      }
      audioTracks[0].onmute = () => {
        setError("Microphone was muted by hardware switch or system settings.");
      };
      audioTracks[0].onunmute = () => {
        setError("");
      };
      streamRef.current = stream;
      const analyzer = new AudioAnalyzer();
      await analyzer.connect(stream, userGestureCtx);
      setStage("calibrating");
      await analyzer.calibrate(600);
      analyzerRef.current = analyzer;
      analyzer.startRecording();
      
      if (isSpeechRecognitionAvailable()) {
        const rec = createSpeechRecognizer();
        if (rec) {
          rec.onerror = (e: any) => { console.warn("Speech recognition error:", e); };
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
          try {
            rec.start();
            recognizerRef.current = rec;
          } catch (e) {
            console.warn("Could not start speech recognition:", e);
          }
        }
      }
      timerRef.current = setInterval(() => { setElapsed(e => e + 1); }, 1000);
      volTimerRef.current = setInterval(() => {
        if (analyzerRef.current) {
          setVolume(analyzerRef.current.getCurrentVolume());
          setDebugState(analyzerRef.current.getDebugState());
        }
      }, 50);
      setStage("recording");
    } catch (err: any) {
      if (err.name === "NotAllowedError" || err.name === "PermissionDeniedError") {
        setError("Microphone permission was denied. Please allow microphone access in your browser settings to continue.");
      } else if (err.name === "NotFoundError" || err.name === "DevicesNotFoundError") {
        setError("No microphone found. Please connect an audio input device and try again.");
      } else if (err.name === "NotReadableError" || err.name === "TrackStartError") {
        setError("Your microphone is currently in use by another application or cannot be accessed.");
      } else {
        setError(err.message || "Could not start audio recording. Check your microphone and try again.");
      }
      setStage("error");
    }
  };

  const stopRecording = async () => {
    clearInterval(timerRef.current);
    if (volTimerRef.current) clearInterval(volTimerRef.current);
    recognizerRef.current?.stop();

    if (!analyzerRef.current) {
      setError("Audio analyzer was not initialized properly.");
      setStage("error");
      return;
    }

    const { samples, duration, noiseFloor } = analyzerRef.current.stop();
    streamRef.current?.getTracks().forEach(t => t.stop());

    const actualDuration = duration > 0 ? duration : elapsed;

    if (actualDuration < 1.0) {
      setError("Recording was too short (under 1 second). Please record for at least a few seconds.");
      setStage("error");
      return;
    }

    const maxRms = samples.reduce((m, s) => Math.max(m, s.rms), 0);
    if (samples.length > 10 && maxRms === 0) {
      setError("No physical audio signal was received from your microphone. Please verify your microphone is not muted in Windows Settings and that browser permissions are granted.");
      setStage("error");
      return;
    }

    const audioM = computeAudioMetrics(samples, actualDuration, noiseFloor);
    const txM = transcriptRef.current ? computeTranscriptMetrics(transcriptRef.current, audioM.speechDuration ?? 0, transcriptConfRef.current) : null;
    const merged = mergeMetrics(audioM, txM);
    const indicator = computeSpeakingConfidence(merged);
    setMetrics(merged);
    setSci(indicator);
    if (merged.speechDuration === 0) {
      setDebugOpen(true);
    }
    if (uid) {
      setSaving(true);
      await savePractice(uid, { id: newId(), userId: uid, type: "speaking", questionId: question.id, questionText: question.text, completedAt: new Date().toISOString(), duration: Math.round(actualDuration), metrics: merged, speakingConfidenceIndicator: indicator });
      setSaving(false);
    }
    setStage("done");
  };

  const reset = () => { setStage("setup"); setMetrics(null); setSci(null); setTranscript(""); setElapsed(0); };

  return (
    <AppLayout>
      <div className="page-wrap" style={{ maxWidth: 640 }}>
        <div style={{ marginBottom: 24 }}>
          <Link href="/dashboard" style={{ fontSize: 13, color: "var(--text-3)" }}>← Dashboard</Link>
          <h1 className="page-title" style={{ marginTop: 8 }}>Speaking Performance Practice</h1>
          <p className="page-subtitle">Record your answer and get an objective Speaking Performance Indicator.</p>
        </div>

        <div className="alert alert-info" style={{ marginBottom: 20 }}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}><circle cx="12" cy="12" r="10" /><line x1="12" y1="16" x2="12" y2="12" /><line x1="12" y1="8" x2="12.01" y2="8" /></svg>
          <span>The <strong>Speaking Performance Indicator</strong> is calculated from measurable speech characteristics in your recording (speech-to-silence ratio, long pauses, speaking rate). This does not measure emotions or psychological confidence.</span>
        </div>

        {/* Setup */}
        {stage === "setup" && (
          <div className="card">
            <div className="card-body">
              <div className="form-group">
                <label className="form-label">Choose a Question</label>
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {SPEAKING_QUESTIONS.map((q, i) => (
                    <div key={q.id} onClick={() => setQIndex(i)} className={`radio-opt${qIndex === i ? " sel" : ""}`}>
                      <div className="radio-dot" />
                      <span style={{ fontSize: 14 }}>{q.text}</span>
                    </div>
                  ))}
                </div>
              </div>
              <div style={{ background: "var(--bg)", borderRadius: 8, padding: 14, marginBottom: 20 }}>
                <div className="label-cap" style={{ marginBottom: 8 }}>What will be measured:</div>
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {["Speaking duration", "Speech-to-silence ratio", "Pause count & long pauses", "Words per minute (where available)", "Filler word count (where available)"].map(m => (
                    <div key={m} style={{ display: "flex", gap: 8, fontSize: 13.5, color: "var(--text-2)" }}>
                      <span style={{ color: "var(--green)", fontWeight: 700 }}>✓</span> {m}
                    </div>
                  ))}
                </div>
              </div>
              <button className="btn btn-primary btn-full btn-lg" onClick={() => setStage("consent")}>Continue →</button>
            </div>
          </div>
        )}

        {/* Consent */}
        {stage === "consent" && (
          <div className="card">
            <div className="card-body">
              <h2 style={{ fontSize: 17, fontWeight: 700, marginBottom: 8 }}>Microphone & Recording Setup</h2>
              <p style={{ fontSize: 13.5, color: "var(--text-2)", lineHeight: 1.6, marginBottom: 16 }}>
                Your audio will be processed locally in your browser to evaluate speaking pacing and fluency.
              </p>

              {/* Microphone Device Selection */}
              <div style={{ background: "var(--bg)", borderRadius: 8, padding: 14, marginBottom: 18, border: "1px solid var(--border)" }}>
                <label className="form-label" style={{ fontSize: 12, fontWeight: 700, marginBottom: 6, display: "block" }}>
                  Selected Microphone Input:
                </label>
                <select
                  style={{
                    width: "100%",
                    padding: "8px 10px",
                    borderRadius: 6,
                    border: "1px solid var(--border)",
                    background: "var(--card-bg, #ffffff)",
                    color: "var(--text, #0f172a)",
                    fontSize: 13,
                    marginBottom: 12,
                    cursor: "pointer"
                  }}
                  value={selectedDeviceId}
                  onChange={(e) => setSelectedDeviceId(e.target.value)}
                >
                  <option value="">System Default Microphone</option>
                  {devices.map((d, i) => (
                    <option key={d.deviceId || i} value={d.deviceId}>
                      {d.label || `Microphone ${i + 1}`}
                    </option>
                  ))}
                </select>

                {/* Live Mic Test Meter */}
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
                  <span style={{ fontSize: 12, color: "var(--text-2)" }}>Speak now to test your microphone:</span>
                  <span style={{
                    fontSize: 11,
                    fontWeight: 700,
                    padding: "2px 8px",
                    borderRadius: 4,
                    background: preTestVolume > 15 ? "rgba(34, 197, 94, 0.15)" : "rgba(100, 116, 139, 0.1)",
                    color: preTestVolume > 15 ? "var(--green)" : "var(--text-3)"
                  }}>
                    {preTestVolume > 15 ? "🟢 Sound Detected" : "⏸️ Waiting for voice..."}
                  </span>
                </div>
                <div style={{ height: 10, background: "rgba(100, 116, 139, 0.15)", borderRadius: 5, overflow: "hidden" }}>
                  <div style={{
                    height: "100%",
                    width: `${Math.min(100, preTestVolume)}%`,
                    background: preTestVolume > 15 ? "var(--green)" : "var(--blue)",
                    transition: "width 0.08s ease"
                  }} />
                </div>
                {preTestVolume === 0 && (
                  <div style={{ fontSize: 11.5, color: "var(--text-3)", marginTop: 6 }}>
                    Tip: If the bar above doesn&apos;t move when you speak, choose another device from the dropdown above or check your Windows microphone volume.
                  </div>
                )}
              </div>

              <div style={{ display: "flex", gap: 10 }}>
                <button className="btn btn-outline" onClick={() => setStage("setup")}>Back</button>
                <button className="btn btn-primary btn-lg" style={{ flex: 1 }} onClick={startRecording}>Allow & Start Recording</button>
              </div>
            </div>
          </div>
        )}

        {/* Calibrating */}
        {stage === "calibrating" && (
          <div className="card">
            <div className="card-body" style={{ textAlign: "center", padding: "40px 20px" }}>
              <div className="spinner" style={{ margin: "0 auto 16px", display: "block" }} />
              <h2 style={{ fontSize: 17, fontWeight: 700, marginBottom: 8 }}>Calibrating Microphone...</h2>
              <p style={{ fontSize: 14, color: "var(--text-2)" }}>Please stay quiet for a moment while we measure background noise.</p>
            </div>
          </div>
        )}

        {/* Recording */}
        {stage === "recording" && (
          <div className="card">
            <div className="card-body">
              <div className="question-card" style={{ marginBottom: 20 }}>
                <div className="question-num">Speaking Question</div>
                <div className="question-text">{question.text}</div>
              </div>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 16 }}>
                <div className="rec-indicator"><div className="rec-dot" /> Recording</div>
                <div style={{ fontSize: 28, fontWeight: 800, fontVariantNumeric: "tabular-nums" }}>{fmt(elapsed)}</div>
              </div>

              {/* Real-time Voice Activity Detection Live Status */}
              <div style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                padding: "10px 14px",
                background: debugState?.isSpeechActive ? "rgba(34, 197, 94, 0.12)" : "rgba(100, 116, 139, 0.08)",
                border: debugState?.isSpeechActive ? "1px solid rgba(34, 197, 94, 0.4)" : "1px solid var(--border)",
                borderRadius: 8,
                marginBottom: 12,
                transition: "all 0.15s ease"
              }}>
                <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  <div style={{
                    width: 12,
                    height: 12,
                    borderRadius: "50%",
                    background: debugState?.isSpeechActive ? "var(--green)" : "var(--text-3)",
                    boxShadow: debugState?.isSpeechActive ? "0 0 10px rgba(34, 197, 94, 0.8)" : "none",
                    transition: "all 0.15s ease"
                  }} />
                  <span style={{
                    fontSize: 14,
                    fontWeight: 700,
                    color: debugState?.isSpeechActive ? "var(--green)" : "var(--text-2)"
                  }}>
                    {debugState?.isSpeechActive ? "🟢 SPEAKING DETECTED" : "⏸️ PAUSE / SILENCE"}
                  </span>
                </div>
                <div style={{ fontSize: 13, color: "var(--text-2)" }}>
                  Detected Speech: <strong style={{ color: "var(--green)", fontSize: 15 }}>{debugState ? debugState.speechDuration.toFixed(1) : "0.0"}s</strong>
                </div>
              </div>

              {/* Real-time Microphone Input Level */}
              <div style={{ marginBottom: 14 }}>
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11, color: "var(--text-3)", marginBottom: 4 }}>
                  <span>Microphone Energy</span>
                  <span>{debugState ? `RMS: ${debugState.currentRms.toFixed(4)} · Threshold: ${debugState.speechThreshold.toFixed(4)}` : ""}</span>
                </div>
                <div style={{ height: 8, background: "var(--bg)", borderRadius: 4, overflow: "hidden" }}>
                  <div style={{
                    height: "100%",
                    width: `${Math.min(100, Math.round((volume / 255) * 100))}%`,
                    background: debugState?.isSpeechActive ? "var(--green)" : "var(--blue-light)",
                    transition: "width 0.08s ease"
                  }} />
                </div>
              </div>

              <div style={{ height: 44, background: "var(--bg)", borderRadius: 8, display: "flex", alignItems: "center", padding: "0 8px", gap: 2, marginBottom: 12 }}>
                {Array.from({ length: 22 }).map((_, i) => (
                  <div key={i} style={{ width: 5, borderRadius: 2, background: debugState?.isSpeechActive ? "var(--green)" : "var(--blue-light)", height: `${Math.max(4, (volume / 255) * 36 * (0.4 + Math.random() * 0.6))}px`, transition: "height 0.15s" }} />
                ))}
              </div>
              <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 12 }}>
                <button
                  type="button"
                  onClick={() => setDebugOpen(!debugOpen)}
                  style={{ background: "none", border: "none", color: "var(--text-3)", fontSize: 11, cursor: "pointer" }}
                >
                  {debugOpen ? "Hide Diagnostics ▴" : "⚙️ VAD Diagnostics ▾"}
                </button>
              </div>
              {debugOpen && <div style={{ marginBottom: 16 }}><VadDebugPanel debug={debugState} /></div>}
              {transcript && (
                <div style={{ background: "var(--bg)", borderRadius: 8, padding: 12, marginBottom: 16, fontSize: 13, color: "var(--text-2)", lineHeight: 1.6, maxHeight: 80, overflow: "auto" }}>
                  <span style={{ fontSize: 11, fontWeight: 700, color: "var(--text-3)", textTransform: "uppercase", letterSpacing: "0.05em" }}>Live transcript · </span>
                  {transcript}
                </div>
              )}
              <div style={{ display: "flex", gap: 8 }}>
                <button className="btn btn-danger btn-full btn-lg" onClick={stopRecording}>⬛ Stop Recording</button>
              </div>
            </div>
          </div>
        )}

        {/* Error */}
        {stage === "error" && (
          <div className="card">
            <div className="card-body">
              <div className="alert alert-danger" style={{ marginBottom: 16 }}>
                <span>{error}</span>
              </div>

              <div style={{ background: "var(--bg)", borderRadius: 8, padding: 14, marginBottom: 20, fontSize: 13, lineHeight: 1.7, color: "var(--text-2)" }}>
                <div style={{ fontWeight: 700, color: "var(--text)", marginBottom: 8 }}>Quick Troubleshooting Checklist:</div>
                <ul style={{ margin: 0, paddingLeft: 18, display: "flex", flexDirection: "column", gap: 6 }}>
                  <li><strong>Hardware Mute:</strong> Check your laptop keyboard for a microphone key (e.g. <code>F4</code> on HP/Lenovo) and ensure the orange/amber mute light is off.</li>
                  <li><strong>Windows Input Volume:</strong> Open <em>Windows Settings &gt; System &gt; Sound</em>, scroll to <em>Input</em>, and verify your microphone volume slider is at <strong>80%–100%</strong>.</li>
                  <li><strong>Select Physical Microphone:</strong> Click the button below to test and choose your <strong>Intel® Smart Sound Digital Microphones</strong> or <strong>Realtek Audio</strong> device instead of a virtual device.</li>
                </ul>
              </div>

              <div style={{ display: "flex", gap: 10 }}>
                <button className="btn btn-primary" style={{ flex: 1 }} onClick={() => setStage("consent")}>
                  Select &amp; Test Microphone →
                </button>
                <button className="btn btn-outline" onClick={() => setStage("setup")}>
                  ← Back to Questions
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Done */}
        {stage === "done" && metrics && (
          <div>
            <div className="card" style={{ marginBottom: 20 }}>
              <div className="card-header">
                <span className="section-title">Speaking Performance Indicator</span>
                {saving && <span className="spinner" />}
              </div>
              <div className="card-body">
                {/* 3 Distinct Speech States */}
                {metrics.speechDuration === 0 || metrics.speechState === "no_speech" ? (
                  <div style={{ padding: "20px", background: "rgba(239,68,68,0.08)", borderRadius: 8, marginBottom: 20, textAlign: "center", border: "1px solid rgba(239,68,68,0.2)" }}>
                    <h3 style={{ fontSize: 18, fontWeight: 700, color: "var(--red)", marginBottom: 8 }}>NO SPEECH DETECTED</h3>
                    <p style={{ fontSize: 14, color: "var(--text-2)", marginBottom: 12 }}>
                      Silence was detected throughout the recording ({metrics.silenceDuration.toFixed(1)}s). Please verify your microphone is unmuted and speak clearly into your device.
                    </p>
                    <div className="label-cap" style={{ color: "var(--text-3)" }}>Speaking Performance Indicator: Not Available</div>
                    <button className="btn btn-outline" style={{ marginTop: 12 }} onClick={reset}>Record Again</button>
                  </div>
                ) : metrics.speechDuration < 3.0 || metrics.speechState === "insufficient_speech" || sci === null ? (
                  <div style={{ padding: "20px", background: "var(--amber-bg)", borderRadius: 8, marginBottom: 20, textAlign: "center", border: "1px solid var(--amber-border)" }}>
                    <h3 style={{ fontSize: 18, fontWeight: 700, color: "var(--amber)", marginBottom: 8 }}>INSUFFICIENT SPEECH DATA</h3>
                    <p style={{ fontSize: 14, color: "var(--text-2)", marginBottom: 6 }}>
                      Speech was detected ({metrics.speechDuration.toFixed(1)}s), but the sample was too short for a reliable Speaking Performance score. A minimum of 3 seconds of speech is required.
                    </p>
                    <div style={{ fontSize: 13, color: "var(--text-3)", marginBottom: 12, fontStyle: "italic" }}>
                      Tip: Please speak in full sentences to generate reliable speaking performance analytics.
                    </div>
                    <div className="label-cap" style={{ color: "var(--text-3)" }}>Speaking Performance Indicator: N/A (&lt; 3.0s speech)</div>
                    <button className="btn btn-outline" style={{ marginTop: 12 }} onClick={reset}>Record Again</button>
                  </div>
                ) : (
                  <div style={{ display: "flex", alignItems: "center", gap: 20, padding: "16px 0 20px", borderBottom: "1px solid var(--border)", marginBottom: 20 }}>
                    <div style={{ textAlign: "center", minWidth: 100 }}>
                      <div style={{ fontSize: 54, fontWeight: 800, color: sciColor(sci), lineHeight: 1 }}>{sci}<span style={{ fontSize: 22, color: "var(--text-3)" }}>%</span></div>
                      <div style={{ fontSize: 12, color: "var(--text-3)", marginTop: 4 }}>{sci >= 70 ? "Strong" : sci >= 45 ? "Developing" : "Needs Work"}</div>
                    </div>
                    <div style={{ flex: 1 }}>
                      <div className="label-cap" style={{ marginBottom: 6 }}>Speaking Performance Indicator</div>
                      <div className="progress-bar" style={{ height: 10, marginBottom: 12 }}>
                        <div className="progress-fill" style={{ width: `${sci}%`, background: sciColor(sci) }} />
                      </div>
                      <p style={{ fontSize: 13, color: "var(--text-2)", lineHeight: 1.6 }}>{sciExplain(sci, metrics)}</p>
                    </div>
                  </div>
                )}

                {/* Breakdown metrics */}
                {sci !== null && (
                  <>
                    <div className="label-cap" style={{ marginBottom: 10 }}>Performance Evidence</div>
                    <div className="grid-2" style={{ gap: 12, marginBottom: 20 }}>
                      <MetricRow label="🗣️ Speaking Rate" value={metrics.wordsPerMinute ? `${metrics.wordsPerMinute} WPM` : "N/A"} highlight={metrics.wordsPerMinute && metrics.wordsPerMinute >= 120 && metrics.wordsPerMinute <= 160 ? "ok" : "warn"} />
                      <MetricRow label="🔊 Voice Clarity" value={metrics.transcriptConfidence ? `${Math.round(metrics.transcriptConfidence * 100)}%` : "N/A"} highlight={metrics.transcriptConfidence && metrics.transcriptConfidence > 0.8 ? "ok" : "warn"} />
                      <MetricRow label="✨ Fluency" value={`${Math.round(Math.max(0, Math.min(100, 50 + (metrics.speechToSilenceRatio - 0.5) * 100)))}%`} highlight={metrics.speechToSilenceRatio > 0.6 ? "ok" : "warn"} />
                      <MetricRow label="⏸️ Long Pauses" value={String(metrics.longPauseCount)} highlight={metrics.longPauseCount > 3 ? "warn" : "ok"} />
                      <MetricRow label="💬 Filler Words" value={metrics.fillerWordCount !== null ? String(metrics.fillerWordCount) : "N/A"} highlight={metrics.fillerWordCount !== null && metrics.fillerWordCount > 5 ? "warn" : "ok"} />
                      <MetricRow label="📢 Volume Stability" value={`${metrics.volumeStability}%`} highlight={metrics.volumeStability > 80 ? "ok" : "warn"} />
                    </div>
                  </>
                )}

                {/* Audio measurements */}
                <div className="label-cap" style={{ marginBottom: 10 }}>Measured Audio Timing</div>
                <div className="grid-2" style={{ gap: 12 }}>
                  <MetricRow label="Total Duration" value={`${metrics.totalDuration.toFixed(1)}s`} />
                  <MetricRow label="Speech Duration" value={`${metrics.speechDuration.toFixed(1)}s`} />
                  <MetricRow label="Silence Duration" value={`${metrics.silenceDuration.toFixed(1)}s`} />
                  <MetricRow label="Speech / Total Ratio" value={`${(metrics.speechToSilenceRatio * 100).toFixed(0)}%`} highlight={metrics.speechToSilenceRatio >= 0.65 ? "ok" : "warn"} />
                </div>

                <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 14 }}>
                  <button
                    type="button"
                    onClick={() => setDebugOpen(!debugOpen)}
                    style={{ background: "none", border: "none", color: "var(--blue)", fontSize: 12, cursor: "pointer" }}
                  >
                    {debugOpen ? "Hide Audio Diagnostics ▴" : "⚙️ View Audio Diagnostics ▾"}
                  </button>
                </div>
                {debugOpen && <VadDebugPanel debug={debugState} />}

                {/* Filler breakdown */}
                {metrics.fillerWords && metrics.fillerWords.length > 0 && (
                  <div style={{ marginTop: 16, padding: 12, background: "var(--amber-bg)", borderRadius: 8, border: "1px solid var(--amber-border)" }}>
                    <div className="label-cap" style={{ color: "var(--amber)", marginBottom: 6 }}>Filler Words Detected</div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                      {metrics.fillerWords.map(f => <span key={f} className="tag" style={{ background: "var(--amber-bg)", color: "var(--amber)", border: "1px solid var(--amber-border)" }}>{f}</span>)}
                    </div>
                  </div>
                )}

                {/* Transcript */}
                {metrics.transcript && (
                  <div style={{ marginTop: 16 }}>
                    <div className="label-cap" style={{ marginBottom: 6 }}>Transcript</div>
                    <div style={{ background: "var(--bg)", borderRadius: 8, padding: 14, fontSize: 13.5, color: "var(--text-2)", lineHeight: 1.7 }}>{metrics.transcript}</div>
                  </div>
                )}

                {!metrics.wordsPerMinute && !metrics.transcript && (
                  <div className="alert alert-warning" style={{ marginTop: 16 }}>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" /></svg>
                    Transcript analysis is not available in this browser. The Speaking Performance Indicator is based on audio timing metrics only.
                  </div>
                )}
              </div>
            </div>

            <div style={{ display: "flex", gap: 10 }}>
              <button className="btn btn-outline" onClick={reset}>Try Another Question</button>
              <Link href="/practice/hr" className="btn btn-primary">Next: HR Questions →</Link>
            </div>
          </div>
        )}
      </div>
    </AppLayout>
  );
}

function sciColor(s: number) { return s >= 70 ? "var(--green)" : s >= 45 ? "var(--amber)" : "var(--red)"; }

function sciExplain(sci: number, m: SpeechMetrics): string {
  const bd = computePerformanceBreakdown(m);
  if (!bd) return "Not enough usable speech data.";

  const parts: string[] = [];
  if (bd.speakingRateScore !== null && bd.speakingRateScore >= 80) parts.push("speaking pace was comfortable");
  else if (m.wordsPerMinute && m.wordsPerMinute > 160) parts.push("speaking pace was very fast");
  else if (m.wordsPerMinute && m.wordsPerMinute < 120) parts.push("speaking pace was slow");

  if (bd.voiceClarityScore !== null && bd.voiceClarityScore > 80) parts.push("voice was clear");
  else parts.push("voice clarity could be improved");

  if (m.longPauseCount === 0) parts.push("no noticeable long pauses");
  else parts.push(`had ${m.longPauseCount} noticeable pauses`);

  if (bd.fillerControlScore !== null && bd.fillerControlScore < 70) parts.push("some hesitation with filler words");
  
  if (parts.length === 0) return "Your speaking performance was evaluated from the audio measurements.";
  
  // Format nicely
  return `Your ${parts[0]} and your ${parts[1] ?? "speech was recorded"}. You ${parts[2] ?? "maintained continuity"}${parts[3] ? ` and ${parts[3]}` : ""}.`;
}

function MetricRow({ label, value, highlight, note }: { label: string; value: string; highlight?: "ok" | "warn"; note?: string }) {
  return (
    <div style={{ padding: "9px 0", borderBottom: "1px solid var(--border)" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <span style={{ fontSize: 13, color: "var(--text-2)" }}>{label}</span>
        <span style={{ fontWeight: 700, fontSize: 14, color: highlight === "ok" ? "var(--green)" : highlight === "warn" ? "var(--amber)" : "var(--text)" }}>{value}</span>
      </div>
      {note && <div style={{ fontSize: 11, color: "var(--text-3)", marginTop: 2 }}>{note}</div>}
    </div>
  );
}
