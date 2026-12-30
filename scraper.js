// Full scrape. Downloads everything new or changed, and downloads again every conversation
// that an older version of these scripts saved. A stopped run carries on where it was.
//   node scraper.js              the whole account
//   node scraper.js --conv ID    one conversation
//   node scraper.js --rebuild    write the readable files again from the saved original data
//   node scraper.js --check      only compare the files on disk with the manifest
const { sync, saveOne, rebuild, run, loadManifest, printVerification } = require('./chatgpt');

const at = process.argv.indexOf('--conv');
if (process.argv.includes('--check')) printVerification(loadManifest());
else if (process.argv.includes('--rebuild')) rebuild();
else if (at > 0 && !process.argv[at + 1]) console.log('--conv needs a conversation ID');
else if (at > 0) run(() => saveOne(process.argv[at + 1]));
else run(() => sync({ refetchOld: true, acceptDeletions: process.argv.includes('--accept-deletions') }));
