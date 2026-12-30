# ChatGPT Conversation Scraper

Export your ChatGPT conversations to local Markdown files, organized by project. Includes images, uploaded documents, files ChatGPT made for you, project files, citations, earlier versions of edited messages, memories, and custom instructions.

Some things are left out of the Markdown: ChatGPT's reasoning notes, its search commands, and the text its searches and file lookups returned to it. Audio, web pictures and widgets that ChatGPT shows in its answers, and other content the scripts do not know, are marked as not saved. Maps and charts become lists and tables. Everything ChatGPT sent for a conversation is also kept in its original form, in `originals/`; that includes the text left out of the Markdown, but not audio files.

ChatGPT has no cross-conversation search within projects. This scraper creates a local, searchable archive of everything — so you can `grep` across your entire history.

## Why This Exists

ChatGPT's built-in export is a bulk JSON file that is hard to read or search. This keeps a local Markdown copy you can search.

## What Gets Exported

| Data | Format | Location |
|------|--------|----------|
| Conversations | Markdown (`.md`) | `projects/{Project Name}/` |
| Images, uploaded documents, and files ChatGPT made | Original files | `projects/{Project Name}/_assets - {title}/` |
| The conversation data as ChatGPT sent it | Compressed JSON (`.json.gz`) | `originals/` |
| Project files (knowledge files) | Original format (`.docx`, `.pdf`, `.txt`, etc.) | `projects/{Project Name}/_project_files/` |
| ChatGPT memories | Markdown + JSON | `projects/_account/memories.md` |
| Custom instructions | Markdown + JSON | `projects/_account/custom_instructions.md` |
| Archived conversations | Markdown | `projects/[Archived]/` |
| Non-project conversations | Markdown | `projects/[No Project]/` |

## Output Structure

```
projects/
├── _account/
│   ├── memories.md
│   ├── memories.json
│   ├── custom_instructions.md
│   └── custom_instructions.json
├── [Archived]/
│   └── {title}.md
├── [No Project]/
│   └── {title}.md
├── My Project/
│   ├── _project_files/
│   │   ├── uploaded_doc.docx
│   │   └── reference.pdf
│   ├── _assets - Some Conversation/
│   │   ├── photo.jpg
│   │   └── screenshot.png
│   ├── Some Conversation.md
│   └── Another Conversation.md
originals/
└── {conversation id}.json.gz
manifest.json          (what was saved, and when)
```

## Markdown Format

Each conversation is saved as a Markdown file with metadata and full message history:

```markdown
# Conversation Title

**Created:** 2025-03-04 10:17:19 UTC
**Updated:** 2025-03-04 10:17:53 UTC
**Model:** gpt-4o
**Conversation ID:** 12345678-1234-1234-1234-123456789abc

---

## You

Your message here...

## ChatGPT

Response with **markdown**, `code`, and:

​```python
code_blocks_preserved()
​```

Some text with a citation[^1]

---

### References

[^1]: https://example.com/source
```

If you edited a message or asked for a new answer, the older versions follow under a heading "Earlier versions", before the references.

## Prerequisites

