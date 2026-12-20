// ─────────────────────────────────────────────────────────────────────────────
// Site configuration — the only two values you need to edit to go live.
// ─────────────────────────────────────────────────────────────────────────────

// Paste your Stripe Payment Link here (e.g. 'https://buy.stripe.com/xxxxxxxx').
// While this is left as the placeholder, the founding-membership buttons open a
// clean reservation modal instead of sending visitors to Stripe.
export const STRIPE_PAYMENT_LINK = 'https://buy.stripe.com/8x2aEY3T8fDN8hC788es000';

// Paste your free-sample signup endpoint here.
//   Formspree:  'https://formspree.io/f/xxxxxxx'
//   Buttondown: 'https://buttondown.com/api/emails/embed-subscribe/your-username'
// Leave empty to show the inline confirmation without sending anywhere.
export const FREE_SAMPLE_FORM_ENDPOINT = 'https://buttondown.com/api/emails/embed-subscribe/scottheron1981';

export const SITE_DOMAIN = 'getbuildoutbrief.com';
export const CONTACT_EMAIL = 'hello@getbuildoutbrief.com';
export const SAMPLE_CSV_URL = `${import.meta.env.BASE_URL}austin-commercial-permits-sample.csv`;
export const SAMPLE_CSV_FILENAME = 'austin-commercial-permits-sample.csv';

export const isStripeConfigured = () =>
  /^https:\/\//i.test(STRIPE_PAYMENT_LINK) && !STRIPE_PAYMENT_LINK.includes('PLACEHOLDER');
