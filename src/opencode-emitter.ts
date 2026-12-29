// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// opencode-emitter: convert a captured opencode wire-record (ProxyRecord,
// protocol='openai') into extended claude-format jsonl lines, so context-insight's
// existing claude-jsonl adapter can ingest it with zero insight changes.
//
// Independent from claude-emitter.ts — the two share NO conversion logic because
// the OpenAI wire format differs from Anthropic in every relevant dimension:
//   - system: OpenAI puts it in messages[0] role:system (no top-level `system`)
//   - tools:  OpenAI uses {type:"function",function:{name,description,parameters}}
//   - tool results: OpenAI uses role:"tool" + tool_call_id (claude uses tool_result
//     content blocks inside user messages)
//   - subagents: OpenCode child sessions carry a DIFFERENT x-session-id header
//     (claude relies on cc_is_subagent system-prompt text + task-prompt hashing)
//
// Output format is the SAME extended claude-format as claude-emitter (user/assistant
// lines + extension `system`/`tools` fields + subagents/<subId>.jsonl + meta.json),
// so the single claude-jsonl adapter consumes both. The contract is the format;
// the conversion logic is independent per the "two independent frameworks" rule.

import crypto from 'node:crypto';
import fs from 'node:fs';
import type { ProxyRecord, AnthropicContentBlock, AnthropicUsage, OpenAIUsage } from './types';
import { sessionFilePath, subagentFilePath, subagentMetaPath, sessionMetaPath, appendClaudeLine, writeMeta, agentCwd } from './writer';
import {
  opencodeEmitStateFor,
  dispatchRegistryFor,
  readSubMeta,
  inputHash,
  toolResultHash,
  type OpencodeDispatch,
} from './opencode-emit-state';

interface OpenAIMessage {
  role: string;
  content?: string | OpenAIContentBlock[] | null;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
}
interface OpenAIContentBlock {
  type: string;
  text?: string;
}
interface OpenAIToolCall {
  id: string;
  type: string;
  function: { name: string; arguments: string };
}
interface OpenAITool {
  type: string;
  function: { name: string; description?: string; parameters?: unknown };
}
interface OpenAIRequestBody {
  messages?: OpenAIMessage[];
  tools?: OpenAITool[];
  model?: string;
}

// --- per-proxy-process state ---
// 增量落盘状态（消息副本计数 / 轮次号 / task 派发登记）不在这里：它们按
// 捕获文件归 opencode-emit-state 管理，进程首见文件即从盘上重放重建——
// opencode --continue / --session 续抓沿用同一个 x-session-id、追加同一个
// 文件，而每次 cpx 运行都是新代理进程，纯内存态会让历史消息整批重落盘、
// roundIndex 归零（见 opencode-emit-state.ts 头注）。
const mainXSessionId = new Map<string, string>(); // insight sid → first-seen opencode x-session-id（仅 legacy 无头路由用）

// x_lake 命名空间（docs/lake-schema-spec.md）：信封外一切扩展的声明式
// 权威源，与 legacy 顶层字段并存写 —— 读方一律 x_lake 优先。
function xLake(schema: string, data: Record<string, unknown>) {
  return { schema, version: 1, data };
}

// cannbot（opencode 系 CANN fork）识别：UA 是它与 opencode 在 wire 上的唯一
// 区分信号（头/协议/路径全部同形，docs/CANNBOT-DESIGN.md §2）。框架标识分流：
// cc-session-meta.framework / 行级 source marker / 顶层 version 各自取
// cannbot 值；wire 协议字段（cc-wire-round.protocol='openai'）不变 —— 协议≠框架。
function agentFrameworkOf(userAgent: string | null | undefined): { framework: 'opencode' | 'cannbot'; marker: string } {
  if (userAgent && /^cannbot\//.test(userAgent)) return { framework: 'cannbot', marker: 'cannbot-proxy' };
  return { framework: 'opencode', marker: 'opencode-proxy' };
}

function agentVersionOf(userAgent: string | null | undefined): string | undefined {
  return ((userAgent ?? '').match(/^(?:opencode|cannbot)\/([0-9.]+)/) ?? [])[1];
}

// opencode 的 wire 输入分类（cc-wire-input.kind）：opencode 无 system-reminder
// /command-message/injection，只有真实 user 输入与 tool_result 回填。
function wireInputKind(m: OpenAIMessage): string {
  if (m.role === 'tool') return 'tool-result';
  return 'user';
}

function extractSystemFromMessages(messages: OpenAIMessage[] | undefined): string | null {
  if (!messages) return null;
  const parts: string[] = [];
  for (const m of messages) {
    if (m.role !== 'system') continue;
    if (typeof m.content === 'string') {
      if (m.content) parts.push(m.content);
    } else if (Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b.type === 'text' && b.text) parts.push(b.text);
      }
    }
  }
  return parts.length > 0 ? parts.join('\n\n') : null;
}

