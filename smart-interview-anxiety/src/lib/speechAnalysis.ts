import type { SpeechMetrics, ComponentScores, FeedbackItem, InterviewResponse } from '@/types';

const FILLER_WORDS = ['um', 'uh', 'like', 'basically', 'actually', 'you know', 'right', 'so', 'well'];
const PAUSE_GAP = 0.8;          // seconds of silence = pause
const LONG_PAUSE_GAP = 2.0;     // seconds = long pause

// ── Audio level sampling ─────────────────────────────────
export interface AudioSample {
  time: number;
  rms: number;
  peak?: number;
  zcr?: number;
  voiceEnergy?: number;
}

export interface AudioDebugState {
  micConnected: boolean;
  micTrackLive: boolean;
  audioContextState: string;
  currentRms: number;
  noiseFloor: number;
  speechThreshold: number;
  isSpeechActive: boolean;
  speechDuration: number;
  segmentCount: number;
}

export class AudioAnalyzer {
  private ctx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private processor: ScriptProcessorNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private preamp: GainNode | null = null;
  private silenceGain: GainNode | null = null;
  private audioTrack: MediaStreamTrack | null = null;
  private samples: AudioSample[] = [];
  private sampleIntervalId: any = null;
  private startTime = 0;
  private realStartTime = 0;
  private isRecording = false;
  private lastPcmRms = 0;
  public noiseFloor = 0.001; // Normalized float RMS noise floor
  public speechThreshold = 0.002;
  private livePeak = 0.004;
  private liveInSpeech = false;
  private liveOnsetAccum = 0;
  private liveSilenceAccum = 0;
  private liveSpeechDuration = 0;
  private liveSegmentCount = 0;

  async connect(stream: MediaStream, userCtx?: AudioContext | null) {
    if (!stream) {
      throw new Error("No media stream provided");
    }
    const audioTracks = stream.getAudioTracks();
    if (audioTracks.length === 0) {
      throw new Error("No audio tracks found in microphone stream");
    }
    const track = audioTracks[0];
    if (!track.enabled) {
      track.enabled = true;
    }
    this.audioTrack = track;

    if (userCtx) {
      this.ctx = userCtx;
    } else {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (!AudioCtx) {
        throw new Error("Web Audio API is not supported in this browser");
      }
      this.ctx = new AudioCtx();
    }

    if (this.ctx.state === 'suspended') {
      try {
        await this.ctx.resume();
      } catch (e) {
        console.warn("AudioContext resume pending user gesture:", e);
      }
    }

    this.source = this.ctx.createMediaStreamSource(stream);

    // 3.0x digital preamp to normalize low-gain Windows laptop digital microphones
    this.preamp = this.ctx.createGain();
    this.preamp.gain.value = 3.0;
    this.source.connect(this.preamp);

    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 1024;
    this.analyser.smoothingTimeConstant = 0.2; // fast response to speech transients
    this.preamp.connect(this.analyser);

    // Muted gain sink connected to destination.
    // In Chromium/Edge, MediaStreamAudioSourceNode and AnalyserNode must be rooted
    // into destination to ensure the OS audio pull rendering thread stays active.
    this.silenceGain = this.ctx.createGain();
    this.silenceGain.gain.value = 0;
    this.analyser.connect(this.silenceGain);
    this.silenceGain.connect(this.ctx.destination);

    // Hardware PCM direct buffer capture via ScriptProcessorNode
    // This receives real audio buffers straight from the native OS audio thread
    try {
      this.processor = this.ctx.createScriptProcessor(2048, 1, 1);
      this.processor.onaudioprocess = (e) => {
        const input = e.inputBuffer.getChannelData(0);
        let sumSq = 0;
        let sum = 0;
        const len = input.length;
        for (let i = 0; i < len; i++) sum += input[i];
        const mean = sum / len;
        for (let i = 0; i < len; i++) {
          const val = input[i] - mean;
          sumSq += val * val;
        }
        const pcmRms = Math.sqrt(sumSq / len);
        if (pcmRms > 0) {
          this.lastPcmRms = pcmRms;
        }
      };
      this.source.connect(this.processor);
      this.processor.connect(this.silenceGain);
    } catch (e) {
      console.warn("ScriptProcessor fallback warning:", e);
    }

    // Pin to window to avoid Chromium V8 prematurely garbage collecting the MediaStreamAudioSourceNode
    if (typeof window !== 'undefined') {
      (window as any).__calmhire_source = this.source;
      (window as any).__calmhire_ctx = this.ctx;
      (window as any).__calmhire_processor = this.processor;
    }
  }

