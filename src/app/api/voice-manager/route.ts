import { checkVoiceGaps } from '@/lib/voice-gap-check';
import { isEnglishVoicePreset } from '@/lib/english-voice-preset';
import { NextRequest } from 'next/server';
import { randomUUID } from 'node:crypto';
import { POST as synthesize } from '../generate-tts-omnivoice/route';
import { loadTtsAudioReferencesStore } from '@/lib/ttsAudioReferencesStore';
import { exportApprovedWav } from '@/lib/voice-script-export';
import { readRevision, setDirection, namedVersion, undoScript, replaceInScript, changeScriptRow, listVoiceScripts, saveVoiceScript } from '@/lib/voice-scripts';
import { splitEnglishNarration } from '@/lib/omniVoiceLora';
import { transcriptFlags, existingSentence, approveVoice, saveVoiceTake, spokenSentence, listVoices, undoTrashRecording, trashRecording, trashUnapprovedFolder, trashTakes, voiceAudio } from '@/lib/voice-manager';

import { reviewTake } from '@/lib/voice-sentence-match';

export const maxDuration = 900;
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  try {
    if (params.has('scripts')) return Response.json(await listVoiceScripts());
    if (params.has('transcript')) return Response.json(await transcriptFlags(params.get('folder') || '', params.get('transcript') || ''));
    if (params.has('take')) {
      const audio = await voiceAudio(params.get('folder') || '', params.get('take') || '');
      if (params.has('gaps')) {
        return Response.json(await checkVoiceGaps(audio), { headers: { 'Cache-Control': 'no-store' } });
      }
      return new Response(new Uint8Array(audio), { headers: { 'Content-Type': 'audio/wav', 'Cache-Control': 'private, no-store' } });
    }
    return Response.json(await listVoices());
  } catch {
    return Response.json({ error: 'Could not read the local Narration Pilot library or take.' }, { status: 404 });
  }
}

export async function POST(request: Request) {
  const origin = request.headers.get('origin');
  if ((origin && new URL(origin).host !== request.headers.get('host')) ||
      !request.headers.get('content-type')?.startsWith('application/json')) return new Response(null, { status: 403 });
  try {
    const { action, skipApproved, token, folder, ids, id, expectedStatus, text, voiceID, title, revision, operation, index, value, cursor, find, replacement, note, pause, name, restoreID, numStepOverride, speedOverride } = await request.json();
    if (speedOverride != null && (typeof speedOverride !== 'number' || !Number.isFinite(speedOverride) || speedOverride < 0.5 || speedOverride > 2)) {
      return Response.json({ error: 'Generation speed must be between 0.50× and 2.00×.' }, { status: 400 });
    }
    if (action === 'generationSettings') {
      const script = await readRevision(id, revision);
      const { entries } = await loadTtsAudioReferencesStore();
      if (!entries.some(v => v.id === voiceID && isEnglishVoicePreset(v))) {
        return Response.json({ error: 'Choose an enabled English voice.' }, { status: 400 });
      }
      return Response.json(await saveVoiceScript(script.title, script.text, voiceID, script.sentences, {
        id, revision, directions: script.directions, speed: speedOverride ?? null,
      }));
    }
    if (action === 'exportWav') return await exportApprovedWav(id, revision);
    if (action === 'direction') return Response.json(await setDirection(id, revision, index, note, pause));
    if (action === 'namedVersion') return Response.json(await namedVersion(id, revision, name, restoreID));
    if (action === 'undoScript') return Response.json(await undoScript(id, revision));
    if (action === 'replaceText') return Response.json(await replaceInScript(id, revision, find, replacement));
    if (action === 'changeRow') return Response.json(await changeScriptRow(id, revision, operation, index, value, cursor));
    if (action === 'trashRecording') return Response.json(await trashRecording(folder, id, expectedStatus));
    if (action === 'undoTrashRecording') return Response.json({ group: await undoTrashRecording(token) });
    if (action === 'approve') return Response.json({ group: await approveVoice(folder, id) });
    if (action === 'generate' || action === 'prepareSentence' || action === 'hearSentence' || action === 'addScript' || action === 'editScript') {
      if (typeof text !== 'string' || !spokenSentence(text)) return Response.json({ error: 'Enter a spoken sentence.' }, { status: 400 });
      if (action === 'prepareSentence' || action === 'hearSentence' || (action === 'generate' && skipApproved === true)) {
        const group = await existingSentence(text, voiceID);
        if (group && (action !== 'generate' || group.takes.some(take => take.status !== 'Unapproved'))) return Response.json({ group, id: action === 'hearSentence' ? reviewTake(group)?.id : undefined, reused: true });
      }
      const { entries } = await loadTtsAudioReferencesStore();
      const preset = entries.find(v => v.id === voiceID && isEnglishVoicePreset(v));
      if (!preset) return Response.json({ error: 'Choose an enabled English voice.' }, { status: 400 });
      if (action === 'addScript' || action === 'editScript') {
        const current = action === 'editScript' ? await readRevision(id, revision) : undefined;
        const sentences = current && current.text === text ? current.sentences : await splitEnglishNarration(spokenSentence(text), preset);
        if (!sentences.length) return Response.json({ error: 'Enter a script with spoken narration.' }, { status: 400 });
        return Response.json(await saveVoiceScript(typeof title === 'string' ? title : '', text, voiceID, sentences,
          action === 'editScript' ? { id, revision } : undefined));
      }
      const takeID = randomUUID().toUpperCase();
      const result = await synthesize(new NextRequest(request.url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: spokenSentence(text), sceneId: 'clipboard-' + takeID, referenceAudioFilename: voiceID, ttsSettings: { provider: preset.provider }, numStepOverride, speedOverride }),
      }));
      const generation = await result.json();
      if (!result.ok) return Response.json({ error: generation.error || 'Generation failed.' }, { status: result.status });
      const download = await fetch(generation.audioUrl, { cache: 'no-store' });
      if (!download.ok) throw Error('Could not download the generated WAV.');
      const { name, language, provider, enabled } = preset;
      const group = await saveVoiceTake(text, { id: voiceID, name, language, provider, enabled }, takeID,
        Buffer.from(await download.arrayBuffer()), generation);
      return Response.json({ group, id: takeID });
    }
    if (action === 'trashUnapprovedFolder' && typeof folder === 'string' && Array.isArray(ids) && ids.every(id => typeof id === 'string')) {
      return Response.json({ moved: Number(await trashUnapprovedFolder(folder, ids)) });
    }
    if (action) return Response.json({ error: 'Unknown voice action.' }, { status: 400 });
    if (typeof folder !== 'string' || !Array.isArray(ids) || !ids.length || !ids.every(id => typeof id === 'string')) {
      return new Response(null, { status: 400 });
    }
    return Response.json({ moved: await trashTakes(folder, ids) });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : 'Voice operation failed. Refresh the library.' }, { status: 409 });
  }
}
