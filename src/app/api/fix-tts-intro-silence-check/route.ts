import { NextRequest, NextResponse } from 'next/server';
import { analyzeSilenceFromWav, preprocessAudioForMeasurement, INTRO_FIX_TTS_PRECHECK_FILTER_DEFAULT } from '@/lib/wav-silence';

export const runtime = 'nodejs';
export const maxDuration = 120;

interface RequestBody {
  audioUrl?: unknown;
  sceneId?: unknown;
  thresholdDb?: unknown;
  maxLeadingSilenceSec?: unknown;
  maxInternalPauseSec?: unknown;
  maxSilenceRatio?: unknown;
  preprocessAudioBeforeMeasurement?: unknown;
  preprocessFilter?: unknown;
}

const INTRO_FIX_TTS_SILENCE_THRESHOLD_DB_DEFAULT = clampNumber(
  toFiniteNumber(process.env.INTRO_FIX_TTS_SILENCE_THRESHOLD_DB, -25),
  -80,
  -5,
);

const INTRO_FIX_TTS_MAX_LEADING_SILENCE_SEC_DEFAULT = Math.max(
  0,
  toFiniteNumber(process.env.INTRO_FIX_TTS_MAX_LEADING_SILENCE_SEC, 0.12),
);

const INTRO_FIX_TTS_MAX_INTERNAL_PAUSE_SEC_DEFAULT = Math.max(
  0,
  toFiniteNumber(process.env.INTRO_FIX_TTS_MAX_INTERNAL_PAUSE_SEC, 0.45),
);

const INTRO_FIX_TTS_MAX_SILENCE_RATIO_DEFAULT = clampNumber(
  toFiniteNumber(process.env.INTRO_FIX_TTS_MAX_SILENCE_RATIO, 0.18),
  0,
  1,
);

const INTRO_FIX_TTS_PRECHECK_FILTER_ENABLED_DEFAULT = toBoolean(
  process.env.INTRO_FIX_TTS_PRECHECK_FILTER_ENABLED,
  false,
);

