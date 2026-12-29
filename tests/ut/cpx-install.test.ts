// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// cpx 独立安装（proxy/install.sh）IT：验证安装剥离后 ——
//   ① wrapper 落到 CPX_BINDIR 且指向仓内 proxy/cpx-cli（symlink，独立于 insight 安装）
//   ② 幂等可重跑；替换旧 start.sh 时代生成的 regular-file wrapper
//   ③ cpx CLI 在“无 insight”前提下可用（--help 冒烟 + status 不依赖 insight 运行）
//   ④ cpx 子命令注册正确（list 在册）
//   ⑤ 不覆盖别人的 cpx：目标位置已有的 cpx 不属于本包（symlink 指向别处 /
//      内容与 cpx-cli 无关的普通文件）→ 显式 CPX_BINDIR 报错退出、文件原样；
//      自动选目录时跳到下一个候选目录，无处可去才报错退出
//   ⑥ npm install 失败的如实处理：依赖已完整 → 沿用并继续（警告）；依赖不
//      完整 → 非 0 退出（装出来的 cpx 跑不起来，不能报成功）
// CPX_BINDIR 覆盖安装目录（跳过 ~/.bashrc 修改），测试不触碰真实 PATH。

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PROXY_DIR = path.resolve(__dirname, '../../');
const INSTALL_SH = path.join(PROXY_DIR, 'install.sh');
const REPO_WRAPPER = path.join(PROXY_DIR, 'cpx-cli');

let bindir: string;
// install.sh 会往 HOME 写东西（.bashrc 的 PATH、Tab 补全文件、cpx 状态目录里的
// 装配记录）——整份用例用临时 HOME，开发机的真实 HOME 一个字节都不碰。
let home: string;

beforeAll(() => {
  bindir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpx-install-test-'));
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'cpx-install-home-'));
});

afterAll(() => {
  try { fs.rmSync(bindir, { recursive: true, force: true }); } catch { /* best-effort */ }
  try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* best-effort */ }
});

type InstallEnv = Record<string, string | undefined>;

function runInstall(extra: string[] = [], env: InstallEnv = {}) {
  const merged: InstallEnv = {
    ...process.env,
    CPX_BINDIR: bindir,
    HOME: home,
    SHELL: '/bin/bash',
    CPX_COMPLETION: 'on',
    CONTEXT_PROXY_DIR: path.join(home, 'proxy'),
    ...env,
  };
  // undefined 值 = 从环境里摘掉这个变量（自动选目录的用例不能带 CPX_BINDIR）
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(merged)) if (v !== undefined) clean[k] = v;
  return spawnSync('bash', [INSTALL_SH, ...extra], { encoding: 'utf8', env: clean });
}