  private measureFrame(): { rms: number; peak: number; zcr: number; voiceEnergy: number } {
    if (!this.analyser || !this.ctx) return { rms: this.lastPcmRms, peak: 0, zcr: 0, voiceEnergy: 0 };

    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => { });
    }

    const bufferLength = this.analyser.fftSize;
    const timeData = new Float32Array(bufferLength);

    let hasFloatData = false;
    if (typeof this.analyser.getFloatTimeDomainData === 'function') {
      this.analyser.getFloatTimeDomainData(timeData);
      for (let i = 0; i < bufferLength; i++) {
        if (timeData[i] !== 0) {
          hasFloatData = true;
          break;
        }
      }
    }

    if (!hasFloatData) {
      const byteData = new Uint8Array(bufferLength);
      this.analyser.getByteTimeDomainData(byteData);
      for (let i = 0; i < bufferLength; i++) {
        timeData[i] = (byteData[i] - 128) / 128.0;
      }
    }

    // DC offset removal: calculate mean
    let sum = 0;
    for (let i = 0; i < bufferLength; i++) {
      sum += timeData[i];
    }
    const mean = sum / bufferLength;

    // True physical RMS, peak amplitude, and zero-crossing rate calculation
    let sumSq = 0;
    let peak = 0;
    let zeroCrossings = 0;
    for (let i = 0; i < bufferLength; i++) {
      const val = timeData[i] - mean;
      sumSq += val * val;
      const absVal = Math.abs(val);
      if (absVal > peak) peak = absVal;
      if (i > 0) {
        const prevVal = timeData[i - 1] - mean;
        if ((val >= 0 && prevVal < 0) || (val < 0 && prevVal >= 0)) {
          zeroCrossings++;
        }
      }
    }
    const analyserRms = Math.sqrt(sumSq / bufferLength);
    const zcr = zeroCrossings / bufferLength;

    // Human vocal frequency band analysis (300Hz - 3400Hz)
    const freqData = new Uint8Array(this.analyser.frequencyBinCount);
    this.analyser.getByteFrequencyData(freqData);
    const sampleRate = this.ctx.sampleRate || 44100;
    const hzPerBin = (sampleRate / 2) / this.analyser.frequencyBinCount;
    const startBin = Math.max(0, Math.floor(300 / hzPerBin));
    const endBin = Math.min(freqData.length, Math.ceil(3400 / hzPerBin));

    let voiceFreqSum = 0;
    let voiceFreqCount = 0;
    for (let i = startBin; i < endBin; i++) {
      voiceFreqSum += freqData[i];
      voiceFreqCount++;
    }
    const voiceEnergy = voiceFreqCount > 0 ? voiceFreqSum / voiceFreqCount : 0;

    // Use maximum of AnalyserNode and direct PCM buffer to eliminate zero-read browser quirks
    const rms = Math.max(analyserRms, this.lastPcmRms);

    return { rms, peak, zcr, voiceEnergy };
  }

  async calibrate(durationMs: number = 800): Promise<number> {
    return new Promise((resolve) => {
      const tempSamples: number[] = [];
      const interval = setInterval(() => {
        const frame = this.measureFrame();
        tempSamples.push(frame.rms);
      }, 25);

      setTimeout(() => {
        clearInterval(interval);
        tempSamples.sort((a, b) => a - b);
        const validSamples = tempSamples.slice(0, Math.max(1, Math.floor(tempSamples.length * 0.70)));
        const avgNoise = validSamples.length > 0 ? validSamples.reduce((a, b) => a + b, 0) / validSamples.length : 0.001;

        this.noiseFloor = Math.max(0.0005, Math.min(0.025, avgNoise));
        this.speechThreshold = this.noiseFloor + Math.max(0.0008, this.noiseFloor * 0.60);
        this.livePeak = this.speechThreshold * 2.5;
        resolve(this.noiseFloor);
      }, durationMs);
    });
  }

  startRecording() {
    if (this.ctx?.state === 'suspended') {
      this.ctx.resume().catch(() => { });
    }
    this.startTime = this.ctx ? this.ctx.currentTime : (Date.now() / 1000);
    this.realStartTime = Date.now();
    this.samples = [];
    this.isRecording = true;
    this.liveInSpeech = false;
    this.liveOnsetAccum = 0;
    this.liveSilenceAccum = 0;
    this.liveSpeechDuration = 0;
    this.liveSegmentCount = 0;

    // Fixed 25ms sampling interval (40 frames per second) for uniform, high-accuracy VAD
    this.sampleIntervalId = setInterval(() => {
      this.captureSample();
    }, 25);
  }

  private captureSample = () => {
    if (!this.isRecording || !this.ctx) return;
    const { rms, peak, zcr, voiceEnergy } = this.measureFrame();
    const currentTime = this.ctx.currentTime - this.startTime;
    this.samples.push({
      time: Math.max(0, currentTime),
      rms,
      peak,
      zcr,
      voiceEnergy
    });

    // Real-time dynamic speech tracking
    if (rms < this.noiseFloor && rms > 0.0002) {
      this.noiseFloor = this.noiseFloor * 0.95 + rms * 0.05;
    }
    if (rms > this.livePeak) {
      this.livePeak = this.livePeak * 0.85 + rms * 0.15;
    }
    this.speechThreshold = this.noiseFloor + Math.max(0.0005, (this.livePeak - this.noiseFloor) * 0.28);

    const dt = 0.025;
    const isFrameSpeech = rms >= this.speechThreshold;

    if (isFrameSpeech) {
      this.liveSilenceAccum = 0;
      if (!this.liveInSpeech) {
        this.liveOnsetAccum += dt;
        if (this.liveOnsetAccum >= 0.075) { // 75ms onset
          this.liveInSpeech = true;
          this.liveSegmentCount++;
          this.liveSpeechDuration += this.liveOnsetAccum;
        }
      } else {
        this.liveSpeechDuration += dt;
      }
    } else {
      if (!this.liveInSpeech) {
        this.liveOnsetAccum = Math.max(0, this.liveOnsetAccum - dt * 0.5);
      } else {
        this.liveSilenceAccum += dt;
        if (this.liveSilenceAccum >= 0.350) { // 350ms hangover
          this.liveInSpeech = false;
          this.liveOnsetAccum = 0;
        } else {
          this.liveSpeechDuration += dt;
        }
      }
    }
  };

  getCurrentVolume(): number {
    if (this.analyser) {
      const freqData = new Uint8Array(this.analyser.frequencyBinCount);
      this.analyser.getByteFrequencyData(freqData);
      let sum = 0;
      for (let i = 0; i < freqData.length; i++) sum += freqData[i];
      const avg = sum / freqData.length;
      if (avg > 4) {
        return Math.min(255, Math.round((avg - 4) * 4.5));
      }
    }
    const lastRms = this.samples.length > 0 ? this.samples[this.samples.length - 1].rms : this.lastPcmRms;
    if (lastRms === 0) return 0;
    const normalized = Math.min(1.0, Math.max(0, (lastRms - 0.0002) * 100));
    return Math.round(normalized * 255);
  }

  getDebugState(): AudioDebugState {
    const lastSample = this.samples.length > 0 ? this.samples[this.samples.length - 1] : null;
    return {
      micConnected: !!this.source,
      micTrackLive: this.audioTrack ? this.audioTrack.readyState === 'live' && this.audioTrack.enabled : false,
      audioContextState: this.ctx ? this.ctx.state : 'uninitialized',
      currentRms: lastSample ? Math.round(lastSample.rms * 10000) / 10000 : Math.round(this.lastPcmRms * 10000) / 10000,
      noiseFloor: Math.round(this.noiseFloor * 10000) / 10000,
      speechThreshold: Math.round(this.speechThreshold * 10000) / 10000,
      isSpeechActive: this.liveInSpeech,
      speechDuration: Math.round(this.liveSpeechDuration * 10) / 10,
      segmentCount: this.liveSegmentCount
    };
  }

  stop(): { samples: AudioSample[]; duration: number; noiseFloor: number } {
    this.isRecording = false;
    if (this.sampleIntervalId) {
      clearInterval(this.sampleIntervalId);
      this.sampleIntervalId = null;
    }

    const endAudioTime = this.ctx ? this.ctx.currentTime : (Date.now() / 1000);
    const audioDuration = this.ctx ? Math.max(0, endAudioTime - this.startTime) : 0;
    const wallDuration = (Date.now() - this.realStartTime) / 1000;
    const duration = audioDuration > 0 ? audioDuration : wallDuration;

    try {
      this.processor?.disconnect();
      this.silenceGain?.disconnect();
      this.preamp?.disconnect();
      this.source?.disconnect();
      this.ctx?.close().catch(() => { });
    } catch (e) { }

    return { samples: this.samples, duration, noiseFloor: this.noiseFloor };
  }
}

