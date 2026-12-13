import { createHmac, randomBytes } from 'crypto';
import { WebhookEnvelope, WebhookSource } from '@pipeline/contracts';

interface SimConfig {
  url: string;
  totalOrders: number;
  ordersPerSecond: number;
  duplicateRate: number;
  outOfOrderRate: number;
  dropRate: number;
  rxDeniedRate: number;
  cancelRate: number;
  speed: number;
  baskAuthMode: 'shared_secret' | 'hmac_sha256';
  baskSecret: string;
  carrierSecret: string;
}

interface PharmacyProfile {
  id: string;
  fulfillMedianHours: number;
  fulfillSigma: number;
  shipMedianHours: number;
  dropMultiplier: number;
}

const PHARMACY_PROFILES: PharmacyProfile[] = [
  { id: 'ph_northline', fulfillMedianHours: 6, fulfillSigma: 0.35, shipMedianHours: 14, dropMultiplier: 0.5 },
  { id: 'ph_cascade', fulfillMedianHours: 8, fulfillSigma: 0.4, shipMedianHours: 18, dropMultiplier: 0.5 },
  { id: 'ph_heartland', fulfillMedianHours: 16, fulfillSigma: 0.45, shipMedianHours: 28, dropMultiplier: 1.0 },
  { id: 'ph_redwood', fulfillMedianHours: 30, fulfillSigma: 0.5, shipMedianHours: 52, dropMultiplier: 1.5 }, // Frequently breaches 24h/48h SLA
  { id: 'ph_summit', fulfillMedianHours: 36, fulfillSigma: 0.65, shipMedianHours: 60, dropMultiplier: 2.5 }, // Slow + flaky (drops events)
];

// Weighted US state distribution for realistic /metrics/orders-by-state charts
const WEIGHTED_STATES = [
  'CA', 'CA', 'CA', 'TX', 'TX', 'TX', 'FL', 'FL', 'NY', 'NY',
  'OR', 'WA', 'IL', 'CO', 'NC', 'GA', 'AZ', 'PA', 'OH', 'MA',
];

const SKUS = ['SEMA-2.5', 'SEMA-5.0', 'TIRZ-5.0', 'TIRZ-10.0', 'NAD-100'];

function parseArgs(): SimConfig {
  const args = process.argv.slice(2);
  const get = (flag: string, fallback: string) => {
    const idx = args.indexOf(flag);
    return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
  };

  return {
    url: get('--url', 'http://localhost:3000'),
    totalOrders: Number(get('--total-orders', get('--orders', '25'))),
    ordersPerSecond: Number(get('--orders-per-second', '5')),
    duplicateRate: Number(get('--duplicate-rate', '0.08')),
    outOfOrderRate: Number(get('--out-of-order-rate', '0.10')),
    dropRate: Number(get('--drop-rate', '0.05')),
    rxDeniedRate: Number(get('--rx-denied-rate', '0.04')),
    cancelRate: Number(get('--cancel-rate', '0.04')),
    speed: Number(get('--speed', '1000')),
    baskAuthMode: get('--auth-mode', 'shared_secret') as 'shared_secret' | 'hmac_sha256',
    baskSecret: get('--bask-secret', process.env.BASK_WEBHOOK_SECRETS?.split(',')[0] ?? 'bask_sec_current_dev_value'),
    carrierSecret: get('--carrier-secret', process.env.CARRIER_WEBHOOK_SECRETS?.split(',')[0] ?? 'carrier_sec_current_dev_value'),
  };
}

/** Box-Muller transform for realistic right-skewed log-normal stage durations (hours) */
function sampleLogNormalHours(medianHours: number, sigma: number): number {
  const u1 = Math.max(1e-9, Math.random());
  const u2 = Math.random();
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  return Math.max(0.1, medianHours * Math.exp(sigma * z));
}

interface ScheduledWebhook {
  source: WebhookSource;
  payload: WebhookEnvelope;
}