- **Node.js** (v18+)
- **curl** (included in Windows 10 and later, macOS, and most Linux systems)
- **Chrome** with a cookie export extension (e.g., [Cookie-Editor](https://cookie-editor.com/))

## Setup

### 1. Export Your Cookies

1. Log in to [chatgpt.com](https://chatgpt.com) in Chrome
2. Open the Cookie-Editor extension
3. Click **Export** → choose **JSON** format
4. Save the output to `cookies.txt` in this directory

These cookies are your ChatGPT login. Do not share them.

The file should look like this:

```json
[
    {
        "domain": ".chatgpt.com",
        "name": "__Secure-next-auth.session-token",
        "value": "eyJhbGci...",
        ...
    },
    ...
]
```

### 2. Get Your Bearer Token

```bash
node refresh-auth.js
```

This exchanges your cookies for a token, saves it in `.token`, and shows how long it is valid.

### 3. Test With a Single Conversation

Find any conversation ID from your ChatGPT URL (e.g., `https://chatgpt.com/c/12345678-1234-1234-1234-123456789abc`) and test:

```bash
node scraper.js --conv 12345678-1234-1234-1234-123456789abc
```

This saves one conversation in the folder of its project, or in `projects/[No Project]/`. Check that it looks right before doing a full scrape.

### 4. Full Scrape

```bash
node scraper.js 2>&1 | tee scrape.log
```

This will:
1. List all your projects and conversations, including archived ones
2. Save every conversation that is new or changed, with its images and files
3. Save all project files (knowledge files uploaded to projects)
4. Save your ChatGPT memories and custom instructions
5. Check the files on disk and print what is missing

Expect this to take long. In our experience ChatGPT allows a burst of a couple of hundred conversations and then about 60 an hour, so an account with 1,900 conversations takes more than a day. Progress is recorded after every conversation, so if a run stops, start it again and it carries on where it was. Problems are printed as they happen and counted at the end; the next run tries those conversations and files again. Images and files that ChatGPT no longer has, or refuses to give, are named in the text but not tried again. Files that ChatGPT made for you expire, so save those conversations soon.

If two conversations in the same folder have the same title, the second is saved as `{title} (first 8 characters of its ID).md`. Titles that differ only in capitals count as the same. Files with the same name in one conversation or project each get an ID added to the name. Very long titles are shortened in file names.

If you made your archive with an earlier version, run `scraper.js` once: it downloads again what older versions saved with faults, such as missing spaces, emoji, files and code.

To check the archive without downloading anything:

```bash
node scraper.js --check
```

After an update of these scripts, you can write the Markdown files again from the data in `originals/`, also without downloading anything:

```bash
node scraper.js --rebuild
```

### 5. Incremental Updates

After the initial full scrape, use the incremental scraper for subsequent runs:

```bash
node incremental.js
```

This downloads only conversations that are new or changed since they were last saved, or whose file is missing. It works from `manifest.json`, and recognizes files that are not in it by the conversation ID inside each file.

The incremental scraper also tracks:
- **Moved conversations** — if you move a conversation to a different project, the old file is prefixed with `[moved] - ` and a fresh copy is saved in the new project folder
- **Deleted conversations** — if a conversation is deleted from your account, the local file is prefixed with `[deleted] - ` (the file itself is kept). Before that, the scraper asks ChatGPT for the conversation by ID, because a list can skip one that still exists
- **Updated conversations** — the local file is replaced with the current version; if the title changed, the file under the old title is removed once the new one is saved
- **Project files** — re-downloads if file size changes, skips if unchanged
- **Memories & custom instructions** — always refreshed

If many or all of your saved conversations are missing from the account, the scripts assume you are logged in to the wrong one and mark nothing as deleted. If you really did delete them, add `--accept-deletions`.

## How It Works

### Authentication

ChatGPT's web app uses internal API endpoints under `https://chatgpt.com/backend-api/`. They are not documented and can change without notice. Auth requires:
1. Session cookies exported from your browser
2. A Bearer token obtained from the `/api/auth/session` endpoint

Both expire; see [Token Expiration](#token-expiration).

### API Endpoints Used

| Endpoint | Purpose |
|----------|---------|
| `/gizmos/snorlax/sidebar?owned_only=true` | List all projects (paginated) |
| `/gizmos/{project_id}/conversations?cursor=0` | List conversations in a project |
| `/conversations?offset=N&limit=N&order=updated` | List non-project conversations |
| `/conversations?is_archived=true` | List archived conversations |
| `/conversation/{id}` | Full conversation with message tree |
| `/files/download/{file_id}?inline=false` | Get signed URL for conversation images and uploaded documents |
| `/conversation/{id}/interpreter/download?message_id=...&sandbox_path=...` | Get signed URL for files ChatGPT made |
| `/files/{file_id}/download?gizmo_id={project_id}` | Get signed URL for project files |
| `/memories?limit=500` | All stored memories |
| `/user_system_messages` | Custom instructions |

### Key Technical Details

- **Projects** are internally called "gizmos" with IDs prefixed `g-p-`
- Conversations contain a **message tree** (not a flat list) accessed via a `mapping` object
- Messages are walked backwards from `current_node` to root via `parent` pointers; the other branches are the earlier versions
- Message content is in `message.content.parts[]` as plain strings (already Markdown-formatted)
- Images use `content_type: "image_asset_pointer"` with `asset_pointer: "sediment://file_XXXX"` (`file-service://file-XXXX` in older conversations)
- Image download is two-step: get a signed URL from the API, then download from that URL
- Project file download also two-step, but requires passing `gizmo_id` as a query parameter
- Citations and other inline widgets are markers of the form `U+E200` name `U+E202` arguments `U+E201`
- Citation source URLs are in `search_result_groups` and `content_references` metadata, mapped by `turn_index`, `ref_type` and `ref_index`
- An assistant message whose `recipient` is not `all` is a command to one of ChatGPT's tools
- The token and cookies are only sent to `chatgpt.com`, not to other servers that files may be stored on

### Why curl Instead of fetch/axios?

Cloudflare's bot protection blocks requests from Node.js HTTP clients based on TLS fingerprinting. Using `curl` via `child_process.execFileSync` with browser-like headers bypasses this. This is the same approach used by tools like `yt-dlp`.

## Rate Limiting

- 1.2-second delay between API calls
- If the API returns 429 (rate limited), the scraper waits 30 seconds and retries, then 60, 120 and 240 seconds. If it is still refused, the conversation is reported as failed and nothing is saved for it; an existing copy is left as it was. After five failed conversations in a row, the run stops
- Conversations are fetched sequentially, not in parallel
- Rate limits are normal on larger accounts, so expect some waiting. Run the script again to retry failed conversations

## Token Expiration

The Bearer token lasts about ten days, and `refresh-auth.js` shows the exact date. When it expires during a run, the run stops and says so; what was saved is recorded.

1. Run `node refresh-auth.js`
2. If it says you are not logged in or the login expired, log in to chatgpt.com, export the cookies again as in [step 1](#1-export-your-cookies), and repeat
3. Run the script again; it carries on where it stopped

## Privacy

`cookies.txt` and `.token` give access to your ChatGPT account, and `projects/`, `originals/` and `manifest.json` hold your conversations and their titles. The included `.gitignore` keeps all of them out of Git. Keep it if you fork or copy this project, and do not share these files.

## Searching Your Archive

Once scraped, you can search across all conversations with standard tools:

```bash
# Search for a term across all conversations
grep -r "some topic" projects/

# Search within a specific project
grep -r "error message" projects/My\ Project/

# Find conversations mentioning a specific tool
grep -rl "Docker" projects/ | head -20

# Count conversations per project
for d in projects/*/; do echo "$(ls "$d"/*.md 2>/dev/null | wc -l) $d"; done | sort -rn
```

## License

MIT
