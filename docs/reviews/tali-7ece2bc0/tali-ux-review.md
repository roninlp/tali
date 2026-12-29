# Tali product review · 7ece2bc0

**Today should answer “What needs me now?” and let me record something without leaving. Notes should let me trust, find and use what I wrote.** Keep the warm surfaces, Persian typography, Jalali dates, keyboard entry and local writes. Change the information order first. A palette change would leave the problems intact.

[Interactive RTL study](concept.html) · [Local persistence and accessibility checks](evidence.md) · [Architecture and scale](README.md)

## 1. Open a busy day · blocking on small screens

[390 px](tali-ux-evidence/39-test.png) · [320 px](tali-ux-evidence/42-tiny.png) · [tablet](tali-ux-evidence/43-tablet.png) · [desktop](tali-ux-evidence/02-desktop.png) · [empty day](tali-ux-evidence/07-blank.png)

The busy fixture has five tasks including one overdue, one event, two habits, a pin, two lists and a birthday. At a 390 × 844 Chromium window the document grows to **568 CSS pixels wide**. The submit button starts at x = −164, Note at −159. The top bar and Next actions also extend off the left edge. Removing only the five summary chips in a [diagnostic control](tali-ux-evidence/09-control.png) brings the document back to 375 px of usable width. The empty state masks this. See [measurements](tali-ux-evidence/39-test.txt) and [control](tali-ux-evidence/09-control.txt). Rows record element, name, x, y, width, height.

The task section starts at y = 624. A 23:25 phone call is highlighted as next and repeated in Tasks while a **22:30 dentist appointment** appears at y = 1,061. The selector checks only time of day on timed tasks, including potentially overdue ones. On desktop the appointment is still below the first 900 px. The lists and distant birthday have priority over it. The five summary links repeat counts and can even point to a missing Habits section when viewing another day. See `apps/web/src/app/pages/today.ts` lines 2509, 2771, 3296, 4021, 4190, 4266, 5210–5352 and `apps/web/src/page/today-model.ts` lines 422–432.

[320 px measurements](tali-ux-evidence/42-tiny.txt) · [Wide layout](tali-ux-evidence/02-wide.png) · [Quick note](tali-ux-evidence/11-note.png) · [Editor measurements](tali-ux-evidence/05-editor.txt)

**Proposed reading order, RTL on both sizes**

1. One line for امروز, local date and a disclosure to switch dates. The date disclosure owns the week strip, week controls and return to today. Drop greeting, live clock, percent bar, summary chips and permanent side rail. Keep sync detail in the shell. Preserve visible failures.
2. One compact capture line. Use its own slot for the current type, a real text field and a submit action. Reveal further options only on demand. On desktop keep the working column readable instead of stretching it across the vacated rail.
3. One agenda. Show the current event or next dated commitment first, followed by remaining timed events and tasks in absolute local-day order. Show each once. Group simultaneous entries and retain a short all-day row. Link to the exact event. One compact overdue disclosure with oldest age comes before today's untimed open tasks. Keep completion, eight-second undo and rescheduling in context. Collapse completed work. Do not silently hide urgent items to hit a row limit.
4. Only due, unchecked habits under a small disclosure. One tap to log, explicit partial/missed choices and undo. Respect weekday schedules, start date, weekly quota and local date. Move streaks, history and creation to Habits. Never project today’s check-ins onto another date. An empty day needs one quiet confirmation and the same capture line. The existing empty-state “one reminder” links to a response inbox with no create action.
5. Keep general pinned notes in Notes, list totals in Lists and distant occasions in Calendar. Surface a date-specific occasion or actionable reminder only with the right date, destination and action. Current Today assigns reminders a count of zero. Don't imply coverage until connected.

## 2. Add things repeatedly · wrong choices get the space

[Habit setup](tali-ux-evidence/12-habit.png) · [body-only note](tali-ux-evidence/29-entry.png) · [list entry](tali-ux-evidence/14-list.png) · [expense form](tali-ux-evidence/16-transaction.png)

Task, Habit, Event, Occasion and Note all get permanent tabs. Creating a habit gets frequency and reminder controls, plus a second empty-state shortcut. Groceries and purchases require navigation. The floating plus only scrolls and focuses the same input. A user typing only into the optional note body cannot submit, although Notes already accepts body-only input. See `today.ts` lines 1122, 2880, 3235, 4800–4855 and `notes.ts` lines 1074–1098.

**Suggested defaults to validate with households** — one visible task field labelled «چه کاری؟» with a type button. On focus expose four stable choices. A person should be able to tap a type, enter data and submit without a route change. Keep the type during a burst, reset to Task on a fresh visit, and preserve a separate draft per type. Avoid surprise inference and automatic switching.

