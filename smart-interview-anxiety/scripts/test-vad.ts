import { computeAudioMetrics, computeTranscriptMetrics, mergeMetrics, computeSpeakingConfidence, AudioSample } from '../src/lib/speechAnalysis';

function generateSamples(plan: { type: 'speech' | 'silence'; duration: number; rms?: number }[], sampleInterval = 0.025): { samples: AudioSample[]; totalDuration: number } {
  const samples: AudioSample[] = [];
  let currentTime = 0;

  for (const block of plan) {
    const count = Math.round(block.duration / sampleInterval);
    for (let i = 0; i < count; i++) {
      let rms = 0;
      let voiceEnergy = 0;
      if (block.type === 'speech') {
        // Speech has natural volume variation between 0.04 and 0.18, with periodic consonant dips
        const isDip = i % 12 === 0;
        rms = isDip ? 0.016 : (block.rms ?? (0.06 + 0.04 * Math.sin(i * 0.3)));
        voiceEnergy = isDip ? 25 : 65 + 20 * Math.cos(i * 0.2);
      } else {
        // Ambient room noise / quiet silence
        rms = block.rms ?? (0.003 + 0.002 * Math.random());
        voiceEnergy = 10 + 5 * Math.random();
      }
      samples.push({
        time: Math.round(currentTime * 1000) / 1000,
        rms,
        voiceEnergy
      });
      currentTime += sampleInterval;
    }
  }

  return { samples, totalDuration: Math.round(currentTime * 10) / 10 };
}

