/*
 * clip-rescan.js — SleepSensor
 *
 * Re-analyses saved WAV clips (from past nights in IndexedDB) with the upgraded
 * hum-immune DSP + bio-acoustic classifier. Recovers snoring, heavy breathing,
 * teeth grinding, movement, and sleep talking/vocal clips that older builds
 * called generic "Noise", mislabelled "Buzzing", or hid as background junk.
 */

import { decodeWav } from './loudness.js';
import { Classifier } from './classifier.js';
import { soundShape, labelNoise, BUZZ_MIN_BAND } from './sound-shape.js';

const SR = 16000;
const FFT_SIZE = 512;
const HOP = 256;
const NUM_MEL = 128;
const TIME_STEPS = 64;

let _melFb = null;
let _hann = null;

function hannWindow(n) {
  const w = new Float32Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
  return w;
}

function fftRadix2(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wpr = Math.cos(ang), wpi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wr = 1, wi = 0;
      for (let k = 0; k < len >> 1; k++) {
        const a = i + k, b = a + (len >> 1);
        const xr = re[b] * wr - im[b] * wi;
        const xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
        const nwr = wr * wpr - wi * wpi;
        wi = wr * wpi + wi * wpr;
        wr = nwr;
      }
    }
  }
}

function getMelFb() {
  if (_melFb) return _melFb;
  const hzToMel = (hz) => 2595 * Math.log10(1 + hz / 700);
  const melToHz = (m) => 700 * (Math.pow(10, m / 2595) - 1);
  const nyq = SR / 2;
  const numBins = FFT_SIZE / 2 + 1;
  const mMin = 0, mMax = hzToMel(nyq);
  const bin = new Float32Array(NUM_MEL + 2);
  for (let i = 0; i < bin.length; i++) {
    bin[i] = (melToHz(mMin + ((mMax - mMin) * i) / (NUM_MEL + 1)) / nyq) * (numBins - 1);
  }
  _melFb = [];
  for (let m = 1; m <= NUM_MEL; m++) {
    const row = new Float32Array(numBins);
    const l = bin[m - 1], c = bin[m], r = bin[m + 1];
    for (let k = 0; k < numBins; k++) {
      if (k >= l && k <= c && c > l) row[k] = (k - l) / (c - l);
      else if (k > c && k <= r && r > c) row[k] = (r - k) / (r - c);
    }
    _melFb.push(row);
  }
  return _melFb;
}

function melSpec(samples) {
  const win = (_hann = _hann || hannWindow(FFT_SIZE));
  const fb = getMelFb();
  const numBins = FFT_SIZE / 2 + 1;
  const framesAvail = Math.max(1, 1 + Math.floor((samples.length - FFT_SIZE) / HOP));
  const melFrames = [];
  const re = new Float32Array(FFT_SIZE);
  const im = new Float32Array(FFT_SIZE);
  for (let f = 0; f < framesAvail; f++) {
    const start = f * HOP;
    for (let i = 0; i < FFT_SIZE; i++) {
      re[i] = start + i < samples.length ? samples[start + i] * win[i] : 0;
      im[i] = 0;
    }
    fftRadix2(re, im);
    const mel = new Float32Array(NUM_MEL);
    for (let m = 0; m < NUM_MEL; m++) {
      const row = fb[m];
      let acc = 0;
      for (let k = 0; k < numBins; k++) acc += row[k] * ((re[k] * re[k] + im[k] * im[k]) / FFT_SIZE);
      mel[m] = Math.log(Math.max(acc, 1e-10));
    }
    melFrames.push(mel);
  }
  const out = new Float32Array(NUM_MEL * TIME_STEPS);
  let min = Infinity, max = -Infinity;
  for (let t = 0; t < TIME_STEPS; t++) {
    const pos = melFrames.length === 1 ? 0 : (t * (melFrames.length - 1)) / (TIME_STEPS - 1);
    const i0 = pos | 0, i1 = Math.min(melFrames.length - 1, i0 + 1), frac = pos - i0;
    for (let m = 0; m < NUM_MEL; m++) {
      const v = melFrames[i0][m] * (1 - frac) + melFrames[i1][m] * frac;
      out[m * TIME_STEPS + t] = v;
      if (v < min) min = v;
      if (v > max) max = v;
    }
  }
  const range = max - min || 1;
  for (let i = 0; i < out.length; i++) out[i] = (out[i] - min) / range;
  return out;
}

