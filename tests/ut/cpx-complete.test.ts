// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT OF MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// Tab 补全 IT：候选逻辑各上下文（首词子命令/agent 命令、--agent profiles、
// config dedup on/off、status flags、agent 域不越界）+ 脚本产物（bash/zsh
// 纯静态词表）+ 首启一次性装配（npm 12 起安装脚本不运行，补全改在首次运行时落盘）
// + 真 wrapper 的冒烟（__complete 候选 / list 触发首启装配 / --version 不碰盘）。

import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { completeCandidates, bashScript, zshScript, runCompletion, ensureCompletionInstalled } from '../../src/cli/cpx-complete';

const WRAPPER = path.join(path.resolve(__dirname, '../../'), 'cpx-cli');

describe('completeCandidates 上下文', () => {
  it('首词：子命令 + agent 命令 + 顶层 flag；前缀过滤', () => {
    const all = completeCandidates(['cpx', '']);
    for (const w of ['list', 'status', 'config', 'completion', 'claude', 'opencode', '--agent']) {
      expect(all).toContain(w);
    }
    expect(completeCandidates(['cpx', 'st'])).toEqual(['status']);
    expect(completeCandidates(['cpx', 'cl'])).toEqual(['claude']);
  });

  it('--agent 值参数场景；其余值参数无候选', () => {
    expect(completeCandidates(['cpx', '--agent', ''])).toEqual(
      ['claude', 'opencode', 'cannbot', 'codex', 'dsh', 'openai', 'generic'],
    );
    expect(completeCandidates(['cpx', '--agent', 'c'])).toEqual(['claude', 'cannbot', 'codex']);
  });

  it('config：dedup → on/off；status：--kill/--all', () => {
    expect(completeCandidates(['cpx', 'config', ''])).toEqual(['dedup']);
    expect(completeCandidates(['cpx', 'config', 'dedup', ''])).toEqual(['on', 'off']);
    expect(completeCandidates(['cpx', 'status', '-'])).toEqual(['--kill', '--all']);
  });

  it('agent 命令域不越界：透传参数无候选（flag 词仅 agent 紧随其后的首段给保留 flag）', () => {
    expect(completeCandidates(['cpx', 'claude', ''])).toEqual([]);
    expect(completeCandidates(['cpx', 'opencode', '--mo'])).toEqual([]);
    expect(completeCandidates(['cpx', 'claude', 'src/', ''])).toEqual([]);
    expect(completeCandidates(['cpx', '-'])).toEqual(['--agent', '--help', '--version', '-h', '-v']);
    expect(completeCandidates(['cpx', 'ls', 'x'])).toEqual([]);
  });
});

