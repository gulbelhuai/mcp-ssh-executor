/**
 * 原始 SSH 协议探测：用 OpenSSH 客户端看真实的服务器 banner 和认证反馈
 * Raw SSH probe via OpenSSH client: real server banner + auth feedback
 *
 * 用法 / Usage: npx tsx test/openssh-probe.ts <host> <port> <username> <password>
 */

import { spawn } from 'child_process';

const [, , host, portStr, username, password] = process.argv;
const port = parseInt(portStr || '22', 10);

// -o BatchMode=yes: 禁止交互提示,失败直接输出
// -o PreferredAuthentications=password: 只测密码认证
// -o ConnectTimeout=10
// -v: verbose 日志到 stderr,包含 banner 和认证协商细节
const args = [
  '-p', String(port),
  '-o', 'BatchMode=yes',
  '-o', 'StrictHostKeyChecking=no',
  '-o', 'UserKnownHostsFile=NUL',
  '-o', 'PreferredAuthentications=password,keyboard-interactive',
  '-o', 'ConnectTimeout=10',
  '-v',
  `${username}@${host}`,
  'echo OK',
];

const child = spawn('ssh', args, { shell: false });

// BatchMode 下没法喂密码,这里只关心诊断信息
let stderrBuf = '';
child.stderr.on('data', (d: Buffer) => {
  stderrBuf += d.toString();
});

child.on('close', (code) => {
  const interesting = stderrBuf
    .split('\n')
    .filter((l) =>
      /remote software|banner|Authentications|password|denied|methods|cipher|kex|hostkey|Connection|Server|debug1: Authenticating/i.test(l)
    )
    .join('\n');
  console.log('--- key log lines ---');
  console.log(interesting);
  console.log(`--- exit code: ${code} (BatchMode 无密码, 认证类失败属预期) ---`);
});
