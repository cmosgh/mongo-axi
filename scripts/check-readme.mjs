#!/usr/bin/env node
// Fails when a README is stale against the CLI it documents. Shared by every *-axi repo.
//   node scripts/check-readme.mjs              after `build`: commands, flags, versions, Other AXI tools block
//   node scripts/check-readme.mjs --npm <ver>  after publish: npm has the README of this tag (npm links spliced in)
//   --package <name> limits either mode to one package of a monorepo
// package.json "readmeCheck": { "ignoreFlags": ["--x"], "ignoreCommands": ["y"] } silences known exceptions.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const START = "<!-- axi-tools:start -->";
const END = "<!-- axi-tools:end -->";

const readJson = (file) => JSON.parse(readFileSync(file, "utf-8"));
const root = readJson("package.json");
const mono = root.private === true && existsSync("packages");
const packages = (mono ? readdirSync("packages").sort().map((p) => join("packages", p)) : ["."])
  .filter((dir) => existsSync(join(dir, "package.json")))
  .map((dir) => ({ dir, ...readJson(join(dir, "package.json")) }))
  .filter((p) => !p.private);
const only = process.argv.indexOf("--package");
const checked = only === -1 ? packages : packages.filter((p) => p.name === process.argv[only + 1]);
const ignore = root.readmeCheck ?? {};
const ignoredFlags = new Set(ignore.ignoreFlags ?? []);
const ignoredCommands = new Set(ignore.ignoreCommands ?? []);

const problems = [];
const fail = (file, message) => problems.push(`${file}: ${message}`);
const warnings = [];
const warn = (file, message) => warnings.push(`${file}: ${message}`);

function block(text) {
  const from = text.indexOf(START);
  const to = text.indexOf(END);
  return from === -1 || to === -1 ? undefined : text.slice(from, to + END.length);
}

/** `a, b (x, y), c` -> ["a", "b (x, y)", "c"]: commas inside parentheses do not split. */
function splitTop(line) {
  const out = [];
  let depth = 0;
  let cur = "";
  for (const ch of line) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** Items under a `commands[N]:` / `subcommands[N]:` header: the name plus any `(alias x)`. */
function listed(help, header) {
  const lines = help.split("\n");
  const i = lines.findIndex((l) => new RegExp(`^${header}\\[\\d+\\]:`).test(l));
  if (i === -1) return [];
  return splitTop(lines[i + 1] ?? "")
    .map((item) => [item.replace(/^\(none\)=.*/, "").split(/[\s=]/)[0], ...[...item.matchAll(/\balias ([a-z][a-z0-9-]*)/g)].map((m) => m[1])])
    .filter(([name]) => /^[a-z][a-z0-9-]*$/.test(name));
}

const FLAG = /(?<![\w-])--[a-z][a-z0-9-]*/g;
const flagsOf = (text) => new Set(text.match(FLAG) ?? []);

function help(bin, args) {
  try {
    return execFileSync(process.execPath, [bin, ...args, "--help"], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NO_COLOR: "1" } });
  } catch (error) {
    return `${error.stdout ?? ""}`;
  }
}

// `ts-axi refs`, `refs <x>`, `| \`refs` and `ts-axi refs ...` in a code block all count.
const mentions = (readme, bin, name) =>
  new RegExp(`\`(${bin} )?${name}(\`|[ \\]<\\[|])|(^|[\\s\`$])${bin} ${name}\\b`, "m").test(readme);

/** Every `<bin> <command> --help` text, keyed by command. */
function helpsOf(binPath) {
  const top = help(binPath, []);
  const commands = listed(top, "commands");
  return { top, commands, sub: new Map(commands.map(([c]) => [c, help(binPath, [c])])) };
}

