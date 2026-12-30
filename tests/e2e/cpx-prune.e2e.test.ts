// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the License).
// You may refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 清理与按项目筛选（真实 cpx-cli 命令 + 临时抓取目录）：
//   ① cpx list --project：只列某个工作目录下的会话
//   ② cpx prune --dry-run：只列不删
//   ③ cpx prune 不带 --yes、又没有终端可确认：不删
//   ④ --imported-only：只删导入过 insight 的
//   ⑤ --max-size：从最旧的删起，还在写的明文不动
//   ⑥ 会话结束时的自动清理：超过上限才动，最近 7 天内的会话不删

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createSandbox, type Sandbox } from './harness/sandbox';
import { startUpstreamStub, sseBody, type UpstreamStub } from './harness/upstream-stub';
import { protocolAgent } from './harness/fake-agent';
import { runCpx, runCommand } from './harness/session';
import { ENV, ROUTES } from './harness/constants';
import { compressCaptureFile } from '../../src/writer.ts';

let sandbox: Sandbox;
let stub: UpstreamStub;
const DAY = 86_400_000;

function seedCapture(sid: string, ageDays: number, opts: { cwd: string; imported?: boolean; lines?: number; plain?: boolean }): string {
  const plain = path.join(sandbox.captures, `cpx-${sid}.jsonl`);
  fs.writeFileSync(plain, '{"type":"user","message":{"content":"x"}}\n'.repeat(opts.lines ?? 3));
  fs.writeFileSync(path.join(sandbox.captures, `cpx-${sid}.meta.json`), JSON.stringify({
    x_lake: { schema: 'cc-session-meta', version: 1, data: { producer: 'cpx', framework: 'claude-code', protocol: 'anthropic', sid, governed: true, cwd: opts.cwd, ...(opts.imported ? { imported: true } : {}) } },
  }, null, 2));
  let file = plain;
  if (!opts.plain) { compressCaptureFile(plain); file = `${plain}.7z`; }
  const when = new Date(Date.now() - ageDays * DAY);
  for (const f of [file, path.join(sandbox.captures, `cpx-${sid}.meta.json`)]) fs.utimesSync(f, when, when);
  return file;
}

function exists(sid: string): boolean {
  return fs.readdirSync(sandbox.captures).some(n => n.startsWith(`cpx-${sid}.jsonl`));
}

async function cpx(args: string[], opts: { input?: string } = {}) {
  return runCommand(sandbox, 'bash', ['cpx-cli', ...args], { timeoutMs: 60_000 });
}

beforeAll(async () => {
  sandbox = createSandbox('cpx-prune-');
  stub = await startUpstreamStub();
  seedCapture('prune-old-imported', 40, { cwd: '/work/alpha', imported: true });
  seedCapture('prune-old-kept', 35, { cwd: '/work/beta' });
  seedCapture('prune-fresh', 2, { cwd: '/work/alpha/sub' });
  seedCapture('prune-live', 50, { cwd: '/work/alpha', plain: true });
});
afterAll(() => {
  sandbox.cleanup();
  return stub.close();
});

