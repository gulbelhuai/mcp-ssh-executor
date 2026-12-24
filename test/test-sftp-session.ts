/**
 * SftpSessionManager 冒烟测试（mock SFTP，不依赖真实服务器）
 * Smoke test for SftpSessionManager (mocked SFTP, no real server needed)
 */

import { createHash } from 'crypto';
import { SftpSessionManager } from '../src/sftp/sftp-session-manager.js';

// ---------- mock SFTP ----------
class FakeWriteStream {
  chunks: Buffer[] = [];
  destroyed = false;
  write(buf: Buffer, cb?: (err?: Error | null) => void): boolean {
    if (this.destroyed) {
      cb?.(new Error('stream destroyed'));
      return false;
    }
    this.chunks.push(Buffer.from(buf));
    cb?.(null);
    return true;
  }
  end(cb?: (err?: Error | null) => void): void {
    cb?.(null);
  }
  destroy(): void {
    this.destroyed = true;
  }
  on(_event: string, _listener: (...args: any[]) => void): this {
    return this;
  }
  get content(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

class FakeSftp {
  stream = new FakeWriteStream();
  createWriteStream(_path: string) {
    return this.stream;
  }
  end() {}
}

function makeFakeSshManager() {
  const fakeSftp = new FakeSftp();
  return {
    ssh: {
      isConnected: () => true,
      executeCommand: async (_cmd: string) => ({ stdout: '', stderr: '', exitCode: 0, duration: 1 }),
      getSftpChannel: async () => fakeSftp as any,
    } as any,
    fakeSftp,
  };
}

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean, detail?: string) {
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

async function main() {
  console.log('== SftpSessionManager smoke test ==\n');

  // ---- 场景1: 正常分块上传 + md5 校验 ----
  console.log('[1] normal chunked upload with md5');
  {
    const { ssh, fakeSftp } = makeFakeSshManager();
    const mgr = new SftpSessionManager(() => ssh);

    const payload = Buffer.from('Hello, SFTP chunked upload! '.repeat(2000)); // ~54KB → 2 chunks
    const session = await mgr.beginSession('conn-1', '/tmp/test-upload.bin');
    check('begin returns uploadId', !!session.uploadId);
    check('begin nextOffset=0', session.nextOffset === 0);
    check('chunkSize default 48KB', session.chunkSize === 48 * 1024);

    const md5 = createHash('md5').update(payload).digest('hex');

    for (let offset = 0; offset < payload.length; offset += session.chunkSize) {
      const chunk = payload.subarray(offset, offset + session.chunkSize);
      await mgr.writeChunk(session.uploadId, offset, chunk.toString('base64'));
    }

    const fin = await mgr.finishSession(session.uploadId, md5);
    check('finish success', fin.success);
    check('size matches', fin.size === payload.length, `got ${fin.size}, want ${payload.length}`);
    check('md5 matches', fin.md5Match && fin.md5 === md5);
    check('remote content identical', fakeSftp.stream.content.equals(payload));
  }

  // ---- 场景2: 乱序块被拒绝 ----
  console.log('[2] out-of-order chunk rejected');
  {
    const { ssh } = makeFakeSshManager();
    const mgr = new SftpSessionManager(() => ssh);
    const s = await mgr.beginSession('conn-1', '/tmp/o.bin');
    let rejected = false;
    try {
      await mgr.writeChunk(s.uploadId, 100, Buffer.from('x').toString('base64'));
    } catch {
      rejected = true;
    }
    check('non-zero first offset rejected', rejected);
  }

  // ---- 场景3: 重复上一块幂等 ----
  console.log('[3] duplicate chunk idempotent');
  {
    const { ssh } = makeFakeSshManager();
    const mgr = new SftpSessionManager(() => ssh);
    const s = await mgr.beginSession('conn-1', '/tmp/d.bin');
    const data = Buffer.from('AAAA').toString('base64');
    const ack1 = await mgr.writeChunk(s.uploadId, 0, data);
    const ack2 = await mgr.writeChunk(s.uploadId, 0, data); // duplicate
    check('dup ack nextOffset unchanged', ack2.nextOffset === ack1.nextOffset);
    check('dup ack receivedChunks unchanged', ack2.receivedChunks === 1);
  }

  // ---- 场景4: 非法 base64 被拒绝 ----
  console.log('[4] invalid base64 rejected');
  {
    const { ssh } = makeFakeSshManager();
    const mgr = new SftpSessionManager(() => ssh);
    const s = await mgr.beginSession('conn-1', '/tmp/i.bin');
    let rejected = false;
    try {
      await mgr.writeChunk(s.uploadId, 0, 'not-base64!!!');
    } catch {
      rejected = true;
    }
    check('invalid base64 rejected', rejected);
  }

  // ---- 场景5: 超限块被拒绝 ----
  console.log('[5] oversize chunk rejected');
  {
    const { ssh } = makeFakeSshManager();
    const mgr = new SftpSessionManager(() => ssh);
    const s = await mgr.beginSession('conn-1', '/tmp/big.bin', 1024);
    check('chunkSize honored', s.chunkSize === 1024);
    let rejected = false;
    try {
      await mgr.writeChunk(s.uploadId, 0, Buffer.alloc(2048).toString('base64'));
    } catch {
      rejected = true;
    }
    check('oversize chunk rejected', rejected);
  }

  // ---- 场景6: 路径规范化 ----
  console.log('[6] remote path validation');
  {
    const { ssh } = makeFakeSshManager();
    const mgr = new SftpSessionManager(() => ssh);
    let rejected = false;
    try {
      await mgr.beginSession('conn-1', 'relative/path.bin');
    } catch {
      rejected = true;
    }
    check('relative path rejected', rejected);
  }

  // ---- 场景7: 未知连接被拒绝 ----
  console.log('[7] unknown connection rejected');
  {
    const mgr = new SftpSessionManager(() => undefined);
    let rejected = false;
    try {
      await mgr.beginSession('nope', '/tmp/x.bin');
    } catch {
      rejected = true;
    }
    check('unknown connection rejected', rejected);
  }

  // ---- 场景8: finish 后再写被拒绝 ----
  console.log('[8] write after finish rejected');
  {
    const { ssh } = makeFakeSshManager();
    const mgr = new SftpSessionManager(() => ssh);
    const s = await mgr.beginSession('conn-1', '/tmp/f.bin');
    await mgr.finishSession(s.uploadId);
    let rejected = false;
    try {
      await mgr.writeChunk(s.uploadId, 0, Buffer.from('a').toString('base64'));
    } catch {
      rejected = true;
    }
    check('write after finish rejected', rejected);
  }

  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('Test crashed:', e);
  process.exit(1);
});
