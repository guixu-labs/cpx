// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// opencode 增量落盘状态的盘上重建（续抓重复落盘修复的单元面）：
//   ① OpencodeEmitState：进程首见捕获文件时重放既有行——user 副本按内容哈希
//      计数（multiset）、轮次号 = assistant 行数；重放口径与 live 发射共用
//      同一组键函数（inputHash / toolResultHash），明文与 .7z 压缩态（上次
//      运行退出时的真实形态）都能重建
//   ② OpencodeDispatchRegistry：派发登记从主捕获文件 + 子代理文件重放，
//      新进程里子会话 meta 仍能回链到 toolUseId
//   ③ readSubMeta：双信封读取（x_lake 优先、legacy 顶层键 fallback）
//   ④ 派发工具族识别
import { beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 捕获目录重定向必须先于源码 import（writer.ts 在模块加载时读 env）
const tmpRoot = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  process.env.CONTEXT_PROXY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cpx-opencode-emit-state-'));
  return process.env.CONTEXT_PROXY_DIR;
});

import {
  inputHash,
  toolResultHash,
  isDispatchToolName,
  collectDispatches,
  opencodeEmitStateFor,
  dispatchRegistryFor,
  resetOpencodeEmitStateForTests,
  readSubMeta,
} from '../../src/opencode-emit-state.ts';
import { appendClaudeLine, compressCaptureFile, sessionFilePath, subagentFilePath, subagentMetaPath, writeMeta } from '../../src/writer.ts';

beforeEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  fs.mkdirSync(tmpRoot, { recursive: true });
  resetOpencodeEmitStateForTests();
});

/** 与 opencode-emitter 落盘形态一致的 user 行。 */
function userLine(text: string, roundIndex = 0) {
  return { type: 'user', message: { role: 'user', content: text }, timestamp: 't', source: 'opencode-proxy', x_lake: { schema: 'cc-wire-input', version: 1, data: { roundIndex, kind: 'user' } } };
}

function toolResultLine(toolUseId: string, content: string) {
  return { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content }] }, timestamp: 't', source: 'opencode-proxy', x_lake: { schema: 'cc-wire-input', version: 1, data: { roundIndex: 0, kind: 'tool-result' } } };
}

function assistantLine(content: unknown[]) {
  return { type: 'assistant', message: { role: 'assistant', content }, timestamp: 't', source: 'opencode-proxy' };
}

describe('键函数：live 发射与盘上重放共用', () => {
  it('inputHash = 角色 + 落盘形态 content；toolResultHash = tool_use_id + 内容', () => {
    expect(inputHash('user', '你好')).toBe('user:"你好"');
    expect(inputHash('user', 'a')).not.toBe(inputHash('user', 'b'));
    expect(inputHash('user', 'a')).not.toBe(inputHash('tool', 'a'));
    expect(toolResultHash('call_1', '结果')).toBe('tool-result:call_1:结果');
    expect(toolResultHash('call_1', '结果')).not.toBe(toolResultHash('call_2', '结果'));
  });
});

