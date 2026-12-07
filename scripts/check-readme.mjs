#!/usr/bin/env node
// Fails when a README is stale against the CLI it documents. Shared by every *-axi repo.
//   node scripts/check-readme.mjs              after `build`: commands, flags, versions, Other AXI tools block
//   node scripts/check-readme.mjs --npm <ver>  after publish: npm has the README of this tag (npm links spliced in)
//   --package <name> limits either mode to one package of a monorepo
// package.json "readmeCheck": { "ignoreFlags": ["--x"], "ignoreCommands": ["y"], "inherit": { "<pkg>": "<sibling>" } }.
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

/** The indented lines of a `commands[N]:` / `subcommands[N]:` list, which may wrap. */
function listBody(help, header) {
  const lines = help.split("\n");
  const i = lines.findIndex((l) => new RegExp(`^${header}\\[\\d+\\]:`).test(l));
  if (i === -1) return "";
  const body = [];
  for (let j = i + 1; j < lines.length && /^\s+\S/.test(lines[j]); j++) {
    if (j > i + 1 && (!/^\s+[a-z][a-z0-9-]*(\s|,|$)/.test(lines[j]) || / = /.test(lines[j]))) break;
    body.push(lines[j].trim());
  }
  return body.join(", ");
}

/** Items of such a list: the name plus any `(alias x)`. */
function listed(help, header) {
  return splitTop(listBody(help, header))
    .map((item) => [item.replace(/^\(none\)=.*/, "").split(/[\s=]/)[0], ...[...item.matchAll(/\balias ([a-z][a-z0-9-]*)/g)].map((m) => m[1])])
    .filter(([name]) => /^[a-z][a-z0-9-]*$/.test(name));
}

const FLAG = /(?<![\w-])--[a-z][a-z0-9-]*/g;
const flagsOf = (text) => new Set(text.match(FLAG) ?? []);

/** `<bin> [args] --help`; throws with the CLI's own error when it cannot start (missing dependency, bad import). */
function help(bin, args) {
  try {
    return execFileSync(process.execPath, [bin, ...args, "--help"], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NO_COLOR: "1" } });
  } catch (error) {
    if (`${error.stdout ?? ""}`.trim()) return `${error.stdout}`;
    const lines = `${error.stderr ?? error.message}`.split("\n").map((l) => l.trim()).filter(Boolean);
    const reason = lines.find((l) => /\b\w*Error\b|^error:/.test(l)) ?? lines[0] ?? `exit ${error.status}`;
    throw new Error(`\`${[bin, ...args, "--help"].join(" ")}\` failed: ${reason}`);
  }
}

// `ts-axi refs`, `refs <x>`, `| \`refs` and `ts-axi refs ...` in a code block all count.
const mentions = (readme, bin, name) =>
  new RegExp(`\`(${bin} )?${name}(\`|[ \\]<\\[|])|(^|[\\s\`$])${bin} ${name}\\b`, "m").test(readme);

/** Top-level help, its commands, and each command's help with its subcommands. */
function helpsOf(binPath) {
  const top = help(binPath, []);
  const commands = listed(top, "commands");
  const sub = new Map(commands.map(([c]) => [c, help(binPath, [c])]));
  // `subcommands[N]:` lists, or `usage: <bin> <cmd> <a|b|c>`.
  const usageSubs = (c, h) => h.match(new RegExp(`^usage: \\S+ ${c} <([a-z|-]+\\|[a-z|-]+)>`, "m"))?.[1].split("|") ?? [];
  const subcommands = new Map([...sub].map(([c, h]) => [c, new Set([...listed(h, "subcommands").flat(), ...usageSubs(c, h)])]));
  // Second words of two-level items (`dns zone list`) for bare `/ list` spans in tables.
  const nested = new Set([...sub.values()].flatMap((h) => splitTop(listBody(h, "subcommands")).map((item) => item.split(/\s+/)[1]).filter((w) => /^[a-z][a-z0-9-]*$/.test(w ?? ""))));
  return { top, commands, sub, subcommands, nested };
}

