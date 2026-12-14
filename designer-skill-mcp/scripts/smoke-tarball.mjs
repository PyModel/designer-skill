// Clean-install smoke test of the exact packed artifact: npm pack → install the
// tarball with production dependencies only into an empty directory → run the
// installed bin over stdio → exercise every tool family through a real client.
// Nothing resolves from this checkout, so a missing file or undeclared
// dependency fails here instead of on users' machines.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Client } from "@modelcontextprotocol/client";

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
const temporary = mkdtempSync(join(tmpdir(), 'designer-smoke-'));
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: 'utf8', timeout: 180_000, stdio: ['ignore', 'pipe', 'inherit'] });

let client;
try {
  // npm <= 11 prints an array of packed packages; npm 12 prints an object keyed by package name.
  const packOutput = JSON.parse(run('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', temporary], pkgDir));
  const [packed] = Array.isArray(packOutput) ? packOutput : Object.values(packOutput);
  assert(packed && !isAbsolute(packed.filename) && !/[\\/]/.test(packed.filename), 'npm pack produced one local tarball');
  const shipped = new Set(packed.files.map((f) => f.path));
  for (const required of ['dist/index.js', 'assets/engine/node/scan-worker.mjs', 'assets/engine/registry/antipatterns.mjs',
    'assets/skill/manifest.json']) {
    assert(shipped.has(required), `tarball is missing ${required}`);
  }
  assert(!shipped.has('assets/ux-designer/manifest.json'), 'ux-designer content ships inside assets/skill (reference/ux), not as a second bundle');
  for (const path of shipped) assert(!/^(src|test|scripts)\//.test(path), `tarball ships dev file ${path}`);

  const app = join(temporary, 'app');
  const project = join(temporary, 'project');
  for (const dir of [app, project]) execFileSync('mkdir', ['-p', dir]);
  writeFileSync(join(app, 'package.json'), '{"private":true}');
  run('npm', ['install', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts', join(temporary, packed.filename)], app);
  const installed = join(app, 'node_modules', ...pkg.name.split('/'));

  for (const bundle of ['skill']) {
    const root = join(installed, 'assets', bundle);
    const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
    for (const [path, digest] of Object.entries(manifest.files)) {
      assert(!isAbsolute(path) && !path.split('/').includes('..'), path);
      assert.equal(createHash('sha256').update(readFileSync(join(root, path))).digest('hex'), digest, `${bundle}/${path}`);
    }
  }

  writeFileSync(join(project, 'index.html'),
    '<!doctype html><html><head><title>t</title></head><body>\n<p style="color:#777;background:#888">Low contrast</p>\n</body></html>\n');

  client = new Client({ name: 'smoke', version: '0.0.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [join(installed, pkg.bin['designer-skill-mcp']), '--root', project, '--no-update-notifier'],
    cwd: app,
    stderr: 'inherit',
  }));

  assert.deepEqual([client.getServerVersion().name, client.getServerVersion().title], ['designer-skill-mcp', 'Designer Skill']);
  const tools = (await client.listTools()).tools.map((t) => t.name);
  assert.equal(tools.length, 18, `expected 18 tools, got ${tools.length}: ${tools.join(', ')}`);

  const paired = new Client({ name: 'paired-smoke', version: '0.0.0' });
  try {
    await paired.connect(new StdioClientTransport({
      command: process.execPath,
      args: [join(installed, pkg.bin['designer-skill-mcp']), '--root', project, '--no-update-notifier'],
      env: { NIBLET_DISABLED: '1' },
      cwd: app,
      stderr: 'inherit',
    }));
    const catalogue = new Set(['find_ui_references', 'find_ui_materials', 'get_design_reference', 'get_ui_component']);
    const remaining = (await paired.listTools()).tools.map(tool => tool.name);
    assert.equal(remaining.length, 14);
    assert.deepEqual(remaining.sort(), tools.filter(name => !catalogue.has(name)).sort());
  } finally {
    await paired.close();
  }

  const gate = await client.callTool({ name: 'review_and_gate', arguments: { cwd: project, target: '.' } });
  assert.notEqual(gate.isError, true, JSON.stringify(gate.content));
  assert.equal(gate.structuredContent.schemaVersion, 4);
  assert.equal(gate.structuredContent.code, 'STATIC_FINDINGS');
  const finding = gate.structuredContent.findings.find((f) => f.antipattern === 'low-contrast');
  assert(finding && finding.line === 2, 'static-html engine ran from the installed tarball (low-contrast at line 2)');
  assert.equal(gate.structuredContent.ruleCoverage.find((c) => c.rule === 'low-contrast').status, 'RAN');
  // The rendered check's worker ships in the tarball and starts; this project has no Playwright, so it must say NOT_RUN.
  const rendered = await client.callTool({ name: 'verify_rendered', arguments: { cwd: project, url: pathToFileURL(join(project, 'index.html')).href } });
  assert.notEqual(rendered.isError, true, JSON.stringify(rendered.content));
  assert.equal(rendered.structuredContent.status, 'NOT_RUN');
  assert.match(rendered.structuredContent.reason, /Playwright is not installed/);
  const scan = await client.callTool({ name: 'detect_antipatterns', arguments: { cwd: project, target: '.' } });
  assert.equal(scan.structuredContent.scannedFiles[0].engine, 'static-html');

  const outside = await client.callTool({ name: 'load_project_context', arguments: { cwd: app } });
  assert.equal(outside.isError, true, 'cwd outside --root is refused');

  const refs = (await client.listResources()).resources.filter((r) => r.uri.startsWith('designer://reference/'));
  assert(refs.length >= 40, `expected every reference as a resource, got ${refs.length}`);
  for (const { uri } of refs) {
    const { contents } = await client.readResource({ uri });
    assert(contents[0].text.trim().length > 0, uri);
  }

  const palette = await client.callTool({ name: 'get_palette_seed', arguments: { from: 'smoke' } });
  assert.notEqual(palette.isError, true, 'palette script loads from the installed tarball');
  const unknownSeed = await client.callTool({ name: 'get_palette_seed', arguments: { id: 'no-such-seed' } });
  assert.equal(unknownSeed.isError, true);

  for (const verb of ['build', 'css', 'review']) {
    const help = await client.callTool({ name: 'get_command', arguments: { verb } });
    assert.notEqual(help.isError, true, verb);
  }
  console.log(`Clean-install smoke passed: ${packed.filename}, ${tools.length} tools, ${refs.length} references, static-html gate.`);
} finally {
  await client?.close();
  rmSync(temporary, { recursive: true, force: true });
}
