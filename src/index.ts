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
import { encryptPassword, generateMasterKey } from './crypto/password-crypto.js';

// 全局管理器实例 / Global manager instances
const sshManagers: Map<string, SSHManager> = new Map();
const taskManager = new TaskManager();
const configManager = new ConfigManager();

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
    description: 'Upload file to remote server via SFTP. Supports local file path or direct text content. Max file size: 10MB. / 通过SFTP上传文件到远程服务器。支持本地文件路径或直接传入文本内容。最大文件大小：10MB。',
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
          description: 'Local file path to upload (optional, use this OR content) / 要上传的本地文件路径（可选，与content二选一）',
        },
        content: {
          type: 'string',
          description: 'File content as plain text (optional, use this OR localPath). For script files like docker-compose.yml, Dockerfile, shell scripts, etc. / 文件内容，纯文本格式（可选，与localPath二选一）。适用于docker-compose.yml、Dockerfile、shell脚本等文本文件。',
        },
      },
      required: ['connectionId', 'remotePath'],
    },
  },
];

// 创建MCP服务器 / Create MCP server
const server = new Server(
  {
    name: 'mcp-ssh-executor',
    version: '1.0.0',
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
        const { connectionId, remotePath, localPath, content } = args as {
          connectionId: string;
          remotePath: string;
          localPath?: string;
          content?: string;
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
        if (content) {
          // 直接上传文本内容
          // Upload text content directly
          result = await sshManager.uploadTextFile(remotePath, content);
        } else {
          // 从本地路径上传
          // Upload from local path
          result = await sshManager.uploadFile(remotePath, { localPath });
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
                message: `File uploaded successfully to ${remotePath} / 文件成功上传到 ${remotePath}`,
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
