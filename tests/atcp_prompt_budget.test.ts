import { describe, expect, it } from 'vitest'
import { buildTailMicroAnchor, compileJsonSchemaToCompactTs, compileToolsToAtcpPrompt, StreamingToolGateFSM } from '../src/shared/protocol/atcp'
import { reportsNoLocalTools } from '../src/shared/webReply'

const note = 'Repeated schema note: '.repeat(4)
const schema = {
  type: 'object',
  required: ['Path', 'Edits'],
  properties: {
    Path: { type: 'string', description: note },
    DryRun: { type: 'boolean', description: note },
    Edits: {
      type: 'array', description: note,
      items: {
        type: 'object',
        required: ['Line'],
        properties: {
          Line: { type: 'integer', description: note },
          Mode: { enum: ['a  b', 'https://example.com', false, 0], description: note }
        }
      }
    }
  }
}

const tools = Array.from({ length: 50 }, (_, index) => ({
  name: 'check_' + index,
  description: 'Inspect only approved paths. Tool ' + index,
  parametersJsonSchema: schema
}))
const prefix = compileToolsToAtcpPrompt([], 'abc123')
const verbose = (tool: typeof tools[number]) =>
  `// ${tool.description}\ntype ${tool.name} = (args: ${compileJsonSchemaToCompactTs(schema)}) => ToolResult;`

describe('ATCP bootstrap tool budget', () => {
  it('explains the desktop boundary and shows a parseable example only for an available reader', () => {
    const micro = buildTailMicroAnchor('abc123')
    expect(micro).toContain('desktop client reads plain text')
    expect(micro).toContain('[ATCP:abc123')
    expect(prefix).not.toContain('name="read_file"')
    expect(prefix).not.toContain('name="edit_file"')
    const compiled = compileToolsToAtcpPrompt([{ ...tools[0]!, name: 'read_file' }], 'abc123')
    const example = compiled.split('## Example')[1]!.split('## Available Tools')[0]!
    const gate = new StreamingToolGateFSM('abc123', { onProseDelta() {}, onToolCallReady() {} })
    gate.push(example)
    expect(gate.finalize()).toMatchObject([{ name: 'read_file', arguments: { Path: 'example.txt' } }])
  })

  it('does not turn discussion, quoted text or a suggestion into a local failure', () => {
    const refusal = '当前回合无法调用 read_file 或 write_file 工具（工具调用已禁用）。'
    expect(reportsNoLocalTools('请读取文件', refusal)).toBe(true)
    expect(reportsNoLocalTools('read_file', 'Tool calling is disabled.')).toBe(true)
    expect(reportsNoLocalTools('read_file', '> ' + refusal)).toBe(false)
    expect(reportsNoLocalTools('解释：' + refusal, refusal)).toBe(false)
    expect(reportsNoLocalTools('你好', refusal)).toBe(false)
    expect(reportsNoLocalTools('读取文件', '完成\n<FollowUp label="继续" query="' + refusal + '"/>')).toBe(false)
  })

  it('keeps field documentation and exact formatting for a short catalog', () => {
    const prompt = compileToolsToAtcpPrompt(tools.slice(0, 2), 'abc123')
    expect(prompt).toBe(prefix + tools.slice(0, 2).map(verbose).join('\n\n'))
    expect(prompt).toContain('DryRun?: boolean; // Repeated schema note')
  })

  it('shrinks large signatures without rewriting protocol, tool descriptions or nested types', () => {
    const prompt = compileToolsToAtcpPrompt(tools, 'abc123')
    const original = prefix + tools.map(verbose).join('\n\n')
    expect(original.length).toBeGreaterThan(24_000)
    expect(prompt.length).toBeLessThan(original.length / 2)
    expect(prompt.startsWith(prefix)).toBe(true)
    expect(prompt).not.toContain('Repeated schema note')
    const args = '{Path:string;DryRun?:boolean;Edits:Array<{Line:number;Mode?:"a  b"|"https://example.com"|false|0}>}'
    for (const tool of tools) {
      expect(prompt).toContain(`// ${tool.description}\ntype ${tool.name} = (args: ${args}) => ToolResult;`)
    }
    expect(compileToolsToAtcpPrompt(tools.slice(0, 1), 'abc123')).toContain(note)
  })
})
