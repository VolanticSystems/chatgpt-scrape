const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const TOKEN = fs.readFileSync(path.join(__dirname, '.token'), 'utf8').trim();
const COOKIES = JSON.parse(fs.readFileSync(path.join(__dirname, 'cookies.txt'), 'utf8'))
  .map(c => c.name + '=' + c.value).join('; ');
const PROJECTS_DIR = path.join(__dirname, 'projects');
const MANIFEST_PATH = path.join(__dirname, 'manifest.json');
const DELAY_MS = 1200;
const NO_PROJECT = '[No Project]';

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';

// curl gets an argument list, not a shell string: Windows caps a shell command line at
// 8191 characters, which long cookies can exceed. Errors are rethrown without the
// arguments, so the token and cookies never reach the log.
function runCurl(args) {
  try {
    return execFileSync('curl', args, { maxBuffer: 50 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    const stderr = e.stderr ? e.stderr.toString().trim() : '';
    throw new Error(`curl failed (${e.status === undefined ? e.code : 'exit ' + e.status}): ${stderr.substring(0, 200)}`);
  }
}

// curl exits 0 on HTTP errors, so the status is appended to the body and checked here.
// An error response is never returned as content.
function curlGet(urlPath) {
  const raw = runCurl([
    '-s', '-w', '\n%{http_code}', 'https://chatgpt.com/backend-api' + urlPath,
    '-H', `Authorization: Bearer ${TOKEN}`,
    '-H', `Cookie: ${COOKIES}`,
    '-H', `User-Agent: ${UA}`,
    '-H', 'Accept: application/json',
    '-H', 'Referer: https://chatgpt.com/',
    '-H', 'Sec-Fetch-Dest: empty',
    '-H', 'Sec-Fetch-Mode: cors',
    '-H', 'Sec-Fetch-Site: same-origin',
  ]).toString();
  const cut = raw.lastIndexOf('\n');
  const status = raw.substring(cut + 1).trim();
  const body = raw.substring(0, cut);
  if (status !== '200') throw new Error(`HTTP ${status}: ${body.substring(0, 120)}`);
  return JSON.parse(body);
}

// Same as curlGet, but waits and tries again when rate-limited (HTTP 429)
async function apiGet(urlPath) {
  const waits = [30, 60, 120, 240]; // seconds; after the last one the error is reported
  for (let attempt = 0; ; attempt++) {
    try {
      return curlGet(urlPath);
    } catch (e) {
      if (!e.message.startsWith('HTTP 429') || attempt >= waits.length) throw e;
      console.log(`    Rate limited, waiting ${waits[attempt]}s...`);
      await sleep(waits[attempt] * 1000);
    }
  }
}

// Only ChatGPT itself gets the token and cookies. Other storage servers use signed addresses.
function isChatGPT(url) {
  const u = new URL(url);
  return u.protocol === 'https:' && (u.hostname === 'chatgpt.com' || u.hostname.endsWith('.chatgpt.com'));
}

// Downloads next to the target first, so a failed download never damages an existing copy.
// --fail: an HTTP error must not be saved as if it were the file.
function curlDownload(url, outputPath, emptyIsFine = false) {
  const partPath = outputPath + '.part';
  const login = isChatGPT(url) ? ['-H', `Authorization: Bearer ${TOKEN}`, '-H', `Cookie: ${COOKIES}`] : [];
  try {
    fs.writeFileSync(partPath, '');
    runCurl([
      '-sS', '--fail', '-o', partPath, url, ...login,
      '-H', `User-Agent: ${UA}`,
      '-H', 'Accept: */*',
      '-H', 'Referer: https://chatgpt.com/',
    ]);
    if (fs.statSync(partPath).size === 0 && !emptyIsFine) throw new Error('the download was empty');
    fs.renameSync(partPath, outputPath);
  } finally {
    fs.rmSync(partPath, { force: true });
  }
}

function safeName(name) {
  return (name || 'Untitled').replace(/[<>:"/\\|?*]/g, '_').replace(/\s+/g, ' ').trim();
}

// File ID -> name to save it under. Files that share a name (pasted images are often all
// called "image.png") each get their ID added, so none overwrites another.
function uniqueNames(files) {
  const byId = new Map(files.map(f => {
    const ext = path.extname(f.name);
    return [f.id, { base: safeName(path.basename(f.name, ext)), ext }];
  }));
  const count = {};
  const key = n => (n.base + n.ext).toLowerCase();
  for (const n of byId.values()) count[key(n)] = (count[key(n)] || 0) + 1;
  const names = {};
  for (const [id, n] of byId) names[id] = n.base + (count[key(n)] > 1 ? ' - ' + safeName(id) : '') + n.ext;
  return names;
}

function imageNames(messages) {
  return uniqueNames(messages.flatMap(msg => msg.images.map(img => {
    const att = msg.attachments.find(a => a.id === img.fileId);
    const name = (att && att.name) || img.fileId;
    return { id: img.fileId, name: path.extname(name) ? name : name + '.jpg' };
  })));
}

// Folder -> uniqueNames for its project files. Projects with the same name share a folder.
function projectFileNames(sidebarItems) {
  const byFolder = {};
  for (const item of sidebarItems) {
    const folder = safeName(item.gizmo.gizmo.display.name.trim());
    if (!byFolder[folder]) byFolder[folder] = [];
    for (const f of item.gizmo.files || []) byFolder[folder].push({ id: f.file_id, name: f.name });
  }
  for (const folder of Object.keys(byFolder)) byFolder[folder] = uniqueNames(byFolder[folder]);
  return byFolder;
}

// Returns 'saved', 'gone' (ChatGPT no longer has it) or 'failed' (worth another try)
async function downloadImage(fileId, assetsDir, filename) {
  try {
    // Step 1: get signed download URL
    const dlInfo = await apiGet('/files/download/' + fileId + '?inline=false');
    if (!dlInfo.download_url) {
      console.log(`    Image no longer available: ${filename}`);
      return 'gone';
    }

    // Step 2: download the actual file
    if (!fs.existsSync(assetsDir)) fs.mkdirSync(assetsDir, { recursive: true });
    curlDownload(dlInfo.download_url, path.join(assetsDir, filename));
    return 'saved';
  } catch (e) {
    if (e.message.startsWith('HTTP 429')) throw e; // report the conversation as failed, not saved without its image
    if (/^HTTP (404|410|422)/.test(e.message)) {
      console.log(`    Image no longer available: ${filename}`);
      return 'gone';
    }
    console.log(`    ✗ Image ${filename}: ${e.message.substring(0, 100)}`);
    return 'failed';
  }
}

// "sediment://file_x" or, in older conversations, "file-service://file-x"
function imageFromPointer(pointer, part = {}) {
  const segments = (pointer || '').replace(/^[a-z-]+:\/\//, '').split('#');
  return {
    fileId: segments.find(s => /^file[-_]/.test(s)) || segments[0],
    width: part.width, height: part.height, sizeBytes: part.size_bytes
  };
}

// The parts of one message worth saving, or null. Left out on purpose: system messages,
// ChatGPT's reasoning notes, and the text that searches and file lookups returned to it.
function readMessage(msg) {
  const role = msg.author.role;
  const content = msg.content;
  const metadata = msg.metadata || {};
  const type = content.content_type;
  if (!['user', 'assistant', 'tool'].includes(role)) return null;
  if (['thoughts', 'reasoning_recap', 'user_editable_context', 'model_editable_context'].includes(type)) return null;
  if (role === 'tool' && (metadata.is_visually_hidden_from_conversation || metadata.command === 'context_stuff'
      || msg.author.name === 'file_search')) return null;

  const isCode = type === 'code' || type === 'execution_output';
  const texts = [], images = [];
  for (const p of content.parts || []) {
    if (typeof p === 'string') texts.push(p);
    else if (!p) continue;
    else if (p.content_type === 'image_asset_pointer') images.push(imageFromPointer(p.asset_pointer, p));
    else if (typeof p.text === 'string') texts.push(p.text); // e.g. what was said in a voice chat
    else texts.push(`[Not saved: ${p.content_type || 'unknown content'}]`);
  }
  if (typeof content.text === 'string') texts.push(content.text);
  else if (!content.parts && role !== 'tool') texts.push(`[Not saved: ${type || 'unknown content'}]`);

  // Charts and other pictures made by code that ChatGPT ran
  for (const m of (metadata.aggregate_result && metadata.aggregate_result.messages) || []) {
    if (m.message_type === 'image' && m.image_url) images.push(imageFromPointer(m.image_url, m));
  }

  const text = role === 'tool' && !isCode ? '' : texts.join('\n');
  if (!text.trim() && images.length === 0) return null;
  return {
    role, text, images, isCode,
    language: content.language && content.language !== 'unknown' ? content.language : '',
    attachments: metadata.attachments || [],
    contentRefs: metadata.content_references || [],
    searchResultGroups: metadata.search_result_groups || []
  };
}

function extractMessages(conv) {
  const messages = [];
  let nodeId = conv.current_node;
  while (nodeId) {
    const node = conv.mapping[nodeId];
    if (node.message && node.message.content && node.message.author) {
      const message = readMessage(node.message);
      if (message) messages.unshift(message);
    }
    nodeId = node.parent;
  }
  return messages;
}

// Replaces ChatGPT's citation markers with footnotes. `footnotes` (URL -> number) is shared
// by the whole conversation, so each number stands for one source.
function processCitations(text, contentRefs, searchResultGroups, footnotes) {
  // A marker such as "turn0search3" names a turn, a type and an index
  const urlByRef = {};
  const urlsByIndex = {};
  for (const grp of searchResultGroups) {
    for (const entry of (grp.entries || [])) {
      if (!entry.ref_id || !entry.url) continue;
      const { turn_index, ref_type, ref_index } = entry.ref_id;
      const url = entry.url.replace(/[?&]utm_source=chatgpt\.com$/, '');
      urlByRef[`turn${turn_index}${ref_type}${ref_index}`] = url;
      if (!urlsByIndex[ref_index]) urlsByIndex[ref_index] = new Set();
      urlsByIndex[ref_index].add(url);
    }
  }
  // Without an exact match, the index alone will do only if it can mean just one source
  const findUrl = (ref, index) => urlByRef[ref]
    || (urlsByIndex[index] && urlsByIndex[index].size === 1 ? [...urlsByIndex[index]][0] : null);

  // Strip the invisible characters ChatGPT puts around citations: private-use characters
  // and broken halves of surrogate pairs. Whole pairs are emoji and stay.
  let processedText = text.replace(/[\uE000-\uF8FF]|\p{Surrogate}/gu, '');

  // Parse citation blocks: "citeturnXXXtypeN(turnXXXtypeN)*"
  processedText = processedText.replace(/cite((?:turn\d+[a-z_]+\d+)+)/g, (fullMatch, inner) => {
    const marks = [];
    for (const [ref, index] of inner.matchAll(/turn\d+[a-z_]+(\d+)/g)) {
      const url = findUrl(ref, index);
      if (!url) continue;
      if (!footnotes.has(url)) footnotes.set(url, footnotes.size + 1);
      const mark = `[^${footnotes.get(url)}]`;
      if (!marks.includes(mark)) marks.push(mark);
    }
    return marks.join('');
  });

  // Clean up sources_footnote markers from content_references
  for (const ref of contentRefs) {
    if (ref.type === 'sources_footnote' && ref.matched_text) {
      processedText = processedText.replace(ref.matched_text, '');
    }
  }

  return processedText.trimEnd();
}

// Fences code with more backticks than it contains itself
function codeBlock(text, language) {
  const longest = Math.max(2, ...(text.match(/`+/g) || []).map(run => run.length));
  const fence = '`'.repeat(longest + 1);
  return fence + language + '\n' + text.trimEnd() + '\n' + fence;
}

const HEADINGS = { user: '## You', assistant: '## ChatGPT', tool: '## Tool output' };

function buildMarkdown(conv, messages, assetsFolder, imgNames) {
  let ct = conv.create_time, ut = conv.update_time;
  try { ct = new Date(ct * 1000).toISOString().replace('T', ' ').replace(/\.\d+Z/, ' UTC'); } catch(e) {}
  try { ut = new Date(ut * 1000).toISOString().replace('T', ' ').replace(/\.\d+Z/, ' UTC'); } catch(e) {}

  let md = `# ${conv.title || 'Untitled'}\n\n`;
  md += `**Created:** ${ct}\n`;
  md += `**Updated:** ${ut}\n`;
  md += `**Model:** ${conv.default_model_slug || 'unknown'}\n`;
  md += `**Conversation ID:** ${conv.conversation_id}\n\n---\n\n`;

  const footnotes = new Map(); // URL -> footnote number

  for (const msg of messages) {
    md += HEADINGS[msg.role] + '\n\n';

    // Add image references
    for (const img of msg.images) {
      const att = msg.attachments.find(a => a.id === img.fileId);
      const filename = att ? att.name : img.fileId + '.jpg';
      if (assetsFolder) {
        md += `![${filename}](${assetsFolder}/${imgNames[img.fileId]})\n\n`;
      } else {
        md += `[Image: ${filename} (${img.width}x${img.height})]\n\n`;
      }
    }

    // Process citations and add text
    const text = msg.isCode
      ? (msg.text.trim() ? codeBlock(msg.text, msg.language) : '')
      : processCitations(msg.text, msg.contentRefs, msg.searchResultGroups, footnotes);
    if (text.trim()) md += text + '\n\n';
  }

  // Add footnotes section
  if (footnotes.size > 0) {
    md += '---\n\n### References\n\n';
    for (const [url, num] of footnotes) md += `[^${num}]: ${url}\n`;
    md += '\n';
  }

  return md;
}

// Each saved file carries its conversation ID in the header. That ID, not the title,
// decides which conversation a file belongs to.
function idInFile(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const m = fs.readFileSync(filePath, 'utf8').match(/^\*\*Conversation ID:\*\* (\S+)$/m);
  return m ? m[1] : null;
}

// Picks a file name that no other conversation in the folder uses: "Title", else
// "Title (first 8 characters of the ID)", else "Title (full ID)". A conversation keeps the
// name it already has. Capitals are ignored: on Windows and macOS "Fact check.md" and
// "Fact Check.md" are usually the same file.
function chooseBase(convId, folder, title) {
  const plain = safeName(title);
  const names = [plain, `${plain} (${convId.substring(0, 8)})`, `${plain} (${convId})`];
  const dir = path.join(PROJECTS_DIR, safeName(folder));
  const onDisk = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  const owners = names.map(n => onDisk
    .filter(f => f.toLowerCase() === (n + '.md').toLowerCase())
    .map(f => idInFile(path.join(dir, f))));
  const mine = names.find((n, i) => owners[i].includes(convId));
  return mine || names.find((n, i) => owners[i].length === 0) || names[2];
}

async function saveConversation(convId, folder) {
  const conv = await apiGet('/conversation/' + convId);
  if (!conv || !conv.mapping) throw new Error('response has no messages; not saved');
  const msgs = extractMessages(conv);
  const safeTitle = chooseBase(convId, folder, conv.title);
  const dir = path.join(PROJECTS_DIR, safeName(folder));
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const hasImages = msgs.some(m => m.images.length > 0);
  let assetsFolder = null, assetsDirPath = null;
  if (hasImages) {
    assetsFolder = '_assets - ' + safeTitle;
    assetsDirPath = path.join(dir, assetsFolder);
  }
  const imgNames = imageNames(msgs);
  const fetched = new Set();
  let imageCount = 0, imagesFailed = 0;
  if (hasImages) {
    for (const msg of msgs) {
      for (const img of msg.images) {
        if (fetched.has(img.fileId)) continue; // the same image shown twice
        fetched.add(img.fileId);
        const result = await downloadImage(img.fileId, assetsDirPath, imgNames[img.fileId]);
        if (result === 'saved') imageCount++;
        if (result === 'failed') imagesFailed++;
        await sleep(500);
      }
    }
  }
  const md = buildMarkdown(conv, msgs, assetsFolder, imgNames);
  const filepath = path.join(dir, safeTitle + '.md');
  fs.writeFileSync(filepath, md, 'utf8');
  return { title: conv.title, filename: safeTitle + '.md', messages: msgs.length, size: md.length, images: imageCount, imagesFailed };
}

// --------------- Incremental logic ---------------

// Conversation ID -> file name, for the files already in a folder
function indexFolder(folder) {
  const dir = path.join(PROJECTS_DIR, safeName(folder));
  const index = {};
  if (!fs.existsSync(dir)) return index;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.md') || f.startsWith('[moved] - ') || f.startsWith('[deleted] - ')) continue;
    const id = idInFile(path.join(dir, f));
    if (id) index[id] = f;
  }
  return index;
}

// Seconds since 1970, from the number or date text the API uses, or NaN
function toSeconds(t) {
  if (typeof t === 'number') return Math.floor(t);
  const text = String(t);
  return Math.floor(Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(text) ? text : text + 'Z') / 1000);
}

// True if the saved file is at least as new as the conversation in the account
function fileIsCurrent(filePath, updateTime) {
  const m = fs.readFileSync(filePath, 'utf8').match(/^\*\*Updated:\*\* (\S+) (\S+) UTC$/m);
  return !!m && toSeconds(`${m[1]}T${m[2]}Z`) >= toSeconds(updateTime);
}

// True if the file recorded for this conversation exists but holds something else. Earlier
// versions could overwrite it with a same-titled conversation or with an empty error page.
function fileWasOverwritten(convId, entry) {
  return !!entry.filename && !ownsFile(convId, entry)
    && fs.existsSync(path.join(PROJECTS_DIR, safeName(entry.folder), entry.filename));
}

// True if the file recorded for this conversation really holds this conversation
function ownsFile(convId, entry) {
  return !!entry.filename
    && idInFile(path.join(PROJECTS_DIR, safeName(entry.folder), entry.filename)) === convId;
}

function loadManifest() {
  if (fs.existsSync(MANIFEST_PATH)) return JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  return {};
}

function persistManifest(manifest) {
  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2), 'utf8');
}

function prefixFile(folder, filename, prefix) {
  const dir = path.join(PROJECTS_DIR, safeName(folder));
  const oldPath = path.join(dir, filename);
  const newPath = path.join(dir, prefix + filename);
  if (fs.existsSync(oldPath) && !fs.existsSync(newPath)) {
    fs.renameSync(oldPath, newPath);
    return true;
  }
  return false;
}

function prefixAssets(folder, filename, prefix) {
  const dir = path.join(PROJECTS_DIR, safeName(folder));
  const baseName = filename.replace(/\.md$/, '');
  const assetsName = '_assets - ' + baseName;
  const oldPath = path.join(dir, assetsName);
  const newPath = path.join(dir, prefix + assetsName);
  if (fs.existsSync(oldPath) && !fs.existsSync(newPath)) {
    fs.renameSync(oldPath, newPath);
    return true;
  }
  return false;
}

async function downloadProjectFile(file, gizmoId, outDir, fileName) {
  try {
    const dlInfo = await apiGet('/files/' + file.file_id + '/download?gizmo_id=' + gizmoId);
    if (!dlInfo.download_url) throw new Error('ChatGPT gave no download address');
    if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
    curlDownload(dlInfo.download_url, path.join(outDir, fileName), file.size === 0);
    return true;
  } catch (e) {
    console.log(`    ✗ ${file.name}: ${e.message.substring(0, 100)}`);
    return false;
  }
}

async function saveMemories() {
  console.log('\nSaving memories...');
  try {
    const data = await apiGet('/memories?limit=500');
    const allMemories = data.memories || [];
    console.log(`  ${allMemories.length} memories`);
    let md = '# ChatGPT Memories\n\n';
    md += `**Exported:** ${new Date().toISOString().replace('T', ' ').replace(/\.\d+Z/, ' UTC')}\n`;
    md += `**Count:** ${allMemories.length}\n\n---\n\n`;
    for (const m of allMemories) {
      md += `- **[${m.updated_at}]** ${m.content}`;
      if (m.gizmo_id) md += ` _(project: ${m.gizmo_id})_`;
      md += '\n';
    }
    const outDir = path.join(PROJECTS_DIR, '_account');
    if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'memories.md'), md, 'utf8');
    fs.writeFileSync(path.join(outDir, 'memories.json'), JSON.stringify(allMemories, null, 2), 'utf8');
  } catch (e) {
    console.log('  Failed:', e.message.substring(0, 100));
    return false;
  }
  return true;
}

async function saveCustomInstructions() {
  console.log('Saving custom instructions...');
  try {
    const ci = await apiGet('/user_system_messages');
    let md = '# ChatGPT Custom Instructions\n\n';
    md += `**Exported:** ${new Date().toISOString().replace('T', ' ').replace(/\.\d+Z/, ' UTC')}\n`;
    md += `**Enabled:** ${ci.enabled}\n\n---\n\n`;
    md += '## About You (what ChatGPT knows about you)\n\n';
    md += (ci.about_user_message || '_(empty)_') + '\n\n';
    md += '## Response Preferences (how ChatGPT should respond)\n\n';
    md += (ci.about_model_message || '_(empty)_') + '\n\n';
    const outDir = path.join(PROJECTS_DIR, '_account');
    if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'custom_instructions.md'), md, 'utf8');
    fs.writeFileSync(path.join(outDir, 'custom_instructions.json'), JSON.stringify(ci, null, 2), 'utf8');
  } catch (e) {
    console.log('  Failed:', e.message.substring(0, 100));
    return false;
  }
  return true;
}

