// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// opencode-emit-state: opencode 路径（openai wire）增量落盘状态的进程级
// 注册表 + 盘上重建。与 claude-emit-state / claude-linkage 同一条原则：
// **盘上捕获文件是唯一真源**。
//
// 为什么需要（历史教训）：增量游标（prevMsgCount）、轮次号（roundCount）、
// task 派发登记（taskDispatch）、「meta 已写」集合（subMetaWritten）曾全部
// 活在 opencode-emitter 的进程内存。opencode 的 --continue / --session 续抓
// 沿用同一个 x-session-id、追加到同一个捕获文件，但 cpx 每次运行都起新的
// 代理进程——新进程游标为 0，续抓第一轮请求里携带的全部历史消息被再写一
// 遍，roundIndex 从 0 重排。v0.1.18 只给 claude 路径加了盘上恢复，这里补齐。
//
// 重建口径（live 发射与盘上重放共用同一组提取函数，同构是正确的前提）：
//   · 消息增量 —— 不再数「请求里第几条」，改为按内容哈希的 multiset 计数
//     （claude 路径同款）：每条已落盘的 user / tool-result 行都是一次「已发
//     副本」，重放捕获行即可精确重建；新请求里的消息副本序号落在已发计数
//     内就跳过。历史被压缩改写（条数变化）时也不会错位。
//   · 轮次号 —— assistant 行计数（文件里一行 = 一轮）。
//   · 派发登记 —— 主捕获文件与子代理文件里 assistant 行的 task 族 tool_use。
//   · meta 已写 —— 看盘上 meta.json 是否存在，不另记集合。

import fs from 'node:fs';
import path from 'node:path';
import type { AnthropicContentBlock } from './types';
import { sessionFilePath, subagentsDirPath, forEachCaptureLine } from './writer';

// ── live 发射与盘上重放共用的键 ───────────────────────────────────────

/** 普通输入消息（user 及其他非 assistant/system/tool 角色）的副本键：
 *  角色 + 落盘形态的 content（emitter 写盘前已做 convertUserContent 归一，
 *  重放读到的就是该形态，按键序稳定 JSON）。 */
export function inputHash(role: string, emittedContent: unknown): string {
  return `${role}:${JSON.stringify(emittedContent ?? '')}`;
}

/** tool 角色消息落盘为 user 行里的 tool_result 块；键取 tool_use_id + 内容。 */
export function toolResultHash(toolUseId: string, content: string): string {
  return `tool-result:${toolUseId}:${content}`;
}

// ── 每个捕获文件一份的增量落盘状态 ───────────────────────────────────
export class OpencodeEmitState {
  private counts = new Map<string, number>();
  private rounds = 0;
  private bootstrapped = false;

  constructor(private readonly file: string) {}

  // 进程首见该捕获文件：重放既有行重建计数。幂等；文件 IO 全部容错——
  // 重放是尽力而为，绝不阻断捕获主路径。
  ensureBootstrapped(): void {
    if (this.bootstrapped) return;
    this.bootstrapped = true;
    try {
      forEachCaptureLine(this.file, (line) => this.replay(line));
    } catch (err) {
      console.error(`[cpx] opencode emit-state bootstrap 失败（忽略，捕获不受影响）: ${String(err)}`);
    }
  }

  private replay(line: unknown): void {
    const l = line as {
      type?: string;
      message?: { role?: string; content?: unknown };
      x_lake?: { data?: { kind?: unknown } };
    };
    if (l.type === 'assistant') {
      this.rounds++;
      return;
    }
    if (typeof l.type !== 'string') return;
    const hash = l.x_lake?.data?.kind === 'tool-result' && Array.isArray(l.message?.content)
      ? toolResultHash(String(l.message.content[0]?.tool_use_id ?? ''), String(l.message.content[0]?.content ?? ''))
      : inputHash(l.message?.role ?? l.type, l.message?.content);
    this.counts.set(hash, (this.counts.get(hash) ?? 0) + 1);
  }

  // 已捕获副本数（multiset 比较的左值）。occ = 本请求内的副本序号（0 起）。
  emittedCount(hash: string): number {
    return this.counts.get(hash) ?? 0;
  }

  noteEmitted(hash: string, occ: number): void {
    this.counts.set(hash, occ + 1);
  }

  // 本文件已发射的轮数 = 下一轮的 roundIndex（发射时先取值后 noteRound）。
  roundIndex(): number {
    return this.rounds;
  }

  noteRound(): void {
    this.rounds++;
  }
}

// ── 进程级注册表（按捕获文件路径惰性建实例）──────────────────────────
// 文件路径是持久身份：重放状态跟着文件走（主文件 / 每个子代理文件各一份）。
const states = new Map<string, OpencodeEmitState>();

export function opencodeEmitStateFor(file: string): OpencodeEmitState {
  let s = states.get(file);
  if (!s) {
    s = new OpencodeEmitState(file);
    states.set(file, s);
  }
  return s;
}

