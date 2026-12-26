# playwright-recon

> A [Claude Code](https://claude.ai/claude-code) skill that captures hard-earned lessons from maintaining a 400+ test Playwright/TypeScript E2E suite against a production SPA.

## Why this exists

Over 15 rounds of fix-and-rerun on a live product, one pattern kept coming back: **I was guessing at the DOM instead of looking at it**. Tests failed, I wrote fixes based on the error log, tests failed differently, I wrote more fixes. Eventually it clicked — a 5-minute live probe with Playwright MCP consistently beat 30 minutes of blind debugging.

Along the way, a handful of non-obvious traps cost at least a round each:

- **`click({ force: true })` silently succeeds when an overlay intercepts.** The pointer event hits the cover, your target's React `onClick` never fires, but Playwright reports success. For 3 rounds I thought my `safeClick` helper worked.
- **Radix Select triggers listen to `pointerdown`, not `click`.** `dispatchEvent('click')` is a no-op on them.
- **SPA money inputs silently clamp above-balance values to 0.** Validation UI never fires because the input looks empty.
- **Sticky headers at the same Y as an overlay's input silently intercept the pointer**, even though Playwright says the input is visible.
- **Onboarding tours fire on every fresh test context** because `storageState` saves cookies but not `localStorage`.

Each of these took hours to find in the moment and 30 seconds to fix once I'd seen it. This skill packages them so you don't have to repeat the trip.

The single rule it enforces: **recon live before writing, not after**. Assumptions about DOM structure, click handlers, event listeners, and visibility are wrong roughly half the time.

## What's inside

```
playwright-recon/
├── SKILL.md                          ← loaded when the skill triggers
├── references/
│   ├── click-escalation.md           ← why force:true is a trap; Radix vs Vaul event listeners
│   ├── selector-strategies.md        ← 7-layer stability stack
│   ├── spa-gotchas.md                ← 12 SPA footguns with fixes
│   ├── recon-workflow.md             ← step-by-step live DOM investigation
│   └── pom-patterns.md               ← patterns that survived 400+ tests
├── examples/
│   ├── safeClick.ts                  ← drop-in click escalator
│   ├── pom-template.ts               ← POM boilerplate with overlay dismissal
│   └── install-order-guard.ts        ← network-layer safety net for real-money flows
├── LICENSE
├── CONTRIBUTING.md
└── README.md
```

## When the skill triggers

Claude Code loads this skill automatically when a prompt matches patterns like:

- "write a Playwright test"
- "fix flaky E2E"
- "why does my click time out"
- "test against a real SPA"
- "recon the DOM"
- Working inside a repo with `tests/*.spec.ts` or `playwright.config.ts`

You can also invoke it explicitly via the Skill tool.

## Installation

### As a user-wide skill

```bash
git clone https://github.com/Salza0220/playwright-recon.git ~/.claude/skills/playwright-recon
```

That's it. Next time Claude Code starts, it'll see the skill in `~/.claude/skills/` and trigger on matching prompts.

### As a project-scoped skill

Clone into `.claude/skills/` at the repo root instead. The skill then only fires when you're working in that project.

```bash
mkdir -p .claude/skills
git clone https://github.com/Salza0220/playwright-recon.git .claude/skills/playwright-recon
```

### Verify installation

Start Claude Code in the target directory and ask: "which skills are available?" The skill should appear in the list. Or trigger it directly with a prompt like "I need to write a Playwright test — what should I know first?".

## Highlights

### The `force: true` trap

Every item in `click-escalation.md` comes from a real failure, but this one is the most costly:

```
                                   ┌─────────────────────────────┐
                                   │   Your Target (Button)      │
                                   └─────────────────────────────┘
                                                 ▲
                                                 │ onClick listener
                                                 │
     ┌─────────────────────────────┐             │
     │   Overlay / Tour Backdrop   │─────────────┼── intercepts pointer
     └─────────────────────────────┘             │

  Playwright calls...

  .click()                     → ❌ actionability fails → times out (loud)
  .click({ force: true })      → ⚠️  bypasses check → event hits OVERLAY
                                   → Playwright: "success" ✅
                                   → Your handler: NEVER FIRED ❌ (silent)
  .dispatchEvent('click')      → ✅ event fires ON target directly
                                   → hit-testing skipped
                                   → handler runs
```

```ts
// BAD — silently no-ops when an overlay intercepts.
await target.click({ force: true });

// GOOD — if normal click fails, fire the event directly on the target node.
import { safeClick } from './examples/safeClick';
await safeClick(target);
```

The skill's `safeClick` helper does `click → dispatchEvent(pointerdown → mousedown → mouseup → click)` — covering Radix Select triggers (which listen for `pointerdown`), Vaul drawers (which listen for `click`), and overlay-intercepted native buttons, all in one shot.

### Radix Select vs Vaul Drawer

Both common in Next.js apps, but respond to different events:

| Component | Listens for | `dispatchEvent('click')` works? |
|---|---|---|
| Vaul drawer trigger | `click` | ✅ |
| Radix Select trigger | `pointerdown` | ❌ |
| Radix Dialog trigger | `click` | ✅ |
| Radix Tabs trigger | `click` | ✅ |

`safeClick` fires the full `pointerdown → mousedown → mouseup → click` sequence to cover both.

### Onboarding tours on fresh contexts

SPAs ship first-visit tooltip tours (Driver.js, Shepherd.js, custom). The tour's backdrop intercepts pointer events on the entire page. Playwright's `storageState` saves cookies but NOT `localStorage`, so every fresh test context sees the tour again.

The `pom-patterns.md` reference documents a three-step dismiss chain: proactive `localStorage` flag write → close-button click → Escape key fallback.

### Silent input clamping

Numeric inputs often silently reset above-balance values to 0. A one-shot `fill('1000000000')` leaves the input blank; the validation message never appears.

Use `pressSequentially(value, { delay: 80 })` so React validates per-keystroke before the clamp fires.

## Contributing

Issues and PRs welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

The patterns here are tested against:
- Playwright ≥ 1.40
- React (Next.js App Router)
- Radix UI 2.x primitives
- Vaul 0.x drawers
- shadcn/ui components

If your stack differs, the SKILL.md sections on "SPA gotchas" and "click escalation" document the reasoning, not just the recipe — adapt as needed.

## License

[MIT](LICENSE) © Salza0220