// ── Compute metrics from audio samples ──────────────────
export function computeAudioMetrics(
  samples: AudioSample[],
  totalDuration: number,
  noiseFloor: number = 0.001
): Partial<SpeechMetrics> {
  const roundedDuration = Math.round(totalDuration * 10) / 10;

  if (!samples || samples.length === 0 || totalDuration <= 0) {
    return {
      totalDuration: roundedDuration,
      speechDuration: 0,
      silenceDuration: roundedDuration,
      pauseCount: 0,
      longPauseCount: 0,
      speechToSilenceRatio: 0,
      avgVolume: 0,
      volumeStability: 100,
      speechSegments: [],
      speechState: 'no_speech'
    };
  }

  // Sort RMS distribution to determine acoustic percentiles of this specific recording
  const sortedRms = samples.map(s => s.rms).sort((a, b) => a - b);
  const p10 = sortedRms[Math.floor(sortedRms.length * 0.10)] ?? 0.0005;
  const p50 = sortedRms[Math.floor(sortedRms.length * 0.50)] ?? 0.0010;
  const p80 = sortedRms[Math.floor(sortedRms.length * 0.80)] ?? 0.0020;
  const p95 = sortedRms[Math.floor(sortedRms.length * 0.95)] ?? 0.0030;
  const maxRms = sortedRms[sortedRms.length - 1] ?? 0;

  const isDigitalSilence = maxRms < 0.00008;

  if (isDigitalSilence) {
    return {
      totalDuration: roundedDuration,
      speechDuration: 0,
      silenceDuration: roundedDuration,
      pauseCount: 0,
      longPauseCount: 0,
      speechToSilenceRatio: 0,
      avgVolume: 0,
      volumeStability: 100,
      speechSegments: [],
      speechState: 'no_speech'
    };
  }

  // Adaptive Speech Threshold: sits between noise floor (p10) and speech energy (p80)
  // Sensitive to low-gain Windows digital microphones
  const delta = p80 - p10;
  const SPEECH_THRESHOLD = delta > 0.0003
    ? (p10 + delta * 0.22)
    : (p10 + Math.max(0.0001, (maxRms - p10) * 0.20));
  const ONSET_DURATION = 0.050;   // 50ms voice onset
  const HANGOVER_DURATION = 0.250; // 250ms hangover

  let inSpeech = false;
  let onsetEnergyTime = 0;
  let onsetStartTime = 0;
  let lastSpeechEndTime = 0;
  let currentSegmentStart = 0;
  const speechSegments: { start: number; end: number }[] = [];

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const dt = i < samples.length - 1 ? Math.max(0.005, samples[i + 1].time - s.time) : 0.025;

    // Frame classification: energy above adaptive speech threshold
    const isSpeechFrame = s.rms >= SPEECH_THRESHOLD;

    if (isSpeechFrame) {
      if (!inSpeech) {
        if (onsetEnergyTime === 0) {
          onsetStartTime = s.time;
        }
        onsetEnergyTime += dt;
        if (onsetEnergyTime >= ONSET_DURATION) {
          inSpeech = true;
          currentSegmentStart = onsetStartTime;
          lastSpeechEndTime = s.time + dt;
        }
      } else {
        lastSpeechEndTime = s.time + dt;
      }
    } else {
      if (!inSpeech) {
        onsetEnergyTime = Math.max(0, onsetEnergyTime - dt * 0.5);
        if (onsetEnergyTime === 0) onsetStartTime = 0;
      } else {
        const silenceElapsed = s.time - lastSpeechEndTime;
        if (silenceElapsed >= HANGOVER_DURATION) {
          inSpeech = false;
          speechSegments.push({
            start: currentSegmentStart,
            end: lastSpeechEndTime
          });
          onsetEnergyTime = 0;
          onsetStartTime = 0;
        }
      }
    }
  }

  // Close final speech segment if active when recording ended
  if (inSpeech) {
    speechSegments.push({
      start: currentSegmentStart,
      end: Math.min(totalDuration, lastSpeechEndTime)
    });
  }

  // Merge micro-breaths (< 250ms)
  const mergedSegments: { start: number; end: number }[] = [];
  for (const seg of speechSegments) {
    if (mergedSegments.length === 0) {
      mergedSegments.push({ ...seg });
    } else {
      const prev = mergedSegments[mergedSegments.length - 1];
      if (seg.start - prev.end < 0.25) {
        prev.end = seg.end;
      } else {
        mergedSegments.push({ ...seg });
      }
    }
  }

  const rawSpeechDuration = mergedSegments.reduce((sum, seg) => sum + Math.max(0, seg.end - seg.start), 0);
  const speechDuration = Math.min(roundedDuration, Math.round(rawSpeechDuration * 10) / 10);
  const silenceDuration = Math.max(0, Math.round((roundedDuration - speechDuration) * 10) / 10);
  const speechToSilenceRatio = roundedDuration > 0 ? Math.round((speechDuration / roundedDuration) * 100) / 100 : 0;

  let speechState: 'no_speech' | 'insufficient_speech' | 'speech_available';
  if (speechDuration === 0 || rawSpeechDuration < 0.2) {
    speechState = 'no_speech';
  } else if (speechDuration < 3.0) {
    speechState = 'insufficient_speech';
  } else {
    speechState = 'speech_available';
  }

  let pauseCount = 0;
  let longPauseCount = 0;

  for (let i = 1; i < mergedSegments.length; i++) {
    const gap = mergedSegments[i].start - mergedSegments[i - 1].end;
    if (gap >= PAUSE_GAP) pauseCount++;
    if (gap >= LONG_PAUSE_GAP) longPauseCount++;
  }

  if (mergedSegments.length > 0) {
    const startGap = mergedSegments[0].start;
    const endGap = roundedDuration - mergedSegments[mergedSegments.length - 1].end;
    if (startGap >= LONG_PAUSE_GAP) longPauseCount++;
    if (endGap >= LONG_PAUSE_GAP) longPauseCount++;
  }

  const speechSamples = samples.filter(s => s.rms >= SPEECH_THRESHOLD);
  const avgSpeechRms = speechSamples.length > 0
    ? speechSamples.reduce((a, b) => a + b.rms, 0) / speechSamples.length
    : 0;

  let volumeStability = 100;
  if (speechSamples.length > 3 && avgSpeechRms > 0) {
    const variance = speechSamples.reduce((sum, s) => sum + Math.pow(s.rms - avgSpeechRms, 2), 0) / speechSamples.length;
    const stdDev = Math.sqrt(variance);
    const cv = stdDev / avgSpeechRms;
    volumeStability = Math.max(0, Math.min(100, Math.round(100 - cv * 65)));
  }

  const avgTotalRms = samples.reduce((a, b) => a + b.rms, 0) / samples.length;
  const avgVolume = Math.min(255, Math.round(avgTotalRms * 1000));

  return {
    totalDuration: roundedDuration,
    speechDuration,
    silenceDuration,
    pauseCount,
    longPauseCount,
    speechToSilenceRatio,
    avgVolume,
    volumeStability,
    speechSegments: mergedSegments,
    speechState
  };
}

