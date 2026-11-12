import React from 'react';
import { useDrive } from '../context/DriveContext';
import { ChevronRight, Home, Folder } from 'lucide-react';

export default function FolderBreadcrumb() {
  const { folderStack, navigateBreadcrumb } = useDrive();

  if (!folderStack || folderStack.length === 0) return null;

  return (
    <nav
      aria-label="Breadcrumb"
      className="flex items-center gap-2 mb-6 overflow-x-auto pb-1 no-scrollbar select-none"
    >
      <div className="flex items-center gap-1.5 text-xs text-neutral-400">
        {folderStack.map((folder, idx) => {
          const isLast = idx === folderStack.length - 1;
          return (
            <React.Fragment key={folder.id}>
              {idx > 0 && <ChevronRight className="w-3.5 h-3.5 text-neutral-600 shrink-0" aria-hidden="true" />}
              <button
                type="button"
                onClick={() => navigateBreadcrumb(idx)}
                aria-current={isLast ? 'page' : undefined}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl transition-all whitespace-nowrap text-xs font-semibold cursor-pointer ${
                  isLast
                    ? 'bg-red-950/60 text-red-300 border border-red-900/40 shadow-sm'
                    : 'bg-[#101015] hover:bg-[#161620] text-neutral-300 hover:text-white border border-[#20202c]'
                }`}
              >
                {idx === 0 ? <Home className="w-3.5 h-3.5" /> : <Folder className="w-3.5 h-3.5" />}
                <span>{folder.name}</span>
              </button>
            </React.Fragment>
          );
        })}
      </div>
    </nav>
  );
}