function runTests() {
  console.log("=================================================");
  console.log("RUNNING VAD & SPEECH DETECTION VERIFICATION TESTS");
  console.log("=================================================\n");

  let passed = 0;
  let failed = 0;

  function assert(name: string, condition: boolean, details?: string) {
    if (condition) {
      console.log(`✓ [PASS] ${name}`);
      passed++;
    } else {
      console.error(`✗ [FAIL] ${name} - ${details ?? ''}`);
      failed++;
    }
  }

  // TEST 1: Continuous speaking for 20 seconds
  {
    console.log("--- Test 1: User speaking continuously for 20 seconds ---");
    const { samples, totalDuration } = generateSamples([{ type: 'speech', duration: 20 }]);
    const metrics = computeAudioMetrics(samples, totalDuration, 0.005);
    
    assert("Total duration is 20s", Math.abs(metrics.totalDuration! - 20) <= 0.5, `got ${metrics.totalDuration}`);
    assert("Speech duration is detected (> 18s)", metrics.speechDuration! >= 18.0, `got ${metrics.speechDuration}`);
    assert("Silence duration is low (<= 2s)", metrics.silenceDuration! <= 2.0, `got ${metrics.silenceDuration}`);
    assert("Speech / Total Ratio is high (>= 90%)", metrics.speechToSilenceRatio! >= 0.90, `got ${(metrics.speechToSilenceRatio! * 100).toFixed(0)}%`);
    assert("Long pauses are 0", metrics.longPauseCount === 0, `got ${metrics.longPauseCount}`);
    
    const tx = computeTranscriptMetrics("This is twenty seconds of continuous speaking demonstrating great fluency and clear voice delivery across the entire test session with no long pauses.", metrics.speechDuration!, 0.92);
    const merged = mergeMetrics(metrics, tx);
    const sci = computeSpeakingConfidence(merged);
    assert("Speaking Performance Indicator is calculated", sci !== null && sci >= 70, `got ${sci}%`);
    console.log(`Results: Total=${metrics.totalDuration}s, Speech=${metrics.speechDuration}s, Silence=${metrics.silenceDuration}s, Ratio=${(metrics.speechToSilenceRatio! * 100).toFixed(0)}%, SCI=${sci}%\n`);
  }

  // TEST 2: Speaking for 10 seconds and remaining silent for 10 seconds (Total 20s)
  {
    console.log("--- Test 2: User speaking 10s and silent for 10s ---");
    const { samples, totalDuration } = generateSamples([
      { type: 'speech', duration: 10 },
      { type: 'silence', duration: 10 }
    ]);
    const metrics = computeAudioMetrics(samples, totalDuration, 0.005);

    assert("Total duration is 20s", Math.abs(metrics.totalDuration! - 20) <= 0.5, `got ${metrics.totalDuration}`);
    assert("Speech duration is ~10s (9.0s - 10.5s)", metrics.speechDuration! >= 9.0 && metrics.speechDuration! <= 10.5, `got ${metrics.speechDuration}`);
    assert("Silence duration is ~10s (9.0s - 11.0s)", metrics.silenceDuration! >= 9.0 && metrics.silenceDuration! <= 11.0, `got ${metrics.silenceDuration}`);
    assert("Speech / Total Ratio is ~50% (45% - 55%)", metrics.speechToSilenceRatio! >= 0.45 && metrics.speechToSilenceRatio! <= 0.55, `got ${(metrics.speechToSilenceRatio! * 100).toFixed(0)}%`);
    assert("Long pause detected (trailing 10s silence)", metrics.longPauseCount! >= 1, `got ${metrics.longPauseCount}`);
    console.log(`Results: Total=${metrics.totalDuration}s, Speech=${metrics.speechDuration}s, Silence=${metrics.silenceDuration}s, Ratio=${(metrics.speechToSilenceRatio! * 100).toFixed(0)}%, LongPauses=${metrics.longPauseCount}\n`);
  }

  // TEST 3: Complete silence for 42 seconds (matching the user's bug report)
  {
    console.log("--- Test 3: Complete silence for 42 seconds ---");
    const { samples, totalDuration } = generateSamples([{ type: 'silence', duration: 42 }]);
    const metrics = computeAudioMetrics(samples, totalDuration, 0.005);

    assert("Total duration is 42s", Math.abs(metrics.totalDuration! - 42) <= 0.5, `got ${metrics.totalDuration}`);
    assert("Speech duration is strictly 0s", metrics.speechDuration === 0, `got ${metrics.speechDuration}`);
    assert("Silence duration is 42s", Math.abs(metrics.silenceDuration! - 42) <= 0.5, `got ${metrics.silenceDuration}`);
    assert("Speech / Total Ratio is 0%", metrics.speechToSilenceRatio === 0, `got ${metrics.speechToSilenceRatio}`);
    
    const tx = computeTranscriptMetrics("", metrics.speechDuration!, null);
    const merged = mergeMetrics(metrics, tx);
    const sci = computeSpeakingConfidence(merged);
    assert("Speaking Performance Indicator is null (NO SPEECH DETECTED)", sci === null, `got ${sci}`);
    console.log(`Results: Total=${metrics.totalDuration}s, Speech=${metrics.speechDuration}s, Silence=${metrics.silenceDuration}s, Ratio=${(metrics.speechToSilenceRatio! * 100).toFixed(0)}%, SCI=${sci ?? 'Not Available (NO SPEECH DETECTED)'}\n`);
  }

  // TEST 4: Short and long pauses (speech 3s, pause 1s, speech 3s, pause 3s, speech 3s)
  {
    console.log("--- Test 4: Short and long pauses ---");
    const { samples, totalDuration } = generateSamples([
      { type: 'speech', duration: 3.0 },
      { type: 'silence', duration: 1.0 }, // Short pause (>= 0.8s, < 2.0s)
      { type: 'speech', duration: 3.0 },
      { type: 'silence', duration: 3.0 }, // Long pause (>= 2.0s)
      { type: 'speech', duration: 3.0 }
    ]);
    const metrics = computeAudioMetrics(samples, totalDuration, 0.005);

    assert("Speech duration is ~9s (8.0s - 9.5s)", metrics.speechDuration! >= 8.0 && metrics.speechDuration! <= 9.5, `got ${metrics.speechDuration}`);
    assert("Silence duration is ~4s (3.5s - 5.0s)", metrics.silenceDuration! >= 3.5 && metrics.silenceDuration! <= 5.0, `got ${metrics.silenceDuration}`);
    assert("Pause count includes both pauses (>= 2)", metrics.pauseCount! >= 2, `got ${metrics.pauseCount}`);
    assert("Long pause count correctly identifies the 3s pause (>= 1)", metrics.longPauseCount! >= 1, `got ${metrics.longPauseCount}`);
    console.log(`Results: Total=${metrics.totalDuration}s, Speech=${metrics.speechDuration}s, Silence=${metrics.silenceDuration}s, Pauses=${metrics.pauseCount}, LongPauses=${metrics.longPauseCount}\n`);
  }

  // TEST 5: Background noise immunity (steady fan noise at 0.015 RMS, speech at 0.07 RMS)
  {
    console.log("--- Test 5: Background noise immunity ---");
    // Only background noise
    const noiseOnly = generateSamples([{ type: 'silence', duration: 10, rms: 0.014 }]);
    const noiseMetrics = computeAudioMetrics(noiseOnly.samples, noiseOnly.totalDuration, 0.014);
    assert("Background noise alone is NOT classified as speech (0s)", noiseMetrics.speechDuration === 0, `got ${noiseMetrics.speechDuration}`);

    // Background noise + speech
    const speechInNoise = generateSamples([
      { type: 'speech', duration: 8, rms: 0.075 },
      { type: 'silence', duration: 4, rms: 0.014 }
    ]);
    const speechNoiseMetrics = computeAudioMetrics(speechInNoise.samples, speechInNoise.totalDuration, 0.014);
    assert("Speech in noisy environment is detected (~8s)", speechNoiseMetrics.speechDuration! >= 7.0 && speechNoiseMetrics.speechDuration! <= 8.5, `got ${speechNoiseMetrics.speechDuration}`);
    console.log(`Results: NoiseOnly Speech=${noiseMetrics.speechDuration}s, SpeechInNoise Speech=${speechNoiseMetrics.speechDuration}s\n`);
  }

  // TEST 6: Speaking Rate (WPM) calculation rules
  {
    console.log("--- Test 6: Speaking Rate reliability checks ---");
    // Reliable speech: 10 words over 4 seconds = 150 WPM
    const txValid = computeTranscriptMetrics("one two three four five six seven eight nine ten", 4.0, 0.9);
    assert("WPM is calculated when speechDuration >= 1.5s", txValid.wordsPerMinute === 150, `got ${txValid.wordsPerMinute}`);

    // Unreliable / no speech: 0s speech duration
    const txNoSpeech = computeTranscriptMetrics("some words", 0, null);
    assert("WPM is null when speechDuration is 0", txNoSpeech.wordsPerMinute === null, `got ${txNoSpeech.wordsPerMinute}`);

    // Very short glitch: 0.5s speech duration
    const txGlitch = computeTranscriptMetrics("hello world", 0.5, null);
    assert("WPM is null when speechDuration is too short (< 1.5s)", txGlitch.wordsPerMinute === null, `got ${txGlitch.wordsPerMinute}`);
    console.log(`Results: Valid WPM=${txValid.wordsPerMinute}, NoSpeech WPM=${txNoSpeech.wordsPerMinute}, Glitch WPM=${txGlitch.wordsPerMinute}\n`);
  }

  console.log(`\nTEST SUMMARY: ${passed} Passed, ${failed} Failed`);
  if (failed > 0) {
    process.exit(1);
  }
}

runTests();

