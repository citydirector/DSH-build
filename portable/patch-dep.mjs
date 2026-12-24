// patch-dep.mjs <root-node_modules> <target-node_modules> <seed-dep...>
// pnpm deploy 会漏掉 workspace 包的 registry 依赖（实测 cordis-plugin-hmr 的
// @babel/code-frame 没被带上）。本脚本从种子出发走依赖闭包，缺的从 root node_modules 复制到 target。
//
// 目标里**已经存在**的包同样要校验：清单、运行入口，以及它的必需依赖能否按 Node 的向上查找规则
// 解析到。目录在不代表包完整 —— 半截目录、deploy 只带了种子没带依赖，都会在用户机器上才报错。
//   - 只走种子可达的包。patch-peers 会把全部 workspace 包拷进 target，其中很多（demo、test、IM）
//     的依赖本来就不随包，全量扫描必然误报。
//   - workspace 包（@deepseek-ai/* 或 workspace: 协议）作为传递依赖时由 patch-peers 带，这里只要求
//     在 target 可解析，不从 root 复制（root 里是指向源码树的链接）。
//   - optionalDependencies 在 target 与 root 都没有时跳过（跨平台原生包）；os/cpu 不匹配的包不查入口。
//   - 第三方必需 peer 两边都没有时只告警（npm 生态里常见未声明 optional 的可选 peer）。
//
// 种子还要**声明进 target 的 package.json**：dsh 判断"哪些包能被 profile 的插件行解析"时，看的是
// 安装清单的 dependencies ∪ peerDependencies（dsh-app-boot）。只拷文件不声明，插件行整套消失，
// stderr 只有一句 "failed to import"。
//
// 用法: node patch-dep.mjs <root-node_modules> <target-node_modules> <seed-dep...>
import { readFile, mkdir, stat, readdir, copyFile, writeFile, realpath } from 'node:fs/promises';
import { join, dirname, basename, resolve } from 'node:path';

const isFile = async (p) => { try { return (await stat(p)).isFile(); } catch { return false; } };

/** 读包清单。不存在返回 null；存在但读不动或不是对象就抛错。 */
export async function readManifest(dir) {
  let text;
  try { text = await readFile(join(dir, 'package.json'), 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
  let pkg;
  try { pkg = JSON.parse(text.replace(/^\uFEFF/, '')); }
  catch (error) { throw new Error(`${join(dir, 'package.json')} 不是合法 JSON：${error.message}`); }
  if (pkg === null || typeof pkg !== 'object') throw new Error(`${join(dir, 'package.json')} 不是清单对象`);
  return pkg;
}

/**
 * 按 Node 的向上查找解析包目录（只认带清单的目录），不越过 nodeModules 的父目录。
 * @returns {Promise<string|null>}
 */
export async function resolvePackage(fromDir, name, nodeModules) {
  const stop = dirname(resolve(nodeModules));
  for (let dir = resolve(fromDir); ; dir = dirname(dir)) {
    if (basename(dir) !== 'node_modules') {
      const candidate = join(dir, 'node_modules', ...name.split('/'));
      if (await isFile(join(candidate, 'package.json'))) return candidate;
    }
    if (dir === stop || dirname(dir) === dir) break;
  }
  const top = join(resolve(nodeModules), ...name.split('/'));
  return (await isFile(join(top, 'package.json'))) ? top : null;
}

/** 按 Node 的条件导出规则取目标；types 之类不在条件集里的键自然被忽略。 */
function pickTarget(value, conditions) {
  if (typeof value === 'string' || value === null) return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      const picked = pickTarget(item, conditions);
      if (typeof picked === 'string') return picked;
    }
    return undefined;
  }
  for (const [key, child] of Object.entries(value)) {
    if (!conditions.has(key)) continue;
    const picked = pickTarget(child, conditions);
    if (picked !== undefined) return picked;
  }
  return undefined;
}

const platformMismatch = (list, current) => Array.isArray(list) && list.length > 0 &&
  (list.includes(`!${current}`) || (list.some((v) => !v.startsWith('!')) && !list.includes(current)));
export const foreignPlatform = (pkg) =>
  platformMismatch(pkg.os, process.platform) || platformMismatch(pkg.cpu, process.arch);

