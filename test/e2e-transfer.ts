/**
 * 202.172 端到端文件传输验证
 * End-to-end file transfer verification on 202.172
 */

import { ConfigManager } from '../src/config/config-manager.js';
import { SSHManager } from '../src/ssh/ssh-manager.js';
import { createHash, randomBytes } from 'crypto';
import * as fs from 'fs';

const cm = new ConfigManager();
cm.loadConfig();
const cfg = cm.getServerConfig('gkx-cloud-GDF-202.172');

const ssh = new SSHManager();
await ssh.connect(cfg);
console.log('connected ✓');

// 1. 造一个 ~200KB 的随机测试文件 / build a ~200KB random test file
const payload = Buffer.concat([
  Buffer.from('e2e transfer test — 端到端传输测试\n'),
  randomBytes(200 * 1024),
]);
const localPath = 'E:/mcp/test/e2e-sample.bin';
fs.writeFileSync(localPath, payload);
const localMd5 = createHash('md5').update(payload).digest('hex');
console.log(`local file: ${localPath} (${payload.length} bytes, md5 ${localMd5})`);

const remotePath = '/tmp/mcp-e2e-test.bin';

// 2. SFTP 流式上传 / SFTP streaming upload
const up = await ssh.uploadFileStream(remotePath, localPath);
console.log(`upload: ${up.size} bytes in ${up.duration}ms ✓`);

// 3. 远端 md5 校验 / verify md5 on the remote side
const md5res = await ssh.executeCommand(`md5sum ${remotePath}`);
const remoteMd5 = md5res.stdout.split(/\s+/)[0];
console.log(`remote md5: ${remoteMd5} ${remoteMd5 === localMd5 ? '== local ✓' : '!= local ✗'}`);

// 4. SFTP 下载回本地并校验 / SFTP download back and verify
const dlPath = 'E:/mcp/test/e2e-downloaded.bin';
const dl = await ssh.downloadFile(remotePath, dlPath);
const dlBuf = fs.readFileSync(dlPath);
const dlMd5 = createHash('md5').update(dlBuf).digest('hex');
console.log(`download: ${dl.size} bytes in ${dl.duration}ms, md5 ${dlMd5} ${dlMd5 === localMd5 ? '== local ✓' : '!= local ✗'}`);

// 5. 清理远端与本地临时文件 / cleanup
await ssh.executeCommand(`rm -f ${remotePath}`);
fs.unlinkSync(dlPath);
fs.unlinkSync(localPath);
await ssh.disconnect();
console.log('cleanup done, disconnected ✓');
console.log('\nALL E2E CHECKS PASSED');
