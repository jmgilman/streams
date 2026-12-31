#!/usr/bin/env bash
# Throwaway multi-repo project for trying Streams' composed workspaces and Repos panel in the
# real Paseo. Nothing here touches a network: every repo's origin is a bare repo inside the folder.
#   multi-repo-demo.sh setup      build $DEMO and turn Streams on for it
#   multi-repo-demo.sh teardown   remove it and undo the settings change
# After setup: in Paseo, add $DEMO as a project. The workspace Paseo makes with the project is the
# shared checkout; every workspace created after that is a composed copy under ~/.streams/ws.
set -euo pipefail

DEMO=${DEMO:-$HOME/streams-demo}   # no symlink in the path: /tmp is /private/tmp on macOS
SETTINGS=${SETTINGS:-$HOME/.paseo/plugin-settings/streams/streams.json}
WS_ROOT=${WS_ROOT:-$HOME/.streams/ws}

repo() { # repo <rel>: reads file content from $STAGE/<rel>, leaves a clone at $DEMO/<rel>
  local rel=$1 name origin
  name=$(basename "$rel")
  origin=$DEMO/.origins/$name.git
  git init -q --bare -b main "$origin"
  git -C "$STAGE/$rel" init -q -b main
  git -C "$STAGE/$rel" add -A
  git -C "$STAGE/$rel" commit -qm "initial"
  git -C "$STAGE/$rel" push -q "$origin" main
  mkdir -p "$(dirname "$DEMO/$rel")"
  git clone -q "$origin" "$DEMO/$rel"   # a clone of a non-empty origin has origin/HEAD
}

settings() { # settings add|del: composeProjects and allowedProjects entries for $DEMO
  local op=$1 tmp
  tmp=$(mktemp)
  if [ "$op" = add ]; then
    jq --arg p "$DEMO" '.values.composeProjects = ((.values.composeProjects // []) + [$p] | unique)
      | .values.allowedProjects = ((.values.allowedProjects // []) + [$p] | unique)' "$SETTINGS" > "$tmp"
  else
    jq --arg p "$DEMO" '.values.composeProjects = ((.values.composeProjects // []) - [$p])
      | .values.allowedProjects = ((.values.allowedProjects // []) - [$p])' "$SETTINGS" > "$tmp"
  fi
  mv "$tmp" "$SETTINGS"
  # The plugin reads its settings file only when it loads.
  paseo plugin reload streams >/dev/null
}

setup() {
  [ -e "$DEMO" ] && { echo "$DEMO already exists; run teardown first" >&2; exit 1; }
  STAGE=$(mktemp -d)
  mkdir -p "$DEMO/.origins" "$STAGE"/{api,web,docs,libs/common}

  cat > "$STAGE/libs/common/greeting.js" <<'EOF'
// Shared by api and web.
exports.GREETING = "hello";
exports.greet = (name) => `${exports.GREETING}, ${name}`;
EOF
  printf '# common\n\nShared code. `greeting.js` holds the greeting word and `greet(name)`.\n' > "$STAGE/libs/common/README.md"

  cat > "$STAGE/api/server.js" <<'EOF'
const http = require("node:http");
const { greet } = require("../libs/common/greeting.js");

const handler = (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname !== "/greet") return res.writeHead(404).end();
  res.writeHead(200, { "content-type": "text/plain" }).end(greet(url.searchParams.get("name") ?? "world"));
};

if (require.main === module) http.createServer(handler).listen(8080);
module.exports = { handler };
EOF
  cat > "$STAGE/api/test.js" <<'EOF'
const assert = require("node:assert");
const { greet } = require("../libs/common/greeting.js");

assert.strictEqual(greet("world"), "hello, world");
console.log("ok");
EOF
  printf '# api\n\n`GET /greet?name=` answers "hello, <name>". Run `node test.js`.\n' > "$STAGE/api/README.md"

  cat > "$STAGE/web/index.html" <<'EOF'
<!doctype html>
<title>Say hello</title>
<h1>Say hello</h1>
<input id="name" placeholder="name"> <button id="go">Greet</button>
<p id="out"></p>
<script src="app.js"></script>
EOF
  cat > "$STAGE/web/app.js" <<'EOF'
document.getElementById("go").addEventListener("click", async () => {
  const name = document.getElementById("name").value || "world";
  const res = await fetch(`/greet?name=${encodeURIComponent(name)}`);
  document.getElementById("out").textContent = await res.text();
});
EOF
  printf '# web\n\nOne page that calls the api and shows the greeting.\n' > "$STAGE/web/README.md"

  printf '# docs\n\n## Greeting\n\nThe product greets people with "hello, <name>".\nThe word lives in `libs/common/greeting.js`; api serves it at `/greet`; web shows it.\n' > "$STAGE/docs/README.md"

  for rel in api web docs libs/common; do repo "$rel"; done
  rm -rf "$STAGE"

  cat > "$DEMO/AGENTS.md" <<'EOF'
# streams-demo

A throwaway project made of four git repositories in one folder. This folder is not a repository.

- `libs/common`: shared code; holds the greeting word
- `api`: HTTP server; imports `../libs/common/greeting.js`; test with `node api/test.js`
- `web`: one page that calls the api
- `docs`: describes the product

Each repository's `origin` is a bare repository under `.origins/`, so `git push` works and
reaches nothing outside this folder.
EOF
  mkdir -p "$DEMO/notes"
  printf 'Scratch notes for the whole project. Not in any repository.\n' > "$DEMO/notes/README.md"

  settings add
  echo "ready: $DEMO"
}

teardown() {
  [ -f "$SETTINGS" ] && settings del
  rm -rf "$DEMO" "${WS_ROOT:?}/$(basename "$DEMO")"
  echo "removed $DEMO and its composed workspaces."
  echo "Still yours to remove: the project in Paseo, and its stream store under ~/.streams/projects."
}

"${1:?setup|teardown}"
