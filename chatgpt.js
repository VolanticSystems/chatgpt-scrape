// Everything scraper.js and incremental.js share: talking to ChatGPT, turning a conversation
// into Markdown, and keeping the archive in step with the account.
// Rule of the archive: nothing saved is ever lost. A new copy is complete before an old one goes.

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const PROJECTS_DIR = path.join(__dirname, 'projects');
const ORIGINALS_DIR = path.join(__dirname, 'originals');
const MANIFEST_PATH = path.join(__dirname, 'manifest.json');
const PART_PATH = path.join(__dirname, 'download.part');
const DELAY_MS = 1200;
const NO_PROJECT = '[No Project]';
const ARCHIVED = '[Archived]';
// Goes up when saved files get better. scraper.js downloads again what an older format saved.
const FORMAT = 2;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';

let TOKEN = '', COOKIES = '';
function loadLogin() {
  try {
    TOKEN = fs.readFileSync(path.join(__dirname, '.token'), 'utf8').trim();
    COOKIES = JSON.parse(fs.readFileSync(path.join(__dirname, 'cookies.txt'), 'utf8').replace(/^\uFEFF/, ''))
      .map(c => c.name + '=' + c.value).join('; ');
  } catch (e) {
    throw new LoginError('no usable login. Save your exported cookies as cookies.txt, then run refresh-auth.js.');
  }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// --------------- Talking to ChatGPT ---------------

class HttpError extends Error {
  constructor(status, body) { super(`HTTP ${status}: ${body.substring(0, 120)}`); this.status = status; }
}
// The login has expired: every further request would fail too, so the run stops
class LoginError extends Error {}

// curl gets an argument list, not a shell string: Windows caps a shell command line at
// 8191 characters, which long cookies exceed. Errors are rethrown without the arguments,
// so the token and cookies never reach the log.
function runCurl(args) {
  try {
    return execFileSync('curl', args, { maxBuffer: 512 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    const stderr = e.stderr ? e.stderr.toString().trim() : '';
    throw new Error(`curl failed (${typeof e.status === 'number' ? 'exit ' + e.status : e.code}): ${stderr.substring(0, 200)}`);
  }
}

// Repeats a request that was refused for speed (429) or failed for a passing reason
// (server error, broken connection). Anything else is reported at once.
async function withRetry(request, faultWaits = [5, 20, 60]) { // seconds
  const limitedWaits = [30, 60, 120, 240];
  for (let limited = 0, faults = 0; ;) {
    try {
      return request();
    } catch (e) {
      if (e instanceof LoginError) throw e;
      const isLimited = e.status === 429;
      const isFault = e.status >= 500 || e.message.startsWith('curl failed');
      const wait = isLimited ? limitedWaits[limited++] : isFault ? faultWaits[faults++] : undefined;
      if (wait === undefined) throw e;
      console.log(`    ${isLimited ? 'Rate limited' : e.message.substring(0, 60)}, waiting ${wait}s...`);
      await sleep(wait * 1000);
    }
  }
}

async function apiGet(urlPath, faultWaits) { return JSON.parse(await apiGetText(urlPath, faultWaits)); }

function apiGetText(urlPath, faultWaits) {
  return withRetry(() => {
    const raw = runCurl([
      '-sS', '--connect-timeout', '20', '--max-time', '180', '-w', '\n%{http_code}',
      'https://chatgpt.com/backend-api' + urlPath,
      '-H', `Authorization: Bearer ${TOKEN}`,
      '-H', `Cookie: ${COOKIES}`,
      '-H', `User-Agent: ${UA}`,
      '-H', 'Accept: application/json',
      '-H', 'Referer: https://chatgpt.com/',
      '-H', 'Sec-Fetch-Dest: empty',
      '-H', 'Sec-Fetch-Mode: cors',
      '-H', 'Sec-Fetch-Site: same-origin',
    ]).toString();
    // curl exits 0 on HTTP errors, so the status is appended to the body and checked here
    const cut = raw.lastIndexOf('\n');
    const status = Number(raw.substring(cut + 1));
    const body = raw.substring(0, cut);
    if (status === 401) throw new LoginError('ChatGPT says the login has expired. Log in again, export the cookies, run refresh-auth.js.');
    if (status !== 200) throw new HttpError(status, body);
    return body;
  }, faultWaits);
}

// Only ChatGPT itself gets the token and cookies. Other storage servers use signed addresses.
function isChatGPT(url) {
  const u = new URL(url);
  return u.protocol === 'https:' && (u.hostname === 'chatgpt.com' || u.hostname.endsWith('.chatgpt.com'));
}

// Downloads to a short, plain path first: a failed download never damages an existing copy,
// and curl on Windows never sees a long path or a name it cannot spell.
function download(url, outputPath, emptyIsFine = false) {
  const login = isChatGPT(url) ? ['-H', `Authorization: Bearer ${TOKEN}`, '-H', `Cookie: ${COOKIES}`] : [];
  return withRetry(() => {
    try {
      fs.writeFileSync(PART_PATH, '');
      const status = Number(runCurl([
        '-sS', '--connect-timeout', '20', '--max-time', '900', '-w', '%{http_code}', '-o', PART_PATH, url, ...login,
        '-H', `User-Agent: ${UA}`,
        '-H', 'Accept: */*',
        '-H', 'Referer: https://chatgpt.com/',
      ]).toString());
      if (status !== 200) throw new HttpError(status, 'file download refused');
      if (fs.statSync(PART_PATH).size === 0 && !emptyIsFine) throw new Error('the download was empty');
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.renameSync(PART_PATH, outputPath);
    } finally {
      fs.rmSync(PART_PATH, { force: true });
    }
  });
}

// --------------- File names ---------------

function cleanChars(name) {
  return name.replace(/[<>:"/\\|?*\x00-\x1f]/g, m => (/\s/.test(m) ? ' ' : '_')).replace(/\s+/g, ' ').trim();
}

// A name every system accepts: at most 150 bytes, so that prefixes and IDs still fit in the
// usual limit of 255; no dots at the end; and none of the names Windows keeps for itself
function safeName(name) {
  let out = '';
  for (const char of cleanChars(name || '')) {
    if (Buffer.byteLength(out + char) > 150) break;
    out += char;
  }
  out = out.replace(/[. ]+$/, '') || 'Untitled';
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(out) ? '_' + out : out;
}

function folderPath(folder) { return path.join(PROJECTS_DIR, safeName(folder)); }

// Written in full beside the target, then renamed over it: a crash never leaves half a file
function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath + '.part', content); // text is written as UTF-8
  fs.renameSync(filePath + '.part', filePath);
}

// File ID -> name to save it under. Files that share a name (pasted images are often all
// called "image.png") each get their ID added, so none overwrites another.
function uniqueNames(files) {
  const byId = new Map(files.map(f => {
    let ext = path.extname(f.name);
    if (ext === '.' || ext.length > 16) ext = ''; // a dot in the middle of a sentence
    return [f.id, { base: safeName(path.basename(f.name, ext)), ext: cleanChars(ext), tag: safeName(f.tag || f.id).substring(0, 60) }];
  }));
  const count = {};
  const key = n => (n.base + n.ext).toLowerCase();
  for (const n of byId.values()) count[key(n)] = (count[key(n)] || 0) + 1;
  const names = {};
  for (const [id, n] of byId) names[id] = n.base + (count[key(n)] > 1 ? ' - ' + n.tag : '') + n.ext;
  return names;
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
// name it already has. Capitals are ignored, because Windows ignores them.
function chooseBase(convId, folder, title) {
  const plain = safeName(title);
  const names = [plain, `${plain} (${convId.substring(0, 8)})`, `${plain} (${convId})`];
  const dir = folderPath(folder);
  const onDisk = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  const owners = names.map(n => onDisk
    .filter(f => f.toLowerCase() === (n + '.md').toLowerCase())
    .map(f => idInFile(path.join(dir, f))));
  const mine = names.find((n, i) => owners[i].includes(convId));
  return mine || names.find((n, i) => owners[i].length === 0) || names[2];
}

// --------------- Reading a conversation ---------------

// "sediment://file_x" or, in older conversations, "file-service://file-x"
function imageFromPointer(pointer, part = {}) {
  const segments = (pointer || '').replace(/^[a-z-]+:\/\//, '').split('#');
  return { id: segments.find(s => /^file[-_]/.test(s)) || segments[0], size: part.size_bytes, isImage: true };
}

// "turn1business0" -> "Name, address", from wherever in the message's data a place carries its reference
function placeNames(data, found = {}) {
  if (!data || typeof data !== 'object') return found;
  const ref = Array.isArray(data.refs) && data.refs.length === 1 ? data.refs[0] : null;
  if (ref && ref.ref_type) {
    const place = [data, ...Object.values(data)].find(v => v && typeof v === 'object' && typeof v.name === 'string' && v.name);
    if (place) found[`turn${ref.turn_index}${ref.ref_type}${ref.ref_index}`] = { name: place.name, address: place.address || '' };
  }
  for (const v of Object.values(data)) placeNames(v, found);
  return found;
}

const SANDBOX_LINK = /(!?)\[([^\]\n]*)\]\(sandbox:((?:[^()\n]|\([^()\n]*\))+)\)/g; // the path may hold (brackets)
function sandboxPath(link) { try { return decodeURIComponent(link); } catch (e) { return link; } }
function sandboxId(messageId, link) { return `${messageId}:${sandboxPath(link)}`; }

// The parts of one message worth saving, or null. Left out on purpose: system messages,
// ChatGPT's reasoning notes, its search commands, and the text that searches and file
// lookups returned to it.
function readMessage(msg) {
  const role = msg.author.role;
  const content = msg.content;
  const metadata = msg.metadata || {};
  const type = content.content_type;
  if (!['user', 'assistant', 'tool'].includes(role)) return null;
  if (['thoughts', 'reasoning_recap', 'user_editable_context', 'model_editable_context'].includes(type)) return null;
  if (role === 'tool' && (metadata.is_visually_hidden_from_conversation || metadata.command === 'context_stuff'
      || msg.author.name === 'file_search')) return null;
  // ChatGPT writing to one of its tools instead of to you: "all" is you
  const toTool = role === 'assistant' && msg.recipient && msg.recipient !== 'all' ? msg.recipient : '';
  if (/^(web|browser|file_search|myfiles_browser)(\.|$)/.test(toTool)) return null;

  let isCode = type === 'code' || type === 'execution_output' || !!toTool;
  const texts = [], files = [];
  for (const p of content.parts || []) {
    if (typeof p === 'string') texts.push(p);
    else if (!p) continue;
    else if (p.content_type === 'image_asset_pointer') files.push(imageFromPointer(p.asset_pointer, p));
    else if (typeof p.text === 'string') texts.push(p.text); // e.g. what was said in a voice chat
    else texts.push(`[Not saved: ${p.content_type || 'unknown content'}]`);
  }
  if (typeof content.text === 'string') texts.push(content.text);
  else if (!content.parts && role !== 'tool') texts.push(`[Not saved: ${type || 'unknown content'}]`);

  // Charts and other pictures made by code that ChatGPT ran
  for (const m of (metadata.aggregate_result && metadata.aggregate_result.messages) || []) {
    if (m.message_type === 'image' && m.image_url) files.push(imageFromPointer(m.image_url, m));
  }

  // Uploads: they name the images above, and any other kind is a file in its own right
  for (const a of role === 'tool' ? [] : metadata.attachments || []) {
    const image = files.find(f => f.id === a.id);
    if (image) image.name = a.name;
    else if (a.id) files.push({ id: a.id, name: a.name, size: a.size, isImage: /^image\//.test(a.mime_type || a.mimeType || '') });
  }
  for (const f of files) {
    if (!f.name) f.name = f.id;
    if (f.isImage && !path.extname(f.name)) f.name += '.jpg';
  }

  let text = role === 'tool' && !isCode ? '' : texts.join('\n');
  let language = content.language && content.language !== 'unknown' ? content.language : '';
  if (/^canmore\.create/.test(toTool)) {
    // A canvas: {"name":"...","type":"document" or "code/python","content":"..."}
    let doc = null;
    try { doc = JSON.parse(text); } catch (e) {}
    if (doc && typeof doc.content === 'string') {
      const code = /^code\/(.*)/.exec(doc.type || '');
      text = `**Canvas: ${doc.name || 'untitled'}**\n\n` + (code ? codeBlock(doc.content, code[1]) : doc.content);
      isCode = false;
    }
  }
  // Files ChatGPT made for download are links in its text: [label](sandbox:/mnt/data/name.docx)
  if (role === 'assistant' && !isCode) {
    for (const [, , , link] of text.matchAll(SANDBOX_LINK)) {
      const p = path.posix, target = sandboxPath(link), dir = p.dirname(target);
      const tag = (msg.id || '').substring(0, 8) + (dir === '/mnt/data' ? '' : dir.replace(/\//g, '-'));
      files.push({ id: sandboxId(msg.id, link), name: p.basename(target), tag, sandbox: target, messageId: msg.id });
    }
  }
  if (!text.trim() && files.length === 0) return null;
  return {
    id: msg.id,
    role, text, files, isCode,
    language,
    contentRefs: metadata.content_references || [],
    searchResultGroups: metadata.search_result_groups || [],
    citations: metadata.citations || [],
    isPage: !!metadata.model_dil_v2, // written with layout tags such as <row> and <Chart>
    places: /<(Entity|MapWidget)/.test(text) ? placeNames([metadata.content_references, metadata.view_state]) : {}
  };
}

function extractMessages(conv) {
  const messages = [];
  for (let nodeId = conv.current_node; nodeId;) {
    const node = conv.mapping[nodeId];
    if (!node) throw new Error('part of the conversation is missing from the response; not saved');
    if (node.message && node.message.content && node.message.author) {
      const message = readMessage(node.message);
      if (message) messages.unshift(message);
    }
    nodeId = node.parent;
  }
  return messages;
}

// A conversation is a tree: editing a message or asking for a new answer starts a new branch,
// and the old one stays. extractMessages follows the branch the conversation ended on; this
// returns all the others, in order, each as { insteadOf, messages }. Every message is in
// exactly one of them. insteadOf is the message that took its place, or null.
function extractBranches(conv) {
  const children = {};
  for (const [id, node] of Object.entries(conv.mapping)) if (node.parent) (children[node.parent] = children[node.parent] || []).push(id);
  const read = id => {
    const m = conv.mapping[id].message;
    return m && m.content && m.author ? readMessage(m) : null;
  };
  const mainPath = [];
  for (let id = conv.current_node; id; id = conv.mapping[id].parent) mainPath.unshift(id);

  const branches = [];
  const todo = [mainPath];
  while (todo.length > 0) {
    const trail = todo.shift();
    const found = [];
    trail.forEach((id, i) => {
      for (const child of children[id] || []) {
        if (child === trail[i + 1]) continue;
        const branch = [child]; // follow its newest continuation; older ones are branches of their own
        for (let next; (next = (children[branch[branch.length - 1]] || []).slice(-1)[0]);) branch.push(next);
        found.push(branch);
        const messages = branch.map(read).filter(Boolean);
        if (messages.length > 0) branches.push({ insteadOf: trail.slice(i + 1).map(read).find(Boolean) || null, messages });
      }
    });
    todo.unshift(...found);
  }
  return branches;
}

// --------------- Markdown ---------------

const REF = /turn(\d+)([a-z_]+?)(\d+)/g; // "turn0search3": a turn, a type and an index
const cleanUrl = url => url.replace(/#:~:text=.*$/, '').replace(/[?&]utm_source=chatgpt\.com$/, '');
const describe = p => p.name + (p.address ? ` (${p.address})` : '');
// ChatGPT's own readable version of a widget; products often come with empty links
const cleanAlt = alt => alt.replace(/[?&]utm_source=chatgpt\.com(?=[)\s]|$)/g, '').replace(/\[([^\]]*)\]\(\)/g, '$1').trim();

// ChatGPT's page-style answers: takes out the layout tags and keeps what they hold
const ATTRIBUTES = '(?:\\s(?:[^<>{}"]|"[^"]*"|\\{(?:[^{}]|\\{(?:[^{}]|\\{[^{}]*\\})*\\})*\\})*)?';
const LAYOUT = 'box|row|col|column|grid|card|text|caption|title|badge|button|pressable|divider|spacer|icon|WritingBlock|MemoryCite';
function plainPage(text) {
  return text
    .replace(/<svg\b[^]*?<\/svg>/g, svg => {
      const labels = [...svg.matchAll(/<text\b[^>]*>([^<]+)/g)].map(m => m[1].trim()).filter(Boolean);
      return labels.length > 0 ? `[Drawing not saved: ${labels.join('; ')}]` : '[Drawing not saved]';
    })
    .replace(new RegExp(`<Chart${ATTRIBUTES}/>|<Chart\\s+content=\\{(.*)\\}\\s*/>`, 'g'), chart => {
      try {
        const { meta = {}, series = [], xKey, data } = JSON.parse(chart.slice(chart.indexOf('{') + 1, chart.lastIndexOf('}')));
        const columns = [{ dataKey: xKey, label: xKey }, ...series];
        const row = cells => `| ${cells.map(c => String(c === undefined || c === null ? '' : c).replace(/\|/g, '\\|')).join(' | ')} |`;
        return `\n**Chart: ${meta.title || 'untitled'}**${meta.description ? '\n\n' + meta.description : ''}\n\n`
          + [row(columns.map(c => c.label || c.dataKey)), row(columns.map(() => '---')), ...data.map(d => row(columns.map(c => d[c.dataKey])))].join('\n') + '\n';
      } catch (e) { return chart; }
    })
    // A line that starts with a tag is indented for layout only; left in, it would turn into a code block
    .replace(new RegExp(`^[ \\t]+(?=</?(?:${LAYOUT})\\b)`, 'gm'), '')
    .replace(/<\/(box|row|col|column|grid|card|text|caption|title|WritingBlock)>/g, '\n')
    .replace(new RegExp(`</?(?:${LAYOUT})${ATTRIBUTES}\\s*/?>`, 'g'), '')
    .replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n');
}

// Replaces ChatGPT's inline markers with footnotes and plain text. A marker is an invisible
// character, a name, then arguments: <E200>cite<E202>turn0search3<E201>.
// `footnotes` (URL or file name -> number) is shared by the whole conversation, so each number is one source.
function processText({ text, contentRefs, searchResultGroups, citations, places, isPage }, footnotes) {
  const urlByRef = {}, urlsByIndex = {};
  const learn = (ref, url) => {
    if (!ref || !url) return;
    const key = `turn${ref.turn_index}${ref.ref_type}${ref.ref_index}`;
    if (!urlByRef[key]) urlByRef[key] = cleanUrl(url);
    (urlsByIndex[ref.ref_index] = urlsByIndex[ref.ref_index] || new Set()).add(cleanUrl(url));
  };
  for (const grp of searchResultGroups) for (const entry of grp.entries || []) learn(entry.ref_id, entry.url);
  const refByMarker = {};
  for (const r of contentRefs) {
    if (r.matched_text) refByMarker[r.matched_text] = r;
    for (const item of r.items || []) for (const ref of item.refs || []) learn(ref, item.url);
  }

  // Some citations are recorded only by their position in the text
  const letters = citations.length > 0 ? [...text] : [];
  for (const c of citations) {
    const words = letters.slice(c.start_ix, c.end_ix).join('');
    if (c.metadata && /^【.*】$/.test(words) && !(refByMarker[words] && (refByMarker[words].url || refByMarker[words].name))) refByMarker[words] = c.metadata;
  }
  const note = source => {
    if (!footnotes.has(source)) footnotes.set(source, footnotes.size + (footnotes.first || 1));
    return `[^${footnotes.get(source)}]`;
  };

  const footnotesFor = (args, known) => {
    const marks = [];
    const mark = source => {
      const m = note(source);
      if (!marks.includes(m)) marks.push(m);
    };
    for (const [ref, , , index] of args.matchAll(REF)) {
      // Without an exact match, the index alone will do only if it can mean just one source
      const url = urlByRef[ref] || (urlsByIndex[index] && urlsByIndex[index].size === 1 ? [...urlsByIndex[index]][0] : null);
      if (url) mark(url);
    }
    // What ChatGPT itself recorded for this marker: web pages, or the name of a file
    if (marks.length === 0 && known) {
      for (const item of known.items || []) if (item.url) mark(cleanUrl(item.url));
      if (known.type === 'file' && known.name) mark(known.name);
    }
    return marks.join('');
  };

  let out = text.replace(/\uE200([^\uE200\uE201]*)\uE201/g, (whole, inner) => {
    const [name, ...args] = inner.split('\uE202');
    const known = refByMarker[whole];
    if (name === 'cite' || name === 'filecite') return footnotesFor(args.join(' '), known);
    const alt = known && known.alt ? cleanAlt(known.alt) : '';
    if (name === 'navlist' && alt) return `${args[0] || ''}\n${alt}`;
    if (alt) return alt;
    if (name === 'memcite') return ''; // "I used your saved memory"
    if (name === 'map' && known && (known.entities || []).length > 0) {
      return 'Map:\n' + known.entities.map(e => '- ' + describe({ name: e.name, address: (e.entity || e).address })).join('\n');
    }
    if (name === 'genui') return `[Widget not saved: ${(known && known.name) || 'unknown'}]`;
    if (name === 'image_group') {
      try { return `[Pictures not saved: ${JSON.parse(args[0]).query.join('; ')}]`; } catch (e) {}
    }
    if (name !== 'navlist' && args[0] && !/^\s*[[{]/.test(args[0]) && !/^turn\d/.test(args[0])) return args[0] + footnotesFor(args.join(' '), known);
    const marks = footnotesFor(args.join(' '), known);
    if (name === 'url') return args[1] && /^https?:/.test(args[1]) ? `[${args[0]}](${args[1]})` : args[0] || '';
    if (name === 'navlist') return `${args[0] || ''} ${marks}`.trim();
    // entity["company","Name","..."], product["turn0product1","Name"]: keep the name
    let data = null;
    try { data = JSON.parse(args[0]); } catch (e) {}
    if (Array.isArray(data)) {
      const words = data.filter(x => typeof x === 'string' && !/^turn\d+[a-z_]+\d+/.test(x));
      const label = name === 'entity' && words.length > 1 ? words[1] : words[0];
      if (label) return label + marks;
    }
    return marks || `[Not saved: ${name}]`;
  });

  // The newer way of writing the same things: <Cite ref="turn0search3"/>. Code is left alone:
  // split puts code blocks and inline code at the odd positions.
  out = out.split(/(^ *```[^]*?(?:^ *```+ *$|(?![^]))|`[^`\n]+`)/m).map((part, i) => i % 2 ? part : part
    .replace(/ ?<Cite\s+refs?=[^>\n]*turn\d[^>\n]*\/>/g, tag => footnotesFor(tag))
    .replace(/【[^】\n]{1,300}】/g, whole => {
      const r = refByMarker[whole];
      if (!r) return whole;
      const page = r.url || r.clicked_from_url;
      if (page) return note(cleanUrl(page));
      if (r.type === 'file' && r.name) return note(r.name);
      if (r.alt) return cleanAlt(r.alt);
      return r.type === 'optimistic_image_citation' ? `[Picture not saved: ${r.query}]` : whole;
    })
    .replace(/<Entity\s[^>\n]*?value="([^"\n]*)"[^>\n]*\/>/g, '$1')
    .replace(/<Entity\s+[^>\n]*?ref="(turn\d+[a-z_]+\d+)"[^>\n]*\/>/g, (tag, ref) => places[ref] ? places[ref].name : '[name not available]')
    .replace(/<AsyncImage(?:Group)?\s[^>\n]*\/>/g, tag => {
      const about = [...((tag.match(/ query=(\{[^}]*\}|"[^"]*")/) || [])[1] || '').matchAll(/"([^"]+)"/g)].map(m => m[1]);
      return about.length > 0 ? `[Picture not saved: ${about.join('; ')}]` : '[Picture not saved]';
    })
    .replace(/<MapWidget\w*\s[^\n]*?points=\{\[([^\]\n]*)\]\}[^>\n]*\/>/g, (tag, points) => {
      const list = [...points.matchAll(/\{[^{}]*\}/g)].map(([point]) => {
        const get = key => (point.match(new RegExp(`"?${key}"?:\\s*"([^"]*)"`)) || [])[1];
        return get('name') ? { name: get('name'), address: get('address') } : places[get('ref')];
      }).filter(Boolean);
      return list.length > 0 ? 'Map:\n' + list.map(p => '- ' + describe(p)).join('\n') : '[Map not saved]';
    })
    // Codes ChatGPT wrote out in plain letters: [turn0search8], [turn0search8](#), iturn0image1turn0image6
    .replace(/\[(turn\d+[a-z_]+\d+)\](?:\(#\)|(?!\())/g, (whole, ref) => footnotesFor(ref) || whole)
    .replace(/\bi(?:turn\d+image\d+)+/g, '[Pictures not saved]')
    .replace(/<Link\s+url="(https?:[^"\n]*)"\s+title="([^"\n]*)"\s*\/>/g, (tag, url, title) => `[${title}](${cleanUrl(url)})`)).join('');

  // Pages that are small programs ({#each ...}) are left as ChatGPT wrote them
  if (isPage && !/\{#(each|if)\b/.test(out)) {
    out = out.split(/(^ *```[^]*?(?:^ *```+ *$|(?![^]))|`[^`\n]+`)/m).map((part, i) => i % 2 ? part : plainPage(part)).join('');
  }

  // Strip what is left of the invisible characters, and broken halves of surrogate pairs.
  // Whole pairs are emoji and stay.
  out = out.replace(/[\uE000-\uF8FF]|\p{Surrogate}/gu, '');
  // The same citations where the invisible characters were already gone
  out = out.replace(/cite((?:turn\d+[a-z_]+?\d+)+)/g, (whole, refs) => footnotesFor(refs));

  // ChatGPT's own list of sources. Its marker is often a single space, which must stay.
  for (const ref of contentRefs) {
    if (ref.type === 'sources_footnote' && ref.matched_text && ref.matched_text.trim()) out = out.replace(ref.matched_text, '');
  }
  return out.trimEnd();
}

// Fences code with more backticks than it contains itself
function codeBlock(text, language) {
  const longest = (text.match(/`+/g) || []).reduce((n, run) => Math.max(n, run.length), 2);
  const fence = '`'.repeat(longest + 1);
  return fence + language + '\n' + text.trimEnd() + '\n' + fence;
}

const SPEAKERS = { user: 'You', assistant: 'ChatGPT', tool: 'Tool output' };

function formatTime(t) {
  const d = new Date(t * 1000);
  return isNaN(d) ? 'unknown' : d.toISOString().replace('T', ' ').replace(/\.\d+Z/, ' UTC');
}

// `saved` holds the IDs of files that are on disk; the others are named, not linked
function buildMarkdown(conv, messages, branches, assetsFolder, names, saved) {
  let md = `# ${conv.title || 'Untitled'}\n\n`;
  md += `**Created:** ${formatTime(conv.create_time)}\n`;
  md += `**Updated:** ${formatTime(conv.update_time)}\n`;
  md += `**Model:** ${conv.default_model_slug || 'unknown'}\n`;
  md += `**Conversation ID:** ${conv.conversation_id}\n\n---\n\n`;

  const footnotes = new Map(); // URL -> footnote number
  // Some messages have footnotes of their own; ours start after the highest of those
  footnotes.first = 1;
  for (const msg of [...messages, ...branches.flatMap(b => b.messages)]) {
    for (const own of msg.text.matchAll(/\[\^(\d{1,4})\]/g)) footnotes.first = Math.max(footnotes.first, Number(own[1]) + 1);
  }
  const addMessage = (msg, level) => {
    md += `${level} ${SPEAKERS[msg.role]}\n\n`;
    for (const f of msg.files) {
      if (f.sandbox) continue; // linked where ChatGPT mentions it
      const kind = f.isImage ? 'Image' : 'File';
      // Angle brackets: without them a link with spaces in it is not a link
      if (saved.has(f.id)) md += `${f.isImage ? '!' : ''}[${f.name}](<${assetsFolder}/${names[f.id]}>)\n\n`;
      else md += `[${kind} not available: ${f.name}]\n\n`;
    }
    let text = msg.isCode
      ? (msg.text.trim() ? codeBlock(msg.text, msg.language) : '')
      : processText(msg, footnotes);
    if (!msg.isCode) {
      text = text.replace(SANDBOX_LINK, (whole, bang, label, link) => {
        const id = sandboxId(msg.id, link);
        return saved.has(id) ? `${bang}[${label}](<${assetsFolder}/${names[id]}>)` : `${label} [file not available]`;
      });
    }
    if (text.trim()) md += text + '\n\n';
  };
  for (const msg of messages) addMessage(msg, '##');

  if (branches.length > 0) {
    md += '---\n\n## Earlier versions\n\nMessages that were edited, or answered again, and what followed them.\n\n';
    branches.forEach(({ insteadOf, messages: old }, i) => {
      const words = insteadOf ? processText(insteadOf, new Map())
        .replace(/\[\^\d+\]/g, '').replace(/\s+/g, ' ').replace(/[`<>]/g, '').trim() : '';
      const start = [...words].slice(0, 80).join('') + ([...words].length > 80 ? '...' : '');
      md += `### Earlier version ${i + 1}\n\n`;
      md += insteadOf ? `*Replaced by ${SPEAKERS[insteadOf.role]}${start ? `: "${start}"` : ''}*\n\n` : '*Not continued*\n\n';
      for (const msg of old) addMessage(msg, '####');
    });
  }
  if (footnotes.size > 0) {
    md += '---\n\n### References\n\n';
    for (const [url, num] of footnotes) md += `[^${num}]: ${url}\n`;
    md += '\n';
  }
  return md;
}

// --------------- Saving ---------------

// Exactly what ChatGPT sent, compressed. If it no longer holds a message that the copy saved
// earlier does, that copy is kept as well.
function saveOriginal(convId, body, conv) {
  const filePath = path.join(ORIGINALS_DIR, convId + '.json.gz');
  if (fs.existsSync(filePath)) {
    let before = null;
    try { before = JSON.parse(zlib.gunzipSync(fs.readFileSync(filePath)).toString()); } catch (e) {}
    const lost = !before || Object.entries(before.mapping || {}).some(([id, n]) => n.message && !conv.mapping[id]);
    if (lost) {
      let keep;
      for (let n = 1; fs.existsSync(keep = path.join(ORIGINALS_DIR, `${convId}.older-${n}.json.gz`)); n++);
      fs.renameSync(filePath, keep);
    }
  }
  writeFile(filePath, zlib.gzipSync(body));
}

// Returns 'saved', 'kept' (already here), 'gone' (ChatGPT no longer has it) or 'failed'
async function saveAsset(file, outPath, convId) {
  if (file.sandbox && fs.existsSync(outPath)) return 'kept'; // never changes, and expires at ChatGPT
  if (file.size > 0 && fs.existsSync(outPath) && fs.statSync(outPath).size === file.size) return 'kept';
  let result = 'gone';
  try {
    const info = await apiGet(file.sandbox
      ? `/conversation/${convId}/interpreter/download?message_id=${file.messageId}&sandbox_path=${encodeURIComponent(file.sandbox)}`
      : '/files/download/' + file.id + '?inline=false', file.sandbox ? [5] : undefined);
    if (info.download_url) {
      await download(info.download_url, outPath, file.size === 0);
      result = 'saved';
    }
  } catch (e) {
    if (e instanceof LoginError || e.status === 429) throw e; // the whole conversation is tried again later
    // Expired files that ChatGPT made answer 500 every time; some uploads are "Forbidden" for good
    const gone = [404, 410, 422].includes(e.status) || (file.sandbox && e.status === 500) || (e.status === 403 && /"Forbidden"/.test(e.message));
    if (!gone) {
      console.log(`    ✗ ${file.name}: ${e.message.substring(0, 100)}`);
      return 'failed';
    }
  }
  if (result === 'gone') console.log(`    ${file.isImage ? 'Image' : 'File'} no longer available: ${file.name}`);
  await sleep(500);
  return result;
}

async function saveConversation(convId, folder) {
  const body = await apiGetText('/conversation/' + convId);
  const conv = JSON.parse(body);
  if (!conv || !conv.mapping || !conv.current_node) throw new Error('response has no messages; not saved');
  if (!conv.conversation_id) conv.conversation_id = convId;
  const messages = extractMessages(conv);
  const branches = extractBranches(conv);
  const base = chooseBase(convId, folder, conv.title);
  const filePath = path.join(folderPath(folder), base + '.md');
  if (messages.length === 0 && idInFile(filePath) === convId && /^## (You|ChatGPT)$/m.test(fs.readFileSync(filePath, 'utf8'))) {
    throw new Error('response is empty but the saved copy is not; kept the saved copy');
  }

  saveOriginal(convId, body, conv);

  const files = new Map([...messages, ...branches.flatMap(b => b.messages)].flatMap(m => m.files).map(f => [f.id, f])); // each once, even if shown twice
  const names = uniqueNames([...files.values()]);
  const assetsFolder = '_assets - ' + base;
  const saved = new Set();
  let downloaded = 0, failed = 0;
  for (const f of files.values()) {
    const outPath = path.join(folderPath(folder), assetsFolder, names[f.id]);
    const result = await saveAsset(f, outPath, convId);
    if (result === 'saved') downloaded++;
    if (result === 'failed') failed++;
    if (fs.existsSync(outPath)) saved.add(f.id);
  }

  writeFile(filePath, buildMarkdown(conv, messages, branches, assetsFolder, names, saved));
  return { title: conv.title, filename: base + '.md', messages: messages.length, files: downloaded, failed };
}

function loadManifest() {
  return fs.existsSync(MANIFEST_PATH) ? JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) : {};
}

function saveManifest(manifest) { writeFile(MANIFEST_PATH, JSON.stringify(manifest, null, 2)); }

// True if the file recorded for this conversation really holds this conversation
function ownsFile(convId, entry) {
  return !!entry.filename && idInFile(path.join(folderPath(entry.folder), entry.filename)) === convId;
}

// Marks a conversation's file and assets folder as [moved] or [deleted], and keeps its links working
function setAside(convId, entry, prefix) {
  if (!ownsFile(convId, entry)) return;
  const dir = folderPath(entry.folder);
  const free = (name, ext) => {
    let candidate = prefix + name + ext;
    for (let n = 2; fs.existsSync(path.join(dir, candidate)); n++) candidate = `${prefix}${name} (${n})${ext}`;
    return candidate;
  };
  const base = entry.filename.replace(/\.md$/, '');
  const assets = '_assets - ' + base;
  if (fs.existsSync(path.join(dir, assets))) {
    const newAssets = free(assets, '');
    fs.renameSync(path.join(dir, assets), path.join(dir, newAssets));
    const text = fs.readFileSync(path.join(dir, entry.filename), 'utf8');
    writeFile(path.join(dir, entry.filename), text.split(`](${assets}/`).join(`](${newAssets}/`).split(`](<${assets}/`).join(`](<${newAssets}/`));
  }
  fs.renameSync(path.join(dir, entry.filename), path.join(dir, free(base, '.md')));
}

// After a title change: the new file is saved, so the old one can go. Its assets folder is
// merged into the new one, because ChatGPT may no longer have every picture in it.
function cleanUpOldName(folder, oldName, newName) {
  const dir = folderPath(folder);
  if (oldName.toLowerCase() !== newName.toLowerCase()) {
    fs.unlinkSync(path.join(dir, oldName));
  } else if (!fs.readdirSync(dir).includes(newName)) {
    fs.renameSync(path.join(dir, oldName), path.join(dir, newName)); // only the capitals changed: same file on disk
  }
  const oldAssets = path.join(dir, '_assets - ' + oldName.replace(/\.md$/, ''));
  const newAssets = path.join(dir, '_assets - ' + newName.replace(/\.md$/, ''));
  if (!fs.existsSync(oldAssets) || oldAssets.toLowerCase() === newAssets.toLowerCase()) return;
  fs.mkdirSync(newAssets, { recursive: true });
  for (const f of fs.readdirSync(oldAssets)) {
    const from = path.join(oldAssets, f), to = path.join(newAssets, f);
    if (!fs.existsSync(to)) fs.renameSync(from, to);
    else if (fs.readFileSync(from).equals(fs.readFileSync(to))) fs.unlinkSync(from); // a true duplicate
  }
  if (fs.readdirSync(oldAssets).length === 0) fs.rmdirSync(oldAssets);
}

// Before a renamed conversation is saved again: bring its pictures along, so the ones ChatGPT
// no longer has are still found and linked under the new title
function carryAssets(convId, entry, title) {
  const newBase = chooseBase(convId, entry.folder, title);
  const dir = folderPath(entry.folder);
  const oldAssets = path.join(dir, '_assets - ' + entry.filename.replace(/\.md$/, ''));
  const newAssets = path.join(dir, '_assets - ' + newBase);
  if (oldAssets.toLowerCase() !== newAssets.toLowerCase() && fs.existsSync(oldAssets)) {
    fs.cpSync(oldAssets, newAssets, { recursive: true, force: false });
  }
}

// Writes the readable files again from the original data, without downloading anything.
// A file is left as it is if the new text would link to fewer pictures and files than it does.
function rebuild() {
  const manifest = loadManifest();
  const stats = { rewritten: 0, same: 0, kept: 0, noOriginal: 0, failed: 0 };
  const links = md => (md.match(/\]\(<_assets - [^>\n]*>\)/g) || []).length;
  for (const [id, entry] of Object.entries(manifest)) {
    if (entry.deleted) continue;
    const originalPath = path.join(ORIGINALS_DIR, id + '.json.gz');
    if (!fs.existsSync(originalPath) || !ownsFile(id, entry)) { stats.noOriginal++; continue; }
    let conv, messages, branches;
    try {
      conv = JSON.parse(zlib.gunzipSync(fs.readFileSync(originalPath)).toString());
      if (!conv.conversation_id) conv.conversation_id = id;
      messages = extractMessages(conv);
      branches = extractBranches(conv);
    } catch (e) {
      stats.failed++;
      console.log(`  ✗ Original data cannot be read, file left as it was: ${entry.folder}/${entry.filename}`);
      continue;
    }
    const files = new Map([...messages, ...branches.flatMap(b => b.messages)].flatMap(m => m.files).map(f => [f.id, f]));
    const names = uniqueNames([...files.values()]);
    const filePath = path.join(folderPath(entry.folder), entry.filename);
    const assetsFolder = '_assets - ' + entry.filename.replace(/\.md$/, '');
    const saved = new Set([...files.keys()].filter(f => fs.existsSync(path.join(path.dirname(filePath), assetsFolder, names[f]))));
    const before = fs.readFileSync(filePath, 'utf8');
    const after = buildMarkdown(conv, messages, branches, assetsFolder, names, saved);
    if (after === before) stats.same++;
    else if (links(after) < links(before)) { stats.kept++; console.log(`  Kept as it was, the new text has fewer links: ${entry.folder}/${entry.filename}`); }
    else { writeFile(filePath, after); stats.rewritten++; }
  }
  console.log(`Rebuilt from the original data: ${stats.rewritten} rewritten, ${stats.same} already the same, ${stats.kept} kept as they were, ${stats.noOriginal} without original data${stats.failed ? `, ${stats.failed} failed` : ''}`);
  printVerification(manifest);
  if (stats.kept + stats.failed > 0) process.exitCode = 1;
}

// --------------- Account-level data ---------------

async function saveMemories() {
  console.log('\nSaving memories...');
  const data = await apiGet('/memories?limit=500');
  if (!Array.isArray(data.memories)) throw new Error('unexpected answer; kept the saved memories');
  const all = data.memories;
  console.log(`  ${all.length} memories${all.length >= 500 ? ' (the most ChatGPT returns at once; there may be more)' : ''}`);
  let md = `# ChatGPT Memories\n\n**Exported:** ${formatTime(Date.now() / 1000)}\n**Count:** ${all.length}\n\n---\n\n`;
  for (const m of all) md += `- **[${m.updated_at}]** ${m.content}${m.gizmo_id ? ` _(project: ${m.gizmo_id})_` : ''}\n`;
  writeFile(path.join(PROJECTS_DIR, '_account', 'memories.md'), md);
  writeFile(path.join(PROJECTS_DIR, '_account', 'memories.json'), JSON.stringify(all, null, 2));
}

async function saveCustomInstructions() {
  console.log('Saving custom instructions...');
  const ci = await apiGet('/user_system_messages');
  if (!('enabled' in ci) && !('about_user_message' in ci)) throw new Error('unexpected answer; kept the saved instructions');
  let md = `# ChatGPT Custom Instructions\n\n**Exported:** ${formatTime(Date.now() / 1000)}\n**Enabled:** ${ci.enabled}\n\n---\n\n`;
  md += `## About You (what ChatGPT knows about you)\n\n${ci.about_user_message || '_(empty)_'}\n\n`;
  md += `## Response Preferences (how ChatGPT should respond)\n\n${ci.about_model_message || '_(empty)_'}\n\n`;
  writeFile(path.join(PROJECTS_DIR, '_account', 'custom_instructions.md'), md);
  writeFile(path.join(PROJECTS_DIR, '_account', 'custom_instructions.json'), JSON.stringify(ci, null, 2));
}

async function syncProjectFiles(projects) {
  console.log('\nSyncing project files...');
  // Projects whose names look the same on disk share a folder, so names are chosen per folder
  const byFolder = {};
  for (const p of projects) (byFolder[safeName(p.name)] = byFolder[safeName(p.name)] || []).push(...p.files.map(f => ({ id: f.file_id, name: f.name })));
  let saved = 0, kept = 0, failed = 0;
  for (const p of projects) {
    const names = uniqueNames(byFolder[safeName(p.name)]);
    for (const f of p.files) {
      const outPath = path.join(folderPath(p.name), '_project_files', names[f.file_id]);
      if (fs.existsSync(outPath) && fs.statSync(outPath).size === f.size) { kept++; continue; }
      await sleep(DELAY_MS);
      try {
        const info = await apiGet('/files/' + f.file_id + '/download?gizmo_id=' + p.id);
        if (!info.download_url) throw new Error('ChatGPT gave no download address');
        await download(info.download_url, outPath, f.size === 0);
        saved++;
        console.log(`  ✓ ${p.name}/${f.name}`);
      } catch (e) {
        if (e instanceof LoginError) throw e;
        failed++;
        console.log(`  ✗ ${f.name}: ${e.message.substring(0, 100)}`);
      }
    }
  }
  console.log(`  ${saved} new/updated, ${kept} unchanged`);
  return failed;
}

// --------------- Listing the account ---------------

async function listProjects() {
  const projects = [];
  for (let cursor = null, first = true; first || cursor; first = false) {
    const data = await apiGet('/gizmos/snorlax/sidebar?owned_only=true&conversations_per_gizmo=0' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
    for (const item of data.items) {
      projects.push({ id: item.gizmo.gizmo.id, name: item.gizmo.gizmo.display.name.trim(), files: item.gizmo.files || [] });
    }
    cursor = data.cursor;
  }
  return projects;
}

// Reads a list that is paged by offset until a page brings nothing new
async function listByOffset(query, limit, onItem) {
  const seen = new Set();
  let offset = 0, total = 0;
  for (let before = -1; seen.size > before;) {
    before = seen.size;
    await sleep(DELAY_MS);
    const data = await apiGet(`/conversations?${query}offset=${offset}&limit=${limit}&order=updated`);
    total = data.total || 0;
    for (const item of data.items) { seen.add(item.id); onItem(item); }
    offset += data.items.length;
  }
  if (offset < total) throw new Error(`ChatGPT listed only ${offset} of ${total} conversations`);
  return seen.size;
}

// --------------- Checking the archive ---------------

// Compares what is on disk with the manifest. The counts a run prints about itself are not proof.
function verifyArchive(manifest) {
  const r = { conversations: 0, missing: 0, wrong: 0, brokenLinks: 0, noOriginal: 0, oldFormat: 0 };
  for (const [id, e] of Object.entries(manifest)) {
    if (e.deleted) continue;
    r.conversations++;
    if (e.format !== FORMAT) r.oldFormat++;
    else if (!fs.existsSync(path.join(ORIGINALS_DIR, id + '.json.gz'))) r.noOriginal++;
    const filePath = path.join(folderPath(e.folder), e.filename || '');
    if (!e.filename || !fs.existsSync(filePath)) { r.missing++; continue; }
    const text = fs.readFileSync(filePath, 'utf8');
    const m = text.match(/^\*\*Conversation ID:\*\* (\S+)$/m);
    if (!m || m[1] !== id) r.wrong++;
    // Links as written now, and as older versions wrote them
    for (const link of [...text.matchAll(/\]\(<(_assets - [^>\n]*)>\)/g), ...text.matchAll(/^!\[.*\]\((_assets - .*)\)$/gm)]) {
      if (!fs.existsSync(path.join(path.dirname(filePath), link[1]))) r.brokenLinks++;
    }
  }
  return r;
}

function printVerification(manifest) {
  const r = verifyArchive(manifest);
  console.log('\nChecked on disk:');
  console.log(`  Conversations:             ${r.conversations}`);
  console.log(`  File missing:              ${r.missing}`);
  console.log(`  File holds something else: ${r.wrong}`);
  console.log(`  Broken image/file links:   ${r.brokenLinks}`);
  console.log(`  Original data missing:     ${r.noOriginal}`);
  if (r.oldFormat > 0) console.log(`  Saved by an older version: ${r.oldFormat} (scraper.js downloads these again)`);
  return r;
}

// --------------- Keeping the archive in step ---------------

function toSeconds(t) {
  if (typeof t === 'number') return Math.floor(t);
  const text = String(t);
  return Math.floor(Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(text) ? text : text + 'Z') / 1000);
}

// Conversation ID -> { filename, updated } for the files in a folder, for chats the manifest does not know
function indexFolder(folder) {
  const dir = folderPath(folder);
  const index = {};
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (!f.endsWith('.md') || f.startsWith('[moved] - ') || f.startsWith('[deleted] - ')) continue;
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    const id = text.match(/^\*\*Conversation ID:\*\* (\S+)$/m);
    const updated = text.match(/^\*\*Updated:\*\* (\S+) (\S+) UTC$/m);
    if (id) index[id[1]] = { filename: f, updated: updated ? toSeconds(`${updated[1]}T${updated[2]}Z`) : 0 };
  }
  return index;
}

// refetchOld: also download again every conversation an older version of these scripts saved
async function sync({ refetchOld = false, acceptDeletions = false } = {}) {
  const manifest = loadManifest();
  const stats = { new: 0, updated: 0, moved: 0, recovered: 0, repaired: 0, deleted: 0, unchanged: 0, errors: 0 };
  const problem = text => { stats.errors++; console.log('  Failed: ' + text); };

  // 1. List every conversation (titles and dates only)
  console.log('Listing conversations...');
  const current = {}; // conversation ID -> { title, update_time, folder }
  const add = (item, folder) => { if (!current[item.id]) current[item.id] = { title: item.title, update_time: item.update_time, folder }; };
  const projects = await listProjects();
  console.log(`  ${projects.length} projects`);
  for (const p of projects) {
    for (let cursor = '0'; cursor;) {
      await sleep(DELAY_MS);
      const data = await apiGet('/gizmos/' + p.id + '/conversations?cursor=' + encodeURIComponent(cursor));
      for (const item of data.items) add(item, p.name);
      cursor = data.cursor || null;
    }
  }
  console.log(`  ${Object.keys(current).length} conversations in projects`);
  let listComplete = true; // if not, a conversation that is missing may not be deleted
  for (const [what, query, limit, folder] of [['main', '', 28, NO_PROJECT], ['archived', 'is_archived=true&', 100, ARCHIVED]]) {
    try {
      console.log(`  ${await listByOffset(query, limit, item => add(item, folder))} in the ${what} list`);
    } catch (e) {
      if (e instanceof LoginError) throw e;
      listComplete = false;
      problem(`${what} list: ${e.message.substring(0, 100)}`);
    }
  }
  console.log(`  ${Object.keys(current).length} total\n`);

  // Stop before two accounts get mixed in one archive
  const known = Object.keys(manifest).filter(id => !manifest[id].deleted);
  if (listComplete && known.length >= 3 && !known.some(id => current[id]) && !acceptDeletions) {
    throw new Error(`none of the ${known.length} conversations saved here are in this account. Wrong login? Nothing was changed. If you did delete them all, add --accept-deletions.`);
  }

  // 2. Take over files that are on disk but not in the manifest. One that is older than the
  // conversation in the account gets no date, so it is downloaded again below.
  const folderIndex = {};
  for (const [id, c] of Object.entries(current)) {
    if (manifest[id]) continue;
    const found = (folderIndex[c.folder] = folderIndex[c.folder] || indexFolder(c.folder))[id];
    if (!found) continue;
    manifest[id] = { title: c.title, update_time: found.updated >= toSeconds(c.update_time) ? c.update_time : null, folder: c.folder, filename: found.filename };
  }

  // 3. Download what is new or changed. The manifest is saved after each one, so a stopped
  // run carries on where it was.
  let failuresInARow = 0;
  for (const [id, c] of Object.entries(current)) {
    const prev = manifest[id] && !manifest[id].deleted ? manifest[id] : null;
    const owned = !!prev && ownsFile(id, prev);
    const what = !prev ? 'new'
      : prev.folder !== c.folder ? 'moved'
      : !owned ? 'recovered' // its file is gone, or holds another conversation or an empty error page
      : prev.update_time !== c.update_time ? 'updated'
      : refetchOld && prev.format !== FORMAT ? 'repaired' : 'unchanged';
    if (what === 'unchanged') { stats.unchanged++; continue; }

    console.log(`  [${what.toUpperCase()}] ${c.title}${what === 'moved' ? ` (${prev.folder} -> ${c.folder})` : ''}`);
    await sleep(DELAY_MS);
    try {
      if (owned && what !== 'moved') carryAssets(id, prev, c.title);
      const result = await saveConversation(id, c.folder);
      if (owned && what === 'moved') setAside(id, prev, '[moved] - ');
      if (owned && what !== 'moved' && prev.filename !== result.filename) cleanUpOldName(c.folder, prev.filename, result.filename);
      manifest[id] = {
        title: c.title,
        update_time: result.failed ? null : c.update_time, // null: try again next run
        folder: c.folder,
        filename: result.filename,
        format: FORMAT
      };
      saveManifest(manifest);
      stats[what]++;
      stats.errors += result.failed;
      failuresInARow = 0;
      console.log(`    ${result.messages} msgs, ${result.files} files downloaded`);
    } catch (e) {
      if (e instanceof LoginError) throw e;
      stats.errors++;
      console.log(`    FAILED: ${e.message.substring(0, 100)}`);
      if (++failuresInARow >= 5) throw new Error('five conversations in a row failed, so the run stopped. What was saved is recorded; run it again later.');
    }
  }

  // 4. Mark what is no longer in the account. Each one is asked for by ID first: a list that
  // shifted while it was being read can skip a conversation that still exists.
  const missing = Object.entries(manifest).filter(([id, e]) => !e.deleted && !current[id]);
  if (missing.length > 0 && !listComplete) {
    console.log(`  ${missing.length} conversations not seen, but the lists are incomplete: nothing marked deleted`);
  } else if (missing.length > Math.max(25, Object.keys(manifest).length / 10) && !acceptDeletions) {
    problem(`${missing.length} conversations are not in this account. Wrong login? Nothing marked deleted. If you did delete them, add --accept-deletions.`);
  } else {
    for (const [id, e] of missing) {
      await sleep(DELAY_MS);
      try {
        await apiGet('/conversation/' + id);
        problem(`not listed but still in the account, kept: ${e.title}`);
      } catch (err) {
        if (err instanceof LoginError) throw err;
        if (err.status !== 404) { problem(`could not tell whether this was deleted, kept: ${e.title} (${err.message.substring(0, 60)})`); continue; }
        console.log(`  [DELETED] ${e.title} (was in ${e.folder})`);
        setAside(id, e, '[deleted] - ');
        manifest[id] = { ...e, deleted: true };
        saveManifest(manifest);
        stats.deleted++;
      }
    }
  }
  saveManifest(manifest);

  // 5. Project files, memories, custom instructions
  stats.errors += await syncProjectFiles(projects);
  for (const step of [saveMemories, saveCustomInstructions]) {
    try { await step(); } catch (e) {
      if (e instanceof LoginError) throw e;
      problem(e.message.substring(0, 100));
    }
  }

  console.log('\nDone!');
  for (const [k, v] of Object.entries(stats)) {
    if (v > 0 || ['new', 'updated', 'moved', 'deleted', 'unchanged'].includes(k)) console.log(`  ${(k[0].toUpperCase() + k.slice(1) + ':').padEnd(10)} ${v}`);
  }
  const check = printVerification(manifest);
  if (stats.errors + check.missing + check.wrong + check.noOriginal > 0) process.exitCode = 1;
}

// Saves one conversation where it belongs. Dates in the manifest are left to the next sync.
async function saveOne(convId) {
  const manifest = loadManifest();
  const prev = manifest[convId] && !manifest[convId].deleted ? manifest[convId] : null;
  let folder = prev && prev.folder;
  if (!folder) {
    const conv = await apiGet('/conversation/' + convId);
    const project = /^g-p-/.test(conv.gizmo_id || '') && (await listProjects()).find(p => p.id === conv.gizmo_id);
    folder = project ? project.name : conv.is_archived ? ARCHIVED : NO_PROJECT;
  }
  const owned = prev && ownsFile(convId, prev);
  const result = await saveConversation(convId, folder);
  if (prev) {
    if (owned && prev.filename !== result.filename) cleanUpOldName(folder, prev.filename, result.filename);
    manifest[convId] = { ...prev, filename: result.filename, format: FORMAT, update_time: result.failed ? null : prev.update_time };
    saveManifest(manifest);
  }
  console.log(`Saved to ${folder}/${result.filename}: ${result.messages} messages, ${result.files} files downloaded, ${result.failed} failed`);
  if (result.failed) process.exitCode = 1;
}

function run(job) {
  Promise.resolve().then(loadLogin).then(job).catch(e => {
    console.log(`\nSTOPPED: ${e.message}`);
    process.exitCode = 1;
  });
}

module.exports = { sync, saveOne, rebuild, run, loadManifest, printVerification };
