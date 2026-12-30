// Exchanges the cookies in cookies.txt for the Bearer token the other scripts need (.token).
// Usage: node refresh-auth.js && node incremental.js

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const COOKIES = path.join(__dirname, 'cookies.txt');
const TOKEN = path.join(__dirname, '.token');

function stop(message) {
  console.error(message);
  process.exit(1);
}

let cookies;
try {
  cookies = JSON.parse(fs.readFileSync(COOKIES, 'utf8').replace(/^\uFEFF/, ''));
} catch (e) {
  stop('cookies.txt is missing or is not JSON. Export the cookies of chatgpt.com as JSON and save them as cookies.txt.');
}
if (!Array.isArray(cookies) || !cookies.some(c => c.name && c.name.startsWith('__Secure-next-auth.session-token'))) {
  stop('cookies.txt has no ChatGPT session cookie. Log in at chatgpt.com, then export the cookies again.');
}

let body;
try {
  body = execFileSync('curl', [
    '-sS', '-m', '30', 'https://chatgpt.com/api/auth/session',
    '-H', 'Cookie: ' + cookies.map(c => c.name + '=' + c.value).join('; '),
    '-H', 'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
    '-H', 'Accept: application/json',
    '-H', 'Referer: https://chatgpt.com/',
    '-H', 'Sec-Fetch-Dest: empty',
    '-H', 'Sec-Fetch-Mode: cors',
    '-H', 'Sec-Fetch-Site: same-origin',
  ], { maxBuffer: 10 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
} catch (e) {
  // Not e.message: it repeats the whole command, cookies included
  stop('Could not reach chatgpt.com: ' + ((e.stderr && e.stderr.toString().trim()) || e.code));
}

let session;
try { session = JSON.parse(body); } catch (e) {
  stop('chatgpt.com did not answer with a session. It may be blocking automated requests; try again later.');
}
if (!session || !session.accessToken) stop('Not logged in. Log in at chatgpt.com, export the cookies again, rerun.');

// An old login can still answer, with the same expired token as last time. The token carries
// its own expiry date, which is not the session's.
let expires;
try {
  expires = new Date(JSON.parse(Buffer.from(session.accessToken.split('.')[1], 'base64url').toString()).exp * 1000);
} catch (e) {
  stop('chatgpt.com sent a token this script cannot read.');
}
if (session.error || !(expires > new Date())) stop('Login expired. Log in at chatgpt.com, export the cookies again, rerun.');

fs.writeFileSync(TOKEN, session.accessToken, { mode: 0o600 });
console.log(`Token saved (valid until ${expires.toLocaleString()})`);
