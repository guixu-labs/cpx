// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software: you can redistribute it and/or modify it under the terms and conditions of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// 会话标识进文件路径的安全边界（越界写修复）：
//   · 请求头 / body 字段里的 sid（x-session-id、x-parent-session-id）是不可信
//     的 wire 数据；`../x`、`a/b` 这类值曾被直接拼进捕获目录下的路径
//   · 现在两道防线：session-resolver.isSafeSid 是唯一谓词（header / 路径 /
//     dsh parentSession 入口都过它）；writer 的全部路径 helper 再兜一层——
//     不合法的标识直接抛 UnsafeSessionIdError，任何绕过入口校验的调用点都
//     拼不出越界路径
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 捕获目录重定向必须先于源码 import（writer.ts 在模块加载时读 env）
const tmpRoot = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  process.env.CONTEXT_PROXY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cpx-sid-guard-'));
  return process.env.CONTEXT_PROXY_DIR;
});

import { isSafeSid, resolveSession } from '../../src/session-resolver.ts';
import {
  UnsafeSessionIdError,
  captureStem,
  sessionFilePath,
  sessionMetaPath,
  sidsFilePath,
  subagentFilePath,
  subagentsDirPath,
  subagentMetaPath,
  appendSid,
} from '../../src/writer.ts';

const UNSAFE = ['../evil', '..', 'a/b', '/abs', '.hidden', '', 'a\\b', 'x\u0000y', 'abc\n', 'a'.repeat(129)];
const SAFE = ['ses_abc123', '335a8fa9-1111-2222-3333-444455556666', 'A.b-c_d', 'x'];

describe('isSafeSid：唯一谓词', () => {
  it('合法：字母数字开头 + 字母数字/点/下划线/连字符，≤128', () => {
    for (const s of SAFE) expect(isSafeSid(s), s).toBe(true);
  });
  it('不合法：路径分隔符 / .. / 前导点 / 绝对路径 / 控制字符 / 超长 / 非字符串', () => {
    for (const s of UNSAFE) expect(isSafeSid(s), JSON.stringify(s)).toBe(false);
    expect(isSafeSid(null)).toBe(false);
    expect(isSafeSid(undefined)).toBe(false);
    // 128 个字符允许，129 个拒绝
    expect(isSafeSid('a'.repeat(128))).toBe(true);
    expect(isSafeSid('a'.repeat(129))).toBe(false);
  });
});

describe('resolveSession：无钉定 sid 的兜底路径同样校验', () => {
  const hdr = (sid: string | null) => (name: string) => (name === 'x-session-id' ? sid : null);

  it('header / 路径里的 sid 不合法 → 不当 sid 用，退回指纹（可由 body 决定）', () => {
    for (const bad of UNSAFE) {
      const r = resolveSession('/v1/chat/completions', hdr(bad || null), { messages: [{ role: 'user', content: '指纹问题' }] });
      expect(r.sid, `header sid ${JSON.stringify(bad)}`).toMatch(/^fp-/);
      expect(r.sid).not.toBe(bad);
    }
    // 路径形态 /s/<sid>/v1/…
    const r = resolveSession('/s/../evil/v1/chat/completions', () => null, { messages: [{ role: 'user', content: 'x' }] });
    expect(r.sid).toMatch(/^fp-/);
    expect(r.protocol).toBe('openai');
  });

  it('合法的 header / 路径 sid 照常采用；两者都不合法且 body 无指纹 → 匿名', () => {
    expect(resolveSession('/v1/chat/completions', hdr('ses_ok'), null).sid).toBe('ses_ok');
    expect(resolveSession('/s/ses_path/v1/chat/completions', () => null, null).sid).toBe('ses_path');
    const anon = resolveSession('/v1/chat/completions', hdr('../evil'), null);
    expect(anon.sid).toMatch(/^anon-/);
  });
});

describe('writer 路径 helper：不合法的会话标识一律抛错，绝不拼进路径', () => {
  const helpers: Array<[string, (bad: string) => string]> = [
    ['captureStem', (bad) => captureStem(bad)],
    ['sessionFilePath', (bad) => sessionFilePath(bad)],
    ['sessionMetaPath', (bad) => sessionMetaPath(bad)],
    ['sidsFilePath', (bad) => sidsFilePath(bad)],
    ['subagentsDirPath', (bad) => subagentsDirPath(bad)],
    ['subagentFilePath(sid)', (bad) => subagentFilePath(bad, 'sub')],
    ['subagentFilePath(subId)', (bad) => subagentFilePath('main', bad)],
    ['subagentMetaPath(subId)', (bad) => subagentMetaPath('main', bad)],
  ];
  for (const [name, fn] of helpers) {
    it(`${name}：../evil 等全部抛 UnsafeSessionIdError`, () => {
      for (const bad of ['../evil', '..', 'a/b', '/abs', '.hidden', '']) {
        expect(() => fn(bad), `${name}(${JSON.stringify(bad)})`).toThrow(UnsafeSessionIdError);
      }
    });
  }

  it('合法标识的路径都在捕获目录内', () => {
    for (const p of [sessionFilePath('s1'), sessionMetaPath('s1'), sidsFilePath('s1'), subagentsDirPath('s1'), subagentFilePath('s1', 't1'), subagentMetaPath('s1', 't1')]) {
      expect(path.relative(tmpRoot, p).startsWith('..')).toBe(false);
      expect(path.isAbsolute(path.relative(tmpRoot, p))).toBe(false);
    }
    expect(subagentFilePath('s1', 't1')).toBe(path.join(tmpRoot, 's1', 'subagents', 't1.jsonl'));
    expect(captureStem('s1')).toBe('cpx-s1');
  });

  it('错误信息带上标识种类与值（截断），便于定位是哪一个头出了问题', () => {
    try {
      subagentFilePath('main', '../../etc/passwd');
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(UnsafeSessionIdError);
      const err = e as UnsafeSessionIdError;
      expect(err.kind).toBe('subId');
      expect(err.message).toContain('unsafe subId');
      expect(err.message).toContain('../../etc/passwd');
    }
  });

  it('appendSid：清单里的 sid 不合法 → 抛错，不写清单', () => {
    expect(() => appendSid('pinned', '../evil')).toThrow(UnsafeSessionIdError);
    expect(fs.existsSync(sidsFilePath('pinned'))).toBe(false);
    appendSid('pinned', 'real-sid');
    expect(fs.readFileSync(sidsFilePath('pinned'), 'utf8')).toBe('real-sid\n');
  });
});
