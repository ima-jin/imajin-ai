import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, symlinkSync, statSync, readdirSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { loadGithubChannelFile } from '../../packages/openclaw-infer-passthrough/src/github-channel.ts';

let directory;
let script;
let env;
function executable(name, contents) {
  writeFileSync(join(directory, 'bin', name), `#!/usr/bin/env node\n${contents}`, { mode: 0o755 });
}
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'github-box-install-'));
  mkdirSync(join(directory, 'bin'));
  // Relocate only privileged destinations; execute the shipped shell logic unchanged.
  script = readFileSync(new URL('../../deploy/github-box/setup.sh', import.meta.url), 'utf8');
  script = script.replace('$source_dir/../../packages/openclaw-infer-passthrough/src/local-peer.mjs', '$source_dir/local-peer.mjs');
  script = script.replace('$source_dir/../../docs/agents/github-git-read-proxy.md', '$source_dir/runbook.md');
  for (const prefix of ['/etc/imajin', '/etc/systemd', '/etc/profile.d', '/usr/local/libexec', '/usr/local/share', '/usr/share/imajin']) {
    script = script.replaceAll(prefix, `${directory}${prefix}`);
    mkdirSync(`${directory}${prefix}`, { recursive: true });
  }
  mkdirSync(join(directory, 'usr/local/share/ca-certificates'));
  mkdirSync(join(directory, 'etc/systemd/system'));
  writeFileSync(join(directory, 'setup.sh'), script);
  writeFileSync(join(directory, 'github-tls.mjs'), readFileSync(new URL('../../deploy/github-box/github-tls.mjs', import.meta.url)));
  writeFileSync(join(directory, 'local-peer.mjs'), readFileSync(new URL('../../packages/openclaw-infer-passthrough/src/local-peer.mjs', import.meta.url)));
  writeFileSync(join(directory, 'runbook.md'), readFileSync(new URL('../../docs/agents/github-git-read-proxy.md', import.meta.url)));
  executable('id', `
    const args=process.argv.slice(2), user=args.at(-1);
    if(user==='missing-user') process.exit(1);
    console.log(user==='-u' ? (process.env.TEST_UID ?? '0') :
      user==='fixture' ? (process.env.TEST_AGENT_UID ?? '999') : '995');`);
  for (const name of ['getent', 'update-ca-certificates']) executable(name, '');
  executable('chown', `
    require('fs').appendFileSync(${JSON.stringify(join(directory, 'ownership'))}, process.argv.slice(2).join(' ')+'\\n');`);
  executable('systemctl', `
    const args=process.argv.slice(2);
    require('fs').appendFileSync(${JSON.stringify(join(directory, 'systemctl'))}, args.join(' ')+'\\n');
    if(args[0]==='show') {
      if(process.env.TEST_SYSTEMCTL_FAIL) process.exit(1);
      console.log(process.env.TEST_SERVICE_USER ?? 'imajin-infer');
    }`);
  executable('mv', `
    const fs=require('fs'), path=require('path'), args=process.argv.slice(2);
    const [source,target]=args.slice(-2);
    if(path.dirname(source)!==path.dirname(target)||(fs.statSync(source).mode&0o777)!==0o640) process.exit(1);
    const ownership=fs.readFileSync(${JSON.stringify(join(directory, 'ownership'))},'utf8');
    if(!ownership.includes('root:imajin-infer '+source+'\\n')) process.exit(1);
    if(process.env.TEST_MV_FAIL) process.exit(1);
    require('child_process').execFileSync('/usr/bin/mv',args);`);
  executable('install', `
    const args=process.argv.slice(2), filtered=[];
    for(let i=0;i<args.length;i++){ if(args[i]==='-o'||args[i]==='-g') i++; else filtered.push(args[i]); }
    require('child_process').execFileSync('/usr/bin/install',filtered);`);
  executable('runuser', `
    const args=process.argv.slice(2); const cut=args.indexOf('--');
    process.stdout.write(require('child_process').execFileSync(args[cut+1],args.slice(cut+2),{stdio:'pipe'}));`);
  executable('gh', `
    const args=process.argv.slice(2);
    if(args[0]==='--version') console.log('gh version '+(process.env.TEST_GH_VERSION||'2.107.0'));
    else {
      if(args[0]!=='config'||args[1]!=='set'||args[4]!=='--host'||args[5]!=='github.com') process.exit(1);
      const fs=require('fs'), dir=process.env.GH_CONFIG_DIR;
      fs.mkdirSync(dir,{recursive:true});
      fs.appendFileSync(dir+'/hosts.yml',args[2]+': '+args[3]+'\\n');
    }`);
  executable('git', `
    const args=process.argv.slice(2).flatMap(a=>a==='--system'?['--file',${JSON.stringify(join(directory, 'gitconfig'))}]:[a]);
    require('child_process').execFileSync('/usr/bin/git',args);`);
  env = { PATH: `${directory}/bin:${process.env.PATH}`, HOME: directory, GH_CONFIG_DIR: join(directory, 'gh') };
});
function setup(user = 'fixture', ...options) {
  return execFileSync('bash', [join(directory, 'setup.sh'), user, ...options], { env, stdio: 'pipe' }).toString();
}
function channelPath() {
  return join(directory, 'etc/imajin/github-box/channel.json');
}
function existingChannel(contents) {
  mkdirSync(join(directory, 'etc/imajin/github-box'), { recursive: true });
  writeFileSync(channelPath(), contents);
}
describe.skipIf(process.platform !== 'linux')('box setup with isolated privileged destinations', () => {
  it('creates an atomic channel file accepted by the real passthrough loader and ships the runbook', () => {
    const output = setup();
    expect(loadGithubChannelFile(channelPath())).toEqual({ port: 8789, pluginUid: 999, agentUid: 999, bridgeUid: 995 });
    expect(statSync(channelPath()).mode & 0o777).toBe(0o640);
    const runbook = join(directory, 'usr/share/imajin/docs/github-git-read-proxy.md');
    expect(readFileSync(runbook, 'utf8')).toBe(readFileSync(join(directory, 'runbook.md'), 'utf8'));
    expect(statSync(runbook).mode & 0o777).toBe(0o644);
    expect(statSync(join(directory, 'usr/share/imajin/docs')).mode & 0o777).toBe(0o755);
    expect(readFileSync(join(directory, 'systemctl'), 'utf8')).toContain('show -p User --value infer-passthrough.service');
    expect(readFileSync(join(directory, 'systemctl'), 'utf8')).not.toContain('restart infer-passthrough.service');
    expect(output).toContain(runbook);
    expect(output).toContain('pluginUid=999 agentUid=999 bridgeUid=995; channel port=8789');
    expect(output.indexOf('1. Operator UI')).toBeLessThan(output.indexOf('2. Agent self-consent'));
    expect(output.indexOf('2. Agent self-consent')).toBeLessThan(output.indexOf('3. Configure the plugin'));
    expect(output.indexOf('/auth/connectors/github')).toBeLessThan(output.indexOf('/auth/agents'));
    const block = JSON.parse(output.slice(output.indexOf('   {'), output.indexOf('   Restart the plugin')));
    expect(block.githubLocalChannel).toEqual({
      port: 8789, passthroughUid: 995, agentId: 'main',
      github: { scope: 'from your live grant', grantId: 'from your live grant',
        ownerDid: 'from your live grant', audienceDid: 'from your live grant' },
    });
    expect(output).toContain('Unix user fixture (UID 999)');
    expect(output).toContain('127.0.0.1:8789');
  });
  it('preserves an identical channel file and runbook on rerun, including inode and mtime', () => {
    setup();
    const paths = [channelPath(), join(directory, 'usr/share/imajin/docs/github-git-read-proxy.md')];
    const before = paths.map(path => ({ contents: readFileSync(path, 'utf8'), stat: statSync(path) }));
    setup();
    for (const [i, path] of paths.entries()) {
      expect(readFileSync(path, 'utf8')).toBe(before[i].contents);
      expect(statSync(path).ino).toBe(before[i].stat.ino);
      expect(statSync(path).mtimeMs).toBe(before[i].stat.mtimeMs);
    }
  });
  it('preserves semantically identical JSON without reformatting and repairs unsafe mode', () => {
    const contents = '{ "agentUid": 999, "bridgeUid": 995, "pluginUid": 999, "port": 8789 }\n';
    existingChannel(contents);
    chmodSync(channelPath(), 0o666);
    setup();
    expect(readFileSync(channelPath(), 'utf8')).toBe(contents);
    expect(statSync(channelPath()).mode & 0o777).toBe(0o640);
  });
  it.each([
    '{"port":8790,"pluginUid":999,"agentUid":999,"bridgeUid":995}',
    '{"port":8789,"pluginUid":998,"agentUid":998,"bridgeUid":995}',
    '{"port":8789,"pluginUid":999,"agentUid":999,"bridgeUid":994}',
    '{"port":8789,"pluginUid":998,"agentUid":999,"bridgeUid":995}',
    'not JSON', 'null', '{}',
  ])('refuses a conflicting or malformed channel without --replace: %s', contents => {
    existingChannel(contents);
    expect(() => setup()).toThrow(/Existing channel.json differs/);
    expect(readFileSync(channelPath(), 'utf8')).toBe(contents);
    expect(() => readFileSync(join(directory, 'gitconfig'))).toThrow();
  });
  it('replaces conflicting channel values only with --replace', () => {
    existingChannel('{"port":1}');
    const oldInode = statSync(channelPath()).ino;
    setup('fixture', '--bridge-uid', '997', '--replace');
    expect(loadGithubChannelFile(channelPath())).toEqual({ port: 8789, pluginUid: 999, agentUid: 999, bridgeUid: 997 });
    expect(statSync(channelPath()).ino).not.toBe(oldInode);
  });
  it('keeps the existing file intact and removes the temporary file on a failed rename', () => {
    existingChannel('{"port":1}');
    env.TEST_MV_FAIL = '1';
    expect(() => setup('fixture', '--replace')).toThrow();
    expect(readFileSync(channelPath(), 'utf8')).toBe('{"port":1}');
    expect(readdirSync(join(directory, 'etc/imajin/github-box'))).toEqual(['channel.json']);
  });
  it.each(['', 'missing-user'])('refuses an unresolved passthrough User=%s without guessing', user => {
    env.TEST_SERVICE_USER = user;
    expect(() => setup()).toThrow(/Cannot resolve passthrough User=.*--bridge-uid/);
    expect(() => readFileSync(channelPath())).toThrow();
    expect(() => readFileSync(join(directory, 'gitconfig'))).toThrow();
  });
  it('refuses failed systemctl resolution but permits an explicit numeric bridge UID', () => {
    env.TEST_SYSTEMCTL_FAIL = '1';
    expect(() => setup()).toThrow(/Cannot resolve passthrough User=/);
    const output = setup('fixture', '--bridge-uid', '996');
    expect(loadGithubChannelFile(channelPath()).bridgeUid).toBe(996);
    expect(output).toContain('"passthroughUid": 996');
  });
  it.each(['-1', '1.5', 'not-a-uid', '9007199254740992'])('refuses invalid bridge UID %s before installation', uid => {
    expect(() => setup('fixture', '--bridge-uid', uid)).toThrow(/non-negative safe integers/);
    expect(() => readFileSync(channelPath())).toThrow();
  });
  it('refuses an invalid resolved agent UID before installation', () => {
    env.TEST_AGENT_UID = '-1';
    expect(() => setup()).toThrow(/non-negative safe integers/);
    expect(() => readFileSync(channelPath())).toThrow();
  });
  it.each([
    ['--bridge-uid'], ['--bridge-uid', ''], ['--unknown'],
    ['--bridge-uid', '995', '--bridge-uid', '996'],
  ])('refuses malformed options %j', options => {
    expect(() => setup('fixture', ...options)).toThrow(/Usage:/);
    expect(() => readFileSync(channelPath())).toThrow();
  });
  it.each(['etc/imajin/github-box/channel.json', 'usr/share/imajin/docs/github-git-read-proxy.md',
    'usr/share/imajin/docs'])('refuses a symlink at %s even with --replace', path => {
    const destination = join(directory, path);
    mkdirSync(join(destination, '..'), { recursive: true });
    const target = join(directory, 'untouched-channel-or-doc');
    writeFileSync(target, 'retained fixture');
    symlinkSync(target, destination);
    expect(() => setup('fixture', '--replace')).toThrow(/Refusing symlink/);
    expect(readFileSync(target, 'utf8')).toBe('retained fixture');
  });
  it('refuses a channel directory even with --replace', () => {
    mkdirSync(channelPath(), { recursive: true });
    expect(() => setup('fixture', '--replace')).toThrow(/must be a regular file/);
  });
  it('refuses a dangling channel symlink even with --replace', () => {
    mkdirSync(join(directory, 'etc/imajin/github-box'));
    symlinkSync(join(directory, 'absent-target'), channelPath());
    expect(() => setup('fixture', '--replace')).toThrow(/Refusing symlink/);
    expect(() => readFileSync(join(directory, 'absent-target'))).toThrow();
  });
  it('retains the inert gh preflight placeholder without performing login', () => {
    mkdirSync(env.GH_CONFIG_DIR);
    const sentinel = 'github.com:\n    oauth_token: default\n';
    writeFileSync(join(env.GH_CONFIG_DIR, 'hosts.yml'), sentinel);
    setup();
    expect(readFileSync(join(env.GH_CONFIG_DIR, 'hosts.yml'), 'utf8')).toContain(sentinel);
    // The gh fixture refuses everything except --version and the two config set calls.
  });
  it('runs twice without duplicating rewrites, replacing TLS material or persisting credentials', () => {
    expect(setup()).toContain('Box routing installed');
    const certPath = join(directory, 'etc/imajin/github-box/tls.crt');
    const cert = readFileSync(certPath, 'utf8');
    expect(setup()).toContain('Box routing installed');
    expect(readFileSync(certPath, 'utf8')).toBe(cert);
    const config = readFileSync(join(directory, 'gitconfig'), 'utf8');
    for (const value of ['https://github.com/', 'git@github.com:', 'ssh://git@github.com/']) {
      expect(config.split(`insteadOf = ${value}\n`)).toHaveLength(2);
    }
    expect(config).toContain('helper =');
    const hosts = readFileSync(join(directory, 'gh/hosts.yml'), 'utf8');
    expect(hosts).toContain('api_host: 127.0.0.2');
    expect(hosts).not.toMatch(/oauth_token|users:|app\+jwt/);
    expect(statSync(join(directory, 'etc/imajin/github-box/tls.key')).mode & 0o777).toBe(0o640);
    expect(readFileSync(join(directory, 'systemctl'), 'utf8').match(/restart imajin-github-box.service/g)).toHaveLength(2);
  });
  it.each(['', '../person', 'person;command', 'person name'])('refuses invalid Unix user %s before any setup', user => {
    expect(() => setup(user)).toThrow();
  });
  it('refuses a symlink in a privileged destination before following it', () => {
    const target = join(directory, 'untouched');
    mkdirSync(target);
    symlinkSync(target, join(directory, 'etc/imajin/github-box'));
    expect(() => setup()).toThrow();
    expect(() => readFileSync(join(target, 'tls.key'))).toThrow();
  });
  it.each(['2.100.0', '1.107.0', 'invalid'])('refuses unsupported gh %s before changing routing', version => {
    env.TEST_GH_VERSION = version;
    expect(() => setup()).toThrow();
    expect(() => readFileSync(join(directory, 'gitconfig'))).toThrow();
    expect(() => readFileSync(join(directory, 'gh/hosts.yml'))).toThrow();
  });
  it('refuses a non-root caller before any configuration write', () => {
    env.TEST_UID = '1000';
    expect(() => setup()).toThrow();
    expect(() => readFileSync(join(directory, 'gitconfig'))).toThrow();
  });
  it.each([{ args: [] }, { args: ['fixture', 'unexpected'] }])('refuses an invalid argument count %#', ({ args }) => {
    expect(() => execFileSync('bash', [join(directory, 'setup.sh'), ...args], { env, stdio: 'pipe' })).toThrow();
    expect(() => readFileSync(join(directory, 'gitconfig'))).toThrow();
  });
  it('refuses a TLS key symlink without overwriting its target', () => {
    const target = join(directory, 'untouched-key');
    writeFileSync(target, 'retained fixture');
    mkdirSync(join(directory, 'etc/imajin/github-box'));
    symlinkSync(target, join(directory, 'etc/imajin/github-box/tls.key'));
    expect(() => setup()).toThrow();
    expect(readFileSync(target, 'utf8')).toBe('retained fixture');
  });
});
