// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 会话 scratch 治理 IT（空壳会话泄漏修复）：
//   ① sweepLeakedPlaceholders：死占位（0B/无孪生/无 meta/非活运行）扫除；
//      活运行 / 有 meta / 有压缩孪生 / 非空件 / 非 cpx- 前缀全保留
//   ② 真 wrapper SIGINT 端到端：零请求假 agent → Ctrl+C（终端向整个前台
//      进程组群发：cpx 与 agent 各收一份）→ 退出码 130，重定向目录无任何
//      cpx-*.jsonl / .sids 残留（泄漏根因——信号 handler 曾直接 process.exit
//      跳过清理）。同时锁住「cpx 的退出跟随 agent」：第一拍 SIGINT 后 agent
//      还活着时 cpx 不退出（代理是 agent 的模型入口，先停会让后续请求打到
//      死端口），agent 收到 SIGINT 退出后才走完整收尾。
//   历史上还有独立的 dropSessionScratch（信号路径清理）；信号路径改为与
//   正常退出共用 cpx-cli finalizeSession 后它已删除，用例随之收敛到这里。

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sweepLeakedPlaceholders } from '../../src/cli/cpx-scratch';

let dir: string;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpx-scratch-it-'));
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function touch(rel: string, content = ''): string {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
}

describe('sweepLeakedPlaceholders（启动期扫除）', () => {
  it('死占位（含孤儿清单）扫除；活运行 / meta / 孪生 / 非空 / 非 cpx- 全保留', () => {
    touch('cpx-dead1.jsonl'); touch('cpx-dead1.sids', 'ses-real-x\n');   // 死占位 → 扫
    touch('cpx-live1.jsonl'); touch('cpx-live1.sids', 'x\n');            // 活运行 → 留
    touch('cpx-meta1.jsonl'); touch('cpx-meta1.meta.json', '{}');        // 有 meta → 留
    touch('cpx-twin1.jsonl'); touch('cpx-twin1.jsonl.gz', 'data');       // 压缩孪生 → 留
    touch('cpx-full1.jsonl', '{"type":"wire"}\n');                        // 非空 → 留
    touch('native1.jsonl');                                                // 非 cpx- 前缀 → 留
    const swept = sweepLeakedPlaceholders(dir, new Set(['live1']));
    expect(swept).toBe(1);
    expect(fs.existsSync(path.join(dir, 'cpx-dead1.jsonl'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'cpx-dead1.sids'))).toBe(false);
    for (const keep of ['cpx-live1.jsonl', 'cpx-live1.sids', 'cpx-meta1.jsonl', 'cpx-twin1.jsonl', 'cpx-twin1.jsonl.gz', 'cpx-full1.jsonl', 'native1.jsonl']) {
      expect(fs.existsSync(path.join(dir, keep))).toBe(true);
    }
  });
});

describe('SIGINT 端到端（真 wrapper，泄漏根因回归锁）', () => {
  it('Ctrl+C：cpx 等 agent 退出后收尾，退出码 130，重定向目录无占位/清单残留', async () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpx-sigint-it-'));
    const agentMarker = `cpx-sigint-fake-agent-${process.pid}`;
    const agent = path.join(runDir, 'fake-agent.js');
    // 零请求假 agent：长睡眠占住进程（须可执行：shebang + 0o755——spawn 直起，
    // 非 exec 件报 EACCES）。无 SIGINT handler：收到即按默认语义终止
    fs.writeFileSync(agent, `#!/usr/bin/env node\nprocess.title = '${agentMarker}'; setInterval(() => {}, 1000);\n`, { mode: 0o755 });
    try {
      const wrapper = path.join(path.resolve(__dirname, '../../'), 'cpx-cli');
      const p = spawn('bash', [wrapper, agent], {
        env: {
          ...process.env,
          CONTEXT_PROXY_DIR: path.join(runDir, 'proxy'),
          CONTEXT_CPX_INSIGHT_BASE: 'http://127.0.0.1:1',
        },
        stdio: 'ignore',
      });
      // 等 agent 进程出现（启动于信号 handler 注册之后）——占位文件由 proxy
      // 更早创建，只等文件会在 handler 就绪前发信号（启动期击杀走不到清理）
      const placeholder = path.join(runDir, 'proxy');
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        const agentUp = spawnSync('pgrep', ['-f', agentMarker]).status === 0;
        if (agentUp) break;
        if (p.exitCode !== null) throw new Error(`cpx 提前退出（code ${p.exitCode}）`);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
      }
      expect(spawnSync('pgrep', ['-f', agentMarker]).status).toBe(0); // agent 在跑
      expect(fs.readdirSync(placeholder).some(f => /^cpx-.*\.jsonl$/.test(f))).toBe(true); // 占位确实创建过
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);

      // 终端 Ctrl+C = 向前台进程组群发：cpx 与 agent 各收一份。先只发给 cpx
      //（wrapper exec tsx → pid 即 cpx-cli 本体），验证它跟随 agent 而不是
      // 自己先退；再把 agent 那一份补上。
      p.kill('SIGINT');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
      expect(p.exitCode, '第一拍 SIGINT 后 agent 仍在运行，cpx 不得自行退出').toBeNull();
      expect(spawnSync('pgrep', ['-f', agentMarker]).status).toBe(0); // cpx 没有替 agent 决定生死
      expect(fs.readdirSync(placeholder).some(f => /^cpx-.*\.jsonl$/.test(f))).toBe(true); // 代理仍在，捕获不中断

      spawnSync('pkill', ['-INT', '-f', agentMarker]);
      const code = new Promise<number | null>((resolve) => p.on('exit', c => resolve(c)));
      const c = await Promise.race([
        code,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('agent 收到 SIGINT 后 15s cpx 未退出')), 15_000)),
      ]);
      expect(c).toBe(130); // agent 被 SIGINT 终止 → 128 + 2，原样透传
      // 泄漏根因回归：零请求会话的占位与清单必须被收尾清理
      const left = fs.readdirSync(placeholder);
      expect(left.some(f => /^cpx-.*\.jsonl$/.test(f))).toBe(false);
      expect(left.some(f => /^cpx-.*\.sids$/.test(f))).toBe(false);
    } finally {
      spawnSync('pkill', ['-f', agentMarker]);
      fs.rmSync(runDir, { recursive: true, force: true });
    }
  }, 60_000);
});
