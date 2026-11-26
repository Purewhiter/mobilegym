import React, { useCallback, useState, useEffect, useRef, useMemo } from 'react';
import { dimensToCssVars, themeToCssVars } from '../../os/utils/themeToCssVars';
import { applySkinToThemeColors } from '../../os/SkinService';
import { useDarkMode } from '../../os/hooks/useDarkMode';
import { MemoryRouter, useLocation, UNSAFE_NavigationContext, Route } from 'react-router-dom';
import { ActivityRouteHost } from '../../os/components/ActivityRouteHost';
import { useActivityId } from '../../os/ActivityContext';
import type { IntentPayload } from '../../os/types/manifest';
import { IcGlobe, IcBack, IcForward, IcRefresh, IcHome, IcSearch, IcShield, IcNavBack, IcNavForward, IcTabs, IcMoreHoriz, IcClose, IcAdd } from './res/icons';
import { manifest } from './manifest';
import { colors, colorsDark } from './res/colors';
import { colorStates, colorStatesDark } from './res/colors.states';
import { dimens } from './res/dimens';
import { anim } from './res/anim';
import { strings } from './res/strings';
import { stringsEn } from './res/strings.en';
import { useAppStrings } from '../../os/useAppStrings';
import { useBrowserStore } from './state';
import type { Tab } from './state';
import { useAppNavigationHandler } from '../../os/hooks/useAppNavigationHandler';
import { useBrowserGestures } from './hooks/useBrowserGestures';
import faviconWikipedia from './assets/favicons/wikipedia.ico';
import faviconGithub from './assets/favicons/github.ico';
import faviconBaidu from './assets/favicons/baidu.ico';
import faviconBilibili from './assets/favicons/bilibili.ico';
import faviconZhihu from './assets/favicons/zhihu.ico';
import faviconReact from './assets/favicons/react.ico';
import faviconGoogle from './assets/favicons/google.ico';
import faviconBing from './assets/favicons/bing.ico';
import { routes } from './routes';

function externalUrl(value: unknown): string | undefined {
    if (typeof value !== 'string') return;
    try {
        const url = new URL(value);
        if (url.protocol === 'http:' || url.protocol === 'https:') return url.href;
    } catch {
        return;
    }
}

// --- Navigation Handler ---
const BrowserNavigationHandler: React.FC = () => {
    const activityId = useActivityId();
    const previousIntent = useRef<IntentPayload | null>(null);
    const location = useLocation();
    const { back, nav } = useBrowserGestures();
    const { navigator } = React.useContext(UNSAFE_NavigationContext);
    const historyIndexRef = useRef(0);

    useEffect(() => {
        const memoryNavigator = navigator as any;
        if (typeof memoryNavigator.index === 'number') {
            historyIndexRef.current = memoryNavigator.index;
        }
    }, [location, navigator]);

    const handleBackPress = useCallback((): boolean => {
        const memoryNavigator = navigator as any;
        const currentIndex = typeof memoryNavigator.index === 'number'
            ? memoryNavigator.index
            : historyIndexRef.current;

        if (currentIndex > 0) {
            back();
            return true;
        }
        return false;
    }, [back, navigator]);

    useAppNavigationHandler('browser', {
        onBack: handleBackPress,
        onNavigate: (path, navigate) => {
            const queryStart = path.indexOf('?');
            const pathname = queryStart < 0 ? path : path.slice(0, queryStart);
            const search = queryStart < 0 ? '' : path.slice(queryStart + 1);
            if (pathname !== routes.view.path) return navigate(path);
            const params = new URLSearchParams(search);
            const intent = window.__OS__?.getIntentPayload(activityId);
            const fresh = intent && intent !== previousIntent.current;
            if (intent) previousIntent.current = intent;
            const url = externalUrl(params.get('url') ?? (fresh && intent.action === 'ACTION_VIEW' ? intent.data?.url : undefined));
            if (url) params.set('url', url);
            else params.delete('url');
            const query = params.toString();
            navigate(query ? `${pathname}?${query}` : pathname);
        },
    });

    return null;
};

