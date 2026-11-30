import { normalizePersianTtsNumbers } from '@/utils/persianTtsNumbers';
import { generateOmniVoiceLora, splitEnglishNarration } from '@/lib/omniVoiceLora';
import { resolveReferenceAudioPath } from '@/lib/ttsReferenceAudio';
import { NextRequest, NextResponse } from 'next/server';
import { execFile, spawn } from 'child_process';
import type { ChildProcessWithoutNullStreams } from 'child_process';
import fs from 'fs';
import path from 'path';
import { promises as fsp } from 'fs';
import os from 'os';
import { promisify } from 'util';
import { ToWords } from 'to-words';
import {
  loadTtsAudioReferencesStore,
  type TtsAudioReferenceEntry,
} from '@/lib/ttsAudioReferencesStore';
import { ensureMinioRunning } from '@/lib/minio-runtime';

export const runtime = 'nodejs';
export const maxDuration = 900;

const execFileAsync = promisify(execFile);

type OmniVoiceDeviceMap = 'mps' | 'cpu' | 'auto';
type OmniVoiceDType = 'float16' | 'float32' | 'bfloat16';

interface OmniVoiceTtsSettings {
  pythonPath?: string;
  modelId?: string;
  language?: string;
  deviceMap?: OmniVoiceDeviceMap;
  dtype?: OmniVoiceDType;
  referenceAudioDir?: string;
  referenceText?: string;
  numStep?: number;
  speed?: number;
}

interface RequestBody {
  text?: unknown;
  sceneId?: unknown;
  videoId?: unknown;
  numStepOverride?: unknown;
  speedOverride?: unknown;
  referenceAudioFilename?: unknown;
  aggressiveEdgeTrim?: unknown;
  ttsSettings?: {
    provider?: string;
    seed?: number;
    seedOverride?: number;
    reference_audio_filename?: string;
    omniVoice?: OmniVoiceTtsSettings;
  };
}

type PreparedWordReplacement = {
  word: string;
  replacement: string;
  pattern: RegExp;
  preserveAsSingleToken: boolean;
};

type EdgeSilenceDetection = {
  durationSec: number;
  leadingSilenceSec: number;
  trailingSilenceSec: number;
};

type EdgeTrimMetrics = {
  requested: boolean;
  applied: boolean;
  thresholdDb: number;
  leadingRemovedSec: number | null;
  trailingRemovedSec: number | null;
  totalRemovedSec: number | null;
  originalDurationSec: number | null;
  trimmedDurationSec: number | null;
  error: string | null;
};

const OMNIVOICE_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const OMNIVOICE_JOB_TIMEOUT_MS = Math.max(
  0,
  Number(process.env.OMNIVOICE_JOB_TIMEOUT_MS || 0) || 0,
);
const OMNIVOICE_WORKER_PROTOCOL_VERSION = '2';
const WORD_CHAR_CLASS = 'A-Za-z0-9_';
const WORD_CHAR_TEST_REGEX = /^[A-Za-z0-9_]$/;
const OMNIVOICE_FFMPEG_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const OMNIVOICE_RIGHT_CLICK_TRIM_THRESHOLD_DB = Math.min(
  -5,
  Math.max(
    -80,
    // Conservative default to avoid clipping quiet breaths at the start.
    toFiniteNumber(process.env.OMNIVOICE_RIGHT_CLICK_TRIM_THRESHOLD_DB, -35),
  ),
);
const OMNIVOICE_RIGHT_CLICK_TRIM_START_DURATION_SEC = Math.max(
  0,
  // Require a short silence window before trimming starts.
  toFiniteNumber(
    process.env.OMNIVOICE_RIGHT_CLICK_TRIM_START_DURATION_SEC,
    0.1,
  ),
);
const OMNIVOICE_RIGHT_CLICK_TRIM_KEEP_SILENCE_SEC = Math.max(
  0,
  // Keep a small lead-in so breath/intake transients are preserved.
  toFiniteNumber(process.env.OMNIVOICE_RIGHT_CLICK_TRIM_KEEP_SILENCE_SEC, 0.12),
);

type WorkerJobResult = {
  chunkSentenceCounts?: number[];
  sampleRate: number;
  cacheHit: boolean;
  promptCacheSize: number;
  promptMs: number;
  generateMs: number;
};

type WorkerPendingJob = {
  resolve: (value: WorkerJobResult) => void;
  reject: (reason: Error) => void;
  timer?: NodeJS.Timeout;
};

type OmniVoiceWorkerState = {
  child: ChildProcessWithoutNullStreams;
  key: string;
  pythonCommand: string;
  pythonSource: string;
  pending: Map<string, WorkerPendingJob>;
  stdoutBuffer: string;
  stderrBuffer: string;
  stderrTail: string;
  idleTimer?: NodeJS.Timeout;
};

type GlobalWithOmniVoiceWorker = typeof globalThis & {
  __omniVoiceWorkerState?: OmniVoiceWorkerState;
};

const omniVoiceGlobal = globalThis as GlobalWithOmniVoiceWorker;

function toPositiveInt(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.trunc(n));
}

function toFiniteNumber(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return n;
}

function normalizeRefAudioName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed;
}

function extractPathLeaf(value: string): string {
  const normalized = value.trim().replace(/\\/g, '/');
  const lastSlashIndex = normalized.lastIndexOf('/');
  return lastSlashIndex >= 0
    ? normalized.slice(lastSlashIndex + 1)
    : normalized;
}

function removeLeafExtension(value: string): string {
  const leaf = extractPathLeaf(value);
  const lastDotIndex = leaf.lastIndexOf('.');
  return lastDotIndex > 0 ? leaf.slice(0, lastDotIndex) : leaf;
}

function buildReferenceMatchTokens(value: string): string[] {
  const normalizedValue = value.trim().toLowerCase();
  if (!normalizedValue) return [];

  const normalizedLeaf = extractPathLeaf(value).trim().toLowerCase();
  const normalizedLeafWithoutExt = removeLeafExtension(value)
    .trim()
    .toLowerCase();

  return Array.from(
    new Set(
      [normalizedValue, normalizedLeaf, normalizedLeafWithoutExt].filter(
        (token) => token.length > 0,
      ),
    ),
  );
}

function entryMatchesReferenceSelector(
  entry: TtsAudioReferenceEntry,
  referenceAudioName: string,
): boolean {
  const selectorTokens = new Set(buildReferenceMatchTokens(referenceAudioName));
  if (selectorTokens.size === 0) return false;

  const candidateTokens = new Set<string>();
  const addCandidate = (value: string | null | undefined) => {
    if (typeof value !== 'string') return;
    for (const token of buildReferenceMatchTokens(value)) {
      candidateTokens.add(token);
    }
  };

  addCandidate(entry.filename);
  addCandidate(entry.id);
  addCandidate(entry.name);
  for (const tag of entry.tags) {
    addCandidate(tag);
  }

  for (const token of selectorTokens) {
    if (candidateTokens.has(token)) {
      return true;
    }
  }

  return false;
}

async function resolveReferencePresetByAudioName(
  referenceAudioName: string,
): Promise<TtsAudioReferenceEntry | null> {
  try {
    const { entries } = await loadTtsAudioReferencesStore();

    const enabledEntries = entries.filter(
      (entry) => entry.enabled && (entry.provider === 'omnivoice' || entry.provider === 'omnivoice-lora') && entry.filename.trim().length > 0,
    );

    const matchedEntry = enabledEntries.find(entry => entry.id === referenceAudioName) ?? enabledEntries.find((entry) =>
      entryMatchesReferenceSelector(entry, referenceAudioName),
    );

    return matchedEntry || null;
  } catch (error) {
    console.warn(
      '[OmniVoice] Failed to resolve reference preset for selected audio name:',
      error,
    );
    return null;
  }
}

function hasIdValue(value: unknown): boolean {
  return (
    value !== undefined && value !== null && String(value).trim().length > 0
  );
}

function resolvePythonCommand(options: {
  envVarName: string;
  configuredSetting?: string;
  absoluteCandidates: string[];
  fallbackCommand: string;
}): { command: string; source: string } {
  const configuredEnv = process.env[options.envVarName];
  const configured = configuredEnv?.trim().length
    ? configuredEnv.trim()
    : options.configuredSetting?.trim().length
      ? options.configuredSetting.trim()
      : '';

  if (configured) {
    if (configured.includes('/') && !fs.existsSync(configured)) {
      return {
        command: options.fallbackCommand,
        source: `${options.envVarName || 'configured path'} was set but missing (${configured}); using ${options.fallbackCommand}`,
      };
    }
    return {
      command: configured,
      source:
        configured === configuredEnv?.trim()
          ? `env:${options.envVarName}`
          : 'settings:ttsSettings.omniVoice.pythonPath',
    };
  }

  for (const candidate of options.absoluteCandidates) {
    if (fs.existsSync(candidate)) {
      return { command: candidate, source: `auto:${candidate}` };
    }
  }

  return {
    command: options.fallbackCommand,
    source: `fallback:${options.fallbackCommand}`,
  };
}

async function hasRequiredOmniVoiceModules(
  pythonCommand: string,
): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = spawn(
      pythonCommand,
      [
        '-c',
        'import importlib.util,sys;mods=("torch","torchaudio","omnivoice");sys.exit(0 if all(importlib.util.find_spec(m) is not None for m in mods) else 1)',
      ],
      {
        stdio: 'ignore',
        env: {
          ...process.env,
          PYTORCH_ENABLE_MPS_FALLBACK: '0',
        },
      },
    );

    probe.on('error', () => resolve(false));
    probe.on('close', (code) => resolve(code === 0));
  });
}

