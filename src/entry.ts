#!/usr/bin/env node
/**
 * 服务入口：只启动网页控制台，不再分发 CLI 子命令。
 *
 * 用法：node dist/entry.js web --host 127.0.0.1 --port 4317 --data-dir ./phyopt-data
 */
import { installSqliteWarningFilter } from './warning-filter.js';

installSqliteWarningFilter();

const argv = process.argv.slice(2);

const { serve } = await import('./server-bootstrap.js');
const rest = argv[0] === 'web' ? argv.slice(1) : argv;
process.exitCode = await serve([...rest, '--web']);