/**
 * 返回清单声明了、磁盘上却没有的运行入口。
 * 根入口（exports "." 或 main）必查；其余子路径和 bin 只查 lib/ 下的构建产物 ——
 * patch-peers 只复制 lib/ 与清单，包根的 yml、locale 等资源缺席是既有布局。
 */
export async function missingEntries(dir, pkg) {
  if (foreignPlatform(pkg)) return [];
  const missing = new Set();
  const isBuildOutput = (t) => /^(\.\/)?lib\//.test(t);
  const need = async (target) => { if (!(await isFile(join(dir, target)))) missing.add(target); };
  const exp = pkg.exports;
  if (exp !== undefined && exp !== null) {
    const bySubpath = typeof exp === 'object' && !Array.isArray(exp) && Object.keys(exp).some((k) => k.startsWith('.'));
    for (const [subpath, value] of Object.entries(bySubpath ? exp : { '.': exp })) {
      if (subpath.includes('*')) continue;
      for (const mode of ['import', 'require']) {
        const target = pickTarget(value, new Set(['node', mode, 'default']));
        if (typeof target !== 'string' || target.includes('*') || target.endsWith('/')) continue;
        if (subpath === '.' || isBuildOutput(target)) await need(target);
      }
    }
  } else if (typeof pkg.main === 'string' && pkg.main !== '') {
    const candidates = ['', '.js', '.json', '.node', '/index.js', '/index.json', '/index.node']
      .map((suffix) => join(dir, pkg.main) + suffix)
      .concat(['index.js', 'index.json', 'index.node'].map((f) => join(dir, f)));
    let found = false;
    for (const c of candidates) if (await isFile(c)) { found = true; break; }
    if (!found) missing.add(pkg.main);
  }
  const bins = typeof pkg.bin === 'string' ? [pkg.bin] : Object.values(pkg.bin ?? {});
  for (const target of bins) if (isBuildOutput(target)) await need(target);
  return [...missing];
}

async function copyDir(src, dst, ancestors = new Set()) {
  const real = await realpath(src);
  if (ancestors.has(real)) return; // 链接指回祖先目录
  ancestors.add(real);
  const entries = await readdir(src, { withFileTypes: true });
  await mkdir(dst, { recursive: true });
  for (const e of entries) {
    const s = join(src, e.name), d = join(dst, e.name);
    const directory = e.isSymbolicLink() ? (await stat(s)).isDirectory() : e.isDirectory();
    if (directory) await copyDir(s, d, ancestors);
    else await copyFile(s, d);
  }
  ancestors.delete(real);
}

