// ============================================================
// Stripe Webhook Handler for RocketClients
// Processes checkout, subscription updates, and cancellations
// ============================================================

import { NextRequest, NextResponse } from 'next/server'
import { headers } from 'next/headers'
import Stripe from 'stripe'
import { getStripe } from '@/lib/stripe'
import { supabaseAdmin, logActivity } from '@/lib/supabase'
import { createSubAccount, fireInboundWebhook } from '@/lib/ghl'
import { MIN_CRM_PLAN_CENTS } from '@/lib/features'

export async function POST(req: NextRequest) {
  try {
    const body = await req.text()
    const headersList = await headers()
    const sig = headersList.get('stripe-signature')
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET

    if (!sig) {
      return NextResponse.json({ error: 'No signature' }, { status: 400 })
    }
    if (!webhookSecret) {
      return NextResponse.json({ error: 'Webhook secret not configured' }, { status: 500 })
    }

    let event: Stripe.Event
    const stripe = getStripe()

    try {
      event = stripe.webhooks.constructEvent(body, sig, webhookSecret)
    } catch (err) {
      console.error('Webhook signature verification failed:', err)
      return NextResponse.json({ error: 'Invalid signature' }, { status: 400 })
    }

    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object as Stripe.Checkout.Session
        await handleCheckoutComplete(session)
        break
      }
      case 'customer.subscription.updated': {
        const subscription = event.data.object as Stripe.Subscription
        await handleSubscriptionUpdated(subscription)
        break
      }
      case 'customer.subscription.deleted': {
        const subscription = event.data.object as Stripe.Subscription
        await handleSubscriptionCancelled(subscription)
        break
      }
      case 'invoice.payment_failed': {
        const invoice = event.data.object as Stripe.Invoice
        await handlePaymentFailed(invoice)
        break
      }
      default:
        console.log(`Unhandled event type: ${event.type}`)
    }

    return NextResponse.json({ received: true })
  } catch (error) {
    console.error('Webhook error:', error)
    return NextResponse.json({ error: 'Webhook handler failed' }, { status: 500 })
  }
}

// ============================================================
// checkout.session.completed — The critical flow
// ============================================================

async function handleCheckoutComplete(session: Stripe.Checkout.Session) {
  const clientId = session.metadata?.client_id
  if (!clientId) {
    console.error('No client_id in checkout session metadata')
    return
  }

  // Get the client record
  const { data: client } = await supabaseAdmin
    .from('clients')
    .select('*')
    .eq('id', clientId)
    .single()

  if (!client) {
    console.error('Client not found:', clientId)
    return
  }

  // Is this a plan that may carry a CRM sub-account? (see crmGate)
  // A failed subscription read THROWS: the route answers 500 and Stripe retries this event. It must not be
  // turned into 'deferred' — a paid plan that is already active never produces the status change a deferred
  // client otherwise waits for. Nothing has been written yet, so the retry starts clean.
  let gate: { ok: boolean; reason: string } = { ok: false, reason: 'no subscription on the checkout session' }
  if (typeof session.subscription === 'string') {
    gate = crmGate(await getStripe().subscriptions.retrieve(session.subscription))
  }

  // Activate client in Supabase
  const meta: Record<string, unknown> = {
    ...(client.metadata as object),
    stripe_subscription_id: session.subscription,
    stripe_customer_id: session.customer,
    activated_at: new Date().toISOString(),
    // 'deferred' = created later by provisionIfDeferred once the plan is paid and at/above the floor
    crm_provision: gate.ok ? undefined : { state: 'deferred', reason: gate.reason, at: new Date().toISOString() },
  }
  await supabaseAdmin
    .from('clients')
    .update({ status: 'active', metadata: meta } as never)
    .eq('id', clientId)

  // Create CRM sub-account — only for a paid plan at or above the floor, and never a second one
  // (a redelivered event finds the location already stored).
  let ghlLocationId: string | null = (client as ClientRow).ghl_location_id || null
  if (gate.ok && !ghlLocationId) {
    ghlLocationId = await provisionCrm(client as ClientRow)
    if (!ghlLocationId) {
      // Creation failed on a plan that qualifies: leave it 'deferred' so the next subscription update retries it.
      await supabaseAdmin
        .from('clients')
        .update({
          metadata: {
            ...meta,
            crm_provision: { state: 'deferred', reason: 'creation failed at checkout; see logs', at: new Date().toISOString() },
          },
        } as never)
        .eq('id', clientId)
    }
  } else if (!gate.ok) {
    console.log(`[crm] sub-account not created at checkout for client ${clientId}: ${gate.reason}`)
  }

  // The Stripe customer is created by Checkout itself (since 2026-12-13): fill in the name and phone the
  // checkout form collected where Checkout left them empty, and label it. Best effort: never fails the event.
  if (typeof session.customer === 'string') {
    try {
      const settings = (client.settings as Record<string, unknown>) || {}
      const existing = await getStripe().customers.retrieve(session.customer)
      const has = existing && !('deleted' in existing && existing.deleted) ? (existing as Stripe.Customer) : null
      await getStripe().customers.update(session.customer, {
        ...(has && !has.name && client.name ? { name: client.name } : {}),
        ...(has && !has.phone && client.phone ? { phone: client.phone } : {}),
        metadata: {
          source: 'rocketclients_checkout',
          client_id: clientId,
          features: Array.isArray(settings.enabled_features) ? (settings.enabled_features as string[]).join(',') : '',
          bundle_id: typeof settings.bundle_id === 'string' ? settings.bundle_id : '',
        },
      })
    } catch (err) {
      console.error('[stripe] customer details not updated after checkout:', err)
    }
  }

  // Fire webhook to CRM
  void fireInboundWebhook({
    event: 'checkout_completed',
    client_id: clientId,
    email: client.email,
    name: client.name,
    ghl_location_id: ghlLocationId,
    stripe_subscription_id: session.subscription,
    features: (client.settings as Record<string, unknown>)?.enabled_features || [],
    timestamp: new Date().toISOString(),
  })

  // Log activity
  await logActivity({
    client_id: clientId,
    user_id: null,
    user_email: client.email,
    api_key_id: null,
    action: 'subscription_activated',
    resource_type: 'subscription',
    resource_id: session.subscription as string,
    description: 'Subscription activated after checkout',
    metadata: {
      checkout_session_id: session.id,
      amount: session.amount_total,
      ghl_location_id: ghlLocationId,
    },
    ip_address: null,
    user_agent: null,
  })
}

