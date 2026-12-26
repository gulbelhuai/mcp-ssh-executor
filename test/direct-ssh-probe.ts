/**
 * 独立 SSH 连通性探测（绕过 MCP，直接用 ssh2 测认证）
 * Standalone SSH probe (bypasses MCP, tests auth with ssh2 directly)
 *
 * 用法 / Usage:
 *   npx tsx test/direct-ssh-probe.ts <host> <port> <username> <password>
 */

import { Client } from 'ssh2';

const [, , host, portStr, username, password] = process.argv;

if (!host || !portStr || !username || !password) {
  console.error('Usage: npx tsx test/direct-ssh-probe.ts <host> <port> <username> <password>');
  process.exit(2);
}

const port = parseInt(portStr, 10);
const startedAt = Date.now();

const conn = new Client();

conn.on('ready', () => {
  const ms = Date.now() - startedAt;
  console.log(`READY in ${ms}ms — auth OK, handshake OK`);

  // 顺带验证 exec 通道 / also verify exec channel
  conn.exec('echo ok && hostname && whoami', (err, stream) => {
    if (err) {
      console.error(`exec failed: ${err.message}`);
      conn.end();
      return;
    }
    let out = '';
    stream.on('data', (d: Buffer) => (out += d.toString()));
    stream.stderr.on('data', (d: Buffer) => (out += d.toString()));
    stream.on('close', (code: number) => {
      console.log(`exec exit=${code} output=${JSON.stringify(out.trim())}`);
      conn.end();
      setTimeout(() => process.exit(0), 200);
    });
  });
});

conn.on('error', (err: Error) => {
  const ms = Date.now() - startedAt;
  console.error(`ERROR after ${ms}ms: [${(err as any).level || 'generic'}] ${err.message}`);
  process.exit(1);
});

conn.on('close', () => {
  console.log('connection closed');
});

console.log(`connecting to ${host}:${port} as ${username} ...`);
conn.connect({
  host,
  port,
  username,
  password,
  readyTimeout: 20000,
  keepaliveInterval: 10000,
});

// 保底：25 秒还没结果就退出 / hard exit after 25s
setTimeout(() => {
  console.error('TIMEOUT: no result within 25s');
  process.exit(1);
}, 25000);
