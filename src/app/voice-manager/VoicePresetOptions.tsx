export type ReviewPreset = { id: string; name: string; provider: string; numStep?: number; speed?: number };

export default function VoicePresetOptions({ presets, defaultVoiceID }: { presets: ReviewPreset[]; defaultVoiceID: string }) {
  return (['omnivoice', 'omnivoice-lora'] as const).map(provider => {
    const voices = presets.filter(p => p.provider === provider);
    return voices.length > 0 && <optgroup key={provider} label={provider === 'omnivoice' ? 'OmniVoice' : 'OmniVoice LoRA'}>
      {voices.map(p => <option key={p.id} value={p.id}>{p.name}{p.id === defaultVoiceID ? ' (default)' : ''}</option>)}
    </optgroup>;
  });
}