// ============================================================
// customer.subscription.updated
// ============================================================

async function handleSubscriptionUpdated(subscription: Stripe.Subscription) {
  const { data: client } = await supabaseAdmin
    .from('clients')
    .select('id, settings')
    .eq('metadata->>stripe_subscription_id', subscription.id)
    .single()

  if (!client) return

  // A sub-account deferred at checkout (trialing, unpaid, below the floor, or a failed create) is created on the
  // first subscription update that finds the plan active at or above the floor — whether or not the status changed.
  await provisionIfDeferred(client.id, subscription)

  // Extract features from subscription item metadata
  const features: string[] = []
  for (const item of subscription.items.data) {
    const featureId = item.price.metadata?.feature_id
    if (featureId) features.push(featureId)
  }

  // Calculate monthly price
  const monthlyPrice = subscription.items.data.reduce((sum, item) => {
    return sum + ((item.price.unit_amount || 0) / 100)
  }, 0)

  await supabaseAdmin
    .from('clients')
    .update({
      settings: {
        ...(client.settings as object),
        enabled_features: features.length > 0
          ? features
          : (client.settings as Record<string, unknown>)?.enabled_features,
      },
      monthly_revenue: monthlyPrice,
    } as never)
    .eq('id', client.id)

  await logActivity({
    client_id: client.id,
    user_id: null,
    user_email: null,
    api_key_id: null,
    action: 'subscription_updated',
    resource_type: 'subscription',
    resource_id: subscription.id,
    description: 'Subscription plan updated',
    metadata: { features, monthly_price: monthlyPrice, status: subscription.status },
    ip_address: null,
    user_agent: null,
  })
}

// ============================================================
// The CRM floor: who may get a CRM sub-account
// ============================================================

type ClientRow = {
  id: string
  name: string
  email: string | null
  phone: string | null
  timezone: string | null
  ghl_location_id: string | null
  metadata: unknown
}

/** Monthly list total of a subscription, in cents (non-monthly intervals normalised to a month). */
function monthlyListCents(sub: Stripe.Subscription): number {
  return sub.items.data.reduce((sum, item) => {
    const unit = item.price.unit_amount ?? 0
    const qty = item.quantity ?? 1
    const rec = item.price.recurring
    if (!rec) return sum
    const every = rec.interval_count || 1
    const perMonth =
      rec.interval === 'month' ? unit / every
      : rec.interval === 'year' ? unit / (12 * every)
      : rec.interval === 'week' ? (unit * 52) / (12 * every)
      : (unit * 365) / (12 * every)
    return sum + perMonth * qty
  }, 0)
}

/**
 * A CRM sub-account only for a PAID plan of $97/mo or more (owner ruling 2026-12-12). A trialing or
 * unpaid subscription is deferred, not refused: the sub-account is created by the first subscription
 * update that finds it active (provisionIfDeferred).
 */
