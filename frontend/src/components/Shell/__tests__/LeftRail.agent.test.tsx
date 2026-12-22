import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it } from 'vitest';

import { AppShell } from '../AppShell';
import { LeftRail } from '../LeftRail';

import { useAgentStore } from '@/stores/useAgentStore';
import { useSidebarStore } from '@/stores/useSidebarStore';

beforeEach(() => {
  useAgentStore.setState({ panelOpen: false });
  useSidebarStore.setState({ pending: null, current: { panel: 'filter', open: false } });
});

describe('LeftRail Agent entry', () => {
  it('toggles the agent dock on the log view', () => {
    render(
      <MemoryRouter initialEntries={['/']}>
        <LeftRail />
      </MemoryRouter>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Agent' }));
    expect(useAgentStore.getState().panelOpen).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Agent' }));
    expect(useAgentStore.getState().panelOpen).toBe(false);
  });

  it('returns to the log view with the dock open from another page', () => {
    render(
      <MemoryRouter initialEntries={['/import']}>
        <LeftRail />
        <Routes>
          <Route path="/" element={<div>Log view</div>} />
          <Route path="/import" element={<div>Import page</div>} />
        </Routes>
      </MemoryRouter>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Agent' }));
    expect(screen.getByText('Log view')).toBeTruthy();
    expect(useAgentStore.getState().panelOpen).toBe(true);
  });
});

describe('LeftRail sidebar store integration', () => {
  it('toggles sidebar panels on Home via useSidebarStore and closes via Logs', () => {
    render(
      <MemoryRouter initialEntries={['/']}>
        <LeftRail />
      </MemoryRouter>
    );
    expect(screen.getByRole('button', { name: 'Logs' })).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    expect(useSidebarStore.getState().pending).toEqual({ panel: 'filter', open: true });

    act(() => {
      useSidebarStore.setState({ pending: null, current: { panel: 'filter', open: true } });
    });
    expect(screen.getByRole('button', { name: 'Filters' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Logs' })).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(screen.getByRole('button', { name: 'Fields' }));
    expect(useSidebarStore.getState().pending).toEqual({ panel: 'fields', open: true });

    fireEvent.click(screen.getByRole('button', { name: 'Logs' }));
    expect(useSidebarStore.getState().pending).toEqual({ panel: 'filter', open: false });
  });

  it('navigates back to Home and queues panel open when clicked from Import', () => {
    render(
      <MemoryRouter initialEntries={['/import']}>
        <LeftRail />
        <Routes>
          <Route path="/" element={<div>Log view</div>} />
          <Route path="/import" element={<div>Import page</div>} />
        </Routes>
      </MemoryRouter>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Fields' }));
    expect(screen.getByText('Log view')).toBeTruthy();
    expect(useSidebarStore.getState().pending).toEqual({ panel: 'fields', open: true });
  });

  it('does not highlight Row coloring when off Home', () => {
    useSidebarStore.setState({ current: { panel: 'styling', open: true } });
    render(
      <MemoryRouter initialEntries={['/settings/patterns']}>
        <LeftRail />
      </MemoryRouter>
    );
    expect(screen.getByRole('button', { name: 'Row coloring' })).toHaveAttribute(
      'aria-pressed',
      'false'
    );
    expect(screen.getByRole('button', { name: 'Settings' })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
  });
});

describe('AppShell persistent chrome', () => {
  it('keeps the brand cell and navigation rail mounted across Home, Import, and Settings', () => {
    const { container } = render(
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route element={<AppShell />}>
            <Route path="/" element={<div>Home page</div>} />
            <Route path="/import" element={<div>Import page</div>} />
            <Route path="/settings" element={<div>Settings page</div>} />
          </Route>
        </Routes>
      </MemoryRouter>
    );

    const railBefore = container.querySelector('nav.ls-workspace-rail');
    const brandBefore = container.querySelector('[data-native-drag="true"]');
    expect(railBefore).toBeTruthy();
    expect(brandBefore).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Import' }));
    expect(screen.getByText('Import page')).toBeTruthy();
    expect(container.querySelector('nav.ls-workspace-rail')).toBe(railBefore);
    expect(container.querySelector('[data-native-drag="true"]')).toBe(brandBefore);

    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(screen.getByText('Settings page')).toBeTruthy();
    expect(container.querySelector('nav.ls-workspace-rail')).toBe(railBefore);
    expect(container.querySelector('[data-native-drag="true"]')).toBe(brandBefore);
  });
});
