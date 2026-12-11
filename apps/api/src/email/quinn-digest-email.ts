/**
 * The weekly "What Quinn noticed" email. QUINN_BUILD_PLAN.md 1.7.
 *
 * `summary` is the model's wording, already number-checked by
 * `quinn/digest.ts`. `figures` are lines built by code from the carrier's
 * data, shown as they are so the carrier can check the summary against them.
 */

import type { Email } from './postmark.ts';

export interface QuinnDigestPayload {
  to: string;
  orgName: string;
  summary: string;
  figures: string[];
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** `webOrigin` is the app's origin — same reasoning as `exceptionAlertEmail`. */
export function quinnDigestEmail(payload: QuinnDigestPayload, webOrigin: string): Email {
  const link = webOrigin.replace(/\/$/, '');
  const subject = `What Quinn noticed this week at ${payload.orgName}`;

  const text = [
    payload.summary,
    '',
    'The figures:',
    ...payload.figures,
    '',
    'Open HaulQ:',
    link,
    '',
    'HaulQ — run every load, know every dollar.',
  ].join('\n');

  const html = [
    '<!doctype html><html><body style="margin:0;padding:24px;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',sans-serif;color:#123a63">',
    '<div style="max-width:520px;margin:0 auto;background:#fff;border:1px solid #d8dfe8;padding:32px">',
    '<p style="margin:0 0 16px;font-size:18px;font-weight:600">What Quinn noticed</p>',
    `<p style="margin:0 0 16px;font-size:15px;line-height:1.5">${escapeHtml(payload.summary)}</p>`,
    `<p style="margin:0 0 24px;font-size:13px;line-height:1.7">${payload.figures.map(escapeHtml).join('<br>')}</p>`,
    `<p style="margin:0 0 24px"><a href="${escapeHtml(link)}" style="display:inline-block;background:#ff6800;color:#fff;text-decoration:none;padding:12px 20px;font-weight:600;border-radius:2px">Open HaulQ</a></p>`,
    '</div></body></html>',
  ].join('');

  return { to: payload.to, subject, text, html, tag: 'quinn-digest' };
}
