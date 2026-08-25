// Single source of truth for the backend origin every page talks to.
// Picks the right target automatically by hostname, so the same file
// works locally and on the live domain with no manual swapping before
// a deploy: localhost/127.0.0.1 talk to the local backend, everything
// else (the real domain) talks to the deployed Render backend.
//
// The Capacitor mobile build gets its own copy of this exact file with
// a LAN IP instead — mobile-www/config.js — since a Capacitor WebView's
// "localhost" isn't the machine running the backend. `npm run sync-web`
// copies app.html and login.html into mobile-www/ but deliberately
// leaves mobile-www/config.js alone, so the two targets can never fall
// out of sync by someone forgetting to hand-edit a URL buried inside a
// copied HTML file — only this file differs between the two targets.
window.STUDYPATH_CONFIG = {
  BACKEND_URL: (location.hostname === 'localhost' || location.hostname === '127.0.0.1')
    ? 'http://localhost:3000'
    : 'https://studypath-backend-zali.onrender.com'
};
