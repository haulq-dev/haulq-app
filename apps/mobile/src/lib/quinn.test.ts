/**
 * The answer stream has to go through the WebView's own `fetch`: native
 * networking (`CapacitorHttp`) can't stream or be stopped.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { openQuinnStream, readAiConsent, writeAiConsent } from './quinn.ts';

afterEach(() => {
  delete (window as { CapacitorWebFetch?: unknown }).CapacitorWebFetch;
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('openQuinnStream', () => {
  it("uses the WebView's fetch, not the patched one, with the abort signal", async () => {
    const patched = vi.fn();
    const webView = vi.fn().mockResolvedValue(new Response(''));
    vi.stubGlobal('fetch', patched);
    (window as { CapacitorWebFetch?: unknown }).CapacitorWebFetch = webView;
    const { signal } = new AbortController();

    await openQuinnStream('{}', signal);

    expect(patched).not.toHaveBeenCalled();
    expect(webView).toHaveBeenCalledWith('/api/v1/quinn/messages', expect.objectContaining({ method: 'POST', body: '{}', signal }));
  });

  it('uses fetch in a plain browser', async () => {
    const plain = vi.fn().mockResolvedValue(new Response(''));
    vi.stubGlobal('fetch', plain);
    await openQuinnStream('{}', new AbortController().signal);
    expect(plain).toHaveBeenCalledOnce();
  });
});

describe('AI consent', () => {
  it('is unset until chosen, then remembered on the device', () => {
    expect(readAiConsent()).toBeNull();
    writeAiConsent('declined');
    expect(readAiConsent()).toBe('declined');
  });
});
