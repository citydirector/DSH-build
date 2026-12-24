// patch-native-code.mjs <target-node_modules>
//
// 用法: node portable/patch-native-code.mjs <target-node_modules 或已构建的上游根目录>
//
// 在构建产物上应用两处本地修复（幂等、可自愈）。两处判定互相独立，任一处遇到认不出的目标形态
// 就退出码 1 且一个文件都不写，不发半补丁包。
//
// 1. Why: 上游 hasIntrinsicConstructor（ptc-runtime-node 的 json-wire、tools 的 json-schema、cordis-host-runner
//    的 guard）把 native 函数的 toString 结果与单行模板精确比较。浏览器输出多行，普通对象被误判成非
//    lossless JSON，assistant stream chunk 校验随之全失败（消息渲染不出来）。比较前归一化空白即可。
//    - 打包器会给重名符号加 $1 之类的后缀（intrinsicReflectApply$1），原符号原样保留。
//    - 源码可能整段内嵌在字符串字面量里（dsh-workflow-ptc 的 guest 源码），注入片段按嵌套层数转义。
//    - 「目标」只认与 `function ${name}() { [native code] }` 做相等比较的代码。第三方展示代码里的
//      '[native code]'（如 Inspector 的 DevTools 资源）不是目标，不改也不报错。
//    不整体改写 Function.prototype.toString：那会改变上游之外所有代码的行为。
//
// 2. Why: session 迁移 v2→v3 的 SOURCE_KINDS 白名单缺历史 kind "instruction-hint"（旧版 DSH 注入的
//    AGENTS.md 提示消息用它）。v2 会话必须先过 v2→v3 才能到 v4，缺了会抛
//    "cannot safely transform unclassified message source"。
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const BS = String.fromCharCode(92);
/** 注入片段（普通代码上下文）。 */
const PATCH_PLAIN = '.replace(/' + BS + 's+/g, " ")';

/** 注入文本按字面量嵌套层数转义：每层反斜杠加倍、双引号转义。 */
function escapeForLiteral(text, depth) {
  let out = text;
  for (let i = 0; i < depth; i++) out = out.split(BS).join(BS + BS).split('"').join(BS + '"');
  return out;
}

// 到期说明：嵌套转义只服务于 dsh-workflow-ptc 的 guest 源码；上游 cfe24186a1（#10511）已删除该包。
// main 的 upstream.pin 越过 cfe24186a1 后，连同 verify-desktop 的 workflow-ptc 检查一起删除。
const MARKERS = [0, 1, 2, 3].map((depth) => ({ depth, text: escapeForLiteral(PATCH_PLAIN, depth) }));

const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);

/** 斜杠处若是正则字面量，返回收尾斜杠的偏移，否则 -1（按除号处理）。 */
function regexEnd(code, at) {
  let i = at - 1;
  while (i >= 0 && /\s/.test(code[i])) i--;
  if (i >= 0 && !'(,=:[!&|?{};+-*%<>~^}'.includes(code[i])) {
    const word = /[A-Za-z_$][\w$]*$/.exec(code.slice(Math.max(0, i - 11), i + 1));
    if (!word || !REGEX_AFTER_WORD.has(word[0])) return -1;
  }
  let inClass = false;
  for (let j = at + 1; j < code.length && code[j] !== '\n'; j++) {
    if (code[j] === BS) j++;
    else if (code[j] === '[') inClass = true;
    else if (code[j] === ']') inClass = false;
    else if (code[j] === '/' && !inClass) return j;
  }
  return -1;
}

/** 扫出注释与字符串字面量正文的区间；模板的 ${...} 内部算代码。 */
function lexRanges(code) {
  const ranges = [];
  const braces = []; // true = 该花括号是模板插值
  const template = (from) => {
    let i = from;
    for (; i < code.length; i++) {
      if (code[i] === BS) i++;
      else if (code[i] === '`') break;
      else if (code[i] === '$' && code[i + 1] === '{') { braces.push(true); ranges.push({ from, to: i }); return i + 1; }
    }
    ranges.push({ from, to: i });
    return i;
  };
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (c === '/' && (code[i + 1] === '/' || code[i + 1] === '*')) {
      const close = code[i + 1] === '/' ? '\n' : '*/';
      let end = code.indexOf(close, i + 2);
      if (end < 0) end = code.length;
      ranges.push({ from: i, to: end, comment: true });
      i = end + close.length - 1;
    } else if (c === '/') {
      const end = regexEnd(code, i);
      if (end >= 0) i = end;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      // 引号串不能裸换行：到行尾即收口，扫描误判不会扩散到后面的行
      for (; j < code.length && code[j] !== c && code[j] !== '\n'; j++) if (code[j] === BS) j++;
      ranges.push({ from: i + 1, to: j });
      i = j;
    } else if (c === '`') i = template(i + 1);
    else if (c === '{') braces.push(false);
    else if (c === '}' && braces.pop()) i = template(i + 1);
  }
  return ranges;
}

