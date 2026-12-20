import path from 'node:path'
import { z } from 'zod'

/**
 * Only what must be known before the database opens. Everything the owner may
 * change at runtime lives in the settings table and the console instead.
 */
const EnvSchema = z.object({
  LMS_CONFIG_DIR: z.string().min(1).default('/config'),
  LMS_MEDIA_ROOT: z.string().min(1).default('/media'),
  LMS_HOST: z.string().min(1).default('0.0.0.0'),
  LMS_PORT: z.coerce.number().int().min(1).max(65535).default(4810),
  LMS_LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
})

export interface Env {
  configDir: string
  mediaRoot: string
  host: string
  port: number
  logLevel: 'debug' | 'info' | 'warn' | 'error'
}

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = EnvSchema.safeParse(source)
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
    throw new Error(`Invalid environment: ${issues}`)
  }
  const e = parsed.data
  return {
    configDir: path.resolve(e.LMS_CONFIG_DIR),
    mediaRoot: path.resolve(e.LMS_MEDIA_ROOT),
    host: e.LMS_HOST,
    port: e.LMS_PORT,
    logLevel: e.LMS_LOG_LEVEL,
  }
}
