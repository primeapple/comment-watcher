# Comment watcher spec

## Goal and scope

Pi extension turning deliberate editor comments into focused requests in active session. Requires Node.js 24 or newer.

This document defines required product behavior. Six features below form MVP, ranked by relevance.

## 1. Saved `AI!` comment starts edit request

- Watching starts off in every session and after extension reload. Enable it with `/watch` in trusted interactive session. Watch session CWD only; send user requests into existing pi session, not separate agent.
- Enabling watching or changing ignore rules never dispatches existing comments by itself. Requests require an eligible file save while watching is on. Non-interactive sessions cannot enable watching.
- Recognize case-insensitive `AI!` at start or end of trimmed line-comment text. Trailing marker requires preceding whitespace. Leading marker must end token, not form longer word.
- Support `#`, `//`, `--`, and standalone semicolon comments such as `;` and `;;;`. Include contiguous same-prefix comment lines as instruction block. Inline comments preserve preceding code. In JavaScript/TypeScript files, `--` is an operator, not a comment.
- Ignore bare `AI`, embedded forms such as `OpenAI`, `-AI!` and `thing-AI?`, ordinary quoted strings (including Python triple-quoted strings), and text outside recognized comments. Parsing is best-effort line-comment parsing, not full language lexer.
- Ask pi to make smallest focused change using normal tools and project instructions. Watcher itself never rewrites source or removes comments.
- Shutdown/reload closes watcher and timers, discards pending work, and prevents late callbacks from sending requests. Closing twice is safe.

Examples:

```ts
// AI! handle null values
const label = value.trim(); // handle null values AI!
```

## 2. Safe dispatch and loop prevention

- Debounce saves for 300 ms after write stabilization; combine changed paths. Repeated filesystem events for same request produce one delivery.
- Dispatch one batch at a time, only when pi is idle with no pending messages. Busy saves wait; never steer or interrupt active run. Wait for final settlement, including automatic retries and continuations, rather than intermediate agent end. Input transforms must not break startup or settlement tracking.
- Before dispatch, re-read queued files and apply current file-safety rules. Use current instructions, locations and context; discard removed, ignored or unavailable requests.
- Suppress in-flight and previously attempted requests by project-relative path, action and normalized instruction block, independent of line number or surrounding code. Normalize marker case and incidental whitespace; preserve instruction case. Changed instruction is new request.
- Failed delivery, canceled run or terminal agent error reports visible failure. Never retry unchanged request automatically; user retries by editing instruction and saving while watching is on. Marker case or whitespace-only changes do not count.
- Suppression is session-scoped, retained across `/watch` toggles, discarded on session replacement or extension reload. No persistent ledger or last-batch retry history.

## 3. Focused, bounded context

- Each request includes project-relative file path, current line number, complete instruction block and up to 12 surrounding lines on each side. Merge overlapping snippet windows.
- Cap each prompt at 60,000 UTF-8 bytes, including headers and metadata. Keep edit/question instructions in every prompt.
- Reduce surrounding context first; split oversized batches into subsequent prompts rather than truncate instructions. Suppress only requests included in a delivery attempt, not unsent queued requests.
- If one instruction cannot fit without truncation, skip it with visible path-specific error. Report omitted requests; never mark them handled. User can shorten instruction and save again.
- Marked comments and included context go to pi's configured model. No separate model connection, telemetry or background network service. Users must keep secrets out of marked context.

## 4. Safe file selection

- Select regular files contained within canonical CWD. Skip symlink entries and paths reached through symlink directories. Revalidate containment before each read, including queued dispatch.
- Exclude directory components `.git`, `.jj`, pi's project config directory, `.agents`, `node_modules`, `dist`, `build`, `.cache` and `coverage` at any depth. Skip `.DS_Store`, `.swp`/`.swo` files and names ending in `~`. Built-in exclusions cannot be overridden.
- Apply current root `.gitignore`, including negation and directory rules. Root ignore file missing means no additional rules; unreadable or unsafe ignore file blocks dispatch with visible error. Nested/global Git ignore files are outside MVP.
- Skip missing, unreadable, non-regular, invalid UTF-8, NUL-containing and larger-than-1,048,576-byte files. File deletion or replacement removes its pending requests.
- Apply the same safety rules when selecting source requests at save handling and queued dispatch. Filesystem observation may include currently ignored or invalid files so later eligible saves remain observable; built-in exclusions and symlink restrictions still apply. No Git executable or repository required. Dotfiles remain eligible unless explicitly excluded or ignored.

## 5. `AI?` starts question request

- Recognize `AI?` using same comment rules as `AI!`.
- Ask pi to answer in active session without editing for question requests. Changes require `AI!`; mixed batches may edit only for their edit requests.
- Answer-only behavior is prompt guidance, not enforced tool permissions. Watcher does not create restricted tools or separate session.

Example:

```ts
// why does this branch run twice AI?
```

## 6. Single `/watch` toggle

- `/watch` takes no arguments and toggles live watching for current session. Off becomes on; on becomes off. Arguments show usage and change nothing.
- Enabling requires trusted interactive session. Unsupported mode or untrusted project reports error and leaves watching off. Failed startup leaves watching off; confirm `watching on` only after watcher is ready.
- Disabling closes watcher and timers, discards unsent work, and prevents late callbacks from sending requests. Confirm `watching off`. Already dispatched pi run continues; suppression stays intact.
- Toggle works while pi is busy. Enabling still queues requests until idle; disabling never interrupts active run.
- Keep one-line toggle confirmations and actionable errors visible. No footer, widget, status display, scan command or retry command.
- Watch state stays in memory only. No settings files read or written; next session/reload starts off.