const SIMPLE_ESCAPES = { n: '\n', r: '\r', t: '\t' };

/** 解一层转义，同时把 offset 映射到解码后的位置。 */
function decodeLiteral(body, offset) {
  let text = '';
  let at = 0;
  for (let i = 0; i < body.length; i++) {
    if (i <= offset) at = text.length;
    if (body[i] !== BS) { text += body[i]; continue; }
    const next = body[++i] ?? '';
    text += SIMPLE_ESCAPES[next] ?? next;
  }
  return { text, at };
}

/** 偏移处的上下文：嵌了几层字符串字面量、最里层是否在注释中。 */
function contextAt(code, offset, ranges = lexRanges(code)) {
  const range = ranges.find((r) => offset >= r.from && offset < r.to);
  if (!range) return { depth: 0, comment: false };
  if (range.comment) return { depth: 0, comment: true };
  const { text, at } = decodeLiteral(code.slice(range.from, range.to), offset - range.from);
  const inner = contextAt(text, at);
  return { depth: inner.depth + 1, comment: inner.comment };
}

// 守卫模板：`function ${name}() { [native code] }`，或等价的字符串拼接写法。
const GUARD_TEXT = /(?:\\*`function \\*\$\{[\w$]+\}\(\) \{ \[native code\] \}\\*`|\\*["']function \\*["']\s*\+\s*[\w$]+\s*\+\s*\\*["']\(\) \{ \[native code\] \}\\*["'])/g;
// 认识的调用形态；$\d+ 是打包器给重名符号加的后缀。
const KNOWN_CALL = /(?:(?<![\w$.])Function\.prototype\.toString\.call\(\s*[\w$.]+\s*\)|(?<![\w$.])intrinsicReflectApply(?:\$\d+)?\(\s*intrinsicFunctionToString(?:\$\d+)?,\s*[\w$.]+,\s*\[\]\s*\))$/;

/**
 * 只处理一个文件的补丁 1（native-code）。
 * @param {string} raw 源码
 * @returns {{out: string, patched: number, already: number, healed: number, nested: boolean, unknown: number[]}}
 */
function patchNative(raw) {
  const result = { out: raw, patched: 0, already: 0, healed: 0, nested: false, unknown: [] };
  const guard = new RegExp(GUARD_TEXT);
  let ranges;
  for (let match; (match = guard.exec(result.out));) {
    const code = result.out;
    const head = code.slice(Math.max(0, match.index - 400), match.index);
    const before = /[!=]==?\s*$/.exec(head);
    const after = /^\s*[!=]==?/.test(code.slice(guard.lastIndex, guard.lastIndex + 40));
    if (!before && !after) continue; // 不参与比较：只是展示文本
    const left = before ? head.slice(0, before.index).trimEnd() : '';
    const leftEnd = match.index - head.length + left.length;
    const marker = MARKERS.findLast((m) => left.endsWith(m.text));
    const call = marker ? left.slice(0, -marker.text.length) : left;
    const callEnd = before ? leftEnd - (marker?.text.length ?? 0) : match.index;
    // 层数按调用末尾判定：它在注入点之前，不受历史裸引号提前收口的影响
    ranges ??= lexRanges(code);
    const context = contextAt(code, Math.max(0, callEnd - 1), ranges);
    if (context.comment) continue;
    // 只认 `调用 === 模板`；其它写法（!==、模板在左侧、陌生符号）按未知形态处理
    if (!before || before[0].trimEnd() !== '===' || !KNOWN_CALL.test(call)) {
      result.unknown.push(code.slice(0, match.index).split('\n').length);
      continue;
    }
    if (context.depth > 0) result.nested = true;
    if (marker?.depth === context.depth) { result.already++; continue; }
    // 没有标记就注入；层数不符（裸引号会提前终止字符串）就替换
    const wanted = escapeForLiteral(PATCH_PLAIN, context.depth);
    result.out = code.slice(0, callEnd) + wanted + code.slice(leftEnd);
    guard.lastIndex += wanted.length - (leftEnd - callEnd);
    ranges = undefined;
    if (marker) result.healed++; else result.patched++;
  }
  return result;
}

// 引号两侧皆认（["']）：上游源码是单引号、打包产物是双引号。前置断言排除 RESERVED_SOURCE_KINDS 之类的同后缀名。
export const ALREADY_SOURCE_KINDS = /(?<![\w$])SOURCE_KINDS(?:\$\d+)?\s*=\s*new Set\(\[[^\]]*?["']instruction-hint["']/;
const MENTIONS_SOURCE_KINDS = /(?<![\w$])SOURCE_KINDS(?!\w)/;

/** 补丁 2：往 v2→v3 的白名单补 "instruction-hint"，打通 v2→v3→v4 整条链（详见文件头）。
 *
 * 两种形态都要认，否则中间产物会被当成未知形态让构建失败：
 *   1. 上游源码 / tsc 中间产物：单行、单引号 —— `new Set(['user', 'plugin', …])`（tsc 不改写排版）
 *   2. tsdown 打包产物（运行时真正加载的那份）：多行、双引号 —— `new Set(\n\t"user",\n…`
 * 不能改成"跳过 lib/types/**"来消警：`@deepseek-ai/dsh-browser-use` 的 exports 里
 * `"./brand"` → `"./lib/types/brand.js"` 是**活**子路径，缩窄扫描集会真的漏打。 */
function patchSourceKinds(raw) {
  if (ALREADY_SOURCE_KINDS.test(raw)) return raw;
  // 形态 1：单行、单引号（插回单引号、保持单行）
  const single = /((?<![\w$])SOURCE_KINDS(?:\$\d+)?\s*=\s*new Set\(\[\s*)('user',\s*)/;
  if (single.test(raw)) {
    return raw.replace(single, (_m, head, anchor) => head + anchor + "'instruction-hint', ");
  }
  // 形态 2：多行、双引号
  const multi = /((?<![\w$])SOURCE_KINDS(?:\$\d+)?\s*=\s*new Set\(\[\s*\n(\s*)"user",)/;
  if (!multi.test(raw)) return raw;
  return raw.replace(multi, (_m, head, indent) => head + '\n' + indent + '"instruction-hint",');
}

export async function* walk(dir) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.name === 'node_modules') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.name.endsWith('.js')) yield p;
  }
}

export async function main(argv = process.argv.slice(2)) {
  const target = argv[0];
  if (!target) {
    console.error('用法: node patch-native-code.mjs <target-node_modules>');
    return 2;
  }
  if (!(await stat(target).catch(() => undefined))?.isDirectory()) {
    console.error('patch-native-code: 目标目录不存在: ' + target);
    return 1;
  }
  let scanned = 0, nativePatched = 0, nativeAlready = 0, healed = 0, skPatched = 0, skAlready = 0;
  const unmatched = [];
  const writes = [];
  for await (const file of walk(target)) {
    const raw = await readFile(file, 'utf8');
    const hasNative = raw.includes('[native code]');
    const hasSourceKinds = MENTIONS_SOURCE_KINDS.test(raw) && raw.includes('unclassified message source');
    if (!hasNative && !hasSourceKinds) continue;
    scanned++;
    const rel = file.slice(target.length);
    let result = raw;
    if (hasNative) {
      const r = patchNative(raw);
      result = r.out;
      for (const line of r.unknown) unmatched.push(rel + ':' + line + ' —— native-code 守卫是未知形态');
      if (r.healed) { healed++; console.log('healed(native-literal): ' + rel); }
      if (r.patched || r.healed) {
        nativePatched++;
        console.log('patched(native): ' + rel + (r.nested ? ' (含字面量内部，已按层数转义)' : ''));
      } else if (r.already) nativeAlready++;
    }
    if (hasSourceKinds) {
      if (ALREADY_SOURCE_KINDS.test(result)) skAlready++;
      else {
        const next = patchSourceKinds(result);
        if (next !== result) { skPatched++; console.log('patched(source-kinds): ' + rel); result = next; }
        else unmatched.push(rel + ' —— 含 SOURCE_KINDS + unclassified message source，但既没命中补丁模式、也没有 instruction-hint');
      }
    }
    if (result !== raw) writes.push([file, result]);
  }
  console.log('patch-native-code: scanned=' + scanned + ' native(patched=' + nativePatched + ' healed=' + healed + ' already=' + nativeAlready + ') source-kinds(patched=' + skPatched + ' already=' + skAlready + ') unmatched=' + unmatched.length);
  if (argv.includes('--require-both')) {
    if (nativePatched + nativeAlready === 0) unmatched.push('missing native constructor guards');
    if (skPatched + skAlready === 0) unmatched.push('missing v2 migration whitelist');
  }
  if (unmatched.length > 0) {
    console.error('patch-native-code: 下列目标无法识别，未写入任何文件：');
    for (const line of unmatched) console.error('patch-native-code:   !! ' + line);
    return 1;
  }
  for (const [file, content] of writes) await writeFile(file, content, 'utf8');
  if (scanned === 0) console.log('patch-native-code: no targets found (upstream already fixed?)');
  return 0;
}

if (import.meta.main) process.exit(await main());
