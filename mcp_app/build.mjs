import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const source = new URL("./", import.meta.url);
const repoRoot = fileURLToPath(new URL("../", source));
const httpOutput = new URL("../core/assets/http-ui/", source);
const licensesOutput = new URL("../THIRD_PARTY_LICENSES.txt", source);

export const BUILD_DEPS = Object.freeze({
  esbuild: "0.28.2",
  marked: "18.2.0",
  entities: "7.0.1",
});

function parentNodeModulesDirs(startDir) {
  const dirs = [];
  let cursor = resolve(startDir);
  while (true) {
    dirs.push(join(cursor, "node_modules"));
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return dirs;
}

export function candidateNodeModulesDirs({
  rootDir = repoRoot,
  extraDirs = [],
  env = process.env,
  homeDir = homedir(),
  execPath = process.execPath,
} = {}) {
  const seen = new Set();
  const ordered = [];
  const add = (dir) => {
    if (!dir || typeof dir !== "string") return;
    const resolved = resolve(dir);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    ordered.push(resolved);
  };

  for (const dir of extraDirs) add(dir);
  if (env?.GEMPT_BUILD_NODE_MODULES) {
    for (const part of String(env.GEMPT_BUILD_NODE_MODULES).split(delimiter)) add(part);
  }
  for (const dir of parentNodeModulesDirs(rootDir)) add(dir);
  if (env?.GEMPT_BUILD_CACHE_DIR) add(join(env.GEMPT_BUILD_CACHE_DIR, "node_modules"));
  if (homeDir) add(join(homeDir, ".cache", "gempt-http-ui-deps", "node_modules"));
  if (env?.NODE_PATH) {
    for (const part of String(env.NODE_PATH).split(delimiter)) add(part);
  }
  if (execPath) {
    const binDir = dirname(execPath);
    add(join(binDir, "..", "lib", "node_modules"));
    add(join(binDir, "node_modules"));
  }
  return ordered;
}

export function findLocalBuildModules(options = {}) {
  const required = Object.keys(BUILD_DEPS);
  const candidates = candidateNodeModulesDirs(options);
  const packageDirs = {};
  const nodeModulesDirs = [];

  for (const pkg of required) {
    for (const dir of candidates) {
      const pkgDir = join(dir, pkg);
      if (existsSync(join(pkgDir, "package.json"))) {
        packageDirs[pkg] = pkgDir;
        if (!nodeModulesDirs.includes(dir)) nodeModulesDirs.push(dir);
        break;
      }
    }
  }

  const missing = required.filter((pkg) => !packageDirs[pkg]);
  return {
    ok: missing.length === 0,
    missing,
    nodeModulesDirs,
    packageDirs,
  };
}

export async function resolveBuildDeps(options = {}) {
  const local = findLocalBuildModules(options);
  if (local.ok) {
    return {
      source: "local",
      nodeModulesDirs: local.nodeModulesDirs,
      packageDirs: local.packageDirs,
      cleanup: async () => {},
    };
  }

  const npm = process.env.npm_execpath;
  const temporary = await mkdtemp(join(tmpdir(), "gempt-http-ui-"));
  const specs = Object.entries(BUILD_DEPS).map(([name, ver]) => `${name}@${ver}`);
  const npmArgs = [
    "install", "--prefix", temporary, "--no-save", "--no-package-lock",
    "--no-audit", "--no-fund", "--prefer-offline", ...specs,
  ];
  try {
    if (npm) {
      execFileSync(process.execPath, [npm, ...npmArgs], { stdio: "inherit", windowsHide: true });
    } else {
      const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
      execFileSync(npmCmd, npmArgs, { stdio: "inherit", windowsHide: true });
    }
    const nodeModules = join(temporary, "node_modules");
    const packageDirs = Object.fromEntries(Object.keys(BUILD_DEPS).map((pkg) => [pkg, join(nodeModules, pkg)]));
    return {
      source: "npm-temp",
      nodeModulesDirs: [nodeModules],
      packageDirs,
      cleanup: async () => { await rm(temporary, { recursive: true, force: true, maxRetries: 3 }); },
    };
  } catch (error) {
    await rm(temporary, { recursive: true, force: true, maxRetries: 3 });
    throw error;
  }
}

function findPackageDir(name, nodeModulesDirs, packageDirs) {
  if (packageDirs?.[name] && existsSync(join(packageDirs[name], "package.json"))) {
    return packageDirs[name];
  }
  for (const dir of nodeModulesDirs) {
    const candidate = join(dir, name);
    if (existsSync(join(candidate, "package.json"))) return candidate;
  }
  return join(nodeModulesDirs[0], name);
}

async function writeThirdPartyLicenses(nodeModulesDirs, packageDirs, meta) {
  const pkgNames = [...new Set(
    Object.values(meta.outputs || {})
      .flatMap((entry) => Object.keys(entry.inputs || {}))
      .filter((p) => p.includes("node_modules/"))
      .map((p) => p.split("node_modules/").at(-1).match(/^(@[^/]+\/[^/]+|[^/]+)/)?.[0])
      .filter(Boolean),
  )].sort();

  const lines = [
    "Third-Party Open Source Licenses",
    "=================================",
    "",
    "The prebuilt GemPT bundle (core/assets/http-ui/app.js) bundles code from",
    "the following third-party open-source packages:",
    "",
  ];
  for (const name of pkgNames) {
    const dir = findPackageDir(name, nodeModulesDirs, packageDirs);
    const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
    const entries = await readdir(dir);
    const licFile = entries.find((f) => /^licen[cs]e/i.test(f));
    const noticeFile = entries.find((f) => /^notice/i.test(f));
    lines.push("--------------------------------------------------------------------------------");
    lines.push(`Package: ${pkg.name}@${pkg.version}`);
    lines.push(`License: ${pkg.license || "See license text below"}`);
    if (pkg.homepage) lines.push(`Homepage: ${pkg.homepage}`);
    lines.push("");
    if (licFile) {
      lines.push((await readFile(join(dir, licFile), "utf8")).replace(/\r\n/g, "\n").replace(/[ \t]+$/gm, "").trim());
    }
    if (noticeFile) {
      lines.push("");
      lines.push("NOTICE:");
      lines.push((await readFile(join(dir, noticeFile), "utf8")).replace(/\r\n/g, "\n").replace(/[ \t]+$/gm, "").trim());
    }
    lines.push("");
  }
  const nextText = lines.join("\n");
  let existingText = null;
  try { existingText = await readFile(licensesOutput, "utf8"); } catch {}
  if (existingText !== nextText) {
    await writeFile(licensesOutput, nextText, "utf8");
  }
  return pkgNames;
}

export async function buildHttpUi() {
  const resolved = await resolveBuildDeps();
  let esbuild;
  try {
    const require = createRequire(join(resolved.packageDirs.esbuild, "package.json"));
    esbuild = require(resolved.packageDirs.esbuild);
    const consoleSource = new URL('../magpie_plugin/ui/', source);
    const [template, styles, swarmCss, hiveCss, consoleHtml, consoleCss] = await Promise.all([
      readFile(new URL("index.html", source), "utf8"),
      readFile(new URL("styles.css", source), "utf8"),
      readFile(new URL("swarm.css", source), "utf8"),
      readFile(new URL("hive.css", source), "utf8"),
      readFile(new URL("index.html", consoleSource), "utf8"),
      readFile(new URL("styles.css", consoleSource), "utf8"),
    ]);
    const consoleMarkup = consoleHtml.match(/<!-- CONSOLE START -->([\s\S]*?)<!-- CONSOLE END -->/)?.[1].trim();
    if (!consoleMarkup?.startsWith('<div id="view-console" class="console-host">')) {
      throw new Error("Shared Console markup is missing its root.");
    }
    const renderTemplate = (tpl) => tpl.replace("<!-- CONSOLE MARKUP -->",
      () => consoleMarkup.replace('class="console-host"', 'class="console-host" hidden'));
    const http = await esbuild.build({
      absWorkingDir: fileURLToPath(source), nodePaths: resolved.nodeModulesDirs, entryPoints: ["http-entry.js"],
      bundle: true, format: "iife", minify: true, charset: "utf8", target: "es2022", metafile: true, write: false,
    });
    if (Object.keys(http.metafile.inputs).some((path) => /(?:@modelcontextprotocol|@cfworker|[/\\]zod)[/\\]/.test(path))) {
      throw new Error("MCP dependencies leaked into the HTTP UI.");
    }
    const bundledInputs = Object.keys(http.metafile.inputs).map((path) => path.replaceAll('\\', '/'));
    for (const required of ['magpie_plugin/ui/modules/console-controller.js', 'swarm/swarm-controller.js']) {
      if (!bundledInputs.some((path) => path.endsWith(required))) {
        throw new Error(`HTTP UI bundle is missing extracted module: ${required}`);
      }
    }
    const pkgs = await writeThirdPartyLicenses(resolved.nodeModulesDirs, resolved.packageDirs, http.metafile);
    const splitHtml = renderTemplate(template)
      .replace(/[ \t]*<meta\b(?=[^>]*\bhttp-equiv\s*=\s*(?:"content-security-policy"|'content-security-policy'|content-security-policy(?=[\s/>])))[^>]*>\r?\n?/gi, "")
      .replace(/<style>[\s\S]*?<\/style>/, '<link rel="stylesheet" href="./styles.css">')
      .replace('<script>/* SCRIPT */</script>', '<script defer src="./app.js"></script>');
    const splitCss = [styles, swarmCss, hiveCss, consoleCss].join("\n");
    await mkdir(httpOutput, { recursive: true });
    await Promise.all([
      writeFile(new URL("index.html", httpOutput), splitHtml.replace(/\r\n/g, "\n"), "utf8"),
      writeFile(new URL("styles.css", httpOutput), splitCss.replace(/\r\n/g, "\n"), "utf8"),
      writeFile(new URL("app.js", httpOutput), http.outputFiles[0].text, "utf8"),
    ]);
    console.log(`GemPT HTTP UI · ${Buffer.byteLength(splitHtml) + Buffer.byteLength(splitCss) + http.outputFiles[0].contents.length} bytes across HTML, CSS and JS · ${pkgs.length} third-party notices (${resolved.source})`);
  } finally {
    esbuild?.stop();
    await resolved.cleanup();
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  await buildHttpUi();
}
