/**
 * SSH 认证方式诊断：查看服务器接受哪些认证方法
 * SSH auth diagnostics: which methods does the server accept?
 *
 * 用法 / Usage: npx tsx test/auth-diagnose.ts <host> <port> <username> <password>
 */

import { Client } from 'ssh2';

const [, , host, portStr, username, password] = process.argv;
const port = parseInt(portStr || '22', 10);

const conn = new Client();

conn.on('ready', () => {
  console.log('READY (unexpected without forced auth)');
  conn.end();
  process.exit(0);
});

// @ts-expect-error ssh2 自定义事件 / custom ssh2 event
conn.on('authenticationklar', () => {});

conn.connect({
  host,
  port,
  username,
  password,
  readyTimeout: 20000,
  // 只提供密码认证，收到失败时读取服务器支持的方法列表
  // password-only auth; on failure read the server's accepted methods
  authHandler: () => {
    console.log('authHandler: trying password auth');
    return { type: 'password', username, password };
  },
});

// ssh2 在 USERAUTH_FAILURE 时会 emit 'error' 带上可以被解析的信息
conn.on('error', (err: Error & { level?: string; text?: string }) => {
  console.log(`error level=${(err as any).level}`);
  console.log(`error message=${err.message}`);
  if ((err as any).text) console.log(`error text=${(err as any).text}`);
  process.exit(1);
});

setTimeout(() => {
  console.log('TIMEOUT 25s');
  process.exit(1);
}, 25000);