// ── Transcript-based metrics ─────────────────────────────
export function computeTranscriptMetrics(
  transcript: string,
  speechDuration: number,
  transcriptConfidence: number | null = null
): Partial<SpeechMetrics> {
  const words = transcript.trim().split(/\s+/).filter(Boolean);
  const wordCount = words.length;

  // Words per minute (calculated only when reliable speech data is available: speechDuration >= 3.0s)
  const wordsPerMinute = speechDuration >= 3.0 && wordCount > 0
    ? Math.round((wordCount / speechDuration) * 60)
    : null;

  // Filler word detection
  const lowerTranscript = transcript.toLowerCase();
  const foundFillers: string[] = [];
  let fillerCount = 0;
  for (const filler of FILLER_WORDS) {
    const regex = new RegExp(`\\b${filler}\\b`, 'gi');
    const matches = lowerTranscript.match(regex) || [];
    if (matches.length > 0) {
      foundFillers.push(`${filler} (×${matches.length})`);
      fillerCount += matches.length;
    }
  }

  return {
    transcript,
    wordCount,
    wordsPerMinute,
    fillerWordCount: fillerCount,
    fillerWords: foundFillers.length > 0 ? foundFillers : null,
    transcriptConfidence
  };
}

// ── Merge audio + transcript metrics ────────────────────
export function mergeMetrics(
  audio: Partial<SpeechMetrics>,
  transcript: Partial<SpeechMetrics> | null
): SpeechMetrics {
  return {
    totalDuration: audio.totalDuration ?? 0,
    speechDuration: audio.speechDuration ?? 0,
    silenceDuration: audio.silenceDuration ?? 0,
    pauseCount: audio.pauseCount ?? 0,
    longPauseCount: audio.longPauseCount ?? 0,
    speechToSilenceRatio: audio.speechToSilenceRatio ?? 0,
    avgVolume: audio.avgVolume ?? 0,
    volumeStability: audio.volumeStability ?? 100,
    transcript: transcript?.transcript ?? null,
    transcriptConfidence: transcript?.transcriptConfidence ?? null,
    wordCount: transcript?.wordCount ?? null,
    wordsPerMinute: transcript?.wordsPerMinute ?? null,
    fillerWordCount: transcript?.fillerWordCount ?? null,
    fillerWords: transcript?.fillerWords ?? null,
    speechSegments: audio.speechSegments ?? [],
    speechState: audio.speechState ?? (audio.speechDuration && audio.speechDuration >= 3.0 ? 'speech_available' : audio.speechDuration && audio.speechDuration > 0 ? 'insufficient_speech' : 'no_speech')
  };
}

