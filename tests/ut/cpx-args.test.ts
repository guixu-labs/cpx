// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0.
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// cpx 参数解析单测：--agent 归属（cpx 自己的 vs 被启动工具的）、静默吞掉的旧参数、
// 命令名推断 profile。
// 回归：opsbot 启动 opencode 时固定带 `--agent <name>`（如 `cpx opencode run … --agent
// general-executor …`）。修复前 cpx 把命令之后的 --agent 也当成自己的，profile 变成
// "general-executor"，启动配置组装不出任何分支，会话直接卡死。
import { describe, it, expect } from 'vitest';
import { parseArgs } from '../../src/cli/cpx-args';

describe('parseArgs：--agent 的归属', () => {
  it('命令之后的 --agent 属于被启动的工具：profile 由命令名推断，参数原样转发', () => {
    const r = parseArgs(['node', 'cpx', 'opencode', 'run', '--format', 'json', '--agent', 'general-executor', '-m', 'volcengine/x', '提示词']);
    expect(r.profile).toBe('opencode');
    expect(r.agentCmd).toBe('opencode');
    expect(r.agentArgs).toEqual(['run', '--format', 'json', '--agent', 'general-executor', '-m', 'volcengine/x', '提示词']);
  });

  it('命令之前的 --agent 是 cpx 自己的：指定 profile 且不转发', () => {
    const r = parseArgs(['node', 'cpx', '--agent', 'claude', '--', 'my-tool', '--agent', 'general-executor']);
    expect(r.profile).toBe('claude');
    expect(r.agentCmd).toBe('my-tool');
    expect(r.agentArgs).toEqual(['--agent', 'general-executor']);
  });

  it('命令前带值的选项不算命令：其后的 --agent 仍是 cpx 的', () => {
    const r = parseArgs(['node', 'cpx', '--desc', 'demo', '--agent', 'codex', 'codex', 'exec', '--agent', 'worker']);
    expect(r.profile).toBe('codex');
    expect(r.agentCmd).toBe('codex');
    expect(r.agentArgs).toEqual(['exec', '--agent', 'worker']);
  });

  it('命令名推断 profile；未知命令为 generic', () => {
    expect(parseArgs(['node', 'cpx', 'claude', '-p', 'hi']).profile).toBe('claude');
    expect(parseArgs(['node', 'cpx', '/usr/local/bin/cannbot']).profile).toBe('cannbot');
    expect(parseArgs(['node', 'cpx', 'some-agent']).profile).toBe('generic');
  });

  it('静默参数不转发；带值的连同值一起吞掉', () => {
    const r = parseArgs(['node', 'cpx', 'opencode', '--autoupload', '--desc', 'demo', 'run']);
    expect(r.agentArgs).toEqual(['run']);
  });
});
