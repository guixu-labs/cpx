#!/usr/bin/env node
// Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
// This program is free software, you can redistribute it and/or modify it under the terms of
// CANN Open Software License Agreement Version 2.0 (the "License").
// Please refer to the License for details. You may not use this file except in compliance with the License.
// THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
// See LICENSE in the root of the software repository for the full text of the License.

// cpx npm bin 启动器（npm install -g context-cpx 后 `cpx` 命令指向本文件）。
// 仓内开发态走仓根 cpx-cli wrapper（bash，自行寻 tsx）；npm 包形态用本文件：
// tsx 是本包 dependency，但落位随安装形态而变（npm i -g 嵌套在包内、装进
// 用户项目 / npx context-cpx 时被提升到顶层 node_modules）——loader 经
// createRequire 从本文件做标准模块解析定位，两种布局都能命中。

import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)

// 从 bin 自身位置做标准模块解析定位 tsx loader：
// npm i -g 时 tsx 嵌套在包内、装进用户项目/npx 时被提升到顶层 node_modules，
// 两种布局 require.resolve 都能命中；tsx 的 `.` export 即 ./dist/loader.mjs。
const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href

const child = spawn(
  process.execPath,
  ['--import', tsxLoader, path.join(PKG_DIR, 'src', 'cli', 'cpx-cli.ts'), ...args],
  {
    stdio: 'inherit',
    env: {
      ...process.env,
      PATH: [path.join(PKG_DIR, 'node_modules', '.bin'), process.env.PATH || ''].join(path.delimiter),
    },
  },
)
child.on('error', (e) => {
  console.error(`[cpx] 启动失败: ${e instanceof Error ? e.message : e}`)
  process.exit(1)
})

// 信号转发：本启动器只是外层薄壳，真正的生命周期（代理、agent、收尾）都在
// 子进程 cpx-cli 里。此前只注册了 error/exit——`kill <cpx 的 pid>` 只结束外层，
// cpx-cli、代理和 agent 全部继续运行。现在外层收到 SIGTERM / SIGINT / SIGHUP
// 就转发给子进程，自己留下等它退出（子进程的收尾：停代理 → 压缩 → 导入，
// 都在它那边完成）。终端 Ctrl+C 是发给整个前台进程组的，子进程同样会收到
// 一份；多转发的这一份由 cpx-cli 按极短间隔的重复信号丢弃，不会把一次
// Ctrl+C 当成两次。
//
// 退出码约定（与仓内 cpx-child-exit-code.e2e.test.ts 一致）：子进程正常退出
// → 原样透传它的退出码；子进程被信号杀死 → 外层以 shell 惯例 128 + 信号编号
// 退出，调用方看到的结果与直接运行 cpx-cli 相同。
const SIGNAL_EXIT_CODES = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15 }
// 只转发可捕获的信号；SIGKILL 无法注册 handler（libuv 报 uv_signal_start EINVAL），
// 它只出现在上面的退出码映射里（子进程被外部 SIGKILL 时）。
for (const signal of ['SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGTERM']) {
  process.on(signal, () => {
    if (child.exitCode !== null || child.signalCode !== null) return // 子进程已退出，exit 事件马上到
    try { child.kill(signal) } catch { /* 已退出 */ }
  })
}
child.on('exit', (code, signal) => {
  if (signal) {
    process.exit(128 + (SIGNAL_EXIT_CODES[signal] ?? 0))
  }
  process.exit(code ?? 0)
})
