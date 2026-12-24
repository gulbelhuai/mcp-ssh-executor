/**
 * SFTP 会话式分块上传管理器
 * SFTP Session-based Chunked Upload Manager
 *
 * 解决的问题：模型通过 MCP 参数传大文件时会被迫 base64 + 手工分批，
 * 容易截断、顺序错乱、无法校验。
 * Problem solved: models pushing large files through MCP arguments
 * are forced into base64 + manual chunking, which is fragile.
 *
 * 设计：服务器端保持 SFTP 写流打开，模型按 offset 顺序发送小块，
 * finish 时校验 md5。块数据仍然是 base64（MCP 只能传 JSON 字符串），
 * 但由本管理器保证顺序、去重和完整性，模型不再自己拼文件。
 * Design: server keeps an SFTP write stream open; the model sends small
 * chunks in order; md5 verified at finish. Chunks are still base64
 * (MCP only carries JSON strings) but ordering, dedup and integrity
 * are enforced here so the model never assembles files by hand.
 */

import { createHash, randomUUID } from 'crypto';
import type { Hash } from 'crypto';
import type { SFTPWrapper } from 'ssh2';
import type { SSHManager } from '../ssh/ssh-manager.js';

/** 默认块大小：48KB 原始数据 → base64 后约 64KB,远小于 MCP 参数安全线 */
/** Default chunk size: 48KB raw → ~64KB base64, well under MCP argument limits */
export const DEFAULT_CHUNK_SIZE = 48 * 1024;
/** 会话超时：超过此时间无任何 chunk 活动则自动清理 */
/** Session timeout: auto-cleanup after inactivity */
const SESSION_TIMEOUT_MS = 10 * 60 * 1000;
/** 最大并发会话数 */
/** Max concurrent sessions */
const MAX_SESSIONS = 8;

export interface UploadSessionInfo {
  uploadId: string;
  connectionId: string;
  remotePath: string;
  chunkSize: number;
  receivedChunks: number;
  receivedBytes: number;
  nextOffset: number;        // 期望的下一块偏移 / expected offset of next chunk
  createdAt: number;
  lastActivityAt: number;
}

interface UploadSession {
  uploadId: string;
  connectionId: string;
  remotePath: string;
  chunkSize: number;
  sftp: SFTPWrapper;
  writeStream: import('ssh2').WriteStream;
  nextOffset: number;
  receivedChunks: number;
  receivedBytes: number;
  md5: Hash;
  createdAt: number;
  lastActivityAt: number;
  closed: boolean;
  writeQueue: Promise<void>;
  lastChunkSize?: number;
}

export interface ChunkAck {
  uploadId: string;
  offset: number;
  size: number;
  receivedChunks: number;
  receivedBytes: number;
  nextOffset: number;
}

export interface FinishResult {
  success: boolean;
  remotePath: string;
  size: number;
  duration: number;
  md5: string;
  md5Match: boolean;
}

export class SftpSessionManager {
  private sessions: Map<string, UploadSession> = new Map();
  private gcTimer: NodeJS.Timeout | null = null;

  constructor(private sshManagerGetter: (connectionId: string) => SSHManager | undefined) {
    // 定期清理过期会话 / Periodically reap expired sessions
    this.gcTimer = setInterval(() => this.reapExpired(), 60 * 1000);
    this.gcTimer.unref?.();
  }

