// Resolve which Git URL to use for the knowledge repository.
//
// GitCode accepts both transports and they differ in what the user has to set up
// once: an SSH key never expires, while an HTTPS token does and has to be pasted
// into a credential helper. So SSH is preferred when a key is present, and HTTPS is
// used otherwise — a user who has done either setup works without any extra step.
//
// The choice has to be probed, not assumed: a machine may have an SSH key that is
// not registered with the host, or an agent that is not running.

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const PROBE_TIMEOUT_MS = 15000

function run(command, args, cwd) {
  return new Promise((resolvePromise) => {
    execFile(
      command,
      args,
      {
        cwd,
        timeout: PROBE_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      },
      (error, stdout, stderr) => {
        const code = error && typeof error.code === 'number' ? error.code : error ? 1 : 0
        resolvePromise({ ok: !error && code === 0, code, stdout: String(stdout || ''), stderr: String(stderr || '') })
      },
    )
  })
}

/** True when the URL already names a transport. */
export function hasTransport(url) {
  return /^(https?:\/\/|git@|ssh:\/\/|git:\/\/|file:\/\/)/i.test(String(url || ''))
}

/**
 * Convert between the two GitCode forms.
 *   https://gitcode.com/owner/repo(.git)  <->  git@gitcode.com:owner/repo.git
 * Anything that is not a gitcode.com URL is returned unchanged.
 */
export function toSshUrl(url) {
  const text = String(url || '').trim()
  const https = /^https?:\/\/(?:[^@/]+@)?gitcode\.com\/(.+?)(?:\.git)?\/?$/i.exec(text)
  if (https) return 'git@gitcode.com:' + https[1].replace(/\.git$/, '') + '.git'
  return text
}

export function toHttpsUrl(url) {
  const text = String(url || '').trim()
  const ssh = /^git@gitcode\.com:(.+?)(?:\.git)?\/?$/i.exec(text)
  if (ssh) return 'https://gitcode.com/' + ssh[1].replace(/\.git$/, '') + '.git'
  return text
}

/** Both forms for an unqualified repository path such as "owner/repo". */
export function expandRepository(value) {
  const text = String(value || '').trim().replace(/\/+$/, '')
  if (text === '') return null
  if (hasTransport(text)) {
    return { ssh: toSshUrl(text), https: toHttpsUrl(text), explicit: true }
  }
  // A bare "owner/repo" or a gitcode.com path without a scheme.
  const bare = text.replace(/^gitcode\.com\//i, '').replace(/\.git$/i, '')
  return {
    ssh: 'git@gitcode.com:' + bare + '.git',
    https: 'https://gitcode.com/' + bare + '.git',
    explicit: false,
  }
}

/** True when a key file looks usable. */
function sshKeyPresent() {
  const dir = join(homedir(), '.ssh')
  return ['id_ed25519', 'id_ecdsa', 'id_rsa'].some((name) => existsSync(join(dir, name)))
}

/**
 * Pick the URL to use.
 *
 * An explicitly configured URL is honoured as given. Otherwise SSH is tried first
 * and HTTPS is the fallback, so a user who set up either one is not blocked.
 * Returns { url, transport, reason }.
 */
export async function resolveRepoUrl(value, options = {}) {
  const forms = expandRepository(value)
  if (!forms) return { url: String(value || ''), transport: 'unknown', reason: 'empty repository value' }

  // Honour an explicit choice: the user already decided which transport to use.
  // The label must come from the value they gave, not from the SSH form of it.
  if (forms.explicit && forms.ssh !== forms.https) {
    const transport = /^(git@|ssh:\/\/)/i.test(value.trim()) ? 'ssh' : 'https'
    return { url: value.trim(), transport, reason: 'explicitly configured' }
  }

  const probe = options.probe !== false
  if (!probe) {
    return { url: forms.ssh, transport: 'ssh', reason: 'preferred default (probe disabled)' }
  }

  // Listing heads is the cheapest authenticated read; it proves the transport
  // works before a clone is attempted.
  if (sshKeyPresent()) {
    const viaSsh = await run('git', ['ls-remote', '--heads', forms.ssh], undefined)
    if (viaSsh.ok) {
      return { url: forms.ssh, transport: 'ssh', reason: 'SSH key present and accepted by the host' }
    }
  }

  const viaHttps = await run('git', ['ls-remote', '--heads', forms.https], undefined)
  if (viaHttps.ok) {
    return {
      url: forms.https,
      transport: 'https',
      reason: sshKeyPresent()
        ? 'SSH key present but the host rejected it; HTTPS credentials worked'
        : 'no SSH key found; HTTPS credentials worked',
    }
  }

  return {
    url: forms.ssh,
    transport: 'ssh',
    reason:
      'neither transport could be verified: ' +
      'set up an SSH key (ssh-keygen, then add it under GitCode → SSH 公钥) ' +
      'or run this once from a terminal to store HTTPS credentials (git clone ' + forms.https + ')',
    unverified: true,
  }
}

/**
 * Explain a Git failure in terms of which credential the user is missing.
 * Git reports the same "could not read from remote" for both transports, which
 * leaves the user guessing.
 */
export function credentialHint(url, stderr) {
  const text = String(stderr || '')
  const isSsh = /^(git@|ssh:\/\/)/i.test(String(url || ''))
  if (/permission denied|publickey|no such identity/i.test(text) && isSsh) {
    return (
      'SSH 认证失败。确认已生成密钥并把公钥加到 GitCode（个人设置 → SSH 公钥），' +
      '然后用 ssh -T git@gitcode.com 验证是否返回 Welcome to GitCode。'
    )
  }
  if (/could not read username|authentication failed|invalid credentials|401|403/i.test(text)) {
    return (
      'HTTPS 凭据不可用。在终端手动执行一次 git clone ' + toHttpsUrl(url) + ' 并输入账号密码，' +
      '让系统记住凭据；或改用 SSH 地址 git@gitcode.com:<owner>/<repo>.git。'
    )
  }
  if (/host key verification failed/i.test(text)) {
    return '首次连接需要确认主机指纹：先手动执行 ssh -T git@gitcode.com 并输入 yes。'
  }
  return null
}
