import { Queue } from 'bullmq';
import { PrismaService } from '../../src/common/prisma/prisma.service';
import { PrometheusService } from '../../src/metrics/prometheus.service';

describe('PrometheusService', () => {
  it('exposes custom domain metrics and on-scrape queue/stuck-order gauges in Prometheus format', async () => {
    const fakeQueue = {
      getJobCounts: jest.fn().mockResolvedValue({ waiting: 3, delayed: 1, active: 2, failed: 0 }),
    } as unknown as Queue;

    const fakePrisma = {
      $queryRaw: jest.fn().mockResolvedValue([{ cnt: BigInt(4) }]),
    } as unknown as PrismaService;

    const prom = new PrometheusService(fakePrisma, fakeQueue, fakeQueue, fakeQueue);

    prom.webhookRequestsTotal.inc({ source: 'bask', result: 'accepted' });
    prom.slaBreachesTotal.inc({ segment: 'SENT_TO_PHARMACY->FULFILLED', pharmacy: 'ph_redwood', mode: 'completed' });
    prom.sideEffectTotal.inc({ channel: 'email', status: 'sent' });

    const output = await prom.scrape();

    expect(output).toContain('webhook_requests_total{source="bask",result="accepted",service="telehealth-order-pipeline"} 1');
    expect(output).toContain('queue_depth{queue="order-events",service="telehealth-order-pipeline"} 4');
    expect(output).toContain('stuck_orders_current{service="telehealth-order-pipeline"} 4');
    expect(output).toContain('sla_breaches_total{segment="SENT_TO_PHARMACY->FULFILLED",pharmacy="ph_redwood",mode="completed",service="telehealth-order-pipeline"} 1');
    expect(output).toContain('side_effect_total{channel="email",status="sent",service="telehealth-order-pipeline"} 1');
  });
});