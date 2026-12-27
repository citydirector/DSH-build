// patch-peers.mjs <workspace-root> <target-node_modules>
// deploy 会系统性漏掉 workspace 包之间的 peer 依赖（auto-install-peers 对 deploy 无效）。
// 本脚本遍历 workspace 全部 @deepseek-ai 包，把 target node_modules 里缺失的包补齐：
//   优先复制该包的 lib/ + package.json（build 产物已生成）；若源码缺 build 产物，
//   则从 hoisted 根 node_modules 兜底复制（hoisted 会把 workspace 包连同产物提升到根）。
//
// 关键坑：pnpm deploy 会把 workspace 包装成符号链接/联结点，而 Compress-Archive 打包时
// 不跟随符号链接，导致 schemastery 这类包在产物里消失（CI 上能解析、本地却 ERR_MODULE_NOT_FOUND）。
// 所以对已存在的表项：若是符号链接/联结点，删除并替换成真实副本（lib + package.json）。
//
// 最后校验：每个已部署的 @deepseek-ai 包要有清单（name 与目录一致）和声明的运行入口，其
// @deepseek-ai 依赖与必需 peer 能按 Node 规则解析到（含嵌套副本），否则抛错终止构建。
// 空目录不算包。第三方依赖由后续的 patch-dep.mjs 按种子校验，这里不查。
import { readdir, readFile, mkdir, stat, copyFile, rmdir, unlink } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { missingEntries, readManifest, resolvePackage } from './patch-dep.mjs';

const wsRoot = process.argv[2];
const target = process.argv[3];
if (!wsRoot || !target) {
  console.error('用法: patch-peers.mjs <workspace-root> <target-node_modules>');
  process.exit(2);
}
const hoistedNM = join(wsRoot, 'node_modules', '@deepseek-ai');

async function* walk(dir) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.name === 'node_modules') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.name === 'package.json') yield p;
  }
}

async function exists(p) { try { await stat(p); return true; } catch { return false; } }

async function copyDir(src, dst) {
  // 先列源目录再建目标：目标若经链接落回源目录内，也不会把新建的目录再复制一遍。
  const entries = await readdir(src, { withFileTypes: true });
  await mkdir(dst, { recursive: true });
  for (const e of entries) {
    const s = join(src, e.name), d = join(dst, e.name);
    if (e.isDirectory()) await copyDir(s, d);
    else await copyFile(s, d);
  }
}

// 链接本身要移除而不是跟随：Windows 的 rm(force) 对悬空联结点会因 lstat 失败而静默保留，
// 用 rmdir 移除目录联结点/目录符号链接；非 Windows 或文件符号链接用 unlink 移除链接本身。
async function removeLink(p) {
  if (process.platform !== 'win32') { await unlink(p); return; }
  try {
    await rmdir(p);
  } catch (error) {
    if (error.code !== 'ENOTDIR' && error.code !== 'EPERM') throw error;
    await unlink(p);
  }
}

// 1. 收集全部 workspace @deepseek-ai 包
const wsPkgs = new Map();
for (const base of ['vendor', 'packages', 'apps', 'native']) {
  const baseDir = join(wsRoot, base);
  for await (const pj of walk(baseDir)) {
    try {
      const pkg = JSON.parse(await readFile(pj, 'utf8'));
      if (pkg.name && pkg.name.startsWith('@deepseek-ai/')) wsPkgs.set(pkg.name, dirname(pj));
    } catch {}
  }
}