function crmGate(sub: Stripe.Subscription): { ok: boolean; reason: string } {
  const cents = Math.round(monthlyListCents(sub))
  if (cents < MIN_CRM_PLAN_CENTS) {
    return { ok: false, reason: `plan is $${(cents / 100).toFixed(2)}/mo, below the $${MIN_CRM_PLAN_CENTS / 100}/mo CRM floor` }
  }
  if (sub.status !== 'active') {
    return { ok: false, reason: `subscription is ${sub.status}; the CRM sub-account is created when it becomes active` }
  }
  return { ok: true, reason: '' }
}

/**
 * Create the deferred CRM sub-account for a client, once its subscription qualifies (crmGate).
 * Only a client marked 'deferred' with no location is touched (clients from before 2026-12-12 carry no marker).
 * The marker is CLAIMED atomically (deferred -> creating) before anything is created, so two Stripe events
 * arriving together cannot both create a location.
 */
async function provisionIfDeferred(clientId: string, subscription: Stripe.Subscription) {
  const { data: full } = await supabaseAdmin
    .from('clients')
    .select('*')
    .eq('id', clientId)
    .single()
  const row = full as ClientRow | null
  const meta = ((row?.metadata as Record<string, unknown> | null) || {}) as Record<string, unknown>
  const marker = meta.crm_provision as { state?: string } | undefined
  if (!row || row.ghl_location_id || marker?.state !== 'deferred') return

  const gate = crmGate(subscription)
  if (!gate.ok) {
    console.log(`[crm] sub-account still not created for client ${row.id}: ${gate.reason}`)
    return
  }

  const { data: claimed } = await supabaseAdmin
    .from('clients')
    .update({ metadata: { ...meta, crm_provision: { state: 'creating', at: new Date().toISOString() } } } as never)
    .eq('id', row.id)
    .eq('metadata->crm_provision->>state', 'deferred')
    .select('id')
  if (!claimed || claimed.length === 0) return // another event claimed it first

  const loc = await provisionCrm(row)
  await supabaseAdmin
    .from('clients')
    .update({
      metadata: {
        ...meta,
        crm_provision: loc
          ? { state: 'created_on_activation', at: new Date().toISOString() }
          : { state: 'deferred', reason: 'creation failed; retried on the next subscription update', at: new Date().toISOString() },
      },
    } as never)
    .eq('id', row.id)
}

/** Create the CRM sub-account and store its id. Returns the location id, or null on failure (logged). */
async function provisionCrm(client: ClientRow): Promise<string | null> {
  try {
    const subAccountResult = await createSubAccount({
      name: client.name,
      email: client.email || '',
      phone: client.phone || undefined,
      timezone: client.timezone || 'America/New_York',
    })

    if (subAccountResult.success && subAccountResult.data?.location) {
      const id = (subAccountResult.data.location as Record<string, string>).id || null
      if (id) {
        await supabaseAdmin
          .from('clients')
          .update({ ghl_location_id: id } as never)
          .eq('id', client.id)
      }
      return id
    }
    console.error('CRM sub-account creation failed:', subAccountResult.error)
  } catch (err) {
    console.error('CRM sub-account creation error:', err)
  }
  return null
}

// ============================================================
// customer.subscription.deleted
// ============================================================

async function handleSubscriptionCancelled(subscription: Stripe.Subscription) {
  const { data: client } = await supabaseAdmin
    .from('clients')
    .select('id')
    .eq('metadata->>stripe_subscription_id', subscription.id)
    .single()

  if (!client) return

  await supabaseAdmin
    .from('clients')
    .update({ status: 'paused' } as never)
    .eq('id', client.id)

  await logActivity({
    client_id: client.id,
    user_id: null,
    user_email: null,
    api_key_id: null,
    action: 'subscription_cancelled',
    resource_type: 'subscription',
    resource_id: subscription.id,
    description: 'Subscription cancelled',
    metadata: { cancelled_at: new Date().toISOString() },
    ip_address: null,
    user_agent: null,
  })
}

// ============================================================
// invoice.payment_failed
// ============================================================

async function handlePaymentFailed(invoice: Stripe.Invoice) {
  if (!invoice.customer) return

  const { data: client } = await supabaseAdmin
    .from('clients')
    .select('id')
    .eq('metadata->>stripe_customer_id', invoice.customer)
    .single()

  if (!client) return

  console.error('Payment failed for client:', client.id, 'Invoice:', invoice.id)

  await logActivity({
    client_id: client.id,
    user_id: null,
    user_email: null,
    api_key_id: null,
    action: 'payment_failed',
    resource_type: 'invoice',
    resource_id: invoice.id,
    description: `Payment failed — $${((invoice.amount_due || 0) / 100).toFixed(2)}`,
    metadata: {
      invoice_id: invoice.id,
      amount: (invoice.amount_due || 0) / 100,
      attempt_count: invoice.attempt_count,
    },
    ip_address: null,
    user_agent: null,
  })
}
