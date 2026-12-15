# status-band

A Claude Code mod that draws a two-line status band above the prompt in the
**Claude desktop app (Code tab)**. It mirrors a terminal status line for the desktop,
where a `statusLine` command doesn't show.

```
user@host:~/projects/my-app                     ctx:9% 5h:10% 2h49m (♥ 33%) / 7d:73% 1d3h (♥ 11%)
(main*) [Opus 5.5/Medium]
```

- **Line 1, left:** `user@host:` and the git repo root (with `~` for `$HOME`, or `%USERPROFILE%` on Windows).
  Outside a git repo it shows the session's project root.
- **Line 1, right:** context window used, then the 5-hour and 7-day quotas.
- **Line 2:** git branch (`*` when the tree is dirty), then model and effort level.

### Quota colours

Each quota shows `used% time-left (health)`. Health compares usage with the
expected pace: how much of the quota you'd have used by now at an even pace
through the window. It is the expected % minus the used %, both rounded first,
the same figure the rainusage meters show.

- **Green `♥ N%`:** N points under the expected pace (`♥ On Pace` when equal).
- **Red `-N%`:** N points ahead of the expected pace.
- With no reset time from the API, the colour is based on what's left:
  green above 50%, yellow from 25–50%, red below 25%.

### Where it draws

Only on the `desktop` surface. In the terminal CLI, VS Code and mobile the hook
passes through, so the existing status line is the only thing there. The band
also steps aside while a survey holds that slot.

### Usage files (optional)

Off by default. Turn on **Log usage** (`logUsage`) and, after each turn, the
band writes one JSON file with the session's usage to a spool folder. While a
turn runs it also writes one every 2 minutes, even in the middle of a long
response or tool run, so readers aren't left with the previous turn's numbers:

```
~/.claude/usage-spool/
```

That is `$CLAUDE_CONFIG_DIR/usage-spool` when `CLAUDE_CONFIG_DIR` is set, and
`%USERPROFILE%\.claude\usage-spool` on Windows. **Usage spool folder**
(`logDir`) sets another folder; a leading `~/` is expanded.

**Usage files to keep** (`keepFiles`, default 25) is how many of the band's
files are kept for each session. After each write, that session's older files
beyond that number are deleted, so a busy session never pushes out another
session's files. Any of the band's files more than 24 hours old, by the time in
its name, are also deleted, so files of sessions that have ended age out.
Files in the folder from other writers are never touched.

Set the options when installing, in the config menu, or for a folder loaded
with `CLAUDE_CODE_PLUGIN_DIRS`, in `~/.claude/settings.json`:

```json
{
  "pluginConfigs": {
    "status-band": { "options": { "logUsage": true, "keepFiles": 25 } }
  }
}
```

#### File names

```
<UTC time>-status-band-<session id>-<turn id>.json
<UTC time>-status-band-<session id>-<turn id>-s<step>.json   (during a turn)
20260101T120000000Z-status-band-11111111-2222-3333-4444-555555555555-66666666-7777-8888-9999-000000000000.json
```

The time is `yyyymmddTHHMMSSmmmZ`, so names sort by time. Session, turn id and
step make each name unique, even for sessions writing in the same millisecond.
Name parts hold only letters, digits, `-` and `_`.

Each file is written once and never changed. It is first written as
`<name>.json.tmp` and then renamed to `<name>.json`, so a `.json` file is
always complete. A `.tmp` file of the band's that is more than 60 seconds old
is left from an interrupted write and is deleted.

No file is written for a turn whose response carried no rate limits.
Subagent turns are not written.

#### File format

One JSON object followed by a newline. Optional fields are omitted, not
`null`.

| Field | Type | Meaning |
| --- | --- | --- |
| `tool` | string | Always `claude` |
| `account` | string | Name of the config folder, e.g. `.claude` |
| `source` | string | Always `status-band` |
| `version` | string, optional | Version of the mod that wrote the file, from its `plugin.json`, e.g. `0.3.4`; absent if the manifest could not be read |
| `host` | string | What the session runs on: `windows` (the config folder is a Windows path), `wsl` (`WSL_DISTRO_NAME` or `WSL_INTEROP` is set), else from `uname -s`: `macos`, `linux`, or `unix` when it reports neither |
| `session` | string | Session id |
| `turnId` | string | Turn id |
| `time` | string, ISO 8601 UTC | When the turn completed |
| `observedAt` | string, ISO 8601 UTC | When the main thread's last API response arrived, the reading `rateLimits` comes from; `time` when the band has seen none since it loaded |
| `rateLimits` | array | One entry per window; never empty |
| `rateLimits[].kind` | string | `five_hour`, `seven_day`, or a gateway's `spend_limit`; other kinds may appear |
| `rateLimits[].percentUsed` | number, optional | Used, 0–100 with at most one decimal; past 100 on an exceeded spend limit. Absent when `missing` |
| `rateLimits[].resetsAt` | string, ISO 8601, optional | When the window resets |
| `rateLimits[].missing` | `true`, optional | `five_hour` or `seven_day` was not in the response; the entry has only `kind` and `missing` |
| `contextPercent` | number | Context window used, 0–100 |
| `costUsd` | number, optional | The session's cost so far as `/cost` totals it (an estimate); absent where the host keeps no cost ledger |
| `model` | string | Model id, e.g. `claude-opus-5-5` |
| `effort` | string, optional | Effort level |
| `project` | string | Working directory |
| `branch` | string, optional | Git branch; absent outside a repository |
| `reason` | string | How the turn ended, e.g. `answer`; `step` for a file written during a turn |
| `durationMs` | number, optional | The turn's duration; absent during a turn |
| `tokens` | object, optional | The turn's token counts as the engine reports them; absent during a turn |

