import { createHash } from 'node:crypto';
import { analyzeSilenceFromWav, preprocessAudioForMeasurement, INTRO_FIX_TTS_PRECHECK_FILTER_DEFAULT as filter } from './wav-silence';

async function measure(audio: Buffer, thresholdDb: number) {
  const filtered = await preprocessAudioForMeasurement(audio, filter).catch(() => audio);
  const metrics = analyzeSilenceFromWav(filtered, 10 ** (thresholdDb / 20));
  if (!metrics) throw Error('Unable to measure the recording.');
  return {
    leading: metrics.leadingSilenceSec,
    middle: metrics.maxInternalPauseSec,
    offset: metrics.internalStartSec,
    trailing: metrics.trailingSilenceSec,
  };
}

export type GapMeasurement = Awaited<ReturnType<typeof measure>>;
const cache = new Map<string, Promise<GapMeasurement>>();

export function checkVoiceGaps(audio: Buffer) {
  const setting = Number(process.env.INTRO_FIX_TTS_SILENCE_THRESHOLD_DB ?? -25);
  const threshold = Number.isFinite(setting) ? Math.min(-5, Math.max(-80, setting)) : -25;
  const key = createHash('sha256').update(audio).update(JSON.stringify([threshold, filter])).digest('hex');
  const cached = cache.get(key);
  if (cached) return cached;
  const result = measure(audio, threshold).catch(error => { cache.delete(key); throw error; });
  if (cache.size >= 2048) cache.delete(cache.keys().next().value!);
  cache.set(key, result);
  return result;
}