/** What follows `<bin> ` in inline code spans and fenced code lines (not prose; shell comments dropped). */
function codeInvocations(readme, bin) {
  const code = [];
  let fenced = false;
  for (const line of readme.split("\n")) {
    if (/^\s*```/.test(line)) fenced = !fenced;
    else if (fenced) code.push(line.replace(/\s#\s.*$/, ""));
    else code.push(...[...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]));
  }
  const at = new RegExp(`(?:^|[\\s|;&(]|\\$ )${bin} ([a-z][^|;&]*)`, "g");
  return code.flatMap((c) => [...c.matchAll(at)].map((m) => m[1]));
}

/** Rows of README tables whose first cells are mostly this CLI's commands: `[firstWord, row]`. */
function commandRows(readme, bin, commands) {
  const rows = [];
  const flush = (table) => {
    const parsed = table.map((row) => [row.match(/^\| `(?:\S+-axi )?([^`\s]+)/)?.[1], row]).filter(([w]) => w);
    if (parsed.length && parsed.filter(([w]) => commands.has(w)).length * 2 >= parsed.length) rows.push(...parsed);
  };
  let table = [];
  for (const line of readme.split("\n")) {
    if (line.startsWith("|")) table.push(line);
    else if (table.length) (flush(table), (table = []));
  }
  flush(table);
  return rows;
}

const binsOf = (pkg) => Object.entries(typeof pkg.bin === "string" ? { [pkg.name]: pkg.bin } : (pkg.bin ?? {}));
// Built-in on every AXI CLI (`update --check`, `-v/--version`) or generic.
const ALWAYS = new Set(["--help", "--version", "--check", "--json"]);

function checkCli(pkg, readmeFile, readme) {
  for (const [bin, rel] of binsOf(pkg)) {
    const binPath = join(pkg.dir, rel);
    if (!existsSync(binPath)) {
      fail(readmeFile, `${binPath} is missing - run the build first`);
      continue;
    }
    const { top, commands, sub } = helpsOf(binPath);
    // A monorepo package may document "every `<sibling>` command is included" instead of repeating them.
    const inherited = new Set(
      packages
        .filter((p) => p !== pkg && readme.includes(`\`${p.name}\``))
        .flatMap((p) => binsOf(p).flatMap(([, r]) => (existsSync(join(p.dir, r)) ? listed(help(join(p.dir, r), []), "commands").flat() : []))),
    );
    for (const names of commands) {
      const [command] = names;
      if (ignoredCommands.has(command) || inherited.has(command)) continue;
      if (!names.some((n) => mentions(readme, bin, n))) fail(readmeFile, `command \`${bin} ${command}\` (in --help) is not documented`);
      for (const [subcommand] of listed(sub.get(command), "subcommands")) {
        if (ignoredCommands.has(`${command} ${subcommand}`)) continue;
        if (!new RegExp(`${command} ${subcommand}\\b|\`${subcommand}\\b`).test(readme)) warn(readmeFile, `subcommand \`${bin} ${command} ${subcommand}\` is not documented`);
      }
    }
    const helps = [top, ...sub.values()].join("\n");
    const known = flagsOf(helps);
    for (const flag of known) if (!ALWAYS.has(flag) && !ignoredFlags.has(flag) && !new RegExp(`${flag}(?![a-z0-9-])`).test(readme)) warn(readmeFile, `flag \`${flag}\` (in --help) is not documented`);
    // Stale: the README names a command or flag the CLI no longer has.
    const all = new Set([...commands.flat(), ...inherited, "update"]);
    const rowNames = new Set([...all, bin]); // `| \`ts-axi\` |` is the home view
    const reported = new Set();
    const report = (key, message) => reported.has(key) || (reported.add(key), fail(readmeFile, message));
    const staleFlags = (text, where) => {
      for (const flag of flagsOf(text)) if (!known.has(flag) && !ALWAYS.has(flag) && !ignoredFlags.has(flag) && !inheritedFlag(flag)) report(flag, `flag \`${flag}\` (${where}) is in no --help`);
    };
    for (const invocation of codeInvocations(readme, bin)) {
      const word = invocation.split(/\s/)[0];
      if (!all.has(word) && !ignoredCommands.has(word)) report(word, `\`${bin} ${word}\` is documented but ${word} is not a command in --help`);
      staleFlags(invocation, `\`${bin} ${word} ...\``);
    }
    const subcommands = new Set([...sub.values()].flatMap((h) => listed(h, "subcommands").flat()));
    for (const [word, row] of commandRows(readme, bin, rowNames)) {
      if (!rowNames.has(word) && !subcommands.has(word) && !ignoredCommands.has(word)) report(word, `README table row \`${word}\` is not a command in --help`);
      staleFlags(row, `command table row \`${word}\``);
    }

    function inheritedFlag(flag) {
      return packages.some((p) => p !== pkg && readme.includes(`\`${p.name}\``) && binsOf(p).some(([, r]) => existsSync(join(p.dir, r)) && flagsOf(Object.values(Object.fromEntries(helpsOf(join(p.dir, r)).sub)).join("\n")).has(flag)));
    }
  }
}

function checkVersions(pkg, readmeFile, readme) {
  const engine = pkg.engines?.node?.match(/>=\s*(\d+)/)?.[1];
  for (const m of readme.matchAll(/Node(?:\.js)? (\d+)\+/g)) if (engine && m[1] !== engine) fail(readmeFile, `says Node ${m[1]}+, package.json engines.node says >=${engine}`);
  for (const m of readme.matchAll(new RegExp(`${pkg.name.replace(/[-/]/g, "\\$&")}@(\\d+\\.\\d+\\.\\d+)`, "g"))) if (m[1] !== pkg.version) fail(readmeFile, `pins ${pkg.name}@${m[1]}, package.json is ${pkg.version}`);
}

function checkOtherTools(readmeFile, readme, expectedFile) {
  if (!existsSync(expectedFile)) return fail(readmeFile, `${expectedFile} is missing - run sync-other-tools.mjs in the axi-tools root`);
  const expected = readFileSync(expectedFile, "utf-8").trimEnd();
  if (block(readme) !== expected) fail(readmeFile, `"Other AXI tools" block differs from ${expectedFile} - run sync-other-tools.mjs in the axi-tools root`);
}

/** The README npm should show: the GitHub block swapped for the npm one, as readme-npm-links.mjs does at publish. */
function npmReadme(pkg, readme) {
  const npmBlock = join(".github", "other-tools", `${pkg.name}.npm.md`);
  const current = block(readme);
  return current && existsSync(npmBlock) ? readme.replace(current, readFileSync(npmBlock, "utf-8").trimEnd()) : readme;
}

const npmAt = process.argv.indexOf("--npm");
if (npmAt !== -1) {
  const version = process.argv[npmAt + 1];
  for (const pkg of checked) {
    const readmeFile = join(pkg.dir, "README.md");
    const expected = npmReadme(pkg, readFileSync(readmeFile, "utf-8")).trim();
    const npm = (args) => execFileSync("npm", args, { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const tmp = mkdtempSync(join(tmpdir(), "readme-"));
    // A fresh publish takes a few minutes to show up in the registry.
    let packed = "";
    for (let attempt = 0; attempt < 40 && !packed; attempt++) {
      try {
        packed = npm(["pack", `${pkg.name}@${version}`, "--pack-destination", tmp, "--silent"]);
      } catch {
        await new Promise((r) => setTimeout(r, 15_000));
      }
    }
    if (!packed) {
      fail(readmeFile, `${pkg.name}@${version} is not on npm`);
      continue;
    }
    execFileSync("tar", ["xzf", join(tmp, packed), "-C", tmp]);
    const inTarball = existsSync(join(tmp, "package", "README.md")) ? readFileSync(join(tmp, "package", "README.md"), "utf-8").trim() : "";
    if (inTarball !== expected) fail(readmeFile, `the README in ${pkg.name}@${version} differs from this tag's README`);
    // The package page shows the README of the `latest` version only.
    if (npm(["view", pkg.name, "dist-tags.latest"]) === version) {
      let shown = "";
      for (let attempt = 0; attempt < 20 && shown !== expected; attempt++) {
        if (attempt) await new Promise((r) => setTimeout(r, 15_000));
        shown = npm(["view", pkg.name, "readme"]);
      }
      if (shown !== expected) fail(readmeFile, `npmjs.com/package/${pkg.name} shows a different README than ${version}'s`);
    }
  }
} else {
  for (const pkg of checked) {
    const readmeFile = join(pkg.dir, "README.md");
    const readme = readFileSync(readmeFile, "utf-8");
    checkCli(pkg, readmeFile, readme);
    checkVersions(pkg, readmeFile, readme);
    checkOtherTools(readmeFile, readme, join(".github", "other-tools", `${pkg.name}.md`));
  }
  if (mono && existsSync("README.md")) checkOtherTools("README.md", readFileSync("README.md", "utf-8"), join(".github", "other-tools", "repo.md"));
}

// Incomplete is not stale: `--help` stays the full reference, so gaps only warn.
if (warnings.length) console.warn(`README gaps, not failing (${warnings.length}):\n${warnings.map((w) => `  ${w}`).join("\n")}`);
if (problems.length) {
  console.error(`README is stale (${problems.length}):\n${problems.map((p) => `  ${p}`).join("\n")}`);
  process.exit(1);
}
console.log(npmAt !== -1 ? "npm shows this tag's README." : "README matches the CLI.");
