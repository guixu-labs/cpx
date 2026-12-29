// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 信号语义旅程（cpx 的退出跟随 agent）：
//   ① TUI 型 agent 自己处理 SIGINT（claude / opencode 用它打断当前轮次，进程
//      不退）：Ctrl+C 后 agent 还在发请求——代理必须在，后续轮次照常捕获。
//      修复前 cpx-cli 收到信号直接 process.exit，代理随进程组被杀，agent 之
//      后的模型请求全部打到死端口。
//   ② 第二拍信号（间隔 > 重复窗口）：结束 agent 再走完整收尾（停代理 → 压缩
//      → 归档 .jsonl.7z），退出码 = agent 的退出结果。
//   ③ 主 agent 退出时仍有别的客户端在流式接收（后台子进程）：cpx 收尾停
//      代理，代理先等这条进行中的记录落盘再退出——修复前 SIGTERM 直接杀
//      代理，这条记录整条丢失。

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createSandbox, type Sandbox } from './harness/sandbox';
import { startUpstreamStub, sseBody, type UpstreamStub, type UpstreamScript } from './harness/upstream-stub';
import { rawAgent } from './harness/fake-agent';
import { readCaptureLines, assertClaudeJsonlContract, captureFile } from './harness/capture';
import { startCpx, type CpxSession } from './harness/session';
import { ENV, ROUTES, SID_HEADERS } from './harness/constants';

let sandbox: Sandbox;
let stub: UpstreamStub;

beforeAll(async () => {
  sandbox = createSandbox('cpx-signal-follow-');
  stub = await startUpstreamStub();
});

afterAll(() => {
  sandbox.cleanup();
  return stub.close();
});

