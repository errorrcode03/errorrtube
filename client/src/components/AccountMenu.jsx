import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useDrive } from '../context/DriveContext';
import { useTvTrap } from '../tv/TvProvider';
import { getAccountMenuItems, getInitials } from '../utils/accountMenu';
import { ChevronDown, ExternalLink, History, LogOut, Repeat2, UserRound } from 'lucide-react';

function ProfileAvatar({ user, className = '' }) {
  const [imageFailed, setImageFailed] = useState(false);
  const picture = typeof user?.picture === 'string' ? user.picture.trim() : '';

  if (picture && !imageFailed) {
    return (
      <img
        src={picture}
        alt=""
        referrerPolicy="no-referrer"
        onError={() => setImageFailed(true)}
        className={`rounded-full object-cover bg-rf-surface ${className}`}
      />
    );
  }

  return (
    <span
      aria-hidden="true"
      className={`rounded-full bg-rf-accent/10 text-rf-accent/80 border border-rf-accent/40 flex items-center justify-center font-bold tracking-wide select-none ${className}`}
    >
      {getInitials(user?.name, user?.email)}
    </span>
  );
}

const MENU_ICONS = {
  'google-account': UserRound,
  history: History,
  'switch-account': Repeat2,
  'sign-out': LogOut
};

export default function AccountMenu() {
  const {
    user,
    userRole,
    isMultiUser,
    logout,
    disconnectGoogleAccount,
    switchAccount,
    setIsHistoryOpen,
    showToast
  } = useDrive();
  const [open, setOpen] = useState(false);
  const [busyAction, setBusyAction] = useState('');
  const containerRef = useRef(null);
  const triggerRef = useRef(null);
  const popoverRef = useRef(null);

  const displayName = user?.name || user?.email || 'Signed in';
  const displayEmail = typeof user?.email === 'string' ? user.email.trim() : '';
  const menuItems = getAccountMenuItems({ isMultiUser });

  const closeMenu = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  }, []);

  // Dismiss on outside pointer and Escape, and keep the dismissing gesture
  // from activating the library behind the popover.
  useEffect(() => {
    if (!open) return undefined;

    const onPointerDown = (event) => {
      if (containerRef.current?.contains(event.target)) return;
      // The close commits before the browser dispatches the following click.
      // Keep a one-shot capture listener attached through that click so the
      // dismissing gesture cannot activate the library or navigation behind
      // the popover.
      const swallowNextClick = (clickEvent) => {
        clickEvent.preventDefault();
        clickEvent.stopPropagation();
        document.removeEventListener('click', swallowNextClick, true);
      };
      document.addEventListener('click', swallowNextClick, true);
      window.setTimeout(() => document.removeEventListener('click', swallowNextClick, true), 500);
      closeMenu(false);
      event.preventDefault();
      event.stopPropagation();
    };
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeMenu(true);
      }
    };

    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, closeMenu]);

  // Move keyboard focus into the popover when it opens.
  useEffect(() => {
    if (!open) return undefined;
    const timer = setTimeout(() => {
      const firstItem = popoverRef.current?.querySelector('[data-account-menu-item]');
      firstItem?.focus();
    }, 0);
    return () => clearTimeout(timer);
  }, [open]);

  // D-pad focus containment and Back-to-close on TV, when enabled.
  useTvTrap(popoverRef, open, () => closeMenu(true));

  const handleMenuKeys = (event) => {
    const items = Array.from(popoverRef.current?.querySelectorAll('[data-account-menu-item]') || []);
    if (!items.length) return;
    const index = items.indexOf(document.activeElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      items[(index + 1) % items.length]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      items[(index - 1 + items.length) % items.length]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      items[items.length - 1]?.focus();
    } else if (event.key === 'Tab') {
      // Close and hand focus back to the trigger before the browser advances
      // the tab order, so focus is never lost to a removed menu item.
      closeMenu(true);
    }
  };

  const runAction = async (itemId) => {
    if (itemId === 'history') {
      closeMenu(false);
      setIsHistoryOpen(true);
      return;
    }
    if (itemId === 'switch-account') {
      setBusyAction(itemId);
      closeMenu(false);
      try {
        await switchAccount();
      } catch (err) {
        showToast('Could not start switching accounts. Please try again.', 'error');
        console.warn('Switch account failed:', err.message);
      } finally {
        setBusyAction('');
      }
      return;
    }
    if (itemId === 'sign-out') {
      setBusyAction(itemId);
      closeMenu(false);
      try {
        // Multi-user accounts end the browser session (current device only).
        // Single-user mode keeps its existing "disconnect Google" action so
        // API-key library access and local state are not disturbed.
        if (isMultiUser) await logout();
        else await disconnectGoogleAccount();
      } catch (err) {
        showToast('Could not sign out. Please try again.', 'error');
        console.warn('Sign out failed:', err.message);
      } finally {
        setBusyAction('');
      }
    }
  };

  return (
    <div className="relative" ref={containerRef}>
      <button
        ref={triggerRef}
        id="account-menu-trigger"
        type="button"
        onClick={() => setOpen((previous) => !previous)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? 'account-menu-popover' : undefined}
        aria-label={`Account menu for ${displayName}`}
        title={`Account: ${displayName}`}
        data-tv-item-id="account-menu-trigger"
        className="flex items-center gap-2 bg-rf-surface border border-rf-line hover:border-rf-accent/40 pl-1.5 pr-2 py-1 rounded-xl transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rf-accent/80"
      >
        <ProfileAvatar key={user?.picture || 'initials'} user={user} className="w-6 h-6 text-[10px]" />
        <span className="text-xs text-rf-ink font-medium hidden md:inline max-w-[110px] truncate">
          {displayName}
        </span>
        {userRole === 'owner' && (
          <span className="text-[10px] bg-rf-accent/10 text-rf-accent border border-rf-accent/40 px-1.5 py-0.2 rounded font-bold hidden sm:inline">
            Admin
          </span>
        )}
        <ChevronDown className={`w-3.5 h-3.5 text-rf-muted/80 transition-transform duration-150 ${open ? 'rotate-180' : ''}`} />
      </button>

      {open && (
        <div
          id="account-menu-popover"
          ref={popoverRef}
          role="menu"
          aria-label={`Account menu, ${displayName}${displayEmail ? `, ${displayEmail}` : ''}`}
          data-tv-scope="account-menu"
          onKeyDown={handleMenuKeys}
          className="absolute right-0 top-[calc(100%+0.5rem)] z-50 w-[min(20rem,calc(100vw-1.25rem))] origin-top-right overflow-hidden rounded-2xl border border-rf-line bg-rf-surface shadow-2xl shadow-black/70 animate-in fade-in zoom-in-95 duration-150"
        >
          <div className="flex items-center gap-3 px-4 py-3.5" role="none">
            <ProfileAvatar key={user?.picture || 'initials'} user={user} className="w-10 h-10 text-sm shrink-0" />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold text-rf-ink truncate">{displayName}</p>
              {displayEmail && (
                <p className="text-xs text-rf-muted truncate">{displayEmail}</p>
              )}
            </div>
          </div>
          <div className="h-px bg-rf-raised" role="separator" />
          <div className="p-1.5" role="none">
            {menuItems.map((item) => {
              const Icon = MENU_ICONS[item.id] || UserRound;
              const isDestructive = item.id === 'sign-out';
              const isBusy = busyAction === item.id;
              const itemClass = `group flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rf-accent/80 ${
                isDestructive
                  ? 'text-rose-300 hover:bg-rose-500/10 hover:text-rose-200 focus-visible:bg-rose-500/10'
                  : 'text-rf-ink hover:bg-rf-ink/[0.06] hover:text-rf-ink focus-visible:bg-rf-ink/[0.06]'
              }`;

              if (item.kind === 'external-link') {
                return (
                  <a
                    key={item.id}
                    href={item.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    role="menuitem"
                    data-account-menu-item
                    onClick={() => closeMenu(false)}
                    className={itemClass}
                  >
                    <Icon className="w-4 h-4 text-rf-muted group-hover:text-rf-accent transition-colors shrink-0" aria-hidden="true" />
                    <span className="flex-1 text-left">{item.label}</span>
                    <ExternalLink className="w-3.5 h-3.5 text-rf-muted/60" aria-hidden="true" />
                  </a>
                );
              }

              return (
                <button
                  key={item.id}
                  type="button"
                  role="menuitem"
                  data-account-menu-item
                  onClick={() => runAction(item.id)}
                  disabled={isBusy}
                  className={itemClass + (isBusy ? ' opacity-60 cursor-wait' : '')}
                >
                  <Icon className={`w-4 h-4 shrink-0 transition-colors ${isDestructive ? 'text-rose-400/80 group-hover:text-rose-300' : 'text-rf-muted group-hover:text-rf-accent'}`} aria-hidden="true" />
                  <span className="flex-1 text-left">{item.label}</span>
                  {isBusy && <span className="text-[10px] uppercase tracking-wide text-rf-muted/80">Working</span>}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