  /**
   * 开始一个分块上传会话
   * Begin a chunked upload session
   */
  async beginSession(connectionId: string, remotePath: string, chunkSize?: number): Promise<UploadSessionInfo> {
    if (this.sessions.size >= MAX_SESSIONS) {
      throw new Error(
        `Too many concurrent upload sessions (max ${MAX_SESSIONS}), finish or cancel existing ones / ` +
        `并发上传会话过多（上限 ${MAX_SESSIONS}），请先完成或取消现有会话`
      );
    }

    const size = chunkSize && chunkSize > 0 ? Math.min(chunkSize, DEFAULT_CHUNK_SIZE * 4) : DEFAULT_CHUNK_SIZE;
    const normalizedPath = this.normalizeRemotePath(remotePath);

    // 远程目录创建交给调用方之前已连接的 ssh manager / mkdir -p via ssh exec
    const ssh = this.requireSsh(connectionId);
    const remoteDir = normalizedPath.replace(/\/[^/]*$/, '') || '/';
    const mkdirResult = await ssh.executeCommand(`mkdir -p "${remoteDir}"`);
    if (mkdirResult.exitCode !== 0) {
      throw new Error(`Failed to create remote directory / 创建远程目录失败: ${mkdirResult.stderr}`);
    }

    const sftp = await ssh.getSftpChannel();
    const writeStream = sftp.createWriteStream(normalizedPath, { flags: 'w' });

    const session: UploadSession = {
      uploadId: randomUUID(),
      connectionId,
      remotePath: normalizedPath,
      chunkSize: size,
      sftp,
      writeStream,
      nextOffset: 0,
      receivedChunks: 0,
      receivedBytes: 0,
      md5: createHash('md5'),
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      closed: false,
      writeQueue: Promise.resolve(),
    };

    writeStream.on('error', () => {
      session.closed = true;
      this.sessions.delete(session.uploadId);
    });

    this.sessions.set(session.uploadId, session);

    return this.toInfo(session);
  }

  /**
   * 写入一个 base64 块（严格按 offset 顺序,自动去重已写块）
   * Write one base64 chunk (strict offset order, duplicates deduped)
   */
  async writeChunk(uploadId: string, offset: number, base64Data: string): Promise<ChunkAck> {
    const session = this.requireSession(uploadId);
    session.lastActivityAt = Date.now();

    if (session.closed) {
      throw new Error(`Upload session ${uploadId} already finished/cancelled / 会话已结束或取消`);
    }

    const expected = session.nextOffset;

    if (session.lastChunkSize !== undefined && offset === expected - session.lastChunkSize && session.receivedChunks > 0) {
      // 重复发送上一块（模型重试常见）→ 幂等返回 / duplicate of last chunk → idempotent ack
      return this.toAck(session, offset);
    }

    if (offset !== expected) {
      throw new Error(
        `Chunk out of order: expected offset ${expected}, got ${offset}. ` +
        `Resend from offset ${expected} / 块顺序错误：期望偏移 ${expected}，收到 ${offset}，请从偏移 ${expected} 重发`
      );
    }

    // 宽松校验 base64 / lenient base64 validation
    const clean = base64Data.replace(/\s+/g, '');
    if (clean.length === 0 || clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) {
      throw new Error('Invalid base64 chunk data / 无效的 base64 块数据');
    }

    const buf = Buffer.from(clean, 'base64');
    if (buf.length > session.chunkSize) {
      throw new Error(
        `Chunk size ${buf.length}B exceeds session limit ${session.chunkSize}B / ` +
        `块大小 ${buf.length}B 超过会话限制 ${session.chunkSize}B`
      );
    }

    // 串行化写入，避免乱序 / serialize writes to preserve order
    session.writeQueue = session.writeQueue.then(
      () =>
        new Promise<void>((resolve, reject) => {
          session.md5.update(buf);
          session.writeStream.write(buf, (err?: Error | null) => {
            if (err) {
              reject(new Error(`SFTP write failed / SFTP 写入失败: ${err.message}`));
              return;
            }
            session.nextOffset += buf.length;
            session.receivedChunks += 1;
            session.receivedBytes += buf.length;
            session.lastChunkSize = buf.length;
            resolve();
          });
        })
    );

    await session.writeQueue;
    return this.toAck(session, offset);
  }

  /**
   * 结束会话并校验 md5（可选,提供 expectedMd5 时才比对）
   * Finish session and verify md5 (compared only when expectedMd5 provided)
   */
  async finishSession(uploadId: string, expectedMd5?: string): Promise<FinishResult> {
    const session = this.requireSession(uploadId);

    const startedAt = session.createdAt;
    const size = session.receivedBytes;
    const digest = session.md5.digest('hex');

    await new Promise<void>((resolve, reject) => {
      session.writeStream.end((err?: Error | null) => {
        if (err) {
          reject(new Error(`Failed to close SFTP stream / 关闭SFTP流失败: ${err.message}`));
          return;
        }
        resolve();
      });
    });
    session.sftp.end();

    this.sessions.delete(uploadId);
    session.closed = true;

    const md5Match = expectedMd5 ? expectedMd5.toLowerCase() === digest : true;

    return {
      success: true,
      remotePath: session.remotePath,
      size,
      duration: Date.now() - startedAt,
      md5: digest,
      md5Match,
    };
  }

