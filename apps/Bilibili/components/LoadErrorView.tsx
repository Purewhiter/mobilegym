import React from 'react';
import { useBilibiliStrings } from '../hooks/useBilibiliStrings';

export interface LoadErrorViewProps {
  onRetry: () => void;
  compact?: boolean;
  className?: string;
}

export const LoadErrorView: React.FC<LoadErrorViewProps> = ({ onRetry, compact = false, className = '' }) => {
  const s = useBilibiliStrings();

  if (compact) {
    return (
      <div
        role="alert"
        className={`flex items-center justify-between gap-3 px-4 py-2 bg-app-surface border-b border-gray-100 text-xs text-app-text-muted ${className}`}
      >
        <span>{s.load_failed}</span>
        <button
          type="button"
          onClick={onRetry}
          className="px-3 py-1 rounded-full bg-app-primary text-white font-medium active:opacity-80 shrink-0"
        >
          {s.retry}
        </button>
      </div>
    );
  }

  return (
    <div
      role="alert"
      className={`flex flex-col items-center justify-center gap-3 py-16 px-4 text-app-text-muted ${className}`}
    >
      <p className="text-[14px]">{s.load_failed}</p>
      <button
        type="button"
        onClick={onRetry}
        className="px-5 py-1.5 rounded-full bg-app-primary text-white text-[13px] font-medium active:opacity-80"
      >
        {s.retry}
      </button>
    </div>
  );
};
