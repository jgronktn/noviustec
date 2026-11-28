// Render an attachment-less email (receipt/invoice in the body) into a
// self-contained, safe HTML document we can archive and show in the UI.
//
// Why sanitize: the frontend opens documents as blob: URLs, which run with
// the APP's origin. Raw vendor HTML could execute script with access to
// the logged-in session. Two layers of defense:
//   1. sanitize-html strips scripts, event handlers, forms, iframes, etc.
//   2. A CSP <meta> placed before any email content forbids script,
//      plugins, forms, and <base> rewrites even if something slips through.
// Remote images (vendor logos) are allowed so the archive looks like the
// original; layout styles are kept inline.

import sanitizeHtml from "sanitize-html";

const CSP =
  "default-src 'none'; img-src https: data: cid:; style-src 'unsafe-inline'; " +
  "font-src https: data:; form-action 'none'; base-uri 'none'";

const SANITIZE_OPTIONS = {
  allowedTags: sanitizeHtml.defaults.allowedTags.concat([
    "img", "center", "font", "span", "div", "table", "thead", "tbody", "tfoot",
    "tr", "td", "th", "colgroup", "col", "hr", "br", "style",
  ]),
  allowedAttributes: {
    "*": ["style", "align", "valign", "width", "height", "bgcolor", "color",
      "border", "cellpadding", "cellspacing", "colspan", "rowspan", "class", "dir"],
    a: ["href", "title", "target", "rel"],
    img: ["src", "alt", "title", "width", "height"],
    font: ["face", "size", "color"],
  },
  allowedSchemes: ["http", "https", "mailto", "tel", "data", "cid"],
  allowedSchemesByTag: { img: ["https", "data", "cid"] },
  allowVulnerableTags: true, // for <style>; CSP + no-script make this safe
  transformTags: {
    a: sanitizeHtml.simpleTransform("a", { target: "_blank", rel: "noopener noreferrer" }),
  },
};

/**
 * Build the archived HTML for a Postmark-shaped payload's body.
 * Returns null when the email has no meaningful body.
 *
 * @param {object} payload - Postmark inbound (or upload-shaped) payload
 * @returns {string|null}
 */
export function renderEmailDocument(payload) {
  const html = typeof payload?.HtmlBody === "string" ? payload.HtmlBody.trim() : "";
  const text = typeof payload?.TextBody === "string" ? payload.TextBody.trim() : "";
  if (!html && !text) return null;

  const bodyHtml = html
    ? sanitizeHtml(html, SANITIZE_OPTIONS)
    : `<pre style="white-space:pre-wrap;font-family:inherit">${escapeHtml(text)}</pre>`;
  if (!bodyHtml.trim()) return null;

  const headerRows = [
    ["From", payload?.From],
    ["To", payload?.To],
    ["Subject", payload?.Subject],
    ["Date", payload?.Date],
  ]
    .filter(([, v]) => v)
    .map(([k, v]) => `<tr><th>${k}</th><td>${escapeHtml(String(v))}</td></tr>`)
    .join("");

  return `<!doctype html>
<html>
<head>
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(String(payload?.Subject ?? "Email"))}</title>
<style>
  .nv-email-header { font: 13px/1.4 system-ui, sans-serif; border-collapse: collapse;
    margin: 0 0 16px; padding-bottom: 8px; border-bottom: 1px solid #ccc; width: 100%; }
  .nv-email-header th { text-align: left; color: #666; padding: 2px 12px 2px 0; width: 1%; white-space: nowrap; }
  .nv-email-header td { padding: 2px 0; }
  .nv-email-note { font: 12px system-ui, sans-serif; color: #888; margin: 0 0 8px; }
</style>
</head>
<body>
<p class="nv-email-note">Archived copy of an email receipt (no attachment). Scripts and forms removed.</p>
<table class="nv-email-header">${headerRows}</table>
${bodyHtml}
</body>
</html>
`;
}

function escapeHtml(s) {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
