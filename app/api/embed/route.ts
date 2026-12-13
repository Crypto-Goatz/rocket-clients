// ============================================================
// Form Embed API - Returns Form Configuration
// ============================================================
// Provides dynamic form configuration with custom values
// Can be used to personalize forms per location
// ============================================================

import { NextRequest, NextResponse } from 'next/server'
import { getCustomValues } from '@/lib/ghl'
import { FORM_CONFIGS, publicFormConfig, PUBLIC_CUSTOM_VALUE_KEYS } from '@/lib/forms'

// CORS headers for cross-origin access
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Cache-Control': 'public, max-age=300', // Cache for 5 minutes
}

// Handle preflight
export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: corsHeaders })
}

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url)
    const formId = searchParams.get('formId') || 'default'
    const includeCustomValues = searchParams.get('includeCustomValues') === 'true'

    // Get base config
    const config = Object.hasOwn(FORM_CONFIGS, formId) ? FORM_CONFIGS[formId] : FORM_CONFIGS['default']

    // Build response
    const response: Record<string, unknown> = {
      formId,
      ...publicFormConfig(config),
      apiUrl: `${process.env.NEXT_PUBLIC_APP_URL || 'https://rocketclients.com'}/api/leads`,
    }

    // Optionally include custom values for personalization — only the keys listed in
    // PUBLIC_CUSTOM_VALUE_KEYS (lib/forms.ts). Every other custom value of the location stays server-side.
    if (includeCustomValues) {
      const customValuesResult = await getCustomValues()
      if (customValuesResult.success && customValuesResult.data?.customValues) {
        // Convert custom values to a usable format
        const customValues: Record<string, string> = {}
        for (const cv of customValuesResult.data.customValues) {
          // Convert name to camelCase key
          const key = cv.name.toLowerCase().replace(/[^a-z0-9]+(.)/g, (_, chr) => chr.toUpperCase())
          if (PUBLIC_CUSTOM_VALUE_KEYS.has(key)) customValues[key] = cv.value
        }
        response.customValues = customValues
      }
    }

    return NextResponse.json(response, { headers: corsHeaders })
  } catch (error) {
    console.error('Form embed API error:', error)
    return NextResponse.json(
      { error: 'Failed to load form configuration' },
      { status: 500, headers: corsHeaders }
    )
  }
}
