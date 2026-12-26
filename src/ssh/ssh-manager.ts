/**
 * SSH连接管理器
 * SSH Connection Manager
 * 
 * 负责管理SSH连接、执行命令、处理sudo密码输入
 * Responsible for managing SSH connections, executing commands, and handling sudo password input
 */

import { Client, ClientChannel, SFTPWrapper } from 'ssh2';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';

export interface SSHConfig {
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKey?: string;
  sudoPassword?: string;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  duration: number;
}

export interface StreamingOutput {
  type: 'stdout' | 'stderr' | 'status';
  data: string;
  timestamp: number;
}

export interface UploadResult {
  success: boolean;
  remotePath: string;
  size: number;
  duration: number;
}

export interface DownloadResult {
  success: boolean;
  remotePath: string;
  localPath: string;
  size: number;
  duration: number;
}

export interface SftpCapability {
  sftpSupported: boolean;
  reason?: string;
}

// 最大文件大小：10MB（仅限制通过 MCP 参数直接传入的 content）
// Maximum file size: 10MB (only limits content passed directly via MCP arguments)
const MAX_FILE_SIZE = 10 * 1024 * 1024;
// 通过本地路径流式上传时的上限（防误用，不针对内容）
// Sanity limit for streaming uploads from local path
const MAX_STREAM_FILE_SIZE = 2 * 1024 * 1024 * 1024;

/**
 * SSH连接管理器类
 * SSH Connection Manager Class
 */
export class SSHManager extends EventEmitter {
  private client: Client;
  private connected: boolean = false;
  private config: SSHConfig | null = null;
  /** 最近一次底层错误（用于 connect 超时时给出真实原因）*/
  /** Last underlying error (to explain the real cause on connect timeout) */
  private lastError: Error | null = null;

  constructor() {
    super();
    // EventEmitter 抛 error 事件但无监听者时不会崩溃（我们始终在 client 上兜底），
    // 但 SSHManager 自身被外部监听 error 时同样安全。
    this.client = new Client();
    this.setupEventHandlers();
  }

  /**
   * 设置事件处理器
   * Setup event handlers
   */
  private setupEventHandlers() {
    this.client.on('ready', () => {
      this.connected = true;
      this.emit('connected');
    });

    this.client.on('error', (err: Error) => {
      // 关键兜底：SSH 握手/认证过程中任何时刻冒出的 error 事件
      // 都必须有 listener，否则 Node 会以 unhandled error 直接崩溃，
      // 拖垮整个 MCP 进程（表现为 Connection closed / Not connected）。
      // Critical: every 'error' event from the SSH client MUST have a
      // listener, otherwise Node crashes the whole MCP process with an
      // unhandled error (seen as "Connection closed" then "Not connected").
      this.lastError = err;
      // 仅在确有外部监听者时才转发 error 事件；
      // EventEmitter 在无人监听时 emit('error') 会直接 throw 崩溃进程。
      // Only re-emit when an external listener exists; emitting 'error'
      // with no listeners makes EventEmitter throw and crash the process.
      if (this.listenerCount('error') > 0) {
        this.emit('error', err);
      }
    });

    this.client.on('close', () => {
      this.connected = false;
      this.emit('disconnected');
    });

    this.client.on('end', () => {
      this.connected = false;
    });
  }

