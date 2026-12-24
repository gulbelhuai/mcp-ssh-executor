#!/usr/bin/env node

/**
 * MCP SSH Executor Server
 * MCP SSH 执行器服务器
 * 
 * 提供SSH连接和命令执行功能的MCP服务器
 * MCP server providing SSH connection and command execution capabilities
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ToolSchema,
} from '@modelcontextprotocol/sdk/types.js';
// MCP SDK types

import { SSHManager } from './ssh/ssh-manager.js';
import { TaskManager } from './task/task-manager.js';
import { ConfigManager } from './config/config-manager.js';
import { SftpSessionManager } from './sftp/sftp-session-manager.js';
import { encryptPassword, generateMasterKey } from './crypto/password-crypto.js';

// 全局管理器实例 / Global manager instances
const sshManagers: Map<string, SSHManager> = new Map();
const taskManager = new TaskManager();
const configManager = new ConfigManager();
// 会话式分块上传管理器 / Session-based chunked upload manager
const sftpSessionManager = new SftpSessionManager((connectionId: string) => {
  const m = sshManagers.get(connectionId);
  return m && m.isConnected() ? m : undefined;
});

// JumpServer 等堡垒机禁用 SFTP 时，SFTP 请求会被资产选择菜单拦截，
// 返回的错误文案形如 "please select one of the assets ..."。
// When bastions (JumpServer etc.) disable SFTP, the request is answered
// with an interactive asset-selection menu instead of an SFTP channel.
const BASTION_SFTP_ERROR_PATTERNS: RegExp[] = [
  /please select one of the assets/i,
  /Direct\/Gateway/i,
  /选择资产/i,
];

// 定义工具 / Define tools
const tools = [
  {
    name: 'ssh_connect',
    description: 'Connect to SSH server using preset configuration. / 连接到SSH服务器，使用配置文件中预设的服务器配置。',
    inputSchema: {
      type: 'object' as const,
      properties: {
        serverName: {
          type: 'string',
          description: 'Server name (defined in config file) / 服务器名称（在配置文件中定义）',
        },
        connectionId: {
          type: 'string',
          description: 'Connection ID to identify this connection (optional, defaults to server name) / 连接ID，用于标识此连接（可选，默认使用服务器名称）',
        },
      },
      required: ['serverName'],
    },
  },
  {
    name: 'ssh_disconnect',
    description: 'Disconnect SSH connection. / 断开SSH连接。',
    inputSchema: {
      type: 'object' as const,
      properties: {
        connectionId: {
          type: 'string',
          description: 'Connection ID / 连接ID',
        },
      },
      required: ['connectionId'],
    },
  },
  {
    name: 'ssh_execute',
    description: 'Execute SSH command (synchronous mode, wait for completion). IMPORTANT: This tool FULLY SUPPORTS sudo commands - it automatically detects sudo password prompts and inputs the configured sudoPassword. You can directly execute "sudo xxx" commands without manual intervention. / 执行SSH命令（同步模式，等待命令完成）。重要：此工具完全支持sudo命令 - 会自动检测sudo密码提示并输入配置的sudoPassword，可直接执行sudo命令，无需手动干预。',
    inputSchema: {
      type: 'object' as const,
      properties: {
        connectionId: {
          type: 'string',
          description: 'Connection ID / 连接ID',
        },
        command: {
          type: 'string',
          description: 'Command to execute / 要执行的命令',
        },
        timeout: {
          type: 'number',
          description: 'Command timeout in milliseconds, default 60000 / 命令超时时间（毫秒），默认60000',
        },
      },
      required: ['connectionId', 'command'],
    },
  },
  {
    name: 'ssh_execute_async',
    description: 'Execute SSH command asynchronously. Returns task ID for status/result queries. For long-running commands. SUPPORTS sudo commands with auto password input. / 异步执行SSH命令。返回任务ID，可用于后续查询状态和结果。适用于长时间运行的命令。支持sudo命令自动输入密码。',
    inputSchema: {
      type: 'object' as const,
      properties: {
        connectionId: {
          type: 'string',
          description: 'Connection ID / 连接ID',
        },
        command: {
          type: 'string',
          description: 'Command to execute / 要执行的命令',
        },
      },
      required: ['connectionId', 'command'],
    },
  },
  {
    name: 'ssh_task_status',
    description: 'Get async task status. / 获取异步任务的状态。',
    inputSchema: {
      type: 'object' as const,
      properties: {
        taskId: {
          type: 'string',
          description: 'Task ID / 任务ID',
        },
      },
      required: ['taskId'],
    },
  },
  {
    name: 'ssh_task_output',
    description: 'Get async task output. / 获取异步任务的输出。',
    inputSchema: {
      type: 'object' as const,
      properties: {
        taskId: {
          type: 'string',
          description: 'Task ID / 任务ID',
        },
        outputType: {
          type: 'string',
          enum: ['stdout', 'stderr', 'all'],
          description: 'Output type: stdout, stderr or all (default all) / 输出类型：stdout、stderr 或 all（默认all）',
        },
        startIndex: {
          type: 'number',
          description: 'Start index for pagination / 起始索引（用于分页获取输出）',
        },
        limit: {
          type: 'number',
          description: 'Limit count / 获取数量限制',
        },
      },
      required: ['taskId'],
    },
  },
  {
    name: 'ssh_task_cancel',
    description: 'Cancel running async task. / 取消正在运行的异步任务。',
    inputSchema: {
      type: 'object' as const,
      properties: {
        taskId: {
          type: 'string',
          description: 'Task ID / 任务ID',
        },
      },
      required: ['taskId'],
    },
  },
  {
    name: 'ssh_list_tasks',
    description: 'List all tasks. / 列出所有任务。',
    inputSchema: {
      type: 'object' as const,
      properties: {
        status: {
          type: 'string',
          enum: ['pending', 'running', 'completed', 'failed', 'cancelled'],
          description: 'Filter by status (optional) / 按状态筛选（可选）',
        },
      },
    },
  },
  {
    name: 'ssh_list_connections',
    description: 'List all current SSH connections. / 列出当前所有SSH连接。',
    inputSchema: {
      type: 'object' as const,
      properties: {},
    },
  },
  {
    name: 'ssh_list_servers',
    description: 'List all servers in configuration file. / 列出配置文件中的所有服务器。',
    inputSchema: {
      type: 'object' as const,
      properties: {},
    },
  },
  {
    name: 'ssh_encrypt_password',
    description: 'Encrypt password for adding to config file. / 加密密码，用于添加到配置文件。',
    inputSchema: {
      type: 'object' as const,
      properties: {
        password: {
          type: 'string',
          description: 'Password to encrypt / 要加密的密码',
        },
        masterKey: {
          type: 'string',
          description: 'Master key (optional, uses env var if not provided) / 主密钥（可选，如果不提供则使用环境变量中的密钥）',
        },
      },
      required: ['password'],
    },
  },
  {
    name: 'ssh_generate_master_key',
    description: 'Generate new master key. / 生成新的主密钥。',
    inputSchema: {
      type: 'object' as const,
      properties: {},
    },
  },
  {
    name: 'ssh_upload_file',
    description: 'Upload file to remote server via SFTP. PREFERRED: pass localPath to stream a local file directly (binary-safe, no base64, content never enters context). Also accepts plain-text content for small text files. For SFTP-disabled bastions (e.g. JumpServer), set useExecFallback=true to transfer via exec+base64 automatically. / 通过SFTP上传文件到远程服务器。首选 localPath：本地文件流式直传（二进制安全、无需 base64、内容不经过上下文）。小文本文件可直接传 content。对禁用 SFTP 的堡垒机（如 JumpServer），设 useExecFallback=true 自动走 exec+base64 传输。',
    inputSchema: {
      type: 'object' as const,
      properties: {
        connectionId: {
          type: 'string',
          description: 'Connection ID / 连接ID',
        },
        remotePath: {
          type: 'string',
          description: 'Remote file path (e.g. /home/user/docker-compose.yml) / 远程文件路径（如 /home/user/docker-compose.yml）',
        },
        localPath: {
          type: 'string',
          description: 'Local file path to upload (STRONGLY PREFERRED, streams directly, binary-safe; use this OR content) / 要上传的本地文件路径（强烈推荐，流式直传、二进制安全；与content二选一）',
        },
        content: {
          type: 'string',
          description: 'File content as plain text (use this OR localPath). For small text files like docker-compose.yml, Dockerfile, shell scripts. / 文件内容，纯文本格式（与localPath二选一）。适用于小文本文件如 docker-compose.yml、Dockerfile、shell 脚本。',
        },
        useExecFallback: {
          type: 'boolean',
          description: 'Transfer via exec+base64 instead of SFTP (for bastions/JumpServer with SFTP disabled). Only works with localPath. / 走 exec+base64 传输而非 SFTP（用于禁用SFTP的堡垒机/JumpServer）。仅支持 localPath 方式。',
        },
      },
      required: ['connectionId', 'remotePath'],
    },
  },
  {
    name: 'ssh_download_file',
    description: 'Download remote file to a local path via SFTP (binary-safe). Content never enters model context - only metadata (size, path, duration) is returned. Use useExecFallback=true for SFTP-disabled bastions. / 通过SFTP下载远程文件到本地路径（二进制安全）。内容不经过模型上下文——只返回元数据（大小、路径、耗时）。对禁用SFTP的堡垒机设 useExecFallback=true。',
    inputSchema: {
      type: 'object' as const,
      properties: {
        connectionId: {
          type: 'string',
          description: 'Connection ID / 连接ID',
        },
        remotePath: {
          type: 'string',
          description: 'Remote file path to download / 要下载的远程文件路径',
        },
        localPath: {
          type: 'string',
          description: 'Local destination path (e.g. E:/tmp/logs.tar.gz) / 本地目标路径（如 E:/tmp/logs.tar.gz）',
        },
        useExecFallback: {
          type: 'boolean',
          description: 'Use exec+base64 instead of SFTP (for bastions with SFTP disabled) / 走 exec+base64 而非 SFTP（用于禁用SFTP的堡垒机）',
        },
      },
      required: ['connectionId', 'remotePath', 'localPath'],
    },
  },
  {
    name: 'ssh_sftp_check',
    description: 'Check whether the SSH server supports the SFTP subsystem. Call once per connection before uploading/downloading to decide whether to use SFTP or exec fallback (common on JumpServer bastions). / 检测SSH服务器是否支持SFTP子系统。建议连接后、上传/下载前调用一次，以决定走SFTP还是exec兜底（JumpServer类堡垒机常见不支持）。',
    inputSchema: {
      type: 'object' as const,
      properties: {
        connectionId: {
          type: 'string',
          description: 'Connection ID / 连接ID',
        },
      },
      required: ['connectionId'],
    },
  },
  {
    name: 'ssh_upload_begin',
    description: 'Begin a chunked upload session for large files (server keeps SFTP stream open). Returns uploadId and chunkSize. Then call ssh_upload_chunk repeatedly with base64 data, finally ssh_upload_finish with optional md5. Use this when a file is too large or unreliable to send in one call. / 开始分块上传会话（服务器端保持SFTP写流打开）。返回 uploadId 和 chunkSize。之后反复调用 ssh_upload_chunk 传 base64 数据块，最后调用 ssh_upload_finish（可带 md5 校验）。适用于文件较大或单次传输不可靠的场景。',
    inputSchema: {
      type: 'object' as const,
      properties: {
        connectionId: {
          type: 'string',
          description: 'Connection ID / 连接ID',
        },
        remotePath: {
          type: 'string',
          description: 'Remote file path (absolute) / 远程文件路径（绝对路径）',
        },
        chunkSize: {
          type: 'number',
          description: 'Chunk size in bytes for raw data, default 48KB, max 192KB / 每块原始数据字节数，默认48KB，最大192KB',
        },
      },
      required: ['connectionId', 'remotePath'],
    },
  },
  {
    name: 'ssh_upload_chunk',
    description: 'Write one base64 chunk to an upload session. Chunks MUST be sent in offset order (use nextOffset from the ack); duplicate chunks are idempotent. / 向上传会话写入一个base64块。必须按 offset 顺序发送（参考 ack 中的 nextOffset）；重复块幂等处理。',
    inputSchema: {
      type: 'object' as const,
      properties: {
        uploadId: {
          type: 'string',
          description: 'Upload session ID from ssh_upload_begin / ssh_upload_begin 返回的会话ID',
        },
        offset: {
          type: 'number',
          description: 'Byte offset of this chunk in the file / 该块在文件中的字节偏移',
        },
        data: {
          type: 'string',
          description: 'Base64-encoded raw chunk data / base64 编码的原始块数据',
        },
      },
      required: ['uploadId', 'offset', 'data'],
    },
  },
  {
    name: 'ssh_upload_finish',
    description: 'Finish an upload session, close the SFTP stream, return final size + md5. Pass expectedMd5 to verify integrity (md5Match=false means corrupted, restart the session). / 结束上传会话并关闭SFTP流，返回最终大小与md5。传入 expectedMd5 可校验完整性（md5Match=false 表示损坏，需重新上传）。',
    inputSchema: {
      type: 'object' as const,
      properties: {
        uploadId: {
          type: 'string',
          description: 'Upload session ID / 上传会话ID',
        },
        expectedMd5: {
          type: 'string',
          description: 'Optional md5 hex of the complete file to verify / 可选：完整文件的 md5 hex 用于校验',
        },
      },
      required: ['uploadId'],
    },
  },
];

// 创建MCP服务器 / Create MCP server
const server = new Server(
  {
    name: 'mcp-ssh-executor',
    version: '1.3.0',
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

// 处理工具列表请求 / Handle tool list request
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return { tools };
});

// 处理工具调用请求 / Handle tool call request
server.setRequestHandler(CallToolRequestSchema, async (request: { params: { name: string; arguments?: Record<string, unknown> } }) => {
  const { name, arguments: args = {} } = request.params;

  try {
    switch (name) {
      case 'ssh_connect': {
        const { serverName, connectionId } = args as {
          serverName: string;
          connectionId?: string;
        };
        const connId = connectionId || serverName;

        const sshConfig = configManager.getServerConfig(serverName);
        const sshManager = new SSHManager();
        await sshManager.connect(sshConfig);
        sshManagers.set(connId, sshManager);

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                connectionId: connId,
                host: sshConfig.host,
                username: sshConfig.username,
                message: `Successfully connected to ${serverName} / 成功连接到 ${serverName}`,
              }),
            },
          ],
        };
      }

      case 'ssh_disconnect': {
        const { connectionId } = args as { connectionId: string };
        const sshManager = sshManagers.get(connectionId);

        if (!sshManager) {
          throw new Error(`Connection "${connectionId}" not found / 连接 "${connectionId}" 未找到`);
        }

        // 清理该连接的未完成上传会话 / drop unfinished upload sessions of this connection
        await sftpSessionManager.dropConnectionSessions(connectionId);

        await sshManager.disconnect();
        sshManagers.delete(connectionId);

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                message: `Disconnected from ${connectionId} / 已断开 ${connectionId}`,
              }),
            },
          ],
        };
      }

      case 'ssh_execute': {
        const { connectionId, command, timeout } = args as {
          connectionId: string;
          command: string;
          timeout?: number;
        };
        const sshManager = sshManagers.get(connectionId);

        if (!sshManager) {
          throw new Error(`Connection "${connectionId}" not found / 连接 "${connectionId}" 未找到`);
        }

        if (!sshManager.isConnected()) {
          throw new Error(`Connection "${connectionId}" is not active / 连接 "${connectionId}" 未激活`);
        }

        const result = await sshManager.executeCommand(command, timeout || 60000);

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: result.exitCode === 0,
                exitCode: result.exitCode,
                stdout: result.stdout,
                stderr: result.stderr,
                duration: result.duration,
              }),
            },
          ],
        };
      }

      case 'ssh_execute_async': {
        const { connectionId, command } = args as {
          connectionId: string;
          command: string;
        };
        const sshManager = sshManagers.get(connectionId);

        if (!sshManager) {
          throw new Error(`Connection "${connectionId}" not found / 连接 "${connectionId}" 未找到`);
        }

        if (!sshManager.isConnected()) {
          throw new Error(`Connection "${connectionId}" is not active / 连接 "${connectionId}" 未激活`);
        }

        const task = taskManager.createTask(command);

        // 异步执行任务（不等待完成）
        // Execute task asynchronously (don't wait for completion)
        taskManager.executeTask(task.id, sshManager).catch((err) => {
          console.error(`Task ${task.id} failed / 任务 ${task.id} 失败:`, err);
        });

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                taskId: task.id,
                command: task.command,
                status: task.status,
                message: 'Task started, use ssh_task_status to check progress / 任务已启动，使用 ssh_task_status 检查进度',
              }),
            },
          ],
        };
      }

      case 'ssh_task_status': {
        const { taskId } = args as { taskId: string };
        const summary = taskManager.getTaskSummary(taskId);

        if (!summary) {
          throw new Error(`Task "${taskId}" not found / 任务 "${taskId}" 未找到`);
        }

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(summary),
            },
          ],
        };
      }

      case 'ssh_task_output': {
        const { taskId, outputType, startIndex, limit } = args as {
          taskId: string;
          outputType?: 'stdout' | 'stderr' | 'all';
          startIndex?: number;
          limit?: number;
        };

        const task = taskManager.getTask(taskId);
        if (!task) {
          throw new Error(`Task "${taskId}" not found / 任务 "${taskId}" 未找到`);
        }

        let output: string;
        const type = outputType || 'all';

        if (type === 'stdout') {
          output = taskManager.getTaskStdout(taskId);
        } else if (type === 'stderr') {
          output = taskManager.getTaskStderr(taskId);
        } else {
          const outputs = taskManager.getTaskOutputs(taskId, startIndex || 0, limit || 100);
          output = outputs.map((o) => `[${o.type}] ${o.data}`).join('');
        }

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                taskId,
                status: task.status,
                outputType: type,
                output,
              }),
            },
          ],
        };
      }

      case 'ssh_task_cancel': {
        const { taskId } = args as { taskId: string };
        const success = taskManager.cancelTask(taskId);

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success,
                message: success
                  ? `Task ${taskId} cancelled / 任务 ${taskId} 已取消`
                  : `Failed to cancel task ${taskId} / 取消任务 ${taskId} 失败`,
              }),
            },
          ],
        };
      }

      case 'ssh_list_tasks': {
        const { status } = args as { status?: string };
        const tasks = taskManager.listTasks(status as any);

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                count: tasks.length,
                tasks,
              }),
            },
          ],
        };
      }

      case 'ssh_list_connections': {
        const connections = Array.from(sshManagers.entries()).map(([id, manager]) => ({
          connectionId: id,
          connected: manager.isConnected(),
        }));

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                count: connections.length,
                connections,
              }),
            },
          ],
        };
      }

      case 'ssh_list_servers': {
        const servers = configManager.listServers();

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                count: servers.length,
                servers,
              }),
            },
          ],
        };
      }

      case 'ssh_encrypt_password': {
        const { password, masterKey } = args as {
          password: string;
          masterKey?: string;
        };
        const key = masterKey || configManager.getMasterKey();
        const encrypted = encryptPassword(password, key);

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                encryptedPassword: encrypted,
                note: 'Add this to your servers.json as "passwordEncrypted" or "sudoPasswordEncrypted" / 将此值添加到 servers.json 作为 "passwordEncrypted" 或 "sudoPasswordEncrypted"',
              }),
            },
          ],
        };
      }

      case 'ssh_generate_master_key': {
        const key = generateMasterKey();

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                masterKey: key,
                note: 'Save this key securely and set it as MCP_SSH_MASTER_KEY environment variable / 安全保存此密钥并设置为 MCP_SSH_MASTER_KEY 环境变量',
              }),
            },
          ],
        };
      }

      case 'ssh_upload_file': {
        const { connectionId, remotePath, localPath, content, useExecFallback } = args as {
          connectionId: string;
          remotePath: string;
          localPath?: string;
          content?: string;
          useExecFallback?: boolean;
        };

        const sshManager = sshManagers.get(connectionId);

        if (!sshManager) {
          throw new Error(`Connection "${connectionId}" not found / 连接 "${connectionId}" 未找到`);
        }

        if (!sshManager.isConnected()) {
          throw new Error(`Connection "${connectionId}" is not active / 连接 "${connectionId}" 未激活`);
        }

        if (!localPath && !content) {
          throw new Error('Must provide either localPath or content / 必须提供 localPath 或 content');
        }

        let result;
        if (useExecFallback && localPath) {
          // 堡垒机兜底：exec+base64 流式传输 / bastion fallback via exec+base64
          result = await sshManager.uploadFileViaExec(remotePath, localPath);
        } else if (content) {
          // 直接上传文本内容 / Upload text content directly
          result = await sshManager.uploadTextFile(remotePath, content);
        } else if (localPath) {
          // 从本地路径流式上传（管道，二进制安全）
          // Stream-upload from local path (piped, binary-safe)
          result = await sshManager.uploadFileStream(remotePath, localPath).catch(async (err: Error) => {
            // JumpServer 等堡垒机会用资产菜单文案让 SFTP 写入失败。
            // Bastions like JumpServer fail the SFTP write with an asset-menu message.
            if (BASTION_SFTP_ERROR_PATTERNS.some((p) => p.test(err.message))) {
              return sshManager.uploadFileViaExec(remotePath, localPath!);
            }
            throw err;
          });
        } else {
          throw new Error('useExecFallback requires localPath / useExecFallback 需要 localPath');
        }

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                remotePath: result.remotePath,
                size: result.size,
                sizeFormatted: result.size < 1024 
                  ? `${result.size} B` 
                  : result.size < 1024 * 1024 
                    ? `${(result.size / 1024).toFixed(2)} KB`
                    : `${(result.size / 1024 / 1024).toFixed(2)} MB`,
                duration: result.duration,
                method: useExecFallback && localPath ? 'exec+base64' : 'sftp',
                message: `File uploaded successfully to ${remotePath} / 文件成功上传到 ${remotePath}`,
              }),
            },
          ],
        };
      }

      case 'ssh_download_file': {
        const { connectionId, remotePath, localPath, useExecFallback } = args as {
          connectionId: string;
          remotePath: string;
          localPath: string;
          useExecFallback?: boolean;
        };

        const sshManager = sshManagers.get(connectionId);

        if (!sshManager) {
          throw new Error(`Connection "${connectionId}" not found / 连接 "${connectionId}" 未找到`);
        }

        if (!sshManager.isConnected()) {
          throw new Error(`Connection "${connectionId}" is not active / 连接 "${connectionId}" 未激活`);
        }

        const result = useExecFallback
          ? await sshManager.downloadFileViaExec(remotePath, localPath)
          : await sshManager.downloadFile(remotePath, localPath).catch(async (err: Error) => {
              // 堡垒机资产菜单文案 → 自动降级 exec+base64 / bastion menu message → exec fallback
              if (BASTION_SFTP_ERROR_PATTERNS.some((p) => p.test(err.message))) {
                return sshManager.downloadFileViaExec(remotePath, localPath);
              }
              throw err;
            });

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                remotePath: result.remotePath,
                localPath: result.localPath,
                size: result.size,
                sizeFormatted: result.size < 1024
                  ? `${result.size} B`
                  : result.size < 1024 * 1024
                    ? `${(result.size / 1024).toFixed(2)} KB`
                    : `${(result.size / 1024 / 1024).toFixed(2)} MB`,
                duration: result.duration,
                method: useExecFallback ? 'exec+base64' : 'sftp',
                message: `File downloaded to ${result.localPath} / 文件已下载到 ${result.localPath}`,
              }),
            },
          ],
        };
      }

      case 'ssh_sftp_check': {
        const { connectionId } = args as { connectionId: string };
        const sshManager = sshManagers.get(connectionId);

        if (!sshManager) {
          throw new Error(`Connection "${connectionId}" not found / 连接 "${connectionId}" 未找到`);
        }

        const capability = await sshManager.checkSftpCapability();

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                connectionId,
                sftpSupported: capability.sftpSupported,
                reason: capability.reason,
                suggestion: capability.sftpSupported
                  ? 'SFTP available, use ssh_upload_file/ssh_download_file directly / SFTP可用，直接使用 ssh_upload_file/ssh_download_file'
                  : 'SFTP NOT available, use useExecFallback=true on upload/download tools / SFTP不可用，上传下载时请设 useExecFallback=true',
              }),
            },
          ],
        };
      }

      case 'ssh_upload_begin': {
        const { connectionId, remotePath, chunkSize } = args as {
          connectionId: string;
          remotePath: string;
          chunkSize?: number;
        };

        const session = await sftpSessionManager.beginSession(connectionId, remotePath, chunkSize);

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                ...session,
                message: `Session started. Read the local file, split into ${session.chunkSize}B chunks, base64-encode each, and call ssh_upload_chunk with offset ${session.nextOffset}, ${session.nextOffset + session.chunkSize}, ... / 会话已建立。将本地文件按 ${session.chunkSize} 字节切块、逐块 base64 后按偏移调用 ssh_upload_chunk`,
              }),
            },
          ],
        };
      }

      case 'ssh_upload_chunk': {
        const { uploadId, offset, data } = args as {
          uploadId: string;
          offset: number;
          data: string;
        };

        const ack = await sftpSessionManager.writeChunk(uploadId, offset, data);

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                ...ack,
                message: `Chunk accepted. Next offset: ${ack.nextOffset} / 块已写入，下一偏移: ${ack.nextOffset}`,
              }),
            },
          ],
        };
      }

      case 'ssh_upload_finish': {
        const { uploadId, expectedMd5 } = args as {
          uploadId: string;
          expectedMd5?: string;
        };

        const result = await sftpSessionManager.finishSession(uploadId, expectedMd5);

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ...result,
                message: result.md5Match
                  ? `Upload complete: ${result.remotePath} (${result.size} bytes, md5 ${result.md5}) / 上传完成`
                  : `MD5 MISMATCH: expected ${expectedMd5}, got ${result.md5}. File corrupted, please re-upload / MD5不匹配，文件已损坏，请重新上传`,
              }),
            },
          ],
        };
      }

      default:
        throw new Error(`Unknown tool: ${name} / 未知工具: ${name}`);
    }
  } catch (error) {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            success: false,
            error: error instanceof Error ? error.message : String(error),
          }),
        },
      ],
    };
  }
});

/**
 * 启动服务器
 * Start server
 */
async function main() {
  // 加载配置 / Load configuration
  try {
    configManager.loadConfig();
    console.error('Configuration loaded / 配置已加载');
  } catch (error) {
    console.error('Warning: Could not load configuration / 警告: 无法加载配置:', error);
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('MCP SSH Executor Server started / MCP SSH 执行器服务器已启动');
}

main().catch((error) => {
  console.error('Server failed to start / 服务器启动失败:', error);
  process.exit(1);
});
