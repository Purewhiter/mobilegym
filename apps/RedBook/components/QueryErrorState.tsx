import React from 'react';
import { useRedBookGestures } from '../hooks/useRedBookGestures';
import { useRedBookStrings } from '../hooks/useRedBookStrings';

interface QueryErrorStateProps {
  onRetry: () => void;
  dark?: boolean;
  compact?: boolean;
}

export const QueryErrorState: React.FC<QueryErrorStateProps> = ({ onRetry, dark = false, compact = false }) => {
  const s = useRedBookStrings();
  const { bindTap } = useRedBookGestures();

  if (compact) {
    return (
      <div
        className={`mx-2 my-2 flex items-center justify-between gap-3 rounded-lg px-3 py-2 text-[12px] ${
          dark ? 'bg-white/10 text-gray-300' : 'bg-app-surface text-app-text-muted border border-gray-100'
        }`}
      >
        <span>{s.load_failed}</span>
        <button
          type="button"
          className="flex-shrink-0 rounded-full border border-app-primary px-3 py-0.5 text-[12px] font-medium text-app-primary active:opacity-70"
          {...bindTap({ kind: 'action', id: 'redbook.query.retry' }, { onTrigger: onRetry })}
        >
          {s.retry}
        </button>
      </div>
    );
  }

  return (
    <div className={`flex flex-col items-center justify-center py-20 px-6 text-center ${dark ? 'text-gray-300' : 'text-app-text-muted'}`}>
      <p className="text-[13px] mb-3">{s.load_failed}</p>
      <button
        type="button"
        className="rounded-full bg-app-primary px-5 py-1.5 text-[13px] font-medium text-white active:opacity-80"
        {...bindTap({ kind: 'action', id: 'redbook.query.retry' }, { onTrigger: onRetry })}
      >
        {s.retry}
      </button>
    </div>
  );
};
