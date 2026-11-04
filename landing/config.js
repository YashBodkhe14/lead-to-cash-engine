// Edit this file for your own deployment. In demo mode the defaults below just work.
window.L2C = {
  // Where the n8n webhooks live. Production example: https://automation.yourdomain.com/webhook
  WEBHOOK_BASE: 'http://localhost:5678/webhook',
  // Your Meta pixel (dataset) id. Leave empty to run with a harmless stub (demo mode).
  PIXEL_ID: '',
  // ---- demo-only (used by demo.html, never put real secrets here) ----
  MOCK_URL: 'http://localhost:4010',
  DEMO_STRIPE_SECRET: 'whsec_demo',
  DEMO_ADMIN_KEY: 'change-me',
};