function buildOrderEvents(idx: number, cfg: SimConfig): ScheduledWebhook[] {
  const suffix = randomBytes(3).toString('hex').toUpperCase();
  const orderId = `ord_sim_${idx}_${suffix}`;
  const patientId = `pat_sim_${idx}_${suffix}`;
  const pharmacy = PHARMACY_PROFILES[idx % PHARMACY_PROFILES.length];
  const shipState = WEIGHTED_STATES[Math.floor(Math.random() * WEIGHTED_STATES.length)];
  const sku = SKUS[idx % SKUS.length];
  const tracking = `94055112062844${String(100000 + idx)}`;

  const patient = {
    id: patientId,
    email: `patient.${patientId.toLowerCase()}@example.test`,
    phone: `+155501${String(idx % 100).padStart(2, '0')}`,
    full_name: `Synthetic Patient ${idx}`,
  };

  // Anchor order creation ~7 days in the past so completed & stuck timestamps are realistic
  let cursorMs = Date.now() - 7 * 24 * 3600 * 1000 + Math.floor(Math.random() * 12 * 3600 * 1000);
  const advance = (hours: number) => {
    cursorMs += Math.round(hours * 3600 * 1000);
    return new Date(cursorMs).toISOString();
  };

  const events: ScheduledWebhook[] = [
    {
      source: 'bask',
      payload: {
        event: 'order.created',
        occurred_at: new Date(cursorMs).toISOString(),
        data: { id: orderId, status: 'created', ship_state: shipState, patient, items: [{ sku, qty: 1 }] },
      },
    },
    {
      source: 'bask',
      payload: {
        event: 'order.updated',
        occurred_at: advance(sampleLogNormalHours(2.0, 0.5)),
        data: { id: orderId, status: 'intake_reviewed', ship_state: shipState, patient },
      },
    },
  ];

  // Terminal clinical denial after review
  if (Math.random() < cfg.rxDeniedRate) {
    events.push({
      source: 'bask',
      payload: {
        event: 'order.updated',
        occurred_at: advance(sampleLogNormalHours(1.5, 0.4)),
        data: { id: orderId, status: 'rx_denied', ship_state: shipState, patient },
      },
    });
    return events;
  }

  events.push({
    source: 'bask',
    payload: {
      event: 'prescription.created',
      occurred_at: advance(sampleLogNormalHours(5.0, 0.5)),
      data: { id: orderId, status: 'prescribed', ship_state: shipState, patient },
    },
  });

  // Terminal cancellation before pharmacy dispatch
  if (Math.random() < cfg.cancelRate) {
    events.push({
      source: 'bask',
      payload: {
        event: 'order.updated',
        occurred_at: advance(sampleLogNormalHours(1.0, 0.3)),
        data: { id: orderId, status: 'cancelled', ship_state: shipState, patient },
      },
    });
    return events;
  }

  events.push({
    source: 'bask',
    payload: {
      event: 'order.updated',
      occurred_at: advance(sampleLogNormalHours(1.0, 0.4)),
      data: { id: orderId, status: 'sent_to_pharmacy', pharmacy_id: pharmacy.id, ship_state: shipState, patient },
    },
  });

  // Drop remaining stages to create genuine in-flight "stuck" orders past SLA
  if (Math.random() < cfg.dropRate * pharmacy.dropMultiplier) {
    return events;
  }

  events.push({
    source: 'bask',
    payload: {
      event: 'order.updated',
      occurred_at: advance(sampleLogNormalHours(pharmacy.fulfillMedianHours, pharmacy.fulfillSigma)),
      data: { id: orderId, status: 'fulfilled', pharmacy_id: pharmacy.id, ship_state: shipState, patient },
    },
  });

  events.push({
    source: 'bask',
    payload: {
      event: 'order.shipped',
      occurred_at: advance(sampleLogNormalHours(pharmacy.shipMedianHours, 0.4)),
      data: {
        id: orderId,
        status: 'shipped',
        pharmacy_id: pharmacy.id,
        ship_state: shipState,
        carrier: 'USPS',
        tracking_number: tracking,
        patient,
      },
    },
  });

  events.push({
    source: 'carrier',
    payload: {
      event: 'shipment.delivered',
      occurred_at: advance(sampleLogNormalHours(72, 0.35)),
      data: {
        id: orderId,
        status: 'delivered',
        pharmacy_id: pharmacy.id,
        ship_state: shipState,
        carrier: 'USPS',
        tracking_number: tracking,
        patient,
      },
    },
  });

  return events;
}

