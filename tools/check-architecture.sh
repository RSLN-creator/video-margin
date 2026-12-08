#!/usr/bin/env bash
set -e
fail=0
check() {
  local label="$1"; shift
  if "$@" > /tmp/out 2>&1 && [ -s /tmp/out ]; then
    echo "❌ $label"; cat /tmp/out; fail=1
  else
    echo "✅ $label"
  fi
}
hit_obsidian_domain() { grep -nE "require\('obsidian'\)|window\.|document\." domain/*.js; }
hit_obsidian_pure()   { grep -nE "require\('obsidian'\)" ai/*.js ai/prompts/*.js note/*.js application/*.js; }
check "domain 不依赖 Obsidian/DOM" hit_obsidian_domain
check "ai/note/application 不依赖 Obsidian" hit_obsidian_pure
exit "$fail"
