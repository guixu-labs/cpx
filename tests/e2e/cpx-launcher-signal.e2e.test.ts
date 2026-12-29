// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// npm 启动器 bin/cpx.mjs 旅程（npm install -g 后 `cpx` 命令指向它；被测物 =
// 真启动器进程 → 真 cpx-cli → 真 agent，三层进程链）：
//   ① 启动器收到一拍 SIGTERM：转发给 cpx-cli，自己留下等它。cpx-cli 的退出
//      跟随 agent（第一拍信号不替 agent 决定生死）——所以 agent 还在、启动器
//      还在；agent 自行退出（退出码 7）后整条链收尾，启动器以 agent 的退出码
//      退出。修复前启动器只注册了 exit：`kill <cpx 的 pid>` 只结束外层，
//      cpx-cli / 代理 / agent 全部成为孤儿。
//   ② 两拍 SIGTERM（间隔 > 重复窗口）：cpx-cli 结束 agent 再完整收尾；启动器
//      透传退出码 143（agent 被 SIGTERM 结束），进程链上无孤儿。
//   ③ 仓路径含空格（wrapper 变量全加引号）：`<含 空格>/cpx-cli --version`
//      正常运行并报出该副本的路径（修复前裸 $TSX 被按空格拆词，启动即失败）。

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createSandbox, type Sandbox } from './harness/sandbox';
import { rawAgent } from './harness/fake-agent';
import { runCommand, type CpxRunResult } from './harness/session';
import { REPO_ROOT } from './harness/constants';

let sandbox: Sandbox;

beforeAll(() => {
  sandbox = createSandbox('cpx-launcher-sig-');
});

afterAll(() => {
  sandbox.cleanup();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const LAUNCHER = path.join(REPO_ROOT, 'bin', 'cpx.mjs');
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// 进程链三层的 cmdline 形态（都以同一个 agent 路径结尾，靠各自的入口文件名区分）：
//   启动器   /usr/bin/node <仓>/bin/cpx.mjs --agent generic <agent>
//   cpx-cli  /usr/bin/node --import <loader> <仓>/src/cli/cpx-cli.ts --agent generic <agent>
//   agent    node <sandbox>/bin/<name>            （shebang 启动，argv[0] 是裸 node）
// 前两者由 process.execPath 绝对路径 spawn，node 前可带目录——匹配时必须允许。
const patterns = (agentPath: string) => {
  const a = escapeRe(agentPath);
  return {
    launcher: `^(\\S*/)?node ${escapeRe(LAUNCHER)} --agent generic ${a}( |$)`,
    cli: `^(\\S*/)?node .*cpx-cli\\.ts --agent generic ${a}( |$)`,
    agent: `^(\\S*/)?node ${a}( |$)`,
  };
};
const alive = (pattern: string): boolean => spawnSync('pgrep', ['-f', pattern]).status === 0;

interface LauncherRun {
  child: ChildProcess;
  done: Promise<CpxRunResult>;
}

function startLauncher(agentPath: string): LauncherRun {
  const child = spawn(process.execPath, [LAUNCHER, '--agent', 'generic', agentPath], {
    env: sandbox.env(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout!.on('data', (d) => { output += d; });
  child.stderr!.on('data', (d) => { output += d; });
  const timer = setTimeout(() => {
    output += '\n[E2E] launcher timeout — killing';
    try { child.kill('SIGKILL'); } catch { /* gone */ }
  }, 90_000);
  const done = new Promise<CpxRunResult>((resolve) => {
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? -1, output }); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, output: `${output}\n[E2E] spawn error: ${e.message}` }); });
  });
  return { child, done };
}

