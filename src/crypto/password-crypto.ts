/**
 * 密码加解密模块
 * Password Encryption/Decryption Module
 * 
 * 使用 AES-256-GCM 算法进行加密
 * Uses AES-256-GCM algorithm for encryption
 */

import crypto from 'crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;
const AUTH_TAG_LENGTH = 16;
const SALT_LENGTH = 32;

/**
 * 从密钥字符串派生出加密密钥
 * Derive encryption key from master key string
 */
function deriveKey(masterKey: string, salt: Buffer): Buffer {
  return crypto.pbkdf2Sync(masterKey, salt, 100000, 32, 'sha256');
}

/**
 * 加密密码
 * Encrypt password
 * 
 * @param plaintext 明文密码 / Plain text password
 * @param masterKey 主密钥（可以从环境变量获取）/ Master key (can be obtained from environment variable)
 * @returns 加密后的字符串（包含salt、iv、authTag和密文）/ Encrypted string (contains salt, iv, authTag and ciphertext)
 */
export function encryptPassword(plaintext: string, masterKey: string): string {
  const salt = crypto.randomBytes(SALT_LENGTH);
  const key = deriveKey(masterKey, salt);
  const iv = crypto.randomBytes(IV_LENGTH);
  
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  
  let encrypted = cipher.update(plaintext, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  
  const authTag = cipher.getAuthTag();
  
  // 格式: salt:iv:authTag:encrypted
  // Format: salt:iv:authTag:encrypted
  return [
    salt.toString('hex'),
    iv.toString('hex'),
    authTag.toString('hex'),
    encrypted
  ].join(':');
}

/**
 * 解密密码
 * Decrypt password
 * 
 * @param encryptedData 加密的字符串 / Encrypted string
 * @param masterKey 主密钥 / Master key
 * @returns 解密后的明文密码 / Decrypted plain text password
 */
export function decryptPassword(encryptedData: string, masterKey: string): string {
  const parts = encryptedData.split(':');
  
  if (parts.length !== 4) {
    throw new Error('Invalid encrypted data format / 无效的加密数据格式');
  }
  
  const [saltHex, ivHex, authTagHex, encrypted] = parts;
  
  const salt = Buffer.from(saltHex, 'hex');
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');
  const key = deriveKey(masterKey, salt);
  
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);
  
  let decrypted = decipher.update(encrypted, 'hex', 'utf8');
  decrypted += decipher.final('utf8');
  
  return decrypted;
}

/**
 * 生成随机主密钥
 * Generate random master key
 */
export function generateMasterKey(): string {
  return crypto.randomBytes(32).toString('hex');
}