describe('completion 脚本与安装', () => {
  it('bash/zsh 脚本为纯静态词表（零子进程/零 node）', () => {
    expect(bashScript()).toContain('complete -F _cpx cpx');
    expect(bashScript()).not.toContain('-o default');
    // 纯静态：不回发 cpx、不调 node（compgen 为 bash 内建，零进程）
    expect(bashScript()).not.toContain('cpx __complete');
    expect(bashScript()).not.toContain('node ');
    // 静态词表内嵌子命令注册表（后接 agent 命令与 flag）
    expect(bashScript()).toContain('words="list ls status config completion ');
    expect(zshScript()).toContain('bashcompinit');
    expect(zshScript()).toContain('dedup');
  });
  it('runCompletion：非法 shell → 2；--install 落盘到用户补全目录', () => {
    const outs: string[] = []; const errs: string[] = [];
    expect(runCompletion(['fish'], m => outs.push(m), m => errs.push(m)).code).toBe(2);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cpx-complete-home-'));
    const prevHome = process.env.HOME;
    process.env.HOME = home;
    try {
      expect(runCompletion(['bash', '--install'], m => outs.push(m), m => errs.push(m)).code).toBe(0);
      const installed = path.join(home, '.local', 'share', 'bash-completion', 'completions', 'cpx');
      expect(fs.existsSync(installed)).toBe(true);
      expect(fs.readFileSync(installed, 'utf8')).toContain('complete -F _cpx cpx');
    } finally { process.env.HOME = prevHome; }
  });
  it('zsh --install：_cpx 落盘 + .zshrc fpath/compinit 幂等追加', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cpx-complete-zsh-'));
    const prevHome = process.env.HOME;
    process.env.HOME = home;
    const outs: string[] = []; const errs: string[] = [];
    try {
      runCompletion(['zsh', '--install'], m => outs.push(m), m => errs.push(m));
      runCompletion(['zsh', '--install'], m => outs.push(m), m => errs.push(m));
      expect(fs.readFileSync(path.join(home, '.zfunc', '_cpx'), 'utf8')).toContain('dedup');
      const rc = fs.readFileSync(path.join(home, '.zshrc'), 'utf8');
      expect(rc.match(/fpath=\(~\/\.zfunc/g)?.length).toBe(1);
      expect(rc.match(/compinit/g)?.length).toBe(2); // 一行内 autoload…compinit && compinit 两次出现
    } finally { process.env.HOME = prevHome; }
  });
  it('首启装配：bash 用户只装 bash；写记录后再不重复', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cpx-bootstrap-bash-'));
    const state = path.join(home, 'state-proxy');
    const prev = { HOME: process.env.HOME, SHELL: process.env.SHELL, CPX_COMPLETION: process.env.CPX_COMPLETION, CONTEXT_PROXY_DIR: process.env.CONTEXT_PROXY_DIR };
    const errors: string[] = [];
    const prevError = console.error;
    console.error = (m: string) => errors.push(m);
    process.env.HOME = home; process.env.SHELL = '/bin/bash';
    process.env.CPX_COMPLETION = 'on'; process.env.CONTEXT_PROXY_DIR = state;
    try {
      const installed = path.join(home, '.local', 'share', 'bash-completion', 'completions', 'cpx');
      const stamp = path.join(state, 'completion-installed');
      expect(fs.existsSync(installed)).toBe(false);
      ensureCompletionInstalled();
      expect(fs.readFileSync(installed, 'utf8')).toContain('complete -F _cpx cpx');
      expect(fs.existsSync(path.join(home, '.zfunc', '_cpx'))).toBe(false);
      expect(fs.existsSync(stamp)).toBe(true);
      // 提示只走 stderr（stdout 留给命令输出），且说明装到了哪里
      expect(errors.join('\n')).toContain(installed);

      // 第二次启动不再碰盘：删掉补全文件再启动，不会被补回
      fs.rmSync(installed);
      errors.length = 0;
      ensureCompletionInstalled();
      expect(fs.existsSync(installed)).toBe(false);
      expect(errors).toEqual([]);
    } finally {
      Object.entries(prev).forEach(([k, v]) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; });
      console.error = prevError;
    }
  });
  it('首启装配：zsh 用户（家目录有 .zshrc）bash + zsh 都装', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cpx-bootstrap-zsh-'));
    fs.writeFileSync(path.join(home, '.zshrc'), 'export PATH=$HOME/bin:$PATH\n');
    const state = path.join(home, 'state-proxy');
    const prev = { HOME: process.env.HOME, SHELL: process.env.SHELL, CPX_COMPLETION: process.env.CPX_COMPLETION, CONTEXT_PROXY_DIR: process.env.CONTEXT_PROXY_DIR };
    const prevError = console.error;
    console.error = () => {};
    process.env.HOME = home; process.env.SHELL = '/bin/bash'; // 登录 shell 不是 zsh，靠 .zshrc 判定
    process.env.CPX_COMPLETION = 'on'; process.env.CONTEXT_PROXY_DIR = state;
    try {
      ensureCompletionInstalled();
      expect(fs.existsSync(path.join(home, '.local', 'share', 'bash-completion', 'completions', 'cpx'))).toBe(true);
      expect(fs.readFileSync(path.join(home, '.zfunc', '_cpx'), 'utf8')).toContain('dedup');
      expect(fs.readFileSync(path.join(home, '.zshrc'), 'utf8')).toContain('fpath=(~/.zfunc $fpath)');
      expect(fs.existsSync(path.join(state, 'completion-installed'))).toBe(true);
    } finally {
      Object.entries(prev).forEach(([k, v]) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; });
      console.error = prevError;
    }
  });
  it('CPX_COMPLETION=off：完全不装配，也不留记录', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cpx-bootstrap-off-'));
    const state = path.join(home, 'state-proxy');
    const prev = { HOME: process.env.HOME, SHELL: process.env.SHELL, CPX_COMPLETION: process.env.CPX_COMPLETION, CONTEXT_PROXY_DIR: process.env.CONTEXT_PROXY_DIR };
    process.env.HOME = home; process.env.SHELL = '/bin/bash';
    process.env.CPX_COMPLETION = 'off'; process.env.CONTEXT_PROXY_DIR = state;
    try {
      ensureCompletionInstalled();
      expect(fs.existsSync(path.join(home, '.local', 'share', 'bash-completion', 'completions', 'cpx'))).toBe(false);
      expect(fs.existsSync(state)).toBe(false);
    } finally {
      Object.entries(prev).forEach(([k, v]) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; });
    }
  });
  it('装配失败不抛、也记一次（不在每次启动时反复尝试）', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cpx-bootstrap-fail-'));
    // 让 bash 补全目录不可写：在其父目录位置放一个同名普通文件
    fs.writeFileSync(path.join(home, '.local'), 'not a directory');
    const state = path.join(home, 'state-proxy');
    const prev = { HOME: process.env.HOME, SHELL: process.env.SHELL, CPX_COMPLETION: process.env.CPX_COMPLETION, CONTEXT_PROXY_DIR: process.env.CONTEXT_PROXY_DIR };
    const prevError = console.error;
    console.error = () => {};
    process.env.HOME = home; process.env.SHELL = '/bin/bash';
    process.env.CPX_COMPLETION = 'on'; process.env.CONTEXT_PROXY_DIR = state;
    try {
      expect(() => ensureCompletionInstalled()).not.toThrow();
      expect(fs.existsSync(path.join(state, 'completion-installed'))).toBe(true);
    } finally {
      Object.entries(prev).forEach(([k, v]) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; });
      console.error = prevError;
    }
  });
  it('`cpx completion --install`（不带 shell）按用户环境装配，并记为已装配', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cpx-bootstrap-cli-'));
    const state = path.join(home, 'state-proxy');
    const prev = { HOME: process.env.HOME, SHELL: process.env.SHELL, CPX_COMPLETION: process.env.CPX_COMPLETION, CONTEXT_PROXY_DIR: process.env.CONTEXT_PROXY_DIR };
    const outs: string[] = []; const errs: string[] = [];
    process.env.HOME = home; process.env.SHELL = '/bin/zsh';
    process.env.CONTEXT_PROXY_DIR = state;
    try {
      expect(runCompletion(['--install'], m => outs.push(m), m => errs.push(m)).code).toBe(0);
      expect(outs.join('\n')).toContain(path.join(home, '.local', 'share', 'bash-completion', 'completions', 'cpx'));
      expect(outs.join('\n')).toContain(path.join(home, '.zfunc', '_cpx'));
      expect(fs.existsSync(path.join(state, 'completion-installed'))).toBe(true);
      // 之后首启装配不再重复
      process.env.CPX_COMPLETION = 'on';
      fs.rmSync(path.join(home, '.zfunc', '_cpx'));
      ensureCompletionInstalled();
      expect(fs.existsSync(path.join(home, '.zfunc', '_cpx'))).toBe(false);
      expect(runCompletion(['fish', '--install'], m => outs.push(m), m => errs.push(m)).code).toBe(2);
    } finally {
      Object.entries(prev).forEach(([k, v]) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; });
    }
  });
});

