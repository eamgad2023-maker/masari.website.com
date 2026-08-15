// Single source of truth for the backend origin every page talks to.
// This is the *web* dev target (localhost). The Capacitor mobile build
// gets its own copy of this exact file with a LAN IP instead —
// mobile-www/config.js — since a Capacitor WebView's "localhost" isn't
// the machine running the backend. `npm run sync-web` copies app.html
// and login.html into mobile-www/ but deliberately leaves
// mobile-www/config.js alone, so the two targets can never fall out of
// sync by someone forgetting to hand-edit a URL buried inside a copied
// HTML file — only this one line differs between them.
window.STUDYPATH_CONFIG = {
  BACKEND_URL: 'http://localhost:3000'
};