  /**
   * 取消会话（丢弃已写数据——文件会被截断为已写入部分）
   * Cancel session (partial file remains truncated at written bytes)
   */
  async cancelSession(uploadId: string): Promise<{ cancelled: boolean; bytesWritten: number }> {
    const session = this.sessions.get(uploadId);
    if (!session) {
      return { cancelled: false, bytesWritten: 0 };
    }

    const bytesWritten = session.receivedBytes;
    session.closed = true;
    try {
      session.writeStream.destroy();
      session.sftp.end();
    } catch {
      // 忽略清理错误 / ignore cleanup errors
    }
    this.sessions.delete(uploadId);
    return { cancelled: true, bytesWritten };
  }

  /** 列出活跃会话 / list active sessions */
  listSessions(): UploadSessionInfo[] {
    this.reapExpired();
    return Array.from(this.sessions.values()).map((s) => this.toInfo(s));
  }

  /** 丢弃指定连接的全部会话（断开连接时调用）/ drop all sessions of a connection */
  async dropConnectionSessions(connectionId: string): Promise<void> {
    for (const [id, session] of this.sessions) {
      if (session.connectionId === connectionId) {
        await this.cancelSession(id);
      }
    }
  }

  destroy() {
    if (this.gcTimer) {
      clearInterval(this.gcTimer);
      this.gcTimer = null;
    }
    for (const id of Array.from(this.sessions.keys())) {
      this.cancelSession(id);
    }
  }

  // ---------- private ----------

  private requireSsh(connectionId: string): SSHManager {
    const ssh = this.sshManagerGetter(connectionId);
    if (!ssh) {
      throw new Error(`Connection "${connectionId}" not found / 连接 "${connectionId}" 未找到`);
    }
    if (!ssh.isConnected()) {
      throw new Error(`Connection "${connectionId}" is not active / 连接 "${connectionId}" 未激活`);
    }
    return ssh;
  }

  private requireSession(uploadId: string): UploadSession {
    const session = this.sessions.get(uploadId);
    if (!session) {
      throw new Error(
        `Upload session "${uploadId}" not found or expired / 上传会话 "${uploadId}" 不存在或已过期`
      );
    }
    return session;
  }

  private toInfo(session: UploadSession): UploadSessionInfo {
    return {
      uploadId: session.uploadId,
      connectionId: session.connectionId,
      remotePath: session.remotePath,
      chunkSize: session.chunkSize,
      receivedChunks: session.receivedChunks,
      receivedBytes: session.receivedBytes,
      nextOffset: session.nextOffset,
      createdAt: session.createdAt,
      lastActivityAt: session.lastActivityAt,
    };
  }

  private toAck(session: UploadSession, offset: number): ChunkAck {
    return {
      uploadId: session.uploadId,
      offset,
      size: session.lastChunkSize ?? 0,
      receivedChunks: session.receivedChunks,
      receivedBytes: session.receivedBytes,
      nextOffset: session.nextOffset,
    };
  }

  private normalizeRemotePath(p: string): string {
    if (!p.startsWith('/')) {
      throw new Error(`remotePath must be absolute (starts with /): ${p} / remotePath 必须是绝对路径`);
    }
    return p.replace(/\/+/g, '/');
  }

  private reapExpired() {
    const now = Date.now();
    for (const [id, session] of this.sessions) {
      if (now - session.lastActivityAt > SESSION_TIMEOUT_MS) {
        session.closed = true;
        try {
          session.writeStream.destroy();
          session.sftp.end();
        } catch {
          // ignore
        }
        this.sessions.delete(id);
      }
    }
  }
}
