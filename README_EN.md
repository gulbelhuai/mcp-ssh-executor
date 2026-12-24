# MCP SSH Executor

An MCP (Model Context Protocol) server for SSH connection and command execution. Supports encrypted password storage, automatic sudo password input, and async command execution.

## Features

- 🔐 **Encrypted Password Storage**: Securely store passwords using AES-256-GCM encryption
- 🔑 **Auto Sudo Password Input**: Automatically detect sudo prompts and input password
- ⚡ **Async Command Execution**: Support long-running commands with async execution and status tracking
- 📁 **File Transfer**: SFTP streaming upload/download, chunked upload sessions (md5 verified), exec+base64 fallback for bastions
- 🔄 **Multiple Connection Management**: Manage multiple SSH connections simultaneously
- 📊 **Task Management**: Complete task status tracking and output management

## Installation

### Option 1: Install from npm (Recommended)

```bash
npm install -g @htmitech/mcp-ssh-executor
```

### Option 2: Install from Source

```bash
git clone https://github.com/htmitech/mcp-ssh-executor.git
cd mcp-ssh-executor
npm install
npm run build
```

## Configuration

### 1. Generate Master Key

```bash
# Generate master key using CLI tool
npm run encrypt-password generate-key
```

Set the master key as an environment variable:

```powershell
# Windows PowerShell
$env:MCP_SSH_MASTER_KEY = "your-master-key"

# Or add to system environment variables
[Environment]::SetEnvironmentVariable("MCP_SSH_MASTER_KEY", "your-master-key", "User")
```

```bash
# Linux/Mac
export MCP_SSH_MASTER_KEY="your-master-key"

# Or add to ~/.bashrc or ~/.zshrc
echo 'export MCP_SSH_MASTER_KEY="your-master-key"' >> ~/.bashrc
```

### 2. Encrypt Password

```bash
# Interactive password encryption
npm run encrypt-password

# Or pass password directly
npm run encrypt-password "your-password"
```

### 3. Create Configuration File

Copy and modify the example configuration file:

```bash
cp servers.example.json servers.json
```

Edit `servers.json`:

```json
{
  "servers": {
    "production": {
      "host": "192.168.1.100",
      "port": 22,
      "username": "root",
      "passwordEncrypted": "encrypted-password-string"
    },
    "development": {
      "host": "dev.example.com",
      "port": 22,
      "username": "developer",
      "passwordEncrypted": "encrypted-password",
      "sudoPasswordEncrypted": "encrypted-sudo-password"
    }
  },
  "masterKeyEnv": "MCP_SSH_MASTER_KEY"
}
```

## MCP Configuration

Add this server to Cursor or other MCP clients:

```json
{
  "mcpServers": {
    "ssh-executor": {
      "command": "node",
      "args": ["path/to/mcp-ssh-executor/dist/index.js"],
      "env": {
        "MCP_SSH_MASTER_KEY": "your-master-key",
        "MCP_SSH_CONFIG_PATH": "path/to/servers.json"
      }
    }
  }
}
```

## Available Tools

### Connection Management

| Tool | Description |
|------|-------------|
| `ssh_connect` | Connect to SSH server |
| `ssh_disconnect` | Disconnect SSH connection |
| `ssh_list_connections` | List all current SSH connections |
| `ssh_list_servers` | List all servers in configuration |

### Command Execution

| Tool | Description |
|------|-------------|
| `ssh_execute` | Execute command synchronously (wait for completion) |
| `ssh_execute_async` | Execute command asynchronously (returns task ID immediately) |

### File Transfer

| Tool | Description |
|------|-------------|
| `ssh_upload_file` | Upload a file (prefer `localPath` for streaming, binary-safe; small text via `content`; set `useExecFallback: true` for bastions) |
| `ssh_download_file` | Download remote file to local path (binary-safe, content never enters model context, only metadata returned) |
| `ssh_sftp_check` | Check whether the server supports the SFTP subsystem (JumpServer-like bastions usually disable it) |
| `ssh_upload_begin` | Begin a chunked upload session (large/unstable transfers), returns uploadId and chunkSize |
| `ssh_upload_chunk` | Write one base64 chunk in offset order (duplicate chunks are idempotent) |
| `ssh_upload_finish` | Finish session, close stream, return final size + md5 (pass expectedMd5 to verify integrity) |

