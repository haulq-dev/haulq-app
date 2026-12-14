import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { parseQuinnBlocks as parseBlocks } from '@haulq/client';
import { QuinnAnswer } from './QuinnAnswer.tsx';

describe('QuinnAnswer', () => {
  it('bolds **text** instead of showing the asterisks', () => {
    const { container } = render(<QuinnAnswer text="**Summit Freight** pays best, at **$2.27 per mile**." />);
    expect(container.textContent).toBe('Summit Freight pays best, at $2.27 per mile.');
    expect(screen.getByText('Summit Freight').tagName).toBe('STRONG');
    expect(screen.getByText('$2.27 per mile').tagName).toBe('STRONG');
  });

  it('turns paragraphs, numbered and bullet lists into blocks', () => {
    const text = 'Ranked:\n1. Summit: $2.27\n2. Bluestem: $2.26\n\nNotes:\n- one\n- two';
    expect(parseBlocks(text).map((b) => b.kind)).toEqual(['p', 'ol', 'p', 'ul']);
    const { container } = render(<QuinnAnswer text={text} />);
    expect(container.querySelectorAll('ol li')).toHaveLength(2);
    expect(container.querySelectorAll('ul li')).toHaveLength(2);
  });

  it('renders a small table', () => {
    const text = '| Broker | Days |\n|---|---|\n| Heartland | 19.1 |\n| Summit | 23.6 |';
    const { container } = render(<QuinnAnswer text={text} />);
    expect(container.querySelectorAll('th')).toHaveLength(2);
    expect(container.querySelectorAll('tbody tr')).toHaveLength(2);
  });

  it('never renders model text as HTML', () => {
    const { container } = render(<QuinnAnswer text={'<img src=x onerror="alert(1)"> **<b>hi</b>**'} />);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('b')).toBeNull();
    expect(container.textContent).toContain('<img src=x');
  });

  it('shows a half-streamed bold marker as text until it closes', () => {
    const { container } = render(<QuinnAnswer text="**Summ" />);
    expect(container.textContent).toBe('**Summ');
  });
});
