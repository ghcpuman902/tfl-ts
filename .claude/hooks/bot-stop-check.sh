#!/bin/sh
# Verify gate for unattended Claude Code runs; enabled only when BOT_RUN=1.
# Runs typecheck and lint; exit 2 keeps the session going until they pass.
# Jest is left out because its dist/ tests need a build first.
[ "$BOT_RUN" = "1" ] || exit 0
cd "${CLAUDE_PROJECT_DIR:-.}" || exit 0
{ npx tsc --noEmit -p tsconfig.json && pnpm -s lint; } 1>&2 || exit 2
