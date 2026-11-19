import React, { useState } from 'react';
import { useDrive } from '../context/DriveContext';
import logoImg from '../assets/logo.png';
import {
  HardDrive,
  Smartphone,
  Settings,
  LogIn,
  LogOut,
  Search,
  X,
  Wifi,
  Sparkles
} from 'lucide-react';

export default function Navbar() {
  const {
    token,
    serverOAuthSession,
    apiKey,
    user,
    handleGoogleLogin,
    logout,
    disconnectGoogleAccount,
    isMultiUser,
    userRole,
    searchQuery,
    setSearchQuery,
    networkInfo,
    isLocalhost,
    isSessionExpired,
    setIsMobileQRModalOpen,
    setIsSettingsModalOpen
  } = useDrive();

  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const hasGoogleConnection = Boolean(token || serverOAuthSession);

  return (
    <header data-tv-header="true" data-tv-scope="nav" className="sticky top-0 z-40 backdrop-blur-xl bg-[#070709]/90 border-b border-[#1c1c24] px-3.5 sm:px-6 lg:px-8 py-2.5 sm:py-3 transition-colors">
      <div className="max-w-[1920px] mx-auto flex items-center justify-between gap-3 sm:gap-6 tv-safe-inline">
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
            className="flex items-center cursor-pointer select-none group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500 rounded-xl"
            title="errorrTube - Home"
            aria-label="errorrTube Home"
          >
            <div className="relative flex items-center gap-2.5 h-8 sm:h-9 md:h-10 px-1 py-0.5 rounded-xl">
              {/* Subtle Ambient Crimson Illumination */}
              <div
                aria-hidden="true"
                className="absolute inset-0 bg-red-600/20 rounded-2xl blur-md pointer-events-none opacity-60 group-hover:opacity-90 transition-opacity duration-300"
              />
              <img
                src={logoImg}
                alt="errorrTube"
                className="relative z-10 h-7 sm:h-8 md:h-9 w-7 sm:w-8 md:w-9 rounded-xl object-contain drop-shadow-[0_2px_12px_rgba(220,38,38,0.35)] transition-transform duration-200 group-hover:scale-105"
              />
              <span className="relative z-10 font-black text-lg sm:text-xl tracking-tight text-white flex items-center">
                errorr<span className="text-red-500">Tube</span>
              </span>
            </div>
          </div>

          {/* Drive Connection Status Pill (Desktop / Tablet) */}
          <div className="hidden lg:flex items-center gap-2 px-3 py-1.5 rounded-xl bg-[#101015] border border-[#22222d] text-xs font-semibold text-neutral-300">
            <HardDrive className="w-3.5 h-3.5 text-red-500 shrink-0" />
            <span>Google Drive</span>
            {isMultiUser ? (
              hasGoogleConnection ? (
                <span className="inline-flex items-center gap-1.5 text-[11px] text-emerald-400 font-medium pl-1 border-l border-[#242430]">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                  Signed In
                </span>
              ) : (
                <span className="text-[11px] text-neutral-500 pl-1 border-l border-[#242430]">
                  Sign In Required
                </span>
              )
            ) : isSessionExpired ? (
              <span className="inline-flex items-center gap-1.5 text-[11px] text-amber-400 font-medium pl-1 border-l border-[#242430]">
                <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse" />
                Session Expired
              </span>
            ) : hasGoogleConnection ? (
              <span className="inline-flex items-center gap-1.5 text-[11px] text-emerald-400 font-medium pl-1 border-l border-[#242430]">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                Connected
              </span>
            ) : apiKey ? (
              <span className="inline-flex items-center gap-1.5 text-[11px] text-emerald-400 font-medium pl-1 border-l border-[#242430]">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                API Key
              </span>
            ) : (
              <span className="text-[11px] text-neutral-500 pl-1 border-l border-[#242430]">
                {isMultiUser ? 'Sign In Required' : 'Offline'}
              </span>
            )}
          </div>
        </div>

        {/* Center: Cinema Search Bar (Desktop / Tablet) */}
        <div className="flex-1 max-w-lg hidden sm:block">
          <div className="relative group">
            <Search
              className="w-4 h-4 text-neutral-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none group-focus-within:text-red-400 transition-colors"
              aria-hidden="true"
            />
            <input
              type="text"
              placeholder="Search library videos..."
              aria-label="Search videos in library"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full bg-[#101015] text-xs sm:text-sm rounded-xl pl-10 pr-9 py-2 border border-[#22222d] hover:border-[#2f2f3d] text-neutral-100 placeholder-neutral-500 focus:outline-none focus:border-red-500/80 focus:ring-1 focus:ring-red-500/50 transition-all shadow-inner"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="Clear search"
                className="absolute right-3 top-1/2 -translate-y-1/2 text-neutral-400 hover:text-white p-0.5 rounded transition-colors"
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
            className="sm:hidden p-2 rounded-xl bg-[#101015] hover:bg-[#15151c] border border-[#22222d] text-neutral-400 hover:text-white transition-colors"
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
              className="hidden sm:flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 sm:py-2 rounded-xl bg-[#101015] hover:bg-[#15151c] border border-[#22222d] hover:border-[#30303e] text-xs font-semibold text-neutral-300 hover:text-white transition-all shadow-sm"
            >
              <Smartphone className="w-3.5 h-3.5 text-red-500" />
              <span>Phone Sync</span>
              {networkInfo?.ip && (
                <span className="hidden md:inline text-[10px] text-red-400 bg-red-950/50 border border-red-900/40 px-1.5 py-0.2 rounded font-mono">
                  LAN
                </span>
              )}
            </button>
          )}

          {/* User Account / Auth Status Button */}
          {hasGoogleConnection ? (
            <div className="flex items-center gap-2 bg-[#101015] border border-[#22222d] pl-2 pr-1 py-1 rounded-xl">
              {user?.picture ? (
                <img
                  src={user.picture}
                  alt={user.name || 'User'}
                  className="w-6 h-6 rounded-full border border-red-500/50 object-cover"
                />
              ) : (
                <div className="w-6 h-6 rounded-full bg-red-950/60 text-red-400 flex items-center justify-center text-xs font-bold border border-red-800/40">
                  {user?.name?.[0] || 'U'}
                </div>
              )}
              <span className="text-xs text-neutral-200 font-medium hidden md:inline max-w-[110px] truncate">
                {user?.name || user?.email || 'Connected'}
              </span>
              {userRole === 'owner' && (
                <span className="text-[10px] bg-red-950/80 text-red-400 border border-red-800/40 px-1.5 py-0.2 rounded font-bold hidden sm:inline">
                  Admin
                </span>
              )}
              <button
                type="button"
                onClick={isMultiUser ? logout : disconnectGoogleAccount}
                title={isMultiUser ? 'Sign Out of this Device' : 'Disconnect Google Account'}
                aria-label={isMultiUser ? 'Sign Out' : 'Disconnect Google Account'}
                className="p-1.5 rounded-lg text-neutral-400 hover:text-rose-400 hover:bg-white/5 transition-colors"
              >
                <LogOut className="w-3.5 h-3.5" />
              </button>
            </div>
          ) : isSessionExpired && !apiKey ? (
            <button
              type="button"
              onClick={handleGoogleLogin}
              title="Click to reconnect your Google Drive session"
              className="flex items-center gap-1.5 px-3 sm:px-3.5 py-1.5 sm:py-2 rounded-xl bg-[#dc2626] hover:bg-[#b91c1c] text-white text-xs font-bold transition-all shadow-md shadow-red-950/40 hover:scale-[1.02] active:scale-[0.98] shrink-0"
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
                className="flex items-center gap-1.5 px-2.5 py-1.5 sm:py-2 rounded-xl bg-[#101015] border border-[#1b2b20] hover:border-emerald-500/40 text-xs font-semibold text-emerald-300 transition-colors"
              >
                <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                <span className="hidden sm:inline">API Key Active</span>
              </button>
              <button
                type="button"
                onClick={handleGoogleLogin}
                title="Optional: Sign in with Google Account"
                aria-label="Sign in with Google Account"
                className="hidden md:flex items-center gap-1 px-2.5 py-1.5 sm:py-2 rounded-xl bg-[#101015] hover:bg-[#15151c] border border-[#22222d] text-neutral-400 hover:text-white text-xs font-semibold transition-colors"
              >
                <LogIn className="w-3 h-3 text-red-500" />
                <span>OAuth</span>
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={handleGoogleLogin}
              className="flex items-center gap-1.5 px-3 sm:px-3.5 py-1.5 sm:py-2 rounded-xl bg-[#dc2626] hover:bg-[#b91c1c] text-white text-xs font-bold transition-all shadow-md shadow-red-950/40 hover:scale-[1.02] active:scale-[0.98] shrink-0"
            >
              <LogIn className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">{isMultiUser ? 'Sign in with Google' : (isLocalhost ? 'Connect Drive' : 'Sync PC')}</span>
              <span className="sm:hidden">{isMultiUser ? 'Sign In' : (isLocalhost ? 'Connect' : 'Sync')}</span>
            </button>
          )}

          {/* Settings Button */}
          <button
            type="button"
            onClick={() => setIsSettingsModalOpen(true)}
            title="Settings & Storage Configuration"
            aria-label="Open Settings"
            className="p-2 rounded-xl bg-[#101015] hover:bg-[#15151c] text-neutral-400 hover:text-white border border-[#22222d] hover:border-[#30303e] transition-colors"
          >
            <Settings className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Mobile Search Bar Expansion */}
      {mobileSearchOpen && (
        <div className="mt-3 sm:hidden animate-in fade-in slide-in-from-top-2 duration-200">
          <div className="relative">
            <Search className="w-4 h-4 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              placeholder="Search library videos..."
              aria-label="Search videos in library"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              autoFocus
              className="w-full bg-[#101015] text-xs rounded-xl pl-9 pr-8 py-2.5 border border-[#22222d] text-neutral-100 placeholder-neutral-500 focus:outline-none focus:border-red-500/80"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="Clear search"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-neutral-400 p-0.5"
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
