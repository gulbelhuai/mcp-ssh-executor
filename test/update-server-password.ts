/**
 * 临时脚本：加密密码并写入 servers.json 指定服务器
 * One-off: encrypt a password and update a server entry in servers.json
 *
 * 用法 / Usage: npx tsx test/update-server-password.ts <serverName> <newPassword>
 */

import { ConfigManager } from '../src/config/config-manager.js';
import { encryptPassword } from '../src/crypto/password-crypto.js';

const [serverName, newPassword] = process.argv.slice(2);
if (!serverName || !newPassword) {
  console.error('Usage: npx tsx test/update-server-password.ts <serverName> <newPassword>');
  process.exit(2);
}

const cm = new ConfigManager();
cm.loadConfig();
const masterKey = cm.getMasterKey();
const encrypted = encryptPassword(newPassword, masterKey);

const config = cm.loadConfig();
const server = config.servers[serverName];
if (!server) {
  console.error(`Server "${serverName}" not found`);
  process.exit(1);
}

server.passwordEncrypted = encrypted;
// sudoPassword 未单独配置时默认沿用登录密码，同步更新保持一致
// sudoPassword defaults to login password; keep them in sync
if (server.sudoPasswordEncrypted) {
  server.sudoPasswordEncrypted = encrypted;
}
cm.saveConfig(config);

console.log(`server "${serverName}" passwordEncrypted updated (len ${newPassword.length})`);
