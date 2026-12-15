import { access, cp, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const hubRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const clientDir = path.resolve(hubRoot, "../client");
const downloadDir = path.join(hubRoot, "assets", "download");
const pkg = JSON.parse(await readFile(path.join(hubRoot, "package.json"), "utf8"));
const version = pkg.version;
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(version)) {
  console.error(`package.json version 无效: ${version}`);
  process.exit(1);
}

const clientSrc = path.join(clientDir, "crabteam-client.js");
const webuiSrc = path.join(clientDir, "webui.html");
const skillSrc = path.join(clientDir, "SKILL.md");
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

async function loadBuiltinSkills() {
  const root = path.join(clientDir, "skills");
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    console.error("缺少 client/skills");
    process.exit(1);
  }
  const skills = {};
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!SKILL_NAME.test(entry.name)) {
      console.error(`skill 目录名无效: ${entry.name}`);
      process.exit(1);
    }
    const text = await readFile(path.join(root, entry.name, "SKILL.md"), "utf8");
    if (!text.startsWith("---\n") || !text.includes(`name: ${entry.name}\n`)) {
      console.error(`SKILL.md 格式无效: ${entry.name}`);
      process.exit(1);
    }
    skills[entry.name] = text;
  }
  if (!Object.keys(skills).length) {
    console.error("没有内置 skill");
    process.exit(1);
  }
  return Object.fromEntries(Object.entries(skills).sort(([a], [b]) => a.localeCompare(b)));
}
for (const file of [clientSrc, webuiSrc, skillSrc]) {
  try {
    await access(file);
  } catch {
    const rel = path.relative(path.resolve(hubRoot, ".."), file);
    console.error(file === webuiSrc ? `缺少 ${rel}，先构建 webui` : `缺少 ${rel}`);
    process.exit(1);
  }
}
const skill = await readFile(skillSrc, "utf8");
if (!skill.includes("version: __VERSION__")) {
  console.error("SKILL.md 缺少 version: __VERSION__");
  process.exit(1);
}
const published = skill.replaceAll("__VERSION__", version);
if (published.includes("__VERSION__")) {
  console.error("SKILL.md 仍有未替换的 __VERSION__");
  process.exit(1);
}

await mkdir(downloadDir, { recursive: true });

const clientName = `crabteam-client-${version}.js`;
const webuiName = `webui-${version}.html`;
for (const name of await readdir(downloadDir)) {
  const staleClient = (name === "crabteam-client.js" || /^crabteam-client-.*\.js$/.test(name)) && name !== clientName;
  const staleWebui = (name === "webui.html" || /^webui-.*\.html$/.test(name)) && name !== webuiName;
  if (staleClient || staleWebui || name.endsWith(".tmp")) await rm(path.join(downloadDir, name), { force: true });
}

async function publishFile(src, dest) {
  const tmp = `${dest}.${process.pid}.tmp`;
  try {
    await cp(src, tmp);
    await rename(tmp, dest);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

async function publishText(dest, text) {
  const tmp = `${dest}.${process.pid}.tmp`;
  try {
    await writeFile(tmp, text);
    await rename(tmp, dest);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

const clientText = await readFile(clientSrc, "utf8");
const marker = "/*__BUILTIN_SKILLS__*/ null";
if (clientText.split(marker).length !== 2) {
  console.error("crabteam-client.js 内置 skill 占位数量不对");
  process.exit(1);
}
const skillsJson = JSON.stringify(await loadBuiltinSkills());
// String.prototype.replace 会把字符串参数里的 $`/$'/$& 解析为替换占位符，SKILL.md 含正则 $ 时会破坏产物语法，必须传函数。
const builtClient = clientText.replace(marker, () => skillsJson);
new vm.Script(builtClient.replace(/^#!.*\n/, ""), { filename: clientName });
await publishText(path.join(downloadDir, clientName), builtClient);
await publishFile(webuiSrc, path.join(downloadDir, webuiName));
await publishText(path.join(downloadDir, "SKILL.md"), published);
