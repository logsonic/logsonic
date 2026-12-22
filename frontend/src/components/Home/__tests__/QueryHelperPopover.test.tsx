import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { QueryHelperPopover } from '../QueryHelperPopover';

describe('QueryHelperPopover', () => {
  it('documents wildcards under Basics and fuzzy matching + tokenization under Advanced', () => {
    render(<QueryHelperPopover trigger={<button type="button">Search Help</button>} />);

    fireEvent.click(screen.getByRole('button', { name: 'Search Help' }));
    expect(screen.getByText('Query Syntax')).toBeTruthy();
    expect(screen.getByText('Wildcards')).toBeTruthy();
    expect(screen.getByText('service:auth*')).toBeTruthy();

    const advancedTab = screen.getByRole('tab', { name: 'Advanced' });
    fireEvent.mouseDown(advancedTab);
    fireEvent.click(advancedTab);

    expect(screen.getByText('Fuzzy Matching')).toBeTruthy();
    expect(screen.getByText('message:timeut~')).toBeTruthy();
    expect(screen.getByText('How Text Is Tokenized')).toBeTruthy();
  });
});
