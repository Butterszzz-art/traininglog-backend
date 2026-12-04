// Shared look for every email we send ourselves (src/authEmail.js for
// password reset / verification, src/lifecycleEmails.js for welcome, recaps
// and summaries): white card on #f2f4f3, the app icon on top, a green
// button, a small footer.
//
// Table layout with inline styles: the only thing Gmail, Outlook and Apple
// Mail all render the same way. Every value that reaches the HTML goes
// through escapeHtml; the block helpers below take plain text and escape it
// themselves, so callers only hand raw HTML to renderLayout via `blocks`
// built from these helpers.
'use strict';

const LOGO_URL = 'https://pocketcoachcoms.org/public/icons/icon-192.png';
const SITE_URL = 'https://pocketcoachcoms.org';
const BRAND = '#2d7d5b';
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const INK = '#18201c';
const MUTED = '#55605a';
const FAINT = '#7a847e';
const LINE = '#e3e8e5';

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ── Blocks (each returns an HTML string for the card body) ─────────────────

function paragraph(text, { size = 16, color = INK, margin = '0 0 16px' } = {}) {
  return `<p style="margin:${margin};font-size:${size}px;line-height:1.55;color:${color};">${escapeHtml(text)}</p>`;
}

function smallText(text, { margin = '0 0 12px', color = MUTED } = {}) {
  return paragraph(text, { size: 14, color, margin });
}

function button(label, href, { margin = '8px 0 28px' } = {}) {
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:${margin};">
          <tr><td align="center" bgcolor="${BRAND}" style="border-radius:10px;">
            <a href="${escapeHtml(href)}" style="display:inline-block;padding:14px 28px;font-family:${FONT};font-size:16px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:10px;">${escapeHtml(label)}</a>
          </td></tr>
        </table>`;
}

function divider() {
  return `<hr style="border:0;border-top:1px solid ${LINE};margin:4px 0 20px;">`;
}

function subheading(text) {
  return `<h2 style="margin:8px 0 12px;font-size:16px;line-height:1.4;font-weight:700;color:#0b130d;">${escapeHtml(text)}</h2>`;
}

// Up to 4 big numbers in a row: [{ label, value, note? }]. Two per row on
// narrow screens would need media queries Outlook ignores, so cells simply
// shrink; values are short ("3", "12,450 kg").
function statGrid(stats) {
  // Gaps come from padding on the outer cells (spacer cells and
  // border-spacing collapse in some clients); the tile is an inner table.
  const last = stats.length - 1;
  const cells = stats.map((s, i) => `<td width="${Math.floor(100 / stats.length)}%" valign="top" style="padding:0 ${i === last ? 0 : 4}px 0 ${i === 0 ? 0 : 4}px;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td valign="top" style="padding:14px 6px;background:#f6f8f7;border-radius:12px;text-align:center;">
              <div style="font-size:22px;line-height:1.2;font-weight:700;color:#0b130d;">${escapeHtml(s.value)}</div>
              <div style="margin-top:4px;font-size:12px;line-height:1.3;color:${MUTED};text-transform:uppercase;letter-spacing:.04em;">${escapeHtml(s.label)}</div>
              ${s.note ? `<div style="margin-top:4px;font-size:12px;line-height:1.3;font-weight:600;color:${s.noteColor || BRAND};">${escapeHtml(s.note)}</div>` : ''}
            </td></tr></table>
          </td>`);
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 24px;">
          <tr>${cells.join('')}</tr>
        </table>`;
}

// Numbered steps or a plain list: [{ title, text }] or ['text', …].
function list(items, { numbered = false } = {}) {
  const rows = items.map((item, i) => {
    const title = typeof item === 'string' ? '' : item.title;
    const text = typeof item === 'string' ? item : item.text;
    const marker = numbered
      ? `<div style="width:26px;height:26px;border-radius:13px;background:#e6f2ec;color:${BRAND};font-size:13px;font-weight:700;line-height:26px;text-align:center;">${i + 1}</div>`
      : `<div style="width:8px;height:8px;margin:8px 9px 0;border-radius:4px;background:${BRAND};"></div>`;
    return `<tr>
            <td width="34" valign="top" style="padding:0 0 14px;">${marker}</td>
            <td valign="top" style="padding:2px 0 14px;font-size:15px;line-height:1.5;color:${INK};">
              ${title ? `<strong style="color:#0b130d;">${escapeHtml(title)}</strong><br>` : ''}${escapeHtml(text)}
            </td>
          </tr>`;
  });
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 12px;">
          ${rows.join('\n          ')}
        </table>`;
}

// Label / value rows, e.g. top lifts: [{ label, value, note? }].
function keyValueRows(rows) {
  const trs = rows.map(r => `<tr>
            <td style="padding:10px 0;border-bottom:1px solid ${LINE};font-size:15px;line-height:1.4;color:${INK};">${escapeHtml(r.label)}</td>
            <td align="right" style="padding:10px 0;border-bottom:1px solid ${LINE};font-size:15px;line-height:1.4;font-weight:600;color:#0b130d;white-space:nowrap;">${escapeHtml(r.value)}${r.note ? `<span style="margin-left:8px;font-size:12px;font-weight:700;color:${BRAND};">${escapeHtml(r.note)}</span>` : ''}</td>
          </tr>`);
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 24px;">
          ${trs.join('\n          ')}
        </table>`;
}

