import { readFileSync, writeFileSync, chmodSync, lstatSync, realpathSync, existsSync, mkdirSync, copyFileSync, symlinkSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, isAbsolute, dirname } from 'node:path';
import { checkpoint } from './runner-lifecycle.mjs';
import { fileURLToPath } from 'node:url';
import { digest, fail, json, outside, safePath } from './runner-core.mjs';
import { inventory, manifestDigest, git } from './runner-io.mjs';
const sha = x => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);
function reviewedFile(path) {
  checkpoint();
  const s = lstatSync(path);
  if (realpathSync(path) !== path || !s.isFile() || s.isSymbolicLink() || s.uid !== process.getuid() || (s.mode & 0o022)) fail('CONTROL_DRIFT');
  return readFileSync(path);
}
export function controlDigests(ref) {
  if (digest(JSON.stringify(ref.policy)) !== ref.policy_digest || digest(JSON.stringify(ref.tools)) !== ref.toolchain_digest) fail('CONTROL_DRIFT');
}
export function toolFile(t, name) {
  checkpoint();
  if (!t || !isAbsolute(t.path) || !sha(t.sha256)) fail('CONTROL_DRIFT');
  if (!existsSync(t.path)) fail('TOOL_UNAVAILABLE');
  const s = lstatSync(t.path);
  if (!s.isFile() || !(s.mode & 0o111) || s.mode & 0o022 || digest(readFileSync(t.path)) !== t.sha256) fail('CONTROL_DRIFT', 2, {path:name,expected:t.sha256,actual:s.isFile()?digest(readFileSync(t.path)):null});
}
function pinnedOwnDir(runnerRoot, relDir) {
  checkpoint();
  const dirPath = join(runnerRoot, relDir);
  let dirStat;
  try {
    dirStat = lstatSync(dirPath);
  } catch {
    fail('CONTROL_DRIFT');
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) fail('CONTROL_DRIFT');
  try {
    return inventory(dirPath).map(e => relDir + '/' + e.path);
  } catch (error) {
    if (error?.reason === 'INCOMPLETE_RUN') throw error;
    fail('CONTROL_DRIFT');
  }
}
export function loadControl(request) {
  const root = join(homedir(), '.config/zero-blueprint');
  const registryPath = join(root, 'registry.json'), referencePath = join(root, 'controls', request.control, 'reference.json');
  if (!existsSync(registryPath) || !existsSync(referencePath)) fail('CONTROL_MISSING');
  const registry = json(reviewedFile(registryPath).toString()), bytes = reviewedFile(referencePath), ref = json(bytes.toString());
  const registration = registry.repositories?.find(r => r.root === request.repo && r.profile === request.profile && r.controls?.includes(request.control));
  if (!registration || ref.repo_id !== registration.repo_id || ref.profile !== request.profile) fail('CONTROL_MISSING');
  if (ref.schema_version !== 1 || ref.trust !== 'local-reviewed' || ref.baseline !== 'candidate' || !isAbsolute(registry.evidence_root) || !outside(request.repo, registry.evidence_root) || realpathSync(root) !== root || !outside(request.repo, root)) fail('CONTROL_DRIFT');
  if (!Array.isArray(ref.files) || !ref.files.length || !Array.isArray(ref.runner_files) || !ref.runner_files.length || !ref.policy || !sha(ref.policy_digest) || !sha(ref.toolchain_digest)) fail('CONTROL_DRIFT');
  controlDigests(ref);
  const p = ref.policy;
  if (!Number.isSafeInteger(p.verified_ranges) || p.verified_ranges < 1 || !Array.isArray(p.cases) || !p.cases.length || new Set(p.cases.map(c => c.name)).size !== p.cases.length || typeof p.require_audit !== 'boolean') fail('CONTROL_DRIFT');
  for (const c of p.cases) if (typeof c.name !== 'string' || !c.name || !/^(?:[0-9a-f]{2})*$/.test(c.stdin_hex) || typeof c.stdout !== 'string' || !Number.isSafeInteger(c.exit)) fail('CONTROL_DRIFT');
  if (request.profile === 'blueprint' && (!Array.isArray(p.regression_names) || p.regression_names.length < 36 || p.cases.length !== 3 || p.verified_ranges !== 1)) fail('CONTROL_DRIFT');
  for (const list of [ref.files, ref.runner_files]) {
    if (new Set(list.map(e => e.path)).size !== list.length) fail('CONTROL_DRIFT');
    for (const e of list) if (!safePath(e.path) || !sha(e.sha256) || !['100644','100755'].includes(e.mode)) fail('CONTROL_DRIFT');
  }
  const runnerRoot = fileURLToPath(new URL('../../', import.meta.url));
  const ownFiles = [
    ...pinnedOwnDir(runnerRoot, 'scripts/lib'),
    ...pinnedOwnDir(runnerRoot, 'schemas'),
    'scripts/verify-runner.mjs',
    'scripts/verify-evidence.mjs',
    'scripts/acceptance-gate.mjs',
    'schemas/evidence.schema.json',
  ];
  if (ownFiles.some(p => !ref.runner_files.some(e => e.path === p))) fail('CONTROL_DRIFT');
  for (const e of ref.runner_files) {
    checkpoint();
    const path = join(runnerRoot, e.path);
    let s;
    try { s = lstatSync(path); } catch { fail('CONTROL_DRIFT', 2, { path: e.path, expected: e.sha256, actual: null }); }
    if (!s.isFile() || s.isSymbolicLink() || digest(readFileSync(path)) !== e.sha256 || ((s.mode & 0o111) ? '100755' : '100644') !== e.mode) fail('CONTROL_DRIFT', 2, { path: e.path, expected: e.sha256, actual: s.isFile() ? digest(readFileSync(path)) : null });
  }
  return { ...ref, controls_digest: digest(bytes), evidence_root: registry.evidence_root };
}
export function compareControls(ref, entries, profile) {
  const required = ['scripts/zero-gate.mjs', '.modulator/pack.json', 'package.json'];
  if (profile === 'blueprint') required.push('scripts/init-zerolang-modulator.sh', 'schemas/evidence.schema.json', 'regression/public-results.test.mjs', 'regression/fixtures/double-length/leaf.hex', 'regression/fixtures/double-length/stale.hex', 'regression/fixtures/double-length/spec-intent.md', 'regression/fixtures/double-length/tests.json');
  // All executable/control surfaces are pinned, including npm hooks/config,
  // dependencies, and fixture inputs. Unlisted additions fail closed.
  for (const e of entries) if (/^(?:scripts\/|regression\/|schemas\/|\.modulator\/|node_modules\/)|(?:^|\/)(?:package(?:-lock)?\.json|\.npmrc|npm-shrinkwrap\.json|toolchain\.lock\.json)$/.test(e.path)) required.push(e.path);
  if (required.some(p => !ref.files.some(e => e.path === p))) fail('CONTROL_DRIFT');
  for (const e of ref.files) {
    checkpoint();
    const actual = entries.find(a => a.path === e.path);
    if (!actual || actual.sha256 !== e.sha256 || actual.mode !== e.mode) fail('CONTROL_DRIFT', 2, { path: e.path, expected: e.sha256, actual: actual?.sha256 ?? null });
  }
}
export function toolsPreflight(ref) {
  if (process.platform !== 'linux' || process.arch !== 'x64') fail('TOOL_UNAVAILABLE');
  for (const name of ['node','npm','zero','guest-exec','modulator','bash','git']) {
    checkpoint();
    toolFile(ref.tools?.[name], name);
  }
  if (realpathSync(process.execPath) !== ref.tools.node.path || ref.tools.node.version !== process.version) fail('CONTROL_DRIFT');
  const m = ref.modulator;
  if (!m || !isAbsolute(m.root) || git(m.root, ['rev-parse','HEAD']) !== m.commit || git(m.root,['status','--porcelain=v1','--untracked-files=all'])) fail('CONTROL_DRIFT');
  catalogPreflight(ref.catalog);
}
export function directoryMetadata(stat, catalogRoot, uid = process.getuid()) {
  if (!stat.directory || stat.symlink || ![0,uid].includes(stat.uid)) fail('CATALOG_UNAVAILABLE');
  // Only a root-owned sticky *ancestor* (e.g. /tmp) is permitted to be shared.
  // Catalog directories, including empty ones, must never be shared-writable.
  const sharedAncestor = outside(catalogRoot,stat.path) && stat.uid === 0 && (stat.mode & 0o1000);
  if ((stat.mode & 0o022) && !sharedAncestor) fail('CATALOG_UNAVAILABLE');
}
export function validateDirectoryChain(path, {catalogRoot = path} = {}) {
  if (!isAbsolute(path) || realpathSync(path) !== path) fail('CATALOG_UNAVAILABLE');
  let current = path;
  for (;;) {
    checkpoint();
    const stat = lstatSync(current);
    directoryMetadata({path:current, directory:stat.isDirectory(), symlink:stat.isSymbolicLink(), uid:stat.uid, mode:stat.mode},catalogRoot);
    const parent = dirname(current); if (parent === current) break; current = parent;
  }
}
export function catalogPreflight(c) {
  try {
    checkpoint();
    if (!c || !isAbsolute(c.root) || !Array.isArray(c.files)) fail('CATALOG_UNAVAILABLE');
    validateDirectoryChain(c.root);
    const walk = directory => {
      checkpoint();
      for (const name of readdirSync(directory)) {
        const path = join(directory,name), stat = lstatSync(path);
        if (stat.isSymbolicLink() || ![0,process.getuid()].includes(stat.uid) || (stat.mode & 0o022)) fail('CATALOG_UNAVAILABLE');
        if (stat.isDirectory()) { validateDirectoryChain(path,{catalogRoot:c.root}); walk(path); }
        else if (!stat.isFile()) fail('CATALOG_UNAVAILABLE');
      }
    };
    walk(c.root);
    if (manifestDigest(inventory(c.root)) !== manifestDigest(c.files)) fail('CATALOG_UNAVAILABLE');
  } catch (error) { if (error.reason === 'INCOMPLETE_RUN') throw error; fail('CATALOG_UNAVAILABLE'); }
}
export function environment(ref, work) {
  checkpoint();
  catalogPreflight(ref.catalog);
  const home = join(work, 'home'), bin = join(work, 'bin');
  for (const path of [home, bin, join(work,'tmp'), join(work,'cache'), join(work,'state')]) mkdirSync(path,{recursive:true,mode:0o700});
  for (const [name,t] of Object.entries(ref.tools)) { if (!['node','npm','zero','guest-exec','modulator','bash','git'].includes(name)) fail('CONTROL_DRIFT'); symlinkSync(t.path, join(bin,name)); }
  // Discovery layout must be supplied by the reviewed installation manifest.
  const discovery = safePath(ref.catalog.home_relative);
  if (!discovery.startsWith('.zerolang/') || discovery === '.zerolang/bin' || discovery.startsWith('.zerolang/bin/')) fail('CATALOG_UNAVAILABLE');
  const dest = join(home,discovery);
  mkdirSync(dest,{recursive:true,mode:0o700});
  for (const e of ref.catalog.files) { checkpoint(); const to = join(dest,safePath(e.path)); mkdirSync(dirname(to),{recursive:true,mode:0o700}); copyFileSync(join(ref.catalog.root,e.path),to); }
  catalogPreflight({...ref.catalog,root:dest});
  return candidateEnvironment(work);
}

