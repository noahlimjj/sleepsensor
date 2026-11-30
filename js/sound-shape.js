/*
 * sound-shape.js — SleepSensor
 *
 * Hum-immune foreground sound shape & bio-acoustic sleep classifier.
 *
 * Why foreground subtraction above 120 Hz matters:
 *   1. Real bedrooms have 50/60 Hz mains hum and <120 Hz AC/fridge rumble that
 *      dominate mel bins 0..8, skewing raw tonality/ZCR and hiding quiet events.
 *   2. Subtracting each mel bin's 20th-percentile background within the 2 s
 *      window strips steady room noise (fans, AC, mic hiss) completely, leaving
 *      only the foreground event (snore, breath, tooth grind, rustle, voice).
 */

export const BUZZ_TONAL = 0.3;
export const BUZZ_STABLE = 0.7;
export const BUZZ_MAX_BURST = 0.16;
export const BUZZ_MIN_BAND = 9; // mel band ~120 Hz at 16 kHz / 128 bands
export const MOVE_TONAL = 0.25;
export const MOVE_BURST = 0.1;

const round3 = (x) => Math.round(x * 1000) / 1000;
const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);

export function soundShape(spec, numMel = 128) {
  if (!spec || !spec.length) return null;
  const T = Math.round(spec.length / numMel);
  if (!T || T < 4) return null;

  // ---- 1. Classic full-band tonality / stability / burstiness (for buzz) ----
  let tonalSum = 0;
  const peaks = [];
  const tonalAt = new Float32Array(T);
  const energy = new Float32Array(T);
  const col = new Float32Array(numMel);
  for (let t = 0; t < T; t++) {
    let mx = 0, arg = 0, sum = 0;
    for (let m = 0; m < numMel; m++) {
      const v = spec[m * T + t];
      col[m] = v;
      sum += v;
      if (v > mx) { mx = v; arg = m; }
    }
    const sorted = Float32Array.from(col).sort();
    tonalAt[t] = mx - sorted[numMel >> 1];
    tonalSum += tonalAt[t];
    peaks.push(arg);
    energy[t] = sum / numMel;
  }
  const eSorted = Float32Array.from(energy).sort();
  const eMed = eSorted[T >> 1];
  const act = [];
  for (let t = 0; t < T; t++) if (energy[t] >= eMed) act.push(t);
  const hist = new Map();
  for (const t of act) hist.set(peaks[t], (hist.get(peaks[t]) || 0) + 1);
  let mode = peaks[act[0]], best = 0;
  for (const [p, c] of hist) if (c > best) { best = c; mode = p; }
  const stable = act.filter((t) => Math.abs(peaks[t] - mode) <= 2).length / act.length;
  let tonalAct = 0;
  for (const t of act) tonalAct += tonalAt[t];
  tonalSum = (tonalAct / act.length) * T;
  let mean = 0;
  for (const e of energy) mean += e;
  mean /= T;
  let v = 0;
  for (const e of energy) v += (e - mean) * (e - mean);
  const burst = Math.sqrt(v / T) / (mean || 1);

  // ---- 2. Hum-free (>120 Hz, m >= BUZZ_MIN_BAND) foreground signature -------
  const M0 = Math.min(BUZZ_MIN_BAND, numMel - 4);
  const M = numMel - M0;
  const bg = new Float32Array(numMel);
  const tmp = new Float32Array(T);
  for (let m = M0; m < numMel; m++) {
    for (let t = 0; t < T; t++) tmp[t] = spec[m * T + t];
    tmp.sort();
    bg[m] = tmp[Math.floor(T * 0.2)];
  }

  const fgEnv = new Float32Array(T);
  for (let t = 0; t < T; t++) {
    let s = 0;
    for (let m = M0; m < numMel; m++) s += Math.max(0, spec[m * T + t] - bg[m]);
    fgEnv[t] = s / M;
  }
  let maxFg = 0;
  for (let t = 0; t < T; t++) if (fgEnv[t] > maxFg) maxFg = fgEnv[t];

  // If foreground modulation is negligible, the window is steady noise/tone
  const fgActive = maxFg >= 0.045;
  let fgMean = 0;
  for (let t = 0; t < T; t++) fgMean += fgEnv[t];
  fgMean /= T;
  let fgVar = 0;
  for (let t = 0; t < T; t++) fgVar += (fgEnv[t] - fgMean) ** 2;
  const fgBurst = fgMean > 1e-6 ? Math.sqrt(fgVar / T) / fgMean : 0;

  let rough = 0;
  for (let t = 1; t < T; t++) rough += Math.abs(fgEnv[t] - fgEnv[t - 1]);
  rough = maxFg > 1e-6 ? rough / (T * maxFg) : 0;

  let subBursts = 0;
  let inB = false;
  for (let t = 0; t < T; t++) {
    if (!inB && fgEnv[t] >= maxFg * 0.4 && maxFg >= 0.045) { subBursts++; inB = true; }
    else if (inB && fgEnv[t] < maxFg * 0.22) inB = false;
  }

  // Jaw-stroke / syllabic modulation autocorrelation (lags 4..20 => ~1.6-8 Hz)
  let jawAc = 0;
  if (fgVar > 1e-8 && T >= 24) {
    const den = fgVar * T;
    for (let lag = 4; lag <= Math.min(20, T >> 1); lag++) {
      let num = 0;
      for (let t = 0; t < T - lag; t++) num += (fgEnv[t] - fgMean) * (fgEnv[t + lag] - fgMean);
      if (num / den > jawAc) jawAc = num / den;
    }
  }

  let actN = 0;
  let fgTonalSum = 0;
  let bLow = 0, bMid = 0, bHi = 0;
  let cMidSum = 0, cHiSum = 0, relMidSum = 0, relHiSum = 0;
  const midLo = Math.min(38, numMel - 2), midHi = Math.min(70, numMel - 1);
  const hiLo = midHi, hiHi = Math.min(120, numMel);
  const fgCol = new Float32Array(M);
  for (let t = 0; t < T; t++) {
    if (fgEnv[t] < maxFg * 0.35 || maxFg < 1e-6) continue;
    actN++;
    let mx = 1e-6;
    for (let m = M0; m < numMel; m++) {
      const fv = Math.max(0, spec[m * T + t] - bg[m]);
      fgCol[m - M0] = fv;
      if (fv > mx) mx = fv;
      if (m < midLo) bLow += fv;
      else if (m < midHi) bMid += fv;
      else bHi += fv;
    }
    const fgSorted = Float32Array.from(fgCol).sort();
    fgTonalSum += mx - fgSorted[M >> 1];

    if (midHi > midLo) {
      let mxM = 0, sM = 0;
      for (let m = midLo; m < midHi; m++) {
        const fv = fgCol[m - M0];
        sM += fv;
        if (fv > mxM) mxM = fv;
      }
      const cm = mxM - sM / (midHi - midLo);
      cMidSum += cm;
      relMidSum += cm / mx;
    }
    if (hiHi > hiLo) {
      let mxH = 0, sH = 0;
      for (let m = hiLo; m < hiHi; m++) {
        const fv = fgCol[m - M0];
        sH += fv;
        if (fv > mxH) mxH = fv;
      }
      const ch = mxH - sH / (hiHi - hiLo);
      cHiSum += ch;
      relHiSum += ch / mx;
    }
  }

  const tot = bLow + bMid + bHi || 1e-6;
  const nSafe = Math.max(1, actN);
  return {
    tonal: round3(tonalSum / T),
    stable: round3(stable),
    burst: round3(burst),
    band: mode,
    fgActive,
    maxFg: round3(maxFg),
    durFrac: round3(actN / T),
    fgTonal: round3(fgTonalSum / nSafe),
    fgBurst: round3(fgBurst),
    rough: round3(rough),
    subBursts,
    jawAc: round3(clamp01(jawAc)),
    cMid: round3(cMidSum / nSafe),
    cHi: round3(cHiSum / nSafe),
    relMid: round3(relMidSum / nSafe),
    relHi: round3(relHiSum / nSafe),
    lowShare: round3(bLow / tot),
    midShare: round3(bMid / tot),
    hiShare: round3(bHi / tot),
  };
}

