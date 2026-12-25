# Minimal Agent Profile Install

This example installs the public agent profile into a throwaway directory. Build
the repository first (`npm ci --ignore-scripts && npm run build`) and run the
commands from its root.

## Commands

The installer accepts only a target with a Node verifier and a `verify` script,
so the first lines create a minimal one:

```bash
TARGET_DIR="$(mktemp -d "${TMPDIR:-/tmp}/rae-profile.XXXXXX")"
mkdir -p "$TARGET_DIR/scripts/src"
printf 'process.exitCode = 0;\n' > "$TARGET_DIR/scripts/src/verify.ts"
printf '{"private":true,"type":"module","scripts":{"verify":"node scripts/src/verify.ts"}}\n' \
  > "$TARGET_DIR/package.json"
npm run rae -- profile install "$TARGET_DIR"
find "$TARGET_DIR" -type f | sort
```

Expected files, besides the installer's receipt:

- `.codex/config.toml`
- `.claude/settings.json`
- `docs/agent-operator-policy.md`

To remove the installed files:

```bash
npm run rae -- profile uninstall "$TARGET_DIR"
```