| Type | Shortest useful path | Conditions |
|---|---|---|
| کار · task | Type «تماس با تعمیرکار» and Enter. Today by default. | Show effective date and shared audience. Tomorrow, no date, time and private choice on demand. Reset unusual dates after submission unless explicitly locked. |
| خرید · list item | Pick a list once, type «شیر», Enter, «نان», Enter. | Show list name and audience throughout. Remember last valid list per user and household. Ask if missing. Allow inline first list, preserve input if destination is removed. Reuse existing list order and visibility logic. |
| هزینه · expense | Numeric keyboard, «۱۲۵٬۰۰۰» تومان, tap an explicit recent expense category and Save. | Show household audience and actual date. Card and memo under Details. No implicit category, no future or closed-month entries. Offer inline first category. Avoid duplicate charges on double tap or reconnect. |
| یادداشت · note | Start with the thought. One multiline input, explicit Save or Ctrl/⌘+Enter. | Private by default. Use first nonempty line as the display title. Keep line breaks and show Open after local save. Never require a separate title. |

Keep events and one-off reminders in a secondary action with a minimal time picker if frequent enough. Keep habit creation, anniversaries, budget configuration and recurring rules in their destinations. Keep the online text parser explicitly opt-in for multi-item input. Never require a network round trip to capture a simple item.

On scroll, replace the offscreen field with **one** reachable trigger that opens the same draft above the keyboard and restores the reading position on dismissal. Do not render a second plus beside a visible input. Undo must coexist with entry. At 1440 × 750, pressing C after scrolling focused an invisible input at y = −347 [below-the-fold view](tali-ux-evidence/41-shortcut.png). Reveal the field before focusing, avoid shortcuts during composition, and offer a visible equivalent for Persian keyboard layouts.

Keep the editable field alive while the local save runs, retain newer text, announce success and destination, and keep failed drafts in place. Tasks and List already protect edits made during a write. Reuse their behavior. A created item may be queued locally before it reaches the other device. Offer Open/Edit and safe Undo where supported.

## 3. Edit and leave a note · fix trust first

[Editor on phone](tali-ux-evidence/05-editor.png) · [desktop](tali-ux-evidence/28-editor-desktop.png) · [probe trace](tali-ux-evidence/notes-probes.txt)

**P0 — navigation can lose changes.** The fixture probe edited an existing note and followed the editor's Notes link, counting calls at the local write interface. Staying gave two calls for body and one for title. Leaving after 40 ms produced **zero** for either. At 260 ms only the body draft was attempted, still zero for title. These are dispatch counts with fake persistence. The 120 ms draft excludes title, the full save waits 700 ms and hide handlers miss route changes. Persist both fields through a writer that survives route disposal. Flush on internal navigation and handle failures with Keep editing, Copy and Retry. Don't block navigation on a network acknowledgement. Cover back, swiping, tab switching and offline reopen. See `notes.ts` lines 1637–1756, 2118–2178, 2438–2482 and `lib/note-draft.ts`.

**P0 — a remote rename can be silently reversed.** A simulated version-2 rename arrived while the editor was clean. After editing only the body, the outgoing local patch contained the old title plus new text. The [editor said saved](tali-ux-evidence/44-remote.png). Refresh clean fields independently, track which fields changed, and save only changed fields. When both sides changed the same content, retain both versions with compare and keep-copy actions. A warning followed by automatic replacement is insufficient. See `notes.ts` lines 1998–2041 and `lib/note-writes.ts` lines 95–123.

**P1 — the status overpromises.** A [pending task](tali-ux-evidence/30-pending.png) alone marks a clean note as awaiting sync. A [forced local save failure](tali-ux-evidence/31-failure.png) promises retry, but the failed-save handler records an error without scheduling one. Use the note's own pending key. Distinguish saving, saved locally, synchronized, local failure and server rejection. Provide a real retry for local failures. See `notes.ts` lines 573, 1925, 2172 and 2492.

## 4. Find, read and reuse a note · too much administration, too little writing support

[Phone library](tali-ux-evidence/04-notes.png) · [desktop library](tali-ux-evidence/06-notes-wide.png) · [trash](tali-ux-evidence/26-restore.png)

At 390 × 844 the first pinned card starts around y = 380. Two full cards fit before the bottom bar. Every card offers Pin, Archive, Delete. Only the title opens it. On desktop one pin leaves half a row blank. Search ignores selected tags in server and local results, although the filter stays on screen. The tag picker disappears for an empty vocabulary, with no inline path to create the first tag. In the editor, the sharing action starts at y = 856, below a fixed 14-row field. The reader sees raw Markdown syntax and checklist markers. See `notes.ts` lines 736–824, 1222–1304 and 2590–2725, `app/ui/field.ts` line 130, and `lib/note-body.ts` lines 10–26.

**Library.** Put New and Search first, with compact active filters. Show pins once, then recent notes as entire tappable rows with title, two clean preview lines, changed time and a clear audience. Pin stays reachable. Move archive and Trash into a labelled menu. Preserve search, tag filters, scroll position and selection after opening and returning. Apply tags to local and server search before limiting results. Merge unsynced local matches. Label archived hits and provide an empty-filter reset. Offer inline tag creation with an explanation that tag names are shared with the household.

