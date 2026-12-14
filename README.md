# wiki-sidebar

A Claude Code mod for the LLM Wiki Obsidian vault. It opens a "To-do quests" pane beside the chat that reads `todo.md` from the vault and shows the open to-dos that link to Slack, Notion, a Claude artifact, Workday, Jira or the notes of the meeting where the action was agreed (Gmail / Meet link), with level, streak and badges. Each to-do opens its link, and ticking one rewrites `todo.md`.

## Use
- **Today** is one line, open by default, folded from its header. Meetings sit at their time and to-dos fill the gaps between them (two a gap, in-progress first). Earlier items (done, skipped, past and unmarked) fold above the pulsing **NOW** marker.
- One card is expanded, **NEXT**: the meeting that is live or starts within the hour, otherwise the first to-do. It holds the only primary button (Start then Done for a to-do; Prepare then Done, plus Join and Prep, for a meeting) and a ✕ skip. Everything else is a one-line row: time, kind, title (links out), **↑** makes it NEXT, ✕ skips it. Five rows show; "▸ N more later" unfolds the rest.
- Meetings come from Google Calendar (the claude.ai connector, read with `$.mcp.call`). Declined, all-day, out-of-office and focus blocks are left out.
- **Prepare** opens a new chat (Sonnet, vault folder, its own session, so this chat stays clean; if the app refuses, the prompt is copied to the clipboard). It asks Claude to retrieve the context (earlier notes in `raw/meetings`, wiki pages, links in the invite, Slack/Notion, `todo.md`) and write a prep note to `meeting-prep/YYYY-MM-DD-<slug>.md` in the vault. Once the note exists the card shows **Prep** (opens it in Obsidian). **Prep my day** does all the unprepared ones in one go.
- The pane opens when a session starts.
- `/wiki` reopens it and prints the to-do list.
- The NEXT to-do has a **Start** button: it opens the item in its own new chat (fresh session in the vault, Sonnet, whatever the kind: Slack, Notion, Jira, meeting, artifact, Workday) with "Start working on: <item> (<link>) · <source>" and the vault rule that anything outward-facing is a draft for review. This chat gets nothing. If the app refuses a new chat, the prompt is copied to paste in one. Done items have none.
- Asking in plain words also opens it: "open the wiki sidebar", "show the sidebar", "apri la sidebar".

## Install
`/plugin install wiki-sidebar --marketplace andreacavagna/wiki-sidebar`, then enable `wiki-sidebar@wiki-sidebar` in the vault's `.claude/settings.json`.