export interface PerformanceBreakdown {
  speakingRateScore: number | null;
  voiceClarityScore: number | null;
  fluencyScore: number;
  pauseControlScore: number;
  fillerControlScore: number | null;
  volumeStabilityScore: number;
  overallScore: number;
}

export function computePerformanceBreakdown(metrics: SpeechMetrics): PerformanceBreakdown | null {
  if (!metrics || metrics.speechDuration < 3.0 || metrics.speechState === 'no_speech' || metrics.speechState === 'insufficient_speech') return null;

  // A. Speaking Rate — 20% (Target 120-160 WPM)
  let srScore: number | null = null;
  if (metrics.wordsPerMinute) {
    const wpm = metrics.wordsPerMinute;
    if (wpm >= 120 && wpm <= 160) srScore = 100;
    else if (wpm > 160 && wpm <= 180) srScore = 80;
    else if (wpm > 180) srScore = 60;
    else if (wpm >= 100 && wpm < 120) srScore = 80;
    else if (wpm < 100) srScore = 60;
  }

  // B. Voice Clarity — 25% (Speech recognition confidence)
  let vcScore: number | null = metrics.transcriptConfidence ? Math.round(metrics.transcriptConfidence * 100) : null;

  // C. Fluency — 20% (Speech-to-silence ratio & interruptions)
  let flScore = 50 + (metrics.speechToSilenceRatio - 0.5) * 100;
  flScore = Math.max(0, Math.min(100, flScore));

  // D. Pause Control — 15%
  let pcScore = 100 - (metrics.longPauseCount * 15);
  pcScore = Math.max(0, Math.min(100, pcScore));

  // E. Filler Words — 10%
  let fwScore: number | null = null;
  if (metrics.wordCount && metrics.wordCount > 0 && metrics.fillerWordCount !== null) {
    const fillerRate = (metrics.fillerWordCount / metrics.wordCount) * 100;
    if (fillerRate > 5) fwScore = 50;
    else if (fillerRate > 2) fwScore = 75;
    else if (fillerRate > 0) fwScore = 90;
    else fwScore = 100;
  }

  // F. Volume Stability — 10%
  let vsScore = metrics.volumeStability;

  // Overall Calculation
  const weights = [
    { score: srScore, weight: 0.20 },
    { score: vcScore, weight: 0.25 },
    { score: flScore, weight: 0.20 },
    { score: pcScore, weight: 0.15 },
    { score: fwScore, weight: 0.10 },
    { score: vsScore, weight: 0.10 }
  ];

  let totalWeight = 0;
  let weightedSum = 0;

  weights.forEach(w => {
    if (w.score !== null) {
      totalWeight += w.weight;
      weightedSum += w.score * w.weight;
    }
  });

  let overall = totalWeight > 0 ? (weightedSum / totalWeight) : 0;

  return {
    speakingRateScore: srScore !== null ? Math.round(srScore) : null,
    voiceClarityScore: vcScore !== null ? Math.round(vcScore) : null,
    fluencyScore: Math.round(flScore),
    pauseControlScore: Math.round(pcScore),
    fillerControlScore: fwScore !== null ? Math.round(fwScore) : null,
    volumeStabilityScore: Math.round(vsScore),
    overallScore: Math.round(overall)
  };
}

// ── Speaking Performance Indicator ───────────────────────
export function computeSpeakingConfidence(metrics: SpeechMetrics): number | null {
  const breakdown = computePerformanceBreakdown(metrics);
  return breakdown ? breakdown.overallScore : null;
}

// ── HR Answer Evaluation ─────────────────────────────────
export interface HRAnswerEvaluation {
  status: "valid" | "no_speech" | "insufficient_speech" | "off_topic" | "unintelligible";
  statusMessage?: string;
  scores?: {
    relevance: number | null;
    completeness: number | null;
    contentQuality: number | null;
    structure: number | null;
    clarity: number | null;
    specificity: number | null;
    overall: number | null;
  };
  feedback?: {
    strengths: string[];
    weaknesses: string[];
    actionable: string;
  };
}