describe('cpx list --project / cpx prune', () => {
  it('① --project 只列工作目录里包含关键字的会话', async () => {
    const r = await cpx(['list', '--project', 'alpha']);
    expect(r.code, r.output).toBe(0);
    expect(r.output).toContain('工作目录包含「alpha」的会话（3 / 4）');
    expect(r.output).toContain('prune-old-imported');
    expect(r.output).toContain('prune-fresh');
    expect(r.output).toContain('prune-live');
    expect(r.output).not.toContain('prune-old-kept');
    const all = await cpx(['list']);
    expect(all.output).toContain('共 4 个会话');
    const none = await cpx(['list', '--project=nothing-matches']);
    expect(none.output).toContain('（0 / 4）');
  }, 120_000);

  it('② --dry-run 只列不删', async () => {
    const r = await cpx(['prune', '--days', '30', '--dry-run']);
    expect(r.code, r.output).toBe(0);
    expect(r.output).toContain('将删除 2 个会话');
    expect(r.output).toContain('prune-old-imported');
    expect(r.output).toContain('prune-old-kept');
    expect(r.output).not.toContain('prune-fresh');
    expect(r.output).not.toContain('prune-live');
    expect(r.output).toContain('--dry-run');
    expect(exists('prune-old-imported')).toBe(true);
    expect(exists('prune-old-kept')).toBe(true);
  }, 120_000);

  it('③ 参数不对时说明用法；没有终端确认又不带 --yes 时不删', async () => {
    const bad = await cpx(['prune']);
    expect(bad.code).toBe(2);
    expect(bad.stderr + bad.output).toContain('至少给出一个删除理由');
    const r = await cpx(['prune', '--days', '30']);
    expect(r.output).toContain('已取消');
    expect(exists('prune-old-imported')).toBe(true);
    expect(exists('prune-old-kept')).toBe(true);
  }, 120_000);

  it('④ --imported-only --yes：只删导入过 insight 的', async () => {
    const r = await cpx(['prune', '--days', '30', '--imported-only', '--yes']);
    expect(r.output).toContain('将删除 1 个会话');
    expect(r.output).toContain('[已导入]');
    expect(r.output).toContain('已删除 1 个会话');
    expect(exists('prune-old-imported')).toBe(false);
    expect(fs.existsSync(path.join(sandbox.captures, 'cpx-prune-old-imported.meta.json'))).toBe(false);
    expect(exists('prune-old-kept')).toBe(true);
  }, 120_000);

  it('⑤ --max-size：从最旧的删起，还在写的明文不动', async () => {
    const r = await cpx(['prune', '--max-size', '1KB', '--yes']);
    // 可删的是 old-kept（35 天，最旧）和 fresh（2 天）；live 是明文不删。
    // 从最旧的开始删，删到总占用不超过 1KB 为止：所以 old-kept 一定被删，fresh 视大小而定
    expect(r.output).toContain('总占用超过 1.0KB');
    expect(r.output).toMatch(/将删除 [12] 个会话/);
    expect(r.output).toContain('prune-old-kept');
    expect(exists('prune-old-kept')).toBe(false);
    expect(exists('prune-live')).toBe(true);
    const again = await cpx(['prune', '--max-size', '1KB', '--dry-run']);
    expect(again.output).toContain('没有符合删除条件的会话');
  }, 120_000);
});

describe('会话结束时的自动清理', () => {
  it('⑥ 设了上限才会清理；最近 7 天内的会话不删', async () => {
    // 一个 10 天前的会话 + 一个刚刚抓完的会话；上限设得很小
    seedCapture('prune-auto-stale', 10, { cwd: '/work/alpha', lines: 60 });
    const off = await cpx(['config', 'max-size', 'off']);
    expect(off.output).toContain('max-size        : off');

    stub.fallback({
      kind: 'sse',
      text: sseBody([
        { type: 'message_start', message: { model: 'claude-opus-x', usage: { input_tokens: 5 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '自动清理用例' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
        { type: 'message_stop' },
      ]),
    });
    const agent = protocolAgent(sandbox, {
      mode: 'claude', name: 'fake-prune-auto',
      requests: [{ sid: 'prune-auto-new', body: { model: 'claude-opus-x', max_tokens: 16, stream: true, messages: [{ role: 'user', content: '触发自动清理' }] } }],
    });

    // 上限关闭：会话结束后旧会话还在
    const r1 = await runCpx(sandbox, ['--agent', 'claude', agent.path], { env: { [ENV.ANTHROPIC_UPSTREAM]: stub.url } });
    expect(r1.code, r1.output).toBe(0);
    expect(exists('prune-auto-stale')).toBe(true);
    expect(r1.output).not.toContain('自动清理');

    // 上限 2KB：总占用超过，10 天前的会话被清掉，刚抓的会话（7 天内）保留
    const cfg = await cpx(['config', 'max-size', '2KB']);
    expect(cfg.output).toContain('max-size        : 2.0KB');
    expect(cfg.output).toContain('超过 7 天');
    const shown = await cpx(['config']);
    expect(shown.output).toContain('keep-days       : 7');
    fs.rmSync(path.join(sandbox.captures, 'cpx-prune-auto-new.jsonl.7z'), { force: true });
    fs.rmSync(path.join(sandbox.captures, 'cpx-prune-auto-new.meta.json'), { force: true });
    const r2 = await runCpx(sandbox, ['--agent', 'claude', agent.path], { env: { [ENV.ANTHROPIC_UPSTREAM]: stub.url } });
    expect(r2.code, r2.output).toBe(0);
    expect(r2.output).toContain('超过上限');
    expect(r2.output).toContain('已删除 prune-auto-stale');
    expect(exists('prune-auto-stale')).toBe(false);
    expect(exists('prune-auto-new')).toBe(true);

    // 新会话的 meta 里记了工作目录（--project 的数据来源）
    const meta = JSON.parse(fs.readFileSync(path.join(sandbox.captures, 'cpx-prune-auto-new.meta.json'), 'utf8'));
    expect(meta.x_lake.data.cwd).toBe(process.cwd());
    const list = await cpx(['list', '--project', path.basename(process.cwd())]);
    expect(list.output).toContain('prune-auto-new');
    await cpx(['config', 'max-size', 'off']);
  }, 180_000);
});
