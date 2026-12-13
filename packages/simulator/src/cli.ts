import { createHmac, randomBytes } from 'crypto';
import { WebhookEnvelope, WebhookSource } from '@pipeline/contracts';

interface SimConfig {
  url: string;
  orders: number;
  duplicateRate: number;
  baskAuthMode: 'shared_secret' | 'hmac_sha256';
  baskSecret: string;
  carrierSecret: string;
  delayMs: number;
}

function parseArgs(): SimConfig {
  const args = process.argv.slice(2);
  const get = (flag: string, fallback: string) => {
    const idx = args.indexOf(flag);
    return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
  };

  return {
    url: get('--url', 'http://localhost:3000'),
    orders: Number(get('--orders', '10')),
    duplicateRate: Number(get('--duplicate-rate', '0.2')),
    baskAuthMode: get('--auth-mode', 'shared_secret') as 'shared_secret' | 'hmac_sha256',
    baskSecret: get('--bask-secret', process.env.BASK_WEBHOOK_SECRETS?.split(',')[0] ?? 'bask_sec_current_dev_value'),
    carrierSecret: get('--carrier-secret', process.env.CARRIER_WEBHOOK_SECRETS?.split(',')[0] ?? 'carrier_sec_current_dev_value'),
    delayMs: Number(get('--delay-ms', '20')),
  };
}

const PHARMACIES = ['ph_northline', 'ph_cascade', 'ph_heartland', 'ph_redwood', 'ph_summit'];
const STATES = ['CA', 'TX', 'NY', 'FL', 'OR', 'WA'];
const SKUS = ['SEMA-2.5', 'TIRZ-5.0', 'NAD-100'];

function buildLifecycleEvents(orderIdx: number): Array<{ source: WebhookSource; payload: WebhookEnvelope }> {
  const suffix = randomBytes(3).toString('hex').toUpperCase();
  const orderId = `ord_${orderIdx}_${suffix}`;
  const patientId = `pat_${orderIdx}_${suffix}`;
  const pharmacyId = PHARMACIES[orderIdx % PHARMACIES.length];
  const shipState = STATES[orderIdx % STATES.length];
  const sku = SKUS[orderIdx % SKUS.length];
  const tracking = `94055112062844${String(100000 + orderIdx)}`;

  const patient = {
    id: patientId,
    email: `patient.${patientId.toLowerCase()}@example.test`,
    phone: `+155501${String(orderIdx % 100).padStart(2, '0')}`,
    full_name: `Synthetic Patient ${orderIdx}`,
  };

  const t0 = Date.now() - 48 * 3600 * 1000;
  const at = (hoursOffset: number) => new Date(t0 + hoursOffset * 3600 * 1000).toISOString();

  return [
    {
      source: 'bask',
      payload: {
        event: 'order.created',
        occurred_at: at(0),
        data: { id: orderId, status: 'created', ship_state: shipState, patient, items: [{ sku, qty: 1 }] },
      },
    },
    {
      source: 'bask',
      payload: {
        event: 'order.updated',
        occurred_at: at(2),
        data: { id: orderId, status: 'intake_reviewed', ship_state: shipState, patient },
      },
    },
    {
      source: 'bask',
      payload: {
        event: 'prescription.created',
        occurred_at: at(6),
        data: { id: orderId, status: 'prescribed', ship_state: shipState, patient },
      },
    },
    {
      source: 'bask',
      payload: {
        event: 'order.updated',
        occurred_at: at(7),
        data: { id: orderId, status: 'sent_to_pharmacy', pharmacy_id: pharmacyId, ship_state: shipState, patient },
      },
    },
    {
      source: 'bask',
      payload: {
        event: 'order.updated',
        occurred_at: at(20),
        data: { id: orderId, status: 'fulfilled', pharmacy_id: pharmacyId, ship_state: shipState, patient },
      },
    },
    {
      source: 'bask',
      payload: {
        event: 'order.shipped',
        occurred_at: at(30),
        data: {
          id: orderId,
          status: 'shipped',
          pharmacy_id: pharmacyId,
          ship_state: shipState,
          carrier: 'USPS',
          tracking_number: tracking,
          patient,
        },
      },
    },
    {
      source: 'carrier',
      payload: {
        event: 'shipment.delivered',
        occurred_at: at(46),
        data: {
          id: orderId,
          status: 'delivered',
          pharmacy_id: pharmacyId,
          ship_state: shipState,
          carrier: 'USPS',
          tracking_number: tracking,
          patient,
        },
      },
    },
  ];
}

async function sendWebhook(
  cfg: SimConfig,
  source: WebhookSource,
  payload: WebhookEnvelope,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const rawBody = JSON.stringify(payload);
  const headers: Record<string, string> = { 'content-type': 'application/json' };

  if (source === 'bask' && cfg.baskAuthMode === 'shared_secret') {
    headers['x-bask-secret'] = cfg.baskSecret;
  } else {
    const secret = source === 'bask' ? cfg.baskSecret : cfg.carrierSecret;
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');
    headers['x-webhook-signature'] = `t=${ts},v1=${sig}`;
  }

  const res = await fetch(`${cfg.url}/webhooks/${source}`, {
    method: 'POST',
    headers,
    body: rawBody,
  });

  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body };
}

async function main() {
  const cfg = parseArgs();
  let sent = 0;
  let accepted = 0;
  let duplicates = 0;
  let errors = 0;

  console.log(`Simulating ${cfg.orders} orders -> ${cfg.url} (duplicateRate=${cfg.duplicateRate})`);

  for (let i = 1; i <= cfg.orders; i++) {
    const events = buildLifecycleEvents(i);
    for (const item of events) {
      const deliveries = Math.random() < cfg.duplicateRate ? [item, item] : [item];
      for (const delivery of deliveries) {
        sent++;
        const res = await sendWebhook(cfg, delivery.source, delivery.payload);
        if (res.status === 200) {
          if (res.body.duplicate) duplicates++;
          else accepted++;
        } else {
          errors++;
          console.error(`Error ${res.status} on ${delivery.source}/${delivery.payload.event}:`, res.body);
        }
        if (cfg.delayMs > 0) await new Promise((r) => setTimeout(r, cfg.delayMs));
      }
    }
  }

  console.log({ sent, accepted, duplicates, errors });
  if (errors > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});