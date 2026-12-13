// ============================================================
// Per-IP rate limit for the public form routes (/api/leads, /api/checkout)
// ============================================================
// In memory, so it counts per serverless instance: it slows one client down,
// it is not a hard global cap. Each route keeps its own bucket.
// ============================================================

import type { NextRequest } from 'next/server'

type Bucket = Map<string, { count: number; resetAt: number }>
const buckets = new Map<string, Bucket>()

export function clientIp(request: NextRequest): string {
  return (
    request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    request.headers.get('x-real-ip') ||
    'unknown'
  )
}

/** true = allowed, false = over the limit for this window. */
export function checkRateLimit(scope: string, ip: string, limit: number, windowMs: number): boolean {
  let bucket = buckets.get(scope)
  if (!bucket) {
    bucket = new Map()
    buckets.set(scope, bucket)
  }
  const now = Date.now()

  // Drop expired entries now and then so the map cannot grow without bound.
  if (bucket.size > 5000) {
    for (const [key, rec] of bucket) if (now > rec.resetAt) bucket.delete(key)
  }

  const rec = bucket.get(ip)
  if (!rec || now > rec.resetAt) {
    bucket.set(ip, { count: 1, resetAt: now + windowMs })
    return true
  }
  if (rec.count >= limit) return false
  rec.count++
  return true
}