describe('OpencodeEmitState：从盘上捕获文件重建增量状态', () => {
  it('重放既有 user 行：同内容多副本按 multiset 计数，轮次号 = assistant 行数', () => {
    const f = sessionFilePath('ses-state-1');
    appendClaudeLine(f, userLine('问题A', 0));
    appendClaudeLine(f, assistantLine([{ type: 'text', text: '回答1' }]));
    appendClaudeLine(f, userLine('问题B', 1));
    appendClaudeLine(f, userLine('问题A', 1)); // 同内容第二个副本（真实对话里重复提问）
    appendClaudeLine(f, assistantLine([{ type: 'text', text: '回答2' }]));

    const state = opencodeEmitStateFor(f);
    state.ensureBootstrapped();
    const hashA = inputHash('user', '问题A');
    expect(state.emittedCount(hashA)).toBe(2);
    expect(state.emittedCount(inputHash('user', '问题B'))).toBe(1);
    expect(state.emittedCount(inputHash('user', '没出现过'))).toBe(0);
    expect(state.roundIndex()).toBe(2);
  });

  it('模拟代理进程重启：新实例从盘上重建（续抓请求里的历史消息全部命中已发计数）', () => {
    const f = sessionFilePath('ses-state-2');
    appendClaudeLine(f, userLine('第一轮问题', 0));
    appendClaudeLine(f, assistantLine([{ type: 'text', text: '第一轮回答' }]));
    opencodeEmitStateFor(f).ensureBootstrapped();

    // 新进程（cpx 每次运行都起新代理）：清空进程级注册表 = 内存状态归零
    resetOpencodeEmitStateForTests();
    const fresh = opencodeEmitStateFor(f);
    expect(fresh.emittedCount(inputHash('user', '第一轮问题'))).toBe(0); // bootstrap 前：空态（旧行为的起点）
    fresh.ensureBootstrapped();
    expect(fresh.emittedCount(inputHash('user', '第一轮问题'))).toBe(1); // 重放后：历史副本被认出
    expect(fresh.roundIndex()).toBe(1);

    // 第二轮（请求体携带全部历史）：历史副本序号 0 < 已发 1 → 跳过；新消息落盘
    const hOld = inputHash('user', '第一轮问题');
    expect(0 < fresh.emittedCount(hOld)).toBe(true);
    const hNew = inputHash('user', '第二轮问题');
    expect(0 < fresh.emittedCount(hNew)).toBe(false);
    appendClaudeLine(f, userLine('第二轮问题', fresh.roundIndex()));
    fresh.noteEmitted(hNew, 0);
    expect(fresh.roundIndex()).toBe(1); // 新 user 行归在第 1 轮（接续，不从 0 重排）
    fresh.noteRound();
    expect(fresh.roundIndex()).toBe(2);
  });

  it('上次运行退出时的压缩态（.jsonl.7z）同样可重建——resume 的真实起点', () => {
    const f = sessionFilePath('ses-state-3');
    appendClaudeLine(f, userLine('压缩前的问题', 0));
    appendClaudeLine(f, assistantLine([{ type: 'text', text: '压缩前的回答' }]));
    compressCaptureFile(f);
    expect(fs.existsSync(`${f}.7z`)).toBe(true);
    expect(fs.existsSync(f)).toBe(false);

    // emitter 的 append 先把 .7z 展开回明文 scratch，随后状态重放读明文
    appendClaudeLine(f, userLine('压缩后的问题', 1));
    const state = opencodeEmitStateFor(f);
    state.ensureBootstrapped();
    expect(state.emittedCount(inputHash('user', '压缩前的问题'))).toBe(1);
    expect(state.emittedCount(inputHash('user', '压缩后的问题'))).toBe(1);
    expect(state.roundIndex()).toBe(1);
  });

  it('tool-result 行按 tool_use_id + 内容计数，不与普通 user 行混键', () => {
    const f = sessionFilePath('ses-state-4');
    appendClaudeLine(f, toolResultLine('call_1', '工具输出'));
    appendClaudeLine(f, userLine('工具输出')); // 文本相同、形态不同
    const state = opencodeEmitStateFor(f);
    state.ensureBootstrapped();
    expect(state.emittedCount(toolResultHash('call_1', '工具输出'))).toBe(1);
    expect(state.emittedCount(inputHash('user', '工具输出'))).toBe(1);
    expect(state.emittedCount(toolResultHash('call_1', '别的输出'))).toBe(0);
  });

  it('文件不存在 / 坏行：静默空态，绝不抛错阻断捕获', () => {
    const missing = opencodeEmitStateFor(sessionFilePath('ses-state-none'));
    expect(() => missing.ensureBootstrapped()).not.toThrow();
    expect(missing.roundIndex()).toBe(0);
    const f = sessionFilePath('ses-state-bad');
    fs.writeFileSync(f, 'not json\n{"type":"user","message":{"role":"user","content":"ok"},"x_lake":{"data":{"kind":"user"}}}\n{"truncated');
    const bad = opencodeEmitStateFor(f);
    expect(() => bad.ensureBootstrapped()).not.toThrow();
    expect(bad.emittedCount(inputHash('user', 'ok'))).toBe(1);
  });

  it('按文件路径各一份状态：主文件与子代理文件互不串账', () => {
    const main = sessionFilePath('ses-state-5');
    const sub = subagentFilePath('ses-state-5', 'sub-a');
    appendClaudeLine(main, userLine('主会话问题'));
    appendClaudeLine(sub, userLine('子代理任务'));
    const sm = opencodeEmitStateFor(main);
    const ss = opencodeEmitStateFor(sub);
    sm.ensureBootstrapped();
    ss.ensureBootstrapped();
    expect(sm.emittedCount(inputHash('user', '子代理任务'))).toBe(0);
    expect(ss.emittedCount(inputHash('user', '主会话问题'))).toBe(0);
    expect(ss.emittedCount(inputHash('user', '子代理任务'))).toBe(1);
  });
});

