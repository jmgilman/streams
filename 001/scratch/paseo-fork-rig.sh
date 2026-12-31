#!/usr/bin/env bash
# Rig for the Paseo fork spike (git panels that take a `root` folder): a multi-repo fixture, an
# isolated daemon built from the fork, and the fork's web bundle.
#   paseo-fork-rig.sh fixture   build $RIG/fx (plain-folder project with repos; one real PR clone)
#   paseo-fork-rig.sh run       serve the web bundle on :8792 and run the daemon on :6792
# Then: http://localhost:8792/ -> Direct connection -> localhost:6792 -> Allow plugin.
# Workspaces: $PASEO workspace create --isolation local --path $RIG/fx/proj --title shared
set -euo pipefail

FORK=${FORK:-/tmp/paseo-up}                 # checkout of the fork, built (build:server + expo export)
PLUGIN=${PLUGIN:-/tmp/streams-spike}        # Streams checkout the daemon loads
RIG=${RIG:-/tmp/paseo-fork-rig}
# Browser export of the app. A desktop build overwrites packages/app/dist with the Electron
# variant, so a copy kept at $RIG/web-dist wins when it exists.
WEB_DIST=${WEB_DIST:-$([ -d "$RIG/web-dist" ] && echo "$RIG/web-dist" || echo "$FORK/packages/app/dist")}
PR_SOURCE=${PR_SOURCE:-$HOME/code/dntls/infra}   # local clone with a GitHub remote
PR_BRANCH=${PR_BRANCH:-feat/testnet-dntlsd-image} # a branch of it that has a pull request
PASEO="node $FORK/packages/cli/bin/paseo --home $RIG/paseo-home"

repo() { # repo <name>: bare origin plus a clone with one base commit
  local name=$1 origin=$RIG/fx/origins/$1.git dir=$RIG/fx/proj/$1
  git init -q --bare -b main "$origin"
  git clone -q "$origin" "$dir" 2>/dev/null
  (cd "$dir" && git checkout -q -b main && mkdir -p src \
    && printf '# %s\n\nA small service.\n\n## Usage\n\nRun it.\n' "$name" > README.md \
    && printf 'package main\n\nimport "fmt"\n\nfunc main() {\n\tfmt.Println("hello from %s")\n}\n' "$name" > src/main.go \
    && echo old > LEGACY.txt && git add -A && git commit -qm "initial" && git push -q -u origin main)
}

fixture() {
  rm -rf "$RIG/fx"
  mkdir -p "$RIG/fx/origins" "$RIG/fx/proj" "$RIG/fx/prfx"
  printf '# proj\n\nMulti-repo fixture.\n' > "$RIG/fx/proj/AGENTS.md"
  for name in api web gateway docs-site; do repo "$name"; done

  # api: a pushed-less feature branch with one commit, plus uncommitted and untracked work
  (cd "$RIG/fx/proj/api" && git checkout -q -b feat/greeting \
    && sed -i '' 's/hello from api/hello, stream/' src/main.go && git commit -qam "feat: greet the stream" \
    && printf '\n## Streams\n\nSupports stream-scoped workspaces.\n' >> README.md \
    && printf 'package main\n\nfunc helper() int {\n\treturn 42\n}\n' > src/helper.go && rm LEGACY.txt)
  # web: uncommitted work on the default branch
  (cd "$RIG/fx/proj/web" && printf '\nLocal note.\n' >> README.md)
  # gateway: two commits on a pushed branch, one more unpushed
  (cd "$RIG/fx/proj/gateway" && git checkout -q -b feat/routing \
    && echo "route /a" > src/routes.txt && git add -A && git commit -qm "feat: route table" \
    && git push -q -u origin feat/routing \
    && echo "route /b" >> src/routes.txt && git commit -qam "feat: second route")

  # A real GitHub checkout on a branch with a pull request, for the PR panel.
  local url; url=$(git -C "$PR_SOURCE" remote get-url origin)
  git clone -q --no-checkout "$PR_SOURCE" "$RIG/fx/prfx/infra"
  (cd "$RIG/fx/prfx/infra" && git remote set-url origin "$url" \
    && git fetch -q "$PR_SOURCE" "refs/remotes/origin/$PR_BRANCH:refs/remotes/origin/$PR_BRANCH" \
       "refs/remotes/origin/main:refs/remotes/origin/main" \
    && git checkout -q -b "$PR_BRANCH" "origin/$PR_BRANCH" \
    && git branch -q --set-upstream-to="origin/$PR_BRANCH" \
    && echo "local note" >> README.md)
  git init -q -b main "$RIG/fx/prfx/notes"
  (cd "$RIG/fx/prfx/notes" && echo notes > README.md && git add -A && git commit -qm initial)
  echo "fixture: $RIG/fx"
}

run() {
  mkdir -p "$RIG/paseo-home/plugin-settings/streams"
  cat > "$RIG/paseo-home/config.json" <<EOF
{
  "version": 1,
  "daemon": {
    "listen": "127.0.0.1:6792",
    "cors": { "allowedOrigins": ["http://localhost:8792"] },
    "relay": { "enabled": false },
    "mcp": { "injectIntoAgents": false }
  },
  "plugins": { "streams": { "source": "directory", "path": "$PLUGIN", "enabled": true } },
  "pluginsEnabled": true
}
EOF
  cat > "$RIG/paseo-home/plugin-settings/streams/streams.json" <<EOF
{"version":1,"values":{"storeRoot":"$RIG/store","scopeMode":"allowlist","allowedProjects":[],"branchPrefix":"streams","autoSync":false,"maxSyncFileBytes":2097152,"composeProjects":[],"workspaceRoot":"$RIG/ws"}}
EOF
  (cd "$WEB_DIST" && python3 -m http.server 8792 --bind 127.0.0.1) &
  trap 'kill %1 2>/dev/null' EXIT
  PASEO_HOME="$RIG/paseo-home" $PASEO daemon run
}

"${1:?fixture|run}"
