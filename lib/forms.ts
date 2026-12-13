// ============================================================
// Lead forms: the ONE server-side source for form settings
// ============================================================
// /api/embed serves the public part of these settings; /api/leads takes the
// workflow and the allowed tags from here. A form submission can never name
// its own CRM workflow or its own tags — the server decides both.
// ============================================================

import { TOOLS } from '@/lib/tools'

export interface FormConfig {
  heading: string
  subheading: string
  buttonText: string
  successMessage: string
  showName: boolean
  showPhone: boolean
  showMessage: boolean
  nameRequired: boolean
  phoneRequired: boolean
  theme: string
  /** CRM workflow a submission of this form is enrolled in. Server-only: never sent to the browser. */
  workflowId?: string
  tags: string[]
}

export const FORM_CONFIGS: Record<string, FormConfig> = {
  // Default lead capture form
  'default': {
    heading: 'Get Started Today',
    subheading: 'Fill out the form and we\'ll be in touch shortly.',
    buttonText: 'Get Started',
    successMessage: 'Thank you! We\'ll be in touch soon.',
    showName: true,
    showPhone: true,
    showMessage: false,
    nameRequired: false,
    phoneRequired: false,
    theme: 'light',
    tags: ['website-lead'],
  },

  // Quick contact form
  'contact': {
    heading: 'Contact Us',
    subheading: 'Have a question? Send us a message.',
    buttonText: 'Send Message',
    successMessage: 'Message sent! We\'ll get back to you within 24 hours.',
    showName: true,
    showPhone: true,
    showMessage: true,
    nameRequired: true,
    phoneRequired: false,
    theme: 'light',
    tags: ['contact-form'],
  },

  // Quote request form
  'quote': {
    heading: 'Get Your Free Quote',
    subheading: 'Tell us about your project and we\'ll provide a custom quote.',
    buttonText: 'Request Quote',
    successMessage: 'Quote request received! Check your email for next steps.',
    showName: true,
    showPhone: true,
    showMessage: true,
    nameRequired: true,
    phoneRequired: true,
    theme: 'rocket',
    tags: ['quote-request', 'high-intent'],
  },

  // Newsletter signup
  'newsletter': {
    heading: 'Join Our Newsletter',
    subheading: 'Get the latest tips and updates delivered to your inbox.',
    buttonText: 'Subscribe',
    successMessage: 'You\'re subscribed! Check your inbox for a welcome email.',
    showName: false,
    showPhone: false,
    showMessage: false,
    nameRequired: false,
    phoneRequired: false,
    theme: 'light',
    tags: ['newsletter'],
  },

  // Free consultation
  'consultation': {
    heading: 'Book Your Free Consultation',
    subheading: 'Schedule a call with our team to discuss your needs.',
    buttonText: 'Book Now',
    successMessage: 'Thanks {{first_name}}! We\'ll call you within 24 hours to schedule.',
    showName: true,
    showPhone: true,
    showMessage: true,
    nameRequired: true,
    phoneRequired: true,
    theme: 'rocket',
    tags: ['consultation', 'high-intent'],
  },

  // Lead magnet download
  'download': {
    heading: 'Download Your Free Guide',
    subheading: 'Enter your email to get instant access.',
    buttonText: 'Download Now',
    successMessage: 'Check your email for the download link!',
    showName: true,
    showPhone: false,
    showMessage: false,
    nameRequired: false,
    phoneRequired: false,
    theme: 'light',
    tags: ['lead-magnet', 'download'],
  },
}

/** The browser-safe part of a form's settings (no workflow id). */
export function publicFormConfig(config: FormConfig): Omit<FormConfig, 'workflowId'> {
  const { workflowId: _w, ...rest } = config
  return rest
}

/**
 * Tags a submission may carry. Anything else a caller sends is dropped.
 * = every form's own tags + the resource-page form's tags (components/LeadCaptureForm.tsx).
 */
const ALLOWED_CALLER_TAGS = new Set<string>([
  ...Object.values(FORM_CONFIGS).flatMap((c) => c.tags),
  'resource-lead',
  'rocketclients-resources',
  ...TOOLS.map((t) => `tool:${t.slug}`),
])

export function allowedCallerTags(tags: unknown): { kept: string[]; dropped: number } {
  if (!Array.isArray(tags)) return { kept: [], dropped: 0 }
  const kept: string[] = []
  let dropped = 0
  for (const t of tags) {
    if (typeof t === 'string' && ALLOWED_CALLER_TAGS.has(t)) {
      if (!kept.includes(t)) kept.push(t)
    } else {
      dropped++
    }
  }
  return { kept, dropped }
}

/** A caller-supplied value made safe to sit after a fixed tag prefix (form:, page:, source:, utm_*:). */
export function tagValue(value: unknown, max = 60): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = value.replace(/[^A-Za-z0-9 _.:\/&+-]/g, '').replace(/\s+/g, ' ').trim().slice(0, max)
  return cleaned || undefined
}

/** Custom values of the house CRM location that /api/embed may hand to a browser. Nothing else leaves. */
export const PUBLIC_CUSTOM_VALUE_KEYS = new Set<string>(['businessCardCompany'])
