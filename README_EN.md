# MCP SSH Executor

An MCP (Model Context Protocol) server for SSH connection and command execution. Supports encrypted password storage, automatic sudo password input, and async command execution.

## Features

- 🔐 **Encrypted Password Storage**: Securely store passwords using AES-256-GCM encryption
- 🔑 **Auto Sudo Password Input**: Automatically detect sudo prompts and input password
- ⚡ **Async Command Execution**: Support long-running commands with async execution and status tracking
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


