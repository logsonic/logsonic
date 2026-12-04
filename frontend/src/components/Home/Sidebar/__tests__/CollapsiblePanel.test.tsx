import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { LeftPanelContent } from '../CollapsiblePanel';

describe('LeftPanelContent resize behavior', () => {
  it('suppresses width transition during pointer drag, clamps to [240, 640], and supports keyboard resize', () => {
    const onWidthChange = vi.fn();
    const onResizingChange = vi.fn();

    const { container, rerender } = render(
      <LeftPanelContent
        isCollapsed={false}
        onToggleCollapse={vi.fn()}
        sidebarWidth={400}
        onSidebarWidthChange={onWidthChange}
        onResizingChange={onResizingChange}
        leftOffset={56}
        topOffset={44}
        tabs={[{ id: 'filter', icon: <span>F</span>, label: 'Filter', content: <div>Body</div> }]}
      />
    );

    const panel = container.firstElementChild as HTMLElement;
    expect(panel.className).toContain('transition-[width]');

    const sep = screen.getByRole('separator', { name: 'Resize sidebar' });
    expect(sep.getAttribute('aria-valuemin')).toBe('240');
    expect(sep.getAttribute('aria-valuemax')).toBe('640');
    expect(sep.getAttribute('aria-valuenow')).toBe('400');

    // Start dragging -> transition-[width] disabled and parent notified
    fireEvent.mouseDown(sep, { clientX: 456 });
    expect(onResizingChange).toHaveBeenLastCalledWith(true);
    expect(panel.className).not.toContain('transition-[width]');

    // Drag far left -> clamps to 240
    fireEvent.mouseMove(document, { clientX: 50 });
    expect(onWidthChange).toHaveBeenLastCalledWith(240);

    // Drag far right -> clamps to 640
    fireEvent.mouseMove(document, { clientX: 1200 });
    expect(onWidthChange).toHaveBeenLastCalledWith(640);

    // Release -> transition-[width] restored
    fireEvent.mouseUp(document);
    expect(onResizingChange).toHaveBeenLastCalledWith(false);
    expect(panel.className).toContain('transition-[width]');

    // Keyboard resize clamping
    rerender(
      <LeftPanelContent
        isCollapsed={false}
        onToggleCollapse={vi.fn()}
        sidebarWidth={630}
        onSidebarWidthChange={onWidthChange}
        leftOffset={56}
        topOffset={44}
        tabs={[{ id: 'filter', icon: <span>F</span>, label: 'Filter', content: <div>Body</div> }]}
      />
    );
    fireEvent.keyDown(screen.getByRole('separator', { name: 'Resize sidebar' }), {
      key: 'ArrowRight',
    });
    expect(onWidthChange).toHaveBeenLastCalledWith(640);
  });
});
