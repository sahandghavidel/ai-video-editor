'use client';

import { useEffect, useRef, useState } from 'react';
import type { GapMeasurement } from '@/lib/voice-gap-check';

export function gapReason(result?: GapMeasurement | null) {
  if (!result) return '';
  return [
    result.leading > 0.4 && 'Opening silence ' + result.leading.toFixed(2) + ' s',
    result.middle > 0.4 && 'Internal pause ' + result.middle.toFixed(2) + ' s',
  ].filter(Boolean).join(' · ');
}

export function useGapChecks(urls: string[]) {
  const cache = useRef(new Map<string, GapMeasurement | null>());
  const [, refresh] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const targets = JSON.stringify([...new Set(urls)]);
  useEffect(() => {
    const controller = new AbortController();
    const pending: string[] = JSON.parse(targets);
    const work = pending.filter(url => !cache.current.has(url));
    async function scan() {
      while (!controller.signal.aborted) {
        const url = work.shift();
        if (!url) return;
        let result: GapMeasurement | null = null;
        try {
          const response = await fetch(url, { signal: controller.signal, cache: 'no-store' });
          if (response.ok) result = await response.json();
        } catch { /* Unavailable recordings can be retried. */ }
        if (controller.signal.aborted) return;
        cache.current.set(url, result);
        refresh(n => n + 1);
      }
    }
    void Promise.all([scan(), scan()]);
    return () => controller.abort();
  }, [targets, attempt]);
  function retry() {
    for (const url of urls) if (cache.current.get(url) === null) cache.current.delete(url);
    setAttempt(n => n + 1);
  }
  return { results: cache.current, retry };
}
