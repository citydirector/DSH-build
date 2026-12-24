// patch-dep.test.mjs
// 验证 patch-dep.mjs：依赖闭包校验与补齐、拒绝不完整的包，且不因无关包或平台包误报。
import test from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const script = join(dirname(dirname(fileURLToPath(import.meta.url))), 'portable', 'patch-dep.mjs');

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'pd-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'root', 'node_modules');
  const target = join(base, 'app', 'node_modules');
  mkdirSync(root, { recursive: true });
  mkdirSync(target, { recursive: true });
  writeFileSync(join(base, 'app', 'package.json'), JSON.stringify({ name: 'app', dependencies: {} }));
  const run = (...seeds) => {
    const log = join(base, 'run.log');
    const fd = openSync(log, 'w');
    const r = spawnSync(process.execPath, [script, root, target, ...seeds], { stdio: ['ignore', fd, fd], timeout: 60000 });
    closeSync(fd);
    return { status: r.status, out: readFileSync(log, 'utf8') };
  };
  return { base, root, target, run };
}

/** 写一个带默认入口的最小包；extra 覆盖清单字段。 */
function pkg(nodeModules, name, extra = {}, { entry = true } = {}) {
  const dir = join(nodeModules, ...name.split('/'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', ...extra }));
  if (entry) writeFileSync(join(dir, 'index.js'), '');
  return dir;
}

test('补齐闭包并声明种子，再跑一次是空操作', (t) => {
  const f = fixture(t);
  pkg(f.root, 'seed', { dependencies: { a: '^1' } });
  pkg(f.root, 'a', { dependencies: { seed: '^1' } }); // 成环
  const first = f.run('seed');
  assert.equal(first.status, 0, first.out);
  assert.ok(existsSync(join(f.target, 'a', 'index.js')));
  const manifest = readFileSync(join(f.base, 'app', 'package.json'), 'utf8');
  assert.equal(JSON.parse(manifest).dependencies.seed, '1.0.0');
  const second = f.run('seed');
  assert.equal(second.status, 0, second.out);
  assert.match(second.out, /copied 0 packages/);
  assert.equal(readFileSync(join(f.base, 'app', 'package.json'), 'utf8'), manifest);
});

test('目标里已有种子时仍补齐它缺的传递依赖', (t) => {
  const f = fixture(t);
  for (const nm of [f.root, f.target]) pkg(nm, 'seed', { dependencies: { a: '^1' } });
  pkg(f.root, 'a', { dependencies: { b: '^1' } });
  pkg(f.root, 'b');
  const r = f.run('seed');
  assert.equal(r.status, 0, r.out);
  assert.ok(existsSync(join(f.target, 'b', 'package.json')));
});

test('没有清单的目录按缺失处理：root 有就补齐，没有就失败', (t) => {
  const f = fixture(t);
  mkdirSync(join(f.target, 'seed'));
  const bad = f.run('seed');
  assert.notEqual(bad.status, 0);
  assert.match(bad.out, /seed/);
  pkg(f.root, 'seed');
  assert.equal(f.run('seed').status, 0);
});

test('必需依赖两边都缺、或入口缺失时失败且不声明', (t) => {
  const f = fixture(t);
  pkg(f.target, 'seed', { dependencies: { gone: '^1' } });
  pkg(f.target, 'broken', { main: 'lib/main.js' }, { entry: false });
  pkg(f.target, 'esm', { exports: { '.': { types: './index.js', import: './lib/x.mjs' } } });
  const r = f.run('seed', 'broken', 'esm');
  assert.notEqual(r.status, 0);
  assert.match(r.out, /gone/);
  assert.match(r.out, /lib\/main\.js/);
  assert.match(r.out, /lib\/x\.mjs/);
  assert.deepEqual(JSON.parse(readFileSync(join(f.base, 'app', 'package.json'), 'utf8')).dependencies, {});
});

test('缺席的可选包、异平台包、纯类型导出、无关坏包都不误报', (t) => {
  const f = fixture(t);
  const other = process.platform === 'win32' ? 'linux' : 'win32';
  pkg(f.target, 'seed', {
    dependencies: { native: '^1', types: '^1' },
    optionalDependencies: { native: '^1', absent: '^1' },
    peerDependencies: { loose: '^1' },
  });
  pkg(f.target, 'native', { os: [other], main: 'bin/addon.node' }, { entry: false });
  pkg(f.target, 'types', { exports: { '.': { types: './index.d.ts' } } }, { entry: false });
  pkg(f.target, 'unrelated', { dependencies: { nothing: '^1' } });
  const r = f.run('seed');
  assert.equal(r.status, 0, r.out);
});

test('workspace 依赖只认 target，不从 root 复制', (t) => {
  const f = fixture(t);
  pkg(f.target, 'seed', { dependencies: { '@deepseek-ai/x': '^1', local: 'workspace:^' } });
  pkg(f.root, '@deepseek-ai/x');
  pkg(f.root, 'local');
  const r = f.run('seed');
  assert.notEqual(r.status, 0);
  assert.match(r.out, /@deepseek-ai\/x/);
  assert.match(r.out, /local/);
  assert.ok(!existsSync(join(f.target, 'local')));
});

test('root 的嵌套依赖与版本分叉放进父包的 node_modules', (t) => {
  const f = fixture(t);
  const a = pkg(f.root, 'seed', { dependencies: { nested: '^1', forked: '^2' } });
  pkg(join(a, 'node_modules'), 'nested');
  pkg(f.root, 'forked', { version: '2.0.0' });
  pkg(f.target, 'forked', { version: '1.0.0' });
  const r = f.run('seed');
  assert.equal(r.status, 0, r.out);
  const nm = join(f.target, 'seed', 'node_modules');
  assert.ok(existsSync(join(nm, 'nested', 'package.json')));
  assert.equal(JSON.parse(readFileSync(join(nm, 'forked', 'package.json'), 'utf8')).version, '2.0.0');
});

test('已部署父包缺的嵌套依赖补到父包下面', (t) => {
  const f = fixture(t);
  const a = pkg(f.root, 'seed', { dependencies: { nested: '^1' } });
  pkg(join(a, 'node_modules'), 'nested');
  pkg(f.target, 'seed', { dependencies: { nested: '^1' } });
  const r = f.run('seed');
  assert.equal(r.status, 0, r.out);
  assert.ok(existsSync(join(f.target, 'seed', 'node_modules', 'nested', 'package.json')));
});
