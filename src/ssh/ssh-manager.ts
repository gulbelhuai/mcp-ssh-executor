/**
 * SSH连接管理器
 * SSH Connection Manager
 * 
 * 负责管理SSH连接、执行命令、处理sudo密码输入
 * Responsible for managing SSH connections, executing commands, and handling sudo password input
 */

import { Client, ClientChannel } from 'ssh2';
import { EventEmitter } from 'events';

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

/**
 * SSH连接管理器类
 * SSH Connection Manager Class
 */
export class SSHManager extends EventEmitter {
  private client: Client;
  private connected: boolean = false;
  private config: SSHConfig | null = null;

  constructor() {
    super();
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
      this.emit('error', err);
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
      const timeout = setTimeout(() => {
        reject(new Error('Connection timeout / 连接超时'));
      }, 30000);

      this.client.once('ready', () => {
        clearTimeout(timeout);
        resolve();
      });

      this.client.once('error', (err: Error) => {
        clearTimeout(timeout);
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
}
