'use client';

import { useEffect, useRef, useState } from 'react';
import { sendTelegramNotification } from '@/utils/notifications/telegram';
import type { VoiceGroup } from '@/lib/voice-manager';

type Job = { voiceID: string; text: string; regenerate: boolean; skipApproved?: boolean; numStepOverride?: number; speedOverride?: number };
type Batch = { label: string; remaining: number; generated: number; reused: number; failed: number };
export const jobKey = (voiceID: string, text: string) => JSON.stringify([voiceID, text]);

export function useTakeQueue(onGroup: (group: VoiceGroup) => void) {
  const queue = useRef<(Job & { batch?: Batch })[]>([]);
  const pending = useRef(new Set<string>());
  const running = useRef(false);
  const mounted = useRef(true);
  const [keys, setKeys] = useState<string[]>([]);
  const [fresh, setFresh] = useState<Record<string, string>>({});
  const [message, setMessage] = useState('');
  const [notificationError, setNotificationError] = useState('');
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; queue.current = []; };
  }, []);
  async function enqueue(jobs: Job[], label?: string) {
    const batch = label ? { label, remaining: 0, generated: 0, reused: 0, failed: 0 } : undefined;
    for (const job of jobs) {
      const key = jobKey(job.voiceID, job.text);
      if (pending.current.has(key)) continue;
      pending.current.add(key);
      if (batch) batch.remaining++;
      queue.current.push({ ...job, batch });
    }
    if (batch?.remaining) setNotificationError('');
    setKeys([...pending.current]);
    if (running.current) return;
    running.current = true;
    let generated = 0, reused = 0;
    const failures: string[] = [];
    while (queue.current.length && mounted.current) {
      const job = queue.current.shift()!;
      const { batch } = job;
      const key = jobKey(job.voiceID, job.text);
      setMessage('Generating · ' + job.text);
      try {
        const res = await fetch('/api/voice-manager', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: job.regenerate ? 'generate' : 'prepareSentence', voiceID: job.voiceID, text: job.text, skipApproved: job.skipApproved, numStepOverride: job.numStepOverride, speedOverride: job.speedOverride }) });
        const result = await res.json();
        if (!res.ok || !result.group) throw Error(result.error || 'Generation failed');
        if (mounted.current) {
          onGroup(result.group);
          if (result.id) setFresh(current => ({ ...current, [key]: result.id }));
        }
        if (result.reused) {
          reused++;
          if (batch) batch.reused++;
        } else {
          generated++;
          if (batch) batch.generated++;
        }
      } catch (e) {
        failures.push(job.text + ' — ' + String(e));
        if (batch) batch.failed++;
      }
      finally {
        pending.current.delete(key);
        if (mounted.current) setKeys([...pending.current]);
        if (batch && --batch.remaining === 0) {
          const summary = `Generated ${batch.generated} · Reused ${batch.reused} · Failed ${batch.failed}`;
          void sendTelegramNotification(`Voice Manager — ${batch.label} finished\n${summary}`).then(result => {
            if (mounted.current && !result.success) {
              setNotificationError(`Telegram notification could not be sent for ${batch.label}.`);
            }
          });
        }
      }
    }
    running.current = false;
    if (mounted.current) setMessage(`Generated ${generated} · Reused ${reused}` + (failures.length ? ' · Failed: ' + failures.join(' / ') : ''));
  }
  return { enqueue, keys, fresh, message, notificationError };
}