function rms(b, from = 0, to = b.length) {
  let s = 0;
  for (let i = from; i < to; i++) s += b[i] * b[i];
  return Math.sqrt(s / Math.max(1, to - from));
}
function maxFrameRms(b, frame = 1600) {
  if (b.length <= frame) return rms(b);
  let m = 0;
  for (let i = 0; i + frame <= b.length; i += frame >> 1) m = Math.max(m, rms(b, i, i + frame));
  return m;
}
function quietFrameRms(b, frame = 1600) {
  if (b.length <= frame) return rms(b);
  const v = [];
  for (let i = 0; i + frame <= b.length; i += frame >> 1) v.push(rms(b, i, i + frame));
  v.sort((a, c) => a - c);
  return v[Math.floor((v.length - 1) * 0.1)];
}
function zcr(b) {
  let c = 0;
  for (let i = 1; i < b.length; i++) if ((b[i - 1] >= 0) !== (b[i] >= 0)) c++;
  return c / Math.max(1, b.length - 1);
}
function highpass110(buf, fs = SR) {
  const n = buf.length, out = new Float32Array(n);
  if (!n) return out;
  const w0 = (2 * Math.PI * 110) / fs, c = Math.cos(w0), alpha = Math.sin(w0) / (2 * Math.SQRT1_2);
  const a0 = 1 + alpha, b0 = (1 + c) / 2 / a0, b1 = -(1 + c) / a0, b2 = b0, a1 = (-2 * c) / a0, a2 = (1 - alpha) / a0;
  let x1 = buf[0], x2 = buf[0], y1 = 0, y2 = 0;
  for (let i = 0; i < n; i++) {
    const x = buf[i], y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x; y2 = y1; y1 = y; out[i] = y;
  }
  return out;
}
function resample16k(samples, sr) {
  if (sr === SR) return samples;
  const ratio = sr / SR;
  const n = Math.floor(samples.length / ratio);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const pos = i * ratio, i0 = pos | 0, i1 = Math.min(samples.length - 1, i0 + 1);
    out[i] = samples[i0] * (1 - (pos - i0)) + samples[i1] * (pos - i0);
  }
  return out;
}

function countImpulses(buf, sr = SR, minRms = 0) {
  const F = Math.max(1, Math.round((16 * sr) / 16000));
  const n = Math.floor((buf.length - 1) / F);
  const maxDur = Math.round((25 * sr) / 1000 / F);
  if (n < maxDur * 4) return [];
  const e = new Float32Array(n);
  for (let f = 0; f < n; f++) {
    let m = 0;
    const o = f * F;
    for (let i = o + 1; i <= o + F; i++) m = Math.max(m, Math.abs(buf[i] - buf[i - 1]));
    e[f] = 20 * Math.log10(m + 1e-9);
  }
  const med = Float32Array.from(e).sort()[n >> 1];
  const half = med + 8;
  const minDb = 20 * Math.log10(Math.max(minRms, 1e-7)) + 6;
  const out = [];
  let last = -1e9;
  for (let f = 3; f < n - maxDur - 22; f++) {
    const v = e[f];
    if (v < med + 16 || v < minDb || v < e[f - 1] || v < e[f + 1]) continue;
    if (Math.min(e[f - 3], e[f - 2]) > half) continue;
    let k = f + 1;
    while (k < f + maxDur && e[k] > half) k++;
    if (k >= f + maxDur) continue;
    let up = 0;
    for (let j = k; j < k + 20; j++) if (e[j] > half) up++;
    if (up > 3 || f - last < 80) continue;
    last = f;
    out.push({ t: (f * F) / sr });
  }
  return out;
}

