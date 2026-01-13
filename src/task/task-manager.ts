/**
 * 异步任务管理器
 * Async Task Manager
 * 
 * 管理长时间运行的命令任务，跟踪状态和输出
 * Manages long-running command tasks, tracks status and output
 */

import { v4 as uuidv4 } from 'uuid';
import { SSHManager, StreamingOutput, CommandResult } from '../ssh/ssh-manager.js';

export type TaskStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface Task {
  id: string;
  command: string;
  status: TaskStatus;
  createdAt: number;
  startedAt?: number;
  completedAt?: number;
  exitCode?: number;
  outputs: StreamingOutput[];
  error?: string;
}

export interface TaskSummary {
  id: string;
  command: string;
  status: TaskStatus;
  createdAt: number;
  startedAt?: number;
  completedAt?: number;
  exitCode?: number;
  outputCount: number;
  lastOutput?: string;
}

/**
 * 任务管理器类
 * Task Manager Class
 */
export class TaskManager {
  private tasks: Map<string, Task> = new Map();
  private cancelFunctions: Map<string, () => void> = new Map();
  private maxOutputLines: number = 1000;
  private taskRetentionTime: number = 3600000; // 1小时 / 1 hour

  constructor() {
    // 定期清理过期任务
    // Periodically clean up expired tasks
    setInterval(() => this.cleanupExpiredTasks(), 300000); // 每5分钟清理一次 / Clean up every 5 minutes
  }

  /**
   * 创建新任务
   * Create new task
   */
  createTask(command: string): Task {
    const task: Task = {
      id: uuidv4(),
      command,
      status: 'pending',
      createdAt: Date.now(),
      outputs: [],
    };

    this.tasks.set(task.id, task);
    return task;
  }

  /**
   * 执行异步任务
   * Execute async task
   */
  async executeTask(taskId: string, sshManager: SSHManager): Promise<void> {
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`Task ${taskId} not found / 任务 ${taskId} 未找到`);
    }

    task.status = 'running';
    task.startedAt = Date.now();

    try {
      const { stream, cancel } = await sshManager.executeCommandAsync(
        task.command,
        (output) => this.handleTaskOutput(taskId, output)
      );

      this.cancelFunctions.set(taskId, cancel);

      // 等待命令完成
      // Wait for command completion
      await new Promise<void>((resolve, reject) => {
        stream.on('close', (code: number) => {
          task.exitCode = code;
          task.status = code === 0 ? 'completed' : 'failed';
          task.completedAt = Date.now();
          this.cancelFunctions.delete(taskId);
          resolve();
        });

        stream.on('error', (err: Error) => {
          task.status = 'failed';
          task.error = err.message;
          task.completedAt = Date.now();
          this.cancelFunctions.delete(taskId);
          reject(err);
        });
      });
    } catch (error) {
      task.status = 'failed';
      task.error = error instanceof Error ? error.message : String(error);
      task.completedAt = Date.now();
      throw error;
    }
  }

  /**
   * 处理任务输出
   * Handle task output
   */
  private handleTaskOutput(taskId: string, output: StreamingOutput): void {
    const task = this.tasks.get(taskId);
    if (!task) return;

    task.outputs.push(output);

    // 限制输出行数，防止内存溢出
    // Limit output lines to prevent memory overflow
    if (task.outputs.length > this.maxOutputLines) {
      task.outputs = task.outputs.slice(-this.maxOutputLines);
    }
  }

  /**
   * 获取任务状态
   * Get task status
   */
  getTask(taskId: string): Task | undefined {
    return this.tasks.get(taskId);
  }

  /**
   * 获取任务摘要（不包含完整输出）
   * Get task summary (without full output)
   */
  getTaskSummary(taskId: string): TaskSummary | undefined {
    const task = this.tasks.get(taskId);
    if (!task) return undefined;

    const lastOutput = task.outputs.length > 0 
      ? task.outputs[task.outputs.length - 1].data 
      : undefined;

    return {
      id: task.id,
      command: task.command,
      status: task.status,
      createdAt: task.createdAt,
      startedAt: task.startedAt,
      completedAt: task.completedAt,
      exitCode: task.exitCode,
      outputCount: task.outputs.length,
      lastOutput: lastOutput?.substring(0, 500), // 限制最后输出的长度 / Limit last output length
    };
  }

  /**
   * 获取任务输出
   * Get task outputs
   * 
   * @param taskId 任务ID / Task ID
   * @param startIndex 起始索引 / Start index
   * @param limit 获取数量 / Limit count
   */
  getTaskOutputs(taskId: string, startIndex: number = 0, limit: number = 100): StreamingOutput[] {
    const task = this.tasks.get(taskId);
    if (!task) return [];

    return task.outputs.slice(startIndex, startIndex + limit);
  }

  /**
   * 获取任务的完整stdout
   * Get task's full stdout
   */
  getTaskStdout(taskId: string): string {
    const task = this.tasks.get(taskId);
    if (!task) return '';

    return task.outputs
      .filter(o => o.type === 'stdout')
      .map(o => o.data)
      .join('');
  }

  /**
   * 获取任务的完整stderr
   * Get task's full stderr
   */
  getTaskStderr(taskId: string): string {
    const task = this.tasks.get(taskId);
    if (!task) return '';

    return task.outputs
      .filter(o => o.type === 'stderr')
      .map(o => o.data)
      .join('');
  }

  /**
   * 取消任务
   * Cancel task
   */
  cancelTask(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    if (!task || task.status !== 'running') {
      return false;
    }

    const cancelFn = this.cancelFunctions.get(taskId);
    if (cancelFn) {
      cancelFn();
      task.status = 'cancelled';
      task.completedAt = Date.now();
      this.cancelFunctions.delete(taskId);
      return true;
    }

    return false;
  }

  /**
   * 获取所有任务列表
   * Get all tasks list
   */
  listTasks(status?: TaskStatus): TaskSummary[] {
    const summaries: TaskSummary[] = [];
    
    for (const [id, task] of this.tasks) {
      if (!status || task.status === status) {
        const summary = this.getTaskSummary(id);
        if (summary) {
          summaries.push(summary);
        }
      }
    }

    return summaries.sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * 清理过期任务
   * Clean up expired tasks
   */
  private cleanupExpiredTasks(): void {
    const now = Date.now();
    const expiredIds: string[] = [];

    for (const [id, task] of this.tasks) {
      // 只清理已完成的任务
      // Only clean up completed tasks
      if (
        (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled') &&
        task.completedAt &&
        now - task.completedAt > this.taskRetentionTime
      ) {
        expiredIds.push(id);
      }
    }

    for (const id of expiredIds) {
      this.tasks.delete(id);
    }
  }

  /**
   * 删除任务
   * Delete task
   */
  deleteTask(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    if (!task) return false;

    // 如果任务还在运行，先取消
    // If task is still running, cancel it first
    if (task.status === 'running') {
      this.cancelTask(taskId);
    }

    return this.tasks.delete(taskId);
  }
}