/**
 * Fuse the MLP's class probabilities with hum-free foreground bio-acoustics.
 * Recovers real-world teeth grinding (resonant 1.7-5.5 kHz jaw-stroke friction)
 * and quiet bedside snoring / heavy breathing that close-mic / synthetic-only
 * fine-tuning misclassified as generic noise.
 */
export function classifyAcoustic(spec, mlpScores, hints = {}) {
  const base = {
    quiet: mlpScores?.quiet ?? 0,
    snoring: mlpScores?.snoring ?? 0,
    bruxism: mlpScores?.bruxism ?? 0,
    noise: mlpScores?.noise ?? 0,
  };
  const sh = soundShape(spec);
  if (!sh || !sh.fgActive) return { scores: base, subtype: null, shape: sh, acousticGrind: false };

  // Steady buzz / appliance hum is never snoring or bruxism
  const isSteadyBuzz = sh.tonal >= BUZZ_TONAL && sh.stable >= BUZZ_STABLE && sh.burst <= BUZZ_MAX_BURST && sh.band >= BUZZ_MIN_BAND;
  if (isSteadyBuzz) {
    return {
      scores: normScores({ quiet: base.quiet * 0.5, snoring: base.snoring * 0.2, bruxism: base.bruxism * 0.2, noise: Math.max(base.noise, 0.75) }),
      subtype: 'buzz',
      shape: sh,
      acousticGrind: false,
    };
  }

  const nonQuiet = 1 - base.quiet;
  if (nonQuiet < 0.25) return { scores: base, subtype: null, shape: sh, acousticGrind: false };

  // ---- 1. Teeth grinding (bruxism) ----
  // Enamel-on-enamel friction concentrates >1.7 kHz with narrowband resonant peaks
  // and sawtooth jaw-stroke chatter (subBursts >= 2, rough or jawAc), whereas
  // sheet rustling has flat broadband hiss (low fgTonal, high hpZcr > 0.28) and
  // steady fans have fgActive=false or subBursts <= 1.
  const zcrHint = typeof hints.hpZcr === 'number' ? hints.hpZcr : typeof hints.zcr === 'number' ? hints.zcr : 0.12;
  // Do not turn a window with clear palatal snoring harmonics or phone-handling clicks into bruxism
  const clickHeavy = Array.isArray(hints.clicks) && hints.clicks.length >= 2;
  const clearlySnoring = base.snoring >= 0.3 && base.snoring > base.bruxism * 1.3;
  const notPureHissRustle = zcrHint < 0.28 || sh.cHi >= 0.125 || base.bruxism >= 0.15;
  const strongEnamelChatter =
    !clearlySnoring &&
    !clickHeavy &&
    notPureHissRustle &&
    sh.hiShare >= 0.34 &&
    sh.cHi >= 0.12 &&
    sh.durFrac <= 0.88 &&
    ((sh.rough >= 0.105 && sh.subBursts >= 3) || (sh.jawAc >= 0.26 && sh.rough >= 0.065 && sh.subBursts >= 2 && base.bruxism >= 0.1));

  // SNR-invariant quiet nightstand grind (works even when room hiss/hum compresses raw cHi)
  const nightstandGrind =
    !clearlySnoring &&
    !clickHeavy &&
    notPureHissRustle &&
    sh.durFrac >= 0.12 &&
    sh.durFrac <= 0.85 &&
    ((base.bruxism >= 0.22 && base.bruxism >= base.snoring * 0.95 && sh.hiShare >= 0.36 && sh.relHi >= 0.19 && (sh.jawAc >= 0.24 || sh.rough >= 0.048)) ||
      (sh.relHi >= 0.23 && sh.relMid + sh.relHi >= 0.56 && sh.hiShare >= 0.22 && sh.rough >= 0.095 && sh.subBursts >= 3 && base.snoring < 0.22 && base.bruxism >= 0.08));

  if (strongEnamelChatter || nightstandGrind) {
    const strength = strongEnamelChatter
      ? clamp01(0.56 + (sh.cHi - 0.115) * 2.2 + Math.min(0.18, sh.rough * 0.8))
      : clamp01(Math.max(base.bruxism + 0.26, 0.54 + (sh.hiShare - 0.42) * 0.6));
    const s = normScores({
      quiet: base.quiet * 0.4,
      snoring: base.snoring * 0.35,
      bruxism: Math.max(base.bruxism, strength),
      noise: base.noise * 0.35,
    });
    return { scores: s, subtype: null, shape: sh, acousticGrind: true };
  }

  // ---- 2. Bedside snoring & heavy breathing ----
  // Smooth inspiratory/expiratory swell (low roughness, 1-2 bursts per 2 s window),
  // not impulsive clicks, and not crisp high-frequency friction.
  const smoothBreathSwell =
    !clickHeavy &&
    sh.rough <= 0.088 &&
    sh.subBursts >= 1 &&
    sh.subBursts <= 2 &&
    sh.durFrac >= 0.14 &&
    sh.durFrac <= 0.92 &&
    sh.fgBurst >= 0.10 &&
    sh.cHi < 0.105;

  if (smoothBreathSwell) {
    // Classic palatal snoring: low/mid resonance + MLP snore support or strong low-band tonality
    const palatalSnore =
      (sh.lowShare + sh.midShare >= 0.52 && base.snoring >= 0.14) ||
      (sh.lowShare >= 0.30 && sh.fgTonal >= 0.24 && base.snoring >= 0.08);
    if (palatalSnore) {
      const boost = clamp01(Math.max(base.snoring + 0.32, 0.52 + (sh.lowShare - 0.25) * 0.5));
      const s = normScores({
        quiet: base.quiet * 0.5,
        snoring: boost,
        bruxism: base.bruxism * 0.4,
        noise: base.noise * 0.4,
      });
      return { scores: s, subtype: null, shape: sh, acousticGrind: false };
    }

    // Audible heavy breathing: smooth low/mid breath envelope without palatal rattle
    if (sh.lowShare + sh.midShare >= 0.52 && sh.rough <= 0.078) {
      const breathScore = clamp01(Math.max(base.snoring + 0.25, 0.42));
      const s = normScores({
        quiet: base.quiet * 0.6,
        snoring: breathScore,
        bruxism: base.bruxism * 0.5,
        noise: base.noise * 0.65,
      });
      return { scores: s, subtype: 'breathing', shape: sh, acousticGrind: false };
    }
  }

  // ---- 3. Sub-label generic sounds (movement vs talking/vocal vs other) ----
  const sub = labelNoise(sh, 2);
  return { scores: base, subtype: sub !== 'other' ? sub : null, shape: sh, acousticGrind: false };
}