/**
 * Classify raw mono samples of a saved clip (typically 5-25 s).
 * @returns {{ type: 'snoring'|'bruxism'|'noise', subtype: string|null, confidence: number }}
 */
export function analyzeClipSamples(rawSamples, sampleRate = SR, classifier = null) {
  const clf = classifier || new Classifier();
  const s = resample16k(rawSamples, sampleRate);
  if (s.length < SR) return null;

  const hpAll = highpass110(s, SR);
  const floorRms = Math.max(quietFrameRms(s), 1e-6);
  const hpFloor = Math.max(quietFrameRms(hpAll), 1e-6);
  const floorDb = 20 * Math.log10(floorRms);
  // Match training/finetune.mjs (-50 dBFS target, max +20 dB lift)
  const liftDb = Math.max(0, Math.min(20, -50 - floorDb));
  const loudnessGain = Math.pow(10, liftDb / 20);

  const WIN = SR * 2;
  const STEP = SR; // 1 s overlap so boundary events are centred in at least one window
  const windows = [];
  for (let off = 0; off + WIN <= s.length; off += STEP) {
    const w = s.subarray(off, off + WIN);
    const hpw = hpAll.subarray(off, off + WIN);
    const act = maxFrameRms(w);
    const hpAct = maxFrameRms(hpw);
    if (act < floorRms * 1.35 && hpAct < hpFloor * 1.45) continue;
    let pk = 0;
    for (let i = 0; i < w.length; i++) if (Math.abs(w[i]) > pk) pk = Math.abs(w[i]);
    const spec = melSpec(w);
    const hpZ = zcr(hpw);
    const clicks = countImpulses(w, SR, floorRms);
    const res = clf.classify(spec, {
      rms: rms(w),
      activeRms: act,
      hpRms: rms(hpw),
      hpActiveRms: hpAct,
      hpQuietRms: hpFloor,
      hpZcr: hpZ,
      clicks,
      peak: pk,
      zcr: zcr(w),
      gate: 1e-5,
      loudnessGain,
    });
    windows.push({ res, sh: res.shape || soundShape(spec), hpSnr: hpAct / hpFloor, clicks: clicks.length });
  }
  if (!windows.length) return { type: 'noise', subtype: 'other', confidence: 0.4 };

  const totalClicks = windows.reduce((a, w) => a + w.clicks, 0);

  // Check for bruxism windows (not phone-handling click storms)
  const bruxWins = windows.filter(
    (w) =>
      w.clicks < 2 &&
      ((w.res.type === 'bruxism' && w.res.confidence >= 0.42) ||
        w.res.acousticGrind ||
        ((w.res.scores?.bruxism || 0) >= 0.28 &&
          (w.res.scores?.bruxism || 0) >= (w.res.scores?.snoring || 0) * 1.1 &&
          (w.sh?.hiShare || 0) >= 0.42 &&
          (w.sh?.jawAc || 0) >= 0.28))
  );
  // Check for snoring & heavy breathing windows
  const snoreWins = windows.filter(
    (w) =>
      w.clicks < 2 &&
      ((w.res.type === 'snoring' && w.res.confidence >= 0.36) ||
        w.res.subtype === 'breathing' ||
        ((w.res.scores?.snoring || 0) >= 0.26 && (w.sh?.rough ?? 1) <= 0.088 && (w.sh?.lowShare ?? 0) + (w.sh?.midShare ?? 0) >= 0.52))
  );

  if (bruxWins.length >= 1 && bruxWins.length >= snoreWins.length && totalClicks < 8) {
    const conf = Math.max(...bruxWins.map((w) => Math.max(w.res.confidence || 0, w.res.scores?.bruxism || 0.5)));
    return { type: 'bruxism', subtype: null, confidence: Math.round(conf * 1000) / 1000 };
  }

  if (snoreWins.length >= 1 && totalClicks < 8) {
    const breathCount = snoreWins.filter((w) => w.res.subtype === 'breathing' && (w.res.scores?.snoring || 0) < 0.55).length;
    const subtype = breathCount > snoreWins.length / 2 ? 'breathing' : null;
    const conf = Math.max(...snoreWins.map((w) => Math.max(w.res.confidence || 0, w.res.scores?.snoring || 0.45)));
    return { type: 'snoring', subtype, confidence: Math.round(conf * 1000) / 1000 };
  }

  // Aggregate shape across active windows for movement / talk / buzz / other
  const active = windows.filter((w) => w.sh);
  if (active.length) {
    const n = active.length;
    const avg = (fn) => active.reduce((a, w) => a + fn(w.sh), 0) / n;
    const bands = active.map((w) => w.sh.band).sort((a, b) => a - b);
    const band = bands[bands.length >> 1];
    const talkWins = active.filter((w) => w.res.subtype === 'talk').length;
    const moveWins = active.filter((w) => w.res.subtype === 'movement').length;
    let sub;
    if (talkWins > 0 && talkWins >= moveWins) sub = 'talk';
    else if (moveWins > 0) sub = 'movement';
    else {
      sub = labelNoise(
        {
          tonal: avg((x) => x.tonal),
          stable: band >= BUZZ_MIN_BAND ? avg((x) => x.stable) : 0,
          burst: avg((x) => x.burst),
          band,
          fgActive: active.some((x) => x.sh.fgActive),
          fgTonal: avg((x) => x.fgTonal ?? x.tonal),
          fgBurst: avg((x) => x.fgBurst ?? x.burst),
          rough: avg((x) => x.rough ?? 0),
          subBursts: avg((x) => x.subBursts ?? 0),
          cMid: avg((x) => x.cMid ?? 0),
          cHi: avg((x) => x.cHi ?? 0),
          lowShare: avg((x) => x.lowShare ?? 0),
          midShare: avg((x) => x.midShare ?? 0),
          hiShare: avg((x) => x.hiShare ?? 0),
        },
        s.length / SR
      );
    }
    const conf = Math.max(...windows.map((w) => w.res.confidence || 0.5));
    return { type: 'noise', subtype: sub, confidence: Math.round(conf * 1000) / 1000 };
  }
  return { type: 'noise', subtype: 'other', confidence: 0.5 };
}

