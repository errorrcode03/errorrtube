import React, { useEffect, useState } from 'react';
import { ArrowLeft, ArrowUpDown, Play, Info, Home } from 'lucide-react';
import { useDrive } from '../context/DriveContext';
import { useMediaQuery } from '../utils/useMediaQuery';
import { CONFIGURATION_HASH, inPlaybackControls, isOfferableSortChoice, librarySortChoices, persistPlaybackQuality, playbackQualityChoices, readPlaybackQuality } from '../utils/configuration';

function OptionButton({ selected, onSelect, label, description, name }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      data-option-value={name}
      onClick={() => onSelect(name)}
      className={`w-full text-left rounded-xl border px-3.5 py-2.5 transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rf-accent/80 ${
        selected
          ? 'bg-rf-accent/10 border-rf-accent/60 text-rf-ink'
          : 'bg-rf-surface border-rf-line text-rf-muted hover:text-rf-ink hover:border-rf-accent/40'
      }`}
    >
      <span className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold whitespace-nowrap">{label}</span>
        {selected && (
          <span className="text-[10px] font-mono px-1.5 py-0.2 rounded-full bg-rf-accent/15 text-rf-accent border border-rf-accent/40 shrink-0">
            Active
          </span>
        )}
      </span>
      {description && (
        <span className="block mt-1 text-[11px] leading-relaxed text-rf-muted/90 font-normal">{description}</span>
      )}
    </button>
  );
}

