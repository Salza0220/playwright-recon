# Contributing

Thanks for considering a contribution. This skill is a living document of hard-earned patterns — each new entry should be backed by a real failure you encountered.

## What belongs here

- Patterns that saved you (or will save someone else) from a non-obvious SPA test failure.
- Framework-specific gotchas (Radix, Vaul, shadcn, Headless UI, MUI, Mantine, etc.) with reproducible symptoms.
- Playwright-idiomatic selector strategies that scale beyond a toy test.
- Failure-mode catalogues: "if you see X, the real cause is often Y".

## What doesn't belong

- Generic Playwright tutorials — the official docs cover those.
- Opinions without evidence — every assertion should trace to a reproducible failure or a documented behaviour.
- Project-specific details (internal URLs, ticket numbers, product jargon).
- Patterns you haven't actually used in a real test suite.

## Format

- **SKILL.md** stays short and scannable. New content goes into `references/*.md` if it's more than a few paragraphs.
- Each reference file is standalone — someone should be able to read it without reading the others.
- Code examples must be copy-paste-ready. No `@fixtures/...` or `@pages/...` imports that require unseen configuration.
- English, neutral voice. Avoid "we" / "our" / "us" — the skill is for an audience of people who weren't on the project.
- When a pattern comes from a real failure, say so in one sentence. Don't recount the whole incident.

## Testing a change

After editing:

1. Load the skill in Claude Code: start a session, ask "I need to write a Playwright test — what should I know first?" The skill should trigger and present the patterns.
2. Verify the triggering heuristics still fire: ask for "how to fix a flaky Playwright click".
3. Walk through SKILL.md as if reading for the first time. Each section should introduce one idea and point to the reference for depth.

## PR checklist

- [ ] New pattern has at least one concrete code example.
- [ ] Reference file is standalone (doesn't require SKILL.md context to make sense).
- [ ] SKILL.md still fits on one screen without scrolling at 80 cols.
- [ ] Links between files use relative paths (`references/foo.md`, not absolute).
- [ ] No project-specific names, URLs, or tickets.
- [ ] Spellchecked.

## Opening an issue

Good issues describe:

- The Playwright version + browser engine (Chromium/Firefox/WebKit).
- The UI library family (Radix, shadcn, MUI, etc.) if relevant.
- The observed failure (log excerpt, screenshot, or short repro).
- What the skill currently suggests, and what you expected it to suggest.

Issues that only say "the skill doesn't cover X" without specifics will be closed with a request for more context.
