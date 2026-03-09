const { execSync } = require('child_process');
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

function curlGet(urlPath) {
  const url = 'https://chatgpt.com/backend-api' + urlPath;
  const result = execSync(
    `curl -s "${url}" `
    + `-H "Authorization: Bearer ${TOKEN}" `
    + `-H "Cookie: ${COOKIES}" `
    + `-H "User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36" `
    + `-H "Accept: application/json" `
    + `-H "Referer: https://chatgpt.com/" `
    + `-H "Sec-Fetch-Dest: empty" `
    + `-H "Sec-Fetch-Mode: cors" `
    + `-H "Sec-Fetch-Site: same-origin"`,
    { maxBuffer: 50 * 1024 * 1024 }
  );
  return JSON.parse(result.toString());
}

function curlDownload(url, outputPath) {
  execSync(
    `curl -s -o "${outputPath}" "${url}" `
    + `-H "Authorization: Bearer ${TOKEN}" `
    + `-H "Cookie: ${COOKIES}" `
    + `-H "User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36" `
    + `-H "Accept: */*" `
    + `-H "Referer: https://chatgpt.com/"`,
    { maxBuffer: 50 * 1024 * 1024 }
  );
}

function safeName(name) {
  return (name || 'Untitled').replace(/[<>:"/\\|?*]/g, '_').replace(/\s+/g, ' ').trim();
}

function downloadImage(fileId, assetsDir, originalName) {
  try {
    const dlInfo = curlGet('/files/download/' + fileId + '?inline=false');
    if (!dlInfo.download_url) return null;
    if (!fs.existsSync(assetsDir)) fs.mkdirSync(assetsDir, { recursive: true });
    const ext = path.extname(originalName) || '.jpg';
    const filename = safeName(path.basename(originalName, ext)) + ext;
    const outPath = path.join(assetsDir, filename);
    curlDownload(dlInfo.download_url, outPath);
    const stats = fs.statSync(outPath);
    if (stats.size < 100) { fs.unlinkSync(outPath); return null; }
    return filename;
  } catch (e) {
    console.log('    Image download failed:', e.message.substring(0, 100));
    return null;
  }
}

function extractMessages(conv) {
  const messages = [];
  let nodeId = conv.current_node;
  while (nodeId) {
    const node = conv.mapping[nodeId];
    if (node.message && node.message.content && node.message.author) {
      const msg = node.message;
      const role = msg.author.role;
      if (role === 'user' || role === 'assistant') {
        const parts = msg.content.parts || [];
        const textParts = parts.filter(p => typeof p === 'string');
        const text = textParts.join('\n');
        const images = parts
          .filter(p => typeof p === 'object' && p && p.content_type === 'image_asset_pointer')
          .map(p => ({
            fileId: (p.asset_pointer || '').replace('sediment://', ''),
            width: p.width, height: p.height, sizeBytes: p.size_bytes
          }));
        const attachments = (msg.metadata && msg.metadata.attachments) || [];
        const contentRefs = (msg.metadata && msg.metadata.content_references) || [];
        const searchResultGroups = (msg.metadata && msg.metadata.search_result_groups) || [];
        const contentType = msg.content.content_type;
        if (text.trim() || images.length > 0) {
          messages.unshift({ role, text, images, attachments, contentRefs, searchResultGroups, contentType });
        }
      }
    }
    nodeId = node.parent;
  }
  return messages;
}

function processCitations(text, contentRefs, searchResultGroups) {
  const refUrlMap = {};
  for (const grp of (searchResultGroups || [])) {
    for (const entry of (grp.entries || [])) {
      if (entry.ref_id && entry.url) {
        const key = entry.ref_id.ref_index;
        const cleanUrl = entry.url.replace(/[?&]utm_source=chatgpt\.com$/, '');
        if (!refUrlMap[key]) refUrlMap[key] = cleanUrl;
      }
    }
  }
  let processedText = text.replace(/[\uE000-\uF8FF\uD800-\uDFFF]/g, '');
  const hasRefs = Object.keys(refUrlMap).length > 0 || (contentRefs && contentRefs.length > 0);
  if (!hasRefs && !processedText.match(/citeturn/)) return { text: processedText, footnotes: [] };
  const footnoteList = [];
  let footnoteNum = 1;
  const usedUrls = new Set();
  processedText = processedText.replace(/cite((?:turn\d+(?:search|view)\d+)+)/g, (fullMatch, inner) => {
    const refPattern = /turn\d+(search|view)(\d+)/g;
    let refMatch;
    const fnNums = [];
    while ((refMatch = refPattern.exec(inner)) !== null) {
      const refIndex = parseInt(refMatch[2]);
      const url = refUrlMap[refIndex];
      if (url && !usedUrls.has(url)) {
        usedUrls.add(url);
        footnoteList.push({ num: footnoteNum, urls: [url] });
        fnNums.push(`[^${footnoteNum}]`);
        footnoteNum++;
      } else if (url) {
        const existing = footnoteList.find(f => f.urls[0] === url);
        if (existing) fnNums.push(`[^${existing.num}]`);
      }
    }
    return fnNums.length > 0 ? fnNums.join('') : '';
  });
  processedText = processedText.replace(/cite(?:turn\d+\w+)+/g, '');
  for (const ref of (contentRefs || [])) {
    if (ref.type === 'sources_footnote' && ref.matched_text) {
      processedText = processedText.replace(ref.matched_text, '');
    }
  }
  return { text: processedText.trimEnd(), footnotes: footnoteList };
}

function buildMarkdown(conv, messages, assetsFolder) {
  let ct = conv.create_time, ut = conv.update_time;
  try { ct = new Date(ct * 1000).toISOString().replace('T', ' ').replace(/\.\d+Z/, ' UTC'); } catch(e) {}
  try { ut = new Date(ut * 1000).toISOString().replace('T', ' ').replace(/\.\d+Z/, ' UTC'); } catch(e) {}
  let md = `# ${conv.title || 'Untitled'}\n\n`;
  md += `**Created:** ${ct}\n`;
  md += `**Updated:** ${ut}\n`;
  md += `**Model:** ${conv.default_model_slug || 'unknown'}\n`;
  md += `**Conversation ID:** ${conv.conversation_id}\n\n---\n\n`;
  const allFootnotes = [];
  for (const msg of messages) {
    md += msg.role === 'user' ? '## You\n\n' : '## ChatGPT\n\n';
    for (const img of msg.images) {
      const att = msg.attachments.find(a => a.id === img.fileId);
      const filename = att ? att.name : img.fileId + '.jpg';
      if (assetsFolder) {
        md += `![${filename}](${assetsFolder}/${safeName(path.basename(filename, path.extname(filename))) + path.extname(filename)})\n\n`;
      } else {
        md += `[Image: ${filename} (${img.width}x${img.height})]\n\n`;
      }
    }
    const { text, footnotes } = processCitations(msg.text, msg.contentRefs, msg.searchResultGroups);
    if (text.trim()) md += text + '\n\n';
    for (const fn of footnotes) allFootnotes.push(fn);
  }
  if (allFootnotes.length > 0) {
    md += '---\n\n### References\n\n';
    for (const fn of allFootnotes) md += `[^${fn.num}]: ${fn.urls.join(' , ')}\n`;
    md += '\n';
  }
  return md;
}

async function saveConversation(convId, folder) {
  const conv = curlGet('/conversation/' + convId);
  const msgs = extractMessages(conv);
  const safeTitle = safeName(conv.title);
  const dir = path.join(PROJECTS_DIR, safeName(folder));
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const hasImages = msgs.some(m => m.images.length > 0);
  let assetsFolder = null, assetsDirPath = null;
  if (hasImages) {
    assetsFolder = '_assets - ' + safeTitle;
    assetsDirPath = path.join(dir, assetsFolder);
  }
  let imageCount = 0;
  if (hasImages) {
    for (const msg of msgs) {
      for (const img of msg.images) {
        const att = msg.attachments.find(a => a.id === img.fileId);
        const originalName = att ? att.name : img.fileId + '.jpg';
        const result = downloadImage(img.fileId, assetsDirPath, originalName);
        if (result) imageCount++;
        await sleep(500);
      }
    }
  }
  const md = buildMarkdown(conv, msgs, assetsFolder);
  const filepath = path.join(dir, safeTitle + '.md');
  fs.writeFileSync(filepath, md, 'utf8');
  return { title: conv.title, messages: msgs.length, size: md.length, images: imageCount };
}

// --------------- Incremental logic ---------------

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

function downloadProjectFile(fileId, gizmoId, outDir, fileName) {
  try {
    const dlInfo = curlGet('/files/' + fileId + '/download?gizmo_id=' + gizmoId);
    if (!dlInfo.download_url) return false;
    if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
    const outPath = path.join(outDir, safeName(path.basename(fileName, path.extname(fileName))) + path.extname(fileName));
    curlDownload(dlInfo.download_url, outPath);
    const stats = fs.statSync(outPath);
    if (stats.size < 50) { fs.unlinkSync(outPath); return false; }
    return true;
  } catch (e) {
    console.log('    File download failed:', e.message.substring(0, 100));
    return false;
  }
}

function saveMemories() {
  console.log('\nSaving memories...');
  try {
    const data = curlGet('/memories?limit=500');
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
  }
}

function saveCustomInstructions() {
  console.log('Saving custom instructions...');
  try {
    const ci = curlGet('/user_system_messages');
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
  }
}

async function fetchWithRetry(convId, folder) {
  try {
    return await saveConversation(convId, folder);
  } catch (e) {
    if (e.message.includes('RATE_LIMITED') || e.message.includes('429')) {
      console.log('    Rate limited, waiting 30s...');
      await sleep(30000);
      return await saveConversation(convId, folder);
    }
    throw e;
  }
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
    const data = curlGet(url);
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
      const data = curlGet('/gizmos/' + proj.id + '/conversations?cursor=' + pcursor);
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
  do {
    await sleep(DELAY_MS);
    const data = curlGet('/conversations?offset=' + offset + '&limit=28&order=updated');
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
    offset += data.items.length;
  } while (offset < total);
  console.log(`  ${nonProjectCount} non-project conversations`);

  // List archived conversations
  let archivedCount = 0;
  try {
    await sleep(DELAY_MS);
    const arch = curlGet('/conversations?is_archived=true&offset=0&limit=100');
    for (const item of arch.items) {
      if (!currentState[item.id]) {
        currentState[item.id] = {
          title: item.title,
          update_time: item.update_time,
          folder: '[Archived]'
        };
        archivedCount++;
      }
    }
  } catch(e) {}
  if (archivedCount > 0) console.log(`  ${archivedCount} archived conversations`);
  console.log(`  ${Object.keys(currentState).length} total\n`);

  // Phase 2: Diff against manifest
  const currentIds = new Set(Object.keys(currentState));
  const stats = { new: 0, updated: 0, moved: 0, deleted: 0, unchanged: 0, errors: 0 };

  for (const [convId, current] of Object.entries(currentState)) {
    const prev = manifest[convId];
    const alive = prev && !prev.deleted;

    if (!alive) {
      // New conversation (or was previously deleted and reappeared)
      if (firstRun) {
        // Bootstrap: check if file already exists on disk from prior full scrape
        const filename = safeName(current.title) + '.md';
        const filePath = path.join(PROJECTS_DIR, safeName(current.folder), filename);
        if (fs.existsSync(filePath)) {
          manifest[convId] = {
            title: current.title,
            update_time: current.update_time,
            folder: current.folder,
            filename: filename
          };
          stats.unchanged++;
          continue;
        }
      }

      console.log(`  [NEW] ${current.title}`);
      await sleep(DELAY_MS);
      try {
        const result = await fetchWithRetry(convId, current.folder);
        manifest[convId] = {
          title: current.title,
          update_time: current.update_time,
          folder: current.folder,
          filename: safeName(result.title) + '.md'
        };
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
      prefixFile(prev.folder, prev.filename, '[moved] - ');
      prefixAssets(prev.folder, prev.filename, '[moved] - ');
      await sleep(DELAY_MS);
      try {
        const result = await fetchWithRetry(convId, current.folder);
        manifest[convId] = {
          title: current.title,
          update_time: current.update_time,
          folder: current.folder,
          filename: safeName(result.title) + '.md'
        };
        stats.moved++;
        console.log(`    ${result.messages} msgs, ${result.images} imgs`);
      } catch (e) {
        stats.errors++;
        console.log(`    FAILED: ${e.message.substring(0, 100)}`);
      }

    } else if (alive && current.update_time !== prev.update_time) {
      // Content changed
      console.log(`  [UPDATED] ${current.title}`);
      // If title changed, clean up old filename (content is superset in new file)
      const newFilename = safeName(current.title) + '.md';
      if (prev.filename && prev.filename !== newFilename) {
        const oldPath = path.join(PROJECTS_DIR, safeName(current.folder), prev.filename);
        if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
        // Also rename old assets if title changed
        const oldBase = prev.filename.replace(/\.md$/, '');
        const newBase = newFilename.replace(/\.md$/, '');
        const oldAssets = path.join(PROJECTS_DIR, safeName(current.folder), '_assets - ' + oldBase);
        const newAssets = path.join(PROJECTS_DIR, safeName(current.folder), '_assets - ' + newBase);
        if (fs.existsSync(oldAssets) && !fs.existsSync(newAssets)) {
          fs.renameSync(oldAssets, newAssets);
        }
      }
      await sleep(DELAY_MS);
      try {
        const result = await fetchWithRetry(convId, current.folder);
        manifest[convId] = {
          title: current.title,
          update_time: current.update_time,
          folder: current.folder,
          filename: safeName(result.title) + '.md'
        };
        stats.updated++;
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
  for (const [convId, prev] of Object.entries(manifest)) {
    if (prev.deleted) continue;
    if (!currentIds.has(convId)) {
      console.log(`  [DELETED] ${prev.title} (was in ${prev.folder})`);
      prefixFile(prev.folder, prev.filename, '[deleted] - ');
      prefixAssets(prev.folder, prev.filename, '[deleted] - ');
      manifest[convId] = { ...prev, deleted: true };
      stats.deleted++;
    }
  }

  // Phase 4: Sync project files
  console.log('\nSyncing project files...');
  let projectFileStats = { downloaded: 0, skipped: 0 };
  for (const item of allSidebarItems) {
    const g = item.gizmo;
    const files = g.files || [];
    const projName = g.gizmo.display.name.trim();
    if (files.length === 0) continue;

    const filesDir = path.join(PROJECTS_DIR, safeName(projName), '_project_files');
    for (const f of files) {
      // Check if already downloaded (by filename + size)
      const safeFileName = safeName(path.basename(f.name, path.extname(f.name))) + path.extname(f.name);
      const filePath = path.join(filesDir, safeFileName);
      if (fs.existsSync(filePath)) {
        const diskSize = fs.statSync(filePath).size;
        if (diskSize === f.size) {
          projectFileStats.skipped++;
          continue;
        }
      }
      await sleep(DELAY_MS);
      const ok = downloadProjectFile(f.file_id, g.gizmo.id, filesDir, f.name);
      if (ok) {
        projectFileStats.downloaded++;
        console.log(`  ✓ ${projName}/${f.name}`);
      }
    }
  }
  if (projectFileStats.downloaded > 0) console.log(`  ${projectFileStats.downloaded} new/updated files`);
  if (projectFileStats.skipped > 0) console.log(`  ${projectFileStats.skipped} unchanged files`);

  // Phase 5: Save account-level data (always refreshed)
  saveMemories();
  saveCustomInstructions();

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
