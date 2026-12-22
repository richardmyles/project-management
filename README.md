# My Projects

A self-contained desktop app for tracking projects, milestones, goals, risks, and progress reports. Data is stored locally as JSON files — no cloud account, no database, no setup beyond a one-time personalisation step.

Built with Electron + Node.js. Available as a Windows installer or portable `.exe`.

**Current release:** [v1.2.5](https://github.com/richardmyles/project-management/releases/tag/v1.2.5)

---

## Download

Go to the [Releases](../../releases/latest) page and download one of:

| File | When to use |
|------|-------------|
| `My Projects Setup 1.2.5.exe` | Standard installer — adds to Start Menu and desktop |
| `MyProjects-portable.exe` | No install needed — run from anywhere, including a USB drive |

---

## Installation

### Installer (recommended)

1. Download `My Projects Setup 1.2.5.exe`
2. Run it and follow the prompts
3. Launch **My Projects** from the Start Menu or desktop shortcut

### Portable

1. Download `MyProjects-portable.exe`
2. Move it wherever you like
3. Double-click to run — no installation required

> **Note:** Windows may show a SmartScreen warning ("Windows protected your PC") because the app isn't code-signed. Click **More info → Run anyway** to proceed.

---

## First Run

On first launch a setup screen appears. Fill in:

- **Your name** — used in report headers
- **Team** — appears in exported Word documents
- **Organisation** — appears in exported Word documents
- **Accent colour** — sets the app's header and highlight colour
- **Data Location** (optional) — see [Choosing where your data lives](#choosing-where-your-data-lives) below

Click **Get Started**. Your settings are saved locally in `config.json` and the app opens to the main dashboard.

---

## Auto-Updates

The app checks for updates automatically a few seconds after launch. When a new version is available it downloads in the background, and a persistent status bar shows live progress (checking / downloading with percent / stalled / ready to restart / error). Once ready, a prompt asks whether to **Restart Now** or **Later**. Updates are pulled from this repository's GitHub Releases.

If a download stalls (no progress for over a minute), the status bar flags it and offers a **Retry** button. If the app becomes unresponsive mid-update, an alert appears after sustained unreachability — not on a single blip — so you know to reload rather than wait indefinitely.

You can also trigger a manual check any time from **Settings → Check for Updates**, which shows the current status (up to date, update found, downloading, or ready to restart).

---

## AI Features (optional)

Some features use the Claude API for AI-assisted summaries and suggestions. This is optional — the app works fully without it.

### In-app setup (recommended)

Go to **Settings** and click the AI status line to open **AI Configuration**. Choose a mode, fill in the fields that appear, optionally click **Test Connection**, then **Save** — no `.env` file or restart required:

- **Anthropic API Key** — paste your key directly
- **Corporate API Gateway** — key + base URL + model
- **CLI Token Command (SSO)** — a command that prints a short-lived token (e.g. your corporate CLI tool)
- **None** — disables AI features

Secrets are stored locally in `config.json` and are never echoed back to the UI in plaintext — the field always shows a masked value (`••••••••abcd`) once saved.

The same modal also has a **Coding Agent Command**, used by the app's briefing/automation feature to launch a coding agent (defaults to `claude --dangerously-skip-permissions`). Adjust this if you use a different CLI.

Below that, a **Microsoft 365 Integration** section lets the Daily Briefing scan Outlook mail and Teams messages: click **Register MCP Server** to configure the `@softeria/ms-365-mcp-server` MCP server for Claude Code, then run a Daily Briefing — the first scan prints a device-code sign-in link in the briefing log.

### Environment variables (alternative)

If you'd rather configure AI via environment variables, create a `.env` file next to the app's data folder with one of the following options. **Environment variables always take priority** over the in-app AI Configuration settings:

**Option A — Anthropic API key:**
```
ANTHROPIC_API_KEY=your-key-here
```

**Option B — Corporate API gateway:**
```
AI_API_KEY=your-key-here
AI_BASE_URL=https://your-gateway.example.com
AI_MODEL=claude-sonnet-4-5
```

**Option C — CLI token command (SSO):**
```
AI_TOKEN_CMD=your-cli-tool token
```

See `.env.example` in the repository for a full template. `.env` is gitignored — never commit it, since it holds your API key or gateway credentials.

**Troubleshooting:** if AI responses come back empty, check your gateway's response shape. The app reads the first `text`-type content block rather than assuming it's always at index 0, since some gateways prepend a non-standard block (e.g. an extended-thinking preamble) before the actual answer.

---

## Features

**Dashboard** — live summary of all active projects, overdue milestones, open tasks, and a daily AI-generated briefing

**Projects** — create and manage projects with milestones, risks, dependencies, links, and goal references. Each milestone has a status (complete / in-progress / at-risk / blocked / not-started), owner, notes, and sub-bullets. Milestones can be drag-reordered or auto-sorted by due date, and completed milestones can be hidden per project via a toggle.

**Tasks** — standalone task list with tags, project links, goal links, owners, and completion tracking; task text, notes, and owner are directly editable inline. Tasks can be linked to annual goals the same way projects and notes are, and goal-linked tasks appear on the Goal Detail view and in exported reports.

**Notes** — rich-text notes with a full formatting toolbar (headings, bold, italic, underline, strikethrough, lists, blockquotes, code blocks, links) powered by a built-in Quill editor. Paste formatted content from Copilot, Word, OneNote, or any other source and formatting is preserved. Notes are organized in an arbitrary-depth folder tree, just like a normal file explorer: create nested folders, drag notes and folders between them (or drop on the root zone to un-file), and drag-reorder siblings — all changes save immediately and persist across reloads. Export options include a single note, a folder (recursively, including sub-folders) as `.zip`, or all notes as `.zip`. Also includes an OneNote-style sticky notes panel: jot into an active note, browse previously saved sticky notes stacked below it, and switch between them with one click. Sticky notes live outside the folder tree, so they're always visible from the main Notes list.

**Profile** — your personal profile, generated and refreshed with AI assistance

**Goals** — import annual goals from a Word document (`.docx`). Goals are grouped by category with status badges and structured sub-items. A **Quarterly Review** subsection at the top of the Goals tab holds one short paragraph per quarter (Q1–Q4) on overall performance for the year; it is not tied to any individual goal, and it is included in the goals `.docx` export, quarterly progress reports, and the `.xlsx` export. Quarterly notes written against individual goals in earlier versions are kept and shown read-only under the matching quarter. Importing is non-destructive: existing statuses and quarterly reviews are preserved; removed goals are marked discontinued rather than deleted.

**Timeline** — Gantt-style view of milestones across all projects

**Board** — Kanban view of milestones by status

**Journal** — decision log, lessons learned, risk notes, meeting notes, and actions — tagged by project and type

**Reports** — generate progress reports at four detail levels (summary / check-in / full / comprehensive) and export as Word (`.docx`), markdown, or a comprehensive Excel (`.xlsx`) workbook covering all projects, tasks, goals, and milestones, with optional AI-assisted generation

**1:1s** — track one-on-one meeting notes pulled from your Second Brain vault, with an in-app "how this works" guide and the ability to mark open action items done or remove them

**Settings** — personalize your name, team, org, and accent colour; optionally configure a Second Brain vault path (for 1:1 notes sync) and a OneNote export folder; manually check for app updates. The desktop app includes spellcheck with a right-click context menu for correction suggestions and "Add to Dictionary".

**Archive** — closed project snapshots with auto-generated closure reports

**Undo / Redo** — every save is snapshotted; up to 30 steps back

---

## Running from Source

Requires [Node.js](https://nodejs.org/) 24 or later.

```bash
git clone https://github.com/richardmyles/project-management.git
cd project-management
npm install
npm start          # opens in browser at http://localhost:3201
```

To run as a desktop app:
```bash
npm run electron
```

To build a Windows installer locally:
```bash
npm run dist
```

---

## Data Storage

All data is stored locally in the app's working directory:

```
data/
├── state.json          # Projects, tasks, journal
├── goals/               # Annual goal files ({year}_goals.json, incl. quarterly reviews)
├── reports/             # Generated reports (.md and .docx)
├── archive/             # Closed project snapshots
├── notes.json           # Standalone notes (metadata, incl. folderId)
├── folders.json         # Notes folder tree (id, name, parentId, order)
├── notes-html/          # Rich note content, one file per note
├── notes-exports/       # Generated note export .zip/.html/.md files
├── profile.json         # AI-generated profile
├── briefing/            # Daily AI briefing data
└── .history/            # Undo/redo snapshots
config.json              # Your name, team, org, accent colour
```

No data is sent anywhere unless you explicitly use the AI features, which call the configured API endpoint.

### Choosing where your data lives

On the first-run setup screen, below the usual name/team/org fields, there's a "Data Location" option:

- **Keep data on this computer** — the default, already selected. Data lives in `%AppData%\my-projects`, local to this machine only.
- **Store in a folder I choose…** — pick any folder, for example one inside your OneDrive - Eli Lilly and Company\Documents. Your data then carries over automatically the next time you set up My Projects on a different computer, without doing anything else.

You can change this later from **Settings → Data Location → Change…**. Your existing data is copied to the new folder (your old copy is left in place, untouched), then the app restarts to pick up the new location.

**Power users:** you can also set this via an environment variable instead — create a `.env` file at `%AppData%\my-projects\.env` containing `DATA_ROOT=C:\path\to\your\synced\folder`. This takes priority over the Settings choice.

---

## License

MIT