**Editor.** Open directly into writing for a new note, with a quiet optional title and a growing body. On existing notes, offer a reading view and one action to edit. Keep a slim header showing Back, actual audience, save status, Pin and More. Give the body the rest of the screen. On desktop use a right-hand results list and reading pane where space allows, with stable detail links and keyboard navigation. Keep phone screens single-pane. Preserve cursor, scroll and selection across mode changes. Start with headings, emphasis, links, lists and interactive checkboxes through a small contextual toolbar. Render a safe Markdown subset and preserve source text, paragraph direction, Persian half-spaces, Latin identifiers and undo history. Allow selected lines to become tasks or list items through the same composer, with confirmation and an explicit destination. Do not silently publish a private note to a shared list.

The existing structured document is currently flattened to text for editing, then recreated as paragraphs. Shipping a rich editor now could erase formatting on another device. First support lossless read/edit round trips, search, backup, restore and compatibility with older writers. Test long Persian notes. Defer nested notebooks, embeds and live co-editing until basic writing is reliable.

## 5. Other journeys

| Step and evidence | Assessment and action |
|---|---|
| 5a. [Sign in](tali-ux-evidence/23-signin.png), [register](tali-ux-evidence/24-register.png), [create or join](tali-ux-evidence/25-household.png) | Clear, cohesive, low friction visually. Preserve the two paths and invite handoff. Test paste, long RTL names, expiry and recovery with a soft keyboard. |
| 5b. [Tasks](tali-ux-evidence/17-tasks.png), [lists](tali-ux-evidence/13-lists.png), [list detail](tali-ux-evidence/14-list.png) | Compact entry already works as a pattern. Align date shortcuts and audience disclosure. Move repeated destructive list controls into More and make adding to an existing list the first action. |
| 5c. [Budget](tali-ux-evidence/15-budget.png), [transaction](tali-ux-evidence/16-transaction.png) | First-use dead end. Zero totals and Close Month precede setup. With no categories the dialog still asks for an amount before explaining the prerequisite at the bottom. Offer category creation before submit and retain the draft. Reserve settlement controls for the monthly review. |
| 5d. [Calendar](tali-ux-evidence/19-calendar.png), [habits](tali-ux-evidence/18-habits.png) | The phone week starts with tall empty days and repeated task inputs, even when today is later. Land on the selected day with one add action. Keep habit analytics here. Replace the surprising Done → Partial → Missed tap cycle with Done/Undo and explicit exceptions. |
| 5e. [Capture](tali-ux-evidence/20-capture.png), [reminders](tali-ux-evidence/27-reminders.png) | Injected read failures expose confusing copy. A history error references saved input even when empty. Failed inbox load says an answer failed before any response. Name the operation, preserve usable content and offer a targeted retry. Label Capture by its job, e.g. «ثبت چند مورد از متن». |
| 5f. [Settings](tali-ux-evidence/21-settings.png), [push health](tali-ux-evidence/22-push.png) | Preserve section jumps. Put read errors next to the affected preferences and show what still works locally. Give one action for the first notification blocker and hide VAPID, environment and documentation details under Diagnostics. |

## Delivery and release checks

1. **Protect user work.** Fix the note loss, remote title reversal, incorrect save indicators, overflow and offscreen focus. Test edits at 0, 40, 260 and 800 ms before route changes with a real local store, including reconnect, two-device edits and quota failure.
2. **Reduce Today.** Replace repeated totals, the duplicated Next card and permanent setup with the day agenda and shared capture. Reuse typed local writes and validation from the destinations. Keep separate per-kind drafts behind a shared entry module, with lazy detail forms. Avoid importing Budget's whole screen into Today. Compare a busy day before and after at 320, 390, 430, 768 and 1440 px, keyboard open, large type and both themes. Require zero page-width overflow, visible submit and focus, and the next commitment plus two actionable rows in the first 390 × 844 viewport where data permits.
3. **Prove repeat entry.** Add three groceries, one expense, two tasks and a multiline thought without leaving Today. Each must land once in the intended destination with the right date and audience. Test typing during a delayed write, double tap, deleted list, closed month, permission loss and offline recovery. No sensitive text or amounts in analytics. Review household usage before deciding whether event or reminder earns a permanent slot.
4. **Build Notes depth.** Test combined tag/search across pending, synced, archived and trashed notes. Preserve content through type, format, toggle checklist, navigate back, reopen on a second device and restore from backup. Exercise RTL selection, mixed-script URLs, 200% zoom, keyboard-only navigation, screen reader announcements and 44 px preferred hit areas for main touch actions. The current route gate in `packages/e2e/tests/06-a11y.spec.ts` omits Budget, detail pages, trash, push health and expanded forms.

**Scope and limits.** Inspected the production page source and freshly captured local Chromium fixtures for all 18 named guest and signed-in page states above. The harness used copied application sources, actual styles and UI logic, test data, fake session, push, mirror, note loader and network responses. Visual references are current-state screenshots except the explicitly labelled chip-removal control. Navigation probes used BrowserRouter in an isolated intercepted document. A narrow desktop window and emulation cannot establish physical keyboard or device behavior. No production account, real sync, delivery, usability timing, assistive-technology or accessibility conformance claims. Frequent-entry priorities are product hypotheses based on the request. No application code was changed.
