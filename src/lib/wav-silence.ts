import { execFile } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

type SilenceMetrics = {
  durationSec: number;
  leadingSilenceSec: number;
  trailingSilenceSec: number;
  maxInternalPauseSec: number;
  internalStartSec: number;
  silenceRatio: number;
  sampleCount: number;
  silentSampleCount: number;
};

export const INTRO_FIX_TTS_PRECHECK_FILTER_DEFAULT =
  process.env.INTRO_FIX_TTS_PRECHECK_FILTER?.trim() ||
  'afftdn=nr=6:nf=-50,adeclick,adeclip,alimiter=limit=0.97';

const INTRO_FIX_TTS_FFMPEG_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

async function resolveFfmpegBinary(): Promise<string> {
  const localBinary = path.join(
    process.cwd(),
    'REAL-Video-Enhancer',
    'bin',
    'ffmpeg',
  );

  const candidates = [process.env.FFMPEG_PATH, localBinary].filter(
    (candidate): candidate is string =>
      typeof candidate === 'string' && candidate.trim().length > 0,
  );

  for (const candidate of candidates) {
    try {
      await fsp.access(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // try next candidate
    }
  }

  return 'ffmpeg';
}

export async function preprocessAudioForMeasurement(
  inputBuffer: Buffer,
  filter: string,
): Promise<Buffer> {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'intro-qa-check-'));
  const inputPath = path.join(tmpDir, 'input.wav');
  const outputPath = path.join(tmpDir, 'output.wav');

  try {
    await fsp.writeFile(inputPath, inputBuffer);
    const ffmpegBinary = await resolveFfmpegBinary();

    await execFileAsync(
      ffmpegBinary,
      ['-y', '-i', inputPath, '-af', filter, '-c:a', 'pcm_s16le', outputPath],
      { maxBuffer: INTRO_FIX_TTS_FFMPEG_MAX_BUFFER_BYTES },
    );

    const processed = await fsp.readFile(outputPath);
    if (processed.byteLength === 0) {
      throw new Error('Pre-measurement filter produced empty audio output');
    }

    return processed;
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {
      // ignore cleanup failures
    });
  }
}

function readFourCc(view: DataView, offset: number): string {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3),
  );
}

function parseWavMetadata(buffer: Buffer): {
  audioFormat: number;
  numChannels: number;
  sampleRate: number;
  bitsPerSample: number;
  blockAlign: number;
  dataOffset: number;
  dataSize: number;
  sampleCount: number;
} | null {
  if (buffer.byteLength < 44) return null;

  const view = new DataView(
    buffer.buffer,
    buffer.byteOffset,
    buffer.byteLength,
  );

  if (readFourCc(view, 0) !== 'RIFF' || readFourCc(view, 8) !== 'WAVE') {
    return null;
  }

  let audioFormat: number | null = null;
  let numChannels: number | null = null;
  let sampleRate: number | null = null;
  let bitsPerSample: number | null = null;
  let blockAlign: number | null = null;
  let dataOffset: number | null = null;
  let dataSize: number | null = null;

  let offset = 12;
  while (offset + 8 <= view.byteLength) {
    const chunkId = readFourCc(view, offset);
    const chunkSize = view.getUint32(offset + 4, true);
    const chunkDataOffset = offset + 8;

    if (chunkDataOffset + chunkSize > view.byteLength) {
      break;
    }

    if (chunkId === 'fmt ' && chunkSize >= 16) {
      audioFormat = view.getUint16(chunkDataOffset, true);
      numChannels = view.getUint16(chunkDataOffset + 2, true);
      sampleRate = view.getUint32(chunkDataOffset + 4, true);
      blockAlign = view.getUint16(chunkDataOffset + 12, true);
      bitsPerSample = view.getUint16(chunkDataOffset + 14, true);
    } else if (chunkId === 'data') {
      dataOffset = chunkDataOffset;
      dataSize = chunkSize;
    }

    const paddedChunkSize = chunkSize + (chunkSize % 2);
    offset = chunkDataOffset + paddedChunkSize;
  }

  if (
    audioFormat === null ||
    numChannels === null ||
    sampleRate === null ||
    bitsPerSample === null ||
    blockAlign === null ||
    dataOffset === null ||
    dataSize === null ||
    blockAlign <= 0 ||
    sampleRate <= 0
  ) {
    return null;
  }

  const sampleCount = Math.floor(dataSize / blockAlign);
  if (sampleCount <= 0) return null;

  return {
    audioFormat,
    numChannels,
    sampleRate,
    bitsPerSample,
    blockAlign,
    dataOffset,
    dataSize,
    sampleCount,
  };
}