describe('__complete 真 wrapper 冒烟', () => {
  it('cpx __complete 整行词表 → 候选行输出', () => {
    const r = spawnSync('bash', [WRAPPER, '__complete', 'cpx', 'st'], { encoding: 'utf8', timeout: 30_000 });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('status');
  });
  it('静态上下文零进程：node/cpx 全灭仍可补全（静态词表路由，无动态分支）', () => {
    const stub = fs.mkdtempSync(path.join(os.tmpdir(), 'cpx-node-stub-'));
    fs.writeFileSync(path.join(stub, 'node'), '#!/bin/sh\nexit 9\n');
    fs.chmodSync(path.join(stub, 'node'), 0o755);
    fs.writeFileSync(path.join(stub, 'cpx'), '#!/bin/sh\nexit 9\n');
    fs.chmodSync(path.join(stub, 'cpx'), 0o755);
    const scriptFile = path.join(stub, 'completion.sh');
    fs.writeFileSync(scriptFile, bashScript());
    const run = (line: string) => spawnSync('bash', ['-c', `source ${JSON.stringify(scriptFile)}; ${line}`], {
      encoding: 'utf8', timeout: 15_000,
      env: { ...process.env, PATH: `${stub}:${process.env.PATH}` },
    });
    const a = run('COMP_WORDS=(cpx st); COMP_CWORD=1; _cpx; echo "${COMPREPLY[@]}"');
    expect(a.stdout.trim()).toBe('status');
    const b = run('COMP_WORDS=(cpx config dedup ""); COMP_CWORD=3; _cpx; echo "${COMPREPLY[@]}"');
    expect(b.stdout.trim()).toBe('on off');
    fs.rmSync(stub, { recursive: true, force: true });
  });
  it('真 CLI 首次运行（list）装配 bash 补全并留记录；第二次运行不再装配', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cpx-first-run-'));
    const env = { ...process.env, HOME: home, SHELL: '/bin/bash', CPX_COMPLETION: 'on', CONTEXT_PROXY_DIR: path.join(home, 'proxy') };
    const first = spawnSync('bash', [WRAPPER, 'list'], { encoding: 'utf8', timeout: 60_000, env });
    expect(first.status, first.stderr).toBe(0);
    const installed = path.join(home, '.local', 'share', 'bash-completion', 'completions', 'cpx');
    expect(fs.existsSync(installed), first.stderr).toBe(true);
    expect(fs.existsSync(path.join(home, 'proxy', 'completion-installed'))).toBe(true);
    // 装配提示不混进命令输出
    expect(first.stdout).not.toContain('已安装 →');
    expect(first.stderr).toContain('已安装 →');
    const second = spawnSync('bash', [WRAPPER, 'list'], { encoding: 'utf8', timeout: 60_000, env });
    expect(second.status, second.stderr).toBe(0);
    expect(second.stderr).not.toContain('已安装 →');
    fs.rmSync(home, { recursive: true, force: true });
  });
  it('--version / --help / __complete 不触发装配（纯查询与 TAB 热路径不碰盘）', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cpx-no-touch-'));
    const env = { ...process.env, HOME: home, SHELL: '/bin/bash', CPX_COMPLETION: 'on', CONTEXT_PROXY_DIR: path.join(home, 'proxy') };
    for (const args of [['--version'], ['--help'], ['__complete', 'cpx', 'st']]) {
      const r = spawnSync('bash', [WRAPPER, ...args], { encoding: 'utf8', timeout: 60_000, env });
      expect(r.status, `${args.join(' ')}: ${r.stderr}`).toBe(0);
    }
    expect(fs.existsSync(path.join(home, '.local'))).toBe(false);
    expect(fs.existsSync(path.join(home, 'proxy'))).toBe(false);
    fs.rmSync(home, { recursive: true, force: true });
  });
});