  /**
   * 连接到SSH服务器
   * Connect to SSH server
   */
  async connect(config: SSHConfig): Promise<void> {
    if (this.connected) {
      await this.disconnect();
    }

    this.config = config;

    return new Promise((resolve, reject) => {
      let settled = false;

      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        // 超时往往由底层错误引起（如认证失败重试），带上真实原因
        // Timeouts are usually preceded by an underlying error (e.g. auth);
        // surface the real cause instead of a bare "timeout".
        const cause = this.lastError ? ` (last error: ${this.lastError.message})` : '';
        reject(new Error(`Connection timeout${cause} / 连接超时${cause}`));
      }, 30000);

      this.client.once('ready', () => {
        clearTimeout(timeout);
        if (settled) return;
        settled = true;
        resolve();
      });

      this.client.once('error', (err: Error) => {
        clearTimeout(timeout);
        if (settled) {
          // connect 已结算后仍可能有滞后 error 事件（重试阶段），
          // 此时 promise 已不能用，但 client.on('error') 兜底已防止进程崩溃
          // Late error after settlement (auth retries); the persistent
          // on('error') handler already prevents a process crash.
          return;
        }
        settled = true;
        reject(err);
      });

      this.client.connect({
        host: config.host,
        port: config.port,
        username: config.username,
        password: config.password,
        privateKey: config.privateKey,
        readyTimeout: 30000,
        keepaliveInterval: 10000,
      });
    });
  }

  /**
   * 断开SSH连接
   * Disconnect SSH connection
   */
  async disconnect(): Promise<void> {
    if (this.connected) {
      this.client.end();
      this.connected = false;
    }
  }

  /**
   * 检查是否已连接
   * Check if connected
   */
  isConnected(): boolean {
    return this.connected;
  }

  /**
   * 执行命令（同步模式，等待命令完成）
   * Execute command (synchronous mode, wait for completion)
   */
  async executeCommand(command: string, timeout: number = 60000): Promise<CommandResult> {
    if (!this.connected) {
      throw new Error('SSH not connected / SSH未连接');
    }

    const startTime = Date.now();
    const isSudoCommand = this.isSudoCommand(command);

    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        reject(new Error(`Command timeout after ${timeout}ms / 命令超时 ${timeout}ms`));
      }, timeout);

      // 对于sudo命令，使用pty模式
      // For sudo commands, use pty mode
      const execOptions = isSudoCommand ? { pty: true } : {};

      this.client.exec(command, execOptions, (err: Error | undefined, stream: ClientChannel) => {
        if (err) {
          clearTimeout(timeoutId);
          reject(err);
          return;
        }

        let stdout = '';
        let stderr = '';
        let sudoPasswordSent = false;

        stream.on('data', (data: Buffer) => {
          const output = data.toString();
          stdout += output;

          // 检测sudo密码提示并自动输入
          // Detect sudo password prompt and auto-input
          if (isSudoCommand && !sudoPasswordSent && this.isSudoPasswordPrompt(output)) {
            if (this.config?.sudoPassword) {
              stream.write(this.config.sudoPassword + '\n');
              sudoPasswordSent = true;
              // 从stdout中移除密码提示
              // Remove password prompt from stdout
              stdout = stdout.replace(/\[sudo\].*password.*:/gi, '');
            }
          }
        });

        stream.stderr.on('data', (data: Buffer) => {
          stderr += data.toString();
        });

        stream.on('close', (code: number) => {
          clearTimeout(timeoutId);
          const duration = Date.now() - startTime;
          
          // 清理可能的密码提示残留
          // Clean up possible password prompt residue
          stdout = this.cleanSudoOutput(stdout);
          
          resolve({
            stdout: stdout.trim(),
            stderr: stderr.trim(),
            exitCode: code ?? 0,
            duration,
          });
        });

        stream.on('error', (err: Error) => {
          clearTimeout(timeoutId);
          reject(err);
        });
      });
    });
  }

  /**
   * 异步执行命令，返回流式输出
   * Execute command asynchronously, return streaming output
   * 
   * 用于长时间运行的命令
   * For long-running commands
   */
  executeCommandAsync(
    command: string,
    onOutput: (output: StreamingOutput) => void
  ): Promise<{ stream: ClientChannel; cancel: () => void }> {
    if (!this.connected) {
      throw new Error('SSH not connected / SSH未连接');
    }

    const isSudoCommand = this.isSudoCommand(command);

    return new Promise((resolve, reject) => {
      const execOptions = isSudoCommand ? { pty: true } : {};

      this.client.exec(command, execOptions, (err: Error | undefined, stream: ClientChannel) => {
        if (err) {
          reject(err);
          return;
        }

        let sudoPasswordSent = false;

        stream.on('data', (data: Buffer) => {
          const output = data.toString();

          // 检测sudo密码提示并自动输入
          // Detect sudo password prompt and auto-input
          if (isSudoCommand && !sudoPasswordSent && this.isSudoPasswordPrompt(output)) {
            if (this.config?.sudoPassword) {
              stream.write(this.config.sudoPassword + '\n');
              sudoPasswordSent = true;
              return; // 不输出密码提示 / Don't output password prompt
            }
          }

          const cleanOutput = this.cleanSudoOutput(output);
          if (cleanOutput.trim()) {
            onOutput({
              type: 'stdout',
              data: cleanOutput,
              timestamp: Date.now(),
            });
          }
        });

        stream.stderr.on('data', (data: Buffer) => {
          onOutput({
            type: 'stderr',
            data: data.toString(),
            timestamp: Date.now(),
          });
        });

        stream.on('close', (code: number) => {
          onOutput({
            type: 'status',
            data: `Command exited with code ${code} / 命令退出码 ${code}`,
            timestamp: Date.now(),
          });
        });

        /**
         * 取消命令执行
         * Cancel command execution
         */
        const cancel = () => {
          stream.signal('SIGTERM');
          setTimeout(() => {
            stream.signal('SIGKILL');
          }, 5000);
        };

        resolve({ stream, cancel });
      });
    });
  }

  /**
   * 上传文件到远程服务器
   * Upload file to remote server
   * 
   * @param remotePath 远程路径 / Remote path
   * @param localPath 本地文件路径（可选）/ Local file path (optional)
   * @param content 文件内容，base64编码（可选）/ File content, base64 encoded (optional)
   */
  async uploadFile(
    remotePath: string,
    options: { localPath?: string; content?: string }
  ): Promise<UploadResult> {
    if (!this.connected) {
      throw new Error('SSH not connected / SSH未连接');
    }

    const { localPath, content } = options;

    if (!localPath && !content) {
      throw new Error('Must provide either localPath or content / 必须提供 localPath 或 content');
    }

    const startTime = Date.now();
    let fileBuffer: Buffer;
    let fileSize: number;

    // 获取文件内容
    // Get file content
    if (localPath) {
      // 从本地文件读取
      // Read from local file
      if (!fs.existsSync(localPath)) {
        throw new Error(`Local file not found: ${localPath} / 本地文件不存在: ${localPath}`);
      }

      const stats = fs.statSync(localPath);
      if (stats.size > MAX_FILE_SIZE) {
        throw new Error(
          `File size ${(stats.size / 1024 / 1024).toFixed(2)}MB exceeds maximum ${MAX_FILE_SIZE / 1024 / 1024}MB / ` +
          `文件大小 ${(stats.size / 1024 / 1024).toFixed(2)}MB 超过最大限制 ${MAX_FILE_SIZE / 1024 / 1024}MB`
        );
      }

      fileBuffer = fs.readFileSync(localPath);
      fileSize = stats.size;
    } else {
      // 兼容两种输入：纯文本（首选）与 base64（向后兼容）
      // Accept both plain text (preferred) and base64 (backward compatible)
      fileBuffer = this.isLikelyBase64(content!)
        ? Buffer.from(content!, 'base64')
        : Buffer.from(content!, 'utf-8');
      fileSize = fileBuffer.length;

      if (fileSize > MAX_FILE_SIZE) {
        throw new Error(
          `Content size ${(fileSize / 1024 / 1024).toFixed(2)}MB exceeds maximum ${MAX_FILE_SIZE / 1024 / 1024}MB / ` +
          `内容大小 ${(fileSize / 1024 / 1024).toFixed(2)}MB 超过最大限制 ${MAX_FILE_SIZE / 1024 / 1024}MB`
        );
      }
    }

    return new Promise((resolve, reject) => {
      this.client.sftp((err: Error | undefined, sftp: SFTPWrapper) => {
        if (err) {
          reject(new Error(`Failed to start SFTP session: ${err.message} / 无法启动SFTP会话: ${err.message}`));
          return;
        }

        // 创建远程目录（如果不存在）
        // Create remote directory (if not exists)
        const remoteDir = path.posix.dirname(remotePath);
        
        // 使用mkdir -p命令创建目录，然后上传文件
        // Use mkdir -p command to create directory, then upload file
        this.client.exec(`mkdir -p "${remoteDir}"`, (mkdirErr: Error | undefined) => {
          if (mkdirErr) {
            sftp.end();
            reject(new Error(`Failed to create remote directory: ${mkdirErr.message} / 无法创建远程目录: ${mkdirErr.message}`));
            return;
          }

          const writeStream = sftp.createWriteStream(remotePath);

          writeStream.on('error', (writeErr: Error) => {
            sftp.end();
            reject(new Error(`Failed to write file: ${writeErr.message} / 写入文件失败: ${writeErr.message}`));
          });

          writeStream.on('close', () => {
            sftp.end();
            const duration = Date.now() - startTime;
            resolve({
              success: true,
              remotePath,
              size: fileSize,
              duration,
            });
          });

          writeStream.write(fileBuffer);
          writeStream.end();
        });
      });
    });
  }

  /**
   * 上传文本文件到远程服务器（便捷方法）
   * Upload text file to remote server (convenience method)
   *
   * @param remotePath 远程路径 / Remote path
   * @param textContent 文本内容 / Text content
   */
  async uploadTextFile(remotePath: string, textContent: string): Promise<UploadResult> {
    return this.uploadFile(remotePath, { content: textContent });
  }

  /**

  /**
   * 检测服务器是否支持 SFTP 子系统
   * Check whether the server supports the SFTP subsystem
   *
   * JumpServer 等堡垒机通常禁用 SFTP，需要降级到 exec+base64 方案
   * JumpServer-like bastions usually disable SFTP; fall back to exec+base64
   */
  async checkSftpCapability(): Promise<SftpCapability> {
    if (!this.connected) {
      throw new Error('SSH not connected / SSH未连接');
    }

    return new Promise((resolve) => {
      this.client.sftp((err: Error | undefined, sftp: SFTPWrapper) => {
        if (err) {
          resolve({ sftpSupported: false, reason: err.message });
          return;
        }
        // 能打开会话还不够，做一次真实操作（stat 根目录）确认子系统可用
        // Opening a channel is not enough; do a real operation (stat /) to confirm
        sftp.stat('.', (statErr) => {
          sftp.end();
          if (statErr) {
            resolve({ sftpSupported: false, reason: statErr.message });
          } else {
            resolve({ sftpSupported: true });
          }
        });
      });
    });
  }

  /**
   * 获取 SFTP 会话包装（供分块上传会话复用同一个 SFTP 通道）
   * Get an SFTP session wrapper (reused by chunked upload sessions)
   */
  getSftpChannel(): Promise<SFTPWrapper> {
    if (!this.connected) {
      return Promise.reject(new Error('SSH not connected / SSH未连接'));
    }
    return new Promise((resolve, reject) => {
      this.client.sftp((err: Error | undefined, sftp: SFTPWrapper) => {
        if (err) {
          reject(new Error(`Failed to start SFTP session: ${err.message} / 无法启动SFTP会话: ${err.message}`));
          return;
        }
        resolve(sftp);
      });
    });
  }

  /**
   * 流式上传本地文件到远程服务器（管道传输，不整块载入内存）
   * Stream-upload a local file (pipe, not loaded fully into memory)
   */
  async uploadFileStream(remotePath: string, localPath: string): Promise<UploadResult> {
    if (!this.connected) {
      throw new Error('SSH not connected / SSH未连接');
    }

    if (!fs.existsSync(localPath)) {
      throw new Error(`Local file not found: ${localPath} / 本地文件不存在: ${localPath}`);
    }

    const stats = fs.statSync(localPath);
    if (stats.size > MAX_STREAM_FILE_SIZE) {
      throw new Error(
        `File size ${(stats.size / 1024 / 1024).toFixed(2)}MB exceeds streaming limit ${MAX_STREAM_FILE_SIZE / 1024 / 1024}MB / ` +
        `文件大小 ${(stats.size / 1024 / 1024).toFixed(2)}MB 超过流式上传上限 ${MAX_STREAM_FILE_SIZE / 1024 / 1024}MB`
      );
    }

    const startTime = Date.now();

    return new Promise((resolve, reject) => {
      this.client.sftp((err: Error | undefined, sftp: SFTPWrapper) => {
        if (err) {
          reject(new Error(`Failed to start SFTP session: ${err.message} / 无法启动SFTP会话: ${err.message}`));
          return;
        }

        const remoteDir = path.posix.dirname(remotePath);
        this.client.exec(`mkdir -p "${remoteDir}"`, (mkdirErr: Error | undefined) => {
          if (mkdirErr) {
            sftp.end();
            reject(new Error(`Failed to create remote directory: ${mkdirErr.message} / 无法创建远程目录: ${mkdirErr.message}`));
            return;
          }

          const readStream = fs.createReadStream(localPath);
          const writeStream = sftp.createWriteStream(remotePath);

          writeStream.on('error', (writeErr: Error) => {
            readStream.destroy();
            sftp.end();
            reject(new Error(`Failed to write file: ${writeErr.message} / 写入文件失败: ${writeErr.message}`));
          });

          writeStream.on('close', () => {
            sftp.end();
            resolve({
              success: true,
              remotePath,
              size: stats.size,
              duration: Date.now() - startTime,
            });
          });

          readStream.on('error', (readErr: Error) => {
            writeStream.destroy();
            sftp.end();
            reject(new Error(`Failed to read local file: ${readErr.message} / 读取本地文件失败: ${readErr.message}`));
          });

          readStream.pipe(writeStream);
        });
      });
    });
  }

  /**
   * 下载远程文件到本地路径（SFTP，内容不经过模型上下文）
   * Download remote file to a local path (via SFTP, content never enters model context)
   */
  async downloadFile(remotePath: string, localPath: string): Promise<DownloadResult> {
    if (!this.connected) {
      throw new Error('SSH not connected / SSH未连接');
    }

    const startTime = Date.now();
    const resolvedLocal = path.resolve(localPath);

    // 确保本地目录存在 / Ensure local directory exists
    const localDir = path.dirname(resolvedLocal);
    if (!fs.existsSync(localDir)) {
      fs.mkdirSync(localDir, { recursive: true });
    }

    return new Promise((resolve, reject) => {
      this.client.sftp((err: Error | undefined, sftp: SFTPWrapper) => {
        if (err) {
          reject(new Error(`Failed to start SFTP session: ${err.message} / 无法启动SFTP会话: ${err.message}`));
          return;
        }

        sftp.stat(remotePath, (statErr: Error | undefined, stats) => {
          if (statErr) {
            sftp.end();
            reject(new Error(`Remote file not found: ${remotePath} / 远程文件不存在: ${remotePath}`));
            return;
          }

          const readStream = sftp.createReadStream(remotePath);
          const writeStream = fs.createWriteStream(resolvedLocal);

          writeStream.on('error', (writeErr: Error) => {
            readStream.destroy();
            sftp.end();
            reject(new Error(`Failed to write local file: ${writeErr.message} / 写入本地文件失败: ${writeErr.message}`));
          });

          writeStream.on('close', () => {
            sftp.end();
            resolve({
              success: true,
              remotePath,
              localPath: resolvedLocal,
              size: stats.size,
              duration: Date.now() - startTime,
            });
          });

          readStream.on('error', (readErr: Error) => {
            writeStream.destroy();
            sftp.end();
            reject(new Error(`Failed to read remote file: ${readErr.message} / 读取远程文件失败: ${readErr.message}`));
          });

          readStream.pipe(writeStream);
        });
      });
    });
  }

  /**
   * 兜底方案：通过 exec + base64 传输本地文件（适用于禁用 SFTP 的堡垒机）
   * Fallback: transfer a local file via exec + base64 (for bastions with SFTP disabled)
   *
   * 内容不进入模型上下文，直接从本地文件流到远端 shell
   * Content never enters model context; streams from local file to remote shell
   */
  async uploadFileViaExec(
    remotePath: string,
    localPath: string,
    chunkSize: number = 64 * 1024
  ): Promise<UploadResult> {
    if (!this.connected) {
      throw new Error('SSH not connected / SSH未连接');
    }

    if (!fs.existsSync(localPath)) {
      throw new Error(`Local file not found: ${localPath} / 本地文件不存在: ${localPath}`);
    }

    const stats = fs.statSync(localPath);
    if (stats.size > MAX_STREAM_FILE_SIZE) {
      throw new Error(
        `File size ${(stats.size / 1024 / 1024).toFixed(2)}MB exceeds limit / 文件大小超过上限`
      );
    }

    const startTime = Date.now();
    const remoteDir = path.posix.dirname(remotePath);

    // 先创建远程目录 / Create remote directory first
    await this.executeCommand(`mkdir -p "${remoteDir}"`);
    // 截断远程文件 / Truncate remote file
    await this.executeCommand(`: > "${remotePath}"`);

    const fileBuffer = fs.readFileSync(localPath);
    const total = fileBuffer.length;

    for (let offset = 0; offset < total; offset += chunkSize) {
      const chunk = fileBuffer.subarray(offset, offset + chunkSize);
      const b64 = chunk.toString('base64');
      // 追加解码写入远端 / append+decode into remote file
      const result = await this.executeCommand(
        `printf '%s' '${b64}' | base64 -d >> "${remotePath}"`,
        120000
      );
      if (result.exitCode !== 0) {
        throw new Error(
          `exec fallback failed at offset ${offset}: ${result.stderr || 'unknown error'} / ` +
          `exec兜底传输在偏移 ${offset} 处失败: ${result.stderr || '未知错误'}`
        );
      }
    }

    return {
      success: true,
      remotePath,
      size: total,
      duration: Date.now() - startTime,
    };
  }

  /**
   * 兜底方案：通过 exec + base64 下载远程文件到本地（适用于禁用 SFTP 的堡垒机）
   * Fallback: download remote file via exec + base64 (for bastions with SFTP disabled)
   */
  async downloadFileViaExec(remotePath: string, localPath: string): Promise<DownloadResult> {
    if (!this.connected) {
      throw new Error('SSH not connected / SSH未连接');
    }

    const startTime = Date.now();
    const resolvedLocal = path.resolve(localPath);

    const localDir = path.dirname(resolvedLocal);
    if (!fs.existsSync(localDir)) {
      fs.mkdirSync(localDir, { recursive: true });
    }

    // base64 -w0 避免换行干扰 / avoid line wrapping
    const result = await this.executeCommand(`base64 -w0 "${remotePath}"`, 120000);
    if (result.exitCode !== 0) {
      throw new Error(
        `Failed to read remote file: ${result.stderr || 'unknown error'} / 读取远程文件失败: ${result.stderr || '未知错误'}`
      );
    }

    const buf = Buffer.from(result.stdout.replace(/\s+/g, ''), 'base64');
    fs.writeFileSync(resolvedLocal, buf);

    return {
      success: true,
      remotePath,
      localPath: resolvedLocal,
      size: buf.length,
      duration: Date.now() - startTime,
    };
  }

  /**
   * 检查命令是否是sudo命令
   * Check if command is a sudo command
   */
  private isSudoCommand(command: string): boolean {
    const trimmed = command.trim().toLowerCase();
    return trimmed.startsWith('sudo ') || trimmed === 'sudo';
  }

  /**
   * 检查输出是否包含sudo密码提示
   * Check if output contains sudo password prompt
   */
  private isSudoPasswordPrompt(output: string): boolean {
    const lowerOutput = output.toLowerCase();
    return (
      lowerOutput.includes('[sudo]') ||
      lowerOutput.includes('password for') ||
      lowerOutput.includes('password:') ||
      /sudo.*password/i.test(output)
    );
  }

  /**
   * 清理sudo相关的输出
   * Clean sudo-related output
   */
  private cleanSudoOutput(output: string): string {
    return output
      .replace(/\[sudo\].*password.*:\s*/gi, '')
      .replace(/Password:\s*/gi, '')
      .replace(/\r/g, '');
  }

  /**
   * 启发式判断字符串是否为 base64
   * Heuristic: does this string look like base64?
   */
  private isLikelyBase64(str: string): boolean {
    if (str.length === 0 || str.length % 4 !== 0) return false;
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(str)) return false;
    return true;
  }
}
