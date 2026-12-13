import http from 'k6/http';
import { check } from 'k6';

const BASE_URL = __ENV.API_URL || 'http://localhost:3000';
const SECRET = __ENV.BASK_SECRET || 'bask_sec_current_dev_value';
const RPS = Number(__ENV.RPS || 50);
const DURATION = __ENV.DURATION || '2m';

export const options = {
  scenarios: {
    sustained_ingest: {
      executor: 'constant-arrival-rate',
      rate: RPS,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: 20,
      maxVUs: 100,
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<50', 'p(99)<150'],
  },
};

const PHARMACIES = ['ph_northline', 'ph_cascade', 'ph_heartland', 'ph_redwood', 'ph_summit'];
const STATES = ['CA', 'TX', 'NY', 'FL', 'OR', 'WA'];

export default function () {
  const id = `k6_sus_${__VU}_${__ITER}_${Date.now()}`;
  const payload = JSON.stringify({
    id: `evt_${id}`,
    event: 'order.created',
    occurred_at: new Date().toISOString(),
    data: {
      id: `ord_${id}`,
      status: 'created',
      pharmacy_id: PHARMACIES[__ITER % PHARMACIES.length],
      ship_state: STATES[__ITER % STATES.length],
      patient: {
        id: `pat_${id}`,
        email: `load.${id}@example.test`,
        phone: '+15550199',
      },
    },
  });

  const res = http.post(`${BASE_URL}/webhooks/bask`, payload, {
    headers: {
      'Content-Type': 'application/json',
      'X-Bask-Secret': SECRET,
    },
  });

  check(res, {
    'status is 200': (r) => r.status === 200,
    'received is true': (r) => r.json('received') === true,
  });
}