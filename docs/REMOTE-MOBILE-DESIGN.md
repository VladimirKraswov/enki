# Remote mobile workspace

## Scope

One owner works in two or three recent chats on a phone. Success means switching
without losing the scoped draft and understanding whether the model or a tool is
working, without adding a permanent dashboard to the small screen. Keep Enki's
warm light/dark palette, existing DOM/CSS stack, no external assets or frameworks.

## Boundaries

- `remote-core.js`: shared browser state, safe DOM primitives and scoped identity.
- `remote-navigation.js`: recent-session ring, two modal drawers, touch gestures.
- `remote-activity.js`: pure read-only projection of live/durable work evidence.
- `remote-composer.js`: pure primary action and correction policy; no command dispatch.
- `remote-sync.js`: the existing sole synchronization scheduler.
- `remote.js`: command/forms integration and message rendering.
- `remote-mobile.css`: mobile layout and motion on the existing palette.

No component starts an agent loop, grants permission, or replays a command.

## Mobile contract

The one-line header has the menu, chat title and a bordered computer icon with a
status dot. The right drawer shows only current device name, connectivity and a
labelled device selector. The left drawer contains navigation and up to six
recent chats. Drawers use native modal focus/Escape and 44px controls.

Recent chats are device-scoped. Explicit selection changes recency; swipe does
not reorder the ring. Horizontal drag in the transcript moves it with the finger
and reveals the neighboring title and a noninteractive cached visual preview.
Release beyond 24% (capped at 100px) commits; otherwise it snaps back. Vertical
scroll, OS edge gestures, interactive controls, tool details, code and tables do
not initiate session switching. Cache is presentation-only, not live evidence.
Motion is 200ms and disabled for reduced-motion. Selection always goes through
the existing scoped session/watch path; drafts and attachments stay in scope.

The bottom work strip names model activity or a running command and its short
description. Details remain in expandable tool cards. Runtime supplies bounded
complete arguments, partial output and times, never partial model arguments or
thinking text. Durable entry revision invalidates Remote's history cache before
a whole turn settles, so intermediate messages appear during work. An older
Runtime falls back honestly to tool names until updated.

The composer has a single primary button: idle sends, a running chat with an empty
trimmed draft stops, and text or attachments turn it into queue submission.
Clearing both restores stop. Correction is a contextual text button only with a
draft and current `canSteer` evidence, matching desktop semantics. Dictation and
file preparation block submission. Pointer-down action identity and the live turn
are checked again before dispatch; a changed action/turn preserves the draft and
requires a deliberate new click. No rendering path emits a command.

## Acceptance

Isolated Chromium: both drawer edges/focus, 320–1920px, native touch drag/reverse/
cancel/vertical intent, preserved draft, live command input/output and no duplicate
calls. Runtime: bounded preview, no thinking leak, history revision refresh.
Physical Android/iOS touch behavior still needs owner acceptance; Chromium is not
a substitute for that OS check.
