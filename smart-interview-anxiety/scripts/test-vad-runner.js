// Standalone VAD verification test runner
// Implements the identical algorithm from src/lib/speechAnalysis.ts

function computeAudioMetrics(samples, totalDuration, noiseFloor = 0.001, liveSpeechDuration) {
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

  const dynamicRange = p95 - p10;
  const snrRatio = p95 / Math.max(0.0002, p10);

  // Complete Silence Verification:
  // If the dynamic range is flat (no voice variation above noise floor)
  const hasVoiceActivity = dynamicRange >= 0.0009 || snrRatio >= 1.75;

  if (!hasVoiceActivity) {
    return {
      totalDuration: roundedDuration,
      speechDuration: 0,
      silenceDuration: roundedDuration,
      pauseCount: 0,
      longPauseCount: 0,
      speechToSilenceRatio: 0,
      avgVolume: Math.min(255, Math.round(p50 * 50000)),
      volumeStability: 100,
      speechSegments: [],
      speechState: 'no_speech'
    };
  }

  // Adaptive Speech Threshold: sits between noise floor (p10) and speech energy
  const SPEECH_THRESHOLD = p10 + Math.max(0.0005, (p80 - p10) * 0.28);
  const ONSET_DURATION = 0.075;   // 75ms of sustained voice onset
  const HANGOVER_DURATION = 0.350; // 350ms hangover

  let inSpeech = false;
  let onsetEnergyTime = 0;
  let onsetStartTime = 0;
  let lastSpeechEndTime = 0;
  let currentSegmentStart = 0;
  const speechSegments = [];

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const dt = i < samples.length - 1 ? Math.max(0.005, samples[i + 1].time - s.time) : 0.025;

    // Frame classification: energy above adaptive speech threshold
    const isSpeechFrame = s.rms >= SPEECH_THRESHOLD || (s.voiceEnergy !== undefined && s.voiceEnergy >= 25 && s.rms >= p10 + 0.0002);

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
  const mergedSegments = [];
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

  let speechState;
  if (speechDuration === 0 || rawSpeechDuration < 0.2) {
    speechState = 'no_speech';
  } else if (speechDuration < 3.0) {
    speechState = 'insufficient_speech';
  } else {
    speechState = 'speech_available';
  }

  return {
    totalDuration: roundedDuration,
    speechDuration,
    silenceDuration,
    speechToSilenceRatio,
    speechSegments: mergedSegments,
    speechState,
    threshold: SPEECH_THRESHOLD
  };
}

let passed = 0;
let total = 0;

function assert(name, condition, details) {
  total++;
  if (condition) {
    console.log(`PASS: ${name}`);
    passed++;
  } else {
    console.error(`FAIL: ${name} ->`, details);
  }
}

console.log("=== CALMHIRE VOICE ACTIVITY DETECTION (VAD) TEST SUITE ===\n");

// Test 1: Complete Silence (20 seconds)
{
  const samples = [];
  for (let t = 0; t < 20; t += 0.025) {
    samples.push({ time: t, rms: 0.0008 + (Math.random() - 0.5) * 0.0003 });
  }
  const res = computeAudioMetrics(samples, 20.0, 0.001);
  assert("Test 1: Complete Silence -> 0s speech, 20s silence", res.speechDuration === 0 && res.silenceDuration === 20, res);
  assert("Test 1: Speech State -> 'no_speech'", res.speechState === 'no_speech', res);
}

// Test 2: Soft Voice on Quiet Laptop Mic (20 seconds with pauses, RMS 0.0028 with noise floor 0.0008)
{
  const samples = [];
  for (let t = 0; t < 20; t += 0.025) {
    const isPause = (t % 3.0) < 0.35;
    samples.push({ time: t, rms: isPause ? 0.0008 : 0.0028 + (Math.random() - 0.5) * 0.0008 });
  }
  const res = computeAudioMetrics(samples, 20.0, 0.0008);
  assert("Test 2: Soft Voice on Quiet Laptop Mic -> Detected (> 16s)", res.speechDuration >= 16, res);
  assert("Test 2: Speech State -> 'speech_available'", res.speechState === 'speech_available', res);
}

