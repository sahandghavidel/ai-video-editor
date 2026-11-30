export function isEnglishVoicePreset(preset: { enabled: boolean; language: string; provider: string }) {
  return preset.enabled && preset.language === 'en' &&
    (preset.provider === 'omnivoice' || preset.provider === 'omnivoice-lora');
}