async function selectOmniVoicePythonCommand(options: {
  envVarName: string;
  configuredSetting?: string;
  absoluteCandidates: string[];
  fallbackCommand: string;
}): Promise<{ command: string; source: string }> {
  const preferred = resolvePythonCommand(options);

  if (await hasRequiredOmniVoiceModules(preferred.command)) {
    return preferred;
  }

  for (const candidate of options.absoluteCandidates) {
    if (!fs.existsSync(candidate)) continue;
    if (candidate === preferred.command) continue;

    if (await hasRequiredOmniVoiceModules(candidate)) {
      return {
        command: candidate,
        source: `auto-modules:${candidate}`,
      };
    }
  }

  if (
    preferred.command !== options.fallbackCommand &&
    (await hasRequiredOmniVoiceModules(options.fallbackCommand))
  ) {
    return {
      command: options.fallbackCommand,
      source: `fallback-modules:${options.fallbackCommand}`,
    };
  }

  return preferred;
}


function resolveDType(value: unknown): OmniVoiceDType {
  return value === 'float32' || value === 'bfloat16' || value === 'float16'
    ? value
    : 'float16';
}

function resolveDeviceMap(value: unknown): OmniVoiceDeviceMap {
  if (value === 'cpu' || value === 'auto' || value === 'mps') {
    return value;
  }

  return 'mps';
}

function formatMs(value: unknown): string {
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(1) : 'n/a';
}

function roundTo(value: number | null, digits: number = 3): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function toBoolean(value: unknown, fallback: boolean): boolean {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

function dbToLinear(db: number): number {
  return Math.pow(10, db / 20);
}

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

function buildAggressiveEdgeTrimFilter(): string {
  const threshold = `${OMNIVOICE_RIGHT_CLICK_TRIM_THRESHOLD_DB}dB`;
  const startDuration =
    OMNIVOICE_RIGHT_CLICK_TRIM_START_DURATION_SEC.toFixed(3);
  const keepSilence = OMNIVOICE_RIGHT_CLICK_TRIM_KEEP_SILENCE_SEC.toFixed(3);

  const pass = `silenceremove=start_periods=1:start_duration=${startDuration}:start_threshold=${threshold}:start_silence=${keepSilence}`;
  // Beginning-only aggressive trim (do NOT trim tail/end).
  return pass;
}

async function applyAggressiveEdgeTrimWav(
  inputPath: string,
  outputPath: string,
): Promise<void> {
  const ffmpegBinary = await resolveFfmpegBinary();
  const filter = buildAggressiveEdgeTrimFilter();

  await execFileAsync(
    ffmpegBinary,
    ['-y', '-i', inputPath, '-af', filter, '-c:a', 'pcm_s16le', outputPath],
    { maxBuffer: OMNIVOICE_FFMPEG_MAX_BUFFER_BYTES },
  );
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
    // PCM integer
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
    // IEEE float
    if (bitsPerSample === 32) {
      return view.getFloat32(byteOffset, true);
    }
    if (bitsPerSample === 64) {
      return view.getFloat64(byteOffset, true);
    }
  }

  return null;
}

