import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, symlinkSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';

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
  for (const prefix of ['/etc/imajin', '/etc/systemd', '/etc/profile.d', '/usr/local/libexec', '/usr/local/share']) {
    script = script.replaceAll(prefix, `${directory}${prefix}`);
    mkdirSync(`${directory}${prefix}`, { recursive: true });
  }
  mkdirSync(join(directory, 'usr/local/share/ca-certificates'));
  mkdirSync(join(directory, 'etc/systemd/system'));
  writeFileSync(join(directory, 'setup.sh'), script);
  writeFileSync(join(directory, 'github-tls.mjs'), readFileSync(new URL('../../deploy/github-box/github-tls.mjs', import.meta.url)));
  writeFileSync(join(directory, 'local-peer.mjs'), readFileSync(new URL('../../packages/openclaw-infer-passthrough/src/local-peer.mjs', import.meta.url)));
  executable('id', "console.log(process.env.TEST_UID ?? '0');");
  for (const name of ['getent', 'chown', 'update-ca-certificates']) executable(name, '');
  executable('systemctl', `require('fs').appendFileSync(${JSON.stringify(join(directory, 'systemctl'))}, process.argv.slice(2).join(' ')+'\\n');`);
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
function setup(user = 'fixture') {
  return execFileSync('bash', [join(directory, 'setup.sh'), user], { env, stdio: 'pipe' }).toString();
}
describe.skipIf(process.platform !== 'linux')('box setup with isolated privileged destinations', () => {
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