describe('OpencodeDispatchRegistry：派发登记的盘上重建', () => {
  const TASK_TOOL = { type: 'tool_use', id: 'call_task_1', name: 'task', input: { description: '调研', prompt: '调研任务P1', subagent_type: 'researcher' } };

  it('主捕获文件 + 子代理文件里的 task 族 tool_use 都能重放出来', () => {
    const main = sessionFilePath('ses-disp-1');
    appendClaudeLine(main, assistantLine([TASK_TOOL]));
    // 会派发子代理的子 agent：其响应里的派发登记在子代理文件里
    appendClaudeLine(subagentFilePath('ses-disp-1', 'sub-a'), assistantLine([
      { type: 'tool_use', id: 'call_sub_2', name: 'subagent', input: { prompt: '嵌套任务P2', agent: 'general' } },
    ]));

    const reg = dispatchRegistryFor('ses-disp-1');
    expect(reg.lookup('调研任务P1')).toEqual({ toolUseId: 'call_task_1', name: '调研', agentType: 'researcher' });
    expect(reg.lookup('嵌套任务P2')).toEqual({ toolUseId: 'call_sub_2', name: null, agentType: 'general' });
    expect(reg.lookup('不存在的任务')).toBeNull();
  });

  it('包含式回退：子会话首条 user 带样板前缀时按最长签名命中（签名须 >16 字符，防短串误配）', () => {
    const LONG_TASK = '调研任务P1：请阅读代码库并总结模块依赖关系';
    appendClaudeLine(sessionFilePath('ses-disp-2'), assistantLine([{ ...TASK_TOOL, input: { ...TASK_TOOL.input, prompt: LONG_TASK } }]));
    const reg = dispatchRegistryFor('ses-disp-2');
    expect(reg.lookup(`You are a subagent. ${LONG_TASK}`)?.toolUseId).toBe('call_task_1');
    // 短签名不参与包含式匹配（只允许精确匹配）
    expect(reg.lookup(`prefix ${TASK_TOOL.input.prompt}`)).toBeNull();
    expect(reg.lookup(TASK_TOOL.input.prompt)).toBeNull();
  });

  it('live observe 与盘上重放等价；同签名首见优先', () => {
    const reg = dispatchRegistryFor('ses-disp-3');
    reg.observe([TASK_TOOL]);
    expect(reg.lookup('调研任务P1')?.toolUseId).toBe('call_task_1');
    // 重试产生的新 tool_use（同 prompt）：不夺首发登记
    reg.observe([{ ...TASK_TOOL, id: 'call_task_retry' }]);
    expect(reg.lookup('调研任务P1')?.toolUseId).toBe('call_task_1');
    // 新进程：仅凭盘上主文件重建出同一登记
    appendClaudeLine(sessionFilePath('ses-disp-3'), assistantLine([TASK_TOOL]));
    resetOpencodeEmitStateForTests();
    expect(dispatchRegistryFor('ses-disp-3').lookup('调研任务P1')?.toolUseId).toBe('call_task_1');
  });
});

describe('派发工具族识别', () => {
  it('task 族 + subagent 族；普通工具不识别', () => {
    expect(isDispatchToolName('task')).toBe(true);
    expect(isDispatchToolName('Task')).toBe(true);
    expect(isDispatchToolName('spawn_subagent')).toBe(true);
    expect(isDispatchToolName('read_file')).toBe(false);
    expect(isDispatchToolName('bash')).toBe(false);
  });

  it('collectDispatches 只收 tool_use 块，签名取 prompt > description > id', () => {
    const into = new Map();
    collectDispatches([
      { type: 'text', text: 'x' },
      { type: 'tool_use', id: 'c1', name: 'task', input: { description: '仅描述' } },
      { type: 'tool_use', id: 'c2', name: 'task', input: {} },
      { type: 'tool_use', id: 'c3', name: 'bash', input: { prompt: '不是派发' } },
    ], into);
    expect([...into.keys()].sort()).toEqual(['c2', '仅描述']);
    expect(into.get('c2')?.toolUseId).toBe('c2');
    expect(into.has('不是派发')).toBe(false);
  });
});

describe('readSubMeta：双信封读取（x_lake 优先，legacy 顶层键 fallback）', () => {
  it('x_lake 形态 / legacy 形态 / 缺失 / 畸形', () => {
    const dir = path.join(tmpRoot, 'meta-cases');
    fs.mkdirSync(dir, { recursive: true });
    const xl = path.join(dir, 'a.meta.json');
    writeMeta(xl, { toolUseId: 'top-legacy', name: null, agentType: null, x_lake: { schema: 'cc-subagent-meta', version: 1, data: { toolUseId: 'call_x', name: '调研', agentType: 'researcher' } } });
    expect(readSubMeta(xl)).toEqual({ toolUseId: 'call_x', name: '调研', agentType: 'researcher' });
    const legacy = path.join(dir, 'b.meta.json');
    writeMeta(legacy, { toolUseId: 'call_legacy', name: '旧写法', agentType: 'general' });
    expect(readSubMeta(legacy)).toEqual({ toolUseId: 'call_legacy', name: '旧写法', agentType: 'general' });
    // 空串按 null 读（「已写但为空」的判定依赖它）
    writeMeta(path.join(dir, 'c.meta.json'), { toolUseId: '', name: 'x', agentType: undefined });
    expect(readSubMeta(path.join(dir, 'c.meta.json'))).toEqual({ toolUseId: null, name: 'x', agentType: null });
    expect(readSubMeta(path.join(dir, 'missing.meta.json'))).toBeNull();
    fs.writeFileSync(path.join(dir, 'bad.meta.json'), '{not json');
    expect(readSubMeta(path.join(dir, 'bad.meta.json'))).toBeNull();
  });

  it('subagentMetaPath 与子捕获文件同 stem', () => {
    expect(subagentMetaPath('ses-m', 'sub-1')).toBe(subagentFilePath('ses-m', 'sub-1').replace(/\.jsonl$/, '.meta.json'));
  });
});