// A tinted call-out (the weekly nudge).
function callout(text) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 24px;">
          <tr><td style="padding:14px 16px;background:#e6f2ec;border-radius:12px;font-size:15px;line-height:1.5;color:#1d4f3a;">${escapeHtml(text)}</td></tr>
        </table>`;
}

// ── Page ───────────────────────────────────────────────────────────────────

/**
 * Wraps card content in the branded page.
 * @param {object} o
 * @param {string} o.title       <title>, usually the subject
 * @param {string} o.preheader   inbox preview text
 * @param {string} o.heading     the card's h1
 * @param {string} [o.greeting]  e.g. "Hi gael," (plain text)
 * @param {string} o.blocks      card body HTML, built from the helpers above
 * @param {string} [o.footerNote]     plain text line above the © line
 * @param {string} [o.unsubscribeUrl] adds "Unsubscribe" + preferences note
 * @param {string} [o.footerReason]   why they get this email (plain text)
 */
function renderLayout({ title, preheader, heading, greeting, blocks, footerNote = 'Questions? Just reply to this email.', unsubscribeUrl, footerReason }) {
  const year = new Date().getFullYear();
  const footerLines = [];
  if (footerReason) footerLines.push(escapeHtml(footerReason));
  if (unsubscribeUrl) {
    footerLines.push(`<a href="${escapeHtml(unsubscribeUrl)}" style="color:#8a948e;">Unsubscribe</a> &middot; or change which emails you get in the app under Settings &rsaquo; Reminders.`);
  }
  if (footerNote) footerLines.push(escapeHtml(footerNote));
  footerLines.push(`&copy; ${year} Pocket Coach &middot; <a href="${SITE_URL}" style="color:#8a948e;">pocketcoachcoms.org</a>`);

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${escapeHtml(title)}</title>
</head>
<body style="margin:0;padding:0;background:#f2f4f3;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f2f4f3;">
  <tr><td align="center" style="padding:32px 16px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px;">
      <tr><td align="center" style="padding:0 0 20px;">
        <a href="${SITE_URL}" style="text-decoration:none;">
          <img src="${LOGO_URL}" width="56" height="56" alt="Pocket Coach" style="display:block;border:0;border-radius:14px;">
        </a>
      </td></tr>
      <tr><td style="background:#ffffff;border-radius:16px;border:1px solid ${LINE};padding:36px 32px;font-family:${FONT};color:${INK};">
        <h1 style="margin:0 0 20px;font-size:22px;line-height:1.3;font-weight:700;color:#0b130d;">${escapeHtml(heading)}</h1>
        ${greeting ? `<p style="margin:0 0 12px;font-size:16px;line-height:1.55;">${escapeHtml(greeting)}</p>\n        ` : ''}${blocks}
      </td></tr>
      <tr><td align="center" style="padding:24px 16px 0;font-family:${FONT};font-size:12px;line-height:1.6;color:#8a948e;">
        ${footerLines.join('<br>\n        ')}
      </td></tr>
    </table>
  </td></tr>
</table>
</body>
</html>`;
}

// Plain-text footer matching renderLayout's.
function textFooter({ unsubscribeUrl, footerReason } = {}) {
  const lines = ['', '— Pocket Coach', SITE_URL];
  if (footerReason) lines.push('', footerReason);
  if (unsubscribeUrl) lines.push(`Unsubscribe: ${unsubscribeUrl}`);
  return lines.join('\n');
}

module.exports = {
  renderLayout, textFooter, escapeHtml,
  paragraph, smallText, button, divider, subheading, statGrid, list, keyValueRows, callout,
  LOGO_URL, SITE_URL, BRAND, FONT,
};