// 2. 补齐缺失的 workspace 包 + 把符号链接替换为真实副本
// Windows 联结点在 lstat 里会报成普通目录，但 readdir 的 Dirent 会标为符号链接。
// 目标目录只枚举一次，记下初始链接名；Windows 名称大小写不敏感，统一小写匹配。
// 非 ENOENT 的读取错误必须向上传递，不能当成“没有链接”而把不可判定的表项当普通目录。
const entryKey = (name) => (process.platform === 'win32' ? name.toLowerCase() : name);
let initialEntries;
try {
  initialEntries = await readdir(target, { withFileTypes: true });
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  initialEntries = [];
}
const linkedNames = new Set(
  initialEntries.filter((e) => e.isSymbolicLink()).map((e) => entryKey(e.name)),
);
let patched = 0;
const noBuild = [];
for (const pair of wsPkgs) {
  const name = pair[0], srcDir = pair[1];
  const short = name.slice('@deepseek-ai/'.length);
  const dstDir = join(target, short);

  // 带清单的真实目录保留（完整性在第 3 步查）；没有清单的目录按缺失处理，原地补齐。
  // 符号链接/联结点（含悬空的）→ 删除后重新生成真实副本（否则打包被跳过）
  if (linkedNames.has(entryKey(short))) {
    console.log(`[patch] ${short} 是符号链接，替换为真实副本`);
    await removeLink(dstDir);
  } else if (await exists(join(dstDir, 'package.json'))) {
    continue;
  }

  // 找 build 产物：先 ws 源码 lib，再 hoisted 根 node_modules
  let srcLib = join(srcDir, 'lib');
  let pkgSrc = srcDir;
  let viaHoisted = false;
  if (!(await exists(srcLib))) {
    const hoisted = join(hoistedNM, short);
    if (await exists(join(hoisted, 'lib'))) {
      srcLib = join(hoisted, 'lib');
      pkgSrc = hoisted;
      viaHoisted = true;
      console.log(`[patch] ${short} 使用 hoisted 兜底构建`);
    } else {
      noBuild.push(short);
      continue;
    }
  }

  await mkdir(dstDir, { recursive: true });
  await copyDir(srcLib, join(dstDir, 'lib'));
  const srcPj = join(pkgSrc, 'package.json');
  if (await exists(srcPj)) await copyFile(srcPj, join(dstDir, 'package.json'));
  patched++;
  console.log(`[patch] ${short}${viaHoisted ? ' [hoisted]' : ''}`);
}

// 3. 校验 @deepseek-ai 包与依赖完整性
const targetNM = dirname(target);
const problems = [];
const missing = new Set();
const queue = [];
for (const e of await readdir(target, { withFileTypes: true })) {
  if (e.name.startsWith('.') || !(e.isDirectory() || e.isSymbolicLink())) continue;
  queue.push({ dir: join(target, e.name), name: `@deepseek-ai/${e.name}` });
}
const visited = new Set(); // 依赖成环时靠它收敛
while (queue.length > 0) {
  const { dir, name } = queue.shift();
  if (visited.has(dir)) continue;
  visited.add(dir);
  let pkg;
  try { pkg = await readManifest(dir); } catch (error) { problems.push(`${name}: ${error.message}`); continue; }
  if (pkg === null) { problems.push(`${name}: 缺少 package.json`); continue; }
  if (pkg.name !== name) problems.push(`${name}: 清单 name 是 ${pkg.name ?? '(空)'}`);
  const absent = await missingEntries(dir, pkg);
  if (absent.length > 0) problems.push(`${name}: 缺少入口 ${absent.join(', ')}`);
  const peers = Object.keys(pkg.peerDependencies ?? {}).filter((d) => !pkg.peerDependenciesMeta?.[d]?.optional);
  for (const dep of new Set([...Object.keys(pkg.dependencies ?? {}), ...peers])) {
    if (!dep.startsWith('@deepseek-ai/')) continue;
    const found = await resolvePackage(dir, dep, targetNM);
    if (found !== null) queue.push({ dir: found, name: dep });
    else if (!pkg.optionalDependencies?.[dep]) missing.add(dep);
  }
}

console.log(`[patch] patched ${patched} packages`);
if (noBuild.length) {
  console.warn(`[patch] 警告: 以下 workspace 包在源码与 hoisted 均无 build 产物（可能为 demo/test 入口）: ${noBuild.join(', ')}`);
}
if (missing.size) problems.unshift(`部署缺失 @deepseek-ai 依赖: ${Array.from(missing).join(', ')}`);
if (problems.length) {
  throw new Error(`[patch] deploy/peers 补齐不完整，终止构建以免发布坏包：\n  ${problems.join('\n  ')}`);
}