## Requirements

- Claude Code with mod (hooks module) support. Built and validated on 2.1.293.
- `git` on the `PATH` of the machine Claude Code runs on, and `hostname` on
  macOS/Linux (on Windows the host comes from `COMPUTERNAME`).
- Quotas appear only for accounts whose usage reports `five_hour` / `seven_day`
  rate limits.

## Install

At the prompt of a terminal Claude Code session:

```
/plugin install status-band --marketplace kanine/claude-status-band
```

Answer `y` to add the marketplace, then pick a scope (user scope loads it in
every session, including the desktop app's local sessions).

From a shell:

```bash
claude plugin install status-band --marketplace kanine/claude-status-band
```

In the desktop app, where `/plugin` does not run: click **+** next to the prompt
box, then **Plugins**, **Add marketplace** with `kanine/claude-status-band`,
then **Add plugin**.

### From a local folder

Alternatively, clone this repository somewhere stable and load it from there.

#### Every session, from the folder

Add to the `env` block of `~/.claude/settings.json` (user settings; project
settings are ignored for this):

```json
{
  "env": {
    "CLAUDE_CODE_PLUGIN_DIRS": "/absolute/path/to/status-band"
  }
}
```

- `CLAUDE_CODE_PLUGIN_DIRS` loads the mod in every session, desktop and CLI.
  Separate several folders with `:` (`;` on Windows).

#### Windows

User settings live at `%USERPROFILE%\.claude\settings.json`. Use a full Windows
path, escaping backslashes in JSON (or use forward slashes), and `;` between
folders:

```json
{
  "env": {
    "CLAUDE_CODE_PLUGIN_DIRS": "C:\\Users\\you\\claude-status-band;D:\\other-mod"
  }
}
```

On Windows the band uses `USERNAME` for the user, `COMPUTERNAME` for the host
and `USERPROFILE` for `~`, and shows paths with forward slashes.

Start a new session after changing settings.

#### Live reload (development only)

`CLAUDE_CODE_PLUGIN_DIR_WATCH=1` makes desktop sessions reload the mod when its
files are saved. Without it, a desktop session keeps the code it started with
until you open a new session. It is only useful while actively editing the mod,
so it is **off by default** and not part of the recommended setup.

**Ask the user before adding it.** Don't enable it on your own, and don't assume
a previous choice still applies: confirm whether they want live reload now
(typically only while developing), and remove it again when they're done. To
enable it, add it next to `CLAUDE_CODE_PLUGIN_DIRS` in the same `env` block:

```json
"CLAUDE_CODE_PLUGIN_DIR_WATCH": "1"
```

#### One terminal session

```bash
claude --plugin-dir /absolute/path/to/status-band
```

The band is desktop-only, so this draws nothing in the terminal. It's only
useful for checking that the module loads.

## Developing

- Edit `hooks/register.tsx`. With the watch flag set (dev-only; see "Live
  reload" above, and confirm with the user first), saves reload the module in
  open desktop sessions; without it, open a new session to pick up changes.
  Values in `$.state` survive a reload; module variables start over.
- Validate after each change. Where `claude` is not on the `PATH` (e.g. a
  desktop-app-only install), the app's bundled CLI works too
  (`~/.claude/remote/ccd-cli/<version>`):

  ```bash
  claude plugin validate /absolute/path/to/status-band
  ```

- Don't also load it through hot reloading (`~/.claude/dev-mods/<session>/`)
  when `CLAUDE_CODE_PLUGIN_DIRS` already names it. The mod then loads twice,
  and the stale copy can be the one that draws.
- On desktop, put inline pieces inside one `<Text>`. Sibling `<Text>` elements
  directly in a `<Box>` lay out as separate columns there, not as one line.
- Use `$.session.root()`, not `$.session.cwd()`, for the path. The cwd follows
  any shell `cd` during the session.

## Files

| Path | Purpose |
| --- | --- |
| `.claude-plugin/plugin.json` | Manifest: name, version, path to the state contract, the usage-file options |
| `.claude-plugin/marketplace.json` | Makes this repository a marketplace for `/plugin install` |
| `hooks/hooks.json` | Names the hooks module |
| `hooks/register.tsx` | The hooks: refresh on session start, each turn and every 60s; draw `AbovePrompt`; write the optional usage files |
| `tests/usage-files.test.ts` | Tests for the usage files, run with `claude plugin test .` |
| `types/index.d.ts` | Contract for the `status-band.info` value kept in `$.state` |
| `tsconfig.json` | Type-checking; extends the generated `.claude-plugin/types/tsconfig.json` |

`.claude-plugin/types/` is generated by Claude Code on each load and is
gitignored.