// Test 3: Normal Conversational Speech (20 seconds, RMS 0.025, noise floor 0.003)
{
  const samples = [];
  for (let t = 0; t < 20; t += 0.025) {
    const isPause = (t % 3.0) < 0.35;
    samples.push({ time: t, rms: isPause ? 0.003 : 0.025 + (Math.random() - 0.5) * 0.008 });
  }
  const res = computeAudioMetrics(samples, 20.0, 0.003);
  assert("Test 3: Normal Voice -> Detected (> 16s)", res.speechDuration >= 16, res);
  assert("Test 3: Speech State -> 'speech_available'", res.speechState === 'speech_available', res);
}

// Test 4: 10s speech followed by 10s silence (20 seconds total)
{
  const samples = [];
  for (let t = 0; t < 20; t += 0.025) {
    if (t < 10) {
      samples.push({ time: t, rms: 0.020 + (Math.random() - 0.5) * 0.005 });
    } else {
      samples.push({ time: t, rms: 0.0008 + (Math.random() - 0.5) * 0.0002 });
    }
  }
  const res = computeAudioMetrics(samples, 20.0, 0.0008);
  assert("Test 4: 10s speech / 10s silence -> Speech ~10s", res.speechDuration >= 9.5 && res.speechDuration <= 10.5, res);
  assert("Test 4: 10s speech / 10s silence -> Ratio ~0.5", res.speechToSilenceRatio >= 0.45 && res.speechToSilenceRatio <= 0.55, res);
}

// Test 5: Keyboard / Mouse Clicks (short isolated spike < 35ms)
{
  const samples = [];
  for (let t = 0; t < 5; t += 0.025) {
    if (t >= 1.0 && t <= 1.03) {
      samples.push({ time: t, rms: 0.040 });
    } else {
      samples.push({ time: t, rms: 0.0008 });
    }
  }
  const res = computeAudioMetrics(samples, 5.0, 0.0008);
  assert("Test 5: Transient Click -> Rejected (speechDuration = 0)", res.speechDuration === 0, res);
  assert("Test 5: Click Speech State -> 'no_speech'", res.speechState === 'no_speech', res);
}

// Test 6: Short Utterance (< 3.0s, e.g. 1.8s speech in 5s recording)
{
  const samples = [];
  for (let t = 0; t < 5; t += 0.025) {
    if (t >= 1.0 && t <= 2.8) {
      samples.push({ time: t, rms: 0.015 });
    } else {
      samples.push({ time: t, rms: 0.0008 });
    }
  }
  const res = computeAudioMetrics(samples, 5.0, 0.0008);
  assert("Test 6: Short Speech -> speechDuration ~1.8s", res.speechDuration >= 1.6 && res.speechDuration <= 2.2, res);
  assert("Test 6: Short Speech State -> 'insufficient_speech'", res.speechState === 'insufficient_speech', res);
}

// Test 7: Normal Answer (> 3.0s, e.g. 8s speech in 10s recording)
{
  const samples = [];
  for (let t = 0; t < 10; t += 0.025) {
    if (t >= 1.0 && t <= 9.0) {
      samples.push({ time: t, rms: 0.018 });
    } else {
      samples.push({ time: t, rms: 0.0008 });
    }
  }
  const res = computeAudioMetrics(samples, 10.0, 0.0008);
  assert("Test 7: Normal Answer -> speechDuration ~8s", res.speechDuration >= 7.5 && res.speechDuration <= 8.5, res);
  assert("Test 7: Normal Answer State -> 'speech_available'", res.speechState === 'speech_available', res);
}

console.log(`\n================================`);
console.log(`RESULTS: ${passed} / ${total} tests passed.`);
if (passed === total) {
  console.log("ALL VAD TESTS PASSED PERFECTLY!");
  process.exit(0);
} else {
  console.error("SOME TESTS FAILED!");
  process.exit(1);
}
