import type { VoiceGroup } from './voice-manager';

export function reviewTake(group?: VoiceGroup) {
  return group?.takes.find(t => t.status === 'Current approval')
    ?? group?.takes.find(t => t.status === 'Previously approved')
    ?? group?.takes[0];
}

function rank(group: VoiceGroup) {
  if (group.issue) return 0;
  switch (reviewTake(group)?.status) {
    case 'Current approval': return 4;
    case 'Previously approved': return 3;
    case 'Unapproved': return 2;
    default: return -1;
  }
}

// The script preset breaks ties and supplies the voice for new generations.
export function sentenceMatches(groups: VoiceGroup[], voiceID?: string) {
  const matches = new Map<string, VoiceGroup>();
  for (const group of groups) {
    if (!group.voiceID || (!group.takes.length && !group.issue)) continue;
    const current = matches.get(group.narration);
    if (current) {
      const priority = rank(group) - rank(current)
        || Number(group.voiceID === voiceID) - Number(current.voiceID === voiceID)
        || (reviewTake(group)?.date ?? 0) - (reviewTake(current)?.date ?? 0)
        || group.folder.localeCompare(current.folder);
      if (priority <= 0) continue;
    }
    matches.set(group.narration, group);
  }
  return matches;
}