describe('cpx npm 启动器 bin/cpx.mjs：信号转发 / 退出码 / 含空格路径', () => {
  it('① 一拍 SIGTERM：启动器转发并留下等 cpx-cli；agent 不被打扰，整条链随 agent 退出收尾', async () => {
    // agent 4s 后自行以退出码 7 退出（证明退出码是 agent 的、一路透传到启动器）
    const agent = rawAgent(sandbox, 'fake-launcher-exit', `
setTimeout(() => process.exit(7), 4000);
setInterval(() => {}, 1000);
`);
    const p = patterns(agent.path);
    const run = startLauncher(agent.path);
    try {
      const deadline = Date.now() + 20_000;
      while (!alive(p.cli) || !alive(p.agent)) {
        if (run.child.exitCode !== null) throw new Error(`启动器提前退出（code=${run.child.exitCode}）`);
        if (Date.now() > deadline) throw new Error('cpx-cli / agent 20s 内未起来');
        await sleep(100);
      }
      expect(alive(p.launcher)).toBe(true);

      // 一拍 SIGTERM 打给启动器
      const firstAt = Date.now();
      run.child.kill('SIGTERM');
      await sleep(1500);
      expect(run.child.exitCode, '启动器必须留下等 cpx-cli（不能只结束外层）').toBeNull();
      expect(run.child.signalCode).toBeNull();
      expect(alive(p.cli), 'cpx-cli 必须还在').toBe(true);
      expect(alive(p.agent), '第一拍信号不得结束 agent').toBe(true);

      // agent 自行退出 → cpx-cli 收尾 → 启动器以 agent 的退出码退出
      const done = await run.done;
      expect(done.code, `launcher output:\n${done.output}`).toBe(7);
      expect(done.output, `launcher output:\n${done.output}`).not.toContain('第二次');
      expect(Date.now() - firstAt).toBeGreaterThan(2_000); // 是等 agent，不是被信号结束的

      // 进程链无孤儿
      await sleep(300);
      expect(alive(p.cli), 'cpx-cli 必须随收尾退出').toBe(false);
      expect(alive(p.agent), 'agent 必须已退出').toBe(false);
    } finally {
      try { run.child.kill('SIGKILL'); } catch { /* gone */ }
      spawnSync('pkill', ['-9', '-f', p.agent]);
    }
  }, 120_000);

  it('② 两拍 SIGTERM（间隔 > 重复窗口）：结束 agent 并完整收尾，启动器退出码 143', async () => {
    // 不处理 SIGTERM 的常驻 agent：被 cpx-cli 代发 SIGTERM 结束 → 128 + 15
    const agent = rawAgent(sandbox, 'fake-launcher-stay', `
setInterval(() => {}, 1000);
`);
    const p = patterns(agent.path);
    const run = startLauncher(agent.path);
    try {
      const deadline = Date.now() + 20_000;
      while (!alive(p.cli) || !alive(p.agent)) {
        if (run.child.exitCode !== null) throw new Error(`启动器提前退出（code=${run.child.exitCode}）`);
        if (Date.now() > deadline) throw new Error('cpx-cli / agent 20s 内未起来');
        await sleep(100);
      }

      const firstAt = Date.now();
      run.child.kill('SIGTERM');
      await sleep(Math.max(0, 1100 - (Date.now() - firstAt)));
      expect(alive(p.agent), '第一拍不结束 agent').toBe(true);
      run.child.kill('SIGTERM');

      const done = await run.done;
      expect(done.output, `launcher output:\n${done.output}`).toContain('第二次');
      expect(done.code, `launcher output:\n${done.output}`).toBe(128 + 15);
      expect(Date.now() - firstAt).toBeLessThan(10_000);

      await sleep(300);
      expect(alive(p.agent), 'agent 必须随收尾结束').toBe(false);
      expect(alive(p.cli), 'cpx-cli 必须随收尾退出').toBe(false);
    } finally {
      try { run.child.kill('SIGKILL'); } catch { /* gone */ }
      spawnSync('pkill', ['-9', '-f', p.agent]);
    }
  }, 120_000);

  it('③ 仓路径含空格：<含 空格>/cpx-cli --version 正常运行并报出该副本路径', async () => {
    // 模拟「多仓共存」下装在含空格目录里的另一份副本：wrapper + 源码 + package.json
    // 复制过去，node_modules 软链回本仓（wrapper 经 readlink -f 解析自身位置）
    const copy = path.join(sandbox.root, 'with spaces', 'cpx copy');
    fs.mkdirSync(copy, { recursive: true });
    for (const f of ['cpx-cli', 'package.json']) fs.copyFileSync(path.join(REPO_ROOT, f), path.join(copy, f));
    fs.cpSync(path.join(REPO_ROOT, 'src'), path.join(copy, 'src'), { recursive: true });
    fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(copy, 'node_modules'), 'dir');

    const r = await runCommand(sandbox, 'bash', [path.join(copy, 'cpx-cli'), '--version']);
    expect(r.code, `wrapper output:\n${r.output}`).toBe(0);
    expect(r.output).toMatch(/cpx v\d+\.\d+\.\d+/);
    expect(r.output, `wrapper output:\n${r.output}`).toContain(`(${copy})`);
    expect(r.output, `wrapper output:\n${r.output}`).not.toContain(`(${REPO_ROOT})`); // 报的是副本，不是本仓
  }, 60_000);

  it('④ 一拍 SIGHUP 两份（内核群发 + 启动器转发）去重：agent 存活陪跑，不被误判为第二拍', async () => {
    // 挂断时内核给整个前台进程组一份，启动器又会 child.kill('SIGHUP') 转发一份——
    // cpx-cli 同拍收到两份 SIGHUP，第二份必须被去重窗口丢弃，不得误判成「再发一次」
    const agent = rawAgent(sandbox, 'fake-launcher-hup', `
setInterval(() => {}, 1000);
`);
    const p = patterns(agent.path);
    const run = startLauncher(agent.path);
    try {
      const deadline = Date.now() + 20_000;
      while (!alive(p.cli) || !alive(p.agent)) {
        if (run.child.exitCode !== null) throw new Error(`启动器提前退出（code=${run.child.exitCode}）`);
        if (Date.now() > deadline) throw new Error('cpx-cli / agent 20s 内未起来');
        await sleep(100);
      }

      run.child.kill('SIGHUP');
      await sleep(150);
      run.child.kill('SIGHUP');
      await sleep(500);
      expect(run.child.exitCode, '一拍 SIGHUP 后启动器必须留下等 cpx-cli').toBeNull();
      expect(alive(p.cli), 'cpx-cli 必须还在').toBe(true);
      expect(alive(p.agent), '去重应把同拍第二份 SIGHUP 当重复，不得 terminate agent').toBe(true);
    } finally {
      try { run.child.kill('SIGKILL'); } catch { /* gone */ }
      spawnSync('pkill', ['-9', '-f', p.agent]);
    }
  }, 120_000);

  it('⑤ SIGQUIT（kill -QUIT / Ctrl+\\）不再裸死：启动器转发、cpx-cli 注册 handler，两拍结束 agent 并完整收尾', async () => {
    // SIGQUIT 此前在 cpx-cli 无 handler：Node 默认动作直接终止（exit 131、exit 事件
    // 不触发）→ 代理/agent 孤儿、压缩导入全丢。修复后与 SIGTERM 同样「第一拍等待、
    // 第二拍结束 agent」。
    const agent = rawAgent(sandbox, 'fake-launcher-quit', `
setInterval(() => {}, 1000);
`);
    const p = patterns(agent.path);
    const run = startLauncher(agent.path);
    try {
      const deadline = Date.now() + 20_000;
      while (!alive(p.cli) || !alive(p.agent)) {
        if (run.child.exitCode !== null) throw new Error(`启动器提前退出（code=${run.child.exitCode}）`);
        if (Date.now() > deadline) throw new Error('cpx-cli / agent 20s 内未起来');
        await sleep(100);
      }

      const firstAt = Date.now();
      run.child.kill('SIGQUIT');
      await sleep(500);
      expect(run.child.exitCode, '第一拍 SIGQUIT 后启动器必须留下（cpx-cli 不得裸死）').toBeNull();
      expect(alive(p.cli), 'cpx-cli 不得裸死').toBe(true);
      expect(alive(p.agent), '第一拍 SIGQUIT 不得结束 agent').toBe(true);

      await sleep(Math.max(0, 1100 - (Date.now() - firstAt)));
      run.child.kill('SIGQUIT');
      const done = await run.done;
      expect(done.output, `launcher output:\n${done.output}`).toContain('第二次');
      expect(done.code, `launcher output:\n${done.output}`).toBe(128 + 15);
      expect(Date.now() - firstAt).toBeLessThan(10_000);

      await sleep(300);
      expect(alive(p.agent), 'agent 必须随收尾结束').toBe(false);
      expect(alive(p.cli), 'cpx-cli 必须随收尾退出').toBe(false);
    } finally {
      try { run.child.kill('SIGKILL'); } catch { /* gone */ }
      spawnSync('pkill', ['-9', '-f', p.agent]);
    }
  }, 120_000);
});
