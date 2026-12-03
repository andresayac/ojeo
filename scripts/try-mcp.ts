/**
 * Calls the platform MCP server with a personal token.
 * Without --tool it shows the workspace (get_workspace).
 *
 *   PLATFORM_TOKEN=pt_... npm run mcp:try
 *   PLATFORM_TOKEN=pt_... npm run mcp:try -- --tool run_query --args '{"sql":"SELECT 1"}'
 *   PLATFORM_TOKEN=pt_... npm run mcp:try -- --list
 *
 * Options: --url (default http://127.0.0.1:4000/mcp), --token (better through the environment), --args-file <file.json>.
 */
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const { values } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://127.0.0.1:4000/mcp' },
    token: { type: 'string' },
    tool: { type: 'string', default: 'get_workspace' },
    args: { type: 'string', default: '{}' },
    'args-file': { type: 'string' },
    list: { type: 'boolean', default: false },
  },
});

const token = values.token ?? process.env['PLATFORM_TOKEN'];
if (!token) {
  console.error('Missing token: set PLATFORM_TOKEN or pass --token.');
  process.exit(1);
}

let args: Record<string, unknown>;
try {
  args = JSON.parse(values['args-file'] ? readFileSync(values['args-file'], 'utf8') : values.args) as Record<string, unknown>;
} catch {
  console.error('--args must be JSON, for example: {"sql":"SELECT 1"}');
  process.exit(1);
}

const client = new Client({ name: 'try-mcp', version: '0.1.0' });
try {
  await client.connect(
    new StreamableHTTPClientTransport(new URL(values.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }),
  );
} catch (err) {
  console.error(`Could not connect to ${values.url}: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
}

try {
  if (values.list) {
    const { tools } = await client.listTools();
    for (const t of tools) console.log(`${t.name}: ${t.title ?? ''}`);
  } else {
    const result = await client.callTool({ name: values.tool, arguments: args });
    const text = (result.content as { type: string; text?: string }[]).map((c) => c.text ?? '').join('\n');
    if (result.isError) {
      console.error(`Tool error: ${text}`);
      process.exitCode = 2;
    } else {
      try {
        console.log(JSON.stringify(JSON.parse(text), null, 2));
      } catch {
        console.log(text);
      }
    }
  }
} finally {
  await client.close();
}
