// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 越界会话标识旅程（x-session-id / x-parent-session-id 是 agent 自报的原始请求头，
// 代理此前直接拿它们拼落盘路径 <父sid>/subagents/<子id>.jsonl）：
//   ① x-parent-session-id: ../evil —— 修复前记录写到捕获目录之外（或拼出一个
//      越界路径后因目录不存在而静默丢失）。现在该标识按「无法归属」置空：
//      记录退回以 x-session-id 命名的主会话文件，不写任何子代理目录，捕获
//      目录之外不出现任何文件；同一个坏值逐请求重复出现时只告警一次。
//   ② x-session-id: .. —— 同样置空，记录落 cpx 钉定的会话文件（不再出现名为
//      cpx-...jsonl 的垃圾文件）。

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createSandbox, type Sandbox } from './harness/sandbox';
import { startUpstreamStub, sseBody, type UpstreamStub, type UpstreamScript } from './harness/upstream-stub';
import { protocolAgent } from './harness/fake-agent';
import { readCaptureLines, assertClaudeJsonlContract, captureFile } from './harness/capture';
import { runCpx, readSidDump } from './harness/session';
import { ENV, ROUTES, SID_HEADERS } from './harness/constants';

let sandbox: Sandbox;
let stub: UpstreamStub;

beforeAll(async () => {
  sandbox = createSandbox('cpx-unsafe-sid-');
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
      { id: 'cmpl-unsafe', model: 'gpt-o4', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } },
    ], { openAIDone: true }),
  };
}

const ask = (content: string) => ({
  model: 'gpt-o4', max_tokens: 32, stream: true, messages: [{ role: 'user', content }],
});

/** 沙箱根下（捕获目录及其同级、上级）所有路径名里含 needle 的条目。 */
function findNamed(root: string, needle: string): string[] {
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.name.includes(needle)) hits.push(p);
      if (e.isDirectory()) walk(p);
    }
  };
  walk(root);
  return hits;
}

describe('cpx 越界会话标识：不写子代理目录、不落到捕获目录之外', () => {
  it('① x-parent-session-id: ../evil → 记录退回主会话文件，捕获目录之外无任何文件，告警只一次', async () => {
    const CHILD_SID = 'e2e-unsafe-child';
    const EVIL = '../evil';
    stub.scriptQueue(ROUTES.openai, [textSse('越界父标识的回答一'), textSse('越界父标识的回答二')]);
    const agent = protocolAgent(sandbox, {
      mode: 'openai',
      name: 'fake-unsafe-parent',
      requests: [
        { sid: CHILD_SID, parentSid: EVIL, body: ask('带越界父标识的提问一') },
        { sid: CHILD_SID, parentSid: EVIL, body: ask('带越界父标识的提问二') },
      ],
    });

    const r = await runCpx(sandbox, [agent.path], { env: { [ENV.OPENAI_UPSTREAM]: stub.url } });
    expect(r.code, `cpx output:\n${r.output}`).toBe(0);

    // 记录没有丢：退回以 x-session-id 命名的主会话文件（两轮都在）
    const lines = readCaptureLines(sandbox, CHILD_SID);
    assertClaudeJsonlContract(lines);
    expect(JSON.stringify(lines)).toContain('带越界父标识的提问一');
    expect(JSON.stringify(lines)).toContain('带越界父标识的提问二');
    expect(lines.filter((l) => l.type === 'assistant')).toHaveLength(2);

    // 不写子代理目录、不落到捕获目录之外：整个沙箱根（captures 的 ../evil 落在
    // 这里）没有任何名字带 evil 的条目，捕获目录下也没有子代理目录
    expect(findNamed(sandbox.root, 'evil'), '捕获目录之外不得出现文件').toEqual([]);
    expect(fs.readdirSync(sandbox.captures).some((n) => path.basename(n).includes('subagents'))).toBe(false);

    // 同一个坏值出现两次，只说明一次
    const warnings = r.output.split('\n').filter((l) => l.includes('无法归属到子代理'));
    expect(warnings, `cpx output:\n${r.output}`).toHaveLength(1);
    expect(warnings[0]).toContain('parentSessionId');
  }, 120_000);

  it('② x-session-id: .. → 记录落 cpx 钉定的会话文件，不产生 cpx-.. 垃圾文件', async () => {
    const BAD_SID = '..';
    stub.scriptQueue(ROUTES.openai, [textSse('坏会话标识的回答')]);
    const agent = protocolAgent(sandbox, {
      mode: 'openai',
      name: 'fake-unsafe-sid',
      requests: [{ sid: BAD_SID, body: ask('坏会话标识的提问') }],
    });

    const r = await runCpx(sandbox, [agent.path], { env: { [ENV.OPENAI_UPSTREAM]: stub.url } });
    expect(r.code, `cpx output:\n${r.output}`).toBe(0);

    // 请求确实带着坏标识到达上游（被测路径真实走过）
    const hit = stub.requests.find((q) => q.path.includes(ROUTES.openai));
    expect(hit, 'stub 应收到请求').toBeDefined();
    expect(JSON.stringify(hit)).toContain(SID_HEADERS.openai);

    // 记录落 cpx 钉定 sid 的文件
    const pinned = readSidDump(sandbox, 'fake-unsafe-sid');
    expect(pinned).not.toBe('MISSING');
    const lines = readCaptureLines(sandbox, pinned);
    assertClaudeJsonlContract(lines);
    expect(JSON.stringify(lines)).toContain('坏会话标识的提问');
    expect(JSON.stringify(lines)).toContain('坏会话标识的回答');

    // 没有任何以 cpx-.. 开头的文件 / 目录
    const entries = fs.readdirSync(sandbox.captures);
    expect(entries.filter((n) => n.startsWith('cpx-..')), `captures: ${entries.join(', ')}`).toEqual([]);
    expect(captureFile(sandbox, BAD_SID)).not.toBe(captureFile(sandbox, pinned));
    expect(fs.existsSync(captureFile(sandbox, BAD_SID))).toBe(false);
    expect(r.output).toContain('无法归属到子代理');
  }, 120_000);
});
