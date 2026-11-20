import type { PropsWithChildren } from 'react';

export function CalendarPreferenceSection({ title, children }: PropsWithChildren<{ title?: string }>) {
    return (
        <div className="mb-3">
            {title && <div className="px-4 pt-4 pb-1.5 text-[13px] text-app-text-muted">{title}</div>}
            <div className="bg-app-surface dark:bg-[#2c2c2e] rounded-2xl overflow-hidden mx-4">
                {children}
            </div>
        </div>
    );
}

export function CalendarSwitchIndicator({ checked }: { checked: boolean }) {
    return (
        <div
            aria-hidden="true"
            className={`w-[44px] h-[26px] rounded-full flex items-center p-[2px] shrink-0
                ${checked ? 'bg-[#3482FF] justify-end' : 'bg-gray-300 dark:bg-gray-600 justify-start'}`}
            style={{ transition: 'background-color var(--app-duration-short) var(--app-easing-standard)' }}
        >
            <div className="w-[22px] h-[22px] bg-app-surface rounded-full shadow-sm" />
        </div>
    );
}
