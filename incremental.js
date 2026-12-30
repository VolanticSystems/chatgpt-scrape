// The everyday refresh: downloads only conversations that are new or changed.
//   node refresh-auth.js && node incremental.js
const { sync, run } = require('./chatgpt');

run(() => sync({ acceptDeletions: process.argv.includes('--accept-deletions') }));
