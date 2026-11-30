'use client';

import { useGapChecks, gapReason } from './useGapChecks';
import VoicePresetOptions, { type ReviewPreset } from './VoicePresetOptions';

import { ArrowDown, ArrowUp, Pencil, Plus, FileText, Trash2, Combine, Play, Pause } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { VoiceGroup, VoiceTake } from '@/lib/voice-manager';
import { takeDuration } from './TakePreview';
import ScriptVersions from './ScriptVersions';
import { Delivery, TranscriptCheck } from './SentenceDetails';
import type { ReviewTrack } from './useReviewAudio';
import FindReplace from './FindReplace';
import { useReviewAudio } from './useReviewAudio';
import { useTakeQueue, jobKey } from './useTakeQueue';
import { sentenceMatches, reviewTake } from '@/lib/voice-sentence-match';
import { sourceRanges } from '@/lib/voice-script-ranges';
import type { VoiceScript } from '@/lib/voice-scripts';

const statusStyles = {
  'Needs audio': 'bg-slate-100 text-slate-700',
  'Awaiting approval': 'bg-amber-100 text-amber-900',
  'Approved': 'bg-emerald-100 text-emerald-800',
  'Needs review': 'bg-rose-100 text-rose-800',
};
type LineStatus = keyof typeof statusStyles;
const api = '/api/voice-manager';
const button = 'rounded-lg border border-blue-200 bg-white px-3 py-2 text-sm font-medium text-blue-700 disabled:opacity-40';

function centerSentence(row: HTMLElement) {
  const list = row.parentElement;
  if (!list) return;
  const bounds = row.getBoundingClientRect();
  const listTop = list.getBoundingClientRect().top + list.clientTop;
  list.scrollTop += bounds.top - listTop + (bounds.height - list.clientHeight) / 2;
}

function takeSettings(take: VoiceTake) {
  return [take.steps === undefined ? 'Steps unknown' : take.steps + ' steps',
    take.seed === undefined ? 'Seed unknown' : 'Seed ' + take.seed, take.duration.toFixed(1) + ' s'].join(' · ');
}

function formatRuntime(seconds: number) {
  const tenths = Math.round(seconds * 10);
  return `${Math.floor(tenths / 600)} min ${((tenths % 600) / 10).toFixed(1)} s`;
}