function convertTools(tools: OpenAITool[] | undefined): { name: string; description: string }[] | undefined {
  if (!Array.isArray(tools) || tools.length === 0) return undefined;
  const out = tools.map(t => ({
    name: t.function?.name ?? '',
    description: t.function?.description ?? '',
  })).filter(t => t.name);
  return out.length > 0 ? out : undefined;
}

function isTitleGenRecord(rec: ProxyRecord): boolean {
  const body = rec.request.body as OpenAIRequestBody | null;
  if (!body?.messages) return false;
  for (const m of body.messages) {
    if (m.role !== 'system') continue;
    const text = typeof m.content === 'string' ? m.content : '';
    if (text.includes('title generator')) return true;
  }
  return false;
}

function toISO(ts: number): string {
  return new Date(ts).toISOString();
}

// 子会话首条 user 文本（派发 prompt 原文，可能带插件样板前缀）→ 派发登记。
function lookupDispatch(mainSid: string, msgs: OpenAIMessage[]): OpencodeDispatch | null {
  for (const m of msgs) {
    if (m.role !== 'user') continue;
    const t = typeof m.content === 'string' ? m.content : '';
    if (!t) continue;
    const d = dispatchRegistryFor(mainSid).lookup(t);
    if (d) return d;
  }
  return null;
}

// cc-subagent-meta 行：顶层双写（spec §4.5，老代码读顶层），x_lake 声明式权威源。
function subMetaLine(subId: string, meta: OpencodeDispatch) {
  return {
    toolUseId: meta.toolUseId,
    name: meta.name,
    agentType: meta.agentType,
    x_lake: xLake('cc-subagent-meta', {
      toolUseId: meta.toolUseId,
      name: meta.name,
      agentType: meta.agentType,
      subagentSessionId: subId,
    }),
  };
}

function mapUsage(usage: AnthropicUsage | OpenAIUsage | null): AnthropicUsage | undefined {
  if (!usage) return undefined;
  // The OpenAIReassembler / reassembleOpenAIJson ALREADY normalized OpenAI wire
  // usage (prompt_tokens/completion_tokens → input_tokens/output_tokens) before
  // it reaches the emitter (see stream-reassembler.test.ts). Re-mapping here
  // would read prompt_tokens (now absent) and zero everything — the original
  // "usage all 0 → no System(hidden)/Other context in LLM Input" bug. Pass the
  // already-Anthropic usage through verbatim.
  return usage as AnthropicUsage;
}

// OpenAI user content (string | content-block array) → claude user content
// (string | AnthropicContentBlock[]). Only text blocks are mapped; non-text
// (image_url etc.) are dropped to keep the format contract simple.
function convertUserContent(content: string | OpenAIContentBlock[] | null | undefined): string | AnthropicContentBlock[] {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  const out: AnthropicContentBlock[] = [];
  for (const b of content) {
    if (b.type === 'text' && b.text) out.push({ type: 'text', text: b.text });
  }
  return out.length > 0 ? out : '';
}

