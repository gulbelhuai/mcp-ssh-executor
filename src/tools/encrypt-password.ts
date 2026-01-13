#!/usr/bin/env node

/**
 * 密码加密命令行工具
 * 用法: npx tsx src/tools/encrypt-password.ts <password> [masterKey]
 */

import { encryptPassword, decryptPassword, generateMasterKey } from '../crypto/password-crypto.js';
import readline from 'readline';

async function prompt(question: string, hidden: boolean = false): Promise<string> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise((resolve) => {
    if (hidden) {
      process.stdout.write(question);
      let input = '';
      
      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.setEncoding('utf8');
      
      process.stdin.on('data', (char: string) => {
        if (char === '\n' || char === '\r' || char === '\u0004') {
          process.stdin.setRawMode(false);
          process.stdin.pause();
          console.log();
          rl.close();
          resolve(input);
        } else if (char === '\u0003') {
          process.exit();
        } else if (char === '\u007F') {
          if (input.length > 0) {
            input = input.slice(0, -1);
            process.stdout.write('\b \b');
          }
        } else {
          input += char;
          process.stdout.write('*');
        }
      });
    } else {
      rl.question(question, (answer) => {
        rl.close();
        resolve(answer);
      });
    }
  });
}

async function main() {
  const args = process.argv.slice(2);
  
  console.log('🔐 MCP SSH Executor - 密码加密工具\n');

  if (args[0] === 'generate-key') {
    const key = generateMasterKey();
    console.log('生成的主密钥:');
    console.log(key);
    console.log('\n请将此密钥保存到安全的地方，并设置为环境变量:');
    console.log('  Windows (PowerShell): $env:MCP_SSH_MASTER_KEY = "' + key + '"');
    console.log('  Linux/Mac: export MCP_SSH_MASTER_KEY="' + key + '"');
    return;
  }

  if (args[0] === 'decrypt') {
    const encrypted = args[1] || await prompt('请输入加密后的密码: ');
    const masterKey = args[2] || process.env.MCP_SSH_MASTER_KEY || await prompt('请输入主密钥: ');
    
    try {
      const decrypted = decryptPassword(encrypted, masterKey);
      console.log('\n解密后的密码:', decrypted);
    } catch (error) {
      console.error('\n解密失败:', error instanceof Error ? error.message : error);
    }
    return;
  }

  // 加密模式
  let password: string;
  let masterKey: string;

  if (args.length >= 1) {
    password = args[0];
  } else {
    password = await prompt('请输入要加密的密码: ', true);
  }

  if (args.length >= 2) {
    masterKey = args[1];
  } else if (process.env.MCP_SSH_MASTER_KEY) {
    masterKey = process.env.MCP_SSH_MASTER_KEY;
    console.log('使用环境变量 MCP_SSH_MASTER_KEY 中的主密钥');
  } else {
    const useNew = await prompt('是否生成新的主密钥? (y/n): ');
    if (useNew.toLowerCase() === 'y') {
      masterKey = generateMasterKey();
      console.log('\n生成的主密钥:', masterKey);
      console.log('请保存此密钥并设置为 MCP_SSH_MASTER_KEY 环境变量\n');
    } else {
      masterKey = await prompt('请输入主密钥: ');
    }
  }

  const encrypted = encryptPassword(password, masterKey);

  console.log('\n加密结果:');
  console.log('━'.repeat(60));
  console.log(encrypted);
  console.log('━'.repeat(60));
  console.log('\n将此值添加到 servers.json 配置文件中:');
  console.log('  "passwordEncrypted": "' + encrypted + '"');
  console.log('  或');
  console.log('  "sudoPasswordEncrypted": "' + encrypted + '"');

  // 验证加密结果
  try {
    const verified = decryptPassword(encrypted, masterKey);
    if (verified === password) {
      console.log('\n✅ 验证成功: 加密后可正确解密');
    }
  } catch (error) {
    console.error('\n❌ 验证失败:', error);
  }
}

main().catch(console.error);


