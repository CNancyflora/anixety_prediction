"use client";
import AppLayout from "@/components/AppLayout";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { onAuthStateChanged } from "firebase/auth";
import { auth } from "@/lib/firebase";
import { SELF_INTRO_QUESTIONS } from "@/lib/questions";
import {
  AudioAnalyzer,
  computeAudioMetrics,
  computeTranscriptMetrics,
  mergeMetrics,
  computeSpeakingConfidence,
  createSpeechRecognizer,
  isSpeechRecognitionAvailable,
  enumerateAudioInputDevices,
  getPhysicalAudioStream,
  type AudioDebugState,
} from "@/lib/speechAnalysis";
import { savePractice, newId } from "@/lib/storage";
import type { SpeechMetrics } from "@/types";

type Stage = "setup" | "consent" | "recording" | "done" | "error";

export default function SelfIntroPracticePage() {
  const [uid, setUid] = useState<string | null>(null);
  const [stage, setStage] = useState<Stage>("setup");
  const [qIndex, setQIndex] = useState(0);
  const [error, setError] = useState("");
  const [elapsed, setElapsed] = useState(0);
  const [volume, setVolume] = useState(0);
  const [transcript, setTranscript] = useState("");
  const [metrics, setMetrics] = useState<SpeechMetrics | null>(null);
  const [saving, setSaving] = useState(false);

  // Audio hardware & live preview
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>("");
  const [preTestVolume, setPreTestVolume] = useState<number>(0);
  const [isHardwareMuted, setIsHardwareMuted] = useState(false);
  const [debugState, setDebugState] = useState<AudioDebugState | null>(null);
  const [showDiagnostics, setShowDiagnostics] = useState(false);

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

  // Enumerate audio input devices & select physical microphone
  useEffect(() => {
    enumerateAudioInputDevices().then(({ devices: devs, defaultPhysicalId }) => {
      setDevices(devs);
      if (defaultPhysicalId && !selectedDeviceId) {
        setSelectedDeviceId(defaultPhysicalId);
      }
    });
  }, [selectedDeviceId]);

  // Live microphone preview tester during consent stage
  useEffect(() => {
    let previewStream: MediaStream | null = null;
    let previewCtx: AudioContext | null = null;
    let previewInterval: any = null;

    if (stage === "consent") {
      const startPreview = async () => {
        try {
          previewStream = await getPhysicalAudioStream({ deviceId: selectedDeviceId || undefined });
          const devs = await navigator.mediaDevices.enumerateDevices();
          setDevices(devs.filter(d => d.kind === "audioinput"));

          const trk = previewStream.getAudioTracks()[0];
          if (trk) {
            if (trk.muted) setIsHardwareMuted(true);
            trk.onmute = () => setIsHardwareMuted(true);
            trk.onunmute = () => setIsHardwareMuted(false);
          }

          const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
          previewCtx = new AudioCtx();
          if (previewCtx.state === "suspended") {
            previewCtx.resume().catch(() => { });
          }

          const source = previewCtx.createMediaStreamSource(previewStream);
          const gain = previewCtx.createGain();
          gain.gain.value = 3.5; // 3.5x preamp for responsive live meter
          source.connect(gain);

          const analyser = previewCtx.createAnalyser();
          analyser.fftSize = 512;
          gain.connect(analyser);

          // Root to destination with a muted sink so Chromium pulls audio frames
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
            if (vol > 3) {
              setIsHardwareMuted(false);
            }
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
      previewCtx?.close().catch(() => { });
    };
  }, [stage, selectedDeviceId]);

  useEffect(() => {
    return () => {
      clearInterval(timerRef.current);
      clearInterval(volTimerRef.current);
      streamRef.current?.getTracks().forEach(t => t.stop());
    };
  }, []);

  const question = SELF_INTRO_QUESTIONS[qIndex];

  const startRecording = async () => {
    setError("");
    transcriptRef.current = "";
    setTranscript("");
    setElapsed(0);

    // Create AudioContext synchronously within user click gesture to prevent Chromium suspending it
    const AudioCtx = typeof window !== 'undefined' ? (window.AudioContext || (window as any).webkitAudioContext) : null;
    const userGestureCtx = AudioCtx ? new AudioCtx() : undefined;
    if (userGestureCtx && userGestureCtx.state === "suspended") {
      userGestureCtx.resume().catch(() => { });
    }

    try {
      const stream = await getPhysicalAudioStream({ deviceId: selectedDeviceId || undefined });
      streamRef.current = stream;

      const audioTracks = stream.getAudioTracks();
      if (!audioTracks || audioTracks.length === 0 || !audioTracks[0].enabled || audioTracks[0].readyState !== "live") {
        throw new Error("Microphone unavailable or inactive. Please check your audio device.");
      }
      if (audioTracks[0].muted) {
        setIsHardwareMuted(true);
      }
      audioTracks[0].onmute = () => {
        setIsHardwareMuted(true);
      };
      audioTracks[0].onunmute = () => {
        setIsHardwareMuted(false);
      };

      // Connect AudioAnalyzer with 3x preamp and muted destination sink
      const analyzer = new AudioAnalyzer();
      await analyzer.connect(stream, userGestureCtx);
      await analyzer.calibrate(400); // Quick 400ms ambient noise calibration
      analyzerRef.current = analyzer;
      analyzer.startRecording();

      // SpeechRecognition (if available in browser)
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
            transcriptConfRef.current = e.results.length > 0 ? c / e.results.length : 0;
            setTranscript(t.trim());
          };
          rec.start();
          recognizerRef.current = rec;
        }
      }

      // Elapsed seconds counter
      setElapsed(0);
      timerRef.current = setInterval(() => {
        setElapsed(e => e + 1);
      }, 1000);

      // Fast 50ms volume and debugState polling for ultra-smooth UI response
      volTimerRef.current = setInterval(() => {
        if (analyzerRef.current) {
          const curVol = analyzerRef.current.getCurrentVolume();
          const dbg = analyzerRef.current.getDebugState();
          setVolume(curVol);
          setDebugState(dbg);
          if (curVol > 8) {
            setIsHardwareMuted(false);
          }
        }
      }, 50);

      setStage("recording");
    } catch (err: any) {
      if (err.name === "NotAllowedError") {
        setError("Microphone permission was denied. Please allow microphone access in your browser settings and try again.");
      } else {
        setError(err.message || "We couldn't start recording. Please check your microphone and try again.");
      }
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
    const txM = transcriptRef.current
      ? computeTranscriptMetrics(transcriptRef.current, audioM.speechDuration ?? 0, transcriptConfRef.current)
      : null;

    const merged = mergeMetrics(audioM, txM);
    setMetrics(merged);

    if (uid) {
      setSaving(true);
      const sci = computeSpeakingConfidence(merged);
      await savePractice(uid, {
        id: newId(),
        userId: uid,
        type: "self-intro",
        questionId: question.id,
        questionText: question.text,
        completedAt: new Date().toISOString(),
        duration: elapsed,
        metrics: merged,
        speakingConfidenceIndicator: sci,
      });
      setSaving(false);
    }

    setStage("done");
  };

  const fmt = (s: number) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;

  return (
    <AppLayout>
      <div className="page-wrap" style={{ maxWidth: 640 }}>
        <div style={{ marginBottom: 24 }}>
          <Link href="/dashboard" style={{ fontSize: 13, color: "var(--text-3)" }}>← Dashboard</Link>
          <h1 className="page-title" style={{ marginTop: 8 }}>Self Introduction Practice</h1>
          <p className="page-subtitle">Record your answer and review your speaking metrics.</p>
        </div>

        {/* Setup */}
        {stage === "setup" && (
          <div className="card">
            <div className="card-body">
              <div style={{ marginBottom: 20 }}>
                <div className="label-cap" style={{ marginBottom: 6 }}>Select Question</div>
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {SELF_INTRO_QUESTIONS.map((q, i) => (
                    <div key={q.id} onClick={() => setQIndex(i)} className={`radio-opt${qIndex === i ? " sel" : ""}`}>
                      <div className="radio-dot" />
                      <span style={{ fontSize: 14 }}>{q.text}</span>
                    </div>
                  ))}
                </div>
              </div>
              <div className="alert alert-info" style={{ marginBottom: 20 }}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}><circle cx="12" cy="12" r="10" /><line x1="12" y1="16" x2="12" y2="12" /><line x1="12" y1="8" x2="12.01" y2="8" /></svg>
                <span>Target duration: <strong>1–2 minutes</strong>. Speak naturally — avoid memorising a script.</span>
              </div>
              <button className="btn btn-primary btn-full btn-lg" onClick={() => setStage("consent")}>Continue →</button>
            </div>
          </div>
        )}

        {/* Consent & Device Check */}
        {stage === "consent" && (
          <div className="card">
            <div className="card-body">
              <h2 style={{ fontSize: 17, fontWeight: 700, marginBottom: 12 }}>Recording Consent &amp; Microphone Test</h2>
              <p style={{ fontSize: 14, color: "var(--text-2)", lineHeight: 1.7, marginBottom: 16 }}>
                Your response will be recorded for interview performance analysis. Audio data is processed locally for metrics calculation and is not shared publicly.
              </p>

              {/* Hardware Mute Warning Banner */}
              {(isHardwareMuted || preTestVolume === 0) && (
                <div style={{
                  background: "rgba(239, 68, 68, 0.08)",
                  border: "1.5px solid #ef4444",
                  borderRadius: 8,
                  padding: "14px 16px",
                  marginBottom: 16,
                  display: "flex",
                  gap: 12,
                  alignItems: "flex-start"
                }}>
                  <span style={{ fontSize: 24, lineHeight: 1 }}>🔇</span>
                  <div>
                    <div style={{ fontWeight: 800, color: "#dc2626", fontSize: 14, marginBottom: 4 }}>
                      Check If Your Laptop Microphone is Muted in Windows
                    </div>
                    <div style={{ fontSize: 13, color: "var(--text)", lineHeight: 1.5 }}>
                      Notice the <strong>microphone icon with a red circle and cross (🎤❌)</strong> on the bottom right of your Windows taskbar.
                      <div style={{ marginTop: 6 }}>
                        • Press your laptop's mute hotkey: <strong>F4</strong> or <strong>Fn + F4</strong>
                        <br />
                        • Or press <strong>Win + Alt + K</strong> to unmute in Windows 11
                        <br />
                        • Or click that taskbar microphone icon to unmute
                      </div>
                    </div>
                  </div>
                </div>
              )}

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
                  <span style={{ fontSize: 12, fontWeight: 600, color: preTestVolume > 8 ? "var(--green)" : "var(--text-3)" }}>
                    {preTestVolume > 8 ? "✓ Sound Detected" : "Waiting for sound..."}
                  </span>
                </div>
                <div style={{ height: 10, background: "rgba(0,0,0,0.06)", borderRadius: 5, overflow: "hidden" }}>
                  <div style={{
                    height: "100%",
                    width: `${Math.min(100, preTestVolume)}%`,
                    background: preTestVolume > 8 ? "var(--green, #10b981)" : "var(--blue, #2563eb)",
                    borderRadius: 5,
                    transition: "width 0.08s ease"
                  }} />
                </div>
              </div>

              <div className="alert alert-info" style={{ marginBottom: 24 }}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}><circle cx="12" cy="12" r="10" /><line x1="12" y1="16" x2="12" y2="12" /><line x1="12" y1="8" x2="12.01" y2="8" /></svg>
                Transcript analysis requires a browser that supports the Web Speech API. If unavailable, audio timing metrics will still be calculated.
              </div>
              <div style={{ display: "flex", gap: 10 }}>
                <button className="btn btn-outline" onClick={() => setStage("setup")}>Back</button>
                <button className="btn btn-primary btn-lg" onClick={startRecording} style={{ flex: 1 }}>Allow &amp; Start Recording</button>
              </div>
            </div>
          </div>
        )}

        {/* Recording */}
        {stage === "recording" && (
          <div className="card">
            <div className="card-body">
              <div className="question-card" style={{ marginBottom: 20 }}>
                <div className="question-num">Question</div>
                <div className="question-text">{question.text}</div>
              </div>

              {/* Zero Audio / Hardware Mute Warning Banner during Recording */}
              {(isHardwareMuted || (elapsed >= 3 && volume === 0 && (debugState?.currentRms ?? 0) === 0)) && (
                <div style={{
                  background: "rgba(239, 68, 68, 0.12)",
                  border: "2px solid #ef4444",
                  borderRadius: 8,
                  padding: "12px 16px",
                  marginBottom: 16,
                  display: "flex",
                  gap: 10,
                  alignItems: "center"
                }}>
                  <span style={{ fontSize: 22 }}>🔇</span>
                  <div style={{ fontSize: 13, color: "var(--text)", lineHeight: 1.4 }}>
                    <strong style={{ color: "#dc2626" }}>Microphone is Muted in Windows!</strong>
                    <div>Press <strong>F4</strong> (or <strong>Fn + F4</strong>) on your keyboard to unmute, or click the 🎤❌ icon in your Windows taskbar.</div>
                  </div>
                </div>
              )}

              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 16 }}>
                <div className="rec-indicator"><div className="rec-dot" /> Recording</div>
                <div style={{ fontSize: 28, fontWeight: 800, fontVariantNumeric: "tabular-nums", color: "var(--text)" }}>{fmt(elapsed)}</div>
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
              <div style={{ height: 44, background: "var(--bg)", borderRadius: 8, overflow: "hidden", marginBottom: 20, display: "flex", alignItems: "center", justifyContent: "center" }}>
                <div style={{ display: "flex", alignItems: "flex-end", gap: 3, height: "100%", padding: "6px 8px" }}>
                  {Array.from({ length: 24 }).map((_, i) => {
                    const normalizedVol = volume / 255;
                    const h = Math.max(4, Math.min(36, normalizedVol * 36 * (0.5 + Math.sin(i * 0.4) * 0.4 + Math.random() * 0.2)));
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
              </div>

              {transcript && (
                <div style={{ background: "var(--bg)", borderRadius: 8, padding: 12, marginBottom: 20, fontSize: 13, color: "var(--text-2)", lineHeight: 1.6, maxHeight: 80, overflow: "auto" }}>
                  <span style={{ fontSize: 11, fontWeight: 700, color: "var(--text-3)", textTransform: "uppercase", letterSpacing: "0.05em" }}>Live transcript · </span>
                  {transcript}
                </div>
              )}

              <button className="btn btn-danger btn-full btn-lg" onClick={stopRecording}>
                ⬛ Stop Recording
              </button>
            </div>
          </div>
        )}

        {/* Error */}
        {stage === "error" && (
          <div className="card">
            <div className="card-body">
              <div className="alert alert-danger" style={{ marginBottom: 20 }}><span>{error}</span></div>
              <div style={{ padding: "14px", background: "var(--bg)", borderRadius: 8, fontSize: 13, color: "var(--text-2)", marginBottom: 20 }}>
                <div style={{ fontWeight: 700, marginBottom: 6, color: "var(--text)" }}>Troubleshooting Steps:</div>
                <ul style={{ margin: 0, paddingLeft: 18, lineHeight: 1.7 }}>
                  <li>Check if the <strong>microphone icon with a red X (🎤❌)</strong> appears in your Windows taskbar tray. Press <strong>F4</strong> or <strong>Fn + F4</strong> to unmute.</li>
                  <li>Check Windows <strong>Settings → System → Sound → Input</strong> and verify the input volume slider is above 80%.</li>
                  <li>Check Windows <strong>Settings → Privacy &amp; security → Microphone</strong> and verify app access is enabled.</li>
                </ul>
              </div>
              <button className="btn btn-outline" onClick={() => setStage("setup")}>← Back</button>
            </div>
          </div>
        )}

        {/* Done */}
        {stage === "done" && metrics && (
          <div>
            <div className="card" style={{ marginBottom: 20 }}>
              <div className="card-header">
                <span className="section-title">Recording Complete ✓</span>
                {saving && <span className="spinner" />}
              </div>
              <div className="card-body">
                <p style={{ fontSize: 13.5, color: "var(--text-2)", marginBottom: 20, lineHeight: 1.6 }}>
                  The following metrics were calculated from your actual recording:
                </p>

                {/* State 1: Zero Speech Detected */}
                {metrics.speechDuration === 0 && (
                  <div style={{
                    background: "rgba(239, 68, 68, 0.08)",
                    border: "1px solid rgba(239, 68, 68, 0.2)",
                    borderRadius: 8,
                    padding: "18px 20px",
                    marginBottom: 20,
                    textAlign: "center"
                  }}>
                    <div style={{ fontSize: 17, fontWeight: 800, color: "var(--red, #dc2626)", marginBottom: 8 }}>
                      NO SPEECH DETECTED ({metrics.totalDuration.toFixed(1)}s RECORDING)
                    </div>
                    <div style={{
                      background: "rgba(239, 68, 68, 0.1)",
                      border: "1px solid rgba(239, 68, 68, 0.25)",
                      borderRadius: 6,
                      padding: "12px 14px",
                      margin: "0 auto 16px auto",
                      textAlign: "left",
                      fontSize: 13.5,
                      color: "var(--text)"
                    }}>
                      <strong style={{ color: "#dc2626" }}>⚠️ Windows Microphone Mute Detected:</strong>
                      <div style={{ marginTop: 4, lineHeight: 1.6 }}>
                        Notice the <strong>microphone icon with a red cross (🎤❌)</strong> on the bottom right of your Windows taskbar.
                        <br />
                        1. Press <strong>F4</strong> (or <strong>Fn + F4</strong>) on your laptop keyboard to unmute.
                        <br />
                        2. Or press <strong>Win + Alt + K</strong> to toggle Windows microphone mute.
                        <br />
                        3. The red cross in your Windows taskbar will disappear, and audio will be received.
                      </div>
                    </div>
                    <button
                      className="btn btn-primary"
                      onClick={() => { setStage("consent"); setMetrics(null); setElapsed(0); }}
                      style={{ fontWeight: 600 }}
                    >
                      Unmute &amp; Record Again
                    </button>
                  </div>
                )}

                {/* State 2: Insufficient Speech (< 3s) */}
                {metrics.speechDuration > 0 && metrics.speechDuration < 3.0 && (
                  <div style={{
                    background: "rgba(245, 158, 11, 0.08)",
                    border: "1px solid rgba(245, 158, 11, 0.2)",
                    borderRadius: 8,
                    padding: "16px 20px",
                    marginBottom: 20,
                    textAlign: "center"
                  }}>
                    <div style={{ fontSize: 16, fontWeight: 700, color: "var(--amber, #d97706)", marginBottom: 6 }}>
                      INSUFFICIENT SPEECH DATA
                    </div>
                    <p style={{ fontSize: 13.5, color: "var(--text-2)", margin: "0 0 14px 0", lineHeight: 1.5 }}>
                      Only {metrics.speechDuration.toFixed(1)}s of speech was detected. Please provide a spoken answer of at least 15–30 seconds for an accurate performance indicator.
                    </p>
                    <button
                      className="btn btn-outline btn-sm"
                      onClick={() => { setStage("consent"); setMetrics(null); setElapsed(0); }}
                      style={{ fontWeight: 600 }}
                    >
                      Record Again
                    </button>
                  </div>
                )}

                <div className="label-cap" style={{ marginBottom: 10, color: "var(--text-3)", fontSize: 11, letterSpacing: "0.06em" }}>
                  MEASURED AUDIO TIMING
                </div>

                <div className="grid-2" style={{ gap: 16 }}>
                  <MetricRow label="Total Duration" value={`${metrics.totalDuration.toFixed(1)}s`} />
                  <MetricRow label="Speech Duration" value={`${metrics.speechDuration.toFixed(1)}s`} />
                  <MetricRow label="Silence Duration" value={`${(metrics.silenceDuration ?? Math.max(0, metrics.totalDuration - metrics.speechDuration)).toFixed(1)}s`} />
                  <MetricRow
                    label="Speech / Total Ratio"
                    value={`${(metrics.speechToSilenceRatio * 100).toFixed(0)}%`}
                    highlight={metrics.speechToSilenceRatio >= 0.5 ? "ok" : metrics.speechToSilenceRatio >= 0.25 ? "warn" : undefined}
                  />
                  <MetricRow label="Pause Count" value={String(metrics.pauseCount)} />
                  <MetricRow label="Long Pauses (>2s)" value={String(metrics.longPauseCount)} highlight={metrics.longPauseCount > 3 ? "warn" : "ok"} />
                  {metrics.wordsPerMinute !== null && <MetricRow label="Speaking Rate" value={`${metrics.wordsPerMinute} WPM`} highlight={metrics.wordsPerMinute >= 100 && metrics.wordsPerMinute <= 150 ? "ok" : "warn"} />}
                  {metrics.wordCount !== null && <MetricRow label="Word Count" value={String(metrics.wordCount)} />}
                  {metrics.fillerWordCount !== null && <MetricRow label="Filler Words" value={String(metrics.fillerWordCount)} highlight={metrics.fillerWordCount > 5 ? "warn" : "ok"} />}
                </div>

                {/* Diagnostics Toggle */}
                <div style={{ marginTop: 16, textAlign: "right" }}>
                  <button
                    type="button"
                    onClick={() => setShowDiagnostics(!showDiagnostics)}
                    style={{ background: "none", border: "none", color: "var(--text-3)", fontSize: 12, cursor: "pointer", textDecoration: "underline" }}
                  >
                    ⚙ {showDiagnostics ? "Hide Audio Diagnostics" : "View Audio Diagnostics"}
                  </button>
                </div>

                {showDiagnostics && (
                  <div style={{
                    marginTop: 10,
                    padding: "12px 16px",
                    background: "var(--bg)",
                    borderRadius: 8,
                    fontSize: 12,
                    fontFamily: "monospace",
                    color: "var(--text-2)",
                    border: "1px solid var(--border)"
                  }}>
                    <div style={{ fontWeight: 700, marginBottom: 8, color: "var(--text)" }}>Audio Diagnostics Data:</div>
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "6px 16px" }}>
                      <div>Current Volume: {volume}</div>
                      <div>Noise Floor: {debugState?.noiseFloor ? debugState.noiseFloor.toFixed(6) : "N/A"}</div>
                      <div>Speech Threshold: {debugState?.speechThreshold ? debugState.speechThreshold.toFixed(6) : "N/A"}</div>
                      <div>Peak Signal RMS: {debugState?.currentRms ? debugState.currentRms.toFixed(6) : "N/A"}</div>
                      <div>AudioContext State: {debugState?.audioContextState ?? "N/A"}</div>
                      <div>Track State: {debugState?.micTrackLive ? "LIVE" : "INACTIVE"}</div>
                      <div>Hardware Mute: {isHardwareMuted ? "YES (MUTED)" : "NO (ACTIVE)"}</div>
                      <div>VAD State: {debugState?.isSpeechActive ? "SPEECH" : "SILENCE"}</div>
                    </div>
                  </div>
                )}

                {metrics.transcript && (
                  <div style={{ marginTop: 20 }}>
                    <div className="label-cap" style={{ marginBottom: 6 }}>Transcript</div>
                    <div style={{ background: "var(--bg)", borderRadius: 8, padding: 14, fontSize: 13.5, color: "var(--text-2)", lineHeight: 1.7 }}>
                      {metrics.transcript}
                    </div>
                  </div>
                )}

                {!metrics.wordsPerMinute && !metrics.transcript && (
                  <div className="alert alert-warning" style={{ marginTop: 16 }}>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" /><line x1="12" y1="9" x2="12" y2="13" /><line x1="12" y1="17" x2="12.01" y2="17" /></svg>
                    Transcript analysis is not available in this browser. Audio timing metrics were still calculated.
                  </div>
                )}
              </div>
            </div>

            <div style={{ display: "flex", gap: 10 }}>
              <button className="btn btn-outline" onClick={() => { setStage("setup"); setMetrics(null); setTranscript(""); setElapsed(0); }}>
                Practice Again
              </button>
              <Link href="/practice/speaking" className="btn btn-primary">Next: Speaking Performance →</Link>
            </div>
          </div>
        )}
      </div>
    </AppLayout>
  );
}

function MetricRow({ label, value, highlight }: { label: string; value: string; highlight?: "ok" | "warn" }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "10px 0", borderBottom: "1px solid var(--border)" }}>
      <span style={{ fontSize: 13.5, color: "var(--text-2)" }}>{label}</span>
      <span style={{ fontWeight: 700, fontSize: 14, color: highlight === "ok" ? "var(--green)" : highlight === "warn" ? "var(--amber)" : "var(--text)" }}>{value}</span>
    </div>
  );
}
