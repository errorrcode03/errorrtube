import React, { useState, useEffect } from 'react';
import logoImg from '../assets/logo.png';
import { X } from 'lucide-react';
import { safeStorage } from '../utils/storage';

export default function PWAInstallBanner() {
  const [deferredPrompt, setDeferredPrompt] = useState(null);
  const [isVisible, setIsVisible] = useState(false);

  useEffect(() => {
    const handler = (e) => {
      e.preventDefault();
      setDeferredPrompt(e);
      const dismissed = safeStorage.getItem('drivestream_pwa_dismissed');
      if (!dismissed) {
        setIsVisible(true);
      }
    };

    window.addEventListener('beforeinstallprompt', handler);
    return () => window.removeEventListener('beforeinstallprompt', handler);
  }, []);

  const handleInstallClick = async () => {
    if (!deferredPrompt) return;
    deferredPrompt.prompt();
    const { outcome } = await deferredPrompt.userChoice;
    if (outcome === 'accepted') {
      console.log('User installed errorrTube PWA');
    }
    setDeferredPrompt(null);
    setIsVisible(false);
  };

  const handleDismiss = () => {
    setIsVisible(false);
    safeStorage.setItem('drivestream_pwa_dismissed', 'true');
  };

  if (!isVisible) return null;

  return (
    <div className="fixed bottom-4 left-4 right-4 sm:left-auto sm:right-6 sm:max-w-md z-40 bg-[#121212] border border-[#242424] rounded-2xl p-4 flex items-center justify-between gap-3">
      <div className="flex items-center gap-3">
        <div className="h-10 px-2.5 rounded-xl bg-[#161616]/90 border border-[#2a2a2a] flex items-center justify-center flex-shrink-0">
          <img
            src={logoImg}
            alt="errorrTube"
            className="h-6 w-auto object-contain drop-shadow-[0_2px_8px_rgba(239,68,68,0.25)]"
          />
        </div>
        <div>
          <h4 className="text-xs sm:text-sm font-bold text-white">Install errorrTube App</h4>
          <p className="text-[11px] text-neutral-400">Add to home screen for fullscreen mobile playback</p>
        </div>
      </div>

      <div className="flex items-center gap-2 flex-shrink-0">
        <button
          onClick={handleInstallClick}
          className="px-3.5 py-1.5 rounded-xl bg-[#dc2626] hover:bg-[#b91c1c] text-white text-xs font-bold transition-colors"
        >
          Install
        </button>
        <button
          onClick={handleDismiss}
          aria-label="Dismiss app install banner"
          className="p-1.5 rounded-lg text-neutral-400 hover:text-white transition-colors"
        >
          <X className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
}
