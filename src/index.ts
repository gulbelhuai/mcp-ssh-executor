#!/usr/bin/env node

/**
 * MCP SSH Executor Server
 * 提供SSH连接和命令执行功能的MCP服务器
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

// 全局管理器实例
const sshManagers: Map<string, SSHManager> = new Map();
const taskManager = new TaskManager();
const configManager = new ConfigManager();

// 定义工具
const tools = [
  {
    name: 'ssh_connect',
    description: '连接到SSH服务器。使用配置文件中预设的服务器配置。',
    inputSchema: {
      type: 'object' as const,
      properties: {
        serverName: {
          type: 'string',
          description: '服务器名称（在配置文件中定义）',
        },
        connectionId: {
          type: 'string',
          description: '连接ID，用于标识此连接（可选，默认使用服务器名称）',
        },
      },
      required: ['serverName'],
    },
  },
  {
    name: 'ssh_disconnect',
    description: '断开SSH连接',
    inputSchema: {
      type: 'object' as const,
      properties: {
        connectionId: {
          type: 'string',
          description: '连接ID',
        },
      },
      required: ['connectionId'],
    },
  },
  {
    name: 'ssh_execute',
    description: '执行SSH命令（同步模式，等待命令完成）。支持自动检测sudo命令并输入密码。',
    inputSchema: {
      type: 'object' as const,
      properties: {
        connectionId: {
          type: 'string',
          description: '连接ID',
        },
        command: {
          type: 'string',
          description: '要执行的命令',
        },
        timeout: {
          type: 'number',
          description: '命令超时时间（毫秒），默认60000',
        },
      },
      required: ['connectionId', 'command'],
    },
  },
  {
    name: 'ssh_execute_async',
    description: '异步执行SSH命令。返回任务ID，可用于后续查询状态和结果。适用于长时间运行的命令。',
    inputSchema: {
      type: 'object' as const,
      properties: {
        connectionId: {
          type: 'string',
          description: '连接ID',
        },
        command: {
          type: 'string',
          description: '要执行的命令',
        },
      },
      required: ['connectionId', 'command'],
    },
  },
  {
    name: 'ssh_task_status',
    description: '获取异步任务的状态',
    inputSchema: {
      type: 'object' as const,
      properties: {
        taskId: {
          type: 'string',
          description: '任务ID',
        },
      },
      required: ['taskId'],
    },
  },
  {
    name: 'ssh_task_output',
    description: '获取异步任务的输出',
    inputSchema: {
      type: 'object' as const,
      properties: {
        taskId: {
          type: 'string',
          description: '任务ID',
        },
        outputType: {
          type: 'string',
          enum: ['stdout', 'stderr', 'all'],
          description: '输出类型：stdout、stderr 或 all（默认all）',
        },
        startIndex: {
          type: 'number',
          description: '起始索引（用于分页获取输出）',
        },
        limit: {
          type: 'number',
          description: '获取数量限制',
        },
      },
      required: ['taskId'],
    },
  },
  {
    name: 'ssh_task_cancel',
    description: '取消正在运行的异步任务',
    inputSchema: {
      type: 'object' as const,
      properties: {
        taskId: {
          type: 'string',
          description: '任务ID',
        },
      },
      required: ['taskId'],
    },
  },
  {
    name: 'ssh_list_tasks',
    description: '列出所有任务',
    inputSchema: {
      type: 'object' as const,
      properties: {
        status: {
          type: 'string',
          enum: ['pending', 'running', 'completed', 'failed', 'cancelled'],
          description: '按状态筛选（可选）',
        },
      },
    },
  },
  {
    name: 'ssh_list_connections',
    description: '列出当前所有SSH连接',
    inputSchema: {
      type: 'object' as const,
      properties: {},
    },
  },
  {
    name: 'ssh_list_servers',
    description: '列出配置文件中的所有服务器',
    inputSchema: {
      type: 'object' as const,
      properties: {},
    },
  },
  {
    name: 'ssh_encrypt_password',
    description: '加密密码，用于添加到配置文件',
    inputSchema: {
      type: 'object' as const,
      properties: {
        password: {
          type: 'string',
          description: '要加密的密码',
        },
        masterKey: {
          type: 'string',
          description: '主密钥（可选，如果不提供则使用环境变量中的密钥）',
        },
      },
      required: ['password'],
    },
  },
  {
    name: 'ssh_generate_master_key',
    description: '生成新的主密钥',
    inputSchema: {
      type: 'object' as const,
      properties: {},
    },
  },
];

// 创建MCP服务器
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

// 处理工具列表请求
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return { tools };
});

// 处理工具调用请求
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
                message: `Successfully connected to ${serverName}`,
              }),
            },
          ],
        };
      }

      case 'ssh_disconnect': {
        const { connectionId } = args as { connectionId: string };
        const sshManager = sshManagers.get(connectionId);

        if (!sshManager) {
          throw new Error(`Connection "${connectionId}" not found`);
        }

        await sshManager.disconnect();
        sshManagers.delete(connectionId);

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                message: `Disconnected from ${connectionId}`,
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
          throw new Error(`Connection "${connectionId}" not found`);
        }

        if (!sshManager.isConnected()) {
          throw new Error(`Connection "${connectionId}" is not active`);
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
          throw new Error(`Connection "${connectionId}" not found`);
        }

        if (!sshManager.isConnected()) {
          throw new Error(`Connection "${connectionId}" is not active`);
        }

        const task = taskManager.createTask(command);

        // 异步执行任务（不等待完成）
        taskManager.executeTask(task.id, sshManager).catch((err) => {
          console.error(`Task ${task.id} failed:`, err);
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
                message: 'Task started, use ssh_task_status to check progress',
              }),
            },
          ],
        };
      }

      case 'ssh_task_status': {
        const { taskId } = args as { taskId: string };
        const summary = taskManager.getTaskSummary(taskId);

        if (!summary) {
          throw new Error(`Task "${taskId}" not found`);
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
          throw new Error(`Task "${taskId}" not found`);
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
                  ? `Task ${taskId} cancelled`
                  : `Failed to cancel task ${taskId}`,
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
                note: 'Add this to your servers.json as "passwordEncrypted" or "sudoPasswordEncrypted"',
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
                note: 'Save this key securely and set it as MCP_SSH_MASTER_KEY environment variable',
              }),
            },
          ],
        };
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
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

// 启动服务器
async function main() {
  // 加载配置
  try {
    configManager.loadConfig();
    console.error('Configuration loaded');
  } catch (error) {
    console.error('Warning: Could not load configuration:', error);
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('MCP SSH Executor Server started');
}

main().catch((error) => {
  console.error('Server failed to start:', error);
  process.exit(1);
});

