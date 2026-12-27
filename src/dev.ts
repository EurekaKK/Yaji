#!/usr/bin/env node
import { homedir } from 'node:os'
import { join } from 'node:path'

process.env.YAJI_CHANNEL ||= 'dev'
process.env.YAJI_HOME ||= join(homedir(), '.yaji-dev')
await import('./supervisor.ts')