export function evaluateHRAnswer(
  question: any,
  metrics: SpeechMetrics
): HRAnswerEvaluation {
  if (!metrics || metrics.speechDuration === 0) {
    return { status: "no_speech", statusMessage: "NO SPEECH DETECTED" };
  }
  if (metrics.speechDuration > 0 && metrics.speechDuration < 3) {
    return { status: "insufficient_speech", statusMessage: "INSUFFICIENT SPEECH DATA. Not enough speech was detected for a reliable speaking analysis." };
  }

  const hasTranscript = metrics.transcript && metrics.transcript.trim().length > 0;
  if (!hasTranscript) {
    return {
      status: "valid",
      statusMessage: "SPEECH ANALYSIS AVAILABLE",
      scores: {
        relevance: null,
        completeness: null,
        contentQuality: null,
        structure: null,
        clarity: null,
        specificity: null,
        overall: null
      },
      feedback: {
        strengths: ["You spoke for a sufficient duration."],
        weaknesses: ["Transcript is unavailable, so detailed content analysis cannot be performed."],
        actionable: "Ensure you are speaking clearly and your microphone is properly configured to improve transcription."
      }
    };
  }

  const words = metrics.transcript!.toLowerCase().match(/\b\w+\b/g) || [];
  if (words.length < 15) {
    return { status: "insufficient_speech", statusMessage: "Your response is too short to reliably evaluate content." };
  }

  const uniqueWords = new Set(words);
  if (uniqueWords.size < 5) {
    return { status: "unintelligible", statusMessage: "Not enough meaningful content was detected to evaluate the answer reliably." };
  }

  // 1. Relevance (25%)
  const qWords = (question.text.toLowerCase().match(/\b\w+\b/g) || []).filter((w: string) => w.length > 3);
  let relevanceScore = 0;
  const commonHRKeywords = ['work', 'job', 'role', 'experience', 'skill', 'team', 'project', 'company', 'career', 'learn', 'manager', 'manage', 'handle', 'situation'];
  let keywordMatches = 0;
  words.forEach(w => {
    if (qWords.includes(w) || commonHRKeywords.includes(w)) keywordMatches++;
  });
  relevanceScore = Math.min(100, (keywordMatches / (words.length * 0.1)) * 100);
  if (relevanceScore < 20) {
    return { status: "off_topic", statusMessage: "Your response does not sufficiently address the question." };
  }

  // 2. Completeness (20%)
  let compScore = 50;
  const expected = question.expectedPoints || [];
  if (expected.length > 0) {
    let matchedPoints = 0;
    expected.forEach((pt: string) => {
      const ptWords = pt.toLowerCase().match(/\b\w+\b/g) || [];
      const isMatched = ptWords.some(pw => pw.length > 3 && uniqueWords.has(pw));
      if (isMatched) matchedPoints++;
    });
    // Add bonus for covering points, but even without direct keyword match, length provides a baseline
    compScore = Math.min(100, 40 + (matchedPoints / expected.length) * 60);
  } else {
    compScore = Math.min(100, words.length); // fallback
  }

  // 3. Content Quality (20%)
  const actionVerbs = ['developed', 'managed', 'led', 'created', 'built', 'handled', 'worked', 'improved', 'increased', 'solved', 'achieved', 'coordinated', 'designed', 'implemented'];
  let actionVerbCount = 0;
  words.forEach(w => { if (actionVerbs.includes(w)) actionVerbCount++; });
  const contentScore = Math.min(100, 40 + (actionVerbCount * 15) + (words.length > 80 ? 20 : 0));

  // 4. Structure (15%)
  const structureWords = ['first', 'initially', 'during', 'when', 'then', 'next', 'however', 'because', 'so', 'finally', 'result', 'outcome', 'led to'];
  let structureMatches = 0;
  words.forEach(w => { if (structureWords.includes(w)) structureMatches++; });
  const structureScore = Math.min(100, 50 + (structureMatches * 10));

  // 5. Clarity (10%)
  const clarityScore = metrics.transcriptConfidence ? Math.round(metrics.transcriptConfidence * 100) : 75;

  // 6. Specificity (10%)
  // Look for numbers or specific metrics
  const hasNumbers = /\b\d+\b/.test(metrics.transcript!) || /\b(one|two|three|four|five|six|seven|eight|nine|ten|months|years|percent|teams)\b/.test(metrics.transcript!.toLowerCase());
  const specificityScore = hasNumbers ? Math.min(100, 70 + (actionVerbCount * 10)) : 50;

  // Final Overall Score
  const overall = (relevanceScore * 0.25) + (compScore * 0.20) + (contentScore * 0.20) + (structureScore * 0.15) + (clarityScore * 0.10) + (specificityScore * 0.10);

  // Generate Evidence-Based Feedback
  const strengths: string[] = [];
  const weaknesses: string[] = [];

  if (contentScore >= 70 && actionVerbCount > 0) {
    strengths.push(`You used strong action-oriented language (e.g., "${words.find(w => actionVerbs.includes(w))}").`);
  }
  if (compScore >= 70 && expected.length > 0) {
    strengths.push(`Your answer comprehensively addressed the key points expected for this question.`);
  } else if (compScore < 60 && expected.length > 0) {
    weaknesses.push(`Your response missed some expected components like: ${expected[Math.floor(Math.random() * expected.length)]}.`);
  }

  if (specificityScore >= 70) {
    strengths.push("You provided specific details or measurable elements in your response.");
  } else {
    weaknesses.push("Your answer lacked specific examples, metrics, or detailed evidence.");
  }

  if (structureScore < 60) {
    weaknesses.push("Your answer lacked clear structural transitions (e.g., Situation, Action, Result).");
  } else if (structureScore >= 80) {
    strengths.push("You structured your response with clear transitional phrases.");
  }

  // Fallbacks if empty
  if (strengths.length === 0) strengths.push("You provided a relevant response to the question.");
  if (weaknesses.length === 0) weaknesses.push("Consider expanding your answer with more in-depth examples.");

  let actionable = "Try to use the STAR method (Situation, Task, Action, Result) to give your examples more structure and impact.";
  if (specificityScore < 60) actionable = "Focus on adding concrete numbers, outcomes, or specific project names to make your answer more believable.";
  if (compScore < 60) actionable = "Make sure to thoroughly address all parts of the question rather than giving a brief overview.";

  return {
    status: "valid",
    scores: {
      relevance: Math.round(relevanceScore),
      completeness: Math.round(compScore),
      contentQuality: Math.round(contentScore),
      structure: Math.round(structureScore),
      clarity: Math.round(clarityScore),
      specificity: Math.round(specificityScore),
      overall: Math.round(overall)
    },
    feedback: {
      strengths: strengths.slice(0, 2),
      weaknesses: weaknesses.slice(0, 2),
      actionable
    }
  };
}

// ── Response time score ──────────────────────────────────
export function responseTimeScore(avgResponseTime: number): number {
  if (avgResponseTime < 2) return 85;         // too fast
  if (avgResponseTime <= 8) return 100;       // optimal
  if (avgResponseTime <= 15) return 70;       // slow
  return 45;                                   // too slow
}

