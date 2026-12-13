import http from 'k6/http';
import { check } from 'k6';

const BASE_URL = __ENV.API_URL || 'http://localhost:3000';
const SECRET = __ENV.BASK_SECRET || 'bask_sec_current_dev_value';

export const options = {
  scenarios: {
    spike_burst: {
      executor: 'ramping-arrival-rate',
      startRate: 20,
      timeUnit: '1s',
      preAllocatedVUs: 50,
      maxVUs: 200,
      stages: [
        { target: 20, duration: '20s' },  // Baseline
        { target: 200, duration: '10s' }, // Ramp 10x
        { target: 200, duration: '30s' }, // Hold 10x burst
        { target: 20, duration: '30s' },  // Cool down & watch queue drain
      ],
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<100'],
  },
};

export default function () {
  const id = `k6_spk_${__VU}_${__ITER}_${Date.now()}`;
  const payload = JSON.stringify({
    id: `evt_${id}`,
    event: 'order.created',
    occurred_at: new Date().toISOString(),
    data: {
      id: `ord_${id}`,
      ship_state: 'CA',
      patient: { id: `pat_${id}`, email: `spike.${id}@example.test` },
    },
  });

  const res = http.post(`${BASE_URL}/webhooks/bask`, payload, {
    headers: {
      'Content-Type': 'application/json',
      'X-Bask-Secret': SECRET,
    },
  });

  check(res, { 'status is 200': (r) => r.status === 200 });
}