// --- Home Component ---
const BrowserHome: React.FC<{ onNavigate: (url: string) => void; bindOpen: (url: string) => React.HTMLAttributes<HTMLElement> }> = ({ onNavigate, bindOpen }) => {
    const s = useAppStrings(strings, stringsEn);
    const [input, setInput] = useState('');

    const recommendations = [
        { name: s.site_wikipedia, url: 'https://zh.m.wikipedia.org', icon: faviconWikipedia, color: 'bg-white' },
        { name: 'GitHub', url: 'https://github.com', icon: faviconGithub, color: 'bg-black' },
        { name: s.site_baidu, url: 'https://www.baidu.com', icon: faviconBaidu, color: 'bg-blue-500' },
        { name: 'Bilibili', url: 'https://m.bilibili.com', icon: faviconBilibili, color: 'bg-pink-400' },
        { name: s.site_zhihu, url: 'https://www.zhihu.com', icon: faviconZhihu, color: 'bg-blue-600' },
        { name: 'React', url: 'https://react.dev', icon: faviconReact, color: 'bg-sky-400' },
        { name: 'Google', url: 'https://www.google.com', icon: faviconGoogle, color: 'bg-white' },
        { name: 'Bing', url: 'https://www.bing.com', icon: faviconBing, color: 'bg-white' },
    ];

    const handleSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        if (!input.trim()) return;
        onNavigate(input.trim());
    };

    return (
        <div className="h-full flex flex-col pt-10 bg-app-surface animate-in fade-in" style={{ animationDuration: 'var(--app-duration-long)' }}>
            <div
                className="min-h-0 flex-1 flex flex-col items-center justify-center-safe overflow-y-auto px-8 pb-10"
                data-scroll-container="main"
                data-scroll-direction="vertical"
            >
                <div className="mb-12 flex shrink-0 flex-col items-center">
                    <div className="w-20 h-20 bg-gradient-to-br from-blue-500 to-indigo-600 rounded-[24px] flex items-center justify-center shadow-lg shadow-blue-200 mb-6">
                        <IcGlobe size={40} className="text-white" />
                    </div>
                    <h1 className="text-2xl font-bold tracking-tight text-slate-800">{s.app_name}</h1>
                </div>

                <form onSubmit={handleSubmit} className="w-full max-w-md shrink-0 relative group mb-12">
                    <div className="absolute left-5 top-1/2 -translate-y-1/2 text-slate-400 group-focus-within:text-blue-500 transition-colors">
                        <IcSearch size={20} />
                    </div>
                    <input
                        type="text"
                        value={input}
                        onChange={(e) => setInput(e.target.value)}
                        placeholder={s.search_or_enter_url}
                        className="w-full h-16 pl-14 pr-6 bg-slate-100/80 backdrop-blur-sm rounded-[24px] text-lg outline-none border-2 border-transparent focus:border-blue-500/20 focus:bg-white focus:shadow-xl transition-all"
                    />
                </form>

                <div className="w-full max-w-md shrink-0 grid grid-cols-4 gap-y-8">
                    {recommendations.map((item) => (
                        <button
                            key={item.url}
                            {...bindOpen(item.url)}
                            className="flex flex-col items-center gap-2 group active:scale-95 transition-transform"
                        >
                            <div className={`w-14 h-14 ${item.color} rounded-2xl flex items-center justify-center shadow-sm overflow-hidden border border-slate-100 group-hover:shadow-md transition-shadow`}>
                                <img
                                    src={item.icon}
                                    alt=""
                                    className="w-8 h-8 object-contain"
                                    onError={(e) => {
                                        (e.currentTarget as HTMLImageElement).parentElement!.classList.add('bg-slate-50');
                                        (e.currentTarget as HTMLImageElement).src = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIyNCIgaGVpZ2h0PSIyNCIgdmlld0JveD0iMCAwIDI0IDI0IiBmaWxsPSJub25lIiBzdHJva2U9IiM5NGExYjIiIHN0cm9rZS13aWR0aD0iMiIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIiBjbGFzcz0ibHVjaWRlIGx1Y2lkZS1nbG9iZSI+PGNpcmNsZSBjeD0iMTIiIGN5PSIxMiIgcj0iMTAiLz48cGF0aCBkPSJNMTIgMmExNS4zIDE1LjMgMCAwIDEgMCAyMCIvPjxwYXRoIGQ9Ik0xMiAyYTE1LjMgMTUuMyAwIDAgMCAwIDIwIi8+PHBhdGggZD0iTTIgMTJoMjAiLz48L3N2Zz4=';
                                    }}
                                />
                            </div>
                            <span className="text-[12px] font-medium text-slate-600 truncate w-full text-center px-1">{item.name}</span>
                        </button>
                    ))}
                </div>
            </div>
        </div>
    );
};

