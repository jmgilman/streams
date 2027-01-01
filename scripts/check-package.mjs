// Checks what `npm publish` would upload.
// Usage: node scripts/check-package.mjs [expected-version]
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const expectedVersion = process.argv[2];
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const plugin = JSON.parse(readFileSync("paseo-plugin.json", "utf8"));
const packed = JSON.parse(
  execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { encoding: "utf8" }),
);
// npm 12 keys this output by package name; npm 11 returns a list.
const [tarball] = Object.values(packed);
const files = new Set(tarball.files.map((file) => file.path));

const problems = [];

if (pkg.private) problems.push("package.json is private");
if (expectedVersion && pkg.version !== expectedVersion) {
  problems.push(`package.json version is ${pkg.version}, expected ${expectedVersion}`);
}

const required = [
  "paseo-plugin.json",
  "index.client.tsx",
  "index.server.ts",
  "README.md",
  "OVERVIEW.md",
  "LICENSE-MIT",
  "LICENSE-APACHE",
  ...[plugin.icon, ...(plugin.media ?? [])].filter((path) => path && !path.startsWith("https://")),
];
for (const path of required) {
  if (!files.has(path)) problems.push(`missing from the tarball: ${path}`);
}

const allowed = /^(client|server|shared|assets)\/|^(package|paseo-plugin)\.json$|^index\.(client|server)\.tsx?$|^(README|OVERVIEW|CHANGELOG)\.md$|^LICENSE-(MIT|APACHE)$/;
for (const path of files) {
  if (path.includes("__tests__") || !allowed.test(path)) {
    problems.push(`should not be in the tarball: ${path}`);
  }
}

// Paseo supplies these modules to installed plugins. Anything else resolves here
// through node_modules but fails to load for users.
const hostModules = new Set([
  "@getpaseo/plugin",
  "@getpaseo/plugin/client",
  "@getpaseo/plugin/client/ui",
  "@getpaseo/plugin/server",
  "@tanstack/react-query",
  "react",
  "react-native",
  "zod",
]);
for (const path of files) {
  if (!/\.tsx?$/.test(path)) continue;
  for (const [, specifier] of readFileSync(path, "utf8").matchAll(/\b(?:from|import)\s*\(?\s*"([^"]+)"/g)) {
    if (!/^(\.|node:)/.test(specifier) && !hostModules.has(specifier)) {
      problems.push(`${path} imports ${specifier}, which Paseo does not supply`);
    }
  }
}

// The registry rejects an overview that contains install commands.
if (/paseo plugin add|npm install|npm i\b/.test(readFileSync("OVERVIEW.md", "utf8"))) {
  problems.push("OVERVIEW.md contains an install command");
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`error: ${problem}`);
  process.exit(1);
}
console.log(`${pkg.name}@${pkg.version}: ${files.size} files, ${tarball.size} bytes packed`);