export function emit(rec: ProxyRecord): void {
  if (isTitleGenRecord(rec)) return;
  const body = rec.request.body as OpenAIRequestBody | null;
  if (!body?.messages) return;

  const sid = rec.sid;
  const xid = rec.xSessionId ?? null;
  const parentId = rec.parentSessionId ?? null;
  const agent = agentFrameworkOf(rec.userAgent);

  // Routing (verified on opencode 1.17.9): child sessions declare themselves
  // via x-parent-session-id — deterministic, and it names the parent's REAL
  // session id, so the child files under the parent's tree no matter which
  // session the run started in (resume-safe). Legacy fallback: pre-header
  // opencode routed every record to one shared sid; there, first-seen
  // x-session-id is the main session and any other is a child.
  let isSub: boolean;
  let mainSid: string;
  if (parentId) {
    isSub = true;
    mainSid = parentId;
  } else if (xid && xid !== sid) {
    if (!mainXSessionId.has(sid)) mainXSessionId.set(sid, xid);
    isSub = xid !== mainXSessionId.get(sid);
    mainSid = sid;
  } else {
    isSub = false;
    mainSid = sid;
  }

  if (!isSub) {
    // 主会话首次发射：写 cc-session-meta（文件级 producer/framework/protocol 声明，
    // spec §4.4 —— 消费侧恢复 Session.framework=opencode）。opencode 无 claude-code
    // 版本头，ccVersion 留空（framework='opencode' 已足够区分）。「已写」以盘上
    // meta 文件为准（续抓的新进程不重写，也不因内存集合为空而重复写）。
    const metaPath = sessionMetaPath(mainSid);
    if (!fs.existsSync(metaPath)) {
      writeMeta(metaPath, {
        x_lake: xLake('cc-session-meta', {
          producer: 'cpx',
          framework: agent.framework,
          protocol: 'openai',
          ...(agent.framework === 'cannbot' ? { ccVersion: agentVersionOf(rec.userAgent) } : {}),
          sid: mainSid,
          cwd: agentCwd(),
        }),
      });
    }
    // 主响应里的 task 族 tool_use → 派发登记（子会话 meta 回链的数据源）。
    // 登记表按主会话归 opencode-emit-state：进程首见先从盘上捕获重放。
    dispatchRegistryFor(mainSid).observe(rec.response.content);
  }

  // Target file. 增量状态按文件归 opencode-emit-state（主文件 / 每个子代理
  // 文件各一份），mid-run resume/fork 到另一个会话即另一个文件、另一份状态。
  let targetFile: string;
  let subId: string | null = null;
  if (!isSub) {
    targetFile = sessionFilePath(mainSid);
  } else {
    subId = xid!;
    targetFile = subagentFilePath(mainSid, subId);
  }

  // 增量落盘状态按捕获文件惰性建实例，进程首见即从盘上重放重建（续抓自愈）。
  const state = opencodeEmitStateFor(targetFile);
  state.ensureBootstrapped();

  // Delta-emit new non-assistant, non-system messages. Skip role:"assistant"
  // (prior responses are emitted as their own rec's assistant line; re-emitting
  // would duplicate). Skip role:"system" (carried verbatim as the `system`
  // extension field on the assistant line). role:"tool" → user line with a
  // tool_result block (the claude-jsonl adapter's collectAllToolResults reads
  // tool_result from user lines).
  //
  // 增量判定按「内容哈希的副本序号 vs 已落盘副本数」（multiset），而不是
  // 「请求里第几条」的游标：续抓时请求体带着全部历史，每条历史消息的副本
  // 都落在盘上已有的计数内 → 静默跳过；只有真新消息才落盘。历史被 opencode
  // 压缩改写（条数变化）时游标会错位，multiset 不会。
  const msgs = body.messages;
  const seen = new Map<string, number>(); // 本请求内副本序号（跨请求/跨进程的已发数在 state）
  for (const m of msgs) {
    if (m.role === 'assistant') continue;
    if (m.role === 'system') continue;
    let hash: string;
    if (m.role === 'tool') {
      const tcId = m.tool_call_id ?? '';
      let tcContent: string;
      if (typeof m.content === 'string') tcContent = m.content;
      else if (Array.isArray(m.content)) tcContent = JSON.stringify(m.content);
      else tcContent = '';
      hash = toolResultHash(tcId, tcContent);
      if (seen.get(hash) === undefined) seen.set(hash, 0);
      const occ = seen.get(hash)!;
      seen.set(hash, occ + 1);
      if (occ < state.emittedCount(hash)) continue;
      appendClaudeLine(targetFile, {
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: tcId, content: tcContent }],
        },
        timestamp: toISO(rec.receivedAt),
        source: agent.marker,
        x_lake: xLake('cc-wire-input', {
          roundIndex: state.roundIndex(),
          kind: 'tool-result',
        }),
      });
      state.noteEmitted(hash, occ);
    } else {
      const content = convertUserContent(m.content);
      hash = inputHash(m.role, content);
      const occ = seen.get(hash) ?? 0;
      seen.set(hash, occ + 1);
      if (occ < state.emittedCount(hash)) continue;
      appendClaudeLine(targetFile, {
        type: m.role === 'user' ? 'user' : m.role,
        message: { role: m.role, content },
        timestamp: toISO(rec.receivedAt),
        source: agent.marker,
        x_lake: xLake('cc-wire-input', {
          roundIndex: state.roundIndex(),
          kind: wireInputKind(m),
        }),
      });
      state.noteEmitted(hash, occ);
    }
  }

  // Subagent meta.json：盘上有即「已写」。缺失时写一份（toolUseId best-effort
  // 按子会话首条 user 文本查派发登记）。已存在但 toolUseId 为空（子会话首轮
  // 先于父响应落盘，当时登记表里还没有这次派发）→ 现在查得到就补上，只填
  // 空位、不覆写非空字段（与 claude-linkage 的幂等升级写同一语义）。
  if (isSub && subId) {
    const metaPath = subagentMetaPath(mainSid, subId);
    const existing = readSubMeta(metaPath);
    if (!existing) {
      writeMeta(metaPath, subMetaLine(subId, lookupDispatch(mainSid, msgs) ?? { toolUseId: null, name: null, agentType: null }));
    } else if (!existing.toolUseId) {
      const d = lookupDispatch(mainSid, msgs);
      if (d) {
        writeMeta(metaPath, subMetaLine(subId, {
          toolUseId: d.toolUseId,
          name: existing.name ?? d.name,
          agentType: existing.agentType ?? d.agentType,
        }));
      }
    }
  }

  // Emit the response as one assistant line. `system` = the opencode system
  // VERBATIM (instructions + `Instructions from:` memory + `<available_skills>`
  // skills) — the proxy is a pure capture layer; parsing the opencode system
  // structure into Memory/Skills panels is done by the standalone
  // opencode-context-parser, not here (jsonl-driven design: capture ≠ interpret).
  // `tools` are normalized OpenAI function → {name,description} for any consumer.
  const systemText = extractSystemFromMessages(body.messages);
  const tools = convertTools(body.tools);
  const usage = mapUsage(rec.response.usage);
  const contentBlocks = Array.isArray(rec.response.content)
    ? rec.response.content as AnthropicContentBlock[]
    : [];
  const roundIndex = state.roundIndex();
  state.noteRound();

  appendClaudeLine(targetFile, {
    type: 'assistant',
    message: {
      role: 'assistant',
      id: crypto.randomUUID(),
      content: contentBlocks,
      model: rec.response.model,
      usage,
    },
    timestamp: toISO(rec.completedAt),
    system: systemText ?? undefined,
    tools,
    version: agentVersionOf(rec.userAgent),
    // Wire timing 三件套与 claude-emitter 对齐：duration_ms/stopReason 走
    // adapter 进 Turn.latencyMs/finishReason，stopReason 同时是 auto-refresh
    // probe 的"响应已完结"标记（缺失会被判 streaming 永不触发自动刷新）
    duration_ms: rec.latencyMs,
    stopReason: rec.response.stop_reason ?? undefined,
    ttftMs: rec.ttftMs ?? undefined,
    source: agent.marker,
    // x_lake（cc-wire-round）是以上全部信息的声明式权威源，
    // 并新增 legacy 通道没有的：roundIndex / requestParams /
    // status / protocol / reasoningTokens。
    x_lake: xLake('cc-wire-round', {
      roundIndex,
      protocol: 'openai',
      system: systemText ?? undefined,
      tools,
      requestParams: {
        temperature: body.temperature,
        maxTokens: body.max_tokens,
        model: rec.request.model,
      },
      latencyMs: rec.latencyMs,
      ttftMs: rec.ttftMs ?? undefined,
      stopReason: rec.response.stop_reason ?? undefined,
      status: rec.response.status,
      error: rec.response.error ?? undefined,
      // 思考计费 token（openai 重组器自 usage.completion_tokens_details 映射）：
      // insight claude-jsonl 对 cc-wire-round v1 既有 reasoningTokens 读取通道，
      // 零 insight 改动恢复 Turn reasoning tokens。undefined 时 JSON 序列化自然
      // 省略该键（anthropic 协议路径无此字段）。
      reasoningTokens: usage?.reasoning_tokens,
    }),
  });
}
