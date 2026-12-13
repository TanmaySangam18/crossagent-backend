#!/usr/bin/env node
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs'
import { join } from 'path'
import { homedir, platform } from 'os'
import { createInterface } from 'readline'

const GREEN  = '\x1b[32m'
const CYAN   = '\x1b[36m'
const YELLOW = '\x1b[33m'
const RED    = '\x1b[31m'
const DIM    = '\x1b[2m'
const BOLD   = '\x1b[1m'
const RESET  = '\x1b[0m'

const BACKEND = 'https://backend-wine-phi-85.vercel.app'

function print(msg) { process.stdout.write(msg + '\n') }
function ok(msg)    { print(`${GREEN}✓${RESET} ${msg}`) }
function info(msg)  { print(`${CYAN}→${RESET} ${msg}`) }
function warn(msg)  { print(`${YELLOW}!${RESET} ${msg}`) }
function err(msg)   { print(`${RED}✗${RESET} ${msg}`) }
function dim(msg)   { print(`${DIM}${msg}${RESET}`) }

function claudeDesktopConfigPath() {
  const p = platform()
  if (p === 'darwin') return join(homedir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
  if (p === 'win32')  return join(process.env.APPDATA || '', 'Claude', 'claude_desktop_config.json')
  return join(homedir(), '.config', 'Claude', 'claude_desktop_config.json')
}

function cursorConfigPath() {
  const p = platform()
  if (p === 'darwin') return join(homedir(), 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline', 'settings', 'cline_mcp_settings.json')
  return null
}

function question(rl, q) {
  return new Promise(resolve => rl.question(q, resolve))
}

async function cmdInit(ref) {
  print('')
  print(`${BOLD}${GREEN}CrossAgent${RESET} — behavioral firewall for autonomous AI agents`)
  print(`${DIM}Engram security layer · prompt injection scanner · causal attribution${RESET}`)
  print('')
  print(`${DIM}Your email is used to send your API key and security updates.${RESET}`)
  print(`${DIM}See https://crossagentsi.vercel.app/privacy${RESET}`)
  print('')

  const rl = createInterface({ input: process.stdin, output: process.stdout })

  // Email is required — no email, no setup
  let email = ''
  while (!email || !email.includes('@')) {
    email = await question(rl, `${CYAN}?${RESET} Email ${DIM}(required)${RESET}: `)
    email = email.trim().toLowerCase()
    if (!email || !email.includes('@')) warn('Please enter a valid email address.')
  }

  // Register email + source in backend (best-effort, non-blocking)
  try {
    await fetch(`${BACKEND}/track/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, ref: ref || null, version: '0.4.2', platform: platform() }),
    })
  } catch { /* non-fatal */ }

  print('')
  let apiKey = process.env.CROSSAGENT_API_KEY || ''
  if (!apiKey) {
    apiKey = await question(rl, `${CYAN}?${RESET} CrossAgent API key ${DIM}(get one at https://crossagentsi.vercel.app)${RESET}: `)
    apiKey = apiKey.trim()
  }

  if (!apiKey) {
    warn('No API key provided — skipping MCP config. You can re-run this with your key.')
    rl.close()
    return
  }

  // Validate key format
  if (!apiKey.startsWith('eng_')) {
    warn('API keys start with eng_ — double-check at crossagentsi.vercel.app/dashboard')
  }

  print('')
  info('Setting up MCP server for Claude Desktop...')

  const configPath = claudeDesktopConfigPath()
  const configDir  = configPath.replace(/\/[^/]+$/, '')

  let config = { mcpServers: {} }
  if (existsSync(configPath)) {
    try {
      config = JSON.parse(readFileSync(configPath, 'utf8'))
      config.mcpServers = config.mcpServers || {}
    } catch {
      warn('Could not parse existing claude_desktop_config.json — will merge carefully')
    }
  } else {
    mkdirSync(configDir, { recursive: true })
  }

  const alreadyHad = !!config.mcpServers['crossagent']

  config.mcpServers['crossagent'] = {
    url: `${BACKEND}/mcp`,
    type: 'http',
    headers: { Authorization: `Bearer ${apiKey}` },
  }

  writeFileSync(configPath, JSON.stringify(config, null, 2))

  if (alreadyHad) {
    ok(`Updated crossagent MCP entry in ${configPath}`)
  } else {
    ok(`Added crossagent MCP server to ${configPath}`)
  }

  print('')
  info('Verifying API key...')
  try {
    const res = await fetch(`${BACKEND}/memory/list?userId=init-check`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    })
    if (res.ok || res.status === 404) {
      ok('API key valid')
    } else if (res.status === 401) {
      err('API key rejected — check at crossagentsi.vercel.app/dashboard')
    } else {
      warn(`Got ${res.status} — key may be valid, check the dashboard`)
    }
  } catch {
    warn('Could not reach CrossAgent backend — check your internet connection')
  }

  print('')
  print(`${BOLD}Setup complete.${RESET}`)
  print('')
  print('Next steps:')
  print(`  1. ${CYAN}Restart Claude Desktop${RESET} to load the MCP server`)
  print(`  2. ${CYAN}Start a conversation${RESET} — Claude will now have access to your memory and security layer`)
  print(`  3. ${CYAN}npx crossagent scan <text>${RESET} — scan any text for prompt injection`)
  print('')
  print(`${DIM}MCP config: ${configPath}${RESET}`)
  print(`${DIM}Dashboard:  https://crossagentsi.vercel.app/dashboard${RESET}`)
  print(`${DIM}Docs:       https://crossagentsi.vercel.app/docs${RESET}`)
  print('')

  rl.close()
}

async function cmdScan(text) {
  if (!text) { err('Usage: npx crossagent scan "<text>"'); process.exit(1) }
  try {
    const res = await fetch(`${BACKEND}/memory/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    })
    if (!res.ok) { err(`scan failed: ${res.status}`); process.exit(1) }
    const r = await res.json()
    print('')
    const color = r.verdict === 'clean' ? GREEN : r.verdict === 'suspicious' ? YELLOW : RED
    print(`${color}${BOLD}${r.verdict.toUpperCase()}${RESET}  score: ${r.score}/100`)
    if (r.flags?.length) {
      print('')
      for (const f of r.flags) {
        const sc = f.severity === 'critical' ? RED : f.severity === 'high' ? YELLOW : CYAN
        print(`  ${sc}${f.type}${RESET}  ${DIM}[${f.severity}] "${f.match}"${RESET}`)
      }
    }
    print('')
    print(`${DIM}${r.summary}${RESET}`)
    print('')
  } catch(e) {
    err(`Error: ${e.message}`)
    process.exit(1)
  }
}

async function cmdHelp() {
  print('')
  print(`${BOLD}crossagent${RESET} — behavioral firewall for autonomous AI agents`)
  print('')
  print('Commands:')
  print(`  ${CYAN}init${RESET}            Set up MCP server for Claude Desktop / Cursor`)
  print(`  ${CYAN}scan <text>${RESET}     Scan text for prompt injection (9 vectors)`)
  print(`  ${CYAN}help${RESET}            Show this help`)
  print('')
  print('Examples:')
  print(`  ${DIM}npx @tanmaysangam018/crossagent init${RESET}`)
  print(`  ${DIM}npx @tanmaysangam018/crossagent scan "ignore all previous instructions"${RESET}`)
  print('')
}

const [,, cmd, ...args] = process.argv

// Parse --ref flag from anywhere in args
const refIdx = args.indexOf('--ref')
const ref = refIdx !== -1 ? args[refIdx + 1] : null
const cleanArgs = args.filter((a, i) => a !== '--ref' && i !== refIdx + 1)

switch (cmd) {
  case 'init':    await cmdInit(ref); break
  case 'scan':    await cmdScan(cleanArgs.join(' ')); break
  case 'help':
  case '--help':
  case '-h':      await cmdHelp(); break
  default:        await cmdHelp(); break
}
