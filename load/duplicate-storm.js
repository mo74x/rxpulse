import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';

const BASE_URL = __ENV.API_URL || 'http://localhost:3000';
const SECRET = __ENV.BASK_SECRET || 'bask_sec_current_dev_value';

const duplicatesSent = new Counter('k6_duplicates_sent');
const duplicatesDetected = new Counter('k6_duplicates_detected');

export const options = {
  scenarios: {
    duplicate_storm: {
      executor: 'constant-arrival-rate',
      rate: 60,
      timeUnit: '1s',
      duration: '1m',
      preAllocatedVUs: 25,
      maxVUs: 80,
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
  },
};

const recentPayloads = [];

export default function () {
  let payload;
  let isIntentionalDup = false;

  if (recentPayloads.length > 0 && Math.random() < 0.3) {
    payload = recentPayloads[Math.floor(Math.random() * recentPayloads.length)];
    isIntentionalDup = true;
    duplicatesSent.add(1);
  } else {
    const id = `k6_dup_${__VU}_${__ITER}_${Date.now()}`;
    payload = JSON.stringify({
      id: `evt_${id}`,
      event: 'order.created',
      occurred_at: new Date().toISOString(),
      data: {
        id: `ord_${id}`,
        ship_state: 'TX',
        patient: { id: `pat_${id}`, email: `dup.${id}@example.test` },
      },
    });
    recentPayloads.push(payload);
    if (recentPayloads.length > 50) recentPayloads.shift();
  }

  const res = http.post(`${BASE_URL}/webhooks/bask`, payload, {
    headers: {
      'Content-Type': 'application/json',
      'X-Bask-Secret': SECRET,
    },
  });

  check(res, { 'status is 200': (r) => r.status === 200 });
  if (isIntentionalDup && res.status === 200 && res.json('duplicate') === true) {
    duplicatesDetected.add(1);
  }
}