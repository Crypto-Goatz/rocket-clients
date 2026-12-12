import { supabaseAdmin } from '@/lib/supabase'

/**
 * THE CRM FLOOR (owner ruling 2026-12-12): plans under $97/mo are not offered here, and a CRM
 * sub-account comes only with a plan of $97/mo or more. Every plan sold here includes the base CRM, so:
 *   - the public plan list (/api/features, /pricing) shows only plans at or above this floor,
 *   - checkout refuses a selection whose monthly total is below it,
 *   - the Stripe webhook creates a sub-account only for a paid (not trialing) plan at or above it.
 * Rows below the floor stay in the table and in Stripe, so anyone already subscribed still resolves.
 */
export const MIN_CRM_PLAN_CENTS = 9700

export interface Feature {
  feature_key: string
  name: string
  description: string | null
  category: string | null
  price_cents: number
  stripe_product_id: string
  stripe_price_id: string
  is_bundle: boolean
  included_features: string[]
  trial_days: number
  sort_order: number
  highlight: boolean
  popular: boolean
}

export async function listFeatures(): Promise<Feature[]> {
  const { data, error } = await supabaseAdmin
    .from('rocket_clients_features')
    .select('*')
    .eq('is_active', true)
    .order('sort_order', { ascending: true })
  if (error) throw error
  return (data ?? []) as Feature[]
}

export async function getFeaturesByKeys(keys: string[]): Promise<Feature[]> {
  if (!keys.length) return []
  const { data, error } = await supabaseAdmin
    .from('rocket_clients_features')
    .select('*')
    .in('feature_key', keys)
    .eq('is_active', true)
  if (error) throw error
  return (data ?? []) as Feature[]
}

export async function getFeatureByKey(key: string): Promise<Feature | null> {
  const { data, error } = await supabaseAdmin
    .from('rocket_clients_features')
    .select('*')
    .eq('feature_key', key)
    .eq('is_active', true)
    .maybeSingle()
  if (error) throw error
  return (data as Feature) ?? null
}
