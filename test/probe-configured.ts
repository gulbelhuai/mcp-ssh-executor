/**
 * 用 servers.json 存储的密码测试指定服务器连接
 * Probe a configured server using its stored (decrypted) password
 *
 * 用法 / Usage: npx tsx test/probe-configured.ts <serverName>
 */

import { ConfigManager } from '../src/config/config-manager.js';
import { SSHManager } from '../src/ssh/ssh-manager.js';

const serverName = process.argv[2];
if (!serverName) {
  console.error('Usage: npx tsx test/probe-configured.ts <serverName>');
  process.exit(2);
}

const cm = new ConfigManager();
cm.loadConfig();
const cfg = cm.getServerConfig(serverName);

console.log(`server: ${serverName}`);
console.log(`host: ${cfg.host}:${cfg.port}  user: ${cfg.username}`);
console.log(`password present: ${!!cfg.password} (len ${cfg.password?.length ?? 0})`);

const ssh = new SSHManager();
const startedAt = Date.now();
try {
  await ssh.connect(cfg);
  console.log(`RESULT: stored password WORKS (${Date.now() - startedAt}ms)`);
  const r = await ssh.executeCommand('hostname && whoami && uname -r');
  console.log(`exec stdout: ${JSON.stringify(r.stdout)}`);
  console.log(`exec stderr: ${JSON.stringify(r.stderr)}`);
  const cap = await ssh.checkSftpCapability();
  console.log(`sftpSupported: ${cap.sftpSupported}${cap.reason ? ` (${cap.reason})` : ''}`);
  await ssh.disconnect();
  process.exit(0);
} catch (e) {
  console.log(`RESULT: FAILED (${Date.now() - startedAt}ms) — ${(e as Error).message}`);
  process.exit(1);
}