function applyOutOfOrder(events: ScheduledWebhook[], rate: number): ScheduledWebhook[] {
  const copy = [...events];
  for (let i = 0; i < copy.length - 1; i++) {
    if (Math.random() < rate) {
      const swapWith = Math.min(copy.length - 1, i + 1 + Math.floor(Math.random() * 2));
      [copy[i], copy[swapWith]] = [copy[swapWith], copy[i]];
    }
  }
  return copy;
}

async function sendWebhook(
  cfg: SimConfig,
  item: ScheduledWebhook,
): Promise<{ status: number; duplicate: boolean }> {
  const rawBody = JSON.stringify(item.payload);
  const headers: Record<string, string> = { 'content-type': 'application/json' };

  if (item.source === 'bask' && cfg.baskAuthMode === 'shared_secret') {
    headers['x-bask-secret'] = cfg.baskSecret;
  } else {
    const secret = item.source === 'bask' ? cfg.baskSecret : cfg.carrierSecret;
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');
    headers['x-webhook-signature'] = `t=${ts},v1=${sig}`;
  }

  const res = await fetch(`${cfg.url}/webhooks/${item.source}`, {
    method: 'POST',
    headers,
    body: rawBody,
  });

  const body = (await res.json().catch(() => ({}))) as { duplicate?: boolean };
  return { status: res.status, duplicate: Boolean(body.duplicate) };
}

async function main() {
  const cfg = parseArgs();
  const intervalMs = Math.max(1, Math.round(1000 / cfg.ordersPerSecond));
  const stats = {
    orders: cfg.totalOrders,
    sent: 0,
    accepted: 0,
    duplicates: 0,
    errors: 0,
    stuckOrdersGenerated: 0,
    terminalOrdersGenerated: 0,
  };

  console.log('Simulator v2 starting:', {
    url: cfg.url,
    totalOrders: cfg.totalOrders,
    ordersPerSecond: cfg.ordersPerSecond,
    duplicateRate: cfg.duplicateRate,
    outOfOrderRate: cfg.outOfOrderRate,
    dropRate: cfg.dropRate,
    speed: `${cfg.speed}x`,
  });

  const tasks: Array<Promise<void>> = [];

  for (let i = 1; i <= cfg.totalOrders; i++) {
    const rawEvents = buildOrderEvents(i, cfg);
    const lastEvent = rawEvents[rawEvents.length - 1]?.payload;
    if (lastEvent?.data.status === 'sent_to_pharmacy') stats.stuckOrdersGenerated++;
    if (lastEvent?.data.status === 'rx_denied' || lastEvent?.data.status === 'cancelled') {
      stats.terminalOrdersGenerated++;
    }

    const ordered = applyOutOfOrder(rawEvents, cfg.outOfOrderRate);
    const stepDelayMs = Math.max(5, Math.round(5000 / Math.max(1, cfg.speed)));

    const orderTask = (async () => {
      for (const item of ordered) {
        const copies = Math.random() < cfg.duplicateRate ? [item, item] : [item];
        for (const delivery of copies) {
          stats.sent++;
          const res = await sendWebhook(cfg, delivery);
          if (res.status === 200) {
            if (res.duplicate) stats.duplicates++;
            else stats.accepted++;
          } else {
            stats.errors++;
          }
        }
        await new Promise((r) => setTimeout(r, stepDelayMs));
      }
    })();

    tasks.push(orderTask);
    await new Promise((r) => setTimeout(r, intervalMs));
  }

  await Promise.all(tasks);
  console.log('Simulator v2 complete:', stats);
  if (stats.errors > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});