describe('proxy/install.sh standalone installer', () => {
  it('installs the cpx wrapper as a symlink to the in-repo proxy/cpx-cli', () => {
    const r = runInstall();
    expect(r.status).toBe(0);
    const cpx = path.join(bindir, 'cpx');
    expect(fs.existsSync(cpx)).toBe(true);
    // symlink（非生成脚本）：独立于 insight 根 node_modules，跟随仓内 wrapper 的 tsx 回退链
    expect(fs.lstatSync(cpx).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync(cpx)).toBe(fs.realpathSync(REPO_WRAPPER));
    // 可执行
    expect((fs.statSync(cpx).mode & 0o111) !== 0).toBe(true);
    // bash 语法检查（symlink 目标即仓内 wrapper）
    const syntax = spawnSync('bash', ['-n', REPO_WRAPPER], { encoding: 'utf-8' });
    expect(syntax.status).toBe(0);
  });

  it('is idempotent (re-run keeps a valid wrapper)', () => {
    const r = runInstall();
    expect(r.status).toBe(0);
    expect(fs.lstatSync(path.join(bindir, 'cpx')).isSymbolicLink()).toBe(true);
  });

  it('装配 Tab 补全：与 npm 装法同一条命令，写临时 HOME 的用户级补全目录并留装配记录', () => {
    const r = runInstall();
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('已安装 →');
    const installed = path.join(home, '.local', 'share', 'bash-completion', 'completions', 'cpx');
    expect(fs.existsSync(installed), r.stderr).toBe(true);
    expect(fs.readFileSync(installed, 'utf8')).toContain('complete -F _cpx cpx');
    expect(fs.existsSync(path.join(home, 'proxy', 'completion-installed'))).toBe(true);
    // 登录 shell 是 bash：不装 zsh
    expect(fs.existsSync(path.join(home, '.zfunc'))).toBe(false);
  });

  it('replaces a stale regular-file wrapper left by the old start.sh generation', () => {
    const cpx = path.join(bindir, 'cpx');
    fs.rmSync(cpx, { force: true });
    // 旧安装器生成的 wrapper 脚本：内容里必然引用本包的 cpx-cli（归属判据）
    fs.writeFileSync(cpx, '#!/bin/bash\nexec tsx "$(dirname "$0")/../cpx-cli" "$@"\n', { mode: 0o755 });
    const r = runInstall();
    expect(r.status).toBe(0);
    expect(fs.lstatSync(cpx).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync(cpx)).toBe(fs.realpathSync(REPO_WRAPPER));
  });

  it('does not clobber a foreign cpx: explicit CPX_BINDIR → exit 1, file untouched', () => {
    const foreignDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpx-install-foreign-'));
    const foreign = path.join(foreignDir, 'cpx');
    try {
      // 与本包无关的同名工具（另一个包的启动器）
      fs.writeFileSync(foreign, '#!/bin/sh\necho "some other cpx"\n', { mode: 0o755 });
      const r = runInstall([], { CPX_BINDIR: foreignDir });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('不属于本包');
      expect(r.stderr).toContain('不覆盖');
      expect(fs.lstatSync(foreign).isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(foreign, 'utf8')).toContain('some other cpx');
    } finally {
      fs.rmSync(foreignDir, { recursive: true, force: true });
    }
  });

  it('does not clobber a foreign cpx symlink either (points outside this package)', () => {
    const foreignDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpx-install-foreignlink-'));
    const foreign = path.join(foreignDir, 'cpx');
    try {
      const otherTool = path.join(foreignDir, 'other-tool.sh');
      fs.writeFileSync(otherTool, '#!/bin/sh\necho other\n', { mode: 0o755 });
      fs.symlinkSync(otherTool, foreign);
      const r = runInstall([], { CPX_BINDIR: foreignDir });
      expect(r.status).toBe(1);
      expect(fs.lstatSync(foreign).isSymbolicLink()).toBe(true);
      expect(fs.realpathSync(foreign)).toBe(otherTool);
    } finally {
      fs.rmSync(foreignDir, { recursive: true, force: true });
    }
  });

  it('cpx --help works without insight (CLI boots; list registered)', () => {
    const r = spawnSync(path.join(bindir, 'cpx'), ['--help'], { encoding: 'utf-8', timeout: 60_000 });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('cpx list');
    expect(r.stdout).toContain('捕获无需 insight');
  }, 90_000);

  it('cpx status runs with insight not required (empty capture dir)', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpx-status-test-'));
    try {
      const r = spawnSync(path.join(bindir, 'cpx'), ['status'], {
        encoding: 'utf-8',
        timeout: 60_000,
        env: { ...process.env, CONTEXT_PROXY_DIR: tmpDir },
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('captures dir');
      // insight 状态行不再承诺“下次 cpx <agent> 自动拉起”
      expect(r.stdout).not.toContain('will auto-start');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 90_000);
});

describe('proxy/install.sh automatic bindir (no CPX_BINDIR)', () => {
  // 自动模式的候选顺序以 /usr/local/bin 打头：它可写（root / 特殊权限）时用例
  // 会真往系统目录里装——这种情况跳过，不拿开发机做实验。
  const systemBinUsable = (() => {
    try { return fs.existsSync('/usr/local/bin') && fs.accessSync('/usr/local/bin', fs.constants.W_OK) === undefined; } catch { return false; }
  })();

  it('skips a candidate dir whose cpx belongs to someone else and installs to the next one', function () {
    if (systemBinUsable) this.skip();
    const h = fs.mkdtempSync(path.join(os.tmpdir(), 'cpx-install-auto-home-'));
    try {
      const localBin = path.join(h, '.local', 'bin');
      const homeBin = path.join(h, 'bin');
      fs.mkdirSync(localBin, { recursive: true });
      fs.mkdirSync(homeBin, { recursive: true });
      const foreign = path.join(localBin, 'cpx');
      fs.writeFileSync(foreign, '#!/bin/sh\necho "some other cpx"\n', { mode: 0o755 });
      const r = runInstall([], { CPX_BINDIR: undefined, HOME: h, CONTEXT_PROXY_DIR: path.join(h, 'proxy') });
      expect(r.status, r.stderr).toBe(0);
      expect(fs.realpathSync(path.join(homeBin, 'cpx'))).toBe(fs.realpathSync(REPO_WRAPPER));
      expect(fs.existsSync(path.join(localBin, 'cpx'))).toBe(true);
      expect(fs.readFileSync(foreign, 'utf8')).toContain('some other cpx');
    } finally {
      fs.rmSync(h, { recursive: true, force: true });
    }
  }, 90_000);

  it('exits 1 (and overwrites nothing) when every candidate is taken by a foreign cpx', function () {
    if (systemBinUsable) this.skip();
    const h = fs.mkdtempSync(path.join(os.tmpdir(), 'cpx-install-auto-home-'));
    try {
      const localBin = path.join(h, '.local', 'bin');
      fs.mkdirSync(localBin, { recursive: true });
      const foreign = path.join(localBin, 'cpx');
      fs.writeFileSync(foreign, '#!/bin/sh\necho "some other cpx"\n', { mode: 0o755 });
      const r = runInstall([], { CPX_BINDIR: undefined, HOME: h, CONTEXT_PROXY_DIR: path.join(h, 'proxy') });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('不覆盖');
      expect(fs.readFileSync(foreign, 'utf8')).toContain('some other cpx');
    } finally {
      fs.rmSync(h, { recursive: true, force: true });
    }
  }, 90_000);
});

describe('proxy/install.sh npm install failure handling', () => {
  // install.sh 以自身所在目录为仓库根（cd "$SCRIPT_DIR"），所以依赖分支用仓的
  // 最小副本跑：真实 install.sh / package.json / cpx-cli + 可控的 node_modules。
  // PATH 前置一个必失败的 npm 桩，模拟离线 / registry 不可达。
  function makeRepoCopy(withDeps: boolean): string {
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'cpx-install-copy-'));
    for (const f of ['install.sh', 'package.json', 'cpx-cli']) fs.copyFileSync(path.join(PROXY_DIR, f), path.join(copy, f));
    const fakeBin = path.join(copy, 'fake-bin');
    fs.mkdirSync(fakeBin);
    fs.writeFileSync(path.join(fakeBin, 'npm'), '#!/bin/sh\necho "npm: network unreachable" >&2\nexit 1\n', { mode: 0o755 });
    fs.writeFileSync(path.join(fakeBin, 'npx'), '#!/bin/sh\necho "npx: network unreachable" >&2\nexit 1\n', { mode: 0o755 });
    if (withDeps) {
      const deps = Object.keys(JSON.parse(fs.readFileSync(path.join(PROXY_DIR, 'package.json'), 'utf8')).dependencies ?? {});
      for (const d of deps) {
        fs.mkdirSync(path.join(copy, 'node_modules', d), { recursive: true });
        fs.writeFileSync(path.join(copy, 'node_modules', d, 'package.json'), '{"name":"' + d + '"}');
      }
      // 收尾的 completion 装配会经 cpx-cli 起一次 cpx：给个只回 0 的 tsx 桩
      fs.mkdirSync(path.join(copy, 'node_modules', '.bin'));
      fs.writeFileSync(path.join(copy, 'node_modules', '.bin', 'tsx'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    }
    return copy;
  }

  function runCopy(copy: string, bindirTarget: string, h: string) {
    return spawnSync('bash', [path.join(copy, 'install.sh')], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${path.join(copy, 'fake-bin')}${path.delimiter}${process.env.PATH ?? ''}`,
        CPX_BINDIR: bindirTarget,
        HOME: h,
        SHELL: '/bin/bash',
        CPX_COMPLETION: 'on',
        CONTEXT_PROXY_DIR: path.join(h, 'proxy'),
      },
      timeout: 60_000,
    });
  }

  it('npm install fails and node_modules is incomplete → exit 1 (cpx would not run)', () => {
    const copy = makeRepoCopy(false);
    const target = fs.mkdtempSync(path.join(os.tmpdir(), 'cpx-install-bindir-'));
    const h = fs.mkdtempSync(path.join(os.tmpdir(), 'cpx-install-home-'));
    try {
      const r = runCopy(copy, target, h);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('依赖不完整');
      expect(fs.existsSync(path.join(target, 'cpx'))).toBe(false); // 没装出一个跑不起来的 cpx
    } finally {
      for (const d of [copy, target, h]) fs.rmSync(d, { recursive: true, force: true });
    }
  }, 90_000);

  it('npm install fails but node_modules is already complete → warn and finish the install', () => {
    const copy = makeRepoCopy(true);
    const target = fs.mkdtempSync(path.join(os.tmpdir(), 'cpx-install-bindir-'));
    const h = fs.mkdtempSync(path.join(os.tmpdir(), 'cpx-install-home-'));
    try {
      const r = runCopy(copy, target, h);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stderr).toContain('npm install 失败');
      expect(r.stderr).toContain('沿用现有依赖');
      expect(fs.realpathSync(path.join(target, 'cpx'))).toBe(fs.realpathSync(path.join(copy, 'cpx-cli')));
    } finally {
      for (const d of [copy, target, h]) fs.rmSync(d, { recursive: true, force: true });
    }
  }, 90_000);
});

// PR#1 审查意见回归锁：README「方式二：源码安装」的 cd 目标必须是真实克隆
// 产生的目录名（仓库名，git clone 默认目标 = URL 末段），而不是 npm 包名——
// 曾写成 `cd context-cpx`，按文档操作即 no such directory。用例按文档原样
// 真实克隆本仓（本地传输、无网络），再验证 cd 目标存在且 install.sh 可达。
describe('README 源码安装指引（clone 目录名 = 仓库名）', () => {
  it('git clone 后按 README 的 cd 目标能进入仓内并看到 install.sh', () => {
    const readme = fs.readFileSync(path.join(PROXY_DIR, 'README.md'), 'utf8');
    const m = readme.match(/git clone <本仓地址>\s*&&\s*cd (\S+)/);
    expect(m).not.toBeNull();
    const cdTarget = m![1];

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cpx-readme-clone-'));
    try {
      // 不指定目标目录：git 按源路径末段命名（与真 URL 克隆同规则）
      const r = spawnSync('git', ['clone', '--quiet', PROXY_DIR], {
        encoding: 'utf8',
        cwd: tmpRoot,
        timeout: 120_000,
      });
      expect(r.status).toBe(0);
      const cloned = path.join(tmpRoot, cdTarget);
      expect(fs.existsSync(cloned)).toBe(true);
      expect(fs.existsSync(path.join(cloned, 'install.sh'))).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 150_000);
});
