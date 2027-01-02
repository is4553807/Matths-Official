"use strict";

const path = require("node:path");
const ejs = require("ejs");

// Use the same external assets in production and in the isolated UI previews.
// Never alter a JSON response, a fragment, or a payment handoff.
function withLanguageControls(file, html) {
  if (/^(admin-|payment-result|parent-checkout|checkout|minor-payment-consent)/.test(path.basename(file))) return html;
  return html.replace(/<\/head>/i, `<link rel="stylesheet" href="/css/language-switcher.css" />
    <script defer src="/js/interface-language.js"></script>
  </head>`);
}

function renderPreview(file, options, callback) {
  ejs.renderFile(file, options, (error, html) =>
    error ? callback(error) : callback(null, withLanguageControls(file, html)));
}

module.exports = { withLanguageControls, renderPreview };
