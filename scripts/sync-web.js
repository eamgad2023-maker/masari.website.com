// Copies the web app's HTML pages and shared assets into mobile-www/
// for the Capacitor build. Deliberately never touches
// mobile-www/config.js — that file holds the LAN IP the mobile build
// needs instead of localhost (see config.js at the repo root for why),
// and it's the only thing that's supposed to differ between the two
// targets after a sync.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const dest = path.join(root, 'mobile-www');

fs.copyFileSync(path.join(root, 'app.html'), path.join(dest, 'index.html'));
fs.copyFileSync(path.join(root, 'login.html'), path.join(dest, 'login.html'));
fs.copyFileSync(path.join(root, 'motion.css'), path.join(dest, 'motion.css'));
fs.copyFileSync(path.join(root, 'motion.js'), path.join(dest, 'motion.js'));
fs.cpSync(path.join(root, 'fonts'), path.join(dest, 'fonts'), { recursive: true });

console.log('Synced app.html, login.html, motion.css, motion.js, and fonts/ into mobile-www/.');
