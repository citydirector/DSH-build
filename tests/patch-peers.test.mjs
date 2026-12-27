// patch-peers.test.mjs
// 验证 patch-peers.mjs 的两个关键行为：
//   1) 源码缺 build 产物时，能从 hoisted 根 node_modules 兜底补齐（schemastery 场景）。
//   2) 部署图里某 @deepseek-ai 依赖在所有来源都缺失时，终止构建（非零退出）+ 明确报错。
// 用独立临时 fixture 构造，不依赖真实上游；可本地跑，也可在 CI 里跑。
import { mkdtemp, writeFile, mkdir, rm, stat, symlink, readdir, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { closeSync, openSync, readFileSync } from 'node:fs';

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const script = join(repo, 'portable', 'patch-peers.mjs');

let failures = 0;
function ok(cond, msg) {
  if (cond) console.log('  ✅ ' + msg);
  else { console.error('  ❌ ' + msg); failures++; }
}

async function writeJson(p, obj) { await writeFile(p, JSON.stringify(obj, null, 2)); }

// fixture: ws 根 + hoisted 根 + 部署目标 target
//   root/node_modules/@deepseek-ai/<pkg>    hoisted 来源（含 lib）
//   root/vendor|packages/<pkg>               ws 源码（可缺 lib）
//   deploy/node_modules/@deepseek-ai/<pkg>   部署目标
async function fixture({ hoistedHas = true } = {}) {
  const base = await mkdtemp(join(tmpdir(), 'pp-'));
  await mkdir(join(base, 'root', 'node_modules', '@deepseek-ai'), { recursive: true });

  // hoisted 来源：schemastery 带 lib，cosmokit 带 lib
  const hoistedScope = join(base, 'root', 'node_modules', '@deepseek-ai');
  if (hoistedHas) {
    await mkdir(join(hoistedScope, 'schemastery', 'lib'), { recursive: true });
    await writeJson(join(hoistedScope, 'schemastery', 'package.json'), {
      name: '@deepseek-ai/schemastery', version: '3.18.1',
      main: 'lib/index.mjs', type: 'module',
    });
    await writeFile(join(hoistedScope, 'schemastery', 'lib', 'index.mjs'), 'export default {};\n');
  }
  await mkdir(join(hoistedScope, 'cosmokit', 'lib'), { recursive: true });
  await writeJson(join(hoistedScope, 'cosmokit', 'package.json'), {
    name: '@deepseek-ai/cosmokit', version: '1.0.0', main: 'lib/index.mjs', type: 'module',
  });
  await writeFile(join(hoistedScope, 'cosmokit', 'lib', 'index.mjs'), 'export default {};\n');

  // ws 源码：schemastery 无 lib（模拟 build:official 未产出），cosmokit 有 lib
  for (const [pkg, hasLib] of [['schemastery', false], ['cosmokit', true]]) {
    const dir = join(base, 'root', 'vendor', pkg);
    await mkdir(dir, { recursive: true });
    await writeJson(join(dir, 'package.json'), {
      name: '@deepseek-ai/' + pkg, version: '1.0.0', main: 'lib/index.mjs', type: 'module',
    });
    if (hasLib) {
      await mkdir(join(dir, 'lib'), { recursive: true });
      await writeFile(join(dir, 'lib', 'index.mjs'), 'export default {};\n');
    }
  }

  // ws 源码：dsh-system-prompt（声明依赖 schemastery，peer 依赖 cosmokit）
  const spDir = join(base, 'root', 'packages', 'dsh-system-prompt');
  await mkdir(spDir, { recursive: true });
  await writeJson(join(spDir, 'package.json'), {
    name: '@deepseek-ai/dsh-system-prompt', version: '1.0.0',
    dependencies: { '@deepseek-ai/schemastery': 'workspace:^' },
    peerDependencies: { '@deepseek-ai/cosmokit': 'workspace:^' },
  });

  // 部署目标：已有 dsh-system-prompt，缺 schemastery / cosmokit
  const deployScope = join(base, 'deploy', 'node_modules', '@deepseek-ai');
  await mkdir(join(deployScope, 'dsh-system-prompt'), { recursive: true });
  await writeJson(join(deployScope, 'dsh-system-prompt', 'package.json'), {
    name: '@deepseek-ai/dsh-system-prompt', version: '1.0.0',
    dependencies: { '@deepseek-ai/schemastery': 'workspace:^' },
  });

  return { base, wsRoot: join(base, 'root'), target: deployScope };
}

// 输出走文件句柄而不是管道：受限环境下管道式 spawn 会 EPERM。
async function runScript(wsRoot, target) {
  const log = join(dirname(wsRoot), 'run.log');
  const fd = openSync(log, 'w');
  const r = spawnSync(process.execPath, [script, wsRoot, target], { stdio: ['ignore', fd, fd], timeout: 60000 });
  closeSync(fd);
  const out = readFileSync(log, 'utf8');
  return { code: r.status, out, err: '' };
}
async function existsDir(p) { try { await stat(p); return true; } catch { return false; } }
// 联结点在 lstat 里可能报成普通目录；父目录的 Dirent 能可靠识别联结点与符号链接。
async function isLinked(parent, name) {
  const entries = await readdir(parent, { withFileTypes: true });
  return entries.some((e) => e.name === name && e.isSymbolicLink());
}

// ---- 场景 1：schemastery 在 hoisted 有 lib，源码无 lib → 兜底补齐，构建通过 ----
{
  const f = await fixture({ hoistedHas: true });
  const r = await runScript(f.wsRoot, f.target);
  ok(r.code === 0, '场景1: hoisted 兜底补齐后构建通过 (exit 0)');
  ok(await existsDir(join(f.target, 'schemastery', 'lib', 'index.mjs')),
      '场景1: schemastery 被复制到部署目标');
  ok(r.out.includes('hoisted'), '场景1: 日志标注使用 hoisted 兜底');
  await rm(f.base, { recursive: true, force: true });
}

// ---- 场景 2：schemastery 所有来源都缺 → 终止构建（非零退出 + 明确报错）----
{
  const f = await fixture({ hoistedHas: false });
  const r = await runScript(f.wsRoot, f.target);
  ok(r.code !== 0, '场景2: schemastery 无来源时构建失败 (非零退出)');
  ok((r.out + r.err).includes('schemastery'), '场景2: 报错提到缺失的 schemastery');
  ok((r.out + r.err).includes('缺失') || (r.out + r.err).includes('终止构建'),
      '场景2: 报错信息明确（缺依赖→终止构建）');
  await rm(f.base, { recursive: true, force: true });
}

// ---- 场景 3：目标已具备全部 @deepseek-ai 依赖 → 直接通过、不误报 ----
{
  const f = await fixture({ hoistedHas: true });
  // 让目标自足：添上 schemastery & cosmokit
  await mkdir(join(f.target, 'schemastery', 'lib'), { recursive: true });
  await writeFile(join(f.target, 'schemastery', 'lib', 'index.mjs'), 'export default {};\n');
  await writeFile(join(f.target, 'schemastery', 'lib', 'sentinel.txt'), 'sentinel\n');
  await writeJson(join(f.target, 'schemastery', 'package.json'), {
    name: '@deepseek-ai/schemastery', version: '3.18.1', main: 'lib/index.mjs', type: 'module',
  });
  await mkdir(join(f.target, 'cosmokit', 'lib'), { recursive: true });
  await writeFile(join(f.target, 'cosmokit', 'lib', 'index.mjs'), 'export default {};\n');
  await writeJson(join(f.target, 'cosmokit', 'package.json'), {
    name: '@deepseek-ai/cosmokit', version: '1.0.0', main: 'lib/index.mjs', type: 'module',
  });

  const r = await runScript(f.wsRoot, f.target);
  ok(r.code === 0, '场景3: 目标自足时构建通过 (exit 0)');
  // 已存在的包不应被重复覆盖（哨兵文件应保留）
  ok(await existsDir(join(f.target, 'schemastery', 'lib', 'sentinel.txt')),
      '场景3: 已存在的 schemastery 未被重复覆盖');
  await rm(f.base, { recursive: true, force: true });
}

// ---- 场景 4：目标里的 @deepseek-ai 包是符号链接 → 替换成真实副本（防打包被跳过）----
{
  const f = await fixture({ hoistedHas: true });
  // ws 源码给 schemastery 补上 lib（这样 patch-peers 能重新生成真实副本）
  const srcSche = join(f.wsRoot, 'vendor', 'schemastery');
  await mkdir(join(srcSche, 'lib'), { recursive: true });
  await writeFile(join(srcSche, 'lib', 'index.mjs'), 'export default {};\n');
  // 目标里 schemastery 建为【符号链接】指向源码（模拟 pnpm deploy 的联结点）
  const targetSche = join(f.target, 'schemastery');
  await symlink(join(srcSche, 'lib'), targetSche, 'junction');
  // 目标里其他依赖保持自足，单独验证 schemastery 从链接变真实
  await mkdir(join(f.target, 'cosmokit', 'lib'), { recursive: true });
  await writeFile(join(f.target, 'cosmokit', 'lib', 'index.mjs'), 'export default {};\n');
  await writeJson(join(f.target, 'cosmokit', 'package.json'), {
    name: '@deepseek-ai/cosmokit', version: '1.0.0', main: 'lib/index.mjs', type: 'module',
  });

  const r = await runScript(f.wsRoot, f.target);
  ok(r.code === 0, '场景4: 符号链接替换为真实副本后构建通过 (exit 0)');
  ok(r.out.includes('符号链接'), '场景4: 日志标注替换符号链接');
  ok(!(await isLinked(f.target, 'schemastery')), '场景4: schemastery 已不再是符号链接/联结点');
  ok(await existsDir(join(targetSche, 'lib', 'index.mjs')), '场景4: 真实副本含 lib 产物');
  ok(await existsDir(join(targetSche, 'package.json')), '场景4: 真实副本含 package.json');
  ok((await realpath(targetSche)) !== (await realpath(join(srcSche, 'lib'))),
      '场景4: 目标不再指向源码目录');
  ok(!(await existsDir(join(srcSche, 'lib', 'lib'))) && !(await existsDir(join(srcSche, 'lib', 'package.json'))),
      '场景4: 未通过联结点写回源码目录');
  await rm(f.base, { recursive: true, force: true });
}

// ---- 场景 4b：链接目标带现成清单（Windows 上目录名大小写不同）→ 仍替换 ----
{
  const f = await fixture({ hoistedHas: true });
  const srcSche = join(f.wsRoot, 'vendor', 'schemastery');
  await mkdir(join(srcSche, 'lib'), { recursive: true });
  await writeFile(join(srcSche, 'lib', 'index.mjs'), 'export default {};\n');
  const linkName = process.platform === 'win32' ? 'ScheMastery' : 'schemastery';
  const targetSche = join(f.target, linkName);
  // 联结点指向含 package.json 与 lib 的源码目录：只看清单存在的旧逻辑会 continue 留下链接
  await symlink(srcSche, targetSche, 'junction');
  const r = await runScript(f.wsRoot, f.target);
  ok(r.code === 0, '场景4b: 带现成清单的链接仍替换后构建通过 (exit 0)');
  ok(r.out.includes('符号链接'), '场景4b: 日志标注替换符号链接');
  ok(!(await isLinked(f.target, 'schemastery')), '场景4b: 不再是指向带清单目录的链接');
  ok(await existsDir(join(f.target, 'schemastery', 'lib', 'index.mjs')), '场景4b: 真实副本含 lib 产物');
  ok(await existsDir(join(f.target, 'schemastery', 'package.json')), '场景4b: 真实副本含 package.json');
  ok((await realpath(join(f.target, 'schemastery'))) !== (await realpath(srcSche)),
      '场景4b: 目标不再指向带清单的源码目录');
  ok(!(await existsDir(join(srcSche, 'lib', 'lib'))) && await existsDir(join(srcSche, 'lib', 'index.mjs')),
      '场景4b: 源码目录保持原样');
  await rm(f.base, { recursive: true, force: true });
}

// ---- 场景 4c：悬空联结点 → 仍替换为真实副本 ----
{
  const f = await fixture({ hoistedHas: true });
  const srcSche = join(f.wsRoot, 'vendor', 'schemastery');
  await mkdir(join(srcSche, 'lib'), { recursive: true });
  await writeFile(join(srcSche, 'lib', 'index.mjs'), 'export default {};\n');
  const targetSche = join(f.target, 'schemastery');
  const gone = join(f.base, 'gone-target');
  await mkdir(gone);
  await symlink(gone, targetSche, 'junction');
  await rm(gone, { recursive: true, force: true }); // 目标已删除，联结点悬空
  const r = await runScript(f.wsRoot, f.target);
  ok(r.code === 0, '场景4c: 悬空联结点替换为真实副本后构建通过 (exit 0)');
  ok(r.out.includes('符号链接'), '场景4c: 日志标注替换符号链接');
  ok(!(await isLinked(f.target, 'schemastery')), '场景4c: 悬空联结点已被真实目录取代');
  ok(await existsDir(join(targetSche, 'lib', 'index.mjs')), '场景4c: 真实副本含 lib 产物');
  ok(await existsDir(join(targetSche, 'package.json')), '场景4c: 真实副本含 package.json');
  await rm(f.base, { recursive: true, force: true });
}

// ---- 场景 5：完整性校验的应拒绝与应通过 ----
/** 在自足的目标上改一处，返回脚本结果。 */
async function withTarget(mutate) {
  const f = await fixture({ hoistedHas: true });
  const r0 = await runScript(f.wsRoot, f.target);
  if (r0.code !== 0) throw new Error(r0.out);
  await mutate(f);
  const r = await runScript(f.wsRoot, f.target);
  await rm(f.base, { recursive: true, force: true });
  return r;
}
async function addPackage(dir, name, extra = {}) {
  await mkdir(join(dir, 'lib'), { recursive: true });
  await writeFile(join(dir, 'lib', 'index.mjs'), 'export default {};\n');
  await writeJson(join(dir, 'package.json'), { name, version: '1.0.0', main: 'lib/index.mjs', ...extra });
}

{
  const r = await withTarget((f) => mkdir(join(f.target, 'ghost')));
  ok(r.code !== 0 && r.out.includes('ghost'), '场景5: 无来源的空目录被拒绝');
}
{
  const r = await withTarget(async (f) => {
    await rm(join(f.target, 'cosmokit'), { recursive: true, force: true });
    await mkdir(join(f.target, 'cosmokit'));
  });
  ok(r.code === 0 && r.out.includes('[patch] cosmokit'), '场景5: 有来源的空目录被补齐');
}
{
  const r = await withTarget((f) => rm(join(f.target, 'cosmokit', 'lib', 'index.mjs')));
  ok(r.code !== 0 && r.out.includes('lib/index.mjs'), '场景5: 缺入口文件被拒绝');
}
{
  const r = await withTarget((f) => writeFile(join(f.target, 'cosmokit', 'package.json'), '{'));
  ok(r.code !== 0 && r.out.includes('JSON'), '场景5: 损坏的清单被拒绝');
}
{
  const r = await withTarget((f) => addPackage(join(f.target, 'alias'), '@deepseek-ai/other'));
  ok(r.code !== 0 && r.out.includes('name'), '场景5: 清单名与目录不符被拒绝');
}
{
  const r = await withTarget((f) => addPackage(join(f.target, 'sub'), '@deepseek-ai/sub', {
    exports: { '.': './lib/index.mjs', './x': './lib/x.mjs' },
  }));
  ok(r.code !== 0 && r.out.includes('lib/x.mjs'), '场景5: 缺失的 lib 子路径入口被拒绝');
}
{
  const r = await withTarget((f) => addPackage(join(f.target, 'peer'), '@deepseek-ai/peer', {
    peerDependencies: { '@deepseek-ai/nowhere': '*' },
  }));
  ok(r.code !== 0 && r.out.includes('nowhere'), '场景5: 缺失的必需 peer 被拒绝');
}
{
  const r = await withTarget(async (f) => {
    const dir = join(f.target, 'a');
    await addPackage(dir, '@deepseek-ai/a', {
      exports: {
        '.': { types: './lib/types/none.d.ts', default: './lib/index.mjs' },
        './cordis.patch.yml': './cordis.patch.yml',
      },
      dependencies: { '@deepseek-ai/b': '*', '@deepseek-ai/nested': '*' },
      peerDependencies: { '@deepseek-ai/nowhere': '*' },
      peerDependenciesMeta: { '@deepseek-ai/nowhere': { optional: true } },
    });
    await addPackage(join(f.target, 'b'), '@deepseek-ai/b', { dependencies: { '@deepseek-ai/a': '*' } });
    await addPackage(join(dir, 'node_modules', '@deepseek-ai', 'nested'), '@deepseek-ai/nested');
  });
  ok(r.code === 0, '场景5: 循环依赖、嵌套副本、types/资源子路径、可选 peer 不误报' + (r.code === 0 ? '' : r.out));
}

console.log(failures === 0 ? '\n✅ 全部通过' : `\n❌ ${failures} 个失败`);
process.exit(failures === 0 ? 0 : 1);
