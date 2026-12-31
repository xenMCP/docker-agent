// The cleanup against a real Docker. It builds and removes only its own images (xa-clean*).
// Emptying the build cache and removing all unnamed images is tested only on a throwaway
// Docker (E2E_THROWAWAY_DOCKER=1, as in CI), so a run on your machine costs you nothing.
//   node test/cleanup.e2e.mjs
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const { Client, StreamableHTTPClientTransport } = createRequire(import.meta.url)('@modelcontextprotocol/client');
const KEY = 'e2e-key-0123456789abcdef0123456789abcdef';
const PORT = 18092;
const THROWAWAY = process.env.E2E_THROWAWAY_DOCKER === '1';
const IMAGE = process.env.TEST_IMAGE ?? 'busybox:1.36';
const sh = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const quiet = (...args) => {
  try {
    execFileSync('docker', args, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};
const exists = (ref) => quiet('image', 'inspect', ref);
const ok = (cond, msg) => {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`ok - ${msg}`);
};
const build = (tag, text) => execFileSync('docker', ['build', '-q', '-t', tag, '-'], { input: `FROM ${IMAGE}\nRUN dd if=/dev/urandom of=/f bs=1M count=3 2>/dev/null; echo ${text}\n`, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'] }).trim();

async function withAgent(env, fn) {
  const agent = spawn('node', ['server.mjs'], { env: { PATH: process.env.PATH, XENMCP_AGENT_KEY: KEY, XENMCP_ALLOW_IPS: '127.0.0.1', PORT: String(PORT), ...env }, stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await new Promise((resolve, reject) => {
      agent.stdout.on('data', (d) => d.toString().includes('listening') && resolve());
      agent.on('exit', () => reject(new Error('the agent did not start')));
    });
    const c = new Client({ name: 'e2e', version: '1' });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${PORT}/mcp`), { requestInit: { headers: { authorization: `Bearer ${KEY}` } } }));
    const call = async (name, args = {}) => {
      const r = await c.callTool({ name, arguments: args });
      const text = r.content.map((x) => x.text).join('');
      return { error: Boolean(r.isError), text, json: r.isError ? null : JSON.parse(text) };
    };
    await fn(call, (await c.listTools()).tools.map((t) => t.name));
    await c.close();
  } finally {
    agent.kill();
    await new Promise((resolve) => (agent.exitCode !== null || agent.signalCode ? resolve() : agent.on('exit', resolve)));
  }
}
async function finished(call, first) {
  let r = first;
  for (let i = 0; i < 100 && r.json?.state === 'running'; i++) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    r = await call('clean_up_status');
  }
  return r.json;
}
const tidy = () => {
  for (const c of ['xa-clean-live', 'xa-clean-stopped']) quiet('rm', '-f', c);
  for (const i of ['xa-clean:live', 'xa-clean:stopped', 'xa-clean:old', 'xa-clean:kept', 'xa-clean:moved']) quiet('image', 'rm', '-f', i);
};

try {
  tidy();
  for (const t of ['live', 'stopped', 'old', 'kept', 'moved']) build(`xa-clean:${t}`, `${t} ${Date.now()}`);
  sh('run', '-d', '--name', 'xa-clean-live', '--label', 'xenmcp.hide=true', 'xa-clean:live', 'sleep', '600');
  sh('create', '--name', 'xa-clean-stopped', 'xa-clean:stopped', 'true');

  await withAgent({}, async (call, tools) => {
    ok(!tools.includes('clean_up') && !tools.includes('plan_cleanup'), 'without XENMCP_CLEANUP there is no cleanup tool');
    ok((await call('clean_up', { code: 'x' }).catch(() => ({ error: true }))).error, 'and calling it anyway fails');
    const d = (await call('disk_usage')).json;
    ok(d.disk.freeBytes > 0 && d.images.count >= 5 && d.volumes.count >= 0 && d.stoppedContainers.count >= 1 && d.cleanup.startsWith('off'), 'disk_usage: free space, images, volumes, stopped containers');
    const names = d.images.unusedNamed.flatMap((i) => i.names);
    ok(names.includes('xa-clean:old') && !names.includes('xa-clean:live') && !names.includes('xa-clean:stopped'), 'disk_usage: unused images; those of a hidden or a stopped container count as used');
  });
  await withAgent({ XENMCP_CLEANUP: 'true', XENMCP_CONTAINERS: 'xa-clean-*' }, async (call, tools) => {
    const d = await call('disk_usage');
    ok(!tools.includes('clean_up') && !d.text.includes('xa-clean:'), 'limited to some containers: no cleanup, no image names');
  });

  await withAgent({ XENMCP_CLEANUP: 'true' }, async (call, tools) => {
    ok(['disk_usage', 'plan_cleanup', 'clean_up', 'clean_up_status'].every((t) => tools.includes(t)), 'with XENMCP_CLEANUP=true: the cleanup tools');
    ok((await call('plan_cleanup')).error, 'a plan needs a choice');
    const p = await call('plan_cleanup', { images: ['xa-clean:old', 'xa-clean:moved', 'xa-clean:live', 'xa-clean:stopped', 'xa-clean:*'] });
    ok(p.json.willRemove.length === 2 && p.json.refused.length === 3 && p.json.atLeastBytes > 5e6 && p.json.code, 'plan: two images; those in use and a wildcard refused');
    ok(['old', 'moved', 'live', 'stopped', 'kept'].every((t) => exists(`xa-clean:${t}`)), 'a plan removes nothing');
    ok((await call('clean_up', { code: 'deadbeef' })).error && exists('xa-clean:old'), 'a made-up code removes nothing');
    build('xa-clean:moved', `again ${Date.now()}`);
    const done = await finished(call, await call('clean_up', { code: p.json.code }));
    const result = Object.fromEntries(done.results.map((r) => [r.what, r.result]));
    ok(done.state === 'finished' && result['image xa-clean:old'] === 'removed' && !exists('xa-clean:old'), 'clean_up: the old image is gone');
    ok(/another image/.test(result['image xa-clean:moved']) && exists('xa-clean:moved'), 'clean_up: a name that moved to a new image since the plan is kept');
    ok(['live', 'stopped', 'kept'].every((t) => exists(`xa-clean:${t}`)) && sh('inspect', '-f', '{{.State.Running}}', 'xa-clean-live') === 'true', 'everything else is still there');
    ok((await call('clean_up', { code: p.json.code })).error, 'a code works once');
    ok((await call('clean_up_status')).json.state === 'finished', 'clean_up_status');

    const far = (await call('plan_cleanup', { build_cache_unused_days: 3650 })).json;
    ok(far.nothingToRemove && !far.code, 'build cache of ten years ago: nothing to remove');
    if (!THROWAWAY) return console.log('skipped - emptying the build cache and all unnamed images (E2E_THROWAWAY_DOCKER=1)');

    // An unnamed image: commit a container without a name for the image (same in both image stores).
    const unnamed = sh('commit', 'xa-clean-stopped');
    const all = (await call('plan_cleanup', { build_cache_unused_days: 0, unnamed_images: true })).json;
    ok(all.willRemove.some((w) => w.what.startsWith('build cache')) && all.willRemove.some((w) => w.what.startsWith('unnamed image')), 'plan: build cache and unnamed images');
    const cleaned = await finished(call, await call('clean_up', { code: all.code }));
    ok(cleaned.results.every((r) => r.result === 'removed') && cleaned.results.find((r) => r.what.startsWith('build cache')).entries > 0, 'clean_up: build cache and unnamed images removed');
    ok(!exists(unnamed) && ['live', 'stopped', 'kept'].every((t) => exists(`xa-clean:${t}`)), 'named images are still there');
    ok((await call('disk_usage')).json.buildCache.entries === 0, 'the build cache is empty');
  });
  console.log('all cleanup checks passed');
} finally {
  tidy();
}