async function main(rootArg, targetArg, seeds) {
  if (!rootArg || !targetArg || seeds.length === 0) {
    throw new Error('用法: patch-dep.mjs <root-node_modules> <target-node_modules> <seed-dep...>');
  }
  const rootNM = resolve(rootArg);
  const targetNM = resolve(targetArg);
  /** 目标安装的清单：dsh 就是照它决定哪些包可被插件行解析。 */
  const targetManifestPath = join(targetNM, '..', 'package.json');
  let copied = 0;
  const visited = new Set();
  const queue = [];
  const problems = [];

  /** 把 root 里的包复制到 target，返回目标目录。 */
  async function install(source, destination, name) {
    await copyDir(source, destination);
    copied++;
    console.log(`[dep] ${name}`);
    return destination;
  }

  for (const name of seeds) {
    const rel = name.split('/');
    let dir = join(targetNM, ...rel);
    let source = join(rootNM, ...rel);
    let fresh = false;
    if (!(await isFile(join(dir, 'package.json')))) {
      if (!(await isFile(join(source, 'package.json')))) {
        throw new Error(`patch-dep: 种子 ${name} 在 ${targetNM} 里不完整或缺失，在 ${rootNM} 里也不存在（或没有清单）。` +
          '它本该由 install 装上、或被这一步之前的某个环节带进来。');
      }
      dir = await install(source, dir, name);
      fresh = true;
    }
    queue.push({ dir, name, source, fresh, chain: name });
  }

  while (queue.length > 0) {
    const { dir, name, source, fresh, chain } = queue.shift();
    if (visited.has(dir)) continue;
    visited.add(dir);
    const pkg = await readManifest(dir);
    if (pkg === null) { problems.push(`${chain}: 缺少 package.json`); continue; }
    if (typeof pkg.name !== 'string' || pkg.name === '') problems.push(`${chain}: 清单没有 name`);
    const absent = await missingEntries(dir, pkg);
    if (absent.length > 0) problems.push(`${chain}: 缺少入口 ${absent.join(', ')}`);

    // root 里与本目录对应的位置，用来解析"root 里这个包实际用的是哪份依赖"。
    let sourceDir = join(rootNM, dir.slice(targetNM.length + 1));
    if ((await readManifest(sourceDir))?.version !== pkg.version) sourceDir = source;

    const optional = pkg.optionalDependencies ?? {};
    const edges = new Map();
    for (const [d, spec] of Object.entries(pkg.peerDependencies ?? {})) {
      if (!pkg.peerDependenciesMeta?.[d]?.optional) edges.set(d, { spec, kind: 'peer' });
    }
    for (const [d, spec] of Object.entries(pkg.dependencies ?? {})) edges.set(d, { spec, kind: 'required' });
    for (const [d, spec] of Object.entries(optional)) edges.set(d, { spec, kind: 'optional' });

    for (const [d, { spec, kind }] of edges) {
      const workspace = d.startsWith('@deepseek-ai/') || String(spec).startsWith('workspace:');
      let found = await resolvePackage(dir, d, targetNM);
      const rootFound = workspace ? null : await resolvePackage(sourceDir, d, rootNM);
      let copiedNow = false;
      // 刚从 root 复制来的包，若 target 提升层放着另一个版本，就把 root 用的那份嵌套进来。
      const wrongVersion = found !== null && fresh && rootFound !== null &&
        (await readManifest(found)).version !== (await readManifest(rootFound)).version;
      if ((found === null || wrongVersion) && rootFound !== null) {
        const hoisted = !wrongVersion && rootFound === join(rootNM, ...d.split('/'));
        const destination = join(hoisted ? targetNM : join(dir, 'node_modules'), ...d.split('/'));
        found = await install(rootFound, destination, d);
        copiedNow = true;
      }
      if (found === null) {
        if (kind === 'optional') console.log(`[dep] 可选依赖 ${d} 不在本平台安装结果里，跳过`);
        else if (kind === 'peer' && !workspace) console.warn(`[dep] ${chain}: peer ${d} 未安装，跳过`);
        else problems.push(`${chain}: ${kind === 'peer' ? 'peer ' : ''}依赖 ${d} 缺失`);
        continue;
      }
      queue.push({ dir: found, name: d, source: rootFound ?? found, fresh: copiedNow || (fresh && found.startsWith(dir)), chain: `${chain} > ${d}` });
    }
  }
  console.log(`[dep] copied ${copied} packages, checked ${visited.size}`);
  if (problems.length > 0) throw new Error(`patch-dep: 依赖不完整，终止构建：\n  ${problems.join('\n  ')}`);

  // 声明种子（文件是这次拷的、还是 patch-peers 拷进来的 workspace 包，都要声明）。
  let manifest;
  try {
    manifest = JSON.parse(await readFile(targetManifestPath, 'utf8'));
  } catch (error) {
    throw new Error(`patch-dep: 读不到目标清单 ${targetManifestPath}（没有它，插件行会被判未安装）：${error.message}`);
  }
  if (manifest.dependencies === undefined || typeof manifest.dependencies !== 'object' || manifest.dependencies === null) {
    throw new Error(`patch-dep: ${targetManifestPath} 没有 dependencies 对象，上游改了结构？`);
  }
  const declared = [];
  for (const name of seeds) {
    if (manifest.dependencies[name] !== undefined) continue;
    const pkg = await readManifest(join(targetNM, ...name.split('/')));
    if (typeof pkg?.version !== 'string' || pkg.version === '') {
      throw new Error(`patch-dep: ${name} 的清单没有 version，无法声明（不用通配版本糊过去）`);
    }
    manifest.dependencies[name] = pkg.version;
    declared.push(`${name}@${pkg.version}`);
  }
  if (declared.length > 0) {
    await writeFile(targetManifestPath, JSON.stringify(manifest, null, 2) + '\n');
    console.log(`[dep] declared in ${targetManifestPath}: ${declared.join(', ')}`);
  } else {
    console.log(`[dep] already declared: ${seeds.join(', ')}`);
  }
}

// patch-peers.mjs 导入本文件的校验函数，只有直接运行时才执行。
if (/(^|[\\/])patch-dep(\.mjs)?$/i.test(process.argv[1] ?? '')) {
  await main(process.argv[2], process.argv[3], process.argv.slice(4));
}
