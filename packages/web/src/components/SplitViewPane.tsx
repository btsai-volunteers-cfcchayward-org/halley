import type { EditorSessionDto, PostMessageFromPreview, SiteRouteEntryDto } from '@halley/shared';
import { Check, ChevronDown, RefreshCw, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { samePreviewPage } from '../lib/app-route.js';
import {
  previewPath,
  replaceFrameLocation,
  TRANSIENT_PREVIEW_ERROR_RE,
} from '../hooks/usePreviewBridge.js';
import { reportIgnored, useStableCallback } from '../lib/retry.js';

export type SplitPaneViewport = 'desktop' | 'tablet' | 'mobile';

interface SplitViewPaneProps {
  session: EditorSessionDto;
  siteRoutes: SiteRouteEntryDto[];
  /** The page this pane shows; owned by the editor so it survives closing and reopening the pane. */
  route: string;
  onRouteChange: (route: string) => void;
  onClose: () => void;
  viewport: SplitPaneViewport;
}

/**
 * A second, independent preview pane shown beside the main one (split view). It is a plain browse
 * view of the draft: it never receives edit-mode messages, so it only ever follows links. Its
 * frame messages are matched by source window, so the main preview bridge ignores them and vice
 * versa; in-pane link clicks are answered here with a history-free `location.replace`, like the
 * main bridge does, so the editor tab's Back steps are unaffected.
 */
export function SplitViewPane({ session, siteRoutes, route, onRouteChange, onClose, viewport }: SplitViewPaneProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const routeRef = useRef(route);
  routeRef.current = route;
  const onRouteChangeStable = useStableCallback(onRouteChange);
  const clusterRef = useRef<HTMLDivElement>(null);
  const [showRoutes, setShowRoutes] = useState(false);
  /** Page the pane first loads (frozen so React re-renders never re-navigate the frame). */
  const startSrcRef = useRef<string | null>(null);
  if (startSrcRef.current === null) startSrcRef.current = previewPath(session, route);
  const recoveryAttemptsRef = useRef(0);
  const recoveryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (recoveryTimerRef.current) clearTimeout(recoveryTimerRef.current);
    };
  }, []);

  const navigate = (next: string) => {
    const clean = next.startsWith('/') ? next : `/${next}`;
    const frame = iframeRef.current;
    if (frame) replaceFrameLocation(frame, previewPath(session, clean));
    if (!samePreviewPage(clean, routeRef.current)) onRouteChangeStable(clean);
  };

  const reload = () => {
    const frame = iframeRef.current;
    if (!frame) return;
    try {
      const win = frame.contentWindow;
      const href = win?.location?.href;
      if (href && href.includes(`/p/${session.id}`) && typeof win?.location?.reload === 'function') {
        win.location.reload();
      } else {
        replaceFrameLocation(frame, previewPath(session, routeRef.current));
      }
    } catch (err) {
      // Cross-origin frame (external link opened in Browse): load the current page afresh.
      reportIgnored(err, 'split pane reload fell back to a fresh load');
      replaceFrameLocation(frame, previewPath(session, routeRef.current));
    }
  };

  // Route reports and link clicks from this pane's frame only (matched by source window).
  useEffect(() => {
    const onMsg = (e: MessageEvent) => {
      if (e.source !== iframeRef.current?.contentWindow || e.origin !== window.location.origin) {
        return;
      }
      const data = e.data as PostMessageFromPreview;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'halley:ready' || data.type === 'halley:route-changed') {
        if (typeof data.route === 'string' && !samePreviewPage(data.route, routeRef.current)) {
          onRouteChangeStable(data.route);
        }
      } else if (data.type === 'halley:navigate-request') {
        let target: URL | null = null;
        try {
          target = new URL(data.href, window.location.href);
        } catch (err) {
          reportIgnored(err, 'split pane navigate-request with an unparsable href');
        }
        if (!target || target.origin !== window.location.origin) return;
        const prefix = previewPath(session, '/').replace(/\/$/, '');
        if (target.pathname !== prefix && !target.pathname.startsWith(`${prefix}/`)) return;
        const next = `${target.pathname.slice(prefix.length) || '/'}${target.search}`;
        navigate(next);
      }
    };
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, [session]);

  // Close the page list on outside click or Escape
  useEffect(() => {
    if (!showRoutes) return;
    const onPointerDown = (e: MouseEvent) => {
      if (clusterRef.current && !clusterRef.current.contains(e.target as Node)) setShowRoutes(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowRoutes(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [showRoutes]);

  /**
   * Same transient-load recovery as the main preview bridge, in miniature: a mid-render Astro
   * restart can land this pane on an aborted or 502/504 error page, so reload the current page
   * a few times before giving up (the Reload button remains for a manual retry).
   */
  const handleFrameLoad = () => {
    if (recoveryTimerRef.current) {
      clearTimeout(recoveryTimerRef.current);
      recoveryTimerRef.current = null;
    }
    const frame = iframeRef.current;
    if (!frame) return;
    try {
      const doc = frame.contentDocument;
      const href = frame.contentWindow?.location?.href;
      if (!href || href === 'about:blank' || !href.includes(`/p/${session.id}`)) return;
      if (doc?.getElementById('__halley-bridge-host')) {
        recoveryAttemptsRef.current = 0;
        return;
      }
      if (doc?.title === 'Preview starting…') return;
      const bodyText = doc?.body?.textContent || '';
      const isEmptyAbortedDoc = Boolean(
        doc && (doc.body?.innerHTML.trim() ?? '') === '' && (doc.head?.innerHTML.trim() ?? '') === '',
      );
      if (!TRANSIENT_PREVIEW_ERROR_RE.test(bodyText) && !isEmptyAbortedDoc) return;
      if (recoveryAttemptsRef.current >= 10) return;
      recoveryAttemptsRef.current += 1;
      recoveryTimerRef.current = setTimeout(() => {
        recoveryTimerRef.current = null;
        const f = iframeRef.current;
        if (f) replaceFrameLocation(f, previewPath(session, routeRef.current));
      }, 1_500);
    } catch (err) {
      reportIgnored(err, 'split pane load inspection skipped (cross-origin)');
    }
  };

  const isHome = samePreviewPage(route, '/');

  return (
    <div
      className="relative flex h-full shrink-0 flex-col overflow-hidden bg-white sm:rounded-xl sm:border sm:border-[#E7E5E4] sm:shadow-sm"
      style={{ width: viewport === 'desktop' ? 'calc(50% - 8px)' : viewport === 'tablet' ? '768px' : '390px' }}
    >
      <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-[#E7E5E4] bg-[#FAF9F7] px-2">
        <div ref={clusterRef} className="relative flex min-w-0 flex-1 items-center gap-1">
          <button
            type="button"
            onClick={() => setShowRoutes((prev) => !prev)}
            title={isHome ? 'Home Page (/) — click to switch pages' : `${route} — click to switch pages`}
            aria-label="Switch page in second view"
            aria-expanded={showRoutes}
            className={`inline-flex h-7 min-w-0 max-w-full items-center gap-1 rounded-[7px] border bg-white px-2.5 text-left shadow-[0_1px_1px_rgba(0,0,0,0.02)] transition ${
              showRoutes ? 'border-[#C7C2BA] ring-2 ring-stone-900/[0.05]' : 'border-[#E2DFDA] hover:border-stone-300'
            }`}
          >
            <span className="truncate text-xs font-medium text-stone-800">
              {isHome ? 'Home Page' : route}
            </span>
            <ChevronDown className="h-3 w-3 shrink-0 text-stone-400" />
          </button>

          {showRoutes && (
            <div
              role="dialog"
              aria-label="Switch page in second view"
              className="absolute left-0 top-9 z-40 max-h-72 w-[280px] overflow-y-auto rounded-xl border border-stone-300 bg-white p-2 shadow-xl"
            >
              {siteRoutes.map((r) => {
                const active = samePreviewPage(route, r.route);
                const routeHome = samePreviewPage(r.route, '/');
                return (
                  <button
                    key={r.route}
                    type="button"
                    onClick={() => {
                      setShowRoutes(false);
                      navigate(r.route);
                    }}
                    className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-[11.5px] transition ${
                      active
                        ? 'bg-[#F5F3F0] font-semibold text-stone-900'
                        : 'text-stone-600 hover:bg-stone-50 hover:text-stone-900'
                    }`}
                  >
                    <span className={routeHome ? 'truncate font-medium' : 'truncate font-mono'}>
                      {routeHome ? 'Home Page' : r.route}
                    </span>
                    {active && <Check className="h-3.5 w-3.5 shrink-0 text-stone-800" />}
                  </button>
                );
              })}
              {siteRoutes.length === 0 && (
                <p className="px-2 py-3 text-xs text-stone-400">Loading pages…</p>
              )}
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={reload}
          title="Reload this page"
          aria-label="Reload this page"
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] text-stone-500 transition hover:bg-stone-200/60 hover:text-stone-900"
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={onClose}
          title="Turn off split view"
          aria-label="Turn off split view"
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] text-stone-500 transition hover:bg-stone-200/60 hover:text-stone-900"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      <iframe
        ref={iframeRef}
        src={startSrcRef.current}
        onLoad={handleFrameLoad}
        title="Second preview"
        className="min-h-0 w-full flex-1 border-0"
      />
    </div>
  );
}