function textSse(text: string): UpstreamScript {
  return {
    kind: 'sse',
    text: sseBody([
      { type: 'message_start', message: { model: 'claude-opus-x', usage: { input_tokens: 5 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
      { type: 'message_stop' },
    ]),
  };
}

/** 一个 anthropic text_delta 事件（分块流的原子）。 */
function deltaEvent(text: string): string {
  return sseBody([{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }]);
}

/** anthropic 协议的完整流，按 delta 拆成逐块（块间由桩控制间隔）。 */
function anthropicChunkStream(chunks: string[]): string[] {
  return [
    sseBody([{ type: 'message_start', message: { model: 'claude-opus-x', usage: { input_tokens: 5 } } }]),
    sseBody([{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }]),
    ...chunks.map(deltaEvent),
    sseBody([{ type: 'content_block_stop', index: 0 }]),
    sseBody([{ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }]),
    sseBody([{ type: 'message_stop' }]),
  ];
}

function waitFile(file: string, ms = 30_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (fs.existsSync(file)) { clearInterval(iv); resolve(); return; }
      if (Date.now() - t0 > ms) { clearInterval(iv); reject(new Error(`timeout waiting ${file}`)); }
    }, 100);
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// 假 agent 的进程形态是 `node <sandbox>/bin/<name> --settings {…}`；cpx-cli 的
// cmdline 以同一个路径结尾（… --agent claude <path>）。匹配锚定「node + 一个
// 不含空格的脚本路径」，两者才区分得开（`$` 结尾锚会命中 cpx-cli，`.*` 会跨
// 空格——两种写法都曾经把信号发给了 cpx 自己）。
const agentProc = (name: string) => `^node [^ ]*/bin/${name}( |$)`;
const agentAlive = (name: string): boolean => spawnSync('pgrep', ['-f', agentProc(name)]).status === 0;
const signalAgent = (name: string, sig: string) => spawnSync('pkill', ['-' + sig, '-f', agentProc(name)]);

describe('cpx 信号语义：cpx 的退出跟随 agent', () => {
  it('①② TUI 型 agent 扛过第一拍 SIGINT：后续轮次继续捕获；第二拍结束 agent 并完整收尾', async () => {
    const SID = 'e2e-sig-tui';
    stub.scriptQueue(ROUTES.anthropic, [textSse('中断前回答'), textSse('中断后回答')]);
    const round1 = path.join(sandbox.root, 'sig-tui.round1');
    const round2 = path.join(sandbox.root, 'sig-tui.round2');
    // 真协议客户端 + 真实 TUI 的信号行为：SIGINT 只打断轮次、进程不退，
    // 随后照常再发一轮请求（此时代理必须还在）
    const agent = rawAgent(sandbox, 'fake-sig-tui', `
let base = null;
for (let i = 0; i < process.argv.length - 1; i++) {
  if (process.argv[i] === '--settings') { try { base = JSON.parse(process.argv[i + 1]).env.ANTHROPIC_BASE_URL; } catch {} }
}
if (!base) process.exit(0);
const send = async (text) => {
  const r = await fetch(base + '/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ${JSON.stringify(SID_HEADERS.claude)}: ${JSON.stringify(SID)} },
    body: JSON.stringify({ model: 'claude-opus-x', max_tokens: 32, stream: true, messages: [{ role: 'user', content: text }] }),
  });
  return r.text();
};
process.on('SIGINT', () => { send('中断后的提问').then(() => fs.writeFileSync(${JSON.stringify(round2)}, 'ok')); });
setInterval(() => {}, 1000); // 真 TUI 由 stdin 句柄常驻；这里显式保活，避免空闲即自然退出
send('中断前的提问').then(() => fs.writeFileSync(${JSON.stringify(round1)}, 'ok'));
`);
    let session: CpxSession | null = null;
    try {
      session = startCpx(sandbox, ['--agent', 'claude', agent.path], {
        env: { [ENV.ANTHROPIC_UPSTREAM]: stub.url },
        timeoutMs: 90_000,
      });
      await waitFile(round1);

      // 第一拍：终端 Ctrl+C 是向前台进程组群发——cpx 与 agent 各收一份
      const firstSigAt = Date.now();
      session.child.kill('SIGINT');
      signalAgent('fake-sig-tui', 'INT');
      await sleep(500);
      if (session.child.exitCode !== null) {
        const early = await session.done;
        throw new Error(`第一拍 SIGINT 后 cpx 不应退出（agent 自行处理了信号），却以 ${early.code} 退出：\n${early.output}`);
      }
      expect(agentAlive('fake-sig-tui'), 'cpx 不得替 agent 决定生死').toBe(true);

      // agent 扛过信号后的一轮：必须经由仍在运行的代理完成并被捕获
      await waitFile(round2);
      expect(session.child.exitCode).toBeNull();
      expect(stub.requests.filter((r) => r.path.includes('/v1/messages')).length).toBeGreaterThanOrEqual(2);
      const live = readCaptureLines(sandbox, SID); // live 态明文可直接读（tail -F 的承诺）
      assertClaudeJsonlContract(live);
      expect(JSON.stringify(live)).toContain('中断前回答');
      expect(JSON.stringify(live)).toContain('中断后回答');

      // 第二拍（超出重复窗口）：结束 agent → 完整收尾 → 归档
      await sleep(Math.max(0, 1100 - (Date.now() - firstSigAt)));
      session.child.kill('SIGINT');
      const done = await session.done;
      expect(done.output, `cpx output:\n${done.output}`).toContain('第二次');
      expect(done.code, `cpx output:\n${done.output}`).toBe(128 + 15); // agent 被 SIGTERM 结束（cpx 代发）
      expect(agentAlive('fake-sig-tui'), 'agent 必须随收尾结束').toBe(false);

      const file = captureFile(sandbox, SID);
      expect(file.endsWith('.jsonl.7z'), `capture should be archived at rest: ${file}`).toBe(true);
      const lines = readCaptureLines(sandbox, SID);
      assertClaudeJsonlContract(lines);
      const users = lines.filter((l) => l.type === 'user').map((l) => (l.message as { content: string }).content);
      expect(users).toEqual(['中断前的提问', '中断后的提问']);
      const assistants = lines.filter((l) => l.type === 'assistant') as Array<{ x_lake: { data: { roundIndex: number } } }>;
      expect(assistants.map((a) => a.x_lake.data.roundIndex)).toEqual([0, 1]);
    } finally {
      signalAgent('fake-sig-tui', 'KILL');
    }
  }, 120_000);

  it('③ 主 agent 已退、仍有客户端在流式接收：代理先等这条记录落盘再退出', async () => {
    const SID = 'e2e-sig-bg';
    const CH = 6;
    const DELAY = 250;
    const full = Array.from({ length: CH }, (_, i) => `块${i}`).join('');
    stub.script(ROUTES.anthropic, { kind: 'chunks', chunks: anthropicChunkStream(Array.from({ length: CH }, (_, i) => `块${i}`)), chunkDelayMs: DELAY });

    const started = path.join(sandbox.root, 'sig-bg.started');
    const finished = path.join(sandbox.root, 'sig-bg.finished');
    // 后台子进程：真流式客户端（逐块读），收完第一块即向父进程报到
    const bgChild = rawAgent(sandbox, 'fake-sig-bgchild', `
const base = process.env.CPX_BASE;
(async () => {
  const r = await fetch(base + '/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ${JSON.stringify(SID_HEADERS.claude)}: ${JSON.stringify(SID)} },
    body: JSON.stringify({ model: 'claude-opus-x', max_tokens: 32, stream: true, messages: [{ role: 'user', content: '后台长回答请求' }] }),
  });
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let first = true;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (first) { first = false; fs.writeFileSync(${JSON.stringify(started)}, 'ok'); }
    dec.decode(value, { stream: true });
  }
  fs.writeFileSync(${JSON.stringify(finished)}, 'ok');
  process.exit(0);
})();
`);
    // 主 agent：起后台子进程，等它的请求已在传输中（收到第一块）再退出
    const main = rawAgent(sandbox, 'fake-sig-bgmain', `
let base = null;
for (let i = 0; i < process.argv.length - 1; i++) {
  if (process.argv[i] === '--settings') { try { base = JSON.parse(process.argv[i + 1]).env.ANTHROPIC_BASE_URL; } catch {} }
}
if (!base) process.exit(0);
require('node:child_process').spawn(process.execPath, [${JSON.stringify(bgChild.path)}], { detached: true, stdio: 'ignore', env: { ...process.env, CPX_BASE: base } }).unref();
const t0 = Date.now();
(function wait() {
  if (fs.existsSync(${JSON.stringify(started)})) process.exit(0);
  if (Date.now() - t0 > 20000) process.exit(1);
  setTimeout(wait, 50);
})();
`);
    // 主 agent 退出 → cpx 收尾 → 停代理（SIGTERM）：代理此时有一条进行中的
    // 流式记录，必须等它落盘再退出
    const run = startCpx(sandbox, ['--agent', 'claude', main.path], {
      env: { [ENV.ANTHROPIC_UPSTREAM]: stub.url },
      timeoutMs: 90_000,
    });
    const done = await run.done;
    expect(done.code, `cpx output:\n${done.output}`).toBe(0);
    await waitFile(finished);

    // 后台客户端收到完整流；这条记录在代理停机前已落盘，归档完整
    const lines = readCaptureLines(sandbox, SID);
    assertClaudeJsonlContract(lines);
    const assistant = lines.find((l) => l.type === 'assistant') as { message: { content: Array<{ text?: string }> } };
    expect(assistant.message.content.map((b) => b.text ?? '').join('')).toBe(full);
    expect(JSON.stringify(lines)).toContain('后台长回答请求');
  }, 120_000);
});