/** Label a generic sound bout from its aggregated shape. */
export function labelNoise(shape, durationSec) {
  if (!shape) return 'other';
  // 1) Steady tone above ~120 Hz (phone vibration, mosquito, appliance whine; not <120 Hz room hum)
  if (
    shape.tonal >= BUZZ_TONAL &&
    shape.stable >= BUZZ_STABLE &&
    shape.burst <= BUZZ_MAX_BURST &&
    durationSec >= 2 &&
    (shape.band ?? 99) >= BUZZ_MIN_BAND
  ) {
    return 'buzz';
  }
  // 2) Sleep talking, murmuring, groans, sighs, or coughs: formant contrast in 600-1750 Hz + modulated bursts
  if (
    typeof shape.cMid === 'number' &&
    shape.cMid >= 0.105 &&
    (shape.midShare ?? 0) >= 0.30 &&
    (shape.lowShare ?? 0) + (shape.midShare ?? 0) >= 0.60 &&
    (shape.fgBurst ?? shape.burst ?? 0) >= 0.14 &&
    ((shape.subBursts ?? 0) >= 2 || durationSec <= 8) &&
    durationSec <= 45
  ) {
    return 'talk';
  }
  // 3) Movement (sheets, pillow, turning over): broadband above 120 Hz, bursty, non-enamel
  const effTonal = typeof shape.fgTonal === 'number' && shape.fgActive ? shape.fgTonal : shape.tonal;
  const effBurst = typeof shape.fgBurst === 'number' && shape.fgActive ? Math.max(shape.burst, shape.fgBurst * 0.5) : shape.burst;
  const maxTonal = typeof shape.fgTonal === 'number' && shape.fgActive ? 0.35 : MOVE_TONAL;
  if (effTonal < maxTonal && effBurst >= MOVE_BURST && (shape.cHi ?? 0) < 0.115 && durationSec <= 35) {
    return 'movement';
  }
  return 'other';
}

function normScores(s) {
  const sum = (s.quiet || 0) + (s.snoring || 0) + (s.bruxism || 0) + (s.noise || 0) || 1;
  return {
    quiet: s.quiet / sum,
    snoring: s.snoring / sum,
    bruxism: s.bruxism / sum,
    noise: s.noise / sum,
  };
}