function privateEmptyFile(path) {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dirStat = lstatSync(dir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || dirStat.uid !== process.getuid()) fail('CONTROL_DRIFT');
  chmodSync(dir, 0o700);
  if (!existsSync(path)) {
    writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
    chmodSync(path, 0o600);
    return path;
  }
  const st = lstatSync(path);
  if (!st.isFile() || st.isSymbolicLink() || st.uid !== process.getuid() || st.size !== 0) fail('CONTROL_DRIFT');
  chmodSync(path, 0o600);
  return path;
}

// Construct from an allowlist only; do not spread process.env or caller data.
// npm 11 rejects pointing userconfig and globalconfig at the same file (/dev/null);
// create two distinct private empty files inside the run workspace instead.
export function candidateEnvironment(work) {
  const bin = join(work,'bin'), home = join(work,'home');
  const npmConfigDir = join(work, 'npm-config');
  const npmUserConfig = privateEmptyFile(join(npmConfigDir, 'userconfig'));
  const npmGlobalConfig = privateEmptyFile(join(npmConfigDir, 'globalconfig'));
  return { PATH: bin + ':/usr/bin:/bin', HOME: home, TMPDIR: join(work,'tmp'), XDG_CACHE_HOME: join(work,'cache'), MODULATOR_STATE_DIR: join(work,'state'), LANG:'C', LC_ALL:'C', GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:'/dev/null', GIT_CONFIG_COUNT:'1', GIT_CONFIG_KEY_0:'core.hooksPath', GIT_CONFIG_VALUE_0:'/dev/null', GIT_NO_REPLACE_OBJECTS:'1', npm_config_cache:join(work,'cache/npm'), npm_config_userconfig:npmUserConfig, npm_config_globalconfig:npmGlobalConfig, npm_config_offline:'true', ZERO_OUTPUT:'full' };
}