// ── Overall interview score ──────────────────────────────
export function computeOverallScore(components: ComponentScores): number | null {
  const weights: { key: keyof ComponentScores; weight: number }[] = [
    { key: 'communication', weight: 0.25 },
    { key: 'speakingConfidence', weight: 0.20 },
    { key: 'answerStructure', weight: 0.25 },
    { key: 'voiceClarity', weight: 0.15 },
    { key: 'responseTime', weight: 0.15 },
  ];

  const available = weights.filter(w => components[w.key] !== null);
  if (available.length === 0) return null;

  // Redistribute weights proportionally
  const totalWeight = available.reduce((s, w) => s + w.weight, 0);
  const score = available.reduce((sum, w) => {
    const val = components[w.key] as number;
    return sum + val * (w.weight / totalWeight);
  }, 0);

  return Math.round(score);
}

// ── Generate rule-based feedback ─────────────────────────
export function generateFeedback(
  responses: InterviewResponse[],
  components: ComponentScores
): { feedback: FeedbackItem[]; strengths: string[]; improvements: string[] } {
  const feedback: FeedbackItem[] = [];
  const strengths: string[] = [];
  const improvements: string[] = [];

  // Aggregate metrics
  const allMetrics = responses
    .map(r => r.metrics)
    .filter((m): m is SpeechMetrics => m !== null);

  if (allMetrics.length > 0) {
    // Average response time
    const avgRT = responses
      .filter(r => r.responseTime !== null)
      .reduce((sum, r, _, arr) => sum + (r.responseTime ?? 0) / arr.length, 0);

    if (avgRT > 0) {
      if (avgRT <= 8) {
        strengths.push(`Response time averaged ${avgRT.toFixed(1)}s — within the optimal range.`);
        feedback.push({ category: 'Response Time', message: `Your average response time was ${avgRT.toFixed(1)} seconds, which is within the target range of 2–8 seconds.`, type: 'positive' });
      } else {
        improvements.push('Slow response initiation — try structuring answers before speaking.');
        feedback.push({ category: 'Response Time', message: `Your average response time was ${avgRT.toFixed(1)} seconds, above the target range. Try taking a moment to mentally outline your answer before speaking.`, type: 'negative' });
      }
    }

    // Filler words
    const totalFillers = allMetrics.reduce((s, m) => s + (m.fillerWordCount ?? 0), 0);
    const totalWords = allMetrics.reduce((s, m) => s + (m.wordCount ?? 0), 0);
    if (totalWords > 0) {
      const ratio = totalFillers / totalWords;
      if (ratio > 0.12) {
        improvements.push('High filler word usage — replace with a short pause.');
        feedback.push({ category: 'Filler Words', message: `You used ${totalFillers} filler words across the interview. Replacing filler words with a brief pause sounds more polished.`, type: 'negative' });
      } else if (totalFillers < 5) {
        strengths.push('Low filler word usage throughout the interview.');
        feedback.push({ category: 'Filler Words', message: `You used only ${totalFillers} filler words — a strong indicator of composed delivery.`, type: 'positive' });
      }
    }

    // Long pauses
    const totalLongPauses = allMetrics.reduce((s, m) => s + m.longPauseCount, 0);
    if (totalLongPauses > 4) {
      improvements.push('Multiple long pauses detected — preparation reduces unplanned silence.');
      feedback.push({ category: 'Long Pauses', message: `${totalLongPauses} long pauses (>2s) were detected. Preparation and structured answers help reduce unplanned silences.`, type: 'negative' });
    } else if (totalLongPauses === 0) {
      strengths.push('No long pauses detected — smooth answer delivery.');
      feedback.push({ category: 'Long Pauses', message: `No long pauses detected across the interview. This indicates confident, well-prepared delivery.`, type: 'positive' });
    }

    // Speech rate
    const wpmValues = allMetrics.map(m => m.wordsPerMinute).filter((v): v is number => v !== null);
    if (wpmValues.length > 0) {
      const avgWpm = Math.round(wpmValues.reduce((a, b) => a + b, 0) / wpmValues.length);
      if (avgWpm > 170) {
        improvements.push('Speech rate was fast — slow down to improve clarity.');
        feedback.push({ category: 'Speaking Pace', message: `Your average speech rate was ${avgWpm} WPM, above the recommended 80–150 WPM. Slowing down slightly improves clarity.`, type: 'negative' });
      } else if (avgWpm >= 80 && avgWpm <= 150) {
        strengths.push(`Speech rate of ${avgWpm} WPM stayed within the recommended range.`);
        feedback.push({ category: 'Speaking Pace', message: `Your average speech rate was ${avgWpm} WPM — within the recommended range of 80–150 WPM.`, type: 'positive' });
      } else if (avgWpm < 80 && avgWpm > 0) {
        improvements.push('Speaking pace was slow — try speaking with slightly more energy.');
        feedback.push({ category: 'Speaking Pace', message: `Your average speech rate was ${avgWpm} WPM, below the recommended range. A slightly faster pace improves engagement.`, type: 'negative' });
      }
    }
  }

  if (components.answerStructure !== null) {
    if (components.answerStructure >= 70) {
      strengths.push('Answer structure covered most expected components.');
    } else {
      improvements.push('Answer structure incomplete — practice structured responses (e.g., STAR method).');
      feedback.push({ category: 'Answer Structure', message: `Your answers covered ${components.answerStructure}% of expected components. Practice using structured formats like STAR (Situation, Task, Action, Result).`, type: 'negative' });
    }
  }

  return { feedback, strengths, improvements };
}

