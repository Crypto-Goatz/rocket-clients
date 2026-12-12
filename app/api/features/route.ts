import { NextResponse } from 'next/server'
import { listFeatures, MIN_CRM_PLAN_CENTS, type Feature } from '@/lib/features'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: corsHeaders })
}

/**
 * PUBLIC plan list. Since 2026-12-12 (owner ruling) it carries only plans at or above
 * MIN_CRM_PLAN_CENTS, and no trial length (a trial may appear in the Stripe checkout, not on public
 * pages). Single features below the floor are not offered for sale here; their names are still
 * returned in `feature_names` so a bundle card can say what it includes.
 */
function publicRow(f: Feature) {
  const { stripe_product_id: _p, stripe_price_id: _s, trial_days: _t, ...rest } = f
  return rest
}

export async function GET() {
  try {
    const rows = await listFeatures()
    const features = rows.filter(r => !r.is_bundle && r.price_cents >= MIN_CRM_PLAN_CENTS).map(publicRow)
    const bundles = rows.filter(r => r.is_bundle && r.price_cents >= MIN_CRM_PLAN_CENTS).map(publicRow)
    const feature_names = Object.fromEntries(rows.filter(r => !r.is_bundle).map(r => [r.feature_key, r.name]))
    return NextResponse.json({ features, bundles, feature_names }, { headers: corsHeaders })
  } catch (err) {
    console.error('GET /api/features failed:', err)
    return NextResponse.json({ error: 'Failed to load features' }, { status: 500, headers: corsHeaders })
  }
}
