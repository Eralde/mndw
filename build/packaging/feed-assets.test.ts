import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {afterEach, describe, expect, it} from 'vitest';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const feedRoot = path.join(repoRoot, 'build', 'packaging', 'feed');
const addRepoSource = path.join(feedRoot, 'add_repo.sh');
const installSource = path.join(repoRoot, 'build', 'packaging', 'install.sh');
const publishWorkflow = path.join(repoRoot, '.github', 'workflows', 'publish-opkg-feed.yml');
const fixtures: string[] = [];

const makeFixture = (): string => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mndw-feed-assets-'));

  fixtures.push(root);

  return root;
};

const writeExecutable = (file: string, content: string): void => {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, content);
  fs.chmodSync(file, 0o755);
};

const linkSystemTools = (root: string, commands: string[]): void => {
  const fakeBin = path.join(root, 'bin');

  fs.mkdirSync(fakeBin, {recursive: true});

  for (const command of commands) {
    const executable = (process.env.PATH ?? '').split(path.delimiter)
      .map((entry) => path.join(entry, command))
      .find((candidate) => fs.existsSync(candidate));

    if (!executable) {
      throw new Error(`Could not find ${command} to build test PATH`);
    }

    fs.symlinkSync(executable, path.join(fakeBin, command));
  }
};

const writeArchitectureOpkg = (fakeBin: string): void => {
  writeExecutable(
    path.join(fakeBin, 'opkg'),
    '#!/bin/sh\nset -eu\n[ "$1" = print-architecture ] || exit 1\necho "arch aarch64-3.10 150"\n',
  );
};

const writeDownloadOpkg = (fakeBin: string, mode: 'single' | 'multiple' | 'fail'): void => {
  const download = mode === 'fail'
    ? '    exit 1\n'
    : mode === 'multiple'
    ? '    printf "%s\\n" "first" > mndw_0.0.4_aarch64-3.10.ipk\n'
      + '    printf "%s\\n" "second" > mndw_0.0.4_mipsel-3.4.ipk\n'
    : '    printf "%s\\n" "package" > mndw_0.0.4_aarch64-3.10.ipk\n';

  writeExecutable(
    path.join(fakeBin, 'opkg'),
    '#!/bin/sh\nset -eu\ncase "$1" in\n'
      + '  print-architecture) echo "arch aarch64-3.10 150" ;;\n'
      + '  update|install) printf "%s\\n" "$*" >> "$FAKE_OPKG_LOG" ;;\n'
      + '  download) printf "%s\\n" "$*" >> "$FAKE_OPKG_LOG"\n'
      + download
      + '    ;;\n'
      + '  *) exit 1 ;;\n'
      + 'esac\n',
  );
};

const writeFakeKeyFetcher = (fakeBin: string): void => {
  writeExecutable(path.join(fakeBin, 'fetch-key'), '#!/bin/sh\nprintf "%s\\n" "public-key"\n');
};

const substituteKeyId = (root: string, keyId: string): string => {
  const script = path.join(root, 'add_repo.sh');

  fs.writeFileSync(script, fs.readFileSync(addRepoSource, 'utf8').replaceAll('__FEED_KEY_ID__', keyId));
  fs.chmodSync(script, 0o755);

  return script;
};

const runBootstrap = (script: string, root: string, extraEnv: NodeJS.ProcessEnv = {}) => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: path.join(root, 'bin') + ':' + (process.env.PATH ?? ''),
    MNDW_OPKG_CONF_DIR: path.join(root, 'etc', 'opkg'),
    MNDW_PENDING_DIR: path.join(root, 'var', 'mndw', 'pending'),
    MNDW_KEY_DIR: path.join(root, 'etc', 'opkg', 'keys'),
    MNDW_FEED_URL: 'https://feed.example.test/mndw',
    ...extraEnv,
  };

  if (!Object.hasOwn(extraEnv, 'MNDW_FETCH')) {
    delete env.MNDW_FETCH;
  }

  return spawnSync('/bin/sh', [script], {encoding: 'utf8', env});
};

