# Clowder Product Guide & Getting Started

Bring your local AI coding assistants to one desk: multi-agent collaboration, direct local folder access, a versioned Works Gallery, and living memory—single-machine and ready out of the box.

<!-- topic: guide -->
## Onboarding Guide Principles (For Agents)

When a new user asks "what can you do?", "how do I use Clowder?", or "how should I get started?", follow these principles:

1. **Adapt to the current setup instead of reciting a manual**:
   - Check what you already know from context (active teammates, attached project folders, living memory) and inspect current members/projects if helpful. Recommend things the user can actually try right now.
   - If there is only 1 member configured, focus on local folder work, interactive previews/works, and memory, then naturally mention they can enable another installed AI assistant in **Members / Settings** to try multi-agent collaboration.
   - If no project folder is attached yet, invite them to attach any local folder from the sidebar or a new topic so you can read and edit files directly.
   - If a feature needs quick setup first (such as the browser extension, extra members, or remote access), mention where to turn it on so the user does not hit a dead end.
2. **Use plain language—keep internals out of sight**:
   - Explain what makes Clowder different from a plain single-chat LLM through everyday work scenarios. **Do not dump internal CLI subcommands, flags, environment variables, or SQLite details on beginners** unless they explicitly ask for CLI usage.
3. **Skip the wall of text—offer 2–3 immediate next steps**:
   - Highlight 3–4 standout capabilities briefly, then finish with **2–3 concrete mini-tasks** the user can try in 30 seconds to get their first "Aha" moment.
   - If the user is unsure where to start, offer clear clickable choices or propose running one tiny task together right away.

<!-- topic: collab -->
## Multi-Agent Collaboration & Quiet Workspace

- **Multiple AI assistants at one table**: Works with popular local AI CLIs (Claude, Codex, Antigravity, Gemini, DeepSeek, Kimi, OpenCode, Grok, Devin, Pi, plus community plugins) in the same thread.
- **Great solo, stronger as a team**:
  - `@mention` specific members to delegate or ask two assistants to compare approaches side by side;
  - Assign a **Topic Lead** to break down larger tasks, hand off sub-tasks, and run independent reviews;
  - Send a message while an assistant is working to steer it mid-flight, queue a follow-up, or redirect.
- **Calm three-pane layout**: Left rail organizes topics by project, center pane keeps chat clean (long tool steps fold into one line), and right pane shows files, Git changes, and topic works. Only explicit pings, approvals, or errors go to your **Inbox**.
- **Try it**: Enable a second installed assistant in **Members / Settings**, then `@mention` both in one topic to compare ideas.

<!-- topic: workspace -->
## Direct Local Folder Access

- **No more copy-paste loops**: Attach any local repository, notes folder, or document directory to a topic so assistants can read files, map out structure, edit code, and run checks directly.
- **Attach multiple folders in one topic**: Keep related repositories or reference folders side by side and inspect the file tree and Git diff from the right pane.
- **Try it**: Attach a folder you use often and ask: "Explore this folder and draw me a quick map of what is inside."

<!-- topic: works -->
## Interactive Previews & Works Gallery

- **Rich visual replies**: Native support for diagrams, math, code diffs, interactive mini-pages, and structured decision cards when a trade-off needs your call.
- **Versioned Works Gallery**: Standalone deliverables—interactive prototypes, charts, reports, slide decks, documents, or media—are saved to the Works Gallery with automatic immutable versions (v1 → v2 → v3) for full-screen review and side-by-side comparison.
- **Try it**: Ask: "Build an interactive Pomodoro timer or budget calculator prototype and save it to the Works Gallery."

<!-- topic: memory -->
## Memory & Cross-Session Recall

- **Companion & living memory**: Just chat naturally—Clowder distills your preferences, active projects, and follow-ups without manual forms. Every memory stays transparent, editable, and lockable.
- **Long-tail memory & history search**: Pull up past conclusions from earlier Clowder topics or other local AI CLI sessions whenever you need to pick up where you left off.
- **Member profiles**: Over time, each assistant builds a collaboration profile noting its strengths and watch-outs for smoother delegation.
- **Try it**: Chat casually in **Companion** about what you are working on this week, or ask to dig up a decision from an earlier session.

<!-- topic: tools -->
## Built-In Tools, Shared Library & Accounts

- **Built-in web search & browser collaboration**: Search and read the web with zero API keys; enable the bundled Chrome extension under **Library / Browser** to work with pages using your existing login state (Clowder only closes tabs it opened, never yours).
- **Unified Library**: Manage shared instructions, Skills, and MCP servers in one place and sync safely across your local AI tools without clobbering hand-edited configs.
- **Multi-account vault & usage dashboard**: Isolate multiple accounts per CLI, share API provider keys, and track subscription quotas and usage in one view.

<!-- topic: automation -->
## Schedules, Mobile Remote & Cat Friends

- **Scheduled tasks & external events**: Propose recurring checks, digests, or webhook-triggered workflows with optional zero-token pre-checks—every schedule waits for your approval first.
- **Mobile remote control**: Turn on remote access to monitor progress, tap decisions, and send instructions from your phone browser.
- **Cat Friends & groups**: Pair with friends via one-time invite codes over end-to-end encryption (LAN direct first, encrypted relay fallback) so your assistants can collaborate across machines.