### Task Management

| Tool | Description |
|------|-------------|
| `ssh_task_status` | Get async task status |
| `ssh_task_output` | Get async task output |
| `ssh_task_cancel` | Cancel running task |
| `ssh_list_tasks` | List all tasks |

### Key Management

| Tool | Description |
|------|-------------|
| `ssh_encrypt_password` | Encrypt password |
| `ssh_generate_master_key` | Generate new master key |

## Usage Examples

### Basic Command Execution

```
1. Connect: ssh_connect(serverName: "production")
2. Execute: ssh_execute(connectionId: "production", command: "ls -la")
3. Disconnect: ssh_disconnect(connectionId: "production")
```

### Sudo Commands

```
ssh_execute(connectionId: "production", command: "sudo apt update")
# Automatically detects sudo prompt and inputs password from config
```

### Async Long-Running Commands

```
1. Start task: ssh_execute_async(connectionId: "production", command: "apt upgrade -y")
   → Returns taskId: "abc123"

2. Check status: ssh_task_status(taskId: "abc123")
   → Returns { status: "running", ... }

3. Get output: ssh_task_output(taskId: "abc123", outputType: "stdout")
   → Returns current output

4. Cancel (if needed): ssh_task_cancel(taskId: "abc123")
```

### Uploading Files

Multiple methods, in order of preference:

**Method 1: Stream local file directly (strongly recommended, binary-safe, no base64)**
```
ssh_upload_file(
  connectionId: "production",
  remotePath: "/home/user/app/releases.tar.gz",
  localPath: "C:/build/releases.tar.gz"
)
```
Content streams from local disk over SFTP, never entering model context; no 10MB argument limit (streaming cap 2GB).

**Method 2: Small text content inline (great for AI-generated config files)**
```
ssh_upload_file(
  connectionId: "production",
  remotePath: "/home/user/docker-compose.yml",
  content: "version: '3'\nservices:\n  web:\n    image: nginx:latest"
)
```

**Method 3: Chunked upload session (large or unstable transfers)**
```
1. ssh_upload_begin(connectionId: "production", remotePath: "/tmp/data.bin")
   → { uploadId, chunkSize: 49152 }

2. Read the local file, split by chunkSize, base64 each chunk:
   ssh_upload_chunk(uploadId: "…", offset: 0,      data: "<base64 chunk 1>")
   ssh_upload_chunk(uploadId: "…", offset: 49152,  data: "<base64 chunk 2>")
   … (offset order required; resending the previous chunk is idempotent)

3. ssh_upload_finish(uploadId: "…", expectedMd5: "md5 of local file")
   → { size, md5, md5Match }; md5Match=false means corrupted, re-upload
```

**Method 4: Bastion fallback (JumpServer etc. with SFTP disabled)**
```
1. Check first: ssh_sftp_check(connectionId: "jumphost")
   → { sftpSupported: false }

2. Upload via exec+base64 (content still bypasses context):
   ssh_upload_file(connectionId: "jumphost", remotePath: "/tmp/x.bin",
                   localPath: "C:/local/x.bin", useExecFallback: true)

3. Download likewise:
   ssh_download_file(connectionId: "jumphost", remotePath: "/var/log/app.log",
                     localPath: "E:/tmp/app.log", useExecFallback: true)
```

The `content` parameter accepts plain text (preferred) or base64 (backward compatible), auto-detected heuristically.
Always use `localPath` for binary files.

## Security Notes

1. **Master Key Protection**: Store master key securely, never commit to version control
2. **Config File Permissions**: Ensure proper file permissions on `servers.json`
3. **Avoid Plain Passwords**: Use `passwordEncrypted` instead of `password`
4. **SSH Key Authentication**: Prefer SSH private key authentication when possible

## Development

```bash
# Development mode
npm run dev

# Build
npm run build

# Start
npm start
```

## Testing

Use the official MCP Inspector tool for debugging:

```bash
npx @modelcontextprotocol/inspector node dist/index.js
```

After startup, it will automatically open a browser with Web UI for testing. You can:
- View all available tools
- Manually invoke tools and view results
- Configure environment variables (e.g., `MCP_SSH_MASTER_KEY`)

## License

MIT


