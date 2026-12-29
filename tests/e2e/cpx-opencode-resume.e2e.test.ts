// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software; you can redistribute it and/or modify it under the terms of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// opencode `--continue` 续抓旅程：同一个 x-session-id 的第二次 cpx 运行（新代理
// 进程）追加到同一个捕获文件。请求体携带全部历史消息。
//   ① 历史消息不重复落盘（修复前：新进程游标为 0，第一轮的 user 被再写一遍）
//   ② roundIndex 接续：主会话 / 子代理各自的文件从盘上已有的 assistant 行数
//      继续（修复前从 0 重排）
//   ③ 子代理首轮先于父响应落盘时，子 meta 的 toolUseId 只能写空；续抓时派发
//      登记从盘上主捕获文件重建，子 meta 的空 toolUseId 被幂等补齐。

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { createSandbox, type Sandbox } from './harness/sandbox';
import { startUpstreamStub, sseBody, type UpstreamStub, type UpstreamScript } from './harness/upstream-stub';
import { protocolAgent } from './harness/fake-agent';
import { readCaptureLines, assertClaudeJsonlContract, captureFile } from './harness/capture';
import { runCpx } from './harness/session';
import { ENV, ROUTES } from './harness/constants';

let sandbox: Sandbox;
let stub: UpstreamStub;

beforeAll(async () => {
  sandbox = createSandbox('cpx-opencode-resume-');
  stub = await startUpstreamStub();
});

afterAll(() => {
  sandbox.cleanup();
  return stub.close();
});

const MAIN_SID = 'e2e-resume-main';
const CHILD_SID = 'e2e-resume-child';
const TASK = '续抓调研任务';
const CHILD_REL = `${MAIN_SID}/subagents/${CHILD_SID}`;

/** openai 流式纯文本响应。 */
function textSse(text: string): UpstreamScript {
  return {
    kind: 'sse',
    text: sseBody([
      { id: 'cmpl-resume', model: 'gpt-o4', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } },
    ], { openAIDone: true }),
  };
}

