'use client';

import { CAPTION_POSITIONS, CAPTION_PRESETS, type AspectRatio, type CaptionPreset, type CaptionSettingsDto, type ClipFit } from '@clipo/shared-types';
import { cn } from '@/lib/utils';

export const ASPECT_LABEL: Record<AspectRatio, string> = { '9:16': '9:16 vertical', '1:1': '1:1 square', '16:9': '16:9 wide' };
export const PRESET_LABEL: Record<CaptionPreset, string> = {
  minimal: 'Minimal',
  bold: 'Bold',
  podcast: 'Podcast',
  highlighted: 'Highlighted word',
  karaoke: 'Karaoke',
  clean: 'Clean',
};
const FIT_LABEL: Record<ClipFit, string> = { fill: 'Crop to fill (follows faces)', blur: 'Fit whole picture on blur' };

const selectClass = 'h-10 w-full rounded-md border border-line bg-surface px-2 text-sm';

export interface Look {
  aspect: AspectRatio;
  fit: ClipFit;
  captions: CaptionSettingsDto;
}

/** Shape, framing and caption style: the choices that decide how a clip looks. Shared by "create" and "edit". */
export function LookControls({ look, onChange, idPrefix }: { look: Look; onChange: (look: Look) => void; idPrefix: string }) {
  const set = (patch: Partial<Look>) => onChange({ ...look, ...patch });
  const setCaptions = (patch: Partial<CaptionSettingsDto>) => set({ captions: { ...look.captions, ...patch } });
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <label className="space-y-1 text-sm" htmlFor={`${idPrefix}-aspect`}>
        <span className="label">Shape</span>
        <select id={`${idPrefix}-aspect`} className={selectClass} value={look.aspect} onChange={(e) => set({ aspect: e.target.value as AspectRatio })} data-testid="look-aspect">
          {(Object.keys(ASPECT_LABEL) as AspectRatio[]).map((a) => (
            <option key={a} value={a}>{ASPECT_LABEL[a]}</option>
          ))}
        </select>
      </label>
      <label className="space-y-1 text-sm" htmlFor={`${idPrefix}-fit`}>
        <span className="label">Framing</span>
        <select id={`${idPrefix}-fit`} className={selectClass} value={look.fit} onChange={(e) => set({ fit: e.target.value as ClipFit })} data-testid="look-fit">
          {(Object.keys(FIT_LABEL) as ClipFit[]).map((f) => (
            <option key={f} value={f}>{FIT_LABEL[f]}</option>
          ))}
        </select>
      </label>
      <label className="flex items-center gap-2 text-sm sm:col-span-2">
        <input type="checkbox" checked={look.captions.enabled} onChange={(e) => setCaptions({ enabled: e.target.checked })} data-testid="look-captions-on" />
        <span>Burn captions into the video</span>
      </label>
      {look.captions.enabled && (
        <>
          <label className="space-y-1 text-sm" htmlFor={`${idPrefix}-preset`}>
            <span className="label">Caption style</span>
            <select id={`${idPrefix}-preset`} className={selectClass} value={look.captions.preset} onChange={(e) => setCaptions({ preset: e.target.value as CaptionPreset })} data-testid="look-preset">
              {CAPTION_PRESETS.map((p) => (
                <option key={p} value={p}>{PRESET_LABEL[p]}</option>
              ))}
            </select>
          </label>
          <label className="space-y-1 text-sm" htmlFor={`${idPrefix}-position`}>
            <span className="label">Position</span>
            <select id={`${idPrefix}-position`} className={cn(selectClass, 'capitalize')} value={look.captions.position} onChange={(e) => setCaptions({ position: e.target.value as CaptionSettingsDto['position'] })} data-testid="look-position">
              {CAPTION_POSITIONS.map((p) => (
                <option key={p} value={p}>{p}</option>
              ))}
            </select>
          </label>
        </>
      )}
    </div>
  );
}
