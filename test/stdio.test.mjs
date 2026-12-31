// The agent over stdio, as a local client or a directory's checker (Glama) starts it:
// no key and no Docker are needed to start and list the tools.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

test('stdio: starts without a key, lists seven read-only tools, reports a missing Docker as a tool error', async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['server.mjs', '--stdio'],
    env: { PATH: process.env.PATH ?? '', DOCKER_SOCKET: '/nonexistent/docker.sock' },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'stdio-test', version: '1' });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ['container_logs', 'container_stats', 'disk_usage', 'docker_info', 'inspect_container', 'list_containers', 'recent_events']);
    assert.ok(tools.every((t) => t.annotations?.readOnlyHint));
    const info = await client.callTool({ name: 'docker_info', arguments: {} });
    assert.equal(info.isError, true);
    assert.match(info.content[0].text, /^Error: /);
  } finally {
    await client.close();
  }
});

test('http: still refuses to start without a key', async () => {
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync(process.execPath, ['server.mjs'], { env: { PATH: process.env.PATH ?? '' }, encoding: 'utf8', timeout: 10_000 });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /XENMCP_AGENT_KEY must have at least 32 characters/);
});

test('cleanup tools exist only with XENMCP_CLEANUP=true, and never together with XENMCP_CONTAINERS', async () => {
  const list = async (extra) => {
    const transport = new StdioClientTransport({ command: process.execPath, args: ['server.mjs', '--stdio'], env: { PATH: process.env.PATH ?? '', DOCKER_SOCKET: '/nonexistent/docker.sock', ...extra }, stderr: 'pipe' });
    const client = new Client({ name: 'stdio-test', version: '1' });
    await client.connect(transport);
    try {
      return { tools: (await client.listTools()).tools, bad: await client.callTool({ name: 'clean_up', arguments: { code: 'deadbeef' } }).then((r) => r.content[0].text, (e) => String(e)) };
    } finally {
      await client.close();
    }
  };
  const on = await list({ XENMCP_CLEANUP: 'true' });
  assert.deepEqual(on.tools.filter((t) => !t.annotations?.readOnlyHint).map((t) => [t.name, t.annotations.destructiveHint]), [['clean_up', true]]);
  assert.equal(on.tools.length, 10);
  assert.match(on.bad, /unknown, used or expired code/);
  for (const extra of [{ XENMCP_CLEANUP: 'false' }, { XENMCP_CLEANUP: 'true', XENMCP_CONTAINERS: 'shop-*' }]) {
    const off = await list(extra);
    assert.equal(off.tools.length, 7);
    assert.ok(off.tools.every((t) => t.annotations?.readOnlyHint));
    assert.doesNotMatch(off.bad, /expired code/);
  }
});