// --- WebView Component ---
const BrowserView: React.FC<{ url: string; external?: boolean }> = ({ url, external }) => {
    const [isLoading, setIsLoading] = useState(true);

    return (
        <div className="h-full flex flex-col min-h-0 bg-app-surface overflow-hidden relative">
            <div className="pt-10 bg-white/80 backdrop-blur-md border-b border-slate-100 shrink-0">
                <div className="h-12 flex items-center px-4">
                    <div className="flex-1 bg-slate-100 px-3 py-1.5 rounded-lg flex items-center gap-2 overflow-hidden">
                        <IcShield size={12} className="text-green-500 shrink-0" />
                        <span className="text-[11px] text-slate-500 truncate">{url}</span>
                    </div>
                </div>
            </div>

            <div className="flex-1 relative overflow-hidden">
                {url ? (
                    <iframe
                        src={url}
                        className="w-full h-full border-none"
                        onLoad={() => setIsLoading(false)}
                        title="browser-active-content"
                        sandbox={external ? 'allow-scripts allow-forms' : 'allow-same-origin allow-scripts allow-forms'}
                        allow="autoplay; encrypted-media"
                    />
                ) : null}
                {url && isLoading && (
                    <div className="absolute inset-0 bg-app-surface flex items-center justify-center">
                        <div className="w-8 h-8 border-3 border-blue-500/20 border-t-blue-500 rounded-full animate-spin" />
                    </div>
                )}
            </div>
        </div>
    );
};

const BrowserViewRoute: React.FC<{ tabUrl: string }> = ({ tabUrl }) => {
    const { search } = useLocation();
    const openedUrl = externalUrl(new URLSearchParams(search).get('url'));
    const url = openedUrl ?? tabUrl;
    return <BrowserView key={url} url={url} external={openedUrl !== undefined} />;
};

const browserScreenIdentity = ({ pathname, search }: { pathname: string; search: string }) =>
    pathname === routes.view.path
        ? `${pathname}:${externalUrl(new URLSearchParams(search).get('url')) ?? ''}`
        : pathname;

// --- Tabs Overlay ---
const TabsOverlay: React.FC<{
    tabs: Tab[],
    activeTabId: string,
    bindCloseTab: (id: string) => React.HTMLAttributes<HTMLElement>,
    bindSelectTab: (tab: Tab) => React.HTMLAttributes<HTMLElement>,
    newTab: React.HTMLAttributes<HTMLElement>,
    closeOverlay: React.HTMLAttributes<HTMLElement>
}> = ({ tabs, activeTabId, bindCloseTab, bindSelectTab, newTab, closeOverlay }) => {
    const s = useAppStrings(strings, stringsEn);
    const resolveTabTitle = (tab: Tab) => {
        if (!tab.url || tab.title === strings.home_page) return s.home_page;
        return tab.title || s.new_tab;
    };
    return (
        <div
            data-status-bar-foreground="light"
            className="absolute inset-0 z-[1000] pt-10 bg-slate-900/95 backdrop-blur-xl flex flex-col animate-in slide-in-from-bottom"
            style={{ animationDuration: 'var(--app-duration-medium)' }}
        >
            <div className="h-16 flex items-center justify-between px-6 shrink-0">
                <h2 className="text-white text-xl font-semibold">{s.tabs}</h2>
                <button {...closeOverlay} className="text-white/60 hover:text-white"><IcClose size={dimens.tabs_overlay_close_icon} /></button>
            </div>

            <div className="flex-1 overflow-y-auto no-scrollbar px-6 py-4 grid grid-cols-2 gap-4">
                {tabs.map((tab) => (
                    <div
                        key={tab.id}
                        {...bindSelectTab(tab)}
                        className={`aspect-[3/4] rounded-2xl p-4 flex flex-col relative overflow-hidden transition-all ${tab.id === activeTabId ? 'ring-4 ring-blue-500 scale-100' : 'bg-white/10 scale-95'}`}
                    >
                        <div className="flex-1 bg-white/5 rounded-lg flex items-center justify-center mb-2">
                            <IcGlobe size={32} className="text-white/20" />
                        </div>
                        <div className="text-xs text-white font-medium truncate mb-1">{resolveTabTitle(tab)}</div>
                        <div className="text-[10px] text-white/40 truncate">{tab.url}</div>
                        <button
                            {...bindCloseTab(tab.id)}
                            className="absolute top-2 right-2 w-7 h-7 bg-black/40 rounded-full flex items-center justify-center text-white"
                        >
                            <IcClose size={14} />
                        </button>
                    </div>
                ))}
                <button
                    {...newTab}
                    className="aspect-[3/4] rounded-2xl border-2 border-dashed border-white/20 flex flex-col items-center justify-center gap-2 text-white/40 active:bg-white/5 transition-colors"
                >
                    <IcAdd size={32} />
                    <span className="text-xs">{s.new_tab}</span>
                </button>
            </div>
        </div>
    );
};

