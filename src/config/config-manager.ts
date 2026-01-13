/**
 * 配置管理器
 * Configuration Manager
 * 
 * 加载和管理服务器配置，处理密码解密
 * Load and manage server configuration, handle password decryption
 */

import fs from 'fs';
import path from 'path';
import { decryptPassword } from '../crypto/password-crypto.js';
import { SSHConfig } from '../ssh/ssh-manager.js';

export interface ServerConfig {
  host: string;
  port: number;
  username: string;
  password?: string;           // 明文密码（不推荐）/ Plain password (not recommended)
  passwordEncrypted?: string;  // 加密后的密码 / Encrypted password
  privateKeyPath?: string;     // 私钥文件路径 / Private key file path
  sudoPassword?: string;       // 明文sudo密码（不推荐）/ Plain sudo password (not recommended)
  sudoPasswordEncrypted?: string; // 加密后的sudo密码 / Encrypted sudo password
}

export interface MCPConfig {
  servers: Record<string, ServerConfig>;
  masterKeyEnv?: string;  // 主密钥的环境变量名，默认 MCP_SSH_MASTER_KEY / Master key env var name, default MCP_SSH_MASTER_KEY
}

/**
 * 配置管理器类
 * Configuration Manager Class
 */
export class ConfigManager {
  private config: MCPConfig | null = null;
  private configPath: string;
  private masterKey: string | null = null;

  constructor(configPath?: string) {
    this.configPath = configPath || this.getDefaultConfigPath();
  }

  /**
   * 获取默认配置文件路径
   * Get default configuration file path
   */
  private getDefaultConfigPath(): string {
    // 优先使用环境变量指定的路径
    // Prefer path specified by environment variable
    if (process.env.MCP_SSH_CONFIG_PATH) {
      return process.env.MCP_SSH_CONFIG_PATH;
    }

    // 否则使用当前目录下的 servers.json
    // Otherwise use servers.json in current directory
    return path.join(process.cwd(), 'servers.json');
  }

  /**
   * 加载配置文件
   * Load configuration file
   */
  loadConfig(): MCPConfig {
    if (!fs.existsSync(this.configPath)) {
      // 创建默认配置
      // Create default configuration
      const defaultConfig: MCPConfig = {
        servers: {},
        masterKeyEnv: 'MCP_SSH_MASTER_KEY',
      };
      this.saveConfig(defaultConfig);
      this.config = defaultConfig;
      return defaultConfig;
    }

    const content = fs.readFileSync(this.configPath, 'utf-8');
    this.config = JSON.parse(content) as MCPConfig;
    return this.config;
  }

  /**
   * 保存配置文件
   * Save configuration file
   */
  saveConfig(config: MCPConfig): void {
    fs.writeFileSync(this.configPath, JSON.stringify(config, null, 2), 'utf-8');
    this.config = config;
  }

  /**
   * 获取主密钥
   * Get master key
   */
  getMasterKey(): string {
    if (this.masterKey) {
      return this.masterKey;
    }

    const envName = this.config?.masterKeyEnv || 'MCP_SSH_MASTER_KEY';
    const key = process.env[envName];

    if (!key) {
      throw new Error(
        `Master key not found. Please set the ${envName} environment variable. / 未找到主密钥，请设置 ${envName} 环境变量。`
      );
    }

    this.masterKey = key;
    return key;
  }

  /**
   * 获取服务器配置（解密密码）
   * Get server configuration (decrypt password)
   */
  getServerConfig(serverName: string): SSHConfig {
    if (!this.config) {
      this.loadConfig();
    }

    const serverConfig = this.config!.servers[serverName];
    if (!serverConfig) {
      throw new Error(`Server "${serverName}" not found in configuration / 配置中未找到服务器 "${serverName}"`);
    }

    const sshConfig: SSHConfig = {
      host: serverConfig.host,
      port: serverConfig.port || 22,
      username: serverConfig.username,
    };

    // 处理密码 / Handle password
    if (serverConfig.passwordEncrypted) {
      const masterKey = this.getMasterKey();
      sshConfig.password = decryptPassword(serverConfig.passwordEncrypted, masterKey);
    } else if (serverConfig.password) {
      sshConfig.password = serverConfig.password;
    }

    // 处理私钥 / Handle private key
    if (serverConfig.privateKeyPath) {
      const keyPath = path.resolve(serverConfig.privateKeyPath);
      if (fs.existsSync(keyPath)) {
        sshConfig.privateKey = fs.readFileSync(keyPath, 'utf-8');
      }
    }

    // 处理sudo密码 / Handle sudo password
    if (serverConfig.sudoPasswordEncrypted) {
      const masterKey = this.getMasterKey();
      sshConfig.sudoPassword = decryptPassword(serverConfig.sudoPasswordEncrypted, masterKey);
    } else if (serverConfig.sudoPassword) {
      sshConfig.sudoPassword = serverConfig.sudoPassword;
    } else if (sshConfig.password) {
      // 如果没有单独设置sudo密码，默认使用登录密码
      // If sudo password not set separately, use login password by default
      sshConfig.sudoPassword = sshConfig.password;
    }

    return sshConfig;
  }

  /**
   * 列出所有服务器名称
   * List all server names
   */
  listServers(): string[] {
    if (!this.config) {
      this.loadConfig();
    }
    return Object.keys(this.config!.servers);
  }

  /**
   * 添加服务器配置
   * Add server configuration
   */
  addServer(name: string, config: ServerConfig): void {
    if (!this.config) {
      this.loadConfig();
    }
    this.config!.servers[name] = config;
    this.saveConfig(this.config!);
  }

  /**
   * 删除服务器配置
   * Remove server configuration
   */
  removeServer(name: string): boolean {
    if (!this.config) {
      this.loadConfig();
    }
    if (this.config!.servers[name]) {
      delete this.config!.servers[name];
      this.saveConfig(this.config!);
      return true;
    }
    return false;
  }
}
