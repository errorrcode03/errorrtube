import React from 'react';
import { Tv, Maximize2 } from 'lucide-react';
import { useTv } from '../tv/TvProvider';
import FireTvUpdateSettings from './FireTvUpdateSettings';

/**
 * TV display calibration: an adjustable overscan-safe inset.
 *
 * Some TVs crop the outer 2-5% of the picture ("overscan"). The inset is stored
 * per device and applied to nav/content/player overlays through CSS variables,
 * never by padding the body (which would shrink the video canvas).
 */
export default function TvDisplaySettings() {
  const { isTv, overscan, setOverscan } = useTv();
  if (!isTv) return null;

  const update = (axis, value) => {
    const clamped = Math.max(0, Math.min(8, Number(value)));
    setOverscan({ ...overscan, [axis]: Math.round(clamped * 10) / 10 });
  };

  // The remote contract hands Left/Right to a focused slider. Handle them
  // explicitly instead of relying on the WebView's native range default so the
  // inset always moves by one step per press.
  const handleSliderKey = (axis) => (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    event.stopPropagation();
    const delta = event.key === 'ArrowRight' ? 0.5 : -0.5;
    update(axis, Number(overscan[axis]) + delta);
  };

  return (
    <>
      <section
        aria-label="TV display overscan"
      className="mt-5 rounded-xl border border-[#242434] bg-[#0d0d12] p-3.5"
      data-tv-scope="tv-display-settings"
    >
      <div className="flex items-center gap-2 mb-2.5">
        <Tv className="w-4 h-4 text-red-500" />
        <h4 className="text-xs font-bold uppercase tracking-wider text-neutral-300">
          TV display safe area
        </h4>
      </div>
      <p className="text-[11px] text-neutral-400 leading-snug mb-3">
        If the TV cuts off edges of the interface, increase the inset. The video
        itself keeps its full size; only buttons, subtitles and overlays move
        inward.
      </p>
      <div className="space-y-2.5">
        <label className="block">
          <span className="flex items-center justify-between text-[11px] font-semibold text-neutral-300 mb-1">
            <span className="flex items-center gap-1.5">
              <Maximize2 className="w-3.5 h-3.5 text-neutral-500" />
              Horizontal inset
            </span>
            <span className="font-mono text-red-300">{overscan.x.toFixed(1)}%</span>
          </span>
          <input
            type="range"
            min={0}
            max={8}
            step={0.5}
            value={overscan.x}
            onChange={(event) => update('x', event.target.value)}
            onKeyDown={handleSliderKey('x')}
            aria-label="Horizontal overscan inset percent"
            className="w-full accent-[#dc2626] cursor-pointer"
          />
        </label>
        <label className="block">
          <span className="flex items-center justify-between text-[11px] font-semibold text-neutral-300 mb-1">
            <span>{'\u2195'} Vertical inset</span>
            <span className="font-mono text-red-300">{overscan.y.toFixed(1)}%</span>
          </span>
          <input
            type="range"
            min={0}
            max={8}
            step={0.5}
            value={overscan.y}
            onChange={(event) => update('y', event.target.value)}
            onKeyDown={handleSliderKey('y')}
            aria-label="Vertical overscan inset percent"
            className="w-full accent-[#dc2626] cursor-pointer"
          />
        </label>
      </div>
      <button
        type="button"
        onClick={() => setOverscan({ x: 3.5, y: 2.5 })}
        className="mt-3 px-3 py-1.5 rounded-lg bg-[#16161f] hover:bg-[#1f1f2b] border border-[#262634] text-[11px] font-semibold text-neutral-300 cursor-pointer"
      >
        Reset to defaults
      </button>
    </section>
    <FireTvUpdateSettings />
  </>
  );
}