// ── Compute component scores from responses ──────────────
export function computeComponentScores(responses: InterviewResponse[]): ComponentScores {
  // Only consider responses with reliable detected speech (>= 3.0 seconds)
  const validMetrics = responses
    .map(r => r.metrics)
    .filter((m): m is SpeechMetrics => m !== null && m.speechDuration >= 3.0);

  if (validMetrics.length === 0) {
    return { communication: null, speakingConfidence: null, answerStructure: null, voiceClarity: null, responseTime: null };
  }

  // Speaking Confidence (averaged across valid responses)
  const confScores = validMetrics.map(m => computeSpeakingConfidence(m)).filter((s): s is number => s !== null);
  const speakingConfidence = confScores.length > 0 ? Math.round(confScores.reduce((a, b) => a + b, 0) / confScores.length) : null;

  // Voice Clarity: based on average WPM alignment and filler ratio
  const wpmScores = validMetrics.map((m): number | null => {
    if (!m.wordsPerMinute) return null;
    const wpm = m.wordsPerMinute;
    if (wpm >= 100 && wpm <= 150) return 100;
    if (wpm >= 80 && wpm < 100) return 85;
    if (wpm >= 60 && wpm < 80) return 70;
    if (wpm > 150 && wpm <= 170) return 85;
    if (wpm > 170) return 60;
    return 50;
  }).filter((v): v is number => v !== null);
  const voiceClarity = wpmScores.length > 0
    ? Math.round(wpmScores.reduce((a, b) => a + b, 0) / wpmScores.length)
    : null;

  // Communication: speech-to-silence ratio + volume
  const commScores = validMetrics.map(m => {
    let s = 60;
    s += (m.speechToSilenceRatio - 0.5) * 60;
    if (m.avgVolume > 20) s += 10;
    return Math.max(0, Math.min(100, Math.round(s)));
  });
  const communication = commScores.length > 0
    ? Math.round(commScores.reduce((a, b) => a + b, 0) / commScores.length)
    : null;

  // Response time score - only for valid responses
  const validResponsesWithRT = responses.filter(r => r.responseTime !== null && r.metrics && r.metrics.speechDuration >= 3.0);
  const avgRT = validResponsesWithRT.length > 0
    ? validResponsesWithRT.reduce((s, r) => s + (r.responseTime ?? 0), 0) / validResponsesWithRT.length
    : null;
  const rtScore = avgRT !== null ? responseTimeScore(avgRT) : null;

  // Answer structure — only if transcripts available
  const withTranscripts = validMetrics.filter(m => m.transcript && m.transcript.length > 20);
  const answerStructure = withTranscripts.length > 0
    ? Math.round(withTranscripts.reduce((s, m) => {
      const words = m.wordCount ?? 0;
      const ratio = Math.min(words / 80, 1); // 80 words = full score
      return s + ratio * 100;
    }, 0) / withTranscripts.length)
    : null;

  return {
    communication,
    speakingConfidence,
    answerStructure,
    voiceClarity,
    responseTime: rtScore,
  };
}

export function isSpeechRecognitionAvailable(): boolean {
  return typeof window !== 'undefined' && (
    'SpeechRecognition' in window || 'webkitSpeechRecognition' in window
  );
}

export function createSpeechRecognizer(): any | null {
  if (typeof window === 'undefined') return null;
  const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
  if (!SR) return null;
  const rec: any = new SR();
  rec.continuous = true;
  rec.interimResults = false;
  rec.lang = 'en-US';
  return rec;
}

/**
 * Enumerate audio input devices, prioritizing physical hardware microphones
 * over silent virtual/loopback devices (e.g. NVIDIA Virtual Audio, Stereo Mix).
 */
export async function enumerateAudioInputDevices(): Promise<{
  devices: MediaDeviceInfo[];
  defaultPhysicalId: string;
}> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) {
    return { devices: [], defaultPhysicalId: "" };
  }
  try {
    const devs = await navigator.mediaDevices.enumerateDevices();
    const audioInputs = devs.filter(d => d.kind === "audioinput");
    const physicalMic = audioInputs.find(d => {
      const lbl = (d.label || "").toLowerCase();
      return (
        lbl.includes("intel") ||
        lbl.includes("realtek") ||
        lbl.includes("array") ||
        lbl.includes("digital mic") ||
        lbl.includes("headset") ||
        lbl.includes("internal") ||
        (lbl.includes("mic") && !lbl.includes("virtual") && !lbl.includes("nvidia") && !lbl.includes("stereo mix") && !lbl.includes("cable"))
      );
    });
    return {
      devices: audioInputs,
      defaultPhysicalId: physicalMic ? physicalMic.deviceId : (audioInputs[0]?.deviceId || ""),
    };
  } catch (e) {
    console.warn("enumerateAudioInputDevices error:", e);
    return { devices: [], defaultPhysicalId: "" };
  }
}

/**
 * Request real microphone audio stream, automatically routing to the active physical
 * microphone device to avoid silent virtual devices on Windows.
 */
export async function getPhysicalAudioStream(options?: {
  deviceId?: string;
  video?: boolean;
}): Promise<MediaStream> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    throw new Error("Microphone recording is not supported in this browser.");
  }

  let chosenDeviceId = options?.deviceId;

  // If no deviceId specified, find the physical microphone
  if (!chosenDeviceId && typeof navigator.mediaDevices.enumerateDevices === "function") {
    try {
      const { defaultPhysicalId } = await enumerateAudioInputDevices();
      if (defaultPhysicalId) {
        chosenDeviceId = defaultPhysicalId;
      }
    } catch {
      // ignore
    }
  }

  const audioConstraints: MediaTrackConstraints = {
    echoCancellation: true,
    noiseSuppression: false,
    autoGainControl: true,
  };
  if (chosenDeviceId) {
    audioConstraints.deviceId = chosenDeviceId;
  }

  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: audioConstraints,
      video: !!options?.video,
    });
  } catch {
    // Retry without exact deviceId constraint
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: false,
          autoGainControl: true,
        },
        video: !!options?.video,
      });
    } catch {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: !!options?.video,
      });
    }
  }

  const audioTracks = stream.getAudioTracks();
  if (!audioTracks || audioTracks.length === 0 || !audioTracks[0].enabled || audioTracks[0].readyState !== "live") {
    throw new Error("Microphone is unavailable or inactive. Please check your physical audio device.");
  }

  return stream;
}