/**
 * Re-scan one session's stored WAV clips in IndexedDB and update misclassified
 * generic/buzz/unknown events & highlights, un-hiding real sleep sounds.
 */
export async function rescanSession(storage, sessionId, classifier = null) {
  const session = await storage.getSession(sessionId);
  if (!session) return { updated: 0, unhidden: 0 };
  const clf = classifier || (await new Classifier().load());
  const [events, highlights, clips] = await Promise.all([
    storage.getEventsBySession(sessionId),
    storage.getHighlightsBySession(sessionId),
    storage.getClipsBySession(sessionId),
  ]);
  const evById = new Map(events.map((e) => [e.id, e]));
  const hlById = new Map(highlights.map((h) => [h.id, h]));
  let updated = 0;
  let unhidden = 0;

  for (const c of clips) {
    if (!c.audioBlob || c.audioBlob.size < 4096) continue;
    const ev = evById.get(c.eventId);
    const hl = hlById.get(c.eventId);
    // Leave confirmed apnea and click events intact
    if (ev && (ev.type === 'apnea' || ev.type === 'click')) continue;
    // Only re-evaluate generic noise, old false buzz, unknown highlights, or junk-hidden clips
    const needsScan =
      (ev && (ev.type === 'noise' || ev.filtered === 'junk')) ||
      (!ev && hl && (hl.classifiedAs === 'noise' || hl.classifiedAs === 'unknown'));
    if (!needsScan) continue;

    let decoded;
    try {
      decoded = decodeWav(await c.audioBlob.arrayBuffer());
    } catch (_) {
      continue;
    }
    if (!decoded || decoded.samples.length < SR) continue;
    const verdict = analyzeClipSamples(decoded.samples, decoded.sampleRate, clf);
    if (!verdict) continue;

    if (ev) {
      const patch = {};
      if (verdict.type !== ev.type) patch.type = verdict.type;
      if ((verdict.subtype || null) !== (ev.subtype || null)) patch.subtype = verdict.subtype || null;
      // Un-hide clips that old junk cleanup hid when they are actually snoring/breathing/grinding/movement/talking
      const rescue =
        ev.filtered === 'junk' &&
        (verdict.type === 'snoring' ||
          verdict.type === 'bruxism' ||
          verdict.subtype === 'movement' ||
          verdict.subtype === 'talk');
      if (rescue) {
        patch.filtered = null;
        unhidden += 1;
      }
      if (Object.keys(patch).length) {
        Object.assign(ev, patch);
        await storage.updateEvent(ev.id, patch).catch(() => {});
        updated += 1;
      }
    } else if (hl) {
      const patch = {};
      if (verdict.type !== hl.classifiedAs) patch.classifiedAs = verdict.type;
      if ((verdict.subtype || null) !== (hl.subtype || null)) patch.subtype = verdict.subtype || null;
      if (Object.keys(patch).length) {
        Object.assign(hl, patch);
        await storage.updateHighlight(hl.id, patch).catch(() => {});
        updated += 1;
      }
    }
  }

  // Recompute session duration & episode tallies from active events
  if (updated > 0) {
    const active = events.filter((e) => !e.filtered);
    const durOf = (fn) => Math.round(active.filter(fn).reduce((a, e) => a + (e.duration || 0), 0) * 10) / 10;
    const totalSleep = session.totalDuration || Math.max(1, ((session.endTime || Date.now()) - session.startTime) / 1000);
    const snoreSec = durOf((e) => e.type === 'snoring');
    const grindSec = durOf((e) => e.type === 'bruxism');
    const moveSec = durOf((e) => e.type === 'noise' && e.subtype === 'movement');
    const talkSec = durOf((e) => e.type === 'noise' && e.subtype === 'talk');
    const noiseSec = durOf((e) => e.type === 'noise');
    await storage
      .updateSession(sessionId, {
        snoringDuration: snoreSec,
        breathingDuration: durOf((e) => e.type === 'snoring' && e.subtype === 'breathing'),
        bruxismDuration: grindSec,
        movementDuration: moveSec,
        talkDuration: talkSec,
        noiseDuration: noiseSec,
        snoringEpisodes: active.filter((e) => e.type === 'snoring').length,
        bruxismEpisodes: active.filter((e) => e.type === 'bruxism').length,
        movementEpisodes: active.filter((e) => e.type === 'noise' && e.subtype === 'movement').length,
        talkEpisodes: active.filter((e) => e.type === 'noise' && e.subtype === 'talk').length,
        noiseEpisodes: active.filter((e) => e.type === 'noise').length,
        snoringPercentage: Math.round((snoreSec / totalSleep) * 1000) / 10,
        bruxismPercentage: Math.round((grindSec / totalSleep) * 1000) / 10,
        rescanVersion: 2,
      })
      .catch(() => {});
  } else if (session.rescanVersion !== 2) {
    await storage.updateSession(sessionId, { rescanVersion: 2 }).catch(() => {});
  }

  return { updated, unhidden };
}

/** Re-scan all saved sessions in storage. */
export async function rescanAllNights(storage, classifier = null) {
  const clf = classifier || (await new Classifier().load());
  const sessions = await storage.getAllSessions();
  let updated = 0, unhidden = 0, nights = 0;
  for (const s of sessions) {
    if (String(s.id).startsWith('sample-')) continue;
    const r = await rescanSession(storage, s.id, clf);
    if (r.updated > 0) nights += 1;
    updated += r.updated;
    unhidden += r.unhidden;
  }
  return { nights, updated, unhidden };
}