async function post(data: Record<string, unknown>) {
  const res = await fetch(api, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const result = await res.json();
  if (!res.ok) throw Error(result.error || 'Voice operation failed.');
  return result;
}

type Props = {
  groups: VoiceGroup[];
  defaultVoiceID: string;
  presets: ReviewPreset[];
  busy: boolean;
  shown: boolean;
  setBusy: (busy: boolean) => void;
  onGroup: (group: VoiceGroup) => void;
};

export default function ScriptReview({ groups, presets, defaultVoiceID, busy, setBusy, onGroup, shown }: Props) {
  const [scripts, setScripts] = useState<VoiceScript[]>([]);
  const [selected, setSelected] = useState('');
  const [mode, setMode] = useState<'new' | 'edit' | null>(null);
  const [lineEdit, setLineEdit] = useState<{ index: number; value: string; insert?: boolean } | null>(null);
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const [steps, setSteps] = useState<number>();
  const [preset, setPreset] = useState('');
  const [status, setStatus] = useState('');
  const [filter, setFilter] = useState<LineStatus | 'All' | 'Audio problems'>('All');
  const [query, setQuery] = useState('');
  function resetFilters() { setFilter('All'); setQuery(''); }
  const [selection, setSelection] = useState<Record<string, string>>({});
  const [activeIndex, setActiveIndex] = useState(0);
  const [checked, setChecked] = useState<number[]>([]);
  const [versionsOpen, setVersionsOpen] = useState(false);
  const [replaceOpen, setReplaceOpen] = useState(false);
  const [compareIndex, setCompareIndex] = useState<number | null>(null);
  const [pair, setPair] = useState(['', '']);
  const queue = useTakeQueue(onGroup);
  const audio = useReviewAudio();
  const editor = useRef<HTMLTextAreaElement>(null);
  const storageKey = 'voice-manager.script-review.v1';
  const scrollTarget = useRef<number | null>(null);
  const [removed, setRemoved] = useState<{
    token: string; scriptID: string; index: number; line: string; takeID: string;
    filter: typeof filter; query: string;
  } | null>(null);
  const focusAfterRestore = useRef<number | null>(null);
  const advanceAfterTrash = useRef<number | null>(null);
  const [working, setWorking] = useState(false);
  const locked = busy || working;
  const voiceID = preset;
  const script = scripts.find(s => s.id === selected);
  const ranges = useMemo(() => sourceRanges(script), [script]);
  useEffect(() => {
    let active = true;
    (async () => {
      const res = await fetch(api + '?scripts=1', { cache: 'no-store' });
      if (!res.ok) throw Error('Could not open saved scripts.');
      const items: VoiceScript[] = await res.json();
      if (!active) return;
      setScripts(items);
      setSelected(items[0]?.id || '');
      try {
        const saved = JSON.parse(localStorage.getItem(storageKey) || 'null');
        const restored = items.find(s => s.id === saved?.script);
        if (restored) {
          setSelected(restored.id);
          const index = Math.max(0, Math.min(Number(saved.index) || 0, restored.sentences.length - 1));
          setActiveIndex(index); scrollTarget.current = index;
          if (saved.filter === 'All' || saved.filter === 'Audio problems' || Object.hasOwn(statusStyles, saved.filter)) setFilter(saved.filter);
          if (typeof saved.query === 'string') setQuery(saved.query);
          if (saved.selection && typeof saved.selection === 'object') setSelection(saved.selection);
        }
      } catch { /* Browser storage is optional. */ }
    })().catch(e => { if (active) setStatus(String(e)); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!selected) return;
    try { localStorage.setItem(storageKey, JSON.stringify({ script: selected, index: activeIndex, filter, query, selection })); } catch { /* Storage unavailable. */ }
  }, [selected, activeIndex, filter, query, selection]);
  const stopAudio = audio.stop;
  useEffect(() => { stopAudio(); }, [selected, shown, mode, stopAudio]);
  function focusLine(index: number) {
    setActiveIndex(index);
    const row = document.getElementById('review-line-' + index);
    if (!row) return;
    row.focus({ preventScroll: true });
    centerSentence(row);
    // Approval can remove the preceding row from the filter on the next render.
    requestAnimationFrame(() => {
      if (document.activeElement === row) centerSentence(row);
    });
  }
  function switchScript(id: string) {
    resetFilters(); setSelected(id); setActiveIndex(0); setChecked([]); setCompareIndex(null); setReplaceOpen(false); setVersionsOpen(false); setStatus('');
  }
  const byText = useMemo(() => sentenceMatches(groups, script?.voiceID), [groups, script?.voiceID]);
  const byFolder = useMemo(() => new Map(groups.map(g => [g.folder, g])), [groups]);
  const lines = (script?.sentences || []).map((line, index) => {
    const best = byText.get(line);
    const selectedGroup = byFolder.get(selection[jobKey(script!.voiceID, line)]);
    const group = selectedGroup?.narration === line && selectedGroup.takes.length > 0 && !selectedGroup.issue ? selectedGroup : best;
    const take = reviewTake(group);
    const bestTake = reviewTake(best);
    const state: LineStatus = best?.issue ? 'Needs review' : !bestTake ? 'Needs audio' : bestTake.status === 'Unapproved' ? 'Awaiting approval' : 'Approved';
    const candidate = group?.takes.find(t => t.id === selection[group.folder]) || take;
    const gapUrl = group && candidate ? api + '?' + new URLSearchParams({
      gaps: '1', folder: group.folder, take: candidate.id, version: String(candidate.audioModifiedAt ?? candidate.date),
    }) : '';
    return { line, index, group, best, bestTake, take: candidate, state, gapUrl };
  });
  const urls = [...new Set(lines.map(row => row.gapUrl).filter(Boolean))];
  const { results, retry } = useGapChecks(shown ? urls : []);
  const pending = urls.filter(url => !results.has(url)).length;
  const unavailable = urls.filter(url => results.get(url) === null).length;
  const flagged = lines.filter(row => gapReason(results.get(row.gapUrl)));
  const flaggedJobs = flagged.filter(row => row.state === 'Awaiting approval' && !row.group?.issue);
  const flaggedJobCount = new Set(flaggedJobs.map(row => row.line)).size;
  const counts = { 'Audio problems': flagged.length, 'Needs audio': 0, 'Awaiting approval': 0, Approved: 0, 'Needs review': 0 };
  for (const row of lines) counts[row.state]++;
  const visible = lines.filter(row => (filter === 'All' || row.state === filter || (filter === 'Audio problems' && gapReason(results.get(row.gapUrl)))) && row.line.toLowerCase().includes(query.trim().toLowerCase()));
  const focused = visible.find(r => r.index === activeIndex) || visible[0];
  const noApproval = lines.filter(r => r.best?.issue || !r.best?.takes.some(t => t.status === 'Current approval')).map(r => r.index + 1);
  let runtime = 0;
  let approvedRuntime = 0;
  for (const row of lines) {
    const pause = row.index < lines.length - 1 ? script?.directions?.[row.index]?.pause ?? 0 : 0;
    runtime += (row.take?.duration ?? 0) + pause;
    if (row.state === 'Approved') approvedRuntime += (row.bestTake?.duration ?? 0) + pause;
  }
  const missing = lines.filter(row => row.state === 'Needs audio');
  const missingCount = new Set(missing.map(row => row.line)).size;
  const missingOrAwaiting = lines.filter(row => !row.group?.issue && (row.state === 'Needs audio' || row.state === 'Awaiting approval'));
  const missingOrAwaitingCount = new Set(missingOrAwaiting.map(row => row.line)).size;

  async function run(job: () => Promise<void>) {
    setWorking(true); setBusy(true); setStatus('');
    try { await job(); } catch (e) { setStatus(String(e)); }
    finally { setWorking(false); setBusy(false); }
  }
  function openEditor(edit: boolean) {
    audio.stop(); setStatus(''); setLineEdit(null);
    setTitle(edit && script ? script.title : '');
    setText(edit && script ? script.text : '');
    setPreset(edit && script ? script.voiceID : defaultVoiceID);
    setMode(edit ? 'edit' : 'new');
  }
  function updateScript(item: VoiceScript) {
    audio.stop(); setChecked([]); setCompareIndex(null); setLineEdit(null);
    setScripts(all => all.map(s => s.id === item.id ? item : s));
    setActiveIndex(i => Math.max(0, Math.min(item.sentences.length - 1, i)));
  }
  function save(inline = false) {
    if (inline && lineEdit) return changeRow('edit', lineEdit.index, lineEdit.value);
    return run(async () => {
      const item: VoiceScript = await post({ action: mode === 'edit' ? 'editScript' : 'addScript', id: script?.id,
        revision: script?.revision, title, text, voiceID });
      if (mode === 'edit') updateScript(item);
      else { setScripts(all => [item, ...all]); switchScript(item.id); }
      resetFilters(); setMode(null); setStatus('Script saved.');
    });
  }
  function changeGenerationSettings(voiceID: string, speed?: number) {
    if (!script) return;
    return run(async () => {
      const saved: VoiceScript = await post({ action: 'generationSettings', id: script.id, revision: script.revision, voiceID, speedOverride: speed });
      setScripts(all => all.map(s => s.id === saved.id ? saved : s));
    });
  }
  function changeRow(operation: 'insert' | 'up' | 'down' | 'remove' | 'split' | 'merge' | 'edit', index: number, value = '', cursor?: number) {
    if (!script) return;
    if (operation === 'remove' && !window.confirm('Remove sentence ' + (index + 1) + ' from this script? Its audio stays in the voice library.')) return;
    return run(async () => {
      audio.stop();
      const item: VoiceScript = await post({ action: 'changeRow', id: script.id, revision: script.revision, operation, index, value, cursor });
      updateScript(item);
      if (operation === 'insert') resetFilters();
      setStatus(operation === 'remove' ? 'Sentence removed.' : operation === 'insert' ? 'Sentence inserted.' : 'Script updated.');
    });
  }
  function insertForm() {
    if (!lineEdit?.insert) return null;
    return <form className="mt-3 space-y-2 rounded-lg border border-blue-200 bg-blue-50 p-3" onSubmit={e => {
      e.preventDefault(); void changeRow('insert', lineEdit.index, lineEdit.value);
    }}>
      <label htmlFor="new-line" className="block text-sm font-semibold">{lineEdit.index < 0 ? 'First sentence' : 'New sentence after ' + (lineEdit.index + 1)}</label>
      <textarea id="new-line" autoFocus rows={2} value={lineEdit.value} disabled={locked}
        onChange={e => setLineEdit({ ...lineEdit, value: e.target.value })} className="w-full rounded-lg border bg-white p-2" />
      <button className={button} disabled={locked || !lineEdit.value.trim()}>Insert sentence</button>{' '}
      <button type="button" className={button} disabled={locked} onClick={() => setLineEdit(null)}>Cancel</button>
    </form>;
  }
  type Row = (typeof lines)[number];
  function track(row?: Row) {
    return row?.group && row.take ? [{ folder: row.group.folder, take: row.take }] : [];
  }
  function audition(row: Row, context = false) {
    focusLine(row.index);
    const tracks = context ? lines.slice(Math.max(0, row.index - 1), row.index + 2).flatMap(r => track(r)) : track(row);
    if (tracks.length) audio.play((context ? 'context:' : 'line:') + row.index + ':' + row.take?.id, tracks);
  }
  function approvalTarget(row: Row) {
    if (audio.playing && (!audio.heard || !row.group?.takes.some(t => t.id === audio.heard))) return undefined;
    if (audio.lastAudition?.folder === row.group?.folder && audio.lastAudition) {
      return row.group?.takes.find(t => t.id === audio.lastAudition?.id);
    }
    return row.take;
  }
  function startRecording(row: Row, take = row.take) {
    if (!row.group || !take) return;
    audio.stop();
    focusLine(row.index);
    audio.play('line:' + row.index + ':' + take.id, [{ folder: row.group.folder, take }]);
  }
  function adjacentRecording(row: Row, forward: boolean, approvedLine?: string) {
    const playable = visible.filter(r => r.take && !r.group?.issue &&
      !(filter === 'Awaiting approval' && r.line === approvedLine));
    if (!forward) return playable.filter(r => r.index < row.index).at(-1);
    return playable.find(r => r.index > row.index) ??
      (approvedLine && filter === 'Awaiting approval' ? playable[0] : undefined);
  }
  function approve(row: Row, advance: boolean) {
    const take = approvalTarget(row);
    if (locked || !row.group || row.group.issue || !take) return;
    const { group } = row;
    const next = advance && adjacentRecording(row, true, row.line);
    const advancePlayback = () => {
      if (next) startRecording(next);
      else { audio.stop(); setStatus('Reached the end of the recordings in this view.'); }
    };
    if (take.status === 'Current approval') {
      if (advance) advancePlayback();
      return;
    }
    if (advance) audio.stop();
    return run(async () => {
      const result = await post({ action: 'approve', folder: group.folder, id: take.id });
      onGroup(result.group);
      setSelection(current => ({ ...current, [group.folder]: take.id }));
      setStatus('Approval saved.');
      if (advance) advancePlayback();
    });
  }
  function trashRecording(row: Row) {
    const take = approvalTarget(row);
    if (!script || locked || !row.group || row.group.issue || !take) return;
    audio.stop();
    const folder = row.group.folder;
    return run(async () => {
      const result = await post({ action: 'trashRecording', folder, id: take.id, expectedStatus: take.status });
      advanceAfterTrash.current = row.index;
      onGroup(result.group);
      setCompareIndex(null);
      setRemoved({ token: result.token, scriptID: script.id, index: row.index, line: row.line, takeID: take.id, filter, query });
    });
  }
  function undoLastQ() {
    if (locked || !removed || removed.scriptID !== script?.id) return;
    audio.stop();
    return run(async () => {
      const { group }: { group: VoiceGroup } = await post({ action: 'undoTrashRecording', token: removed.token });
      onGroup(group);
      setSelection(old => ({ ...old, [jobKey(script.voiceID, removed.line)]: group.folder, [group.folder]: removed.takeID }));
      const index = script.sentences[removed.index] === removed.line ? removed.index : script.sentences.indexOf(removed.line);
      setRemoved(null);
      if (index >= 0) {
        setFilter(removed.filter); setQuery(removed.query);
        focusAfterRestore.current = index;
      }
      setStatus(index >= 0 ? 'Restored the take for sentence ' + (index + 1) + '.' : 'Take restored to the voice library.');
    });
  }
  useEffect(() => {
    const index = focusAfterRestore.current;
    if (index === null || locked) return;
    if (!visible.some(row => row.index === index)) { resetFilters(); return; }
    focusAfterRestore.current = null;
    focusLine(index);
  });
  useEffect(() => {
    const from = advanceAfterTrash.current;
    if (from === null || locked) return;
    advanceAfterTrash.current = null;
    // Re-evaluate after the library update. Repeated lines can lose the same take.
    const next = visible.find(r => r.index > from && r.take && !r.group?.issue);
    if (next) startRecording(next);
  });
  function playFrom(index: number) {
    if (!script) return;
    if (audio.playing === 'script') { audio.stop(); return; }
    const playlist: ReviewTrack[] = [];
    let gap: Row | undefined;
    for (const row of lines.slice(index)) {
      const [recording] = track(row);
      if (!recording || row.group?.issue) { gap = row; break; }
      playlist.push({ ...recording, pauseAfter: row.index < lines.length - 1 ? script.directions?.[row.index]?.pause : 0,
        onStart: () => focusLine(row.index) });
    }
    const finish = () => {
      if (gap) { focusLine(gap.index); setStatus('Playback stopped at sentence ' + (gap.index + 1) + '. Check its audio to continue.'); }
    };
    // Reveal every sentence before following the full-script playhead.
    if (filter !== 'All' || query) resetFilters();
    if (playlist.length) audio.play('script', playlist, false, 0, finish); else finish();
  }
  function saveAndHear() {
    if (!script || !lineEdit) return;
    const index = lineEdit.index;
    return run(async () => {
      const updated: VoiceScript = await post({ action: 'changeRow', id: script.id, revision: script.revision, operation: 'edit', index, value: lineEdit.value });
      updateScript(updated); resetFilters(); setStatus('Wording saved. Preparing audio…');
      const result = await post({ action: 'hearSentence', text: updated.sentences[index], voiceID: updated.voiceID, numStepOverride: steps, speedOverride: updated.speed });
      onGroup(result.group);
      const take = (result.group as VoiceGroup).takes.find(t => t.id === result.id);
      if (!take) throw Error('Saved recording unavailable.');
      setSelection(old => ({ ...old, [result.group.folder]: take.id }));
      audio.play('line:' + index + ':' + take.id, [{ folder: result.group.folder, take }]);
      setStatus(result.reused ? 'Playing the saved recording.' : 'Playing the newly generated take.');
    });
  }
  function exportWav() {
    if (!script) return;
    return run(async () => {
      setStatus('Preparing approved WAV…');
      const res = await fetch(api, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'exportWav', id: script.id, revision: script.revision }) });
      if (!res.ok) throw Error((await res.json()).error);
      const url = URL.createObjectURL(await res.blob());
      const link = document.createElement('a'); link.href = url; link.download = script.title + '.wav'; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 60000); setStatus('Approved WAV exported.');
    });
  }
  function batch(rows: Row[], regenerate: boolean | 'awaiting-only', skipApproved = false, notification?: string) {
    if (!script) return;
    void queue.enqueue(rows.filter(r => !r.group?.issue).map(r => ({ text: r.line, voiceID: script.voiceID, regenerate: regenerate === 'awaiting-only' ? r.state === 'Awaiting approval' : regenerate, skipApproved, numStepOverride: steps, speedOverride: script.speed })), notification && `${notification} · ${script.title}`);
  }
  useEffect(() => {
    if (!busy && shown && scrollTarget.current !== null) {
      const row = document.getElementById('review-line-' + scrollTarget.current);
      if (row) centerSentence(row);
      scrollTarget.current = null;
    }
  }, [busy, selected, shown]);
  useEffect(() => {
    if (!shown || locked || mode || lineEdit || replaceOpen || versionsOpen) return;
    function keydown(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing || e.repeat || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey ||
          !(e.target instanceof HTMLElement) || e.target.isContentEditable || e.target.closest('input,textarea,select,[role="textbox"]')) return;
      const pos = visible.findIndex(r => r.index === activeIndex);
      const row = visible[pos] || visible[0];
      if (!row) return;
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        const next = adjacentRecording(row, e.key === 'ArrowRight');
        if (next) startRecording(next);
      } else if (e.key === '1') {
        e.preventDefault(); startRecording(row, approvalTarget(row) ?? row.take);
      } else if (e.key === '2') {
        e.preventDefault(); void approve(row, true);
      } else if (e.key.toLowerCase() === 'q') {
        e.preventDefault(); void trashRecording(row);
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const next = Math.max(0, Math.min(visible.length - 1, pos + (e.key === 'ArrowDown' ? 1 : -1)));
        audio.stop(); focusLine(visible[next].index);
      } else if (e.code === 'Space' && !e.target.closest('button,a,summary')) {
        e.preventDefault(); audition(row);
      } else if (e.key.toLowerCase() === 'a') { e.preventDefault(); void approve(row, false); }
    }
    document.addEventListener('keydown', keydown);
    return () => document.removeEventListener('keydown', keydown);
  });
  function sentenceWorkspace(row: Row) {
    if (!script) return null;
    const { line, index: i, group, take } = row;
    const key = jobKey(script.voiceID, line);
    const alternatives = groups.filter(g => g.narration === line && !g.issue && g.takes.length);
    const freshGroup = alternatives.find(g => g.takes.some(t => t.id === queue.fresh[key]));
    const fresh = freshGroup?.takes.find(t => t.id === queue.fresh[key]);
    const lineKey = 'line:' + i + ':' + take?.id;
    const approved = group?.takes.find(t => t.status === 'Current approval');
    const number = (id?: string) => group && id ? group.takes.length - group.takes.findIndex(t => t.id === id) : 0;
    const heard = group?.takes.find(t => t.id === audio.heard && audio.playing);
    const target = approvalTarget(row);
    const compareSide = compareIndex === i && target && audio.lastAudition?.key === 'compare:' + i + ':' + target.id
      ? pair.indexOf(target.id) : -1;
    const differentAudition = heard && heard.id !== take?.id;
    return <aside key={script.id + ':' + i} aria-label="Sentence workspace" className="min-h-0 min-w-0 space-y-3 rounded-xl border border-blue-200 bg-white p-3 lg:overflow-y-auto">
      <div className="flex items-center justify-between gap-2"><h3 className="font-semibold">Sentence {i + 1} of {lines.length}</h3>
      <button className={button} disabled={!!lineEdit} onClick={() => playFrom(i)}>{audio.playing === 'script' ? 'Stop script playback' : 'Play from here'}</button></div>
      <div className="min-w-0 flex-1">{lineEdit?.index === i && !lineEdit.insert ? <form className="space-y-2" onSubmit={e => { e.preventDefault(); void save(true); }}>
        <label className="block text-xs font-semibold text-slate-600" htmlFor="edit-line">Edit sentence {i + 1}</label>
        <textarea ref={editor} id="edit-line" autoFocus rows={3} value={lineEdit.value} disabled={locked} onChange={e => setLineEdit({ index: i, value: e.target.value })}
          className="w-full rounded-lg border border-blue-300 p-3 leading-relaxed focus:outline-blue-600" />
        <button className={button} disabled={locked || !lineEdit.value.trim()}>Save sentence</button>{' '}
        <button type="button" className={button} disabled={locked || !lineEdit.value.trim()} onClick={saveAndHear}>Save &amp; hear</button>{' '}
        <button className={button} type="button" disabled={locked} onClick={() => changeRow('split', i, lineEdit.value, editor.current?.selectionStart)}>Split at cursor</button>{' '}
        <button className={button} type="button" disabled={locked} onClick={() => setLineEdit(null)}>Cancel</button>
      </form> : <><div className="mb-3 space-y-2"><p className="text-lg leading-relaxed">{line}</p>
        <div className="flex shrink-0 flex-wrap items-center gap-1">
        <button className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-slate-600 hover:bg-blue-50 hover:text-blue-700"
          disabled={locked || !!lineEdit} aria-label={'Edit sentence ' + (i + 1)} onClick={() => {
            const range = ranges[i];
            if (!range) { openEditor(true); return; }
            audio.stop(); setLineEdit({ index: i, value: script.text.slice(range.from, range.to) });
          }}><Pencil size={13}/>Edit</button>
        {([{ op: 'insert', label: 'Insert after sentence', Icon: Plus }, { op: 'up', label: 'Move up sentence', Icon: ArrowUp },
          { op: 'down', label: 'Move down sentence', Icon: ArrowDown }, { op: 'merge', label: 'Merge with next sentence', Icon: Combine }, { op: 'remove', label: 'Remove sentence', Icon: Trash2 }] as const).map(({ op, label, Icon }) =>
          <button key={op} type="button" aria-label={label + ' ' + (i + 1)} title={label + ' ' + (i + 1)}
            className="rounded-md p-1.5 text-slate-600 hover:bg-slate-100 disabled:opacity-25"
            disabled={locked || !!lineEdit || (op === 'up' && i === 0) || ((op === 'down' || op === 'merge') && i === lines.length - 1)}
            onClick={() => op === 'insert' ? setLineEdit({ index: i, value: '', insert: true }) : changeRow(op, i)}><Icon size={15}/></button>)}
        </div></div>
      <div className="flex flex-wrap items-center gap-3 text-sm text-gray-600">
        {take && <div className="w-full rounded-lg bg-slate-50 p-2 text-sm"><strong>{heard ? 'Playing' : 'Selected'} take {number((heard || take).id)}</strong> · {(heard || take).status}
          <span className="ml-2">{takeSettings(heard || take)}</span>
          {differentAudition && <span className="ml-2">Selected take {number(take.id)} · {take.status}</span>}
          <span className="ml-2 text-slate-600">{approved ? 'Approved take ' + number(approved.id) : 'No current approval'}</span>
          {approved && take.id !== approved.id && <span className="block text-xs text-slate-500">Runtime change from approved take: {(take.duration - approved.duration).toFixed(2)} s</span>}</div>}
        <button type="button" className={button} disabled={locked || queue.keys.includes(key) || group?.issue || !presets.some(p => p.id === script.voiceID)}
          onClick={() => batch([row], Boolean(take))}>
          {queue.keys.includes(key) ? 'Queued…' : take ? 'Regenerate sentence' : 'Generate sentence'}
        </button>
        {group && take && <>
          {alternatives.length > 1 && <select aria-label="Recorded voice" value={group.folder} className="max-w-full rounded-lg border bg-white p-2" onChange={e => {
            const folder = e.target.value;
            audio.stop(); setCompareIndex(null);
            setSelection(current => ({ ...current, [key]: folder }));
          }}>{alternatives.map(g => <option key={g.folder} value={g.folder}>{g.voice}</option>)}</select>}
          {group.takes.length > 1 && <select aria-label={'Recording for sentence ' + (i + 1)} value={take.id}
            className="max-w-full rounded-lg border bg-white px-2 py-1.5 text-sm" onChange={e => {
              audio.stop();
              const id = e.target.value;
              setSelection(current => ({ ...current, [group.folder]: id }));
            }}>
            {group.takes.map((version, n) => <option key={version.id} value={version.id}>
              Take {group.takes.length - n} · {takeSettings(version)} · {version.status}
            </option>)}
          </select>}
          <button type="button" className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:border-blue-300" onClick={() => audition(row)}>
            {audio.playing === lineKey ? <Pause className="mr-1 inline" size={13}/> : <Play className="mr-1 inline" size={13}/>}
            {audio.playing === lineKey ? 'Pause' : 'Play sentence'} <span className="tabular-nums text-slate-500">{takeDuration(take.duration)}</span></button>
          <button className={button} onClick={() => startRecording(row, approvalTarget(row) ?? take)}>Replay</button>
          <button className={button} onClick={() => audition(row, true)}>{audio.playing === 'context:' + i + ':' + take.id ? 'Pause context' : 'Play in context'}</button>
          {freshGroup && fresh && fresh.id !== take.id && <button className={button} onClick={() => {
            setSelection(current => ({ ...current, [key]: freshGroup.folder, [freshGroup.folder]: fresh.id }));
            audio.play('line:' + i + ':' + fresh.id, [{ folder: freshGroup.folder, take: fresh }]);
          }}>Play new take</button>}
          {group.takes.length > 1 && <button className={button} onClick={() => {
            audio.stop(); setCompareIndex(compareIndex === i ? null : i);
            setPair([take.id, group.takes.find(t => t.id !== take.id)!.id]);
          }}>Compare takes</button>}
          {target && target.status !== 'Current approval' && <>
            {compareSide < 0 && <button className={button} disabled={locked || group.issue} onClick={() => approve(row, false)}>Approve take {number(target.id)}</button>}
            <button className="rounded-lg bg-blue-700 px-3 py-2 text-sm font-semibold text-white hover:bg-blue-800 disabled:opacity-40" disabled={locked || group.issue} onClick={() => approve(row, true)}>Approve take {number(target.id)} and play next</button>
          </>}
          {compareIndex === i && group.takes.length > 1 && <div className="grid w-full gap-3 rounded-lg bg-slate-100 p-3 sm:grid-cols-2">
            {pair.map((id, side) => {
              const version = group.takes.find(t => t.id === id);
              const label = side ? 'B' : 'A';
              return <div key={label} className="min-w-0 space-y-2"><strong>Take {label}</strong><select aria-label={'Take ' + label} className="w-full rounded border p-1" value={id}
                onChange={e => { const value = e.target.value; audio.stop(); setPair(old => side ? [old[0], value] : [value, old[1]]); }}>
                {group.takes.map((t, n) => <option key={t.id} disabled={pair[1 - side] === t.id} value={t.id}>Take {group.takes.length - n} · {t.status}</option>)}</select>
                {version && <div className="text-xs text-slate-600">{takeSettings(version)}</div>}
                <button className={button} disabled={!version} onClick={() => version && audio.play('compare:' + i + ':' + id, [{ folder: group.folder, take: version }], true)}>
                  {audio.playing === 'compare:' + i + ':' + id ? 'Pause' : 'Play'} {label}</button>
              {compareSide === side && target?.status !== 'Current approval' && <button className={button} disabled={locked || group.issue}
                onClick={() => approve(row, false)}>Approve take {label}</button>}</div>;
            })}
          </div>}
        </>}
      </div>{lineEdit?.insert && lineEdit.index === i && insertForm()}</>}</div>
      {group && take?.hasTranscript && <details><summary className="cursor-pointer text-sm font-medium">Transcript</summary><TranscriptCheck key={take.id} folder={group.folder} id={take.id}
        seek={start => audio.play('word:' + take.id + ':' + start, track(row), false, start)}/></details>}
      <details><summary className="cursor-pointer text-sm font-medium">Delivery notes and pause</summary><Delivery key={script.revision + ':' + i} direction={script.directions?.[i]} busy={locked || !!lineEdit} save={(note, pause) => run(async () => {
        updateScript(await post({ action: 'direction', id: script.id, revision: script.revision, index: i, note, pause })); setStatus('Delivery saved.');
      })}/></details>
      </aside>;
  }

  return <section className="flex flex-col gap-2 rounded-xl border border-slate-200 bg-white p-3 lg:h-full lg:min-h-0 lg:overflow-y-auto">
    <div className="flex flex-wrap items-center gap-3"><h2 className="text-lg font-semibold tracking-tight">Script review</h2>
      {scripts.length > 0 && <select aria-label="Saved script" className="w-full min-w-0 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm sm:w-80" disabled={locked || !!mode || !!lineEdit} value={selected}
        onChange={e => { switchScript(e.target.value); }}>
        {scripts.map(s => <option key={s.id} value={s.id}>{s.title}</option>)}</select>}
      {script && !mode && <>
        <span className="text-xs text-slate-600">{counts.Approved}/{lines.length} approved · {formatRuntime(approvedRuntime)} approved · {formatRuntime(runtime)} total</span>
        <progress className="h-1.5 w-16 accent-emerald-600" aria-label="Sentence approvals" value={counts.Approved} max={lines.length || 1} />
        <button className={button} disabled={locked || !!lineEdit} onClick={() => openEditor(true)}>Edit script</button>
      </>}
      <button className={button} disabled={locked || !!mode || !!lineEdit} onClick={() => openEditor(false)}><Plus className="mr-1 inline" size={15}/>Add script</button>
      {script && !mode && <div className="ml-auto flex items-center gap-2">
        <details className="relative"><summary className={button + ' cursor-pointer'}>Shortcuts</summary>
          <div className="absolute right-0 z-20 mt-1 w-64 space-y-1 rounded-lg border bg-white p-3 text-sm shadow-lg">
            <p>← / → Previous / next audio</p><p>1 Replay · Space Play / pause</p><p>2 Approve and play next</p><p>Q Trash and play next</p><p>↑ / ↓ Navigate · A Approve</p>
          </div>
        </details>
        <details className="relative"><summary className={button + ' cursor-pointer'}>More</summary>
          <div className="absolute right-0 z-20 mt-1 grid w-52 gap-1 rounded-lg border bg-white p-2 shadow-lg" onClick={e => {
            if (e.target instanceof Element && e.target.closest('button')) e.currentTarget.closest('details')?.removeAttribute('open');
          }}>
        <button className={button} disabled={locked || !!lineEdit} onClick={() => setVersionsOpen(!versionsOpen)}>Versions</button>
        <button className={button} disabled={locked || !lines.length} onClick={() => noApproval.length ? setStatus('Approve sentences ' + noApproval.join(', ') + ' before exporting.') : exportWav()}>Export approved WAV</button>
        <button className={button} disabled={locked || !!lineEdit} onClick={() => setReplaceOpen(!replaceOpen)}>Find and replace</button>
        {script.canUndo && <button className={button} disabled={locked || !!lineEdit} onClick={() => run(async () => {
          updateScript(await post({ action: 'undoScript', id: script.id, revision: script.revision })); setReplaceOpen(false); setStatus('Last script change undone.');
        })}>Undo last change</button>}
        <button className={button} disabled={locked || !!lineEdit || !checked.length} onClick={() => {
          batch(lines.filter(r => checked.includes(r.index)), true, false, 'Regenerate selected takes'); setChecked([]);
        }}>Regenerate selected ({checked.length})</button>
          </div>
        </details>
      </div>}
    </div>
    {!mode && !scripts.length && <p className="text-sm text-slate-600">Add a narration script to generate missing audio and review its sentences in order.</p>}
    {mode && <form className="space-y-4 rounded-xl border border-blue-100 bg-slate-50 p-5" onSubmit={e => { e.preventDefault(); void save(); }}>
      <h3 className="flex items-center gap-2 text-lg font-semibold"><FileText size={18}/>{mode === 'edit' ? 'Edit script' : 'New script'}</h3>
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_17rem]">
        <div><label htmlFor="full-script" className="mb-2 block text-sm font-medium">Full narration script</label>
          <textarea id="full-script" rows={10} autoFocus className="w-full resize-y rounded-lg border bg-white p-4 text-base leading-7 focus:outline-blue-600" placeholder="Paste your full narration here" value={text} disabled={locked} onChange={e => setText(e.target.value)} />
        </div>
        <div className="space-y-4"><label className="block text-sm font-medium" htmlFor="script-title">Script title
          <input id="script-title" placeholder="Script title (optional)" className="mt-2 w-full rounded-lg border bg-white p-2 font-normal" value={title} disabled={locked} onChange={e => setTitle(e.target.value)} /></label>
          <label className="block text-sm font-medium">Voice preset<select aria-label="Script voice preset" className="mt-2 w-full rounded-lg border bg-white p-2 font-normal" value={voiceID || ''} disabled={locked} onChange={e => setPreset(e.target.value)}>
            {!presets.some(p => p.id === voiceID) && <option value={voiceID}>{voiceID || 'Choose an enabled preset'}</option>}
            <VoicePresetOptions presets={presets} defaultVoiceID={defaultVoiceID} /></select></label>
          <div className="flex flex-wrap gap-2"><button className="rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-800 disabled:opacity-40" disabled={locked || !text.trim() || !voiceID}>{mode === 'edit' ? 'Save changes' : 'Save script and split into sentences'}</button>
            <button type="button" className={button} disabled={locked} onClick={() => setMode(null)}>Cancel</button></div>
        </div>
      </div>
    </form>}
    {script && !mode && <>
      <section aria-label="Script overview" className="rounded-xl border border-slate-200 bg-white">
        <div className="grid min-w-0 items-end gap-2 rounded-xl bg-slate-50 px-3 py-2 sm:grid-cols-2 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)_auto_auto]">
        <label className="grid min-w-0 gap-1.5 text-xs font-semibold text-slate-600">Generation voice
          <select className="h-9 w-full min-w-0 rounded-lg border border-slate-300 bg-white px-2 text-sm font-normal text-slate-900" value={script.voiceID} disabled={locked || !!lineEdit || !!queue.keys.length}
            onChange={e => changeGenerationSettings(e.target.value, script.speed)}>
            {!presets.some(p => p.id === script.voiceID) && <option value={script.voiceID}>{script.voiceID} (unavailable)</option>}
            <VoicePresetOptions presets={presets} defaultVoiceID={defaultVoiceID} />
          </select>
        </label>
        <label className="grid min-w-0 gap-1.5 text-xs font-semibold text-slate-600">Generation speed
          <select className="h-9 w-full min-w-0 rounded-lg border border-slate-300 bg-white px-2 text-sm font-normal text-slate-900" value={script.speed ?? ''} disabled={locked || !!lineEdit || !!queue.keys.length}
            onChange={e => changeGenerationSettings(script.voiceID, e.target.value ? Number(e.target.value) : undefined)}>
            <option value="">Preset default · {presets.find(p => p.id === script.voiceID)?.speed ?? 1}×</option>
            {Array.from({ length: 31 }, (_, i) => (10 + i) / 20).map(speed => <option key={speed} value={speed}>{speed.toFixed(2)}×</option>)}
          </select>
        </label>
        <label className="grid min-w-0 gap-1.5 text-xs font-semibold text-slate-600">Generation steps
          <select className="h-9 w-full min-w-0 rounded-lg border border-slate-300 bg-white px-2 text-sm font-normal text-slate-900" value={steps ?? ''} onChange={e => setSteps(e.target.value ? Number(e.target.value) : undefined)}>
            <option value="">Preset default{presets.find(p => p.id === script.voiceID)?.numStep ? ' · ' + presets.find(p => p.id === script.voiceID)?.numStep : ''}</option>
            {Array.from({ length: 57 }, (_, i) => i + 8).map(n => <option key={n} value={n}>{n}</option>)}
          </select>
        </label>
        <button className="h-9 rounded-lg bg-blue-700 px-4 text-sm font-semibold text-white hover:bg-blue-800 disabled:opacity-40" disabled={locked || !!lineEdit || !missingCount} onClick={() => batch(missing, false, false, 'Generate missing takes')}>Generate missing takes ({missingCount})</button>
        <button type="button" className="h-9 rounded-lg border border-blue-200 bg-white px-3 text-sm font-semibold text-blue-700 hover:bg-blue-50 disabled:opacity-40"
          title="Generate missing audio and create a new take for each sentence awaiting approval"
          disabled={locked || !!lineEdit || !!queue.keys.length || !missingOrAwaitingCount || !presets.some(p => p.id === script.voiceID)}
          onClick={() => batch(missingOrAwaiting, 'awaiting-only', true, 'Generate missing + awaiting')}>Generate missing + awaiting ({missingOrAwaitingCount})</button>
        </div>
      </section>
      {versionsOpen && <ScriptVersions key={script.id} script={script} busy={locked} save={name => run(async () => {
        updateScript(await post({ action: 'namedVersion', id: script.id, revision: script.revision, name })); setStatus('Version saved.');
      })} restore={restoreID => run(async () => {
        updateScript(await post({ action: 'namedVersion', id: script.id, revision: script.revision, restoreID })); resetFilters(); setStatus('Version restored.');
      })}/>}
      {replaceOpen && <FindReplace script={script} busy={locked} close={() => setReplaceOpen(false)} apply={(find, replacement) => run(async () => {
        updateScript(await post({ action: 'replaceText', id: script.id, revision: script.revision, find, replacement }));
        setReplaceOpen(false); resetFilters(); setStatus('Replacements saved.');
      })}/>}
      {removed?.scriptID === script.id && <div className="flex items-center gap-3 text-sm">
        <span role="status">Sentence {removed.index + 1} · Take moved to Trash.</span>
        <button className={button} disabled={locked || !!lineEdit} aria-label={'Undo removal for sentence ' + (removed.index + 1)} onClick={undoLastQ}>Undo</button>
      </div>}
      {status && <p role="status" className="text-sm">{status}</p>}
      {queue.message && <p role="status" className="text-sm text-slate-600">{queue.keys.length ? queue.keys.length + ' queued · ' : ''}{queue.message}</p>}
      {queue.notificationError && <p role="status" className="text-sm text-amber-800">{queue.notificationError}</p>}
      {audio.error && <p role="alert">{audio.error}</p>}
      <div className="grid min-h-0 gap-3 lg:flex-1 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] lg:grid-rows-[minmax(0,1fr)]">
      <div className="flex min-h-0 min-w-0 flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <input disabled={locked || !!lineEdit} aria-label="Search script sentences" placeholder="Search this script…" className="w-full rounded-lg border px-3 py-2 sm:max-w-xs" value={query} onChange={e => setQuery(e.target.value)} />
        <div aria-label="Sentence status" role="group" className="flex flex-wrap gap-2">
          {(['All', 'Needs audio', 'Awaiting approval', 'Approved', 'Needs review', 'Audio problems'] as const).map(label =>
            <button key={label} disabled={locked || !!lineEdit} aria-pressed={filter === label} onClick={() => setFilter(label)}
              className={'rounded-full px-3 py-1.5 text-sm font-medium ' + (filter === label ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200')}>
              {label} · {label === 'All' ? lines.length : counts[label]}{label === 'Audio problems' && pending > 0 ? '…' : ''}</button>)}
        </div>
      </div>
      {filter === 'Audio problems' && <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
        <span>Shows opening silence or an internal pause longer than 0.40 s.
        {pending > 0 && ` Checking recordings (${urls.length - pending}/${urls.length})…`}
        {unavailable > 0 && <> {unavailable} could not be checked. <button className="underline" onClick={retry}>Retry</button></>}
        {' '}Batch regeneration skips approved sentences.</span>
        <button type="button" className={button}
          title="Generate a new take for every flagged sentence awaiting approval in this script, including those outside the search."
          disabled={locked || !!lineEdit || pending > 0 || !!queue.keys.length || !flaggedJobCount || !presets.some(p => p.id === script.voiceID)}
          onClick={() => batch(flaggedJobs, true, true, 'Regenerate flagged unapproved')}>Regenerate flagged unapproved ({flaggedJobCount})</button>
      </div>}
      <ol aria-label="Script sentences" className="max-h-[62vh] min-h-0 divide-y overflow-auto lg:max-h-none lg:flex-1 rounded-xl border border-slate-200">{visible.map(r =>
        <li id={'review-line-' + r.index} key={r.index} tabIndex={0} aria-current={focused?.index === r.index ? 'step' : undefined}
          className={'flex items-start gap-3 border-l-2 p-3 ' + (focused?.index === r.index ? 'border-l-blue-600 bg-blue-50' : 'border-l-transparent')}
          onFocus={() => { if (!lineEdit) setActiveIndex(r.index); }}>
          <input type="checkbox" className="mt-1.5" aria-label={'Select sentence ' + (r.index + 1)} checked={checked.includes(r.index)} disabled={locked || !!lineEdit || r.group?.issue}
            onChange={e => setChecked(all => e.target.checked ? [...all, r.index] : all.filter(n => n !== r.index))}/>
          <button type="button" disabled={!!lineEdit} className="min-w-0 flex-1 text-left" onClick={() => { audio.stop(); setActiveIndex(r.index); }}>
            <span className="text-xs font-semibold text-slate-500">Sentence {r.index + 1} · {r.take ? r.take.duration.toFixed(1) + ' s' : 'No audio'}</span>
            <span className="my-1 block">{r.line}</span><span className={'rounded-full px-2 py-0.5 text-xs ' + statusStyles[r.state]}>{r.state}</span>
            {r.take && r.group?.voiceID !== script.voiceID &&
              <span className="mt-1 block text-xs text-slate-600">Recorded with {r.group?.voice}</span>}
            {filter === 'Audio problems' && <span className="mt-1 block text-xs text-rose-800">
              {gapReason(results.get(r.gapUrl))} · Trailing silence {results.get(r.gapUrl)?.trailing.toFixed(2)} s
            </span>}
          </button>
          {filter === 'Audio problems' && (results.get(r.gapUrl)?.middle ?? 0) > 0.4 &&
            <button className={button} disabled={locked || !!lineEdit} onClick={() => {
              audio.stop(); focusLine(r.index);
              audio.play('gap:' + r.index, track(r), false, Math.max(0, results.get(r.gapUrl)!.offset - 0.35));
            }}>Hear gap</button>}
          </li>)}</ol></div>
      {focused && sentenceWorkspace(focused)}</div>
      {!lines.length && (lineEdit?.insert ? insertForm() : <button className={button} disabled={locked} onClick={() => setLineEdit({ index: -1, value: '', insert: true })}>Add first sentence</button>)}
      {!!lines.length && !visible.length && !(filter === 'Audio problems' && pending) && <div className="text-sm text-slate-600">No sentences match these filters. <button className={button} onClick={resetFilters}>Clear filters</button></div>}
    </>}
    {(!script || mode) && status && <p role="status" className="text-sm">{status}</p>}
  </section>;
}
