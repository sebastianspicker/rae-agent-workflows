# Agent adapter generation

This directory owns portable workflow guidance for Codex, Claude, Cursor,
Gemini, and Kilo. The files are runner guidance, not executable provider
integrations for the RAE engine.

## Source and generated paths

- `content/spec/adapter-manifest.json` declares runners and generated targets.
- `content/templates/` contains the source templates.
- `content/<runner>/` contains derived guidance and must not be edited by
  hand.
- `src/generate-adapters.ts` renders or checks the declared outputs.
- `dist/generate-adapters.js` is the compiled Node.js entrypoint.

Edit the manifest or templates, then regenerate from the repository root:

```bash
npm --prefix integrations/agent-adapters run build
node integrations/agent-adapters/dist/generate-adapters.js
node integrations/agent-adapters/dist/generate-adapters.js --check
```

Optional mirrors (for example `CLAUDE.md`) are compared and written only when
they already exist and git tracks them; untracked, ignored and symlinked mirrors
are skipped with a notice. Write mode also skips a mirror when git cannot say
whether it is tracked. `--refresh-personal-mirrors` makes write mode
overwrite untracked and ignored mirrors; git holds no copy of them, so save
your own text first. Symlinked mirrors are never written.

`--check` also fails for files below `content/<runner>/skills/` that the
manifest does not declare, for example after a stage or runner was removed. The
generator does not delete them.

The generator writes only below `integrations/agent-adapters/content/` and the
mirror paths the manifest declares, and never below `.git/` or `.github/`.

Limit a run with repeatable `--runner <id>`. Use `--manifest <path>` only
when validating an explicit alternate manifest.

The repository gate also validates each manifest-declared skill and checks that
derived outputs are synchronized.