afterEach(() => {
  for (const root of fixtures.splice(0)) {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

describe('hosted feed bootstrap assets', () => {
  it('lets a custom fetcher bypass wget HTTPS detection and writes config once', () => {
    const root = makeFixture();
    const opkgLog = path.join(root, 'opkg.log');
    const fetchedKey = path.join(root, 'fetched-key');
    const fakeBin = path.join(root, 'bin');

    writeDownloadOpkg(fakeBin, 'single');
    writeExecutable(
      path.join(fakeBin, 'fetch-key'),
      '#!/bin/sh\nset -eu\n'
        + 'echo "$*" >> "$FAKE_FETCH_LOG"\n'
        + 'printf "%s\\n" "public-key"\n',
    );
    linkSystemTools(root, ['awk', 'sed', 'mkdir', 'rm', 'mv']);

    const script = substituteKeyId(root, 'TESTKEY');
    const first = runBootstrap(
      script,
      root,
      {
        FAKE_OPKG_LOG: opkgLog,
        FAKE_FETCH_LOG: fetchedKey,
        MNDW_FETCH: 'fetch-key',
        PATH: fakeBin,
      },
    );
    const config = path.join(root, 'etc', 'opkg', 'mndw-feed.conf');
    const key = path.join(root, 'etc', 'opkg', 'keys', 'TESTKEY.pub');

    expect(first.status, String(first.stdout) + '\n' + String(first.stderr)).toBe(0);
    expect(fs.readFileSync(key, 'utf8')).toBe('public-key\n');
    expect(fs.readFileSync(config, 'utf8')).toBe('src/gz mndw https://feed.example.test/mndw/aarch64-3.10\n');

    const packagePath = path.join(root, 'var', 'mndw', 'pending', 'mndw_0.0.4_aarch64-3.10.ipk');

    expect(fs.readFileSync(opkgLog, 'utf8')).toBe('update\ndownload mndw\ninstall ' + packagePath + '\n');
    expect(fs.existsSync(packagePath)).toBe(false);
    expect(fs.readFileSync(fetchedKey, 'utf8')).toContain('https://feed.example.test/mndw/TESTKEY.pub');
    expect(fs.readFileSync(config, 'utf8')).not.toContain('check_signature');

    fs.writeFileSync(config, 'user edit\n');

    const second = runBootstrap(
      script,
      root,
      {
        FAKE_OPKG_LOG: opkgLog,
        FAKE_FETCH_LOG: fetchedKey,
        MNDW_FETCH: 'fetch-key',
        PATH: fakeBin,
      },
    );

    expect(second.status, String(second.stdout) + '\n' + String(second.stderr)).toBe(0);
    expect(fs.readFileSync(config, 'utf8')).toBe('user edit\n');
    expect(fs.readFileSync(opkgLog, 'utf8')).toBe(
      'update\ndownload mndw\ninstall ' + packagePath + '\n'
        + 'update\ndownload mndw\ninstall ' + packagePath + '\n',
    );
  });

  it('falls back to a feed install when the download fails', () => {
    const root = makeFixture();
    const fakeBin = path.join(root, 'bin');
    const opkgLog = path.join(root, 'opkg.log');

    writeDownloadOpkg(fakeBin, 'fail');
    writeFakeKeyFetcher(fakeBin);
    linkSystemTools(root, ['awk', 'sed', 'mkdir', 'rm', 'mv']);

    const result = runBootstrap(
      substituteKeyId(root, 'TESTKEY'),
      root,
      {
        FAKE_OPKG_LOG: opkgLog,
        MNDW_FETCH: 'fetch-key',
        PATH: fakeBin,
      },
    );
    const output = String(result.stdout) + '\n' + String(result.stderr);

    expect(result.status, output).toBe(0);
    expect(output).toContain('package download failed; installing from the feed');
    expect(fs.readFileSync(opkgLog, 'utf8')).toBe('update\ndownload mndw\ninstall mndw\n');
  });

  it('falls back when the download leaves more than one package', () => {
    const root = makeFixture();
    const fakeBin = path.join(root, 'bin');
    const opkgLog = path.join(root, 'opkg.log');
    const pendingDir = path.join(root, 'var', 'mndw', 'pending');

    writeDownloadOpkg(fakeBin, 'multiple');
    writeFakeKeyFetcher(fakeBin);
    linkSystemTools(root, ['awk', 'sed', 'mkdir', 'rm', 'mv']);

    const result = runBootstrap(
      substituteKeyId(root, 'TESTKEY'),
      root,
      {
        FAKE_OPKG_LOG: opkgLog,
        MNDW_FETCH: 'fetch-key',
        PATH: fakeBin,
      },
    );

    expect(result.status, String(result.stdout) + '\n' + String(result.stderr)).toBe(0);
    expect(fs.readFileSync(opkgLog, 'utf8')).toBe('update\ndownload mndw\ninstall mndw\n');
    expect(fs.readdirSync(pendingDir).filter((name) => name.startsWith('mndw_'))).toEqual([]);
  });

  it('removes a stale downloaded package before downloading', () => {
    const root = makeFixture();
    const fakeBin = path.join(root, 'bin');
    const opkgLog = path.join(root, 'opkg.log');
    const pendingDir = path.join(root, 'var', 'mndw', 'pending');

    fs.mkdirSync(pendingDir, {recursive: true});
    fs.writeFileSync(path.join(pendingDir, 'mndw_0.0.1_aarch64-3.10.ipk'), 'stale');
    writeDownloadOpkg(fakeBin, 'single');
    writeFakeKeyFetcher(fakeBin);
    linkSystemTools(root, ['awk', 'sed', 'mkdir', 'rm', 'mv']);

    const result = runBootstrap(
      substituteKeyId(root, 'TESTKEY'),
      root,
      {
        FAKE_OPKG_LOG: opkgLog,
        MNDW_FETCH: 'fetch-key',
        PATH: fakeBin,
      },
    );
    const packagePath = path.join(pendingDir, 'mndw_0.0.4_aarch64-3.10.ipk');

    expect(result.status, String(result.stdout) + '\n' + String(result.stderr)).toBe(0);
    expect(fs.readFileSync(opkgLog, 'utf8')).toBe('update\ndownload mndw\ninstall ' + packagePath + '\n');
    expect(fs.existsSync(path.join(pendingDir, 'mndw_0.0.1_aarch64-3.10.ipk'))).toBe(false);
  });

  it('rejects a device with no exact supported architecture', () => {
    const root = makeFixture();
    const fakeBin = path.join(root, 'bin');

    writeExecutable(path.join(fakeBin, 'opkg'), '#!/bin/sh\necho "arch aarch64-3.10_kn 200"\\n');

    const result = runBootstrap(substituteKeyId(root, 'TESTKEY'), root, {MNDW_FETCH: 'false'});

    expect(result.status).not.toBe(0);
    expect(String(result.stdout) + '\n' + String(result.stderr)).toContain('supported architecture');
    expect(fs.existsSync(path.join(root, 'etc', 'opkg', 'mndw-feed.conf'))).toBe(false);
  });

  it('rejects wget without HTTPS before creating key or feed configuration', () => {
    const root = makeFixture();
    const fakeBin = path.join(root, 'bin');

    writeArchitectureOpkg(fakeBin);
    linkSystemTools(root, ['awk', 'sed', 'mkdir', 'rm']);

    const result = runBootstrap(
      substituteKeyId(root, 'TESTKEY'),
      root,
      {
        PATH: fakeBin,
      },
    );
    const output = String(result.stdout) + '\n' + String(result.stderr);
    const keyDir = path.join(root, 'etc', 'opkg', 'keys');
    const key = path.join(keyDir, 'TESTKEY.pub');
    const config = path.join(root, 'etc', 'opkg', 'mndw-feed.conf');

    expect(result.status).not.toBe(0);
    expect(output).toContain('wget without HTTPS: run opkg install wget-ssl ca-bundle');
    expect(fs.existsSync(keyDir)).toBe(false);
    expect(fs.existsSync(key)).toBe(false);
    expect(fs.existsSync(config)).toBe(false);
  });

  it('rejects a wget without +ssl before creating key or feed configuration', () => {
    const root = makeFixture();
    const fakeBin = path.join(root, 'bin');

    writeArchitectureOpkg(fakeBin);
    linkSystemTools(root, ['awk', 'sed', 'mkdir', 'rm']);
    writeExecutable(path.join(fakeBin, 'wget'), '#!/bin/sh\n[ "$1" = --version ] || exit 1\necho "BusyBox wget"\n');

    const result = runBootstrap(substituteKeyId(root, 'TESTKEY'), root, {PATH: fakeBin});
    const output = String(result.stdout) + '\n' + String(result.stderr);
    const keyDir = path.join(root, 'etc', 'opkg', 'keys');
    const key = path.join(keyDir, 'TESTKEY.pub');
    const config = path.join(root, 'etc', 'opkg', 'mndw-feed.conf');

    expect(result.status).not.toBe(0);
    expect(output).toContain('wget without HTTPS: run opkg install wget-ssl ca-bundle');
    expect(fs.existsSync(keyDir)).toBe(false);
    expect(fs.existsSync(key)).toBe(false);
    expect(fs.existsSync(config)).toBe(false);
  });

  it('fetches the public key with HTTPS-capable wget', () => {
    const root = makeFixture();
    const fakeBin = path.join(root, 'bin');
    const opkgLog = path.join(root, 'opkg.log');
    const wgetLog = path.join(root, 'wget.log');

    writeExecutable(
      path.join(fakeBin, 'opkg'),
      '#!/bin/sh\nset -eu\ncase "$1" in\n'
        + '  print-architecture) echo "arch aarch64-3.10 150" ;;\n'
        + '  update|install) printf "%s\\n" "$*" >> "$FAKE_OPKG_LOG" ;;\n'
        + '  *) exit 1 ;;\n'
        + 'esac\n',
    );
    writeExecutable(
      path.join(fakeBin, 'wget'),
      '#!/bin/sh\nset -eu\n'
        + 'if [ "$1" = --version ]; then echo "GNU Wget built with +ssl/gnutls"; exit 0; fi\n'
        + 'printf "%s\\n" "$*" >> "$FAKE_WGET_LOG"\n'
        + 'printf "%s\\n" "public-key"\n',
    );
    linkSystemTools(root, ['awk', 'sed', 'mkdir', 'rm', 'mv']);

    const result = runBootstrap(
      substituteKeyId(root, 'TESTKEY'),
      root,
      {
        FAKE_OPKG_LOG: opkgLog,
        FAKE_WGET_LOG: wgetLog,
        PATH: fakeBin,
      },
    );

    expect(result.status, String(result.stdout) + '\n' + String(result.stderr)).toBe(0);
    expect(fs.readFileSync(wgetLog, 'utf8')).toBe('-qO- https://feed.example.test/mndw/TESTKEY.pub\n');
    expect(fs.readFileSync(path.join(root, 'etc', 'opkg', 'keys', 'TESTKEY.pub'), 'utf8')).toBe('public-key\n');
    expect(fs.readFileSync(opkgLog, 'utf8')).toBe('update\ninstall mndw\n');
  });

  it('refuses to run with an unresolved key token', () => {
    const root = makeFixture();
    const result = runBootstrap(addRepoSource, root);

    expect(result.status).not.toBe(0);
    expect(String(result.stdout) + '\n' + String(result.stderr)).toContain('__FEED_KEY_ID__');
  });

  it('publishes a landing page for the hosted per-arch feed', () => {
    const page = fs.readFileSync(path.join(feedRoot, 'index.html'), 'utf8');

    expect(page).toContain('add_repo.sh');
    expect(page).toContain(
      'opkg update &amp;&amp; opkg install wget-ssl ca-bundle &amp;&amp; wget -qO- https://eralde.github.io/mndw-opkg-feed/add_repo.sh | sh',
    );
    expect(page).toContain('aarch64-3.10');
    expect(page).toContain('mips-3.4');
    expect(page).toContain('mipsel-3.4');
    expect(page).toContain('check_signature');
    expect(page).toContain('disabled');
  });

  it('labels legacy installer as local-feed-only', () => {
    const source = fs.readFileSync(installSource, 'utf8');

    expect(source).toContain('local feed');
    expect(source).not.toContain('eralde.github.io/mndw-opkg-feed');
  });

  it('signs per-arch indexes and publishes bootstrap assets without hosted install.sh', () => {
    const workflow = fs.readFileSync(publishWorkflow, 'utf8');

    expect(workflow).toContain('OPKG_USIGN_SECRET_KEY_B64');
    expect(workflow).toContain('OPKG_USIGN_PUBLIC_KEY_B64');
    expect(workflow).toContain('MNDW_FEED_KEY_ID');
    expect(workflow).toContain('https://github.com/openwrt/usign.git');
    expect(workflow).toContain('cmake -S');
    expect(workflow).toContain('-DUSE_LIBUBOX=OFF');
    expect(workflow).not.toContain('apt-get install -y usign');
    expect(workflow).toContain('usign -S -m');
    expect(workflow).toContain('usign -V -m');
    expect(workflow).toContain('Packages.sig');
    expect(workflow).toContain('add_repo.sh');
    expect(workflow).toContain('index.html');
    expect(workflow).toContain('out/repo/$MNDW_FEED_KEY_ID.pub');
    expect(workflow).toContain('out/repo/install.sh');
    expect(workflow).toContain('assert');
  });

  it('publishes a GitHub release from the tag changelog section after the feed', () => {
    const workflow = fs.readFileSync(publishWorkflow, 'utf8');
    const releaseIndex = workflow.indexOf('  github-release:');
    const feedIndex = workflow.indexOf('  publish-feed:');
    const releaseJob = workflow.slice(releaseIndex);

    expect(releaseIndex).toBeGreaterThan(feedIndex);
    expect(workflow).toMatch(/^permissions:\n {2}contents: read$/m);
    expect(workflow.match(/contents: write/g)).toHaveLength(1);
    expect(releaseJob).toMatch(/^ {4}needs: publish-feed$/m);
    expect(releaseJob).toMatch(/^ {4}if: github\.ref_type == 'tag'$/m);
    expect(releaseJob).toMatch(/^ {4}permissions:\n {6}contents: write$/m);
    expect(releaseJob).not.toContain('pnpm');
    expect(releaseJob).toContain('persist-credentials: false');
    expect(releaseJob).toContain(
      'node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON build/release/changelog-section.ts "$VERSION" "https://github.com/${GITHUB_REPOSITORY}/blob/${TAG}/"',
    );
    expect(releaseJob).toContain('if gh release view "$TAG"');
    expect(releaseJob).toContain(
      'gh release create "$TAG" --verify-tag --title "mndw $VERSION" --notes-file "$RUNNER_TEMP/release-notes.md"',
    );
    expect(releaseJob).toContain(
      'gh release edit "$TAG" --verify-tag --draft=false --title "mndw $VERSION" --notes-file "$RUNNER_TEMP/release-notes.md"',
    );
    expect(releaseJob).toContain('GH_TOKEN: ${{ github.token }}');
  });
});
