#!/usr/bin/env bash
#
# Enforces the boundaries in ARCHITECTURE.md. CI runs it on every push.
#
# It searches the source for the things a rule forbids, and fails (exit 1)
# naming the rule, the file and the line. It fails closed:
#
#   - a folder or file the rules expect is missing -> failure, not a pass
#   - a search command fails (bad regex, unreadable file) -> failure
#   - a rule finds a violation in a file it does not allow -> failure
#
# What it CANNOT catch (see ARCHITECTURE.md, "What the check cannot see"):
# whether a query's $1 is really the company, whether a role check is the
# right one or happens before the write, whether a widget's data is trusted,
# whether a screen's sections really came from the intent map, a secret logged
# by a library, a dynamic `import("pg")`, or anything about the deployed
# configuration.

set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT" || { echo "FAIL: cannot enter $ROOT"; exit 1; }

# Never search this script: it contains the patterns it looks for.
SKIP="check-architecture.sh"

failures=0

fail() {
  echo "FAIL [$1] $2"
  failures=$((failures + 1))
}

# A rule that searches a folder that is missing would pass by finding
# nothing, so every folder used below is checked first.
for path in src widgets scripts test; do
  [ -d "$path" ] || fail "setup" "expected folder $path is missing"
done

# check <rule> <folder> <pattern> <allowed files, space separated>
#
# Fails for every hit in <folder> whose file is not in <allowed>. Exits 1 (no
# match) is a pass; any other grep failure is a broken search and fails.
check() {
  local rule="$1" folder="$2" pattern="$3" allowed="$4"
  local hits status

  hits=$(grep -rnE --include='*.ts' --include='*.tsx' --exclude="$SKIP" "$pattern" "$folder")
  status=$?

  if [ "$status" -eq 1 ]; then
    return
  fi

  if [ "$status" -ne 0 ]; then
    fail "$rule" "the search itself failed (grep exit $status) in $folder"
    return
  fi

  while IFS= read -r hit; do
    [ -n "$hit" ] || continue
    local file="${hit%%:*}"
    local ok=0
    local allowed_file
    for allowed_file in $allowed; do
      if [ "$file" = "$allowed_file" ]; then ok=1; fi
    done
    if [ "$ok" -eq 0 ]; then
      fail "$rule" "$hit"
    fi
  done <<< "$hits"
}

# 1. Only src/db.ts imports the Postgres driver.
check "rule 1 driver import" src 'from[[:space:]]+["'"'"']pg["'"'"']|require\(["'"'"']pg["'"'"']\)' "src/db.ts"

# 2. Only src/db.ts sets the tenant on a transaction.
check "rule 2 tenant setting" src "set_config\(" "src/db.ts"

# 3. Company-prefixed names are built only by the tenant helper.
check "rule 3 name building" src '`org:\$|"org:"[[:space:]]*\+|'"'"'org:'"'"'[[:space:]]*\+' "src/tenant.ts"

# 4. No tool schema takes a company or user id. A text search cannot tell an
#    input schema from an output schema, so scripts/check-identity-fields.mjs
#    parses the inputSchema blocks; any exit other than 0 fails the rule.
if ! node scripts/check-identity-fields.mjs; then
  fail "rule 4 identity in input" "see the lines above"
fi

# 5. Widgets do not fetch for themselves, and do not inject markup.
check "rule 5 widget fetch" widgets '\bfetch\(' ""
check "rule 5 widget html" widgets 'innerHTML|dangerouslySetInnerHTML|insertAdjacentHTML' ""

# 6. Secrets are read only where they are used, and never logged.
check "rule 6 secret read" src 'env\.(BETTER_AUTH_SECRET|CONFIRM_SECRET|DATABASE_URL)' "src/auth.ts src/report-tools.ts src/billing-tools.ts"
check "rule 6 secret log" src '(console\.(log|error|warn)|text:)[^\n]*(BETTER_AUTH_SECRET|CONFIRM_SECRET)' ""

# 7. Background consumers re-check membership before acting for a user.
for consumer in src/stock-import.ts src/event-consumer.ts src/po-workflow.ts; do
  if [ ! -f "$consumer" ]; then
    fail "rule 7 authority" "$consumer is missing"
  elif ! grep -qE 'member|membership' "$consumer"; then
    fail "rule 7 authority" "$consumer does not re-check membership"
  fi
done

# 8. Tenant-scoped SQL passes the company as a parameter. This proves the
#    pattern exists; a reviewer still reads each query for whether $1 is the
#    company.
if ! grep -rqE --include='*.ts' 'org_id[[:space:]]*=[[:space:]]*\$1' src; then
  fail "rule 8 tenant filter" "no tenant-scoped statement found with org_id = \$1"
fi

# 9. The server never builds markup: a screen is data plus an approved part
#    name, and the widget library draws it. (Comments may name innerHTML; a
#    write to it is the violation.)
check "rule 9 server markup" src '\.innerHTML[[:space:]]*=|dangerouslySetInnerHTML|insertAdjacentHTML' ""

# 10. Plan changes have one writer (the webhook's apply), and the plan check
#     is installed in one place. A tool that updated company_plans itself could
#     give itself a plan; a server without the gate would check nothing.
check "rule 10 plan write" src 'update public\.company_plans' "src/billing.ts"
# billing.ts defines reserveUsage; plan-gate.ts is the only caller.
check "rule 10 plan check" src 'reserveUsage\(' "src/billing.ts src/plan-gate.ts"
if ! grep -qE 'installPlanGate\(server\)' src/index.ts; then
  fail "rule 10 plan gate" "src/index.ts does not install the plan gate before registering tools"
fi

echo
if [ "$failures" -gt 0 ]; then
  echo "Architecture check failed: $failures violation(s). See ARCHITECTURE.md."
  exit 1
fi

echo "Architecture check passed."
