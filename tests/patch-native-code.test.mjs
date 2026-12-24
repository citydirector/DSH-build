// patch-native-code.test.mjs
// 验证 patch-native-code.mjs 的上下文转义、自愈与幂等行为：
//   1) 普通代码上下文：注入 .replace(/\s+/g, " ")
//   2) 字符串字面量内部（WORKFLOW_GUEST_SOURCE 形态）：多转义一层
//      .replace(/\\s+/g, \" \")，解码后与 1) 完全等价
//   3) 历史损坏形态（字面量内部写成裸引号 → 提前终止字符串）：自愈
//   4) 幂等：第二次运行零改动
//   5) 第三方展示代码里的 '[native code]'：不动它、不报错
//   8) 打包器后缀符号（intrinsicReflectApply$1）、单引号与多层嵌套字面量
//   9) 未知目标形态：退出码 1 且不写任何文件；两处补丁独立判定
//   6) 补丁 2（SOURCE_KINDS 白名单）：首轮插入一次，次轮判为已打补丁且零改动
//   7) 补丁 2 的单行形态（上游源码 / tsc 中间产物，单引号）：同样插入一次、次轮幂等
// 用独立 fixture 构造（script 形态，便于用 vm.Script 直接校验），不依赖真实上游产物；可在 CI 里跑。
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { openSync, closeSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import vm from 'node:vm';

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const script = join(repo, 'portable', 'patch-native-code.mjs');

const BS = String.fromCharCode(92);
const NL = String.fromCharCode(10);
// 普通上下文注入片段
const PLAIN = '.replace(/' + BS + 's+/g, " ")';
// 字面量内部注入片段：反斜杠与引号都多转义一层（正确的字面量形态）
const IN_LITERAL_OK = '.replace(/' + BS + BS + 's+/g, ' + BS + '" ' + BS + '")';
// 上游形态：Function.prototype.toString.call(X) === `function ${name}() { [native code] }`
const TMPL = '`function ' + '${name}' + '() { [native code] }`';
const site = (arg) => 'Function.prototype.toString.call(' + arg + ') === ' + TMPL;

/** 上游（未打补丁）的普通代码文件。 */
const NORMAL_UPSTREAM = [
  'function hasIntrinsicConstructor(prototype, name) {',
  '  const c = Object.getOwnPropertyDescriptor(prototype, "constructor")?.value;',
  '  if (typeof c !== "function") return false;',
  '  try {',
  '    return c.name === name && c.prototype === prototype && ' + site('c') + ';',
  '  } catch {',
  '    return false;',
  '  }',
  '}',
  ''
].join(NL);

/** 把一段源码塞进双引号字面量：先加倍反斜杠、再转义引号、最后转义换行。 */
function embedAsLiteral(source) {
  const body = source.split(BS).join(BS + BS).split('"').join(BS + '"').split(NL).join(BS + 'n');
  return 'const WORKFLOW_GUEST_SOURCE = "' + body + '";' + NL + 'const runWorkflowGuest = (host) => host;' + NL;
}

let failures = 0;
function ok(cond, msg) {
  if (cond) console.log('  ✅ ' + msg);
  else { console.error('  ❌ ' + msg); failures++; }
}
function parsesAsScript(src) {
  try { new vm.Script(src); return true; } catch { return false; }
}
/** 取出文件里第一个双引号字面量的解码内容（按转义规则找真正的收尾引号）。 */
function decodeFirstLiteral(src) {
  const start = src.indexOf('"');
  if (start < 0) return undefined;
  for (let i = start + 1; i < src.length; i++) {
    const c = src[i];
    if (c === BS) { i++; continue; }
    if (c === '"') {
      try { return Function('return ' + src.slice(start, i + 1))(); } catch { return undefined; }
    }
  }
  return undefined;
}
// 输出走文件句柄而不是管道：受限沙箱里管道会 EPERM。
async function runScript(target, ...flags) {
  const dir = await mkdtemp(join(tmpdir(), 'pnc-log-'));
  const log = join(dir, 'out.log');
  const fd = openSync(log, 'w');
  const r = spawnSync(process.execPath, [script, target, ...flags], { stdio: ['ignore', fd, fd], timeout: 60_000 });
  closeSync(fd);
  const out = readFileSync(log, 'utf8');
  await rm(dir, { recursive: true, force: true });
  return { code: r.status, out };
}
async function fixture(files) {
  const base = await mkdtemp(join(tmpdir(), 'pnc-'));
  for (const [name, content] of Object.entries(files)) await writeFile(join(base, name), content);
  return base;
}

const THIRD_PARTY = [
  '// x === ' + TMPL,
  'if (r === "function () { [native code] }") {}',
  'n.timeRemaining.toString = () => "function timeRemaining() { [native code] }";',
  'const show = (name) => ' + TMPL + ';',
  ''
].join(NL);

// ---- 场景 1：普通上下文 + 字面量内部 + 第三方噪声，一次运行全部处理 ----
{
  const guest = embedAsLiteral(NORMAL_UPSTREAM);
  const f = await fixture({
    'normal.js': NORMAL_UPSTREAM,
    'guest.js': guest,
    'third-party.js': THIRD_PARTY
  });
  const r = await runScript(f);
  ok(r.code === 0, '场景1: 运行成功 (exit 0)');
  const normal = await readFile(join(f, 'normal.js'), 'utf8');
  ok(normal.includes(PLAIN), '场景1: 普通上下文注入 .replace(/\s+/g, " ")');
  ok(!normal.includes(IN_LITERAL_OK), '场景1: 普通上下文没有被多转义');
  ok(parsesAsScript(normal), '场景1: 普通文件仍可解析');

  const g = await readFile(join(f, 'guest.js'), 'utf8');
  ok(parsesAsScript(g), '场景1: 含字面量的文件仍可解析（没有被提前终止）');
  const decoded = decodeFirstLiteral(g);
  ok(typeof decoded === 'string', '场景1: 字面量可解码');
  ok(typeof decoded === 'string' && decoded.includes(PLAIN), '场景1: 解码后的 guest 源码拿到等价注入');
  ok(typeof decoded === 'string' && parsesAsScript(decoded), '场景1: 解码后的 guest 源码可解析');
  ok(g.includes(IN_LITERAL_OK), '场景1: 字面量内部按转义形态写入');

  const noise = await readFile(join(f, 'third-party.js'), 'utf8');
  ok(noise === THIRD_PARTY, '场景1: 第三方展示代码未被改写');
  ok(r.out.includes('unmatched=0'), '场景1: 第三方展示代码不算未识别目标');

  // ---- 场景 2：幂等 ----
  const r2 = await runScript(f);
  const normal2 = await readFile(join(f, 'normal.js'), 'utf8');
  const guest2 = await readFile(join(f, 'guest.js'), 'utf8');
  ok(r2.code === 0, '场景2: 第二次运行成功 (exit 0)');
  ok(normal2 === normal && guest2 === g, '场景2: 第二次运行零改动（幂等）');
  ok(r2.out.includes('already=2'), '场景2: 两个文件被判为已打补丁 (already=2)');
  await rm(f, { recursive: true, force: true });
}

// ---- 场景 3：自愈历史损坏形态（字面量内部被写成裸引号 → 提前终止字符串）----
{
  const injectedSource = NORMAL_UPSTREAM.split(site('c')).join('Function.prototype.toString.call(c)' + PLAIN + ' === ' + TMPL);
  const brokenGuest = embedAsLiteral(injectedSource).split(IN_LITERAL_OK).join(PLAIN);
  const f = await fixture({ 'guest.js': brokenGuest });
  ok(brokenGuest.includes(IN_LITERAL_OK) === false && brokenGuest.includes(PLAIN), '场景3: fixture 构造为裸引号形态');
  ok(!parsesAsScript(brokenGuest), '场景3: 初始 fixture 确实是坏的（不可解析）');
  const r = await runScript(f);
  ok(r.code === 0, '场景3: 运行成功 (exit 0)');
  const fixed = await readFile(join(f, 'guest.js'), 'utf8');
  ok(parsesAsScript(fixed), '场景3: 自愈后可解析');
  const decoded = decodeFirstLiteral(fixed);
  ok(typeof decoded === 'string' && decoded.includes(PLAIN), '场景3: 解码后拿到等价注入');
  ok(r.out.includes('healed=1'), '场景3: 日志报告自愈 (healed)');
  await rm(f, { recursive: true, force: true });
}

// 同一字面量里连续两处裸引号也要都修好
{
  const twoSites = NORMAL_UPSTREAM.split(site('c')).join('Function.prototype.toString.call(c)' + PLAIN + ' === ' + TMPL);
  const f = await fixture({ 'guest.js': embedAsLiteral(twoSites + twoSites.replace('hasIntrinsicConstructor', 'second')).split(IN_LITERAL_OK).join(PLAIN) });
  const r = await runScript(f);
  const fixed = await readFile(join(f, 'guest.js'), 'utf8');
  ok(r.code === 0 && r.out.includes('healed=1') && parsesAsScript(fixed), '场景3: 两处裸引号都自愈');
  await rm(f, { recursive: true, force: true });
}

// ---- 场景 4：补丁 2（SOURCE_KINDS 白名单）：首轮插入，次轮判为已打补丁且零改动 ----
// 这一场景专门钉住 ALREADY_SOURCE_KINDS：它曾被写成匹配字面量 "[[<空白><非空白>]]" 的正则，
// 对真实代码恒为 false，于是次轮会再插一行 —— 断言「零改动 + 只出现一次 + already=1」即可拦住。
{
  const upstreamWhitelist = [
    'const SOURCE_KINDS = new Set([',
    '\t"user",',
    '\t"plugin",',
    '\t"model",',
    ']);',
    'function assertClassified(source) {',
    '  if (!SOURCE_KINDS.has(source.kind)) throw new Error("cannot safely transform unclassified message source");',
    '}',
    ''
  ].join(NL);
  const f = await fixture({ 'session-format-v2-to-v3.js': upstreamWhitelist });

  const r = await runScript(f);
  ok(r.code === 0, '场景4: 运行成功 (exit 0)');
  const patched = await readFile(join(f, 'session-format-v2-to-v3.js'), 'utf8');
  ok(patched.includes('"instruction-hint"'), '场景4: 白名单补入 instruction-hint');
  ok(patched.indexOf('"instruction-hint"') > patched.indexOf('"user"')
    && patched.indexOf('"instruction-hint"') < patched.indexOf('"plugin"'),
    '场景4: 插在 "user" 之后、"plugin" 之前');
  ok((patched.match(/"instruction-hint"/g) || []).length === 1, '场景4: 只插入一次');
  ok(parsesAsScript(patched), '场景4: 产物可解析');
  ok(r.out.includes('source-kinds(patched=1 already=0)'), '场景4: 首轮报告 source-kinds patched=1 already=0');
  ok(!r.out.includes('unmatched=1'), '场景4: 首轮没有未识别告警');

  const r2 = await runScript(f);
  const again = await readFile(join(f, 'session-format-v2-to-v3.js'), 'utf8');
  ok(r2.code === 0, '场景4: 第二次运行成功 (exit 0)');
  ok(again === patched, '场景4: 第二次运行零改动（幂等）');
  ok((again.match(/"instruction-hint"/g) || []).length === 1, '场景4: 重复运行不会重复插入');
  ok(r2.out.includes('source-kinds(patched=0 already=1)'), '场景4: 次轮报告 source-kinds patched=0 already=1');
  ok(!r2.out.includes('unmatched=1'), '场景4: 次轮没有未识别告警');
  await rm(f, { recursive: true, force: true });
}

// ---- 场景 5：补丁 2 的单行形态（上游源码 / tsc 中间产物，单引号）----
// 上游 payload.ts 的 SOURCE_KINDS 白名单是单行 + 单引号，tsc 不改写排版，原样吐到 lib/types/payload.js。
// 旧匹配器只认多行双引号 → 该文件永远 unmatched（假警报）。这一场景钉住两种形态都被认下、
// 且单引号形态也幂等（ALREADY_SOURCE_KINDS 必须同时认 ["']）。
{
  const singleLine = [
    "const SOURCE_KINDS = new Set(['user', 'plugin', 'model']);",
    'function assertClassified(source) {',
    '  if (!SOURCE_KINDS.has(source.kind)) throw new Error("cannot safely transform unclassified message source");',
    '}',
    ''
  ].join(NL);
  const f = await fixture({ 'payload.js': singleLine });

  const r = await runScript(f);
  ok(r.code === 0, '场景5: 运行成功 (exit 0)');
  const patched = await readFile(join(f, 'payload.js'), 'utf8');
  ok(patched.includes("'instruction-hint'"), '场景5: 单行白名单补入 instruction-hint');
  ok((patched.match(/'instruction-hint'/g) || []).length === 1, '场景5: 只插入一次');
  ok(patched.indexOf("'instruction-hint'") > patched.indexOf("'user'"), '场景5: 插在 user 之后');
  ok(parsesAsScript(patched), '场景5: 产物可解析');
  ok(r.out.includes('source-kinds(patched=1 already=0)'), '场景5: 首轮报告 source-kinds patched=1 already=0');
  ok(!r.out.includes('unmatched=1'), '场景5: 首轮没有未识别告警');

  const r2 = await runScript(f);
  const again = await readFile(join(f, 'payload.js'), 'utf8');
  ok(r2.code === 0, '场景5: 第二次运行成功 (exit 0)');
  ok(again === patched, '场景5: 第二次运行零改动（幂等）');
  ok((again.match(/'instruction-hint'/g) || []).length === 1, '场景5: 重复运行不会重复插入');
  ok(r2.out.includes('source-kinds(patched=0 already=1)'), '场景5: 次轮报告 source-kinds patched=0 already=1');
  ok(!r2.out.includes('unmatched=1'), '场景5: 次轮没有未识别告警');
  await rm(f, { recursive: true, force: true });
}

// ---- 场景 6：打包器后缀符号、引号、模板插值与多层嵌套字面量 ----
{
  const reflect = (suffix) => 'intrinsicReflectApply' + suffix + '(intrinsicFunctionToString' + suffix + ', constructor, [])';
  const guardOf = (call) => 'const g = (constructor, name) => ' + call + ' === ' + TMPL + ';';
  const suffixed = [
    '// it\'s a comment with "quotes"',
    'const quoteRe = /["\'`]/g;',
    guardOf(reflect('$1')),
    ''
  ].join(NL);
  const singleQuoted = "const src = '" + guardOf(reflect('')) + "';" + NL;
  const twice = 'const outer = ' + JSON.stringify('const inner = ' + JSON.stringify(guardOf(reflect('$2'))) + ';') + ';' + NL;
  const interpolated = 'const s = `${((constructor, name) => ' + reflect('') + ' === ' + TMPL + ')}`;' + NL;
  const f = await fixture({ 'suffix.js': suffixed, 'single.js': singleQuoted, 'twice.js': twice, 'interp.js': interpolated });
  const r = await runScript(f);
  ok(r.code === 0, '场景6: 运行成功 (exit 0)');
  const read = (n) => readFile(join(f, n), 'utf8');
  const s = await read('suffix.js');
  ok(s.includes(reflect('$1') + PLAIN + ' === '), '场景6: 保留 $1 后缀并注入');
  ok(parsesAsScript(s), '场景6: 带引号正则与注释的文件仍可解析');
  const single = Function((await read('single.js')) + 'return src;')();
  ok(single.includes(PLAIN) && parsesAsScript(single), '场景6: 单引号字面量解码后等价');
  const inner = Function(Function((await read('twice.js')) + 'return outer;')() + 'return inner;')();
  ok(inner.includes(reflect('$2') + PLAIN) && parsesAsScript(inner), '场景6: 两层嵌套字面量解码后等价');
  ok((await read('interp.js')).includes(reflect('') + PLAIN + ' === '), '场景6: 模板插值内部按普通代码注入');
  const snapshot = await Promise.all(['suffix.js', 'single.js', 'twice.js', 'interp.js'].map(read));
  const r2 = await runScript(f);
  const again = await Promise.all(['suffix.js', 'single.js', 'twice.js', 'interp.js'].map(read));
  ok(r2.code === 0 && again.join() === snapshot.join() && r2.out.includes('already=4'), '场景6: 重复运行零改动');
  await rm(f, { recursive: true, force: true });
}

// ---- 场景 7：未知目标形态让构建失败，且不写任何文件 ----
for (const [label, line] of [
  ['陌生调用符号', 'const a = nativeToString(c) === ' + TMPL + ';'],
  ['不等号', 'const a = Function.prototype.toString.call(c) !== ' + TMPL + ';'],
  ['模板在左侧', 'const a = ' + TMPL + ' === Function.prototype.toString.call(c);'],
  ['字符串拼接', "const a = toSource(c) === 'function ' + name + '() { [native code] }';"],
  ['白名单改写法', "const SOURCE_KINDS = makeKinds('user'); const e = 'unclassified message source';"]
]) {
  const f = await fixture({ 'good.js': NORMAL_UPSTREAM, 'unknown.js': line + NL });
  const r = await runScript(f);
  ok(r.code === 1, '场景7(' + label + '): exit 1');
  ok(r.out.includes('unknown.js'), '场景7(' + label + '): 报出文件');
  ok((await readFile(join(f, 'good.js'), 'utf8')) === NORMAL_UPSTREAM, '场景7(' + label + '): 其它文件未被写入');
  await rm(f, { recursive: true, force: true });
}

// ---- 场景 8：同一文件里两处补丁独立判定 ----
{
  const both = NORMAL_UPSTREAM + "const SOURCE_KINDS = new Set(['user', 'plugin']);" + NL + 'const e = "unclassified message source";' + NL;
  const f = await fixture({ 'both.js': both });
  const r = await runScript(f);
  const out = await readFile(join(f, 'both.js'), 'utf8');
  ok(r.code === 0 && out.includes(PLAIN) && out.includes("'instruction-hint'"), '场景8: 两处都打上');
  const missing = await runScript(join(f, 'no-such-dir'));
  ok(missing.code === 1, '场景8: 目标目录不存在时 exit 1');
  await rm(f, { recursive: true, force: true });
}

{
  for (const raw of [THIRD_PARTY, NORMAL_UPSTREAM, "const SOURCE_KINDS = new Set(['user']); const e = 'unclassified message source';"]) {
    const f = await fixture({ 'partial.js': raw });
    const r = await runScript(f, '--require-both');
    ok(r.code === 1, '发行包缺少守卫或白名单时停止构建');
    ok((await readFile(join(f, 'partial.js'), 'utf8')) === raw, '发行包检查不通过时不改写');
    await rm(f, { recursive: true, force: true });
  }
}

console.log('');
if (failures > 0) {
  console.error('patch-native-code tests: ' + failures + ' 项失败');
  process.exit(1);
}
console.log('patch-native-code tests: 全部通过');
