import React, { useState } from 'react';
import { useDrive } from '../context/DriveContext';
import AccountMenu from './AccountMenu';
import logoImg from '../assets/logo.png';
import {
  HardDrive,
  Smartphone,
  Settings,
  SlidersHorizontal,
  LogIn,
  Search,
  X
} from 'lucide-react';

export default function Navbar({ configurationOpen = false, onToggleConfiguration }) {
  const {
    token,
    serverOAuthSession,
    apiKey,
    handleGoogleLogin,
    isMultiUser,
    sessionChecked,
    user,
    userRole,
    searchQuery,
    setSearchQuery,
    networkInfo,
    isLocalhost,
    isSessionExpired,
    libraryAvailable,
    libraryState,
    libraryOwnerActionRequired,
    reconnectLibrary,
    setIsMobileQRModalOpen,
    setIsSettingsModalOpen
  } = useDrive();

  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const hasGoogleConnection = isMultiUser
    ? Boolean(user && (token || serverOAuthSession))
    : Boolean(token || serverOAuthSession);

  return (
    <header data-nosnippet data-tv-header="true" data-tv-scope="nav" className="sticky top-0 z-40 bg-rf-page border-b border-rf-line px-3.5 sm:px-6 lg:px-8 py-2.5 sm:py-3 transition-colors">
      <div className="max-w-[1920px] mx-auto flex items-center justify-between gap-3 sm:gap-6">
        {/* Brand Logo & Home Navigation */}
        <div className="flex items-center gap-3 sm:gap-4 shrink-0">
          <div
            role="button"
            tabIndex={0}
            data-tv-autofocus="true"
            onClick={() => window.scrollTo({ top: 0, behavior: 'auto' })}
            onKeyDown={(e) => {
              if (e.target !== e.currentTarget) return;
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                window.scrollTo({ top: 0, behavior: 'auto' });
              }
            }}
            className="flex items-center cursor-pointer select-none group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rf-accent/80 rounded-xl"
            title="errorrTube - Home"
            aria-label="errorrTube Home"
          >
            <div className="relative flex items-center gap-2.5 h-8 sm:h-9 md:h-10 px-1 py-0.5 rounded-xl">
              {/* Subtle Ambient Crimson Illumination */}
              <div
                aria-hidden="true"
                className="absolute inset-0 bg-rf-accent/20 rounded-2xl blur-md pointer-events-none opacity-60 group-hover:opacity-90 transition-opacity duration-300"
              />
              <img
                src={logoImg}
                alt="errorrTube"
                className="relative z-10 h-7 sm:h-8 md:h-9 w-7 sm:w-8 md:w-9 rounded-xl object-contain drop-shadow-[0_2px_12px_rgba(240,68,82,0.25)] transition-transform duration-200 group-hover:scale-105"
              />
              <span className="relative z-10 font-black text-lg sm:text-xl tracking-tight text-rf-ink flex items-center">
                errorr<span className="text-rf-accent">Tube</span>
              </span>
            </div>
          </div>

          {/* Drive Connection Status Pill (Desktop / Tablet) */}
          <div className="hidden lg:flex items-center gap-2 px-3 py-1.5 rounded-xl bg-rf-surface border border-rf-line text-xs font-semibold text-rf-muted">
            <HardDrive className="w-3.5 h-3.5 text-rf-accent shrink-0" />
            <span>Google Drive</span>
            {isMultiUser ? (
              !sessionChecked ? (
                <span className="text-[11px] text-rf-muted/80 pl-1 border-l border-rf-line">
                  Checking…
                </span>
              ) : hasGoogleConnection ? (
                libraryAvailable ? (
                  <span className="inline-flex items-center gap-1.5 text-[11px] text-emerald-400 font-medium pl-1 border-l border-rf-line">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                    Connected
                  </span>
                ) : userRole === 'owner' && libraryOwnerActionRequired && libraryState !== 'configuration_error' ? (
                  <button
                    type="button"
                    onClick={reconnectLibrary}
                    title="Google Drive access expired or needs reconnection. Click to reconnect."
                    className="inline-flex items-center gap-1.5 text-[11px] text-amber-300 hover:text-amber-200 font-semibold pl-1 border-l border-rf-line cursor-pointer"
                  >
                    <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse" />
                    Reconnect Drive
                  </button>
                ) : (
                  <span className="inline-flex items-center gap-1.5 text-[11px] text-amber-400 font-medium pl-1 border-l border-rf-line">
                    <span className="w-1.5 h-1.5 rounded-full bg-amber-400" />
                    {libraryState === 'temporary_unavailable' ? 'Temporarily Offline' : 'Unavailable'}
                  </span>
                )
              ) : (
                <span className="text-[11px] text-rf-muted/80 pl-1 border-l border-rf-line">
                  Sign In Required
                </span>
              )
            ) : isSessionExpired ? (
              <span className="inline-flex items-center gap-1.5 text-[11px] text-amber-400 font-medium pl-1 border-l border-rf-line">
                <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse" />
                Session Expired
              </span>
            ) : hasGoogleConnection ? (
              <span className="inline-flex items-center gap-1.5 text-[11px] text-emerald-400 font-medium pl-1 border-l border-rf-line">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                Connected
              </span>
            ) : apiKey ? (
              <span className="inline-flex items-center gap-1.5 text-[11px] text-emerald-400 font-medium pl-1 border-l border-rf-line">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                API Key
              </span>
            ) : (
              <span className="text-[11px] text-rf-muted/80 pl-1 border-l border-rf-line">
                {isMultiUser ? 'Sign In Required' : 'Offline'}
              </span>
            )}
          </div>
        </div>

        {/* Center: Cinema Search Bar (Desktop / Tablet) */}
        <div className="flex-1 max-w-lg hidden sm:block">
          <div className="relative group">
            <Search
              className="w-4 h-4 text-rf-muted absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none group-focus-within:text-rf-accent transition-colors"
              aria-hidden="true"
            />
            <input
              type="text"
              placeholder="Search library videos..."
              aria-label="Search videos in library"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full bg-rf-surface text-xs sm:text-sm rounded-xl pl-10 pr-9 py-2 border border-rf-line hover:border-rf-accent/40 text-rf-ink placeholder-rf-muted/60 focus:outline-none focus:border-rf-accent focus:ring-1 focus:ring-rf-accent/60 transition-all shadow-inner"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="Clear search"
                className="absolute right-3 top-1/2 -translate-y-1/2 text-rf-muted hover:text-rf-ink p-0.5 rounded transition-colors"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* Right Actions: Search (mobile), Phone Sync, Auth State, Settings */}
        <div className="flex items-center gap-2 sm:gap-2.5" data-tv-scope="nav-actions" data-tv-wrap="horizontal">
          {/* Mobile Search Toggle */}
          <button
            type="button"
            onClick={() => setMobileSearchOpen(!mobileSearchOpen)}
            aria-label="Toggle search input"
            className="sm:hidden p-2 rounded-xl bg-rf-surface hover:bg-rf-raised border border-rf-line text-rf-muted hover:text-rf-ink transition-colors"
          >
            <Search className="w-4 h-4" />
          </button>

          {/* Mobile Phone Sync Action - Shown on desktop/host */}
          {!isMultiUser && (
            <button
              type="button"
              onClick={() => setIsMobileQRModalOpen(true)}
              title="Scan QR to stream on phone over local Wi-Fi"
              aria-label="Scan QR to stream on mobile"
              className="hidden sm:flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 sm:py-2 rounded-xl bg-rf-surface hover:bg-rf-raised border border-rf-line hover:border-rf-accent/40 text-xs font-semibold text-rf-muted hover:text-rf-ink transition-all shadow-sm"
            >
              <Smartphone className="w-3.5 h-3.5 text-rf-accent" />
              <span>Phone Sync</span>
              {networkInfo?.ip && (
                <span className="hidden md:inline text-[10px] text-rf-accent bg-rf-accent/10 border border-rf-accent/40 px-1.5 py-0.2 rounded font-mono">
                  LAN
                </span>
              )}
            </button>
          )}

          {/* User Account / Auth Status Button */}
          {hasGoogleConnection ? (
            <AccountMenu />
          ) : isSessionExpired && !apiKey ? (
            <button
              type="button"
              onClick={() => handleGoogleLogin('')}
              title="Click to reconnect your Google Drive session"
              className="flex items-center gap-1.5 px-3 sm:px-3.5 py-1.5 sm:py-2 rounded-xl bg-rf-accent hover:bg-rf-accent/85 text-rf-ink text-xs font-bold transition-all shadow-md shadow-rf-accent/20 hover:scale-[1.02] active:scale-[0.98] shrink-0"
            >
              <LogIn className="w-3.5 h-3.5" />
              <span>Reconnect</span>
            </button>
          ) : apiKey ? (
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setIsSettingsModalOpen(true)}
                title="API Key active (Click to manage)"
                className="flex items-center gap-1.5 px-2.5 py-1.5 sm:py-2 rounded-xl bg-rf-surface border border-[#1b2b20] hover:border-emerald-500/40 text-xs font-semibold text-emerald-300 transition-colors"
              >
                <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                <span className="hidden sm:inline">API Key Active</span>
              </button>
              <button
                type="button"
                onClick={() => handleGoogleLogin('')}
                title="Optional: Sign in with Google Account"
                aria-label="Sign in with Google Account"
                className="hidden md:flex items-center gap-1 px-2.5 py-1.5 sm:py-2 rounded-xl bg-rf-surface hover:bg-rf-raised border border-rf-line text-rf-muted hover:text-rf-ink text-xs font-semibold transition-colors"
              >
                <LogIn className="w-3 h-3 text-rf-accent" />
                <span>OAuth</span>
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => handleGoogleLogin('')}
              className="flex items-center gap-1.5 px-3 sm:px-3.5 py-1.5 sm:py-2 rounded-xl bg-rf-accent hover:bg-rf-accent/85 text-rf-ink text-xs font-bold transition-all shadow-md shadow-rf-accent/20 hover:scale-[1.02] active:scale-[0.98] shrink-0"
            >
              <LogIn className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">{isMultiUser ? 'Sign in with Google' : (isLocalhost ? 'Connect Drive' : 'Sync PC')}</span>
              <span className="sm:hidden">{isMultiUser ? 'Sign In' : (isLocalhost ? 'Connect' : 'Sync')}</span>
            </button>
          )}

          {/* Configuration Page Entry (all supported surfaces: desktop, phone,
              Android WebView and TV — a plain focusable button, so the TV
              focus engine and keyboard navigation reach it like any nav action) */}
          <button
            type="button"
            onClick={() => onToggleConfiguration?.()}
            title="Configuration: library & playback preferences"
            aria-label="Configuration settings"
            aria-pressed={configurationOpen}
            className={`flex items-center px-2 min-[600px]:px-2.5 gap-0 min-[600px]:gap-1.5 py-1.5 sm:py-2 rounded-xl border text-[11px] sm:text-xs font-semibold transition-all shadow-sm cursor-pointer shrink-0 ${
              configurationOpen
                ? 'bg-rf-accent/15 border-rf-accent/50 text-rf-accent'
                : 'bg-rf-surface hover:bg-rf-raised border-rf-line hover:border-rf-accent/40 text-rf-muted hover:text-rf-ink'
            }`}
          >
            <SlidersHorizontal className="w-3.5 h-3.5 text-rf-accent shrink-0" />
            <span className="hidden min-[600px]:inline">Configuration</span>
          </button>

          {/* Settings Button */}
          <button
            type="button"
            onClick={() => setIsSettingsModalOpen(true)}
            title="Settings & Storage Configuration"
            aria-label="Open Settings"
            className="p-2 rounded-xl bg-rf-surface hover:bg-rf-raised text-rf-muted hover:text-rf-ink border border-rf-line hover:border-rf-accent/40 transition-colors"
          >
            <Settings className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Mobile Search Bar Expansion */}
      {mobileSearchOpen && (
        <div className="mt-3 sm:hidden animate-in fade-in slide-in-from-top-2 duration-200">
          <div className="relative">
            <Search className="w-4 h-4 text-rf-muted absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              placeholder="Search library videos..."
              aria-label="Search videos in library"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              autoFocus
              className="w-full bg-rf-surface text-xs rounded-xl pl-9 pr-8 py-2.5 border border-rf-line text-rf-ink placeholder-rf-muted/60 focus:outline-none focus:border-rf-accent"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="Clear search"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-rf-muted p-0.5"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      )}
    </header>
  );
}
