#!/usr/bin/env node

/**
 * 本地测试脚本
 * 直接测试各个模块功能，无需MCP客户端
 */

import { SSHManager } from '../src/ssh/ssh-manager.js';
import { TaskManager } from '../src/task/task-manager.js';
import { ConfigManager } from '../src/config/config-manager.js';
import { encryptPassword, decryptPassword, generateMasterKey } from '../src/crypto/password-crypto.js';

async function testCrypto() {
  console.log('\n=== 测试加密模块 ===\n');
  
  // 生成主密钥
  const masterKey = generateMasterKey();
  console.log('生成的主密钥:', masterKey.substring(0, 16) + '...');
  
  // 加密密码
  const password = 'test-password-123';
  const encrypted = encryptPassword(password, masterKey);
  console.log('加密后:', encrypted.substring(0, 40) + '...');
  
  // 解密密码
  const decrypted = decryptPassword(encrypted, masterKey);
  console.log('解密后:', decrypted);
  console.log('验证:', decrypted === password ? '✅ 成功' : '❌ 失败');
}

async function testConfigManager() {
  console.log('\n=== 测试配置管理器 ===\n');
  
  const configManager = new ConfigManager();
  
  try {
    const config = configManager.loadConfig();
    console.log('配置文件加载成功');
    console.log('服务器列表:', configManager.listServers());
  } catch (error) {
    console.log('配置加载失败:', error);
  }
}

async function testSSHConnection(host: string, port: number, username: string, password: string) {
  console.log('\n=== 测试SSH连接 ===\n');
  console.log(`连接到 ${username}@${host}:${port}`);
  
  const sshManager = new SSHManager();
  
  try {
    await sshManager.connect({
      host,
      port,
      username,
      password,
      sudoPassword: password,
    });
    console.log('✅ SSH连接成功');
    
    // 测试简单命令
    console.log('\n执行命令: whoami');
    const result1 = await sshManager.executeCommand('whoami');
    console.log('输出:', result1.stdout);
    console.log('退出码:', result1.exitCode);
    
    // 测试目录列表
    console.log('\n执行命令: ls -la /');
    const result2 = await sshManager.executeCommand('ls -la /', 10000);
    console.log('输出:\n', result2.stdout.substring(0, 500));
    console.log('退出码:', result2.exitCode);
    
    // 测试sudo命令（如果有sudo密码）
    console.log('\n执行sudo命令: sudo whoami');
    const result3 = await sshManager.executeCommand('sudo whoami', 10000);
    console.log('输出:', result3.stdout);
    console.log('退出码:', result3.exitCode);
    
    await sshManager.disconnect();
    console.log('✅ SSH断开连接');
  } catch (error) {
    console.error('❌ SSH测试失败:', error);
  }
}

async function testTaskManager() {
  console.log('\n=== 测试任务管理器 ===\n');
  
  const taskManager = new TaskManager();
  
  // 创建任务
  const task = taskManager.createTask('test command');
  console.log('创建任务:', task.id);
  console.log('任务状态:', task.status);
  
  // 列出任务
  const tasks = taskManager.listTasks();
  console.log('任务列表:', tasks.length, '个任务');
}

async function main() {
  const args = process.argv.slice(2);
  
  console.log('🧪 MCP SSH Executor 本地测试\n');
  console.log('用法:');
  console.log('  npx tsx test/test-locally.ts crypto        - 测试加密模块');
  console.log('  npx tsx test/test-locally.ts config        - 测试配置管理');
  console.log('  npx tsx test/test-locally.ts task          - 测试任务管理');
  console.log('  npx tsx test/test-locally.ts ssh <host> <port> <user> <pass> - 测试SSH');
  console.log('  npx tsx test/test-locally.ts all           - 运行所有测试\n');
  
  const testType = args[0] || 'crypto';
  
  switch (testType) {
    case 'crypto':
      await testCrypto();
      break;
    case 'config':
      await testConfigManager();
      break;
    case 'task':
      await testTaskManager();
      break;
    case 'ssh':
      if (args.length < 5) {
        console.error('SSH测试需要参数: <host> <port> <username> <password>');
        process.exit(1);
      }
      await testSSHConnection(args[1], parseInt(args[2]), args[3], args[4]);
      break;
    case 'all':
      await testCrypto();
      await testConfigManager();
      await testTaskManager();
      console.log('\n⚠️ SSH测试需要手动运行: npx tsx test/test-locally.ts ssh <host> <port> <user> <pass>');
      break;
    default:
      console.log('未知的测试类型:', testType);
  }
  
  console.log('\n✅ 测试完成');
}

main().catch(console.error);



