// Build-time edits for the managed desktop MCP client bundle.
// The validated executor can reuse equal text in the two result fields without
// rewriting parsed content or changing the protocol payload. The stdio SDK
// already has the raw input buffer, so metrics need no extra serialization.
// DSH_MCP_SHARE_TEXT=1 enables sharing. DSH_DESKTOP_DIAGNOSTICS=1 enables metrics.

export const targets = ['mcp-client']

function dshMcpCount(name, delta) {
  if (process.env.DSH_DESKTOP_DIAGNOSTICS !== '1') return
  try {
    process[Symbol.for('dsh-build.desktop.health')]?.count?.(name, delta)
  } catch {
    // Diagnostics must not change the result or transport lifecycle.
  }
}

function dshMcpMeasureStdio(transport) {
  if (process.env.DSH_DESKTOP_DIAGNOSTICS !== '1') return transport
  try {
    // Inbound SDK stdio only: stdout bytes include delimiters and any malformed
    // or incomplete frames. Frames count successful decodes, including control
    // messages. HTTP, outbound stdin, and stderr are outside this boundary.
    const buffer = transport._readBuffer
    const append = buffer?.append
    const readMessage = buffer?.readMessage
    if (typeof append === 'function' && typeof readMessage === 'function' &&
        Object.isExtensible(buffer) && !Object.hasOwn(buffer, 'append') && !Object.hasOwn(buffer, 'readMessage')) {
      Object.defineProperties(buffer, {
        append: { configurable: true, writable: true, value(chunk) {
          if (Buffer.isBuffer(chunk)) dshMcpCount('mcpWireBytes', chunk.byteLength)
          else dshMcpCount('mcpWirePartial', 1)
          return append.call(this, chunk)
        } },
        readMessage: { configurable: true, writable: true, value() {
          const message = readMessage.call(this)
          if (message !== null) dshMcpCount('mcpFrames', 1)
          return message
        } },
      })
      return transport
    }
  } catch {
    // A different SDK buffer shape still uses the original transport.
  }
  dshMcpCount('mcpWirePartial', 1)
  return transport
}

function dshMcpDataProperty(object, key) {
  const descriptor = Object.getOwnPropertyDescriptor(object, key)
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined
}

function dshMcpPlainObject(value) {
  if (!value || typeof value !== 'object' || dshMcpUtilTypes.isProxy(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function dshMcpShareText(value) {
  if (process.env.DSH_MCP_SHARE_TEXT !== '1') return value
  const { content, structuredContent } = value
  if (dshMcpUtilTypes.isProxy(content) || !Array.isArray(content) || content.length !== 1 ||
      !dshMcpPlainObject(structuredContent) || !Object.isExtensible(structuredContent)) return value
  const block = dshMcpDataProperty(content, '0')
  if (!dshMcpPlainObject(block) || dshMcpDataProperty(block, 'type') !== 'text') return value
  const text = dshMcpDataProperty(block, 'text')
  if (typeof text !== 'string' || dshMcpDataProperty(structuredContent, 'result') !== text) return value

  const descriptors = Object.getOwnPropertyDescriptors(structuredContent)
  // Skip accessors, whose receiver identity could be observable on the copy.
  if (Reflect.ownKeys(descriptors).some(key => !Object.hasOwn(descriptors[key], 'value'))) return value
  descriptors.result.value = text
  value.structuredContent = Object.create(Object.getPrototypeOf(structuredContent), descriptors)
  dshMcpCount('mcpShared', 1)
  return value
}

export function edits(target, q = '"') {
  if (target !== 'mcp-client') return []
  const util = `import { isDeepStrictEqual } from ${q}node:util${q};`
  const transport = [
    'function createTransport(config, fetch, authProvider) {',
    '\tswitch (config.transport) {',
    `		case ${q}stdio${q}: return new StdioClientTransport({`,
    '\t\t\tcommand: config.command,',
    '\t\t\targs: config.args,',
    '\t\t\tenv: buildChildEnv(config.env),',
    '\t\t\tcwd: config.cwd',
    '\t\t});',
    `		case ${q}streamable-http${q}: return new StreamableHTTPClientTransport(new URL(config.url), {`,
  ].join('\n')
  const share = '\t\tif (!containsImage(content)) return value;'
  return [
    {
      name: 'import native proxy check for MCP result sharing',
      from: util,
      to: `import { isDeepStrictEqual, types as dshMcpUtilTypes } from ${q}node:util${q};`,
    },
    {
      name: 'measure inbound stdio and flag uncovered HTTP transports',
      from: transport,
      to: [
        dshMcpCount, dshMcpMeasureStdio, dshMcpDataProperty, dshMcpPlainObject, dshMcpShareText,
        'function createTransport(config, fetch, authProvider) {',
        `\tif (config.transport === ${q}streamable-http${q}) dshMcpCount('mcpWirePartial', 1);`,
        '\tswitch (config.transport) {',
        `		case ${q}stdio${q}: return dshMcpMeasureStdio(new StdioClientTransport({`,
        '\t\t\tcommand: config.command,',
        '\t\t\targs: config.args,',
        '\t\t\tenv: buildChildEnv(config.env),',
        '\t\t\tcwd: config.cwd',
        '\t\t}));',
        `		case ${q}streamable-http${q}: return new StreamableHTTPClientTransport(new URL(config.url), {`,
      ].join('\n'),
    },
    {
      name: 'reuse equal text only on the validated non-image result path',
      from: share,
      to: '\t\tif (!containsImage(content)) return dshMcpShareText(value);',
    },
  ]
}
