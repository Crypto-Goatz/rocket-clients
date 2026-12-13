// ============================================================
// Leads API - Form Submission Handler
// ============================================================
// Receives form submissions and creates contacts in GHL
// Supports CORS for cross-origin embeds
//
// The caller never picks the CRM workflow or the tags: the workflow comes from the
// server-side form settings (lib/forms.ts) and caller tags pass only if they are on
// the allow-list there. Everything else a caller sends is dropped.
// ============================================================

import { NextRequest, NextResponse } from 'next/server'
import { captureLeadToGHL, fireInboundWebhook, type LeadCaptureData } from '@/lib/ghl'
import { FORM_CONFIGS, allowedCallerTags, tagValue } from '@/lib/forms'
import { checkRateLimit, clientIp } from '@/lib/rate-limit'

// CORS headers for cross-origin embeds
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Rocket-Form-ID',
}

// Handle preflight requests
export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: corsHeaders })
}

// Validate email format
function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
}

// Validate phone format (basic)
function isValidPhone(phone: string): boolean {
  // Allow various formats: +1234567890, (123) 456-7890, 123-456-7890, etc.
  const cleaned = phone.replace(/[\s\-\(\)\.]/g, '')
  return /^\+?\d{10,15}$/.test(cleaned)
}

const RATE_LIMIT = 10 // requests per window, per IP, per instance (lib/rate-limit.ts)
const RATE_WINDOW = 60 * 1000 // 1 minute

/** A short plain-text field from the body, or undefined. */
function text(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined
  const t = v.trim().slice(0, max)
  return t || undefined
}

export async function POST(request: NextRequest) {
  try {
    // Check rate limit
    if (!checkRateLimit('leads', clientIp(request), RATE_LIMIT, RATE_WINDOW)) {
      return NextResponse.json(
        { success: false, error: 'Too many requests. Please try again later.' },
        { status: 429, headers: corsHeaders }
      )
    }

    // Parse request body
    const body = await request.json()

    // Extract and validate fields. workflowId and tags from the body are NOT trusted (see top of file).
    const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
    const firstName = text(b.firstName, 80)
    const lastName = text(b.lastName, 80)
    const name = text(b.name, 160)
    const email = typeof b.email === 'string' ? b.email.trim().slice(0, 254) : undefined
    const phone = text(b.phone, 32)
    const formId = tagValue(b.formId, 60)
    const source = tagValue(b.source, 80)
    const utmSource = tagValue(b.utmSource, 60)
    const utmMedium = tagValue(b.utmMedium, 60)
    const utmCampaign = tagValue(b.utmCampaign, 60)
    const customFields =
      b.customFields && typeof b.customFields === 'object' && !Array.isArray(b.customFields)
        ? (b.customFields as Record<string, string>)
        : undefined

    let pagePath: string | undefined
    if (typeof b.pageUrl === 'string') {
      try {
        pagePath = tagValue(new URL(b.pageUrl).pathname, 120)
      } catch {
        pagePath = undefined
      }
    }

    const { kept: callerTags, dropped } = allowedCallerTags(b.tags)
    if (dropped > 0) {
      console.warn(`[leads] dropped ${dropped} tag(s) not on the allow-list (lib/forms.ts), form=${formId || '-'}`)
    }
    if (b.workflowId) {
      console.warn(`[leads] ignored a workflowId sent by the caller, form=${formId || '-'}; workflows come from FORM_CONFIGS`)
    }
    const workflowId = formId && Object.hasOwn(FORM_CONFIGS, formId) ? FORM_CONFIGS[formId].workflowId : undefined

    // Validate required field: email
    if (!email || !isValidEmail(email)) {
      return NextResponse.json(
        { success: false, error: 'Valid email address is required' },
        { status: 400, headers: corsHeaders }
      )
    }

    // Validate phone if provided
    if (phone && !isValidPhone(phone)) {
      return NextResponse.json(
        { success: false, error: 'Invalid phone number format' },
        { status: 400, headers: corsHeaders }
      )
    }

    // Parse name into first/last if only name provided
    let parsedFirstName = firstName
    let parsedLastName = lastName

    if (name && !firstName && !lastName) {
      const nameParts = name.trim().split(/\s+/)
      parsedFirstName = nameParts[0]
      parsedLastName = nameParts.slice(1).join(' ') || undefined
    }

    // Build the lead data
    const leadData: LeadCaptureData = {
      firstName: parsedFirstName,
      lastName: parsedLastName,
      email: email.toLowerCase().trim(),
      phone: phone?.replace(/[\s\-\(\)\.]/g, ''),
      source: source || (formId ? `Rocket Form: ${formId}` : 'Rocket Form'),
      tags: [
        ...callerTags,
        formId ? `form:${formId}` : undefined,
        pagePath ? `page:${pagePath}` : undefined,
      ].filter(Boolean) as string[],
      workflowId,
      customFields,
      utmSource,
      utmMedium,
      utmCampaign,
    }

    // Send to GHL
    const result = await captureLeadToGHL(leadData)

    if (!result.success) {
      console.error('GHL lead capture failed:', result.error)
      return NextResponse.json(
        { success: false, error: 'Failed to submit form. Please try again.' },
        { status: 500, headers: corsHeaders }
      )
    }

    const contactId = result.data?.contact?.id

    // Fire universal inbound webhook (non-blocking)
    void fireInboundWebhook({
      contactId,
      email: leadData.email,
      firstName: leadData.firstName,
      lastName: leadData.lastName,
      phone: leadData.phone,
      source: leadData.source,
      tags: leadData.tags,
      tool: callerTags.find((t) => t.startsWith('tool:'))?.replace('tool:', '') || null,
      timestamp: new Date().toISOString(),
    })

    // Success response
    return NextResponse.json(
      {
        success: true,
        message: 'Thank you! We\'ll be in touch soon.',
        contactId,
      },
      { status: 200, headers: corsHeaders }
    )
  } catch (error) {
    console.error('Lead API error:', error)
    return NextResponse.json(
      { success: false, error: 'An unexpected error occurred' },
      { status: 500, headers: corsHeaders }
    )
  }
}