function detectEdgeSilenceFromWav(
  buffer: Buffer,
  thresholdLinear: number,
): EdgeSilenceDetection | null {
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

  let firstNonSilent = -1;
  for (let i = 0; i < meta.sampleCount; i += 1) {
    if (getFrameAmplitude(i) > thresholdLinear) {
      firstNonSilent = i;
      break;
    }
  }

  let lastNonSilent = -1;
  for (let i = meta.sampleCount - 1; i >= 0; i -= 1) {
    if (getFrameAmplitude(i) > thresholdLinear) {
      lastNonSilent = i;
      break;
    }
  }

  const durationSec = meta.sampleCount / meta.sampleRate;
  if (firstNonSilent < 0 || lastNonSilent < 0) {
    return {
      durationSec,
      leadingSilenceSec: durationSec,
      trailingSilenceSec: 0,
    };
  }

  const leadingSilenceSec = firstNonSilent / meta.sampleRate;
  const trailingFrames = Math.max(0, meta.sampleCount - 1 - lastNonSilent);
  const trailingSilenceSec = trailingFrames / meta.sampleRate;

  return {
    durationSec,
    leadingSilenceSec,
    trailingSilenceSec,
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isWordLikeChar(value: string | undefined): boolean {
  return typeof value === 'string' && WORD_CHAR_TEST_REGEX.test(value);
}

function isSingleQuoteChar(value: string | undefined): boolean {
  return value === "'" || value === '’';
}

function prepareWordReplacements(entries: unknown): PreparedWordReplacement[] {
  if (!Array.isArray(entries)) return [];

  const prepared: PreparedWordReplacement[] = [];

  for (const rawEntry of entries) {
    if (!rawEntry || typeof rawEntry !== 'object') continue;

    const entry = rawEntry as Record<string, unknown>;
    const word = typeof entry.word === 'string' ? entry.word : '';
    const replacement =
      typeof entry.replacement === 'string' ? entry.replacement : '';

    if (!word.trim() || !replacement.trim()) continue;

    const escapedWord = escapeRegExp(word);
    const firstChar = word.charAt(0);
    const lastChar = word.charAt(word.length - 1);
    const requiresLeftBoundary = isWordLikeChar(firstChar);
    const requiresRightBoundary = isWordLikeChar(lastChar);

    const leftBoundary = requiresLeftBoundary
      ? `(^|[^${WORD_CHAR_CLASS}])`
      : '()';
    const rightBoundary = requiresRightBoundary
      ? `(?=$|[^${WORD_CHAR_CLASS}])`
      : '';

    prepared.push({
      word,
      replacement,
      pattern: new RegExp(
        `${leftBoundary}(${escapedWord})${rightBoundary}`,
        'g',
      ),
      preserveAsSingleToken: word.trim() === replacement.trim(),
    });
  }

  return prepared;
}

function applyWordReplacements(
  text: string,
  replacements: PreparedWordReplacement[],
): { text: string; substitutions: number } {
  let updated = text;
  let substitutions = 0;

  for (const replacement of replacements) {
    updated = updated.replace(
      replacement.pattern,
      (
        _match,
        prefix: string,
        matchedToken: string,
        offset: number,
        sourceText: string,
      ) => {
        substitutions += 1;

        const tokenStart = offset + prefix.length;
        const tokenEnd = tokenStart + matchedToken.length;
        const prevChar =
          tokenStart > 0 ? sourceText[tokenStart - 1] : undefined;
        const nextChar =
          tokenEnd < sourceText.length ? sourceText[tokenEnd] : undefined;

        const tokenStartsWithWord = isWordLikeChar(matchedToken.charAt(0));
        const tokenEndsWithWord = isWordLikeChar(
          matchedToken.charAt(matchedToken.length - 1),
        );
        const replacementStartsWithWord = isWordLikeChar(
          replacement.replacement.charAt(0),
        );
        const replacementEndsWithWord = isWordLikeChar(
          replacement.replacement.charAt(replacement.replacement.length - 1),
        );

        let replacementText = replacement.replacement;

        if (
          !tokenStartsWithWord &&
          replacementStartsWithWord &&
          isWordLikeChar(prevChar) &&
          !/^\s/.test(replacementText)
        ) {
          replacementText = ` ${replacementText}`;
        }

        if (
          !tokenEndsWithWord &&
          replacementEndsWithWord &&
          isWordLikeChar(nextChar) &&
          !/\s$/.test(replacementText)
        ) {
          replacementText = `${replacementText} `;
        }

        return `${prefix}${replacementText}`;
      },
    );
  }

  return { text: updated, substitutions };
}

type NoSplitReplacementProtection = {
  protectedText: string;
  placeholderMap: Map<string, string>;
  protectedEntryCount: number;
  protectedMatchCount: number;
};

function protectIdentityReplacementsFromOmniSplitting(
  text: string,
  replacements: PreparedWordReplacement[],
): NoSplitReplacementProtection {
  const entriesToProtect = replacements.filter(
    (entry) => entry.preserveAsSingleToken,
  );

  if (entriesToProtect.length === 0) {
    return {
      protectedText: text,
      placeholderMap: new Map<string, string>(),
      protectedEntryCount: 0,
      protectedMatchCount: 0,
    };
  }

  let protectedText = text;
  let protectedMatchCount = 0;
  let placeholderIndex = 0;
  const placeholderMap = new Map<string, string>();

  for (const entry of entriesToProtect) {
    protectedText = protectedText.replace(
      entry.pattern,
      (_match, prefix: string) => {
        const placeholder = `⟦${placeholderIndex}⟧`;
        placeholderIndex += 1;
        placeholderMap.set(placeholder, entry.replacement);
        protectedMatchCount += 1;
        return `${prefix}${placeholder}`;
      },
    );
  }

  return {
    protectedText,
    placeholderMap,
    protectedEntryCount: entriesToProtect.length,
    protectedMatchCount,
  };
}

function restoreIdentityReplacementTokens(
  text: string,
  placeholderMap: Map<string, string>,
): string {
  if (placeholderMap.size === 0) return text;

  let restored = text;
  for (const [placeholder, replacement] of placeholderMap.entries()) {
    restored = restored.split(placeholder).join(replacement);
  }

  return restored;
}

async function loadWordReplacementsFromApi(
  request: NextRequest,
): Promise<PreparedWordReplacement[]> {
  try {
    const replacementsUrl = new URL('/api/tts-word-replacements', request.url);
    const response = await fetch(replacementsUrl.toString(), {
      method: 'GET',
      cache: 'no-store',
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      console.warn(
        `[OmniVoice] Failed to load TTS replacements: ${response.status} ${errorText}`,
      );
      return [];
    }

    const payload = (await response.json().catch(() => null)) as {
      entries?: unknown;
    } | null;
    return prepareWordReplacements(payload?.entries);
  } catch (error) {
    console.warn('[OmniVoice] Failed to fetch TTS replacements:', error);
    return [];
  }
}

// Strip quote-like chars/backticks, standalone single quotes,
// hash signs, angle brackets, arrows, square-bracket chars,
// and parenthesis chars before synthesis.
const OMNIVOICE_QUOTE_CHAR_REGEX = /[`"“”„‟«»＂]/g;
const OMNIVOICE_HASH_CHAR_REGEX = /#/g;
const OMNIVOICE_ANGLE_BRACKET_CHAR_REGEX = /[<>]/g;
const OMNIVOICE_ARROW_CHAR_REGEX = /→/g;
const OMNIVOICE_SQUARE_BRACKET_CHAR_REGEX = /[\[\]［］]/g;
const OMNIVOICE_PARENTHESIS_CHAR_REGEX = /[()（）]/g;
const OMNIVOICE_EXCLAMATION_CHAR_REGEX = /[!！]/g;

function replaceOmniVoiceExclamationChars(text: string): {
  normalizedText: string;
  replacedExclamationCount: number;
} {
  const matches = text.match(OMNIVOICE_EXCLAMATION_CHAR_REGEX);
  const replacedExclamationCount = matches ? matches.length : 0;

  return {
    normalizedText: text.replace(OMNIVOICE_EXCLAMATION_CHAR_REGEX, '.'),
    replacedExclamationCount,
  };
}

function stripOmniVoiceQuoteChars(text: string): {
  sanitizedText: string;
  removedQuoteCount: number;
} {
  const matches = text.match(OMNIVOICE_QUOTE_CHAR_REGEX);
  const removedQuoteCount = matches ? matches.length : 0;

  const sanitizedText = text
    .replace(OMNIVOICE_QUOTE_CHAR_REGEX, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  return { sanitizedText, removedQuoteCount };
}

function stripOmniVoiceStandaloneSingleQuoteChars(text: string): {
  sanitizedText: string;
  removedStandaloneSingleQuoteCount: number;
} {
  let removedStandaloneSingleQuoteCount = 0;
  let rewritten = '';

  for (let index = 0; index < text.length; index += 1) {
    const currentChar = text.charAt(index);

    if (!isSingleQuoteChar(currentChar)) {
      rewritten += currentChar;
      continue;
    }

    const prevChar = index > 0 ? text.charAt(index - 1) : undefined;
    const nextChar =
      index + 1 < text.length ? text.charAt(index + 1) : undefined;
    const shouldPreserve = isWordLikeChar(prevChar) && isWordLikeChar(nextChar);

    if (shouldPreserve) {
      rewritten += currentChar;
    } else {
      removedStandaloneSingleQuoteCount += 1;
    }
  }

  const sanitizedText = rewritten.replace(/\s{2,}/g, ' ').trim();

  return { sanitizedText, removedStandaloneSingleQuoteCount };
}

function stripOmniVoiceHashChars(text: string): {
  sanitizedText: string;
  removedHashCount: number;
} {
  const matches = text.match(OMNIVOICE_HASH_CHAR_REGEX);
  const removedHashCount = matches ? matches.length : 0;

  const sanitizedText = text
    .replace(OMNIVOICE_HASH_CHAR_REGEX, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  return { sanitizedText, removedHashCount };
}

function stripOmniVoiceAngleBracketChars(text: string): {
  sanitizedText: string;
  removedAngleBracketCount: number;
} {
  const matches = text.match(OMNIVOICE_ANGLE_BRACKET_CHAR_REGEX);
  const removedAngleBracketCount = matches ? matches.length : 0;

  const sanitizedText = text
    .replace(OMNIVOICE_ANGLE_BRACKET_CHAR_REGEX, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  return { sanitizedText, removedAngleBracketCount };
}

function stripOmniVoiceArrowChars(text: string): {
  sanitizedText: string;
  removedArrowCount: number;
} {
  const matches = text.match(OMNIVOICE_ARROW_CHAR_REGEX);
  const removedArrowCount = matches ? matches.length : 0;

  const sanitizedText = text
    .replace(OMNIVOICE_ARROW_CHAR_REGEX, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  return { sanitizedText, removedArrowCount };
}

function stripOmniVoiceSquareBracketChars(text: string): {
  sanitizedText: string;
  removedSquareBracketCount: number;
} {
  const matches = text.match(OMNIVOICE_SQUARE_BRACKET_CHAR_REGEX);
  const removedSquareBracketCount = matches ? matches.length : 0;

  const sanitizedText = text
    .replace(OMNIVOICE_SQUARE_BRACKET_CHAR_REGEX, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  return { sanitizedText, removedSquareBracketCount };
}

function stripOmniVoiceParenthesisChars(text: string): {
  sanitizedText: string;
  removedParenthesisCount: number;
} {
  const matches = text.match(OMNIVOICE_PARENTHESIS_CHAR_REGEX);
  const removedParenthesisCount = matches ? matches.length : 0;

  const sanitizedText = text
    .replace(OMNIVOICE_PARENTHESIS_CHAR_REGEX, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  return { sanitizedText, removedParenthesisCount };
}

function splitHyphenSeparatedWordsInPlainSegment(segment: string): {
  text: string;
  hyphenSplitCount: number;
} {
  let hyphenSplitCount = 0;

  // Replace hyphen joins only when both sides look like words.
  // Example: background-size -> background size
  const text = segment.replace(
    /([A-Za-z][A-Za-z0-9]*)-(?=[A-Za-z][A-Za-z0-9]*)/g,
    (_match, leftWord: string) => {
      hyphenSplitCount += 1;
      return `${leftWord} `;
    },
  );

  return { text, hyphenSplitCount };
}

function normalizeHyphenSeparatedWordsForOmniVoice(text: string): {
  normalizedText: string;
  hyphenSplitCount: number;
} {
  const bracketTagRegex = /\[[^\]\r\n]*\]/g;
  let normalizedText = '';
  let hyphenSplitCount = 0;
  let lastIndex = 0;

  for (const match of text.matchAll(bracketTagRegex)) {
    const index = match.index ?? 0;
    const before = text.slice(lastIndex, index);
    const converted = splitHyphenSeparatedWordsInPlainSegment(before);
    normalizedText += converted.text;
    hyphenSplitCount += converted.hyphenSplitCount;
    normalizedText += match[0];
    lastIndex = index + match[0].length;
  }

  const tail = splitHyphenSeparatedWordsInPlainSegment(text.slice(lastIndex));
  normalizedText += tail.text;
  hyphenSplitCount += tail.hyphenSplitCount;

  return { normalizedText, hyphenSplitCount };
}

function splitParenthesisJoinedWordsInPlainSegment(segment: string): {
  text: string;
  parenthesisSplitCount: number;
} {
  let parenthesisSplitCount = 0;

  // Insert a space when a word-like token is directly followed by
  // an opening parenthesis containing a word-like token, signed token
  // (like -50%), or an empty call ().
  // Also handles quoted args like ById("form") -> ById ("form").
  // Example: console.log(age) -> console.log (age)
  let text = segment.replace(
    /([A-Za-z0-9_.])([（(])(?=(?:[`"'“”„‟«»＂]\s*)?(?:[A-Za-z0-9_]|[+-])|[）)])/g,
    (_match, leftChar: string, openParen: string) => {
      parenthesisSplitCount += 1;
      return `${leftChar} ${openParen}`;
    },
  );

  // Safety: insert a space when a closing parenthesis is directly followed
  // by a word-like token so a(b)c normalizes to a (b) c before stripping.
  text = text.replace(/([）)])(?=[A-Za-z0-9_])/g, (match: string) => {
    parenthesisSplitCount += 1;
    return `${match} `;
  });

  return { text, parenthesisSplitCount };
}

function normalizeParenthesisJoinedWordsForOmniVoice(text: string): {
  normalizedText: string;
  parenthesisSplitCount: number;
} {
  const bracketTagRegex = /\[[^\]\r\n]*\]/g;
  let normalizedText = '';
  let parenthesisSplitCount = 0;
  let lastIndex = 0;

  for (const match of text.matchAll(bracketTagRegex)) {
    const index = match.index ?? 0;
    const before = text.slice(lastIndex, index);
    const converted = splitParenthesisJoinedWordsInPlainSegment(before);
    normalizedText += converted.text;
    parenthesisSplitCount += converted.parenthesisSplitCount;
    normalizedText += match[0];
    lastIndex = index + match[0].length;
  }

  const tail = splitParenthesisJoinedWordsInPlainSegment(text.slice(lastIndex));
  normalizedText += tail.text;
  parenthesisSplitCount += tail.parenthesisSplitCount;

  return { normalizedText, parenthesisSplitCount };
}