/** What follows `<bin> ` in inline code spans and fenced code lines (not prose): shell comments dropped, `\` continuations joined, cut at `--`. */
function codeInvocations(readme, bin) {
  const code = [];
  let fenced = false;
  let pending = "";
  for (const line of readme.split("\n")) {
    if (/^\s*```/.test(line)) fenced = !fenced;
    else if (fenced) {
      const text = pending + line.replace(/\s#\s.*$/, "");
      if (/\\\s*$/.test(text)) pending = text.replace(/\\\s*$/, " ");
      else (code.push(text), (pending = ""));
    } else code.push(...[...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]));
  }
  const at = new RegExp(`(?:^|[\\s|;&(]|\\$ )${bin} ([a-z-][^|;&]*)`, "g");
  // Flags after a bare `--` belong to the child command (`secrets-axi run -- node --inspect`).
  return code.flatMap((c) => [...c.matchAll(at)].map((m) => m[1].split(/\s--(?:\s|$)/)[0].trim()));
}

/** Code spans in the first cell of rows of tables whose first cells are mostly commands: `[span, row]`. */
function commandRows(readme, bin, isCommand) {
  const rows = [];
  const flush = (table) => {
    const parsed = table
      .map((row) => [row.split(/(?<!\\)\|/)[1] ?? "", row])
      .flatMap(([cell, row]) => [...cell.matchAll(/`([^`]+)`/g)].map((m) => [m[1].replace(new RegExp(`^${bin}(\\s|$)`), "").trim() || bin, row]));
    const firstOfRow = new Map(parsed.map(([span, row]) => [row, span]).reverse());
    const heads = [...firstOfRow.values()];
    if (heads.length && heads.filter((span) => isCommand(span.split(/\s/)[0])).length * 2 >= heads.length) rows.push(...parsed);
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
// package.json readmeCheck.inherit: { "mongo-rw-axi": "mongo-axi" } - that README documents the shared commands by reference.
const inheritFrom = ignore.inherit ?? {};

function checkCli(pkg, readmeFile, readme) {
  for (const [bin, rel] of binsOf(pkg)) {
    const binPath = join(pkg.dir, rel);
    if (!existsSync(binPath)) {
      fail(readmeFile, `${binPath} is missing - run the build first`);
      continue;
    }
    let helps;
    let parentCommands = new Set();
    try {
      helps = helpsOf(binPath);
      const parent = packages.find((p) => p.name === inheritFrom[pkg.name]);
      if (parent) parentCommands = new Set(binsOf(parent).flatMap(([, r]) => listed(help(join(parent.dir, r), []), "commands").flat()));
    } catch (error) {
      fail(readmeFile, error.message);
      continue;
    }
    const { top, commands, sub, subcommands, nested } = helps;
    for (const names of commands) {
      const [command] = names;
      if (ignoredCommands.has(command) || parentCommands.has(command)) continue;
      if (!names.some((n) => mentions(readme, bin, n))) fail(readmeFile, `command \`${bin} ${command}\` (in --help) is not documented`);
      for (const subcommand of subcommands.get(command)) {
        if (ignoredCommands.has(`${command} ${subcommand}`)) continue;
        if (!new RegExp(`${command} ${subcommand}\\b|\`${subcommand}\\b`).test(readme)) warn(readmeFile, `subcommand \`${bin} ${command} ${subcommand}\` is not documented`);
      }
    }
    const known = flagsOf([top, ...sub.values()].join("\n"));
    for (const flag of known) if (!ALWAYS.has(flag) && !ignoredFlags.has(flag) && !new RegExp(`${flag}(?![a-z0-9-])`).test(readme)) warn(readmeFile, `flag \`${flag}\` (in --help) is not documented`);

    // Stale: the README names a command, subcommand or flag this CLI does not have.
    const all = new Set([...commands.flat(), "update"]);
    const aliasOf = new Map(commands.flatMap((names) => names.map((n) => [n, names[0]])));
    const allSubcommands = new Set([...[...subcommands.values()].flatMap((s) => [...s]), ...nested]);
    const reported = new Set();
    const report = (key, message) => reported.has(key) || (reported.add(key), fail(readmeFile, message));
    const staleFlags = (text, where) => {
      for (const flag of flagsOf(text)) if (!known.has(flag) && !ALWAYS.has(flag) && !ignoredFlags.has(flag)) report(flag, `flag \`${flag}\` (${where}) is in no --help`);
    };
    /** `command [subcommand] ...`: the command must exist, and a word after a command with subcommands must be one of them. */
    const staleCommand = (words, where) => {
      const [word, next] = words;
      if (!/^[a-z]/.test(word ?? "")) return;
      if (!all.has(word) && !ignoredCommands.has(word)) return report(word, `\`${bin} ${word}\` (${where}) is not a command in --help`);
      const subs = subcommands.get(aliasOf.get(word) ?? word);
      if (subs?.size && /^[a-z][a-z0-9-]*$/.test(next ?? "") && !subs.has(next) && !ignoredCommands.has(`${word} ${next}`)) report(`${word} ${next}`, `\`${bin} ${word} ${next}\` (${where}) is not a subcommand in --help`);
    };
    for (const invocation of codeInvocations(readme, bin)) {
      const words = invocation.split(/\s+/);
      staleCommand(words, "code");
      staleFlags(invocation, `\`${bin} ${invocation.slice(0, 40)}\``);
    }
    const isCommand = (w) => all.has(w) || allSubcommands.has(w) || w === bin;
    for (const [span, row] of commandRows(readme, bin, isCommand)) {
      const words = span.split(/\s+/);
      staleFlags(row.split(/\s--(?:\s|$)/)[0], `command table row \`${words[0]}\``);
      if (words[0] === bin) continue;
      if (all.has(words[0])) staleCommand(words, "command table");
      else if (!allSubcommands.has(words[0]) && /^[a-z][a-z0-9-]*$/.test(words[0]) && !ignoredCommands.has(words[0])) report(words[0], `README table row \`${words[0]}\` is not a command in --help`);
    }
  }
}

function checkVersions(pkg, readmeFile, readme) {
  const engine = pkg.engines?.node?.match(/>=\s*(\d+)/)?.[1];
  for (const m of readme.matchAll(/Node(?:\.js)? (\d+)\+/g)) if (engine && m[1] !== engine) fail(readmeFile, `says Node ${m[1]}+, package.json engines.node says >=${engine}`);
  for (const m of readme.matchAll(new RegExp(`${pkg.name.replace(/[-/]/g, "\\$&")}@(\\d+\\.\\d+\\.\\d+)`, "g"))) if (m[1] !== pkg.version) fail(readmeFile, `pins ${pkg.name}@${m[1]}, package.json is ${pkg.version}`);
}

/** The block must be the generated GitHub variant, or the npm variant readme-npm-links.mjs splices in before `npm publish`. */
function checkOtherTools(readmeFile, readme, expectedFile, npmFile) {
  if (!existsSync(expectedFile)) return fail(readmeFile, `${expectedFile} is missing - run sync-other-tools.mjs in the axi-tools root`);
  const accepted = [expectedFile, npmFile].filter((f) => f && existsSync(f)).map((f) => readFileSync(f, "utf-8").trimEnd());
  if (!accepted.includes(block(readme))) fail(readmeFile, `"Other AXI tools" block differs from ${expectedFile} - run sync-other-tools.mjs in the axi-tools root`);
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
    checkOtherTools(readmeFile, readme, join(".github", "other-tools", `${pkg.name}.md`), join(".github", "other-tools", `${pkg.name}.npm.md`));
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