function toFiniteNumber(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return n;
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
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

function roundTo(value: number, digits: number = 3): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function dbToLinear(db: number): number {
  return Math.pow(10, db / 20);
}

export async function POST(request: NextRequest) {
  try {
    const body = (await request.json().catch(() => null)) as RequestBody | null;
    const audioUrl =
      typeof body?.audioUrl === 'string' ? body.audioUrl.trim() : '';

    if (!audioUrl) {
      return NextResponse.json(
        { error: 'audioUrl is required' },
        { status: 400 },
      );
    }

    const thresholdDb = clampNumber(
      toFiniteNumber(
        body?.thresholdDb,
        INTRO_FIX_TTS_SILENCE_THRESHOLD_DB_DEFAULT,
      ),
      -80,
      -5,
    );

    const thresholds = {
      thresholdDb,
      maxLeadingSilenceSec: Math.max(
        0,
        toFiniteNumber(
          body?.maxLeadingSilenceSec,
          INTRO_FIX_TTS_MAX_LEADING_SILENCE_SEC_DEFAULT,
        ),
      ),
      maxInternalPauseSec: Math.max(
        0,
        toFiniteNumber(
          body?.maxInternalPauseSec,
          INTRO_FIX_TTS_MAX_INTERNAL_PAUSE_SEC_DEFAULT,
        ),
      ),
      maxSilenceRatio: clampNumber(
        toFiniteNumber(
          body?.maxSilenceRatio,
          INTRO_FIX_TTS_MAX_SILENCE_RATIO_DEFAULT,
        ),
        0,
        1,
      ),
    };

    const audioResponse = await fetch(audioUrl, { cache: 'no-store' });
    if (!audioResponse.ok) {
      return NextResponse.json(
        {
          error: `Failed to fetch audio (${audioResponse.status})`,
        },
        { status: 400 },
      );
    }

    const buffer = Buffer.from(await audioResponse.arrayBuffer());
    const preprocessRequested = toBoolean(
      body?.preprocessAudioBeforeMeasurement,
      INTRO_FIX_TTS_PRECHECK_FILTER_ENABLED_DEFAULT,
    );
    const preprocessFilter =
      typeof body?.preprocessFilter === 'string' &&
      body.preprocessFilter.trim().length > 0
        ? body.preprocessFilter.trim()
        : INTRO_FIX_TTS_PRECHECK_FILTER_DEFAULT;

    let analysisBuffer: Buffer = buffer;
    let preprocessApplied = false;
    let preprocessError: string | null = null;

    if (preprocessRequested) {
      try {
        analysisBuffer = await preprocessAudioForMeasurement(
          buffer,
          preprocessFilter,
        );
        preprocessApplied = true;
      } catch (error) {
        preprocessError =
          error instanceof Error
            ? error.message
            : 'Unknown pre-measurement filter error';
        console.warn(
          `[Fix Intro QA] pre-measurement filter failed; using original audio. error=${preprocessError}`,
        );
      }
    }

    const thresholdLinear = dbToLinear(thresholds.thresholdDb);
    const metrics = analyzeSilenceFromWav(analysisBuffer, thresholdLinear);

    if (!metrics) {
      return NextResponse.json(
        {
          error: 'Unable to parse WAV audio or unsupported format',
        },
        { status: 400 },
      );
    }

    const failedChecks: string[] = [];

    if (metrics.leadingSilenceSec > thresholds.maxLeadingSilenceSec) {
      failedChecks.push('leading_silence');
    }

    if (metrics.maxInternalPauseSec > thresholds.maxInternalPauseSec) {
      failedChecks.push('max_internal_pause');
    }

    if (metrics.silenceRatio > thresholds.maxSilenceRatio) {
      failedChecks.push('silence_ratio');
    }

    const pass = failedChecks.length === 0;

    const roundedMetrics = {
      durationSec: roundTo(metrics.durationSec),
      leadingSilenceSec: roundTo(metrics.leadingSilenceSec),
      trailingSilenceSec: roundTo(metrics.trailingSilenceSec),
      maxInternalPauseSec: roundTo(metrics.maxInternalPauseSec),
      silenceRatio: roundTo(metrics.silenceRatio, 4),
      sampleCount: metrics.sampleCount,
      silentSampleCount: metrics.silentSampleCount,
    };

    const roundedThresholds = {
      thresholdDb: roundTo(thresholds.thresholdDb),
      maxLeadingSilenceSec: roundTo(thresholds.maxLeadingSilenceSec),
      maxInternalPauseSec: roundTo(thresholds.maxInternalPauseSec),
      maxSilenceRatio: roundTo(thresholds.maxSilenceRatio, 4),
    };

    const reason = pass
      ? 'Intro silence QA passed'
      : `Intro silence QA failed (${failedChecks.join(', ')}): lead=${roundedMetrics.leadingSilenceSec}s (max ${roundedThresholds.maxLeadingSilenceSec}s), maxPause=${roundedMetrics.maxInternalPauseSec}s (max ${roundedThresholds.maxInternalPauseSec}s), ratio=${roundedMetrics.silenceRatio} (max ${roundedThresholds.maxSilenceRatio})`;

    return NextResponse.json({
      pass,
      failedChecks,
      reason,
      sceneId:
        typeof body?.sceneId === 'number' || typeof body?.sceneId === 'string'
          ? body.sceneId
          : null,
      metrics: roundedMetrics,
      thresholds: roundedThresholds,
      preMeasurementFilter: {
        requested: preprocessRequested,
        applied: preprocessApplied,
        filter: preprocessRequested ? preprocessFilter : null,
        error: preprocessError,
      },
    });
  } catch (error) {
    return NextResponse.json(
      {
        error: error instanceof Error ? error.message : 'Unknown error',
      },
      { status: 500 },
    );
  }
}