function readNormalizedSample(
  view: DataView,
  byteOffset: number,
  audioFormat: number,
  bitsPerSample: number,
): number | null {
  if (audioFormat === 1) {
    if (bitsPerSample === 8) {
      const v = view.getUint8(byteOffset);
      return (v - 128) / 128;
    }

    if (bitsPerSample === 16) {
      return view.getInt16(byteOffset, true) / 32768;
    }

    if (bitsPerSample === 24) {
      const b0 = view.getUint8(byteOffset);
      const b1 = view.getUint8(byteOffset + 1);
      const b2 = view.getUint8(byteOffset + 2);
      let v = b0 | (b1 << 8) | (b2 << 16);
      if (v & 0x800000) {
        v |= ~0xffffff;
      }
      return v / 8388608;
    }

    if (bitsPerSample === 32) {
      return view.getInt32(byteOffset, true) / 2147483648;
    }
  }

  if (audioFormat === 3) {
    if (bitsPerSample === 32) {
      return view.getFloat32(byteOffset, true);
    }

    if (bitsPerSample === 64) {
      return view.getFloat64(byteOffset, true);
    }
  }

  return null;
}

export function analyzeSilenceFromWav(
  buffer: Buffer,
  thresholdLinear: number,
): SilenceMetrics | null {
  const meta = parseWavMetadata(buffer);
  if (!meta) return null;

  const view = new DataView(
    buffer.buffer,
    buffer.byteOffset,
    buffer.byteLength,
  );

  const bytesPerSample = Math.floor(meta.bitsPerSample / 8);
  if (bytesPerSample <= 0) return null;

  const getFrameAmplitude = (frameIndex: number): number => {
    const frameOffset = meta.dataOffset + frameIndex * meta.blockAlign;
    let maxAbs = 0;

    for (let channel = 0; channel < meta.numChannels; channel += 1) {
      const sampleOffset = frameOffset + channel * bytesPerSample;
      const normalized = readNormalizedSample(
        view,
        sampleOffset,
        meta.audioFormat,
        meta.bitsPerSample,
      );

      if (normalized === null || !Number.isFinite(normalized)) continue;
      const abs = Math.abs(normalized);
      if (abs > maxAbs) maxAbs = abs;
    }

    return maxAbs;
  };

  const silentFrameFlags = new Uint8Array(meta.sampleCount);
  let silentSampleCount = 0;
  let firstNonSilent = -1;
  let lastNonSilent = -1;

  for (let i = 0; i < meta.sampleCount; i += 1) {
    const isSilent = getFrameAmplitude(i) <= thresholdLinear;
    if (isSilent) {
      silentFrameFlags[i] = 1;
      silentSampleCount += 1;
      continue;
    }

    if (firstNonSilent < 0) {
      firstNonSilent = i;
    }
    lastNonSilent = i;
  }

  const durationSec = meta.sampleCount / meta.sampleRate;

  if (firstNonSilent < 0 || lastNonSilent < 0) {
    return {
      durationSec,
      leadingSilenceSec: durationSec,
      trailingSilenceSec: durationSec,
      maxInternalPauseSec: durationSec,
      internalStartSec: 0,
      silenceRatio: 1,
      sampleCount: meta.sampleCount,
      silentSampleCount,
    };
  }

  const leadingSilenceSec = firstNonSilent / meta.sampleRate;
  const trailingFrames = Math.max(0, meta.sampleCount - 1 - lastNonSilent);
  const trailingSilenceSec = trailingFrames / meta.sampleRate;

  let currentInternalSilentRun = 0;
  let maxInternalSilentRun = 0;
  let internalStartFrame = 0;
  for (let i = firstNonSilent; i <= lastNonSilent; i += 1) {
    if (silentFrameFlags[i] === 1) {
      currentInternalSilentRun += 1;
      if (currentInternalSilentRun > maxInternalSilentRun) {
        maxInternalSilentRun = currentInternalSilentRun;
        internalStartFrame = i + 1 - currentInternalSilentRun;
      }
    } else {
      currentInternalSilentRun = 0;
    }
  }

  const maxInternalPauseSec = maxInternalSilentRun / meta.sampleRate;
  const silenceRatio =
    meta.sampleCount > 0 ? silentSampleCount / meta.sampleCount : 0;

  return {
    durationSec,
    leadingSilenceSec,
    trailingSilenceSec,
    maxInternalPauseSec,
    internalStartSec: internalStartFrame / meta.sampleRate,
    silenceRatio,
    sampleCount: meta.sampleCount,
    silentSampleCount,
  };
}