/** 主响应：task 工具派发（openai 流式 tool_calls 形态）。 */
function taskDispatchSse(): UpstreamScript {
  return {
    kind: 'sse',
    text: sseBody([
      { id: 'cmpl-resume-task', model: 'gpt-o4', choices: [{ index: 0, delta: { role: 'assistant', content: '开始派发' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_task_resume', type: 'function', function: { name: 'task', arguments: JSON.stringify({ description: '续抓调研', prompt: TASK, subagent_type: 'researcher' }) } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      { usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 } },
    ], { openAIDone: true }),
  };
}

type Line = Record<string, unknown>;
const userTexts = (lines: Line[]): string[] => lines
  .filter((l) => l.type === 'user')
  .map((l) => (l.message as { content: unknown }).content)
  .filter((c): c is string => typeof c === 'string');
const roundIndexes = (lines: Line[]): unknown[] => lines
  .filter((l) => l.type === 'assistant')
  .map((l) => (l.x_lake as { data: { roundIndex: unknown } }).data.roundIndex);
const subMeta = () => JSON.parse(fs.readFileSync(captureFile(sandbox, MAIN_SID, CHILD_REL).replace(/\.jsonl(\.7z|\.gz)?$/, '.meta.json'), 'utf8')) as {
  toolUseId: string | null; name: string | null; agentType: string | null;
};

describe('cpx opencode --continue 续抓：同一 x-session-id 的第二次运行', () => {
  it('历史不重复落盘、roundIndex 接续、子 meta 空 toolUseId 幂等补齐', async () => {
    // ── 第一次运行：子代理首轮先到（派发轮的响应尚未落盘），随后是主会话的派发轮 ──
    //    （ordered-dispatch 头注记载的真实竞态：子代理首轮可能先于派发轮完成）
    stub.scriptQueue(ROUTES.openai, [textSse('子首答'), taskDispatchSse()]);
    const run1 = protocolAgent(sandbox, {
      mode: 'openai',
      name: 'fake-resume-1',
      requests: [
        { sid: CHILD_SID, parentSid: MAIN_SID, body: { model: 'gpt-o4', max_tokens: 32, stream: true, messages: [{ role: 'user', content: TASK }] } },
        { sid: MAIN_SID, body: { model: 'gpt-o4', max_tokens: 32, stream: true, messages: [{ role: 'user', content: '第一问' }] } },
      ],
    });
    const r1 = await runCpx(sandbox, [run1.path], { env: { [ENV.OPENAI_UPSTREAM]: stub.url } });
    expect(r1.code, `run1 output:\n${r1.output}`).toBe(0);

    const main1 = readCaptureLines(sandbox, MAIN_SID);
    assertClaudeJsonlContract(main1);
    expect(userTexts(main1)).toEqual(['第一问']);
    expect(roundIndexes(main1)).toEqual([0]);
    const child1 = readCaptureLines(sandbox, MAIN_SID, CHILD_REL);
    assertClaudeJsonlContract(child1);
    expect(userTexts(child1)).toEqual([TASK]);
    expect(roundIndexes(child1)).toEqual([0]);
    // 子 meta 先于派发登记写盘：此刻查不到派发，toolUseId 为空
    expect(subMeta().toolUseId, 'run1：子首轮先于派发轮，toolUseId 只能为空').toBeNull();

    // ── 第二次运行（--continue）：新 cpx 进程 / 新代理，同一 x-session-id，
    //    请求体带全部历史 + 新消息 ──
    stub.scriptQueue(ROUTES.openai, [textSse('子后续答'), textSse('第二答')]);
    const run2 = protocolAgent(sandbox, {
      mode: 'openai',
      name: 'fake-resume-2',
      requests: [
        {
          sid: CHILD_SID, parentSid: MAIN_SID,
          body: {
            model: 'gpt-o4', max_tokens: 32, stream: true,
            messages: [
              { role: 'user', content: TASK },
              { role: 'assistant', content: '子首答' },
              { role: 'user', content: '子后续问' },
            ],
          },
        },
        {
          sid: MAIN_SID,
          body: {
            model: 'gpt-o4', max_tokens: 32, stream: true,
            messages: [
              { role: 'user', content: '第一问' },
              { role: 'assistant', content: '开始派发', tool_calls: [{ id: 'call_task_resume', type: 'function', function: { name: 'task', arguments: '{}' } }] },
              { role: 'tool', tool_call_id: 'call_task_resume', content: '子代理结果' },
              { role: 'user', content: '第二问' },
            ],
          },
        },
      ],
    });
    const r2 = await runCpx(sandbox, [run2.path], { env: { [ENV.OPENAI_UPSTREAM]: stub.url } });
    expect(r2.code, `run2 output:\n${r2.output}`).toBe(0);

    // ① 历史不重复；新增的 tool 结果与新提问落盘
    const main2 = readCaptureLines(sandbox, MAIN_SID);
    assertClaudeJsonlContract(main2);
    expect(userTexts(main2), '历史 user 不得因续抓再写一遍').toEqual(['第一问', '第二问']);
    const toolResults = main2.filter((l) => l.type === 'user' && Array.isArray((l.message as { content: unknown }).content));
    expect(toolResults).toHaveLength(1);
    expect(JSON.stringify(toolResults[0])).toContain('子代理结果');
    // ② roundIndex 接续
    expect(roundIndexes(main2)).toEqual([0, 1]);
    expect(JSON.stringify(main2.filter((l) => l.type === 'assistant')[1])).toContain('第二答');

    // 子代理文件同样：历史去重 + 轮次接续
    const child2 = readCaptureLines(sandbox, MAIN_SID, CHILD_REL);
    assertClaudeJsonlContract(child2);
    expect(userTexts(child2)).toEqual([TASK, '子后续问']);
    expect(roundIndexes(child2)).toEqual([0, 1]);

    // ③ 子 meta 的空 toolUseId 被补齐（派发登记从盘上主捕获文件重建），且幂等：
    //    只填空位，字段与派发 tool_use 一致
    const meta = subMeta();
    expect(meta.toolUseId).toBe('call_task_resume');
    expect(meta.name).toBe('续抓调研');
    expect(meta.agentType).toBe('researcher');
  }, 120_000);
});