async function main() {
  const firstRun = !fs.existsSync(MANIFEST_PATH);
  const manifest = loadManifest();

  console.log('Incremental ChatGPT scraper');
  if (firstRun) console.log('First run - building manifest from current state\n');
  else console.log('');

  // Phase 1: List all conversations (cheap - no full content fetched)
  console.log('Listing conversations...');
  const currentState = {}; // convId -> { title, update_time, folder }

  // Get projects (and sidebar items for file metadata)
  const allProjects = [];
  const allSidebarItems = [];
  let cursor = null;
  do {
    let url = '/gizmos/snorlax/sidebar?owned_only=true&conversations_per_gizmo=0';
    if (cursor) url += '&cursor=' + encodeURIComponent(cursor);
    const data = await apiGet(url);
    for (const item of data.items) {
      allProjects.push({ id: item.gizmo.gizmo.id, name: item.gizmo.gizmo.display.name });
      allSidebarItems.push(item);
    }
    cursor = data.cursor;
  } while (cursor);
  console.log(`  ${allProjects.length} projects`);

  // List conversations per project
  let projectConvCount = 0;
  for (const proj of allProjects) {
    let pcursor = '0';
    do {
      await sleep(DELAY_MS);
      const data = await apiGet('/gizmos/' + proj.id + '/conversations?cursor=' + pcursor);
      for (const item of data.items) {
        currentState[item.id] = {
          title: item.title,
          update_time: item.update_time,
          folder: proj.name.trim()
        };
        projectConvCount++;
      }
      pcursor = data.cursor || null;
    } while (pcursor);
  }
  console.log(`  ${projectConvCount} conversations in projects`);

  // List non-project conversations (skip any already seen from project listings)
  let offset = 0, total = 0, nonProjectCount = 0;
  let listingErrors = 0; // if any list is incomplete, missing conversations may not be deleted ones
  do {
    await sleep(DELAY_MS);
    const data = await apiGet('/conversations?offset=' + offset + '&limit=28&order=updated');
    total = data.total;
    for (const item of data.items) {
      if (!currentState[item.id]) {
        currentState[item.id] = {
          title: item.title,
          update_time: item.update_time,
          folder: NO_PROJECT
        };
        nonProjectCount++;
      }
    }
    if (data.items.length === 0 && offset < total) {
      listingErrors++;
      console.log(`  Failed: ChatGPT listed only ${offset} of ${total} conversations`);
      break;
    }
    offset += data.items.length;
  } while (offset < total);
  console.log(`  ${nonProjectCount} non-project conversations`);

  // List archived conversations
  let archivedCount = 0;
  try {
    // Read pages until one brings nothing new
    const seen = new Set();
    for (let archOffset = 0, before = -1; seen.size > before;) {
      before = seen.size;
      await sleep(DELAY_MS);
      const arch = await apiGet('/conversations?is_archived=true&offset=' + archOffset + '&limit=100');
      for (const item of arch.items) {
        seen.add(item.id);
        if (!currentState[item.id]) {
          currentState[item.id] = {
            title: item.title,
            update_time: item.update_time,
            folder: '[Archived]'
          };
          archivedCount++;
        }
      }
      archOffset += arch.items.length;
    }
  } catch(e) {
    listingErrors++;
    console.log('  Listing archived conversations failed:', e.message.substring(0, 100));
  }
  if (archivedCount > 0) console.log(`  ${archivedCount} archived conversations`);
  console.log(`  ${Object.keys(currentState).length} total\n`);

  // Phase 2: Diff against manifest
  const currentIds = new Set(Object.keys(currentState));
  const stats = { new: 0, updated: 0, moved: 0, deleted: 0, unchanged: 0, errors: listingErrors };

  // First run: take over the files a full scrape left on disk. One that is older than the
  // conversation in the account gets no update time, so it is downloaded again below.
  if (firstRun) {
    const folderIndex = {}; // folder -> indexFolder(folder)
    for (const [convId, current] of Object.entries(currentState)) {
      if (!folderIndex[current.folder]) folderIndex[current.folder] = indexFolder(current.folder);
      const filename = folderIndex[current.folder][convId];
      if (!filename) continue;
      const filePath = path.join(PROJECTS_DIR, safeName(current.folder), filename);
      manifest[convId] = {
        title: current.title,
        update_time: fileIsCurrent(filePath, current.update_time) ? current.update_time : null,
        folder: current.folder,
        filename: filename
      };
    }
  }

  for (const [convId, current] of Object.entries(currentState)) {
    const prev = manifest[convId];
    const lost = prev && !prev.deleted && fileWasOverwritten(convId, prev);
    const alive = prev && !prev.deleted && !lost;

    if (!alive) {
      // New conversation (or was previously deleted and reappeared, or its file was overwritten)
      console.log(`  [${lost ? 'RECOVERING' : 'NEW'}] ${current.title}`);
      await sleep(DELAY_MS);
      try {
        const result = await saveConversation(convId, current.folder);
        manifest[convId] = {
          title: current.title,
          update_time: result.imagesFailed ? null : current.update_time, // null: try again next run
          folder: current.folder,
          filename: result.filename
        };
        stats.errors += result.imagesFailed;
        stats.new++;
        console.log(`    ${result.messages} msgs, ${result.images} imgs`);
      } catch (e) {
        stats.errors++;
        console.log(`    FAILED: ${e.message.substring(0, 100)}`);
      }

    } else if (alive && prev.folder !== current.folder) {
      // Moved to a different project
      console.log(`  [MOVED] ${current.title}`);
      console.log(`          ${prev.folder} -> ${current.folder}`);
      if (ownsFile(convId, prev)) {
        prefixFile(prev.folder, prev.filename, '[moved] - ');
        prefixAssets(prev.folder, prev.filename, '[moved] - ');
      }
      await sleep(DELAY_MS);
      try {
        const result = await saveConversation(convId, current.folder);
        manifest[convId] = {
          title: current.title,
          update_time: result.imagesFailed ? null : current.update_time, // null: try again next run
          folder: current.folder,
          filename: result.filename
        };
        stats.errors += result.imagesFailed;
        stats.moved++;
        console.log(`    ${result.messages} msgs, ${result.images} imgs`);
      } catch (e) {
        stats.errors++;
        console.log(`    FAILED: ${e.message.substring(0, 100)}`);
      }

    } else if (alive && current.update_time !== prev.update_time) {
      // Content changed
      console.log(`  [UPDATED] ${current.title}`);
      const ownedOld = ownsFile(convId, prev);
      await sleep(DELAY_MS);
      try {
        const result = await saveConversation(convId, current.folder);
        manifest[convId] = {
          title: current.title,
          update_time: result.imagesFailed ? null : current.update_time, // null: try again next run
          folder: current.folder,
          filename: result.filename
        };
        stats.errors += result.imagesFailed;
        stats.updated++;
        // If the title changed, clean up the old file, but only now that the new one is saved
        if (ownedOld && prev.filename !== result.filename) {
          const dir = path.join(PROJECTS_DIR, safeName(current.folder));
          const oldPath = path.join(dir, prev.filename);
          const newPath = path.join(dir, result.filename);
          if (prev.filename.toLowerCase() !== result.filename.toLowerCase()) {
            fs.unlinkSync(oldPath);
          } else if (!fs.readdirSync(dir).includes(result.filename)) {
            fs.renameSync(oldPath, newPath); // only the capitals changed: same file on disk
          }
          const oldAssets = path.join(dir, '_assets - ' + prev.filename.replace(/\.md$/, ''));
          const newAssets = path.join(dir, '_assets - ' + result.filename.replace(/\.md$/, ''));
          if (fs.existsSync(oldAssets) && !fs.existsSync(newAssets)) fs.renameSync(oldAssets, newAssets);
        }
        console.log(`    ${result.messages} msgs, ${result.images} imgs`);
      } catch (e) {
        stats.errors++;
        console.log(`    FAILED: ${e.message.substring(0, 100)}`);
      }

    } else {
      stats.unchanged++;
    }
  }

  // Phase 3: Detect deletions (in manifest but no longer in account)
  // Skipped if a list is incomplete: conversations missing from it would look deleted
  for (const [convId, prev] of listingErrors === 0 ? Object.entries(manifest) : []) {
    if (prev.deleted) continue;
    if (!currentIds.has(convId)) {
      console.log(`  [DELETED] ${prev.title} (was in ${prev.folder})`);
      if (ownsFile(convId, prev)) {
        prefixFile(prev.folder, prev.filename, '[deleted] - ');
        prefixAssets(prev.folder, prev.filename, '[deleted] - ');
      }
      manifest[convId] = { ...prev, deleted: true };
      stats.deleted++;
    }
  }

  // Phase 4: Sync project files
  console.log('\nSyncing project files...');
  let projectFileStats = { downloaded: 0, skipped: 0 };
  const fileNames = projectFileNames(allSidebarItems);
  for (const item of allSidebarItems) {
    const g = item.gizmo;
    const files = g.files || [];
    const projName = g.gizmo.display.name.trim();
    if (files.length === 0) continue;

    const filesDir = path.join(PROJECTS_DIR, safeName(projName), '_project_files');
    for (const f of files) {
      // Check if already downloaded (by filename + size)
      const safeFileName = fileNames[safeName(projName)][f.file_id];
      const filePath = path.join(filesDir, safeFileName);
      if (fs.existsSync(filePath)) {
        const diskSize = fs.statSync(filePath).size;
        if (diskSize === f.size) {
          projectFileStats.skipped++;
          continue;
        }
      }
      await sleep(DELAY_MS);
      const ok = await downloadProjectFile(f, g.gizmo.id, filesDir, safeFileName);
      if (ok) {
        projectFileStats.downloaded++;
        console.log(`  ✓ ${projName}/${f.name}`);
      } else {
        stats.errors++;
      }
    }
  }
  if (projectFileStats.downloaded > 0) console.log(`  ${projectFileStats.downloaded} new/updated files`);
  if (projectFileStats.skipped > 0) console.log(`  ${projectFileStats.skipped} unchanged files`);

  // Phase 5: Save account-level data (always refreshed)
  if (!await saveMemories()) stats.errors++;
  if (!await saveCustomInstructions()) stats.errors++;

  // Phase 6: Save manifest
  persistManifest(manifest);

  console.log(`\nDone!`);
  console.log(`  New:       ${stats.new}`);
  console.log(`  Updated:   ${stats.updated}`);
  console.log(`  Moved:     ${stats.moved}`);
  console.log(`  Deleted:   ${stats.deleted}`);
  console.log(`  Unchanged: ${stats.unchanged}`);
  if (stats.errors > 0) console.log(`  Errors:    ${stats.errors}`);
  console.log(`  Project files: ${projectFileStats.downloaded} new, ${projectFileStats.skipped} unchanged`);
}

main().catch(e => console.error('Fatal:', e));