export default function ConfigurationPage({ onBack }) {
  const {
    sortBy,
    setSortBy,
    autoPlayNext,
    toggleAutoPlayNext,
    showToast,
    user,
    activeVideo,
    isPlayerMinimized,
    setIsPlayerMinimized
  } = useDrive();

  // The saved playback-quality default lives in the player's own storage; the
  // page reflects it and updates it through the player's own persistence
  // helpers, so the player and this page can never disagree. Multi-user keys
  // are account-scoped, matching the player. `qualityOwner` identifies whose
  // value is on screen; when it stops matching (account switch) the latest
  // value is derived during render instead of being synchronized in an effect.
  const [qualityOwner, setQualityOwner] = useState(() => user?.id ?? '');
  const [playbackQuality, setPlaybackQuality] = useState(() => readPlaybackQuality(undefined, user?.id));
  if ((user?.id ?? '') !== qualityOwner) {
    setQualityOwner(user?.id ?? '');
    setPlaybackQuality(readPlaybackQuality(undefined, user?.id));
  }

  // Reflect external changes (e.g. the player's quality menu wrote a new
  // default while this page stayed mounted) without fighting the user.
  useEffect(() => {
    const onStorage = (event) => {
      if (!event || event.key === null || event.key.startsWith('errorrtube.playbackQuality')) {
        const owner = event?.key?.slice('errorrtube.playbackQuality:'.length) || '';
        // Account-scoped keys only ever update the account that owns them.
        if (owner && owner !== (user?.id ?? '')) return;
        setPlaybackQuality(readPlaybackQuality(undefined, user?.id));
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [user?.id]);

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const previous = document.title;
    document.title = 'Configuration \u00b7 errorrTube';
    return () => { document.title = previous; };
  }, []);

  const handleSortSelect = (value) => {
    // setSortBy validates against the shared sort catalog and persists through
    // the existing per-account preference flow.
    if (!isOfferableSortChoice(value)) return;
    setSortBy(value);
  };

  const handleQualitySelect = (value) => {
    const persisted = persistPlaybackQuality(value, undefined, user?.id);
    if (persisted === null) {
      showToast?.('That quality choice is not available.', 'error');
      return;
    }
    setPlaybackQuality(persisted);
  };

  const shouldShowAccount = useMediaQuery('(min-width: 640px)');
  const sortChoices = librarySortChoices().filter((choice) => isOfferableSortChoice(choice.value));
  const qualityChoices = playbackQualityChoices();
  const playbackPointers = inPlaybackControls();

  return (
    <section
      data-tv-scope="configuration"
      data-page-hash={CONFIGURATION_HASH}
      aria-label="Configuration"
      className="max-w-[1500px] mx-auto px-3.5 sm:px-6 lg:px-8 py-5 sm:py-8"
    >
      {/* Page chrome: back navigation + heading. All main options render in the
          first viewport on desktop; on phones the sections stack, which is the
          established responsive pattern for this app. */}
      <div className="flex items-center justify-between gap-3 mb-4">
        <button
          type="button"
          onClick={onBack}
          data-tv-autofocus="true"
          aria-label="Back to library"
          className="inline-flex items-center gap-1 text-xs sm:text-sm font-medium text-rf-muted hover:text-rf-ink transition-colors cursor-pointer rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rf-accent/80 px-1.5 py-1 bg-rf-surface/60 sm:bg-transparent border border-rf-line/70 sm:border-transparent"
        >
          <ArrowLeft className="w-4 h-4" aria-hidden="true" />
          Library
        </button>
        {user && shouldShowAccount && (
          <span className="hidden sm:inline-flex items-center gap-1.5 text-[11px] text-rf-muted bg-rf-surface border border-rf-line rounded-lg px-2.5 py-1">
            <Home className="w-3 h-3 text-rf-accent" aria-hidden="true" />
            Saved for {user.email || user.name || 'this account'}
          </span>
        )}
      </div>

      <div className="mb-5 sm:mb-6">
        <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-rf-ink">Configuration</h1>
        <p className="text-xs sm:text-sm text-rf-muted mt-1">
          Library and playback preferences for your account. Choices are saved and restored automatically.
        </p>
      </div>

      {/* Both sections start at the top of the page: a two-column layout on
          desktop/tablet, stacked on phones. */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 sm:gap-6" data-tv-wrap="horizontal">
        {/* Library section */}
        <section aria-labelledby="config-library-heading" className="bg-rf-surface border border-rf-line rounded-2xl p-4 sm:p-5">
          <div className="flex items-center gap-2 mb-1.5">
            <ArrowUpDown className="w-4 h-4 text-rf-accent shrink-0" aria-hidden="true" />
            <h2 id="config-library-heading" className="text-sm sm:text-base font-bold text-rf-ink">Library</h2>
          </div>
          <p className="text-xs text-rf-muted mb-4">Default sort order for the video library and collections.</p>

          <div role="radiogroup" aria-labelledby="config-library-heading" className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {sortChoices.map((choice) => (
              <OptionButton
                key={choice.value}
                name={choice.value}
                selected={sortBy === choice.value}
                onSelect={handleSortSelect}
                label={choice.longLabel}
                description={choice.description}
              />
            ))}
          </div>

          <p className="mt-3 text-[11px] text-rf-muted/80 leading-relaxed">
            The same choices appear in the library&apos;s Sort control, and your selection is remembered per account.
          </p>
        </section>

        {/* Playback section */}
        <section aria-labelledby="config-playback-heading" className="bg-rf-surface border border-rf-line rounded-2xl p-4 sm:p-5">
          <div className="flex items-center gap-2 mb-1.5">
            <Play className="w-4 h-4 text-rf-accent shrink-0" aria-hidden="true" />
            <h2 id="config-playback-heading" className="text-sm sm:text-base font-bold text-rf-ink">Playback</h2>
          </div>
          <p className="text-xs text-rf-muted mb-4">Defaults the player uses when a video starts.</p>

          <div className="space-y-4">
            {/* If a video session is alive (possibly minimized), send the user
                straight back to the real player for the per-playback controls
                instead of duplicating them here. */}
            {activeVideo && (
              <button
                type="button"
                onClick={() => setIsPlayerMinimized(false)}
                data-option-value="resume-player"
                className="w-full flex items-center gap-3 rounded-xl border border-rf-accent/40 bg-rf-accent/10 hover:bg-rf-accent/15 px-3.5 py-3 text-left cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rf-accent/80"
              >
                <span className="w-8 h-8 rounded-lg bg-rf-accent text-rf-ink flex items-center justify-center shrink-0">
                  <Play className="w-4 h-4 fill-rf-ink translate-x-0.5" aria-hidden="true" />
                </span>
                <span className="min-w-0">
                  <span className="block text-xs font-semibold text-rf-ink">
                    {isPlayerMinimized ? 'Resume player' : 'Return to player'}
                  </span>
                  <span className="block text-[11px] text-rf-muted truncate">
                    {activeVideo.name || 'Current video'} — change boost, audio language or quality live.
                  </span>
                </span>
              </button>
            )}

            {/* Auto-play next (existing account preference) */}
            <div className="flex items-center justify-between gap-3 rounded-xl border border-rf-line bg-rf-page/40 px-3.5 py-3">
              <div className="min-w-0">
                <p className="text-xs font-semibold text-rf-ink">Auto-play next video</p>
                <p className="text-[11px] text-rf-muted mt-0.5">Continue to the next video automatically when one ends.</p>
              </div>
              <button
                type="button"
                onClick={toggleAutoPlayNext}
                role="switch"
                aria-checked={autoPlayNext}
                data-option-value="autoPlayNext"
                className={`shrink-0 inline-flex items-center px-3 py-1.5 rounded-lg border text-xs font-bold cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rf-accent/80 ${
                  autoPlayNext
                    ? 'bg-rf-accent/15 border-rf-accent/50 text-rf-accent'
                    : 'bg-rf-surface border-rf-line text-rf-muted hover:text-rf-ink'
                }`}
              >
                {autoPlayNext ? 'On' : 'Off'}
              </button>
            </div>

            {/* Playback quality default (the player's own preference storage) */}
            <div>
              <p className="text-xs font-semibold text-rf-ink mb-2">Playback quality</p>
              <div role="radiogroup" aria-label="Default playback quality" className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {qualityChoices.map((choice) => (
                  <OptionButton
                    key={choice.id}
                    name={choice.id}
                    selected={playbackQuality === choice.id}
                    onSelect={handleQualitySelect}
                    label={choice.label}
                    description={choice.id === 'auto' ? choice.description : ''}
                  />
                ))}
              </div>
              <p className="mt-2 text-[11px] text-rf-muted/80 leading-relaxed">
                Applied when the next video opens. Individual tiers may be unavailable for a specific video
                (source resolution or host ceiling); the player falls back to the best delivered stream.
              </p>
            </div>

            {/* In-player controls: pointers, not a second preference store */}
            <div className="rounded-xl border border-rf-line bg-rf-page/40 px-3.5 py-3">
              <p className="text-xs font-semibold text-rf-ink flex items-center gap-1.5">
                <Info className="w-3.5 h-3.5 text-rf-accent shrink-0" aria-hidden="true" />
                While a video is playing
              </p>
              <ul className="mt-2 space-y-2">
                {playbackPointers.map((control) => (
                  <li key={control.id} className="text-[11px] leading-relaxed text-rf-muted">
                    <span className="font-semibold text-rf-ink">{control.label}: </span>
                    {control.description}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </section>
      </div>
    </section>
  );
}