function splitSquareBracketJoinedWordsInPlainSegment(segment: string): {
  text: string;
  squareBracketSplitCount: number;
} {
  let squareBracketSplitCount = 0;

  // Insert a space when a word-like token is directly followed by
  // an opening bracket containing a word-like token, signed token
  // (like -50), or an empty bracket pair [].
  // Example: arr[index] -> arr [index], items[] -> items []
  let text = segment.replace(
    /([A-Za-z0-9_.])([［\[])(?=(?:[`"'“”„‟«»＂]\s*)?(?:[A-Za-z0-9_]|[+-])|[］\]])/g,
    (_match, leftChar: string, openBracket: string) => {
      squareBracketSplitCount += 1;
      return `${leftChar} ${openBracket}`;
    },
  );

  // Safety: insert a space when a closing bracket is directly followed
  // by a word-like token so a[b]c normalizes to a [b] c before stripping.
  text = text.replace(/([］\]])(?=[A-Za-z0-9_])/g, (match: string) => {
    squareBracketSplitCount += 1;
    return `${match} `;
  });

  return { text, squareBracketSplitCount };
}

function normalizeSquareBracketJoinedWordsForOmniVoice(text: string): {
  normalizedText: string;
  squareBracketSplitCount: number;
} {
  const { text: normalizedText, squareBracketSplitCount } =
    splitSquareBracketJoinedWordsInPlainSegment(text);

  return { normalizedText, squareBracketSplitCount };
}

function splitNumberPercentInPlainSegment(segment: string): {
  text: string;
  percentSignsSpaced: number;
} {
  let percentSignsSpaced = 0;

  // Add a spoken pause boundary before % when attached to numeric values.
  // Example: -50% -> -50 %
  const text = segment.replace(/(\d)%/g, (_match, numberPart: string) => {
    percentSignsSpaced += 1;
    return `${numberPart} %`;
  });

  return { text, percentSignsSpaced };
}

function normalizePercentSignsForOmniVoice(text: string): {
  normalizedText: string;
  percentSignsSpaced: number;
} {
  const bracketTagRegex = /\[[^\]\r\n]*\]/g;
  let normalizedText = '';
  let percentSignsSpaced = 0;
  let lastIndex = 0;

  for (const match of text.matchAll(bracketTagRegex)) {
    const index = match.index ?? 0;
    const before = text.slice(lastIndex, index);
    const converted = splitNumberPercentInPlainSegment(before);
    normalizedText += converted.text;
    percentSignsSpaced += converted.percentSignsSpaced;
    normalizedText += match[0];
    lastIndex = index + match[0].length;
  }

  const tail = splitNumberPercentInPlainSegment(text.slice(lastIndex));
  normalizedText += tail.text;
  percentSignsSpaced += tail.percentSignsSpaced;

  return { normalizedText, percentSignsSpaced };
}

function splitCamelCaseInPlainSegment(segment: string): {
  text: string;
  splitWordCount: number;
} {
  let splitWordCount = 0;

  const text = segment.replace(/\b[A-Za-z][A-Za-z0-9]*\b/g, (word) => {
    const withSpaces = word
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .replace(/([a-z\d])([A-Z])/g, '$1 $2');

    if (withSpaces !== word) {
      splitWordCount += 1;
    }

    return withSpaces;
  });

  return { text, splitWordCount };
}

function splitCamelCaseForOmniVoice(text: string): {
  normalizedText: string;
  splitWordCount: number;
} {
  const bracketTagRegex = /\[[^\]\r\n]*\]/g;
  let normalizedText = '';
  let splitWordCount = 0;
  let lastIndex = 0;

  for (const match of text.matchAll(bracketTagRegex)) {
    const index = match.index ?? 0;
    const before = text.slice(lastIndex, index);
    const converted = splitCamelCaseInPlainSegment(before);
    normalizedText += converted.text;
    splitWordCount += converted.splitWordCount;
    normalizedText += match[0];
    lastIndex = index + match[0].length;
  }

  const tail = splitCamelCaseInPlainSegment(text.slice(lastIndex));
  normalizedText += tail.text;
  splitWordCount += tail.splitWordCount;

  return { normalizedText, splitWordCount };
}

function moveDotBeforeFollowingWordInPlainSegment(segment: string): {
  text: string;
  movedDotCount: number;
} {
  let movedDotCount = 0;

  const text = segment.replace(
    /([A-Za-z0-9_])\.(?=[A-Za-z_])/g,
    (_match, prevChar: string) => {
      movedDotCount += 1;
      return `${prevChar} .`;
    },
  );

  return { text, movedDotCount };
}

function normalizeDotSeparatedWordsForOmniVoice(text: string): {
  normalizedText: string;
  movedDotCount: number;
} {
  const bracketTagRegex = /\[[^\]\r\n]*\]/g;
  let normalizedText = '';
  let movedDotCount = 0;
  let lastIndex = 0;

  for (const match of text.matchAll(bracketTagRegex)) {
    const index = match.index ?? 0;
    const before = text.slice(lastIndex, index);
    const converted = moveDotBeforeFollowingWordInPlainSegment(before);
    normalizedText += converted.text;
    movedDotCount += converted.movedDotCount;
    normalizedText += match[0];
    lastIndex = index + match[0].length;
  }

  const tail = moveDotBeforeFollowingWordInPlainSegment(text.slice(lastIndex));
  normalizedText += tail.text;
  movedDotCount += tail.movedDotCount;

  return { normalizedText, movedDotCount };
}

/**
 * Convert numeric sequences in Arabic text to spoken Arabic words.
 * Only activates for language code 'arb' (the app's Arabic key).
 *
 * Examples:
 *   "في عام 2025" -> "في عام ألفان و خمسة و عشرون"
 *   "السعر 1500"  -> "السعر ألف و خمسمائة"
 *
 * The regex matches integers (including Eastern Arabic numerals ٠-٩)
 * and decimal numbers.  Very large numbers (> 10^12) are left as-is
 * to avoid pathological output.
 */
const ARABIC_NUMBER_TO_WORDS_LOCALE = 'arb';
const TOWORDS_LOCALE_CODE = 'ar-SA';
const arabicToWords = new ToWords({ localeCode: TOWORDS_LOCALE_CODE });
const ARABIC_DECIMAL_SEPARATOR = /[.٫]/;
const ARABIC_DIGITS_TO_WESTERN: Record<string, string> = {
  '٠': '0',
  '١': '1',
  '٢': '2',
  '٣': '3',
  '٤': '4',
  '٥': '5',
  '٦': '6',
  '٧': '7',
  '٨': '8',
  '٩': '9',
};

function normalizeArabicNumbersToWordsInPlainSegment(segment: string): {
  text: string;
  numbersConverted: number;
} {
  let numbersConverted = 0;

  // Matches numeric sequences not preceded by another digit.
  // The callback then decides whether to convert based on context:
  //   - Standalone number (whitespace/punctuation before) → always convert
  //   - After a letter + ≤3 digits (e.g. HTML5, CSS3, Node16) → convert
  //   - After a letter + >3 digits (e.g. ES2025, في2025) → skip
  const numberPattern = /(?<!\d)([0-9٠-٩]+(?:[.٫][0-9٠-٩]+)?)(?!\d)/g;

  const text = segment.replace(
    numberPattern,
    (match, _group, offset: number) => {
      // Context check: if preceded by a letter, only convert short numbers
      // (≤3 digits, e.g. HTML5, CSS3, Node16).  Long numbers after letters
      // like ES2025 or في2025 are left untouched.
      const charBefore = offset > 0 ? segment.charCodeAt(offset - 1) : 0;
      const isLetterBefore =
        (charBefore >= 0x41 && charBefore <= 0x5a) || // A-Z
        (charBefore >= 0x61 && charBefore <= 0x7a) || // a-z
        charBefore >= 0x0600; // Arabic/RTL range
      const onlyDigits = match.replace(/[^0-9٠-٩]/g, '');
      if (isLetterBefore && onlyDigits.length > 3) {
        return match;
      }
      // Prefix a space when converting digits glued to a letter
      // (e.g. HTML5 → HTML خمسة, not HTMLخمسة)
      const spacePrefix = isLetterBefore ? ' ' : '';

      // Normalize Eastern Arabic digits to western digits
      let normalized = match;
      for (const [eastern, western] of Object.entries(
        ARABIC_DIGITS_TO_WESTERN,
      )) {
        normalized = normalized.replaceAll(eastern, western);
      }

      // Split integer and decimal parts
      const decimalSepIdx = normalized.search(ARABIC_DECIMAL_SEPARATOR);
      if (decimalSepIdx !== -1) {
        // Decimal numbers: read digit-by-digit after the separator
        const intPart = normalized.slice(0, decimalSepIdx);
        const decPart = normalized.slice(decimalSepIdx + 1);
        const intNum = parseInt(intPart, 10);

        // Skip extremely large numbers
        if (!Number.isFinite(intNum) || intNum > 1_000_000_000_000) {
          return match;
        }

        try {
          const intWords = arabicToWords.convert(intNum);
          const decWords = decPart
            .split('')
            .map((d) => arabicToWords.convert(parseInt(d, 10)))
            .join(' ');
          numbersConverted += 1;
          return `${spacePrefix}${intWords} فاصل ${decWords}`;
        } catch {
          return match;
        }
      }

      // Integer-only path
      const num = parseInt(normalized, 10);
      if (!Number.isFinite(num) || num > 1_000_000_000_000) {
        return match;
      }

      try {
        const words = arabicToWords.convert(num);
        numbersConverted += 1;
        return `${spacePrefix}${words}`;
      } catch {
        return match;
      }
    },
  );

  return { text, numbersConverted };
}

/**
 * Top-level wrapper that converts Arabic numbers to words while
 * preserving [bracket-tag] tokens (e.g. [laughter]).
 */
function convertArabicNumbersToWords(text: string): {
  normalizedText: string;
  arabicNumbersConverted: number;
} {
  // Match BOTH ASCII [brackets] AND Unicode ⟦ ⟧ placeholders
  // ⟦ = U+27E6, ⟧ = U+27E7 (used by protectIdentityReplacementsFromOmniSplitting)
  const bracketTagRegex = /[\u005B\u27E6][^\u005D\u27E7\r\n]*[\u005D\u27E7]/gu;
  let normalizedText = '';
  let arabicNumbersConverted = 0;
  let lastIndex = 0;

  for (const match of text.matchAll(bracketTagRegex)) {
    const index = match.index ?? 0;
    const before = text.slice(lastIndex, index);
    const converted = normalizeArabicNumbersToWordsInPlainSegment(before);
    normalizedText += converted.text;
    arabicNumbersConverted += converted.numbersConverted;
    normalizedText += match[0];
    lastIndex = index + match[0].length;
  }

  const tail = normalizeArabicNumbersToWordsInPlainSegment(
    text.slice(lastIndex),
  );
  normalizedText += tail.text;
  arabicNumbersConverted += tail.numbersConverted;

  return { normalizedText, arabicNumbersConverted };
}

const englishSplitterDir = path.join(process.cwd(), 'omnivoice-lora-local');
const englishSplitterPath = path.join(englishSplitterDir, 'english_sentence_chunks.py');

function getWorkerScriptVersion(scriptPath: string): string {
  try {
    const stat = fs.statSync(scriptPath);
    return `${OMNIVOICE_WORKER_PROTOCOL_VERSION}:${stat.mtimeMs}:${fs.statSync(englishSplitterPath).mtimeMs}`;
  } catch {
    return `${OMNIVOICE_WORKER_PROTOCOL_VERSION}:missing`;
  }
}

function buildWorkerKey(input: {
  pythonCommand: string;
  scriptPath: string;
  scriptVersion: string;
  modelId: string;
  deviceMap: OmniVoiceDeviceMap;
  dtype: OmniVoiceDType;
}): string {
  return [
    input.pythonCommand,
    input.scriptPath,
    input.scriptVersion,
    input.modelId,
    input.deviceMap,
    input.dtype,
  ].join('|');
}

function stopOmniVoiceWorker(reason: string): void {
  const worker = omniVoiceGlobal.__omniVoiceWorkerState;
  if (!worker) return;

  if (worker.idleTimer) {
    clearTimeout(worker.idleTimer);
    worker.idleTimer = undefined;
  }

  for (const [jobId, pending] of worker.pending.entries()) {
    if (pending.timer) {
      clearTimeout(pending.timer);
    }
    pending.reject(
      new Error(`OmniVoice worker stopped (${reason}) before job ${jobId}`),
    );
    worker.pending.delete(jobId);
  }

  try {
    worker.child.kill('SIGTERM');
  } catch {
    // ignore
  }

  omniVoiceGlobal.__omniVoiceWorkerState = undefined;
}

function scheduleWorkerIdleShutdown(worker: OmniVoiceWorkerState): void {
  if (worker.idleTimer) {
    clearTimeout(worker.idleTimer);
  }

  worker.idleTimer = setTimeout(() => {
    if (worker.pending.size > 0) {
      scheduleWorkerIdleShutdown(worker);
      return;
    }

    if (omniVoiceGlobal.__omniVoiceWorkerState?.key === worker.key) {
      stopOmniVoiceWorker('idle-timeout');
    }
  }, OMNIVOICE_IDLE_TIMEOUT_MS);
}

function startOmniVoiceWorker(input: {
  pythonCommand: string;
  pythonSource: string;
  scriptPath: string;
  scriptVersion: string;
  modelId: string;
  deviceMap: OmniVoiceDeviceMap;
  dtype: OmniVoiceDType;
}): OmniVoiceWorkerState {
  console.info(
    `[OmniVoice] worker=starting source=${input.pythonSource} model=${input.modelId} device=${input.deviceMap} dtype=${input.dtype}`,
  );

  const key = buildWorkerKey({
    pythonCommand: input.pythonCommand,
    scriptPath: input.scriptPath,
    scriptVersion: input.scriptVersion,
    modelId: input.modelId,
    deviceMap: input.deviceMap,
    dtype: input.dtype,
  });

  const child = spawn(
    input.pythonCommand,
    [
      input.scriptPath,
      '--model-id',
      input.modelId,
      '--device-map',
      input.deviceMap,
      '--dtype',
      input.dtype,
    ],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PYTHONPATH: [englishSplitterDir, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter),
        PYTORCH_ENABLE_MPS_FALLBACK: '0',
        // Prevent HF hub from contacting the network during from_pretrained.
        // The model weights are already cached locally; online fetch of
        // configs/tokenizer files causes a 500 when Wi-Fi is off.
        HF_HUB_OFFLINE: '1',
        TRANSFORMERS_OFFLINE: '1',
      },
    },
  );

  const worker: OmniVoiceWorkerState = {
    child,
    key,
    pythonCommand: input.pythonCommand,
    pythonSource: input.pythonSource,
    pending: new Map<string, WorkerPendingJob>(),
    stdoutBuffer: '',
    stderrBuffer: '',
    stderrTail: '',
    idleTimer: undefined,
  };

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');

  child.stdout.on('data', (chunk: string) => {
    worker.stdoutBuffer += chunk;
    const lines = worker.stdoutBuffer.split(/\r?\n/);
    worker.stdoutBuffer = lines.pop() || '';

    for (const lineRaw of lines) {
      const line = lineRaw.trim();
      if (!line) continue;

      let parsed: {
        chunk_sentence_counts?: number[];
        id?: string;
        ok?: boolean;
        error?: string;
        sample_rate?: number;
        cache_hit?: boolean;
        prompt_cache_size?: number;
        prompt_ms?: number;
        generate_ms?: number;
        reload_needed?: boolean;
      };

      try {
        parsed = JSON.parse(line) as {
          id?: string;
          ok?: boolean;
          error?: string;
          sample_rate?: number;
          cache_hit?: boolean;
          prompt_cache_size?: number;
          prompt_ms?: number;
          generate_ms?: number;
          reload_needed?: boolean;
        };
      } catch {
        continue;
      }

      if (!parsed.id) continue;
      const pending = worker.pending.get(parsed.id);
      if (!pending) continue;

      if (pending.timer) {
        clearTimeout(pending.timer);
      }
      worker.pending.delete(parsed.id);

      if (parsed.ok) {
        pending.resolve({
          chunkSentenceCounts: parsed.chunk_sentence_counts,
          sampleRate: parsed.sample_rate || 24000,
          cacheHit: Boolean(parsed.cache_hit),
          promptCacheSize: Math.max(0, Number(parsed.prompt_cache_size || 0)),
          promptMs: Math.max(0, Number(parsed.prompt_ms || 0)),
          generateMs: Math.max(0, Number(parsed.generate_ms || 0)),
        });

        // Check if worker needs to be killed and restarted
        if (parsed.reload_needed) {
          console.info(
            '[OmniVoice] Generation count reached, killing worker to unload model...',
          );
          stopOmniVoiceWorker('generation-count-reached');
        }
      } else {
        pending.reject(
          new Error(parsed.error || 'OmniVoice worker returned failure'),
        );
      }
    }
  });

  child.stderr.on('data', (chunk: string) => {
    const next = `${worker.stderrTail}${chunk}`;
    worker.stderrTail = next.slice(-4000);

    worker.stderrBuffer += chunk;
    const lines = worker.stderrBuffer.split(/\r?\n/);
    worker.stderrBuffer = lines.pop() || '';

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      console.info(`[OmniVoice][worker] ${line}`);
    }
  });

  child.on('error', (err) => {
    const current = omniVoiceGlobal.__omniVoiceWorkerState;
    if (!current || current.key !== worker.key) return;
    stopOmniVoiceWorker(`process-error: ${err.message}`);
  });

  child.on('close', (code, signal) => {
    const current = omniVoiceGlobal.__omniVoiceWorkerState;
    if (!current || current.key !== worker.key) return;
    stopOmniVoiceWorker(
      `process-exit: code=${code ?? 'null'} signal=${signal ?? 'null'}`,
    );
  });

  scheduleWorkerIdleShutdown(worker);
  omniVoiceGlobal.__omniVoiceWorkerState = worker;
  return worker;
}

function ensureOmniVoiceWorker(input: {
  pythonCommand: string;
  pythonSource: string;
  scriptPath: string;
  scriptVersion: string;
  modelId: string;
  deviceMap: OmniVoiceDeviceMap;
  dtype: OmniVoiceDType;
}): OmniVoiceWorkerState {
  const key = buildWorkerKey({
    pythonCommand: input.pythonCommand,
    scriptPath: input.scriptPath,
    scriptVersion: input.scriptVersion,
    modelId: input.modelId,
    deviceMap: input.deviceMap,
    dtype: input.dtype,
  });

  const existing = omniVoiceGlobal.__omniVoiceWorkerState;
  if (existing && existing.key === key && !existing.child.killed) {
    console.info(
      `[OmniVoice] worker=reused source=${existing.pythonSource} model=${input.modelId} device=${input.deviceMap} dtype=${input.dtype}`,
    );
    scheduleWorkerIdleShutdown(existing);
    return existing;
  }

  if (existing) {
    stopOmniVoiceWorker('config-changed');
  }

  return startOmniVoiceWorker(input);
}

async function runOmniVoiceWorkerJob(input: {
  worker: OmniVoiceWorkerState;
  sentences?: string[];
  text: string;
  outputPath: string;
  referenceAudioPath: string;
  referenceText?: string;
  language?: string;
  numStep: number;
  speed: number;
}): Promise<WorkerJobResult> {
  const jobId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

  const payload = {
    id: jobId,
    text: input.text,
    output_path: input.outputPath,
    sentences: input.sentences,
    reference_audio: input.referenceAudioPath,
    reference_text: input.referenceText || '',
    language: input.language || '',
    num_step: input.numStep,
    speed: input.speed,
  };

  const worker = input.worker;
  scheduleWorkerIdleShutdown(worker);

  return new Promise<WorkerJobResult>((resolve, reject) => {
    const timer =
      OMNIVOICE_JOB_TIMEOUT_MS > 0
        ? setTimeout(() => {
            worker.pending.delete(jobId);
            reject(
              new Error(
                `OmniVoice worker timed out after ${Math.round(OMNIVOICE_JOB_TIMEOUT_MS / 1000)}s`,
              ),
            );
          }, OMNIVOICE_JOB_TIMEOUT_MS)
        : undefined;

    worker.pending.set(jobId, {
      resolve: (value) => {
        resolve(value);
      },
      reject,
      timer,
    });

    try {
      worker.child.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch (error) {
      if (timer) {
        clearTimeout(timer);
      }
      worker.pending.delete(jobId);
      reject(
        new Error(
          `Failed to dispatch OmniVoice worker job: ${
            error instanceof Error ? error.message : 'unknown error'
          }`,
        ),
      );
    }
  });
}

function prepareNarrationText(rawText: string, replacements: PreparedWordReplacement[], configuredLanguageForNorm: string) {
  const {
    text: textWithReplacements,
    substitutions: replacementSubstitutions,
  } = applyWordReplacements(rawText, replacements);

  const noSplitProtection = protectIdentityReplacementsFromOmniSplitting(
    textWithReplacements,
    replacements,
  );

  // Arabic number-to-words: only activates for language 'arb'
  const { normalizedText: textWithArabicNumbers, arabicNumbersConverted } =
    configuredLanguageForNorm === 'arb'
      ? convertArabicNumbersToWords(noSplitProtection.protectedText)
      : {
          normalizedText: noSplitProtection.protectedText,
          arabicNumbersConverted: 0,
        };

  const { normalizedText: textWithHyphenWordsSplit, hyphenSplitCount } =
    normalizeHyphenSeparatedWordsForOmniVoice(textWithArabicNumbers);

  const {
    normalizedText: textWithParenthesisWordsSplit,
    parenthesisSplitCount,
  } = normalizeParenthesisJoinedWordsForOmniVoice(textWithHyphenWordsSplit);

  const {
    normalizedText: textWithSquareBracketWordsSplit,
    squareBracketSplitCount,
  } = normalizeSquareBracketJoinedWordsForOmniVoice(
    textWithParenthesisWordsSplit,
  );

  const { normalizedText: textWithPercentSignsSpaced, percentSignsSpaced } =
    normalizePercentSignsForOmniVoice(textWithSquareBracketWordsSplit);

  const { normalizedText: textWithCamelCaseSplit, splitWordCount } =
    splitCamelCaseForOmniVoice(textWithPercentSignsSpaced);

  const { normalizedText: textWithDotSeparatedWords, movedDotCount } =
    normalizeDotSeparatedWordsForOmniVoice(textWithCamelCaseSplit);

  const textWithProtectedWordsRestored = restoreIdentityReplacementTokens(
    textWithDotSeparatedWords,
    noSplitProtection.placeholderMap,
  );

  const {
    normalizedText: textWithPeriods,
    replacedExclamationCount,
  } = replaceOmniVoiceExclamationChars(textWithProtectedWordsRestored);

  const { sanitizedText: textWithoutQuotes, removedQuoteCount } =
    stripOmniVoiceQuoteChars(textWithPeriods);

  const {
    sanitizedText: textWithoutStandaloneSingleQuotes,
    removedStandaloneSingleQuoteCount,
  } = stripOmniVoiceStandaloneSingleQuoteChars(textWithoutQuotes);

  const { sanitizedText: textWithoutHashes, removedHashCount } =
    stripOmniVoiceHashChars(textWithoutStandaloneSingleQuotes);

  const {
    sanitizedText: textWithoutAngleBrackets,
    removedAngleBracketCount,
  } = stripOmniVoiceAngleBracketChars(textWithoutHashes);

  const { sanitizedText: textWithoutArrows, removedArrowCount } =
    stripOmniVoiceArrowChars(textWithoutAngleBrackets);

  const {
    sanitizedText: textWithoutSquareBrackets,
    removedSquareBracketCount,
  } = stripOmniVoiceSquareBracketChars(textWithoutArrows);

  const { sanitizedText: preparedText, removedParenthesisCount } =
    stripOmniVoiceParenthesisChars(textWithoutSquareBrackets);
  return {
    preparedText, replacementSubstitutions, noSplitProtection,
    arabicNumbersConverted, hyphenSplitCount, parenthesisSplitCount,
    squareBracketSplitCount, percentSignsSpaced, splitWordCount,
    movedDotCount, replacedExclamationCount, removedQuoteCount,
    removedStandaloneSingleQuoteCount, removedHashCount, removedAngleBracketCount,
    removedArrowCount, removedSquareBracketCount, removedParenthesisCount,
  };
}

export async function POST(request: NextRequest) {
  let outputPath = '';
  const requestStartedAt = Date.now();

  try {
    const body = (await request.json()) as RequestBody;
    const rawText = typeof body.text === 'string' ? body.text.trim() : '';
    const aggressiveEdgeTrim = toBoolean(body.aggressiveEdgeTrim, false);

    const hasSceneId = hasIdValue(body.sceneId);
    const hasVideoId = hasIdValue(body.videoId);

    if (!rawText || (!hasSceneId && !hasVideoId)) {
      return NextResponse.json(
        { error: 'Text and (sceneId or videoId) are required' },
        { status: 400 },
      );
    }

    const replacements = await loadWordReplacementsFromApi(request);
    const configuredLanguageForNorm =
      typeof body.ttsSettings?.omniVoice?.language === 'string'
        ? body.ttsSettings.omniVoice.language.trim()
        : '';
    const prepare = (sentence: string) => prepareNarrationText(sentence, replacements, configuredLanguageForNorm);
    const omniVoice = body.ttsSettings?.omniVoice || {};

    const modelId = (omniVoice.modelId || 'k2-fsa/OmniVoice').trim();
    const configuredDeviceMap = resolveDeviceMap(omniVoice.deviceMap);
    const configuredDType = resolveDType(omniVoice.dtype);
    const configuredNumStep = Math.max(
      8,
      Math.min(64, toPositiveInt(omniVoice.numStep, 32)),
    );
    const configuredSpeed = Math.max(
      0.5,
      Math.min(2.0, toFiniteNumber(omniVoice.speed, 1.0)),
    );
    const hasConfiguredDeviceMap =
      omniVoice.deviceMap === 'cpu' ||
      omniVoice.deviceMap === 'auto' ||
      omniVoice.deviceMap === 'mps';
    const hasConfiguredDType =
      omniVoice.dtype === 'float16' ||
      omniVoice.dtype === 'float32' ||
      omniVoice.dtype === 'bfloat16';
    const hasConfiguredNumStep = Number.isFinite(Number(omniVoice.numStep));
    const hasConfiguredSpeed = Number.isFinite(Number(omniVoice.speed));
    const configuredReferenceText =
      typeof omniVoice.referenceText === 'string'
        ? omniVoice.referenceText.trim()
        : '';
    const configuredLanguage =
      typeof omniVoice.language === 'string' ? omniVoice.language.trim() : '';

    const explicitReferenceAudioName = normalizeRefAudioName(
      body.referenceAudioFilename,
    );
    const referenceAudioName =
      explicitReferenceAudioName ||
      normalizeRefAudioName(body.ttsSettings?.reference_audio_filename);
    const hasExplicitReferenceAudioOverride = Boolean(
      explicitReferenceAudioName,
    );

    if (!referenceAudioName) {
      return NextResponse.json(
        {
          error:
            'OmniVoice voice cloning requires a reference audio filename/path. Set TTS voice reference for the video/scene or provide referenceAudioFilename.',
        },
        { status: 400 },
      );
    }

    const matchedReferencePreset =
      await resolveReferencePresetByAudioName(referenceAudioName);

    if (matchedReferencePreset?.provider === 'omnivoice-lora' && matchedReferencePreset.language === 'en') {
      const steps = body.numStepOverride ?? matchedReferencePreset.numStep;
      if (typeof steps !== 'number' || !Number.isInteger(steps) || steps < 8 || steps > 64) {
        return NextResponse.json({ error: 'Generation steps must be a whole number from 8 to 64.' }, { status: 400 });
      }
      const speed = body.speedOverride ?? matchedReferencePreset.speed;
      if (typeof speed !== 'number' || !Number.isFinite(speed) || speed < 0.5 || speed > 2) {
        return NextResponse.json({ error: 'Generation speed must be between 0.50× and 2.00×.' }, { status: 400 });
      }
      const originals = await splitEnglishNarration(rawText, matchedReferencePreset);
      const sentences = originals.map((sentence) => prepare(sentence).preparedText).filter(Boolean);
      if (!sentences.length) return NextResponse.json({ error: 'No speakable English narration' }, { status: 400 });
      const text = sentences.join(' ');
      console.info(
        `[OmniVoice] outbound_tts_text sceneId=${hasSceneId ? String(body.sceneId) : 'n/a'} videoId=${hasVideoId ? String(body.videoId) : 'n/a'} provider=omnivoice-lora language=en text=${JSON.stringify(text)}`,
      );
      return await generateOmniVoiceLora({ text, sentences, preset: { ...matchedReferencePreset, numStep: steps, speed },
        sceneId: body.sceneId, videoId: body.videoId, seed: body.ttsSettings?.seed, seedOverride: body.ttsSettings?.seedOverride });
    }

    const {
      preparedText, replacementSubstitutions, noSplitProtection,
      arabicNumbersConverted, hyphenSplitCount, parenthesisSplitCount,
      squareBracketSplitCount, percentSignsSpaced, splitWordCount,
      movedDotCount, replacedExclamationCount, removedQuoteCount,
      removedStandaloneSingleQuoteCount, removedHashCount, removedAngleBracketCount,
      removedArrowCount, removedSquareBracketCount, removedParenthesisCount,
    } = prepare(rawText);
    let text = preparedText;

    if (!text) {
      return NextResponse.json(
        {
          error:
            'Text is empty after removing quote/backtick/standalone-single-quote/hash/angle-bracket/arrow/square-bracket/parenthesis characters for OmniVoice TTS.',
        },
        { status: 400 },
      );
    }

    // LoRA always uses its bound preset language. Ordinary OmniVoice follows
    // the same preset-vs-request precedence as its worker language below.
    const normalizationLanguage = matchedReferencePreset?.provider === 'omnivoice-lora'
      ? matchedReferencePreset.language
      : matchedReferencePreset && (hasExplicitReferenceAudioOverride || !configuredLanguage)
        ? matchedReferencePreset.language
        : configuredLanguage;
    text = normalizePersianTtsNumbers(text, normalizationLanguage);

    const logOutboundText = () => console.info(
      `[OmniVoice] outbound_tts_text sceneId=${hasSceneId ? String(body.sceneId) : 'n/a'} videoId=${hasVideoId ? String(body.videoId) : 'n/a'} replacementsApplied=${replacementSubstitutions} replacementsConfigured=${replacements.length} noSplitEntries=${noSplitProtection.protectedEntryCount} noSplitMatches=${noSplitProtection.protectedMatchCount} arabicNumbersConverted=${arabicNumbersConverted} hyphenWordsSplit=${hyphenSplitCount} parenthesisWordsSplit=${parenthesisSplitCount} squareBracketWordsSplit=${squareBracketSplitCount} percentSignsSpaced=${percentSignsSpaced} camelCaseWordsSplit=${splitWordCount} dotPrefixesMoved=${movedDotCount} replacedExclamations=${replacedExclamationCount} removedQuotes=${removedQuoteCount} removedStandaloneSingleQuotes=${removedStandaloneSingleQuoteCount} removedHashes=${removedHashCount} removedAngleBrackets=${removedAngleBracketCount} removedArrows=${removedArrowCount} removedSquareBrackets=${removedSquareBracketCount} removedParentheses=${removedParenthesisCount} text=${JSON.stringify(text)}`,
    );

    if (matchedReferencePreset?.provider === 'omnivoice-lora') {
      logOutboundText();
      return await generateOmniVoiceLora({ text, preset: matchedReferencePreset,
        sceneId: body.sceneId, videoId: body.videoId, seed: body.ttsSettings?.seed, seedOverride: body.ttsSettings?.seedOverride });
    }
    if (body.ttsSettings?.provider === 'omnivoice-lora') {
      return NextResponse.json({ error: 'Choose an enabled OmniVoice LoRA preset' }, { status: 400 });
    }

    const usePresetReferenceText =
      Boolean(matchedReferencePreset) &&
      (hasExplicitReferenceAudioOverride || !configuredReferenceText);
    const usePresetLanguage =
      Boolean(matchedReferencePreset) &&
      (hasExplicitReferenceAudioOverride || !configuredLanguage);
    const usePresetDeviceMap =
      Boolean(matchedReferencePreset) &&
      (hasExplicitReferenceAudioOverride || !hasConfiguredDeviceMap);
    const usePresetDType =
      Boolean(matchedReferencePreset) &&
      (hasExplicitReferenceAudioOverride || !hasConfiguredDType);
    const usePresetNumStep =
      Boolean(matchedReferencePreset) &&
      (hasExplicitReferenceAudioOverride || !hasConfiguredNumStep);
    const usePresetSpeed =
      Boolean(matchedReferencePreset) &&
      (hasExplicitReferenceAudioOverride || !hasConfiguredSpeed);

    const deviceMap = usePresetDeviceMap
      ? resolveDeviceMap(matchedReferencePreset?.deviceMap)
      : configuredDeviceMap;

    const dtype = usePresetDType
      ? resolveDType(matchedReferencePreset?.dtype)
      : configuredDType;

    const hasNumStepOverride = Number.isFinite(Number(body.numStepOverride));
    const numStep = hasNumStepOverride
      ? Math.max(8, Math.min(64, toPositiveInt(body.numStepOverride, 32)))
      : usePresetNumStep
        ? Math.max(
            8,
            Math.min(
              64,
              toPositiveInt(matchedReferencePreset?.numStep, configuredNumStep),
            ),
          )
        : configuredNumStep;

    const presetOrConfiguredSpeed = usePresetSpeed
      ? Math.max(
          0.5,
          Math.min(
            2.0,
            toFiniteNumber(matchedReferencePreset?.speed, configuredSpeed),
          ),
        )
      : configuredSpeed;

    const speed = body.speedOverride ?? presetOrConfiguredSpeed;
    if (typeof speed !== 'number' || !Number.isFinite(speed) || speed < 0.5 || speed > 2) {
      return NextResponse.json({ error: 'Generation speed must be between 0.50× and 2.00×.' }, { status: 400 });
    }

    const referenceText = usePresetReferenceText
      ? (matchedReferencePreset?.referenceText || '').trim()
      : configuredReferenceText;

    const language = usePresetLanguage
      ? (matchedReferencePreset?.language || '').trim()
      : configuredLanguage;

    const referenceAudioResolution = resolveReferenceAudioPath({
      filenameOrPath: matchedReferencePreset?.id === referenceAudioName ? matchedReferencePreset.filename : referenceAudioName,
      configuredDir: omniVoice.referenceAudioDir,
    });

    const scriptPath = path.join(
      process.cwd(),
      'omnivoice-local',
      'omnivoice_worker.py',
    );
    const scriptVersion = getWorkerScriptVersion(scriptPath);

    if (!fs.existsSync(scriptPath)) {
      return NextResponse.json(
        {
          error:
            'OmniVoice worker is missing at omnivoice-local/omnivoice_worker.py',
        },
        { status: 500 },
      );
    }

    const { command: pythonCommand, source: pythonSource } =
      await selectOmniVoicePythonCommand({
        envVarName: 'OMNIVOICE_PYTHON',
        configuredSetting: omniVoice.pythonPath,
        absoluteCandidates: [
          path.join(process.cwd(), '.venv', 'bin', 'python'),
          path.join(process.cwd(), '.venv', 'bin', 'python3'),
          path.join(process.cwd(), 'parakeet-env', 'bin', 'python'),
          path.join(process.cwd(), 'parakeet-env', 'bin', 'python3'),
        ],
        fallbackCommand: 'python3',
      });

    const hasModules = await hasRequiredOmniVoiceModules(pythonCommand);
    if (!hasModules) {
      throw new Error(
        `OmniVoice dependencies are missing in selected Python (${pythonCommand}, ${pythonSource}). Install: torch, torchaudio, omnivoice`,
      );
    }

    let sentences: string[] | undefined;
    if (/^en(?:glish|g|[-_].*)?$/i.test(language)) {
      const { stdout } = await execFileAsync(pythonCommand, [englishSplitterPath, rawText], { timeout: 15000 });
      const originalSentences: string[] = JSON.parse(stdout);
      sentences = originalSentences.map((sentence) => prepare(sentence).preparedText).filter(Boolean);
      if (!sentences.length) return NextResponse.json({ error: 'No speakable English narration' }, { status: 400 });
      text = sentences.join(' ');
    }
    logOutboundText();

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'omnivoice-tts-'));
    outputPath = path.join(tmpDir, 'out.wav');

    const worker = ensureOmniVoiceWorker({
      pythonCommand,
      pythonSource,
      scriptPath,
      scriptVersion,
      modelId,
      deviceMap,
      dtype,
    });

    const workerJobStartedAt = Date.now();
    const runResult = await runOmniVoiceWorkerJob({
      worker,
      sentences,
      text,
      outputPath,
      referenceAudioPath: referenceAudioResolution.fullPath,
      referenceText,
      language,
      numStep,
      speed,
    });
    const workerJobMs = Date.now() - workerJobStartedAt;

    const trimMetrics: EdgeTrimMetrics = {
      requested: aggressiveEdgeTrim,
      applied: false,
      thresholdDb: OMNIVOICE_RIGHT_CLICK_TRIM_THRESHOLD_DB,
      leadingRemovedSec: null,
      trailingRemovedSec: null,
      totalRemovedSec: null,
      originalDurationSec: null,
      trimmedDurationSec: null,
      error: null,
    };

    const thresholdLinear = dbToLinear(OMNIVOICE_RIGHT_CLICK_TRIM_THRESHOLD_DB);
    let audioBytesBuffer: Buffer;

    if (!aggressiveEdgeTrim) {
      audioBytesBuffer = await fsp.readFile(outputPath);
    } else {
      const rawAudioBytes = await fsp.readFile(outputPath);
      audioBytesBuffer = rawAudioBytes;
      const beforeDetection = detectEdgeSilenceFromWav(
        rawAudioBytes,
        thresholdLinear,
      );

      if (beforeDetection) {
        trimMetrics.originalDurationSec = roundTo(beforeDetection.durationSec);
      }

      const trimmedPath = path.join(tmpDir, 'out_edge_trimmed.wav');

      try {
        await applyAggressiveEdgeTrimWav(outputPath, trimmedPath);
        const trimmedAudioBytes = await fsp.readFile(trimmedPath);
        if (trimmedAudioBytes.byteLength > 0) {
          audioBytesBuffer = trimmedAudioBytes;
          trimMetrics.applied = true;

          const afterDetection = detectEdgeSilenceFromWav(
            trimmedAudioBytes,
            thresholdLinear,
          );

          if (beforeDetection && afterDetection) {
            const leadingRemoved = Math.max(
              0,
              beforeDetection.leadingSilenceSec -
                afterDetection.leadingSilenceSec,
            );
            trimMetrics.leadingRemovedSec = roundTo(leadingRemoved);
            trimMetrics.trailingRemovedSec = 0;
            trimMetrics.totalRemovedSec = roundTo(leadingRemoved);
            trimMetrics.trimmedDurationSec = roundTo(
              afterDetection.durationSec,
            );
          } else if (beforeDetection) {
            trimMetrics.leadingRemovedSec = roundTo(
              beforeDetection.leadingSilenceSec,
            );
            trimMetrics.trailingRemovedSec = 0;
            trimMetrics.totalRemovedSec = roundTo(
              beforeDetection.leadingSilenceSec,
            );
          }
        }
      } catch (error) {
        trimMetrics.error =
          error instanceof Error
            ? error.message
            : 'Aggressive edge trim failed';
        console.warn(
          `[OmniVoice] right-click aggressive edge trim failed; using original output. error=${trimMetrics.error}`,
        );
      }

      console.info(
        `[OmniVoice] right-click begin-trim requested=${trimMetrics.requested} applied=${trimMetrics.applied} thresholdDb=${trimMetrics.thresholdDb} startDurationSec=${OMNIVOICE_RIGHT_CLICK_TRIM_START_DURATION_SEC} keepSilenceSec=${OMNIVOICE_RIGHT_CLICK_TRIM_KEEP_SILENCE_SEC} beginningRemovedSec=${trimMetrics.leadingRemovedSec ?? 'n/a'} originalDurationSec=${trimMetrics.originalDurationSec ?? 'n/a'} trimmedDurationSec=${trimMetrics.trimmedDurationSec ?? 'n/a'} totalRemovedSec=${trimMetrics.totalRemovedSec ?? 'n/a'}`,
      );
    }

    const timestamp = Date.now();
    const langSegment = language ? `_${language}` : '';
    const filename = hasVideoId
      ? hasSceneId
        ? `video_${body.videoId}_tts_original${langSegment}_scene_${body.sceneId}_${timestamp}.wav`
        : `video_${body.videoId}_tts_original${langSegment}_${timestamp}.wav`
      : `scene_${body.sceneId}_tts_original${langSegment}_${timestamp}.wav`;

    const { baseUrl: minioBaseUrl, bucket: minioBucket } =
      await ensureMinioRunning();
    const uploadUrl = `${minioBaseUrl.replace(/\/+$/, '')}/${minioBucket}/${filename}`;

    const uploadStartedAt = Date.now();
    const uploadResponse = await fetch(uploadUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': 'audio/wav',
      },
      body: new Uint8Array(audioBytesBuffer),
    });
    const uploadMs = Date.now() - uploadStartedAt;

    if (!uploadResponse.ok) {
      const errorText = await uploadResponse
        .text()
        .catch(() => 'Unknown error');
      throw new Error(
        `MinIO upload failed (${uploadResponse.status}): ${errorText}`,
      );
    }

    const totalMs = Date.now() - requestStartedAt;
    console.info(
      `[OmniVoice] cache=${runResult.cacheHit ? 'HIT' : 'MISS'} cacheSize=${runResult.promptCacheSize} ref=${path.basename(referenceAudioResolution.fullPath)} steps=${numStep} speed=${speed} workerJobMs=${workerJobMs} promptMs=${formatMs(runResult.promptMs)} generateMs=${formatMs(runResult.generateMs)} beginTrimRequested=${trimMetrics.requested} beginTrimApplied=${trimMetrics.applied} beginTrimThresholdDb=${trimMetrics.thresholdDb} beginTrimStartDurationSec=${OMNIVOICE_RIGHT_CLICK_TRIM_START_DURATION_SEC} beginTrimKeepSilenceSec=${OMNIVOICE_RIGHT_CLICK_TRIM_KEEP_SILENCE_SEC} beginTrimSec=${trimMetrics.leadingRemovedSec ?? 'n/a'} uploadMs=${uploadMs} totalMs=${totalMs}`,
    );

    return NextResponse.json({
      provider: 'omnivoice',
      audioUrl: uploadUrl,
      filename,
      bucket: minioBucket,
      sceneId: hasSceneId ? body.sceneId : null,
      videoId: hasVideoId ? body.videoId : null,
      generationParams: {
        modelId,
        deviceMap,
        dtype,
        numStep,
        speed,
        language,
        removedQuoteCount,
        removedStandaloneSingleQuoteCount,
        removedHashCount,
        removedAngleBracketCount,
        removedArrowCount,
        removedSquareBracketCount,
        removedParenthesisCount,
        hyphenWordsSplit: hyphenSplitCount,
        parenthesisWordsSplit: parenthesisSplitCount,
        squareBracketWordsSplit: squareBracketSplitCount,
        percentSignsSpaced,
        camelCaseWordsSplit: splitWordCount,
        arabicNumbersConverted,
        dotPrefixesMoved: movedDotCount,
        wordReplacementsApplied: replacementSubstitutions,
        wordReplacementsConfigured: replacements.length,
        noSplitReplacementEntries: noSplitProtection.protectedEntryCount,
        noSplitMatchesProtected: noSplitProtection.protectedMatchCount,
        referenceAudio: path.basename(referenceAudioResolution.fullPath),
        referencePresetMatched: Boolean(matchedReferencePreset),
        referencePresetId: matchedReferencePreset?.id || null,
          referencePresetName: matchedReferencePreset?.name || null,
        referencePresetLanguage: matchedReferencePreset?.language || null,
        referencePresetDeviceMap: matchedReferencePreset?.deviceMap || null,
        referencePresetDType: matchedReferencePreset?.dtype || null,
        referencePresetNumStep: matchedReferencePreset?.numStep ?? null,
        referencePresetSpeed: matchedReferencePreset?.speed ?? null,
        referencePresetAppliedText: usePresetReferenceText,
        referencePresetAppliedLanguage: usePresetLanguage,
        referencePresetAppliedDeviceMap: usePresetDeviceMap,
        referencePresetAppliedDType: usePresetDType,
        referencePresetAppliedNumStep: usePresetNumStep,
        referencePresetAppliedSpeed: body.speedOverride == null && usePresetSpeed,
        pythonSource,
        chunkSentenceCounts: runResult.chunkSentenceCounts,
        sampleRate: runResult.sampleRate,
        cacheHit: runResult.cacheHit,
        promptCacheSize: runResult.promptCacheSize,
        promptMs: runResult.promptMs,
        generateMs: runResult.generateMs,
        aggressiveEdgeTrimRequested: trimMetrics.requested,
        aggressiveEdgeTrimApplied: trimMetrics.applied,
        aggressiveEdgeTrimThresholdDb: trimMetrics.thresholdDb,
        aggressiveEdgeTrimStartDurationSec:
          OMNIVOICE_RIGHT_CLICK_TRIM_START_DURATION_SEC,
        aggressiveEdgeTrimKeepSilenceSec:
          OMNIVOICE_RIGHT_CLICK_TRIM_KEEP_SILENCE_SEC,
        aggressiveEdgeTrimLeadingRemovedSec: trimMetrics.leadingRemovedSec,
        aggressiveEdgeTrimTrailingRemovedSec: trimMetrics.trailingRemovedSec,
        aggressiveEdgeTrimTotalRemovedSec: trimMetrics.totalRemovedSec,
        aggressiveEdgeTrimOriginalDurationSec: trimMetrics.originalDurationSec,
        aggressiveEdgeTrimTrimmedDurationSec: trimMetrics.trimmedDurationSec,
        aggressiveEdgeTrimError: trimMetrics.error,
        workerJobMs,
        uploadMs,
        totalMs,
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return NextResponse.json({ error: message }, { status: 500 });
  } finally {
    if (outputPath) {
      const dir = path.dirname(outputPath);
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {
        // ignore cleanup failures
      });
    }
  }
}
