import { useState } from 'react';
import { CollapsingLargeTitle, CollapsingToolbar, ToolbarIconButton, TOOLBAR_SPACER_HEIGHT } from '@/os/components/CollapsingToolbar';
import { useAppStrings } from '@/os/useAppStrings';
import { CalendarPreferenceSection, CalendarSwitchIndicator } from '../components/CalendarPreferences';
import { useCalendarGestures } from '../hooks/useCalendarGestures';
import { IcCheck, IcNavBack } from '../res/icons';
import { strings } from '../res/strings';
import { stringsEn } from '../res/strings.en';
import { formatEventReminder } from '../utils/eventReminders';

interface CalendarReminderSettingsPageProps {
    enabled: boolean;
    allDay: boolean;
    options: number[];
    selected: number[];
    onToggleEnabled: () => void;
    onToggleOffset: (offset: number) => void;
}

export function CalendarReminderSettingsPage({
    enabled, allDay, options, selected, onToggleEnabled, onToggleOffset,
}: CalendarReminderSettingsPageProps) {
    const { bindBack, bindTap } = useCalendarGestures();
    const s = useAppStrings(strings, stringsEn);
    const [scrollTop, setScrollTop] = useState(0);

    return (
        <section className="absolute inset-0 z-20 flex flex-col bg-app-bg dark:bg-[#111] text-app-text dark:text-gray-100" aria-label={s.reminder_settings_title}>
            <CollapsingToolbar
                title={s.reminder_settings_title}
                scrollTop={scrollTop}
                bgClass="bg-app-bg dark:bg-[#111]"
                titleColorClass="text-app-text dark:text-gray-100"
                leftContent={<ToolbarIconButton icon={IcNavBack} label={s.back} bind={bindBack()} className="-ml-2 dark:[&_svg]:text-gray-100" />}
            />
            <div className="min-h-0 flex-1 overflow-y-auto pb-8" onScroll={event => setScrollTop(event.currentTarget.scrollTop)}
                data-scroll-container="calendar-reminder-settings" data-scroll-direction="vertical">
                <div style={{ height: TOOLBAR_SPACER_HEIGHT }} />
                <div className="pb-3 dark:[&_h1]:text-gray-100">
                    <CollapsingLargeTitle title={s.reminder_settings_title} scrollTop={scrollTop} />
                </div>
                <CalendarPreferenceSection>
                    <button type="button" role="switch" aria-checked={enabled}
                        className="flex min-h-14 w-full items-center justify-between gap-4 px-4 py-3.5 text-left text-[16px] active:bg-black/5 dark:active:bg-white/10"
                        {...bindTap({ kind: 'action', id: 'calendar.reminder.toggle' }, { onTrigger: onToggleEnabled })}>
                        {s.label_reminder}
                        <CalendarSwitchIndicator checked={enabled} />
                    </button>
                </CalendarPreferenceSection>

                {enabled && (
                    <CalendarPreferenceSection>
                        {options.map(offset => {
                            const checked = selected.includes(offset);
                            return (
                                <button type="button" key={offset} role="checkbox" aria-checked={checked}
                                    className="flex min-h-14 w-full items-center justify-between gap-4 px-4 py-3.5 text-left text-[16px] active:bg-black/5 dark:active:bg-white/10"
                                    {...bindTap({ kind: 'action', id: 'calendar.reminder.offset' }, {
                                        params: { minutesBefore: offset }, onTrigger: () => onToggleOffset(offset),
                                    })}>
                                    {formatEventReminder(offset, allDay, s)}
                                    <span aria-hidden="true" className={`grid size-6 shrink-0 place-items-center rounded-full ${checked ? 'bg-app-primary text-white' : 'border border-app-border dark:border-white/30'}`}>
                                        {checked && <IcCheck size={16} />}
                                    </span>
                                </button>
                            );
                        })}
                    </CalendarPreferenceSection>
                )}
            </div>
        </section>
    );
}
