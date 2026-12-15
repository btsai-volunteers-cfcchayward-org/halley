// @vitest-environment happy-dom
import type { EditorSessionDto, SiteRouteEntryDto } from '@halley/shared';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SplitViewPane } from './SplitViewPane.js';

const session: EditorSessionDto = {
  id: 'd3a1c7f2-5b64-4c31-9e88-1f2b6c0a9f33',
  title: 'autumn newsletter',
  slug: 'autumn-newsletter',
  kind: 'edit',
  parentSessionId: null,
  revertsSha: null,
  revertReason: null,
  status: 'running',
  ownerUserId: 'u1',
  ownerName: 'Editor',
  ownerEmail: 'editor@example.com',
  ownerPicture: null,
  isOwner: true,
  canEdit: true,
  repo: 'acme/site',
  baseBranch: 'main',
  workingBranch: 'halley/autumn-d3a1c7',
  baseSha: 'abc1234',
  prevBaseSha: null,
  astroBase: '/',
  astroReady: true,
  changedFilesCount: 0,
  publishState: 'idle',
  publishError: null,
  prNumber: null,
  prUrl: null,
  mergedSha: null,
  mergedAt: null,
  archivedAt: null,
  volumeExpired: false,
  createdAt: '2026-11-28T19:39:00.000Z',
  lastActiveAt: '2026-11-28T19:39:56.000Z',
};

const ROUTES: SiteRouteEntryDto[] = [
  { route: '/', label: 'Home', unlisted: false },
  { route: '/about', label: 'About', unlisted: false },
  { route: '/visit', label: 'Visit', unlisted: false },
];

afterEach(() => {
  cleanup();
});

interface FakeWindow {
  location: { href: string; replace: (url: string) => void; reload: () => void };
}

/** Stands in for the pane's iframe browsing context (happy-dom does not load iframe pages). */
function stubFrameWindow(replace: (url: string) => void, reload: () => void): FakeWindow {
  const frame = screen.getByTitle('Second preview') as HTMLIFrameElement;
  const win: FakeWindow = {
    location: {
      href: `${window.location.origin}/p/${session.id}/`,
      replace,
      reload,
    },
  };
  Object.defineProperty(frame, 'contentWindow', { value: win, configurable: true });
  return win;
}

function postFromPreview(source: unknown, data: unknown) {
  const ev = new MessageEvent('message', {
    data,
    origin: window.location.origin,
  } as MessageEventInit);
  Object.defineProperty(ev, 'source', { value: source, configurable: true });
  window.dispatchEvent(ev);
}

describe('SplitViewPane', () => {
  it('renders the starting page and opens on a page picked from the list', () => {
    const onRouteChange = vi.fn();
    const { rerender } = render(
      <SplitViewPane
        session={session}
        siteRoutes={ROUTES}
        route="/about"
        onRouteChange={onRouteChange}
        onClose={vi.fn()}
        viewport="desktop"
      />,
    );

    const frame = screen.getByTitle('Second preview') as HTMLIFrameElement;
    expect(frame.getAttribute('src')).toBe(`/p/${session.id}/about`);

    fireEvent.click(screen.getByRole('button', { name: 'Switch page in second view' }));
    const list = screen.getByRole('dialog', { name: 'Switch page in second view' });
    expect(within(list).getByText('Home Page')).toBeTruthy();
    expect(within(list).getByText('/visit')).toBeTruthy();

    const replace = vi.fn();
    stubFrameWindow(replace, vi.fn());
    fireEvent.click(within(list).getByRole('button', { name: /visit/i }));
    expect(replace).toHaveBeenCalledWith(`${window.location.origin}/p/${session.id}/visit`);
    expect(onRouteChange).toHaveBeenCalledWith('/visit');

    rerender(
      <SplitViewPane
        session={session}
        siteRoutes={ROUTES}
        route="/visit"
        onRouteChange={onRouteChange}
        onClose={vi.fn()}
        viewport="desktop"
      />,
    );
    // The label follows the pane's page; the frame is never re-navigated by a re-render.
    expect(screen.getByTitle('/visit — click to switch pages')).toBeTruthy();
    expect(frame.getAttribute('src')).toBe(`/p/${session.id}/about`);
  });

  it('follows a link clicked inside the pane without adding a history step', () => {
    const onRouteChange = vi.fn();
    const { rerender } = render(
      <SplitViewPane
        session={session}
        siteRoutes={ROUTES}
        route="/"
        onRouteChange={onRouteChange}
        onClose={vi.fn()}
        viewport="desktop"
      />,
    );

    const replace = vi.fn();
    const win = stubFrameWindow(replace, vi.fn());

    postFromPreview(win, { type: 'halley:navigate-request', href: `${window.location.origin}/p/${session.id}/visit` });
    expect(replace).toHaveBeenCalledWith(`${window.location.origin}/p/${session.id}/visit`);
    expect(onRouteChange).toHaveBeenCalledWith('/visit');

    // The editor owns the route: once the new route is on the pane's props, a report of the same
    // page does not notify again, and a report of another page does.
    rerender(
      <SplitViewPane
        session={session}
        siteRoutes={ROUTES}
        route="/visit"
        onRouteChange={onRouteChange}
        onClose={vi.fn()}
        viewport="desktop"
      />,
    );
    onRouteChange.mockClear();
    postFromPreview(win, { type: 'halley:route-changed', route: '/visit', fullPath: '/visit', title: 'Visit' });
    expect(onRouteChange).not.toHaveBeenCalled();
    postFromPreview(win, { type: 'halley:route-changed', route: '/about', fullPath: '/about', title: 'About' });
    expect(onRouteChange).toHaveBeenCalledWith('/about');
  });

  it('ignores messages that do not come from its own frame', () => {
    const onRouteChange = vi.fn();
    render(
      <SplitViewPane
        session={session}
        siteRoutes={ROUTES}
        route="/"
        onRouteChange={onRouteChange}
        onClose={vi.fn()}
        viewport="desktop"
      />,
    );

    const win = stubFrameWindow(vi.fn(), vi.fn());
    postFromPreview({}, { type: 'halley:navigate-request', href: `${window.location.origin}/p/${session.id}/visit` });
    postFromPreview(null, { type: 'halley:route-changed', route: '/about', fullPath: '/about', title: 'About' });
    expect(onRouteChange).not.toHaveBeenCalled();
  });

  it('reloads its own page and reports the close', () => {
    const onRouteChange = vi.fn();
    const onClose = vi.fn();
    render(
      <SplitViewPane
        session={session}
        siteRoutes={ROUTES}
        route="/about"
        onRouteChange={onRouteChange}
        onClose={onClose}
        viewport="tablet"
      />,
    );

    const reload = vi.fn();
    const replace = vi.fn();
    stubFrameWindow(replace, reload);
    fireEvent.click(screen.getByRole('button', { name: 'Reload this page' }));
    expect(reload).toHaveBeenCalledTimes(1);
    expect(replace).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Turn off split view' }));
    expect(onClose).toHaveBeenCalledTimes(1);

    // Tablet width keeps the simulated device width instead of halving the stage.
    const pane = screen.getByTitle('Second preview').parentElement!;
    expect(pane.style.width).toBe('768px');
  });
});