/** 测试专用：清空进程级状态（模拟代理进程重启）。 */
export function resetOpencodeEmitStateForTests(): void {
  states.clear();
  registries.clear();
}

// ── task 族派发登记（prompt 签名 → toolUseId / name / agentType）────────
// 子会话 meta.json 靠它回链到派发它的 tool_use。登记来源是主 agent（以及
// 会派发子代理的子 agent）响应里的 task 族 tool_use；live 收集与盘上重放
// 共用 collectDispatches。

export interface OpencodeDispatch {
  toolUseId: string | null;
  name: string | null;
  agentType: string | null;
}

// 派发工具族识别（与 insight ingest/dispatch-tools.ts 注册表语义对齐——
// 两包不互相 import，白名单手工同步）：task 族 + subagent 族。后者是自定义
// 派发插件（如 reuseDispatch 实验的 subagent 工具，args 带 agent/sessionID）
// ——不在旧白名单内会让子会话 meta 的 name/agentType 全空，下游名字链断
export function isDispatchToolName(name: string): boolean {
  const n = name.toLowerCase();
  return n === 'task' || n.includes('task') || n.includes('subagent');
}

/** 从一段响应内容（tool_use 块）收集派发登记。首见优先（同签名重试不夺首发）。 */
export function collectDispatches(blocks: unknown, into: Map<string, OpencodeDispatch>): void {
  if (!Array.isArray(blocks)) return;
  for (const b of blocks as AnthropicContentBlock[]) {
    if (b?.type !== 'tool_use' || !b.name || !isDispatchToolName(b.name)) continue;
    const inp = b.input as { description?: string; prompt?: string; subagent_type?: string; agent?: string } | undefined;
    const sig = inp?.prompt ?? inp?.description ?? b.id ?? '';
    if (sig && !into.has(sig)) {
      into.set(sig, {
        toolUseId: b.id ?? null,
        name: inp?.description ?? null,
        agentType: inp?.subagent_type ?? inp?.agent ?? null,
      });
    }
  }
}

export class OpencodeDispatchRegistry {
  private dispatches = new Map<string, OpencodeDispatch>();
  private bootstrapped = false;

  constructor(private readonly mainSid: string) {}

  // 进程首见该主会话：从主捕获文件 + 其子代理文件重放 assistant 行的派发。
  ensureBootstrapped(): void {
    if (this.bootstrapped) return;
    this.bootstrapped = true;
    try {
      this.replayFile(sessionFilePath(this.mainSid));
      const dir = subagentsDirPath(this.mainSid);
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.isFile() && /\.jsonl(\.7z|\.gz)?$/.test(entry.name)) this.replayFile(path.join(dir, entry.name));
        }
      }
    } catch (err) {
      console.error(`[cpx] opencode 派发登记 bootstrap 失败（忽略，捕获不受影响）: ${String(err)}`);
    }
  }

  private replayFile(file: string): void {
    forEachCaptureLine(file, (line) => {
      const l = line as { type?: string; message?: { content?: unknown } };
      if (l.type === 'assistant') collectDispatches(l.message?.content, this.dispatches);
    });
  }

  observe(blocks: unknown): void {
    this.ensureBootstrapped();
    collectDispatches(blocks, this.dispatches);
  }

  /** 按子会话首条 user 文本查派发：精确匹配优先；失败时回退包含式（自定义
   *  派发插件会在首条 user 前加样板前缀），命中的候选里取最长签名（最特异）。 */
  lookup(taskText: string): OpencodeDispatch | null {
    this.ensureBootstrapped();
    const exact = this.dispatches.get(taskText);
    if (exact) return exact;
    let best: [string, OpencodeDispatch] | null = null;
    for (const [sig, d] of this.dispatches) {
      if (sig.length > 16 && taskText.includes(sig) && (!best || sig.length > best[0].length)) best = [sig, d];
    }
    return best ? best[1] : null;
  }
}

const registries = new Map<string, OpencodeDispatchRegistry>();

export function dispatchRegistryFor(mainSid: string): OpencodeDispatchRegistry {
  let r = registries.get(mainSid);
  if (!r) {
    r = new OpencodeDispatchRegistry(mainSid);
    registries.set(mainSid, r);
  }
  return r;
}

// ── 子会话 meta.json：盘上即状态 ──────────────────────────────────────
// 读双信封（x_lake 优先，legacy 顶层键 fallback）。缺失 / 畸形按 null 读。

export interface SubMetaSnapshot {
  toolUseId: string | null;
  name: string | null;
  agentType: string | null;
}

export function readSubMeta(metaPath: string): SubMetaSnapshot | null {
  let meta: Record<string, unknown>;
  try {
    meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as Record<string, unknown>;
  } catch {
    return null;
  }
  const data = (meta.x_lake as { data?: Record<string, unknown> } | undefined)?.data;
  const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
  return {
    toolUseId: str(data?.toolUseId ?? meta.toolUseId),
    name: str(data?.name ?? meta.name),
    agentType: str(data?.agentType ?? meta.agentType),
  };
}