// --- Main App Logic ---
const BrowserContent: React.FC = () => {
    const { nav, back, bindBack, bindNav, bindTap } = useBrowserGestures();
    const location = useLocation();
    const { navigator } = React.useContext(UNSAFE_NavigationContext);

    // Store state
    const tabs = useBrowserStore(s => s.tabs);
    const activeTabId = useBrowserStore(s => s.activeTabId);
    const activeTab = useMemo(() => tabs.find(t => t.id === activeTabId) || tabs[0], [tabs, activeTabId]);

    // Store actions (stable refs)
    const navigateTab = useBrowserStore(s => s.navigateTab);
    const storeAddTab = useBrowserStore(s => s.addTab);
    const storeCloseTab = useBrowserStore(s => s.closeTab);
    const storeGoHome = useBrowserStore(s => s.goHome);
    const setActiveTabId = useBrowserStore(s => s.setActiveTabId);
    const trackVisitedUrl = useBrowserStore(s => s.trackVisitedUrl);

    // The tabs list lives in the URL (?panel=tabs on / and /view): system back closes it.
    const isTabsOverlayOpen = new URLSearchParams(location.search).get('panel') === 'tabs';
    const openedUrl = location.pathname === routes.view.path
        ? externalUrl(new URLSearchParams(location.search).get('url'))
        : undefined;
    const displayedUrl = openedUrl ?? activeTab.url;

    // Track visited URLs
    useEffect(() => {
        if (displayedUrl) {
            trackVisitedUrl(displayedUrl);
        }
    }, [displayedUrl, trackVisitedUrl]);

    const toUrl = (input: string) => {
        let target = input.trim();
        if (!target.startsWith('http')) {
            if (target.includes('.') && !target.includes(' ')) {
                target = 'https://' + target;
            } else {
                target = `https://www.bing.com/search?q=${encodeURIComponent(target)}`;
            }
        }
        return target;
    };

    const handleNavigate = (input: string) => {
        navigateTab(activeTabId, toUrl(input));
        nav.push(routes.view);
    };

    const bindOpenUrl = (input: string) => bindNav(routes.view, { beforeTrigger: () => navigateTab(activeTabId, toUrl(input)) });

    const bindSelectTab = (tab: { id: string; url?: string }) => {
        const select = () => setActiveTabId(tab.id);
        // Leaving the list for a page replaces the list's entry.
        return tab.url
            ? bindNav(routes.view, { replace: true, beforeTrigger: select })
            : bindNav(routes.home, { replace: true, beforeTrigger: select });
    };

    const newTab = bindNav(routes.home, {
        replace: true,
        beforeTrigger: () => storeAddTab(),
    });

    const handleCloseTab = (id: string) => {
        const result = storeCloseTab(id);
        if (id === activeTabId || tabs.length === 1) {
            // The list stays open over the newly active tab's page.
            nav.replace(result.newActiveTabHasUrl ? routes.view : routes.home, {}, { search: { panel: 'tabs' } });
        }
    };

    const currentHistoryPos = (navigator as any).index || 0;
    const canGoBack = currentHistoryPos > 0;
    const canGoForward = false; // MemoryRouter Forward is tricky to detect easily

    return (
        <div className="h-full min-h-0 w-full flex flex-col bg-app-surface overflow-hidden select-none">
            <BrowserNavigationHandler />

            {/* Content */}
            <div className="flex-1 relative flex flex-col overflow-hidden">
                {/* Pages below the top stay as they were left (Fragment back stack), see ActivityRouteHost. */}
                <ActivityRouteHost identity={browserScreenIdentity}>
                    <Route path="/" element={<BrowserHome onNavigate={handleNavigate} bindOpen={bindOpenUrl} />} />
                    <Route path="/view" element={<BrowserViewRoute tabUrl={activeTab.url} />} />
                </ActivityRouteHost>
            </div>

            {/* Bottom Bar */}
            <div className="h-(--app-bottom-bar-height) shrink-0 bg-app-surface border-t border-slate-100 px-6 flex items-center justify-between pb-safe">
                <button
                    {...bindBack()}
                    disabled={!canGoBack}
                    className="w-12 h-12 flex items-center justify-center text-slate-400 disabled:opacity-10 active:bg-slate-50 rounded-full"
                >
                    <IcNavBack size={dimens.bottom_nav_icon_size} />
                </button>

                <button
                    onClick={() => {}}
                    disabled={!canGoForward}
                    className="w-12 h-12 flex items-center justify-center text-slate-400 disabled:opacity-10 active:bg-slate-50 rounded-full"
                >
                    <IcNavForward size={dimens.bottom_nav_icon_size} />
                </button>

                <button
                    {...bindNav(routes.home, {
                        replace: true,
                        beforeTrigger: () => {
                            if (!openedUrl && activeTab.url) {
                                storeGoHome(activeTabId);
                            }
                        },
                    })}
                    className={`w-14 h-14 flex items-center justify-center rounded-[20px] transition-all ${location.pathname === '/' ? 'bg-blue-500 text-white shadow-lg' : 'text-slate-500 active:bg-slate-50'}`}
                >
                    <IcHome size={dimens.bottom_home_icon_size} />
                </button>

                <button
                    {...bindNav(location.pathname === '/view' ? routes.view : routes.home, { search: { panel: 'tabs', url: openedUrl } })}
                    className="w-12 h-12 flex items-center justify-center text-slate-500 relative active:bg-slate-50 rounded-full"
                >
                    <IcTabs size={dimens.tabs_icon_size} />
                    <span className="absolute top-2 right-2 bg-slate-800 text-white text-[9px] w-4 h-4 rounded-full flex items-center justify-center font-bold">{tabs.length}</span>
                </button>

                <button className="w-12 h-12 flex items-center justify-center text-slate-500 active:bg-slate-50 rounded-full">
                    <IcMoreHoriz size={dimens.bottom_more_icon_size} />
                </button>
            </div>

            {/* Tabs Overlay */}
            {isTabsOverlayOpen && (
                <TabsOverlay
                    tabs={tabs}
                    activeTabId={activeTabId}
                    bindCloseTab={(id) => bindTap({ kind: 'action', id: 'browser.tabs.item.close' }, {
                        params: { id },
                        stopPropagation: true,
                        onTrigger: () => handleCloseTab(id),
                    })}
                    bindSelectTab={bindSelectTab}
                    newTab={newTab}
                    closeOverlay={bindBack()}
                />
            )}

            <style dangerouslySetInnerHTML={{
                __html: `
        .pb-safe { padding-bottom: env(safe-area-inset-bottom); }
        .no-scrollbar::-webkit-scrollbar { display: none; }
        iframe { scrollbar-width: none; }
        iframe::-webkit-scrollbar { display: none; }
      `}} />
        </div>
    );
};

export const BrowserApp: React.FC = () => {
    const { isDark } = useDarkMode();
    const themeColors = isDark
        ? { ...manifest.theme.colors, ...(manifest.theme.colorsDark ?? {}) }
        : manifest.theme.colors;
    const appColors = isDark ? { ...colors, ...colorsDark } : colors;
    const appColorStates = isDark ? { ...colorStates, ...colorStatesDark } : colorStates;
    const cssVars = {
        ...themeToCssVars(applySkinToThemeColors(themeColors)),
        ...dimensToCssVars(appColors, { prefix: '--app-c-' }),
        ...dimensToCssVars(appColorStates, { prefix: '--app-cs-' }),
        ...dimensToCssVars(dimens),
        ...dimensToCssVars(anim, { prefix: '--app-' }),
    };
    return (
        <div className="h-full w-full" style={cssVars as React.CSSProperties}>
        <MemoryRouter>
            <BrowserContent />
        </MemoryRouter>
        </div>
    );
};

export default BrowserApp;
